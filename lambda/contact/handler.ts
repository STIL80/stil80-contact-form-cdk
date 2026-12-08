// POST /contact handler (API Gateway HTTP API, payload v2). See docs/contact-api.md.
import { createHash } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';

export const LIMITS = { nameMax: 100, emailMax: 254, messageMax: 5000, bodyMaxBytes: 20_000 } as const;

export interface HandlerConfig {
  fromAddress: string;
  rateLimit: number; // max accepted submissions per IP per window
  rateWindowSec: number;
  ipSalt: string;
}

export interface Mailer {
  send(msg: { to: string; from: string; replyTo: string; subject: string; text: string }): Promise<void>;
}
export interface RateLimiter {
  /** Atomically count one hit for key. Resolves false when the limit was already reached. */
  hit(key: string, limit: number, expiresAtEpochSec: number): Promise<boolean>;
}
export interface Deps {
  config: HandlerConfig;
  mailer: Mailer;
  limiter: RateLimiter;
  getRecipient(): Promise<string>;
  now(): number; // epoch ms
  log(event: string, fields?: Record<string, unknown>): void;
}

const JSON_HEADERS = { 'content-type': 'application/json' };
const reply = (statusCode: number, body: unknown): APIGatewayProxyResultV2 => ({
  statusCode,
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});
const bad = (msg: string) => reply(400, { error: msg });

// Pragmatic address check: no whitespace, <, >, commas, or quotes (blocks header injection); one @; dotted domain.
const EMAIL_RE = /^[^\s@<>,;:"'\\()[\]]+@[^\s@<>,;:"'\\()[\]]+\.[^\s@<>,;:"'\\()[\]]+$/;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]+/g;

export function ipKey(ip: string, salt: string, nowMs: number, windowSec: number) {
  const bucket = Math.floor(nowMs / 1000 / windowSec);
  const h = createHash('sha256').update(`${salt}|${ip}`).digest('hex').slice(0, 32);
  return { key: `rl#${h}#${bucket}`, expiresAt: (bucket + 2) * windowSec };
}

export function createHandler(deps: Deps) {
  const { config } = deps;
  return async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
    if (event.requestContext?.http?.method === 'OPTIONS') return { statusCode: 204 };

    let raw = event.body ?? '';
    if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
    if (!raw) return bad('Request body is required.');
    if (Buffer.byteLength(raw) > LIMITS.bodyMaxBytes) return bad('Request is too large.');

    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return bad('Request body must be valid JSON.');
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return bad('Request body must be a JSON object.');
    const d = data as Record<string, unknown>;

    // Honeypot: bots fill the hidden "website" field. Pretend success and drop silently.
    if (d.website !== undefined && d.website !== null && String(d.website).trim() !== '') {
      deps.log('honeypot_dropped');
      return reply(200, { ok: true });
    }

    for (const f of ['name', 'email', 'message'] as const) {
      if (typeof d[f] !== 'string') return bad(`"${f}" is required.`);
    }
    const name = (d.name as string).replace(CTRL_RE, ' ').trim();
    const email = (d.email as string).trim();
    const message = (d.message as string).replace(/\r\n?/g, '\n').trim();

    if (name.length < 1 || name.length > LIMITS.nameMax) return bad(`Name must be 1-${LIMITS.nameMax} characters.`);
    if (email.length > LIMITS.emailMax || !EMAIL_RE.test(email)) return bad('Please enter a valid email address.');
    if (message.length < 1 || message.length > LIMITS.messageMax)
      return bad(`Message must be 1-${LIMITS.messageMax} characters.`);

    // Per-IP rate limit (hashed IP, DynamoDB TTL cleans up).
    const ip = event.requestContext?.http?.sourceIp ?? 'unknown';
    const { key, expiresAt } = ipKey(ip, config.ipSalt, deps.now(), config.rateWindowSec);
    let allowed: boolean;
    try {
      allowed = await deps.limiter.hit(key, config.rateLimit, expiresAt);
    } catch (e) {
      deps.log('limiter_error', { err: (e as Error).name });
      return reply(500, { error: 'Something went wrong. Please try again later.' });
    }
    if (!allowed) {
      deps.log('rate_limited');
      return reply(429, { error: 'Too many messages. Please try again later.' });
    }

    try {
      const to = await deps.getRecipient();
      await deps.mailer.send({
        to,
        from: config.fromAddress,
        replyTo: email,
        subject: `New message from ${name.slice(0, 60)} via stil80.com`,
        text: `Name: ${name}\nEmail: ${email}\n\nMessage:\n${message}\n`,
      });
    } catch (e) {
      deps.log('send_failed', { err: (e as Error).name });
      return reply(502, { error: 'Your message could not be sent. Please try again later.' });
    }
    deps.log('sent');
    return reply(200, { ok: true });
  };
}
