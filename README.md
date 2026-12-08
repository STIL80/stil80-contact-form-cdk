# stil80-contact-form-cdk

Serverless contact-form backend for [stil80.com](https://stil80.com), written as an AWS CDK (TypeScript) app, plus a private staging copy of the static site.

The browser posts JSON to an **API Gateway HTTP API**, a **Lambda** function validates the input, applies a **per-IP rate limit** stored in **DynamoDB**, and sends the message with **Amazon SES**. The address that receives the messages is kept in **SSM Parameter Store**, never in code or templates. The staging environment also publishes a static copy of the site from a **private S3 bucket behind CloudFront** (Origin Access Control) with a strict security-headers policy.

## Stacks

| Stack | Created when | Contents |
|---|---|---|
| `Stil80Contact-Staging` | `-c env=staging` | Contact backend (HTTP API + Lambda + DynamoDB) **and** staging site (private S3 + CloudFront OAC, ACM cert, Route 53 alias, security headers, scoped deploy policy) |
| `Stil80Contact-Prod` | `-c env=prod` | Contact backend only (the live static site is hosted separately) |
| `Stil80ContactSes` | add `-c createSesIdentity=true` | Optional SES domain identity with Easy DKIM records in the existing hosted zone (new records only) |

## Architecture

```mermaid
flowchart LR
  V[Visitor browser<br/>static site] -->|POST /contact JSON| API[API Gateway HTTP API<br/>CORS allow-list<br/>throttle 1 rps / burst 5]
  API --> L[Lambda<br/>Node 24, arm64, 128 MB<br/>validate + honeypot]
  L -->|UpdateItem: atomic counter<br/>hashed IP + time bucket| D[(DynamoDB rate-limit table<br/>on-demand, TTL)]
  L -->|GetParameter| P[SSM Parameter Store<br/>recipient address]
  L -->|SendEmail, Reply-To = visitor| SES[Amazon SES<br/>from no-reply@domain]
  SES --> M[Site owner inbox]

  subgraph Staging site - staging env only
    B[Browser] -->|HTTPS| CF[CloudFront<br/>OAC, TLS 1.2+, HTTP/2+3<br/>security headers policy]
    CF --> S[(S3 site bucket<br/>Block Public Access)]
  end
  R53[Route 53<br/>existing hosted zone] -.->|alias| CF
  R53 -.->|DKIM CNAMEs| SES
```

## Design choices

**Least-privilege IAM**
- The Lambda role gets only `dynamodb:UpdateItem` on its own rate-limit table, `ssm:GetParameter` on the one recipient parameter, and `ses:SendEmail` on the domain identity, further restricted by the `ses:FromAddress` condition to the configured sender.
- The staging stack creates a managed policy (`Stil80Staging-SiteDeploy`) for a frontend developer: S3 list/put/get/delete on the staging bucket and `cloudfront:CreateInvalidation`/`GetInvalidation` on the staging distribution only. The stack creates no IAM users or access keys.

**Security and abuse protection**
- **Honeypot:** a hidden `website` field. If it is filled, the API returns `200 {"ok":true}` and silently drops the message, so bots cannot tell.
- **Validation:** JSON only, body at most 20 KB, name 1–100 chars, email at most 254 chars with a strict pattern that blocks header injection (CR/LF, `<`, `>`, commas, quotes), message 1–5000 chars. Control characters are stripped.
- **Per-IP rate limit:** default 3 accepted messages per IP per hour. The key is a salted SHA-256 hash of the IP plus a time bucket, so raw IPs are never stored; DynamoDB TTL removes old counters. The increment is one conditional `UpdateItem`, so it is atomic.
- **API Gateway throttling:** 1 request/second, burst 5, on the stage.
- **CORS:** only the configured site origins, `POST`/`OPTIONS`, `Content-Type` header only, no credentials.
- **Privacy in logs:** structured logs record events (`sent`, `honeypot_dropped`, `rate_limited`, `send_failed`) but never the name, email, message or IP. API access logs keep request id, route, status and latency only. Log groups keep 14 days.
- **No secrets in the repo:** the recipient address lives in SSM (`/stil80-contact/<env>/recipient`). Account and hosted zone ids are read from the environment / CDK context, and a placeholder zone id is used for synth only.

**Staging site hardening**
- Private S3 bucket (Block Public Access, SSE-S3, SSL-only bucket policy) reachable only through CloudFront Origin Access Control.
- CloudFront: redirect HTTP to HTTPS, TLS 1.2 (2021 policy), HTTP/2 and HTTP/3, `PriceClass_100`.
- Response headers policy: HSTS (1 year, includeSubDomains), `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, and a Content-Security-Policy that allows scripts only from `'self'` and `connect-src` only to `'self'` plus the contact API origin. Staging also sends `X-Robots-Tag: noindex, nofollow`.

**Cost-aware serverless and high availability**
- Everything is serverless and regional: API Gateway, Lambda and DynamoDB run across multiple Availability Zones with no servers to manage or patch.
- DynamoDB on-demand billing with no PITR on the rate-limit table (the counters are ephemeral). Lambda is arm64 (Graviton) at 128 MB. CloudFront uses the cheapest price class.
- **Estimated monthly cost at portfolio-site traffic (a few thousand requests/month):** about **$0**, because API Gateway, Lambda, DynamoDB, S3 and CloudFront all fall inside the AWS Free Tier / always-free allowances, and SES charges $0.10 per 1,000 outbound emails. The only fixed cost is the Route 53 hosted zone ($0.50/month), which already existed.

## Configuration (CDK context)

| Key | Default | Meaning |
|---|---|---|
| `env` | required | `staging` or `prod` |
| `zoneName` | `stil80.com` | Apex of the existing Route 53 hosted zone |
| `hostedZoneId` | placeholder `Z0000000000000000000` (synth only) | Route 53 hosted zone id; pass the real id with `-c hostedZoneId=` or `HOSTED_ZONE_ID` when deploying |
| `account` | `CDK_DEFAULT_ACCOUNT` | AWS account; leave unset for environment-agnostic synth |
| `stagingSiteDomain` | `resume-staging.<zoneName>` | Staging site hostname |
| `allowedOrigins` | staging: staging site + apex; prod: apex | Comma-separated CORS origins |
| `apiDomain` | none | Optional custom API domain (new ACM cert + Route 53 alias; disables the default `execute-api` endpoint) |
| `fromAddress` | `no-reply@<zoneName>` | SES sender |
| `sesIdentityDomain` | `<zoneName>` | SES identity the Lambda may send from |
| `recipientParam` | `/stil80-contact/<env>/recipient` | SSM parameter holding the recipient address |
| `recipientIdentityArn` | none | Sandbox only: ARN of the verified recipient identity |
| `rateLimit` / `rateWindowSec` | `3` / `3600` | Per-IP limit and window |
| `seedSite` | `true` | Seed the staging bucket from `./site` |
| `createSesIdentity` | `false` | Also synthesize `Stil80ContactSes` |

## Build and test

```bash
npm ci
npx tsc --noEmit          # or: npm run typecheck
npm test                  # node:test: handler behaviour + CDK template assertions
npm run synth:staging     # cdk synth -c env=staging
npm run synth:prod        # cdk synth -c env=prod
```

Tests cover: successful send with Reply-To, honeypot drop, validation and header-injection cases, boundary lengths, per-IP rate limiting and hashed keys, SES/limiter failures, no PII in logs, CORS and throttle settings, arm64/Node 24 runtime, DynamoDB TTL, private bucket + OAC, security headers, and least-privilege IAM statements.

## Deploy

Requires an AWS account bootstrapped for CDK in `us-east-1` (`npx cdk bootstrap aws://<ACCOUNT_ID>/us-east-1`).

1. **Store the recipient address** (once per environment):
   ```bash
   aws ssm put-parameter --region us-east-1 --name /stil80-contact/staging/recipient \
     --type String --value "<RECIPIENT_EMAIL>"
   ```
2. **SES:** check `aws sesv2 list-email-identities --region us-east-1`. If the domain is not verified:
   ```bash
   npx cdk deploy Stil80ContactSes -c env=staging -c createSesIdentity=true \
     -c hostedZoneId=<ROUTE53_HOSTED_ZONE_ID>
   ```
   If the account is still in the SES sandbox, also verify the recipient address (`aws sesv2 create-email-identity --email-identity <RECIPIENT_EMAIL>`, then click the verification email) and add
   `-c recipientIdentityArn=arn:aws:ses:us-east-1:<ACCOUNT_ID>:identity/<RECIPIENT_EMAIL>` to the next deploy.
3. **Staging:**
   ```bash
   npx cdk deploy Stil80Contact-Staging -c env=staging -c hostedZoneId=<ROUTE53_HOSTED_ZONE_ID>
   ```
   Outputs: `ContactEndpoint`, `StagingSiteUrl`, `StagingBucketName`, `StagingDistributionId`, `DeployPolicyArn`.
4. **Prod backend:**
   ```bash
   npx cdk deploy Stil80Contact-Prod -c env=prod -c hostedZoneId=<ROUTE53_HOSTED_ZONE_ID>
   ```
5. Point the site's contact form at the `ContactEndpoint` output (see [`docs/contact-api.md`](docs/contact-api.md)).

Later staging site updates can be pushed with the scoped policy:
`aws s3 sync site s3://<StagingBucketName> && aws cloudfront create-invalidation --distribution-id <StagingDistributionId> --paths '/*'`.

## Repository layout

```
bin/app.ts                 CDK app entry: picks the stack for -c env, optional SES identity stack
lib/config.ts              Context/env -> typed configuration (no account ids committed)
lib/contact-stack.ts       Wires backend (+ staging site in staging)
lib/contact-backend.ts     HTTP API, Lambda, DynamoDB rate-limit table, least-privilege IAM, optional custom domain
lib/staging-site.ts        Private S3 + CloudFront OAC staging site, security headers, scoped deploy policy
lib/ses-identity-stack.ts  Optional SES domain identity + DKIM records
lambda/contact/            Handler (validation, honeypot, rate limit) and AWS SDK wiring
site/                      Example static page with the contact form (replace with your build)
test/                      Handler unit tests and CDK assertions
docs/contact-api.md        API contract for the frontend
```

## License

[MIT](LICENSE) © Austin Still
