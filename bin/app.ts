#!/usr/bin/env node
// stil80.com contact form backend (+ staging site).
//   npx cdk synth -c env=staging        -> Stil80Contact-Staging (API + Lambda + DDB + staging site)
//   npx cdk synth -c env=prod           -> Stil80Contact-Prod    (API + Lambda + DDB)
//   add -c createSesIdentity=true       -> also Stil80ContactSes (SES domain identity + DKIM records)
import * as cdk from 'aws-cdk-lib';
import { loadConfig } from '../lib/config';
import { ContactStack } from '../lib/contact-stack';
import { SesIdentityStack } from '../lib/ses-identity-stack';

const app = new cdk.App();
const config = loadConfig(app);
const env = { account: config.account, region: config.region };

new ContactStack(app, config.stackName, {
  env,
  config,
  description: `stil80.com contact form (${config.envName})`,
});
if (String(app.node.tryGetContext('createSesIdentity')) === 'true') {
  new SesIdentityStack(app, 'Stil80ContactSes', { env, config, description: 'SES domain identity for stil80.com' });
}
cdk.Tags.of(app).add('project', 'stil80-contact');
cdk.Tags.of(app).add('environment', config.envName);
