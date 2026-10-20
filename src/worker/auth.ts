// Autenticação no Worker.
//  1) Tokens de acesso do Supabase Auth são verificados localmente com `jose`:
//     - chaves assimétricas (padrão atual do Supabase): JWKS em
//       <SUPABASE_URL>/auth/v1/.well-known/jwks.json (ES256/RS256), com cache;
//     - opcionalmente HS256 com o JWT secret legado (SUPABASE_JWT_SECRET).
//     Verificamos assinatura, expiração, emissor (iss) e destinatário (aud).
//  2) Tickets de WebSocket: navegadores não enviam cabeçalho Authorization no
//     handshake WS, e tokens em URL vazam em logs. Então o cliente troca o JWT
//     por um ticket HMAC curto (30 s, uso único) via POST e conecta com ele.
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { Role } from '../shared/state';

export interface AuthEnv {
  SUPABASE_URL: string;
  SUPABASE_SECRET_KEY: string;
  SUPABASE_JWT_SECRET?: string;
  TICKET_SECRET?: string;
}

export class AuthError extends Error {
  constructor(
    message: string,
    public readonly status = 401,
  ) {
    super(message);
  }
}

const jwksCache = new Map<string, JWTVerifyGetKey>();
let jwksOverride: JWTVerifyGetKey | null = null;
/** Somente para testes. */
export function __setJwksForTests(k: JWTVerifyGetKey | null) {
  jwksOverride = k;
}

function jwks(url: string): JWTVerifyGetKey {
  if (jwksOverride) return jwksOverride;
  let k = jwksCache.get(url);
  if (!k) {
    k = createRemoteJWKSet(new URL(`${url.replace(/\/$/, '')}/auth/v1/.well-known/jwks.json`), {
      cacheMaxAge: 10 * 60_000,
      cooldownDuration: 30_000,
    });
    jwksCache.set(url, k);
  }
  return k;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function verifySupabaseJwt(token: string, env: AuthEnv): Promise<{ userId: string; exp: number; email?: string }> {
  const issuer = `${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1`;
  const opts = { issuer, audience: 'authenticated', clockTolerance: 5 } as const;
  let payload: JWTPayload;
  try {
    const header = JSON.parse(atob(token.split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/')));
    if (header.alg === 'HS256') {
      if (!env.SUPABASE_JWT_SECRET) throw new AuthError('HS256 não habilitado');
      ({ payload } = await jwtVerify(token, new TextEncoder().encode(env.SUPABASE_JWT_SECRET), { ...opts, algorithms: ['HS256'] }));
    } else {
      ({ payload } = await jwtVerify(token, jwks(env.SUPABASE_URL), { ...opts, algorithms: ['ES256', 'RS256', 'EdDSA'] }));
    }
  } catch (e) {
    if (e instanceof AuthError) throw e;
    throw new AuthError(`token inválido: ${(e as Error).message ?? String(e)}`);
  }
  if (payload.role !== 'authenticated') throw new AuthError('papel do token inválido');
  if (!payload.sub || !UUID_RE.test(payload.sub)) throw new AuthError('sub inválido');
  if (typeof payload.exp !== 'number') throw new AuthError('token sem exp');
  return { userId: payload.sub, exp: payload.exp * 1000, email: typeof payload.email === 'string' ? payload.email : undefined };
}

export function bearer(req: Request): string {
  const h = req.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) throw new AuthError('cabeçalho Authorization ausente');
  return m[1]!.trim();
}

// ----------------------------- Tickets -----------------------------

export interface TicketClaims {
  cid: string; // campanha
  uid: string; // usuário
  role: Role;
  /** expiração do JWT do usuário (ms) — o DO bloqueia ações após isso até reauth */
  tokExp: number;
  /** expiração do ticket (ms) */
  exp: number;
  nonce: string;
}

const enc = new TextEncoder();
const b64url = (buf: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function ticketKey(env: AuthEnv): Promise<CryptoKey> {
  // Chave derivada da secret key do Supabase (ou TICKET_SECRET, se definido): um segredo a menos para gerenciar.
  const material = await crypto.subtle.digest('SHA-256', enc.encode(`lotm-ws-ticket-v1:${env.TICKET_SECRET || env.SUPABASE_SECRET_KEY}`));
  return crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export const TICKET_TTL_MS = 30_000;

export async function signTicket(claims: Omit<TicketClaims, 'exp' | 'nonce'>, env: AuthEnv, now = Date.now()): Promise<string> {
  const full: TicketClaims = { ...claims, exp: now + TICKET_TTL_MS, nonce: crypto.randomUUID() };
  const body = b64url(enc.encode(JSON.stringify(full)));
  const sig = await crypto.subtle.sign('HMAC', await ticketKey(env), enc.encode(body));
  return `${body}.${b64url(sig)}`;
}

export async function verifyTicket(ticket: string, env: AuthEnv, now = Date.now()): Promise<TicketClaims> {
  const [body, sig] = ticket.split('.');
  if (!body || !sig) throw new AuthError('ticket malformado');
  let ok = false;
  try {
    ok = await crypto.subtle.verify('HMAC', await ticketKey(env), fromB64url(sig), enc.encode(body));
  } catch {
    ok = false;
  }
  if (!ok) throw new AuthError('ticket inválido');
  const claims = JSON.parse(new TextDecoder().decode(fromB64url(body))) as TicketClaims;
  if (claims.exp < now) throw new AuthError('ticket expirado');
  return claims;
}
