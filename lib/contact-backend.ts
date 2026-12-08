import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as r53 from 'aws-cdk-lib/aws-route53';
import * as r53t from 'aws-cdk-lib/aws-route53-targets';
import type { ContactConfig } from './config';

export interface ContactBackendProps {
  config: ContactConfig;
  zone: r53.IHostedZone;
}

/** HTTP API + Lambda + DynamoDB (rate limit) + SES send, least privilege. */
export class ContactBackend extends Construct {
  public readonly api: apigw.HttpApi;
  public readonly apiOrigin: string;
  public readonly fn: NodejsFunction;
  public readonly table: ddb.Table;

  constructor(scope: Construct, id: string, props: ContactBackendProps) {
    super(scope, id);
    const { config, zone } = props;
    const stack = cdk.Stack.of(this);
    const isProd = config.envName === 'prod';

    this.table = new ddb.Table(this, 'RateLimitTable', {
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: false }, // ephemeral counters; no PITR cost
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const fnLogs = new logs.LogGroup(this, 'FnLogs', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.fn = new NodejsFunction(this, 'ContactFn', {
      entry: path.join(__dirname, '../lambda/contact/index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 128,
      timeout: cdk.Duration.seconds(10),
      logGroup: fnLogs,
      bundling: { minify: true, sourceMap: false, target: 'node24', externalModules: ['@aws-sdk/*'] },
      environment: {
        TABLE_NAME: this.table.tableName,
        RECIPIENT_PARAM: config.recipientParam,
        FROM_ADDRESS: config.fromAddress,
        RATE_LIMIT: String(config.rateLimit),
        RATE_WINDOW_SEC: String(config.rateWindowSec),
        IP_SALT: `${stack.stackName}:${stack.account}`,
      },
    });

    // --- least privilege ---
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['dynamodb:UpdateItem'], resources: [this.table.tableArn] }),
    );
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [stack.formatArn({ service: 'ssm', resource: 'parameter', resourceName: config.recipientParam.replace(/^\//, '') })],
      }),
    );
    const identityArns = [
      stack.formatArn({ service: 'ses', resource: 'identity', resourceName: config.sesIdentityDomain }),
    ];
    // SES sandbox also authorizes against the recipient identity; supply its ARN only if the account is in sandbox.
    if (config.recipientIdentityArn) identityArns.push(config.recipientIdentityArn);
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ses:SendEmail'],
        resources: identityArns,
        conditions: { StringEquals: { 'ses:FromAddress': config.fromAddress } },
      }),
    );

    // --- HTTP API ---
    this.api = new apigw.HttpApi(this, 'Api', {
      apiName: `stil80-contact-${config.envName}`,
      createDefaultStage: false,
      disableExecuteApiEndpoint: !!config.apiDomain,
      corsPreflight: {
        allowOrigins: config.allowedOrigins,
        allowMethods: [apigw.CorsHttpMethod.POST, apigw.CorsHttpMethod.OPTIONS],
        allowHeaders: ['Content-Type'],
        allowCredentials: false,
        maxAge: cdk.Duration.days(1),
      },
    });
    this.api.addRoutes({
      path: '/contact',
      methods: [apigw.HttpMethod.POST],
      integration: new HttpLambdaIntegration('ContactInt', this.fn),
    });

    const accessLogs = new logs.LogGroup(this, 'ApiAccessLogs', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const stage = new apigw.HttpStage(this, 'Stage', {
      httpApi: this.api,
      stageName: '$default',
      autoDeploy: true,
      throttle: { burstLimit: 5, rateLimit: 1 },
    });
    // Access logs (no request bodies / IPs beyond the standard request id + status).
    const cfnStage = stage.node.defaultChild as apigw.CfnStage;
    cfnStage.accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({
        requestId: '$context.requestId',
        routeKey: '$context.routeKey',
        status: '$context.status',
        responseLatency: '$context.responseLatency',
        integrationError: '$context.integrationErrorMessage',
      }),
    };

    this.apiOrigin = config.apiDomain
      ? `https://${config.apiDomain}`
      : `https://${this.api.apiId}.execute-api.${stack.region}.amazonaws.com`;

    // Optional custom domain: new ACM cert (DNS-validated in the existing zone) + alias record. No new hosted zone.
    if (config.apiDomain) {
      const cert = new acm.Certificate(this, 'ApiCert', {
        domainName: config.apiDomain,
        validation: acm.CertificateValidation.fromDns(zone),
      });
      const dn = new apigw.DomainName(this, 'ApiDomain', { domainName: config.apiDomain, certificate: cert });
      new apigw.CfnApiMapping(this, 'ApiMapping', {
        apiId: this.api.apiId,
        domainName: dn.name,
        stage: stage.stageName,
      }).node.addDependency(stage);
      new r53.ARecord(this, 'ApiAlias', {
        zone,
        recordName: config.apiDomain,
        target: r53.RecordTarget.fromAlias(new r53t.ApiGatewayv2DomainProperties(dn.regionalDomainName, dn.regionalHostedZoneId)),
      });
    }

    new cdk.CfnOutput(this, 'ContactEndpoint', { value: `${this.apiOrigin}/contact`, description: 'POST here' });
    void isProd;
  }
}
