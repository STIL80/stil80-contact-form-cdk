import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as r53 from 'aws-cdk-lib/aws-route53';
import { ContactBackend } from './contact-backend';
import type { ContactConfig } from './config';
import { StagingSite } from './staging-site';

export interface ContactStackProps extends cdk.StackProps {
  config: ContactConfig;
}

/** Staging: backend + staging site. Prod: backend only (the live static site is hosted separately). */
export class ContactStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ContactStackProps) {
    super(scope, id, props);
    const { config } = props;
    const zone = r53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: config.hostedZoneId,
      zoneName: config.zoneName,
    });
    const backend = new ContactBackend(this, 'Backend', { config, zone });
    if (config.envName === 'staging') {
      new StagingSite(this, 'Site', { config, zone, apiOrigin: backend.apiOrigin });
    }
  }
}
