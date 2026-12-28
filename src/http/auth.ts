import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

/** Shorter keys are refused at start: a short key can be guessed by brute force. */
export const MIN_API_KEY_LENGTH = 16;

export class ApiKeyConfigError extends Error {
  override readonly name = 'ApiKeyConfigError';
}

interface KnownKey {
  digest: Buffer;
  id: string;
}

export type AuthResult =
  | { ok: true; keyId: string }
  | { ok: false; error: 'missing_api_key' | 'invalid_api_key'; message: string };

/**
 * Parses the `API_KEYS` environment variable: comma-separated keys, blanks ignored.
 * Several keys allow rotation: add the new key, move the clients, remove the old one.
 * Throws {@link ApiKeyConfigError} when a key is shorter than {@link MIN_API_KEY_LENGTH}.
 */
export function parseApiKeys(raw: string | undefined): string[] {
  const keys = (raw ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key !== '');
  const short = keys.findIndex((key) => key.length < MIN_API_KEY_LENGTH);
  if (short !== -1) {
    throw new ApiKeyConfigError(`API_KEYS: key #${short + 1} has fewer than ${MIN_API_KEY_LENGTH} characters`);
  }
  return keys;
}

/** Short, non-secret id of a key (first 12 hex chars of its SHA-256): safe to log and to bucket by. */
export function apiKeyId(key: string): string {
  return sha256(key).toString('hex').slice(0, 12);
}

/** The token of `Authorization: Bearer <token>`, or undefined for any other value. */
export function readBearerToken(authorization: string | undefined): string | undefined {
  if (authorization === undefined) return undefined;
  const [scheme, value] = authorization.split(' ', 2);
  if (scheme?.toLowerCase() === 'bearer' && value !== undefined && value.trim() !== '') return value.trim();
  return undefined;
}

/**
 * Checks the key sent in `Authorization: Bearer <key>` or `X-API-Key: <key>`.
 *
 * Keys are kept only as SHA-256 digests and compared with `timingSafeEqual`, so the response time
 * does not reveal how many leading characters of a guess were right. Hashing first also gives both
 * sides the same length, which `timingSafeEqual` requires. Every known key is checked, even after a
 * match, so the time does not depend on which key matched either.
 */
export class ApiKeyAuth {
  private readonly keys: readonly KnownKey[];

  constructor(apiKeys: readonly string[]) {
    if (apiKeys.length === 0) throw new ApiKeyConfigError('at least one API key is required');
    this.keys = apiKeys.map((key) => ({ digest: sha256(key), id: apiKeyId(key) }));
  }

  authenticate(headers: IncomingHttpHeaders): AuthResult {
    const presented = readPresentedKey(headers);
    if (presented === undefined) {
      return {
        ok: false,
        error: 'missing_api_key',
        message: 'send an API key in "Authorization: Bearer <key>" or "X-API-Key: <key>"',
      };
    }
    const digest = sha256(presented);
    let match: KnownKey | undefined;
    for (const key of this.keys) {
      if (timingSafeEqual(key.digest, digest)) match = key;
    }
    if (match === undefined) return { ok: false, error: 'invalid_api_key', message: 'the API key is not valid' };
    return { ok: true, keyId: match.id };
  }
}

function readPresentedKey(headers: IncomingHttpHeaders): string | undefined {
  const bearer = readBearerToken(headers.authorization);
  if (bearer !== undefined) return bearer;
  const header = headers['x-api-key'];
  if (typeof header === 'string' && header.trim() !== '') return header.trim();
  return undefined;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}
