import type { Env } from './env';

/**
 * Cloudflare Access の JWT（Cf-Access-Jwt-Assertion）を検証する。
 * TEAM_DOMAIN / POLICY_AUD が両方とも未設定なら検証しない（認証無効）。
 * 片方だけ設定されているのは設定不備なので通さない（入口の `gate` が先に 500 を返す）。
 *
 * 署名は RS256。JWKS は `${TEAM_DOMAIN}/cdn-cgi/access/certs` から取得し、
 * アイソレート内で1時間キャッシュする（依存パッケージを増やさないため WebCrypto で実装）。
 */

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
}

interface AccessClaims {
  aud?: string | string[];
  iss?: string;
  exp?: number;
  nbf?: number;
  email?: string;
}

const KEY_CACHE_MS = 3600_000;
/** 未知の kid で再取得する最短間隔（未知の kid を連投されてもフェッチを増やさない）。 */
const MISS_REFETCH_INTERVAL_MS = 30_000;

interface KeyCache {
  domain: string;
  keys: Jwk[];
  fetchedAt: number;
  /** 直前に kid 不一致で取り直した時刻（0 は未実施）。 */
  missFetchedAt: number;
}

let keyCache: KeyCache | null = null;

function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function decodeJson<T>(input: string): T {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(input))) as T;
}

async function getKeys(teamDomain: string, onMiss = false): Promise<Jwk[]> {
  const now = Date.now();
  const cached = keyCache && keyCache.domain === teamDomain && now - keyCache.fetchedAt < KEY_CACHE_MS ? keyCache : null;
  if (cached && !onMiss) return cached.keys;
  // kid がキャッシュに無い（鍵ローテーション）ときは取り直す。ただし連続の未知 kid では
  // 一定間隔まで古いキャッシュを返し、外部フェッチを増やさない。
  if (cached && now - cached.missFetchedAt < MISS_REFETCH_INTERVAL_MS) return cached.keys;
  const response = await fetch(`${teamDomain}/cdn-cgi/access/certs`);
  if (!response.ok) throw new Error(`Access の公開鍵を取得できませんでした (${response.status})`);
  const body = (await response.json()) as { keys?: Jwk[] };
  const keys = body.keys ?? [];
  keyCache = { domain: teamDomain, keys, fetchedAt: now, missFetchedAt: cached ? now : 0 };
  return keys;
}

export interface AuthResult {
  ok: boolean;
  email?: string;
  reason?: string;
}

/**
 * 1リクエストの中で `accountUserId` から何度も呼ばれるので、検証結果を使い回す。
 * Request をキーにするので、リクエストを跨いだ使い回しは起きない。
 */
const perRequestCache = new WeakMap<Request, Promise<AuthResult>>();

export function verifyAccess(request: Request, env: Env): Promise<AuthResult> {
  const cached = perRequestCache.get(request);
  if (cached) return cached;
  const pending = verifyAccessUncached(request, env);
  perRequestCache.set(request, pending);
  return pending;
}

async function verifyAccessUncached(request: Request, env: Env): Promise<AuthResult> {
  const teamDomain = env.TEAM_DOMAIN?.replace(/\/$/, '');
  const audience = env.POLICY_AUD;
  if (!teamDomain && !audience) return { ok: true, reason: 'auth disabled' };
  if (!teamDomain || !audience) return { ok: false, reason: 'incomplete config' };

  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return { ok: false, reason: 'no token' };

  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed token' };
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

  let header: { kid?: string; alg?: string };
  let claims: AccessClaims;
  try {
    header = decodeJson<{ kid?: string; alg?: string }>(headerPart);
    claims = decodeJson<AccessClaims>(payloadPart);
  } catch {
    return { ok: false, reason: 'malformed token' };
  }
  if (header.alg !== 'RS256') return { ok: false, reason: 'unexpected alg' };

  const now = Math.floor(Date.now() / 1000);
  // exp / iss は必須（issue #45）。無いトークンを通すと、期限も発行元も見ずに受け入れてしまう。
  if (typeof claims.exp !== 'number') return { ok: false, reason: 'missing exp' };
  if (claims.exp < now) return { ok: false, reason: 'expired' };
  if (claims.iss !== teamDomain) return { ok: false, reason: 'bad issuer' };
  // nbf は任意。あるなら数値で、未来（60秒の余裕を超える）なら拒否する。
  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== 'number') return { ok: false, reason: 'bad nbf' };
    if (claims.nbf > now + 60) return { ok: false, reason: 'not yet valid' };
  }

  let audiences: string[] = [];
  if (Array.isArray(claims.aud)) {
    audiences = claims.aud;
  } else if (claims.aud) {
    audiences = [claims.aud];
  }
  if (!audiences.includes(audience)) return { ok: false, reason: 'bad audience' };

  // kid が付いているのに見つからないなら失敗させる（別の鍵へ勝手にフォールバックしない）。
  // kid 無しは、公開鍵が1つだけのときのみ許可する（Access は常に kid を付ける）。
  const findKey = (keys: Jwk[]): Jwk | undefined =>
    header.kid ? keys.find((key) => key.kid === header.kid) : keys.length === 1 ? keys[0] : undefined;

  let jwk: Jwk | undefined;
  try {
    let keys = await getKeys(teamDomain);
    jwk = findKey(keys);
    if (!jwk && header.kid) {
      // 鍵ローテーション直後はキャッシュに新しい kid が無いので、一度だけ取り直す。
      keys = await getKeys(teamDomain, true);
      jwk = findKey(keys);
    }
  } catch {
    return { ok: false, reason: 'certs unavailable' };
  }
  if (!jwk) return { ok: false, reason: 'unknown key id' };
  // 壊れた JWK は importKey が例外を投げる。500 にせず「認証失敗」として扱う。
  if (jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || !jwk.n || typeof jwk.e !== 'string' || !jwk.e) {
    return { ok: false, reason: 'bad jwk' };
  }

  let valid: boolean;
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );

    valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      decodeBase64Url(signaturePart),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
  } catch {
    return { ok: false, reason: 'bad signature' };
  }

  return valid ? { ok: true, email: claims.email } : { ok: false, reason: 'bad signature' };
}
