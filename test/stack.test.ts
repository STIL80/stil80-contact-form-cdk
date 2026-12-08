import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { loadConfig } from '../lib/config';
import { ContactStack } from '../lib/contact-stack';

function build(envName: string, extra: Record<string, unknown> = {}) {
  const app = new cdk.App({ context: { env: envName, ...extra } });
  const config = loadConfig(app);
  const stack = new ContactStack(app, config.stackName, { env: { account: '111111111111', region: 'us-east-1' }, config });
  return Template.fromStack(stack);
}

test('staging: api cors/throttle, lambda arm64 node24, ddb ttl, private bucket, security headers', () => {
  const t = build('staging');
  t.hasResourceProperties('AWS::ApiGatewayV2::Api', {
    CorsConfiguration: Match.objectLike({
      AllowOrigins: ['https://resume-staging.stil80.com', 'https://stil80.com'],
      AllowHeaders: ['Content-Type'],
      AllowCredentials: false,
    }),
  });
  t.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
    DefaultRouteSettings: Match.objectLike({ ThrottlingBurstLimit: 5, ThrottlingRateLimit: 1 }),
  });
  t.hasResourceProperties('AWS::Lambda::Function', Match.objectLike({ Runtime: 'nodejs24.x', Architectures: ['arm64'], MemorySize: 128 }));
  t.hasResourceProperties('AWS::DynamoDB::Table', Match.objectLike({ BillingMode: 'PAY_PER_REQUEST', TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } }));
  t.hasResourceProperties('AWS::S3::Bucket', Match.objectLike({ PublicAccessBlockConfiguration: Match.objectLike({ BlockPublicAcls: true, RestrictPublicBuckets: true }) }));
  t.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
  t.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', Match.anyValue());
  t.resourceCountIs('AWS::Route53::HostedZone', 0);
  t.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 14 });
});

test('least privilege: SES scoped to identity + FromAddress, DDB UpdateItem on the table only', () => {
  const t = build('staging');
  const json = JSON.stringify(t.toJSON());
  assert.ok(json.includes('"ses:FromAddress":"no-reply@stil80.com"'));
  assert.ok(json.includes('identity/stil80.com'));
  const pols = Object.values(t.findResources('AWS::IAM::Policy')) as any[];
  const stmts = pols.flatMap((p) => p.Properties.PolicyDocument.Statement);
  for (const s of stmts) {
    const acts = [].concat(s.Action);
    if (acts.some((a: string) => a.startsWith('ses:'))) assert.deepEqual(acts, ['ses:SendEmail']);
    if (acts.some((a: string) => a.startsWith('dynamodb:'))) assert.deepEqual(acts, ['dynamodb:UpdateItem']);
  }
});

test('prod: backend only, origin = https://stil80.com, no site/CloudFront', () => {
  const t = build('prod');
  t.hasResourceProperties('AWS::ApiGatewayV2::Api', { CorsConfiguration: Match.objectLike({ AllowOrigins: ['https://stil80.com'] }) });
  t.resourceCountIs('AWS::CloudFront::Distribution', 0);
  t.resourceCountIs('AWS::S3::Bucket', 0);
});

test('custom api domain adds cert + mapping + alias and disables execute-api endpoint', () => {
  const t = build('staging', { apiDomain: 'contact-api-staging.stil80.com' });
  t.hasResourceProperties('AWS::ApiGatewayV2::Api', { DisableExecuteApiEndpoint: true });
  t.resourceCountIs('AWS::ApiGatewayV2::DomainName', 1);
  t.resourceCountIs('AWS::ApiGatewayV2::ApiMapping', 1);
});
