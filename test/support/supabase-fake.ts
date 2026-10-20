// "Supabase" de teste: PostgreSQL real (PGlite/WASM) com as MESMAS migrações
// do projeto, papéis anon/authenticated/service_role, auth.users e auth.uid()
// como no Supabase, e um fake mínimo do PostgREST (/rest/v1/rpc/*).
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MIGRATIONS = join(__dirname, '../../supabase/migrations');

const SUPABASE_STUBS = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb not null default '{}');
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
-- privilégios padrão do Supabase (as migrações revogam o que não deve existir)
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;

export interface FakeSupabase {
  pg: PGlite;
  secretKey: string;
  url: string;
  /** Simula indisponibilidade de rede/banco. */
  down: boolean;
  /** Simula timeout: o banco grava, mas a resposta nunca chega (útil p/ testar idempotência). */
  dropResponses: number;
  calls: { fn: string; args: Record<string, unknown> }[];
  createUser(email: string): Promise<string>;
  asUser<T = Record<string, unknown>>(userId: string, sql: string, params?: unknown[]): Promise<T[]>;
  asService<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  fetch: typeof fetch;
}

export async function createFakeSupabase(): Promise<FakeSupabase> {
  const pg = new PGlite();
  await pg.exec(SUPABASE_STUBS);
  for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) {
    await pg.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
  }

  const runAs = async <T>(role: string, sub: string | null, sql: string, params: unknown[] = []): Promise<T[]> =>
    pg.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [sub ?? '']);
      await tx.exec(`set local role ${role}`);
      const r = await tx.query<T>(sql, params);
      return r.rows;
    });

  const fake: FakeSupabase = {
    pg,
    secretKey: 'sb_secret_test_key',
    url: 'https://test-project.supabase.co',
    down: false,
    dropResponses: 0,
    calls: [],
    async createUser(email) {
      const r = await pg.query<{ id: string }>(`insert into auth.users (email) values ($1) returning id`, [email]);
      return r.rows[0]!.id;
    },
    asUser: (uid, sql, params) => runAs('authenticated', uid, sql, params),
    asService: (sql, params) => runAs('service_role', null, sql, params),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (fake.down) throw new TypeError('fetch failed (simulated outage)');
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      if (headers.get('apikey') !== fake.secretKey) {
        return Response.json({ code: 'PGRST301', message: 'invalid api key' }, { status: 401 });
      }
      const m = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url.pathname);
      if (!m || init?.method !== 'POST') return Response.json({ message: 'not found' }, { status: 404 });
      const fn = m[1]!;
      const args = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      fake.calls.push({ fn, args });
      const names = Object.keys(args);
      const sql = `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`;
      const params = names.map((n) => {
        const v = args[n];
        return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
      });
      try {
        const rows = await runAs<{ r: unknown }>('service_role', null, sql, params);
        if (fake.dropResponses > 0) {
          fake.dropResponses--;
          throw new TypeError('network error after commit (simulated)');
        }
        return new Response(JSON.stringify(rows[0]?.r ?? null), { status: 200, headers: { 'content-type': 'application/json' } });
      } catch (e) {
        if (e instanceof TypeError) throw e;
        const err = e as { code?: string; message?: string };
        return Response.json({ code: err.code ?? 'XX000', message: err.message ?? String(e) }, { status: 400 });
      }
    }) as typeof fetch,
  };
  return fake;
}

/** Cria campanha (como o frontend faria via RLS) e adiciona jogadores pelo código de convite. */
export async function seedCampaign(sb: FakeSupabase, players: number) {
  const masterId = await sb.createUser('mestre@test.dev');
  const [c] = await sb.asUser<{ id: string; invite_code: string }>(
    masterId,
    `insert into public.campaigns (name, owner_id) values ('Tingen', $1) returning id, invite_code`,
    [masterId],
  );
  const playerIds: string[] = [];
  for (let i = 0; i < players; i++) {
    const uid = await sb.createUser(`jogador${i}@test.dev`);
    await sb.asUser(uid, `select public.join_campaign($1)`, [c!.invite_code]);
    playerIds.push(uid);
  }
  return { campaignId: c!.id, inviteCode: c!.invite_code, masterId, playerIds };
}
