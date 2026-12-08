import * as cdk from 'aws-cdk-lib';

export type EnvName = 'staging' | 'prod';

export interface ContactConfig {
  envName: EnvName;
  /** Resolved from CDK_DEFAULT_ACCOUNT / -c account; undefined = environment-agnostic synth. */
  account?: string;
  region: string;
  zoneName: string;
  /** Route 53 hosted zone id, from -c hostedZoneId or HOSTED_ZONE_ID (never committed). */
  hostedZoneId: string;
  /** Origins allowed by API CORS. */
  allowedOrigins: string[];
  /** Staging site (staging env only). */
  stagingSiteDomain: string;
  /** Optional custom API domain, e.g. contact-api-staging.stil80.com (new Route 53 alias + ACM cert). */
  apiDomain?: string;
  fromAddress: string;
  sesIdentityDomain: string;
  recipientParam: string;
  /** Optional sandbox-only: ARN of the verified recipient identity (pass at deploy time via -c; never commit). */
  recipientIdentityArn?: string;
  rateLimit: number;
  rateWindowSec: number;
  seedSite: boolean;
  stackName: string;
}

/**
 * Synth-only placeholder so `cdk synth` works without real account details. Deploys must pass the
 * real zone id with -c hostedZoneId=<zone id> (or HOSTED_ZONE_ID).
 */
export const PLACEHOLDER_HOSTED_ZONE_ID = 'Z0000000000000000000';

const ctx = (app: cdk.App, k: string): string | undefined => {
  const v = app.node.tryGetContext(k);
  return v === undefined || v === null || v === '' ? undefined : String(v);
};

export function loadConfig(app: cdk.App): ContactConfig {
  const envName = ctx(app, 'env');
  if (envName !== 'staging' && envName !== 'prod') throw new Error('Pass -c env=staging or -c env=prod');
  const zoneName = ctx(app, 'zoneName') ?? 'stil80.com';
  const stagingSiteDomain = ctx(app, 'stagingSiteDomain') ?? `resume-staging.${zoneName}`;
  const allowedOrigins =
    ctx(app, 'allowedOrigins')?.split(',').map((s) => s.trim()) ??
    (envName === 'staging' ? [`https://${stagingSiteDomain}`, `https://${zoneName}`] : [`https://${zoneName}`]);
  return {
    envName,
    account: process.env.CDK_DEFAULT_ACCOUNT ?? ctx(app, 'account'),
    region: 'us-east-1', // CloudFront certs must live here; keep everything together
    zoneName,
    hostedZoneId: ctx(app, 'hostedZoneId') ?? process.env.HOSTED_ZONE_ID ?? PLACEHOLDER_HOSTED_ZONE_ID,
    allowedOrigins,
    stagingSiteDomain,
    apiDomain: ctx(app, 'apiDomain'),
    fromAddress: ctx(app, 'fromAddress') ?? `no-reply@${zoneName}`,
    sesIdentityDomain: ctx(app, 'sesIdentityDomain') ?? zoneName,
    recipientParam: ctx(app, 'recipientParam') ?? `/stil80-contact/${envName}/recipient`,
    recipientIdentityArn: ctx(app, 'recipientIdentityArn'),
    rateLimit: Number(ctx(app, 'rateLimit') ?? 3),
    rateWindowSec: Number(ctx(app, 'rateWindowSec') ?? 3600),
    seedSite: ctx(app, 'seedSite') !== 'false',
    stackName: envName === 'staging' ? 'Stil80Contact-Staging' : 'Stil80Contact-Prod',
  };
}
