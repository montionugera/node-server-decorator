import crypto from 'node:crypto';
import { globalLogger } from '../logger';

/**
 * Exact 16 lowercase hex SHA-256 digests of publicly known/leaked JWT secrets (#1229).
 * Pinned by sha256(sorted.join('\n')) === '7e14027107809372f4b138d9cddd451f651797bcf214dc8cc042b8d1eb2b3004'.
 */
export const PUBLIC_JWT_SECRET_DIGESTS: ReadonlySet<string> = new Set<string>([
  '043a718774c572bd8a25adbeb1bfcd5c0256ae11cecf9f9c3f925d0e52beaf89',
  '046e2ac517d781ebda9a45f003263330cd9f83aaf536ee874d7d971f64b16472',
  '048af2438891a89a3536ac09cc96ccbd34a1714e88cf8fdb63e6186dcc3ff89d',
  '0a9f34c448a4bb29e6f296695654e31d047d2e886791dfd83c120f848b518065',
  '14beb3d43ae5607b39a5068b47da01964a60edafaa58a170953d12397c5ed663',
  '2ceac6f36363c6246a64cca805cd43ca7a01b14eb2fcc532ceec3f60f2f7df1c',
  '390d4757bf1b75e305984c99cdedfb1e7c201a2d143a53cfbc35075fa5f9a56f',
  '4b3345ccd2856b8b7b4fbe8b72a69fed7adb79803c2420c790975ffd636dbd24',
  '538f2014f55bea1a11d9c4a3b571a25e564ed4d4deefdfd8740d6605918e37c6',
  '5906f93b26ee80461424a3efe65f89731e50c3228035db85a81439f9ba00a572',
  '6e0d0bede3f1e7e8b69b57b841f1c66c0a23a7852bf47a7b7eeaaf1c8b9cb3ce',
  '9aa6ee082a542719aea840281951c619a1f5fb4e33f1dec9318787ed779e7f69',
  '9caf06bb4436cdbfa20af9121a626bc1093c4f54b31c0fa937957856135345b6',
  'addbd031e5565911ddfcaa145260c08836ddb59bee10ef138a9eb6086c37186a',
  'c09675b2b940272caf44de02f0c427dfbbdeb0ac6d77264390751da305cb8270',
  'c0b7270491a81a76e3d49d2797d6e6012b61af73a4e381f408bd17902b7a7ac1',
]);

const DEV_ENVS: ReadonlySet<string> = new Set(['local', 'test', 'dev']);
const MIN_SECRET_BYTES = 32;
const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
// eslint-disable-next-line no-control-regex
const INVALID_BEARER_CHAR_RE = /[\s\x00-\x1f\x7f]/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export type JwtErrorCode = 'MISSING' | 'INVALID' | 'EXPIRED';

export interface VerifyJwtOptions {
  issuer?: string;
  audience?: string | string[];
  leewaySec?: number;
  nowSec?: number;
}

export class JwtVerificationError extends Error {
  public readonly code: JwtErrorCode;

  constructor(code: JwtErrorCode, message: string) {
    super(message);
    this.name = 'JwtVerificationError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isDevEnv(value: string): boolean {
  return DEV_ENVS.has(value);
}

/**
 * Returns true if the secret is undefined, empty, whitespace-only, or its
 * trimmed / lowercased trimmed SHA-256 digest is in PUBLIC_JWT_SECRET_DIGESTS.
 */
export function isRefusedJwtSecret(secret: string | undefined): boolean {
  if (typeof secret !== 'string') {
    return true;
  }
  const trimmed = secret.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (PUBLIC_JWT_SECRET_DIGESTS.has(sha256Hex(trimmed))) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  if (lower !== trimmed && PUBLIC_JWT_SECRET_DIGESTS.has(sha256Hex(lower))) {
    return true;
  }
  return false;
}

/**
 * Startup guard enforcing #1229 JWT secret requirements.
 * Never echoes the secret value, its length, or its hash in errors or warnings.
 */
export function assertJwtSecret(
  secret: string | undefined,
  opts?: { env?: NodeJS.ProcessEnv; appEnv?: string },
): void {
  const env = opts?.env ?? process.env;
  const devFlag = env.AUTH_ALLOW_INSECURE_DEV_SECRET === 'true';

  const envAppEnv = env.APP_ENV?.trim().toLowerCase() ?? '';
  let effectiveEnv: string;
  if (envAppEnv.length > 0 && !isDevEnv(envAppEnv)) {
    effectiveEnv = envAppEnv;
  } else {
    effectiveEnv = (opts?.appEnv ?? env.APP_ENV)?.trim().toLowerCase() ?? '';
  }

  const inDevEnv = isDevEnv(effectiveEnv);

  if (devFlag && !inDevEnv) {
    throw new Error(
      'AUTH_ALLOW_INSECURE_DEV_SECRET is forbidden outside local, test, or dev environments',
    );
  }

  const refused = isRefusedJwtSecret(secret);
  const tooShort =
    typeof secret !== 'string' || Buffer.byteLength(secret.trim(), 'utf8') < MIN_SECRET_BYTES;

  if (devFlag) {
    if (refused || tooShort) {
      globalLogger.warn(
        'JWT secret failed startup security checks; allowing because AUTH_ALLOW_INSECURE_DEV_SECRET=true in a development environment.',
      );
    }
    return;
  }

  if (refused) {
    throw new Error('JWT secret is missing or matches a publicly known insecure value');
  }
  if (tooShort) {
    throw new Error('JWT secret must be at least 32 bytes');
  }
}

/**
 * Extracts a bearer token from an Authorization header.
 * Requires case-insensitive "Bearer " prefix with a single ASCII space and a
 * non-empty token containing no whitespace or C0 control characters.
 */
export function extractBearerToken(authHeader: string | undefined): string | null {
  if (typeof authHeader !== 'string') {
    return null;
  }
  if (authHeader.length <= 7 || authHeader.slice(0, 7).toLowerCase() !== 'bearer ') {
    return null;
  }
  const token = authHeader.slice(7);
  if (INVALID_BEARER_CHAR_RE.test(token)) {
    return null;
  }
  return token;
}

function decodeBase64UrlStrict(segment: string): Buffer {
  if (!BASE64URL_SEGMENT_RE.test(segment)) {
    throw new JwtVerificationError('INVALID', 'Malformed JWT segment');
  }
  const buf = Buffer.from(segment, 'base64url');
  if (buf.toString('base64url') !== segment) {
    throw new JwtVerificationError('INVALID', 'Non-canonical base64url JWT segment');
  }
  return buf;
}

function decodeJsonObject(buf: Buffer): Record<string, unknown> {
  let text: string;
  try {
    text = utf8Decoder.decode(buf);
  } catch {
    throw new JwtVerificationError('INVALID', 'Invalid UTF-8 in JWT');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new JwtVerificationError('INVALID', 'Invalid JSON in JWT');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new JwtVerificationError('INVALID', 'JWT segment must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function normalizeExpectedAudiences(
  audience: VerifyJwtOptions['audience'],
): readonly string[] | undefined {
  if (audience === undefined) {
    return undefined;
  }
  if (typeof audience === 'string') {
    if (audience.length === 0) {
      throw new JwtVerificationError('INVALID', 'Invalid audience option');
    }
    return [audience];
  }
  if (Array.isArray(audience)) {
    if (audience.length === 0) {
      throw new JwtVerificationError('INVALID', 'Invalid audience option');
    }
    for (const item of audience) {
      if (typeof item !== 'string' || item.length === 0) {
        throw new JwtVerificationError('INVALID', 'Invalid audience option');
      }
    }
    return audience;
  }
  throw new JwtVerificationError('INVALID', 'Invalid audience option');
}

/**
 * Strictly verifies an HS256 JWT using node:crypto with constant-time HMAC comparison.
 * Never echoes the token or secret in error messages.
 */
export function verifyHs256Jwt<T extends Record<string, unknown> = Record<string, unknown>>(
  token: string,
  secret: string,
  opts?: VerifyJwtOptions,
): T {
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw new JwtVerificationError('MISSING', 'JWT token is missing');
  }
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new JwtVerificationError('INVALID', 'JWT secret is invalid');
  }

  const leewaySec = opts?.leewaySec ?? 0;
  if (typeof leewaySec !== 'number' || !Number.isFinite(leewaySec) || leewaySec < 0) {
    throw new JwtVerificationError('INVALID', 'Invalid leewaySec option');
  }

  const nowSec = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof nowSec !== 'number' || !Number.isFinite(nowSec)) {
    throw new JwtVerificationError('INVALID', 'Invalid nowSec option');
  }

  if (opts?.issuer !== undefined) {
    if (typeof opts.issuer !== 'string' || opts.issuer.length === 0) {
      throw new JwtVerificationError('INVALID', 'Invalid issuer option');
    }
  }

  const expectedAudiences = normalizeExpectedAudiences(opts?.audience);

  const segments = token.split('.');
  if (segments.length !== 3) {
    throw new JwtVerificationError('INVALID', 'Malformed JWT');
  }

  const [encodedHeader, encodedPayload, encodedSignature] = segments;
  const headerBuf = decodeBase64UrlStrict(encodedHeader);
  const payloadBuf = decodeBase64UrlStrict(encodedPayload);
  const signatureBuf = decodeBase64UrlStrict(encodedSignature);

  const header = decodeJsonObject(headerBuf);
  if (header.alg !== 'HS256') {
    throw new JwtVerificationError('INVALID', 'Unsupported JWT algorithm');
  }
  if ('crit' in header) {
    throw new JwtVerificationError('INVALID', 'Unsupported critical JWT header');
  }

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest();

  if (signatureBuf.length !== expectedSig.length || !crypto.timingSafeEqual(signatureBuf, expectedSig)) {
    throw new JwtVerificationError('INVALID', 'Invalid JWT signature');
  }

  const payload = decodeJsonObject(payloadBuf);

  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    throw new JwtVerificationError('INVALID', 'JWT exp claim is missing or invalid');
  }
  if (nowSec >= payload.exp + leewaySec) {
    throw new JwtVerificationError('EXPIRED', 'JWT has expired');
  }

  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
      throw new JwtVerificationError('INVALID', 'JWT nbf claim is invalid');
    }
    if (nowSec + leewaySec < payload.nbf) {
      throw new JwtVerificationError('INVALID', 'JWT is not yet valid');
    }
  }

  if (opts?.issuer !== undefined && payload.iss !== opts.issuer) {
    throw new JwtVerificationError('INVALID', 'JWT issuer mismatch');
  }

  if (expectedAudiences !== undefined) {
    const aud = payload.aud;
    const matched =
      typeof aud === 'string'
        ? expectedAudiences.includes(aud)
        : Array.isArray(aud)
          ? aud.some((a) => typeof a === 'string' && expectedAudiences.includes(a))
          : false;
    if (!matched) {
      throw new JwtVerificationError('INVALID', 'JWT audience mismatch');
    }
  }

  return payload as T;
}
