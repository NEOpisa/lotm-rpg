// Verificação de JWT do Supabase (JWKS assimétrico e HS256 legado) e tickets.
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { afterAll, describe, expect, it } from 'vitest';
import { __setJwksForTests, signTicket, verifySupabaseJwt, verifyTicket } from '../src/worker/auth';

const env = { SUPABASE_URL: 'https://abc.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_x' };
const uid = '6f1c1d0e-8a4b-4c55-9a0e-2b7f3c9d1e11';

afterAll(() => __setJwksForTests(null));

describe('JWT do Supabase', async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
  __setJwksForTests(createLocalJWKSet({ keys: [jwk] }));
  const sign = (claims: Record<string, unknown>, opts: { iss?: string; aud?: string; exp?: number } = {}) =>
    new SignJWT({ role: 'authenticated', ...claims })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setSubject(uid)
      .setIssuer(opts.iss ?? `${env.SUPABASE_URL}/auth/v1`)
      .setAudience(opts.aud ?? 'authenticated')
      .setExpirationTime(opts.exp ?? Math.floor(Date.now() / 1000) + 600)
      .sign(privateKey);

  it('aceita token válido (ES256 via JWKS)', async () => {
    const r = await verifySupabaseJwt(await sign({}), env);
    expect(r.userId).toBe(uid);
  });
  it('rejeita emissor, destinatário, expiração e papel incorretos', async () => {
    await expect(verifySupabaseJwt(await sign({}, { iss: 'https://evil.supabase.co/auth/v1' }), env)).rejects.toThrow();
    await expect(verifySupabaseJwt(await sign({}, { aud: 'anon' }), env)).rejects.toThrow();
    await expect(verifySupabaseJwt(await sign({}, { exp: Math.floor(Date.now() / 1000) - 60 }), env)).rejects.toThrow();
    await expect(verifySupabaseJwt(await sign({ role: 'anon' }), env)).rejects.toThrow();
  });
  it('rejeita HS256 quando o segredo legado não está configurado (sem confusão de algoritmo)', async () => {
    const t = await new SignJWT({ role: 'authenticated' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(uid)
      .setIssuer(`${env.SUPABASE_URL}/auth/v1`)
      .setAudience('authenticated')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('qualquer-coisa-qualquer-coisa-qualquer'));
    await expect(verifySupabaseJwt(t, env)).rejects.toThrow(/HS256/);
  });
});

describe('tickets de WebSocket', () => {
  it('assina, verifica, expira e detecta adulteração', async () => {
    const t = await signTicket({ cid: 'c', uid, role: 'player', tokExp: 0 }, env, 1000);
    expect((await verifyTicket(t, env, 2000)).role).toBe('player');
    await expect(verifyTicket(t, env, 1000 + 31_000)).rejects.toThrow(/expirado/);
    const [body, sig] = t.split('.');
    const forged = btoa(JSON.stringify({ ...JSON.parse(atob(body!.replace(/-/g, '+').replace(/_/g, '/'))), role: 'master' }))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    await expect(verifyTicket(`${forged}.${sig}`, env, 2000)).rejects.toThrow(/inválido/);
    await expect(verifyTicket(t, { ...env, SUPABASE_SECRET_KEY: 'outra' }, 2000)).rejects.toThrow(/inválido/);
  });
});
