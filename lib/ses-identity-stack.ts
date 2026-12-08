import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as r53 from 'aws-cdk-lib/aws-route53';
import * as ses from 'aws-cdk-lib/aws-ses';
import type { ContactConfig } from './config';

/**
 * Optional, shared by staging+prod: SES domain identity with Easy DKIM CNAMEs written to the existing zone
 * (new records only). Only synthesized with -c createSesIdentity=true, because an identity for stil80.com may
 * already exist; check `aws sesv2 list-email-identities` first (needs ses:ListEmailIdentities).
 */
export class SesIdentityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { config: ContactConfig }) {
    super(scope, id, props);
    const { config } = props;
    const zone = r53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: config.hostedZoneId,
      zoneName: config.zoneName,
    });
    new ses.EmailIdentity(this, 'DomainIdentity', {
      identity: ses.Identity.publicHostedZone(zone),
    });
  }
}
