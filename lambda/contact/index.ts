import { DynamoDBClient, ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { createHandler, type Deps } from './handler';

let cached: ReturnType<typeof createHandler> | undefined;
let recipient: { value: string; at: number } | undefined;

function getHandler() {
  if (cached) return cached;
  const env = process.env;
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const ses = new SESv2Client({});
  const ssm = new SSMClient({});
  const deps: Deps = {
    config: {
      fromAddress: env.FROM_ADDRESS!,
      rateLimit: Number(env.RATE_LIMIT ?? 3),
      rateWindowSec: Number(env.RATE_WINDOW_SEC ?? 3600),
      ipSalt: env.IP_SALT ?? 'stil80',
    },
    limiter: {
      async hit(key, limit, expiresAt) {
        try {
          await ddb.send(
            new UpdateCommand({
              TableName: env.TABLE_NAME!,
              Key: { pk: key },
              UpdateExpression: 'SET #c = if_not_exists(#c, :zero) + :one, #t = :t',
              ConditionExpression: 'attribute_not_exists(#c) OR #c < :limit',
              ExpressionAttributeNames: { '#c': 'count', '#t': 'expiresAt' },
              ExpressionAttributeValues: { ':zero': 0, ':one': 1, ':limit': limit, ':t': expiresAt },
            }),
          );
          return true;
        } catch (e) {
          if (e instanceof ConditionalCheckFailedException) return false;
          throw e;
        }
      },
    },
    mailer: {
      async send(m) {
        await ses.send(
          new SendEmailCommand({
            FromEmailAddress: m.from,
            Destination: { ToAddresses: [m.to] },
            ReplyToAddresses: [m.replyTo],
            Content: { Simple: { Subject: { Data: m.subject, Charset: 'UTF-8' }, Body: { Text: { Data: m.text, Charset: 'UTF-8' } } } },
          }),
        );
      },
    },
    async getRecipient() {
      // Recipient lives in SSM (never in code/templates); cache 5 min per warm container.
      if (recipient && Date.now() - recipient.at < 300_000) return recipient.value;
      const r = await ssm.send(new GetParameterCommand({ Name: env.RECIPIENT_PARAM! }));
      recipient = { value: r.Parameter!.Value!, at: Date.now() };
      return recipient.value;
    },
    now: () => Date.now(),
    // Structured logs, never PII (no name/email/message/IP).
    log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
  };
  cached = createHandler(deps);
  return cached;
}

export const handler = (event: APIGatewayProxyEventV2) => getHandler()(event);
