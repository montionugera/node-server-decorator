import crypto from 'node:crypto';
import {
  PUBLIC_JWT_SECRET_DIGESTS,
  isRefusedJwtSecret,
  assertJwtSecret,
  extractBearerToken,
  verifyHs256Jwt,
  JwtVerificationError,
  type VerifyJwtOptions,
  type JwtErrorCode,
} from './jwt';
import { globalLogger, setGlobalLogger, type Logger } from '../logger';
import * as coreIndex from '../index';

const STRONG_SECRET = 's3cur3-r4nd0m-jwt-s3cr3t-k3y-w1th-at-l3ast-32-byt3s!';

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function signToken(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  secret: string = STRONG_SECRET,
): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}

function expectJwtError(fn: () => unknown, code: JwtErrorCode, forbiddenSubstrings: string[] = []): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(JwtVerificationError);
  const jwtErr = caught as JwtVerificationError;
  expect(jwtErr.code).toBe(code);
  expect(jwtErr.name).toBe('JwtVerificationError');
  for (const sub of forbiddenSubstrings) {
    if (sub.length > 0) {
      expect(jwtErr.message).not.toContain(sub);
    }
  }
}

describe('JWT #1229 startup secret guard & HS256 verifier', () => {
  const originalLogger = globalLogger;

  afterEach(() => {
    setGlobalLogger(originalLogger);
    jest.restoreAllMocks();
  });

  describe('barrel exports', () => {
    it('exports all auth symbols from package index', () => {
      expect(coreIndex.PUBLIC_JWT_SECRET_DIGESTS).toBe(PUBLIC_JWT_SECRET_DIGESTS);
      expect(coreIndex.isRefusedJwtSecret).toBe(isRefusedJwtSecret);
      expect(coreIndex.assertJwtSecret).toBe(assertJwtSecret);
      expect(coreIndex.extractBearerToken).toBe(extractBearerToken);
      expect(coreIndex.verifyHs256Jwt).toBe(verifyHs256Jwt);
      expect(coreIndex.JwtVerificationError).toBe(JwtVerificationError);
    });
  });

  describe('PUBLIC_JWT_SECRET_DIGESTS', () => {
    it('contains the exact 16 pinned #1229 lowercase SHA-256 digests', () => {
      expect(PUBLIC_JWT_SECRET_DIGESTS.size).toBe(16);
      const sorted = [...PUBLIC_JWT_SECRET_DIGESTS].sort();
      for (const digest of sorted) {
        expect(digest).toMatch(/^[0-9a-f]{64}$/);
      }
      const pinnedHash = crypto.createHash('sha256').update(sorted.join('\n')).digest('hex');
      expect(pinnedHash).toBe('7e14027107809372f4b138d9cddd451f651797bcf214dc8cc042b8d1eb2b3004');
    });
  });

  describe('isRefusedJwtSecret', () => {
    it('refuses undefined, empty, and whitespace-only secrets', () => {
      expect(isRefusedJwtSecret(undefined)).toBe(true);
      expect(isRefusedJwtSecret('')).toBe(true);
      expect(isRefusedJwtSecret('   ')).toBe(true);
      expect(isRefusedJwtSecret('\t\r\n ')).toBe(true);
    });

    it('accepts a strong non-public secret', () => {
      expect(isRefusedJwtSecret(STRONG_SECRET)).toBe(false);
    });

    it('refuses all 16 public digests on direct trimmed match', () => {
      const digests = [...PUBLIC_JWT_SECRET_DIGESTS];
      for (const digest of digests) {
        const updateSpy = jest.fn().mockReturnThis();
        const digestSpy = jest.fn().mockReturnValue(digest);
        jest.spyOn(crypto, 'createHash').mockReturnValue({
          update: updateSpy,
          digest: digestSpy,
        } as unknown as crypto.Hash);

        expect(isRefusedJwtSecret('  candidate-secret-value  ')).toBe(true);
        expect(updateSpy).toHaveBeenCalledWith('candidate-secret-value');
        jest.restoreAllMocks();
      }
    });

    it('refuses all 16 public digests on lowercase trimmed match', () => {
      const digests = [...PUBLIC_JWT_SECRET_DIGESTS];
      for (const digest of digests) {
        const seenInputs: string[] = [];
        let callCount = 0;
        jest.spyOn(crypto, 'createHash').mockImplementation(() => {
          callCount += 1;
          const currentCall = callCount;
          return {
            update(val: string) {
              seenInputs.push(val);
              return this;
            },
            digest() {
              // First call (original case) misses; second call (lowercased) hits
              return currentCall === 1 ? '0'.repeat(64) : digest;
            },
          } as unknown as crypto.Hash;
        });

        expect(isRefusedJwtSecret('  UPPER-CASE-SECRET  ')).toBe(true);
        expect(seenInputs).toEqual(['UPPER-CASE-SECRET', 'upper-case-secret']);
        jest.restoreAllMocks();
      }
    });
  });

  describe('assertJwtSecret', () => {
    it('allows a valid 32+ byte secret in prd when dev flag is false', () => {
      expect(() =>
        assertJwtSecret(STRONG_SECRET, { env: { APP_ENV: 'prd' } }),
      ).not.toThrow();
    });

    it('allows a 32-byte multi-byte UTF-8 secret', () => {
      // 16 two-byte UTF-8 characters = 32 bytes
      const utf8Secret = 'é'.repeat(16);
      expect(Buffer.byteLength(utf8Secret, 'utf8')).toBe(32);
      expect(() => assertJwtSecret(utf8Secret, { env: { APP_ENV: 'prd' } })).not.toThrow();
    });

    it('M1: forbids AUTH_ALLOW_INSECURE_DEV_SECRET=true in prd, unset APP_ENV, or APP_ENV conflict', () => {
      // APP_ENV=prd with dev flag
      expect(() =>
        assertJwtSecret(STRONG_SECRET, {
          env: { APP_ENV: 'prd', AUTH_ALLOW_INSECURE_DEV_SECRET: 'true' },
        }),
      ).toThrow();

      // APP_ENV unset with dev flag
      expect(() =>
        assertJwtSecret(STRONG_SECRET, {
          env: { AUTH_ALLOW_INSECURE_DEV_SECRET: 'true' },
        }),
      ).toThrow();

      // Conflict guard: env.APP_ENV=prd overrides opts.appEnv='dev'
      expect(() =>
        assertJwtSecret(STRONG_SECRET, {
          env: { APP_ENV: 'prd', AUTH_ALLOW_INSECURE_DEV_SECRET: 'true' },
          appEnv: 'dev',
        }),
      ).toThrow();

      // Conflict guard: opts.appEnv='prd' when env.APP_ENV='dev'
      expect(() =>
        assertJwtSecret(STRONG_SECRET, {
          env: { APP_ENV: 'dev', AUTH_ALLOW_INSECURE_DEV_SECRET: 'true' },
          appEnv: 'prd',
        }),
      ).toThrow();
    });

    it('requires exact "true" for AUTH_ALLOW_INSECURE_DEV_SECRET', () => {
      expect(() =>
        assertJwtSecret('short', {
          env: { APP_ENV: 'dev', AUTH_ALLOW_INSECURE_DEV_SECRET: 'TRUE' },
        }),
      ).toThrow();
      expect(() =>
        assertJwtSecret('short', {
          env: { APP_ENV: 'dev', AUTH_ALLOW_INSECURE_DEV_SECRET: '1' },
        }),
      ).toThrow();
    });

    it('M2: rejects undefined, blank, whitespace-padded short, and 31-byte secrets without echoing secret/length/hash', () => {
      const cases: Array<string | undefined> = [
        undefined,
        '',
        '   ',
        'a' + ' '.repeat(31),
        'Z9Q!' + ' '.repeat(31),
        'x'.repeat(31),
      ];
      for (const bad of cases) {
        let caught: Error | undefined;
        try {
          assertJwtSecret(bad, { env: { APP_ENV: 'prd' } });
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).toBeInstanceOf(Error);
        if (bad && bad.trim().length > 0) {
          if (bad.trim().length > 1) {
            expect(caught!.message).not.toContain(bad.trim());
          }
          expect(caught!.message).not.toContain(String(Buffer.byteLength(bad.trim(), 'utf8')));
          const hash = crypto.createHash('sha256').update(bad.trim()).digest('hex');
          expect(caught!.message).not.toContain(hash);
        }
      }
    });

    it('M2: rejects all 16 public digests (including whitespace/uppercase) without echoing secret/length/hash', () => {
      for (const digest of PUBLIC_JWT_SECRET_DIGESTS) {
        const candidate = '  Leaked-Candidate-Secret-32-Bytes-Long!!  ';
        jest.spyOn(crypto, 'createHash').mockReturnValue({
          update: jest.fn().mockReturnThis(),
          digest: jest.fn().mockReturnValue(digest),
        } as unknown as crypto.Hash);

        let caught: Error | undefined;
        try {
          assertJwtSecret(candidate, { env: { APP_ENV: 'prd' } });
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).toBeInstanceOf(Error);
        expect(caught!.message).not.toContain(candidate.trim());
        expect(caught!.message).not.toContain(digest);
        expect(caught!.message).not.toContain(String(candidate.trim().length));
        jest.restoreAllMocks();
      }
    });

    it('allows blank, public, and short secrets in local/test/dev with AUTH_ALLOW_INSECURE_DEV_SECRET=true and warns without echoing', () => {
      const warn = jest.fn();
      const mockLogger: Logger = {
        debug: jest.fn(),
        info: jest.fn(),
        warn,
        error: jest.fn(),
      };
      setGlobalLogger(mockLogger);

      for (const devEnv of ['local', 'test', 'dev']) {
        warn.mockClear();
        const shortSecret = 'too-short-secret-123';
        assertJwtSecret(shortSecret, {
          env: { APP_ENV: devEnv, AUTH_ALLOW_INSECURE_DEV_SECRET: 'true' },
        });
        expect(warn).toHaveBeenCalledTimes(1);
        const msg = warn.mock.calls[0][0] as string;
        expect(msg).not.toContain(shortSecret);
        expect(msg).not.toContain(String(shortSecret.length));
      }

      // Blank secret via opts.appEnv when env.APP_ENV is unset
      warn.mockClear();
      assertJwtSecret('', {
        env: { AUTH_ALLOW_INSECURE_DEV_SECRET: 'true' },
        appEnv: 'dev',
      });
      expect(warn).toHaveBeenCalledTimes(1);

      // Strong secret in dev with dev flag does NOT warn
      warn.mockClear();
      assertJwtSecret(STRONG_SECRET, {
        env: { APP_ENV: 'dev', AUTH_ALLOW_INSECURE_DEV_SECRET: 'true' },
      });
      expect(warn).not.toHaveBeenCalled();
    });

    it('defaults to process.env when opts is omitted', () => {
      const prevAppEnv = process.env.APP_ENV;
      const prevFlag = process.env.AUTH_ALLOW_INSECURE_DEV_SECRET;
      try {
        process.env.APP_ENV = 'prd';
        delete process.env.AUTH_ALLOW_INSECURE_DEV_SECRET;
        expect(() => assertJwtSecret(STRONG_SECRET)).not.toThrow();
        expect(() => assertJwtSecret('short')).toThrow();
      } finally {
        if (prevAppEnv === undefined) delete process.env.APP_ENV;
        else process.env.APP_ENV = prevAppEnv;
        if (prevFlag === undefined) delete process.env.AUTH_ALLOW_INSECURE_DEV_SECRET;
        else process.env.AUTH_ALLOW_INSECURE_DEV_SECRET = prevFlag;
      }
    });
  });

  describe('extractBearerToken', () => {
    it('extracts valid bearer tokens case-insensitively', () => {
      expect(extractBearerToken('Bearer abc.def.ghi')).toBe('abc.def.ghi');
      expect(extractBearerToken('bearer abc.def.ghi')).toBe('abc.def.ghi');
      expect(extractBearerToken('BEARER abc.def.ghi')).toBe('abc.def.ghi');
    });

    it('returns null for missing, wrong scheme, empty, whitespace, or C0 control chars', () => {
      const invalidHeaders: Array<string | undefined> = [
        undefined,
        '',
        'Bearer',
        'Bearer ',
        'Basic dXNlcjpwYXNz',
        'Bearer  double-space',
        'Bearer\ttab-separator',
        'Bearer token with space',
        'Bearer token\twith-tab',
        'Bearer token\rwith-cr',
        'Bearer token\nwith-lf',
        'Bearer token\x00null',
        'Bearer token\x1fctrl',
        'Bearer token\x7fdel',
      ];
      for (const h of invalidHeaders) {
        expect(extractBearerToken(h)).toBeNull();
      }
    });
  });

  describe('verifyHs256Jwt', () => {
    const NOW = 1_800_000_000;

    it('verifies a valid HS256 token and uses crypto.timingSafeEqual', () => {
      const spy = jest.spyOn(crypto, 'timingSafeEqual');
      const token = signToken(
        { alg: 'HS256', typ: 'JWT' },
        { sub: 'user-123', role: 'admin', exp: NOW + 300, nbf: NOW - 10, iss: 'joymify-auth', aud: 'api' },
      );

      const claims = verifyHs256Jwt<{ sub: string; role: string; exp: number }>(token, STRONG_SECRET, {
        nowSec: NOW,
        issuer: 'joymify-auth',
        audience: 'api',
      });

      expect(claims.sub).toBe('user-123');
      expect(claims.role).toBe('admin');
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('supports audience matching across string and string[] combinations', () => {
      const tokenSingleAud = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60, aud: 'svc-a' });
      const tokenArrayAud = signToken({ alg: 'HS256' }, { sub: 'u2', exp: NOW + 60, aud: ['svc-b', 'svc-c'] });

      expect(
        verifyHs256Jwt(tokenSingleAud, STRONG_SECRET, { nowSec: NOW, audience: ['svc-x', 'svc-a'] }).sub,
      ).toBe('u1');
      expect(
        verifyHs256Jwt(tokenArrayAud, STRONG_SECRET, { nowSec: NOW, audience: 'svc-c' }).sub,
      ).toBe('u2');
      expect(
        verifyHs256Jwt(tokenArrayAud, STRONG_SECRET, { nowSec: NOW, audience: ['svc-z', 'svc-b'] }).sub,
      ).toBe('u2');
    });

    it('honors leewaySec for exp and nbf', () => {
      const token = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW - 5, nbf: NOW + 5 });
      expect(
        verifyHs256Jwt(token, STRONG_SECRET, { nowSec: NOW, leewaySec: 10 }).sub,
      ).toBe('u1');
    });

    it('throws MISSING for empty or whitespace-only token', () => {
      expectJwtError(() => verifyHs256Jwt('', STRONG_SECRET, { nowSec: NOW }), 'MISSING');
      expectJwtError(() => verifyHs256Jwt('   ', STRONG_SECRET, { nowSec: NOW }), 'MISSING');
    });

    it('throws INVALID for empty or whitespace-only secret (Audy R2-L1)', () => {
      const token = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60 });
      expectJwtError(() => verifyHs256Jwt(token, '', { nowSec: NOW }), 'INVALID', [token]);
      expectJwtError(() => verifyHs256Jwt(token, '   \t\n', { nowSec: NOW }), 'INVALID', [token]);
    });

    it('throws INVALID for invalid options (leewaySec, nowSec, issuer, audience, Audy R2-L1)', () => {
      const token = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60, iss: 'i', aud: 'a' });
      const badOpts: VerifyJwtOptions[] = [
        { nowSec: NOW, leewaySec: Number.NaN },
        { nowSec: NOW, leewaySec: -1 },
        { nowSec: NOW, leewaySec: Number.POSITIVE_INFINITY },
        { nowSec: Number.NaN },
        { nowSec: Number.POSITIVE_INFINITY },
        { nowSec: NOW, issuer: '' },
        { nowSec: NOW, issuer: [] as unknown as string },
        { nowSec: NOW, audience: '' },
        { nowSec: NOW, audience: [] },
        { nowSec: NOW, audience: ['a', ''] },
        { nowSec: NOW, audience: ['a', 123 as unknown as string] },
        { nowSec: NOW, audience: [null as unknown as string] },
        { nowSec: NOW, audience: 42 as unknown as string },
      ];
      for (const opts of badOpts) {
        expectJwtError(() => verifyHs256Jwt(token, STRONG_SECRET, opts), 'INVALID', [token, STRONG_SECRET]);
      }
    });

    it('throws INVALID for malformed segment counts or non-canonical base64url', () => {
      const valid = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60 });
      const [h, p, s] = valid.split('.');

      // Wrong segment count
      expectJwtError(() => verifyHs256Jwt('onlyone', STRONG_SECRET, { nowSec: NOW }), 'INVALID');
      expectJwtError(() => verifyHs256Jwt(`${h}.${p}`, STRONG_SECRET, { nowSec: NOW }), 'INVALID');
      expectJwtError(() => verifyHs256Jwt(`${h}.${p}.${s}.extra`, STRONG_SECRET, { nowSec: NOW }), 'INVALID');

      // Padding '=' or invalid chars
      expectJwtError(() => verifyHs256Jwt(`${h}=.${p}.${s}`, STRONG_SECRET, { nowSec: NOW }), 'INVALID');
      expectJwtError(() => verifyHs256Jwt(`!@#.${p}.${s}`, STRONG_SECRET, { nowSec: NOW }), 'INVALID');

      // Non-canonical base64url (malleable trailing bits on a 1-byte/2-byte remainder)
      // Buffer.from('a') -> 'YQ'; 'YR' decodes to same byte 0x61 but re-encodes to 'YQ'
      const nonCanonical = `YR.${p}.${s}`;
      expectJwtError(() => verifyHs256Jwt(nonCanonical, STRONG_SECRET, { nowSec: NOW }), 'INVALID');
    });

    it('throws INVALID for invalid UTF-8, invalid JSON, or non-object JSON in header/payload', () => {
      const invalidUtf8 = Buffer.from([0xff, 0xfe]).toString('base64url');
      const validHeader = b64url(JSON.stringify({ alg: 'HS256' }));
      const validPayload = b64url(JSON.stringify({ exp: NOW + 60 }));

      // Invalid UTF-8 in header
      const badHeaderUtf8Sig = crypto
        .createHmac('sha256', STRONG_SECRET)
        .update(`${invalidUtf8}.${validPayload}`)
        .digest('base64url');
      expectJwtError(
        () => verifyHs256Jwt(`${invalidUtf8}.${validPayload}.${badHeaderUtf8Sig}`, STRONG_SECRET, { nowSec: NOW }),
        'INVALID',
      );

      // Invalid UTF-8 in payload
      const badPayloadUtf8Sig = crypto
        .createHmac('sha256', STRONG_SECRET)
        .update(`${validHeader}.${invalidUtf8}`)
        .digest('base64url');
      expectJwtError(
        () => verifyHs256Jwt(`${validHeader}.${invalidUtf8}.${badPayloadUtf8Sig}`, STRONG_SECRET, { nowSec: NOW }),
        'INVALID',
      );

      // Non-JSON payload
      const badJson = b64url('{not-json');
      const badJsonSig = crypto
        .createHmac('sha256', STRONG_SECRET)
        .update(`${validHeader}.${badJson}`)
        .digest('base64url');
      expectJwtError(
        () => verifyHs256Jwt(`${validHeader}.${badJson}.${badJsonSig}`, STRONG_SECRET, { nowSec: NOW }),
        'INVALID',
      );

      // Non-object JSON (array, null, primitive) in header and payload
      for (const nonObj of ['null', '[]', '"string"', '123']) {
        const enc = b64url(nonObj);
        const hSig = crypto.createHmac('sha256', STRONG_SECRET).update(`${enc}.${validPayload}`).digest('base64url');
        expectJwtError(
          () => verifyHs256Jwt(`${enc}.${validPayload}.${hSig}`, STRONG_SECRET, { nowSec: NOW }),
          'INVALID',
        );
        const pSig = crypto.createHmac('sha256', STRONG_SECRET).update(`${validHeader}.${enc}`).digest('base64url');
        expectJwtError(
          () => verifyHs256Jwt(`${validHeader}.${enc}.${pSig}`, STRONG_SECRET, { nowSec: NOW }),
          'INVALID',
        );
      }
    });

    it('throws INVALID when crit header is present', () => {
      const token = signToken({ alg: 'HS256', crit: ['exp'] }, { sub: 'u1', exp: NOW + 60 });
      expectJwtError(() => verifyHs256Jwt(token, STRONG_SECRET, { nowSec: NOW }), 'INVALID', [token, STRONG_SECRET]);
    });

    it('M3a: rejects wrong alg (none, HS384, HS512, RS256, missing) even when signed with valid HS256 HMAC', () => {
      for (const alg of ['none', 'HS384', 'HS512', 'RS256', undefined]) {
        const header: Record<string, unknown> = alg === undefined ? { typ: 'JWT' } : { alg, typ: 'JWT' };
        const token = signToken(header, { sub: 'u1', exp: NOW + 60 });
        expectJwtError(() => verifyHs256Jwt(token, STRONG_SECRET, { nowSec: NOW }), 'INVALID', [token, STRONG_SECRET]);
      }
    });

    it('M3b: rejects tampered signature, tampered payload, wrong secret, or wrong signature length', () => {
      const token = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60 });
      const [h, p, s] = token.split('.');

      // Wrong secret
      expectJwtError(
        () => verifyHs256Jwt(token, 'different-secret-that-is-also-32-bytes-long!!', { nowSec: NOW }),
        'INVALID',
        [token, STRONG_SECRET],
      );

      // Tampered payload
      const tamperedP = b64url(JSON.stringify({ sub: 'admin', exp: NOW + 60 }));
      expectJwtError(() => verifyHs256Jwt(`${h}.${tamperedP}.${s}`, STRONG_SECRET, { nowSec: NOW }), 'INVALID');

      // Wrong signature length (truncated)
      const shortSig = Buffer.from([1, 2, 3]).toString('base64url');
      expectJwtError(() => verifyHs256Jwt(`${h}.${p}.${shortSig}`, STRONG_SECRET, { nowSec: NOW }), 'INVALID');
    });

    it('M3c: rejects missing/invalid exp and throws EXPIRED at exact boundary now === exp + leewaySec', () => {
      // Missing exp
      const noExp = signToken({ alg: 'HS256' }, { sub: 'u1' });
      expectJwtError(() => verifyHs256Jwt(noExp, STRONG_SECRET, { nowSec: NOW }), 'INVALID');

      // Non-number exp
      const strExp = signToken({ alg: 'HS256' }, { sub: 'u1', exp: String(NOW + 60) });
      expectJwtError(() => verifyHs256Jwt(strExp, STRONG_SECRET, { nowSec: NOW }), 'INVALID');

      // Exact boundary now === exp (leeway 0) -> EXPIRED
      const exactBoundary = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW });
      expectJwtError(() => verifyHs256Jwt(exactBoundary, STRONG_SECRET, { nowSec: NOW }), 'EXPIRED', [
        exactBoundary,
        STRONG_SECRET,
      ]);

      // Exact boundary now === exp + leewaySec -> EXPIRED
      const leewayBoundary = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW - 5 });
      expectJwtError(
        () => verifyHs256Jwt(leewayBoundary, STRONG_SECRET, { nowSec: NOW, leewaySec: 5 }),
        'EXPIRED',
      );
    });

    it('rejects invalid nbf and tokens not yet valid', () => {
      const badNbf = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60, nbf: 'soon' });
      expectJwtError(() => verifyHs256Jwt(badNbf, STRONG_SECRET, { nowSec: NOW }), 'INVALID');

      const futureNbf = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60, nbf: NOW + 11 });
      expectJwtError(() => verifyHs256Jwt(futureNbf, STRONG_SECRET, { nowSec: NOW, leewaySec: 10 }), 'INVALID');
    });

    it('rejects mismatched or missing issuer and audience', () => {
      const noIssAud = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60 });
      expectJwtError(() => verifyHs256Jwt(noIssAud, STRONG_SECRET, { nowSec: NOW, issuer: 'expected' }), 'INVALID');
      expectJwtError(() => verifyHs256Jwt(noIssAud, STRONG_SECRET, { nowSec: NOW, audience: 'expected' }), 'INVALID');

      const wrongIss = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60, iss: 'other' });
      expectJwtError(() => verifyHs256Jwt(wrongIss, STRONG_SECRET, { nowSec: NOW, issuer: 'expected' }), 'INVALID');

      const wrongAudStr = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60, aud: 'other' });
      expectJwtError(() => verifyHs256Jwt(wrongAudStr, STRONG_SECRET, { nowSec: NOW, audience: 'expected' }), 'INVALID');

      const wrongAudArr = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60, aud: ['other', 123] });
      expectJwtError(() => verifyHs256Jwt(wrongAudArr, STRONG_SECRET, { nowSec: NOW, audience: 'expected' }), 'INVALID');

      const nonStrAud = signToken({ alg: 'HS256' }, { sub: 'u1', exp: NOW + 60, aud: 123 });
      expectJwtError(() => verifyHs256Jwt(nonStrAud, STRONG_SECRET, { nowSec: NOW, audience: 'expected' }), 'INVALID');
    });

    it('uses current wall clock when nowSec is omitted', () => {
      const futureExp = Math.floor(Date.now() / 1000) + 300;
      const token = signToken({ alg: 'HS256' }, { sub: 'u1', exp: futureExp });
      expect(verifyHs256Jwt(token, STRONG_SECRET).sub).toBe('u1');
    });
  });
});
