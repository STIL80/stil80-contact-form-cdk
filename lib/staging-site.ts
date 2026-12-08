import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cf from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as r53 from 'aws-cdk-lib/aws-route53';
import * as r53t from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { ContactConfig } from './config';

export interface StagingSiteProps {
  config: ContactConfig;
  zone: r53.IHostedZone;
  /** Origin of the contact API, added to CSP connect-src. */
  apiOrigin: string;
}

/** Private S3 + CloudFront (OAC) staging copy of the resume site at resume-staging.stil80.com. */
export class StagingSite extends Construct {
  public readonly bucket: s3.Bucket;
  public readonly distribution: cf.Distribution;
  public readonly deployPolicy: iam.ManagedPolicy;

  constructor(scope: Construct, id: string, props: StagingSiteProps) {
    super(scope, id);
    const { config, zone, apiOrigin } = props;
    const domain = config.stagingSiteDomain;

    this.bucket = new s3.Bucket(this, 'Bucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const cert = new acm.Certificate(this, 'Cert', {
      domainName: domain,
      validation: acm.CertificateValidation.fromDns(zone),
    });

    const csp = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", // site uses a few inline style="" attributes
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data:",
      `connect-src 'self' ${apiOrigin}`,
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ].join('; ');

    const headers = new cf.ResponseHeadersPolicy(this, 'Headers', {
      comment: 'stil80 staging security headers',
      securityHeadersBehavior: {
        strictTransportSecurity: { accessControlMaxAge: cdk.Duration.days(365), includeSubdomains: true, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cf.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cf.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
        contentSecurityPolicy: { contentSecurityPolicy: csp, override: true },
      },
      customHeadersBehavior: {
        customHeaders: [
          { header: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()', override: true },
          { header: 'X-Robots-Tag', value: 'noindex, nofollow', override: true }, // staging must not be indexed
        ],
      },
    });

    this.distribution = new cf.Distribution(this, 'Cdn', {
      comment: 'stil80 resume staging',
      domainNames: [domain],
      certificate: cert,
      defaultRootObject: 'index.html',
      minimumProtocolVersion: cf.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cf.HttpVersion.HTTP2_AND_3,
      priceClass: cf.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket),
        viewerProtocolPolicy: cf.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cf.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cf.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        compress: true,
      },
      errorResponses: [{ httpStatus: 403, responseHttpStatus: 404, responsePagePath: '/index.html', ttl: cdk.Duration.minutes(1) }],
    });

    new r53.ARecord(this, 'Alias', {
      zone,
      recordName: domain,
      target: r53.RecordTarget.fromAlias(new r53t.CloudFrontTarget(this.distribution)),
    });
    new r53.AaaaRecord(this, 'AliasV6', {
      zone,
      recordName: domain,
      target: r53.RecordTarget.fromAlias(new r53t.CloudFrontTarget(this.distribution)),
    });

    // Seed the staging bucket from ./site (an example static page ships with this repo; point it at your
    // own build). Never prunes, so later `aws s3 sync` uploads are not deleted by stack updates (only
    // re-seeds if ./site changes).
    if (config.seedSite) {
      new s3deploy.BucketDeployment(this, 'SeedSite', {
        sources: [s3deploy.Source.asset(path.join(__dirname, '../site'))],
        destinationBucket: this.bucket,
        distribution: this.distribution,
        distributionPaths: ['/*'],
        prune: false,
        memoryLimit: 256,
      });
    }

    // Scoped deploy policy for a frontend developer. Attach it to their user/role yourself; this stack
    // creates no users or keys.
    this.deployPolicy = new iam.ManagedPolicy(this, 'SiteDeployPolicy', {
      managedPolicyName: 'Stil80Staging-SiteDeploy',
      statements: [
        new iam.PolicyStatement({ actions: ['s3:ListBucket', 's3:GetBucketLocation'], resources: [this.bucket.bucketArn] }),
        new iam.PolicyStatement({
          actions: ['s3:PutObject', 's3:GetObject', 's3:DeleteObject'],
          resources: [this.bucket.arnForObjects('*')],
        }),
        new iam.PolicyStatement({
          actions: ['cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation'],
          resources: [
            cdk.Stack.of(this).formatArn({
              service: 'cloudfront', region: '', resource: 'distribution', resourceName: this.distribution.distributionId,
            }),
          ],
        }),
      ],
    });

    new cdk.CfnOutput(this, 'StagingSiteUrl', { value: `https://${domain}` });
    new cdk.CfnOutput(this, 'StagingBucketName', { value: this.bucket.bucketName });
    new cdk.CfnOutput(this, 'StagingDistributionId', { value: this.distribution.distributionId });
    new cdk.CfnOutput(this, 'DeployPolicyArn', { value: this.deployPolicy.managedPolicyArn });
  }
}
