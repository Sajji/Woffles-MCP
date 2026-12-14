/**
 * Preview tokens tie an applied write to the preview that preceded it.
 *
 * A tool with a `confirm` flag returns a `previewToken` from its preview
 * (confirm=false). Applying (confirm=true) must send that token back as
 * `preview_token`. The token is an HMAC over the tool name, the caller and the
 * arguments, so it is only valid for the exact call that was previewed, and it
 * expires. Nothing is stored: any server process holding the same secret can
 * verify it, which is what a multi-replica deployment needs.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { loadConfig } from '../config.js';
import { currentContext } from './request-context.js';

const DEFAULT_TTL_SECONDS = 15 * 60;
const VERSION = 'v1';
/** Arguments that differ between a preview and its apply call, so they are not part of the token. */
const UNSIGNED_ARGS = new Set(['confirm', 'preview_token']);

/** Used when no shared secret is configured: tokens are then valid for this process only. */
let processSecret: Buffer | undefined;

function secret(): Buffer {
  const configured = loadConfig().previewToken?.secret;
  if (configured) return Buffer.from(configured, 'utf-8');
  return (processSecret ??= randomBytes(32));
}

function ttlSeconds(): number {
  return loadConfig().previewToken?.ttlSeconds ?? DEFAULT_TTL_SECONDS;
}

/** JSON with object keys sorted, so equal arguments always serialize identically. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function signature(tool: string, args: Record<string, unknown>, expires: number): string {
  const signed = Object.fromEntries(Object.entries(args ?? {}).filter(([k]) => !UNSIGNED_ARGS.has(k)));
  const argsDigest = createHash('sha256').update(canonicalJson(signed)).digest('hex');
  const caller = currentContext().credentials?.username ?? '';
  return createHmac('sha256', secret()).update([VERSION, tool, caller, expires, argsDigest].join('\n')).digest('base64url');
}

/** Token for a previewed call. `args` must be the validated arguments (defaults applied). */
export function issuePreviewToken(tool: string, args: Record<string, unknown>, now = Date.now()): string {
  const expires = Math.floor(now / 1000) + ttlSeconds();
  return `${VERSION}.${expires}.${signature(tool, args, expires)}`;
}

export type PreviewTokenProblem = 'missing' | 'malformed' | 'expired' | 'mismatch';

/** Check the token sent with an apply call; returns what is wrong with it, or null when it is valid. */
export function checkPreviewToken(
  tool: string,
  args: Record<string, unknown>,
  token: unknown,
  now = Date.now(),
): PreviewTokenProblem | null {
  if (typeof token !== 'string' || !token) return 'missing';
  const [version, expiresText, mac, ...rest] = token.split('.');
  const expires = Number(expiresText);
  if (version !== VERSION || !mac || rest.length || !Number.isInteger(expires)) return 'malformed';
  const expected = Buffer.from(signature(tool, args, expires));
  const presented = Buffer.from(mac);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return 'mismatch';
  return expires * 1000 < now ? 'expired' : null;
}

const HOW_TO_APPLY =
  'Call the tool with confirm=false, review the preview with the user, then repeat the same call with confirm=true ' +
  'and preview_token set to the previewToken that preview returned.';

export function previewTokenMessage(tool: string, problem: PreviewTokenProblem): string {
  const why: Record<PreviewTokenProblem, string> = {
    missing: 'confirm=true requires a preview_token',
    malformed: 'the preview_token is not a token issued by this server',
    expired: 'the preview_token has expired',
    mismatch: 'the preview_token was issued for different arguments (or by another server process)',
  };
  return `${tool} was not applied: ${why[problem]}. ${HOW_TO_APPLY}`;
}
