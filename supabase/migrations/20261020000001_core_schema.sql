-- =====================================================================
-- 0001 — Esquema principal do RPG LOTM
-- Não destrutiva: apenas CREATE. Não toca em auth.* além de um trigger
-- que cria o perfil público quando um usuário se cadastra.
-- =====================================================================

-- (sem extensões: gen_random_uuid() é nativo do PostgreSQL 13+)

-- ---------------------------------------------------------------------
-- Perfis (dados de auth ficam em auth.users; aqui só o que é público)
-- ---------------------------------------------------------------------
create table public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default '' check (char_length(display_name) <= 80),
  created_at   timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Campanhas e participantes
-- ---------------------------------------------------------------------
create table public.campaigns (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 120),
  owner_id    uuid not null references public.profiles (id) on delete restrict,
  invite_code text not null unique default substr(replace(gen_random_uuid()::text, '-', ''), 1, 12),
  created_at  timestamptz not null default now()
);
create index campaigns_owner_idx on public.campaigns (owner_id);

create table public.campaign_members (
  campaign_id uuid not null references public.campaigns (id) on delete cascade,
  user_id     uuid not null references public.profiles (id) on delete cascade,
  role        text not null check (role in ('master', 'player')),
  joined_at   timestamptz not null default now(),
  revoked_at  timestamptz,
  primary key (campaign_id, user_id)
);
create index campaign_members_user_idx on public.campaign_members (user_id) where revoked_at is null;

-- ---------------------------------------------------------------------
-- Projeções persistentes do estado (escritas SOMENTE pelo Durable Object
-- via RPC com service_role). updated_seq impede que operações antigas
-- sobrescrevam alterações mais recentes.
-- ---------------------------------------------------------------------
create table public.characters (
  id           uuid primary key,
  campaign_id  uuid not null references public.campaigns (id) on delete cascade,
  owner_id     uuid references public.profiles (id) on delete set null,
  name         text not null check (char_length(name) between 1 and 80),
  pathway      text not null default '' check (char_length(pathway) <= 60),
  sequence     smallint not null default 9 check (sequence between 0 and 9),
  attributes   jsonb not null default '{}'::jsonb,
  hp           integer not null check (hp >= 0),
  max_hp       integer not null check (max_hp > 0),
  sanity       integer not null check (sanity >= 0),
  max_sanity   integer not null check (max_sanity > 0),
  public_notes text not null default '' check (char_length(public_notes) <= 4000),
  version      bigint not null default 1,
  updated_seq  bigint not null,
  check (hp <= max_hp and sanity <= max_sanity)
);
create index characters_campaign_idx on public.characters (campaign_id);
create index characters_owner_idx on public.characters (owner_id);

create table public.items (
  id           uuid primary key,
  campaign_id  uuid not null references public.campaigns (id) on delete cascade,
  character_id uuid not null references public.characters (id) on delete cascade,
  name         text not null check (char_length(name) between 1 and 80),
  quantity     integer not null check (quantity > 0),
  rarity       text not null check (rarity in ('common', 'rare', 'artifact')),
  updated_seq  bigint not null
);
create index items_character_idx on public.items (character_id);
create index items_campaign_idx on public.items (campaign_id);

-- Informações privadas do mestre ficam numa tabela separada (nunca numa
-- coluna de tabela legível por jogadores).
create table public.master_notes (
  id           uuid primary key,
  campaign_id  uuid not null references public.campaigns (id) on delete cascade,
  character_id uuid references public.characters (id) on delete set null,
  body         text not null check (char_length(body) between 1 and 8000),
  created_seq  bigint not null,
  created_at   timestamptz not null default now()
);
create index master_notes_campaign_idx on public.master_notes (campaign_id);

create table public.investigation_log (
  id          uuid primary key,
  campaign_id uuid not null references public.campaigns (id) on delete cascade,
  author_id   uuid references public.profiles (id) on delete set null,
  body        text not null check (char_length(body) between 1 and 4000),
  created_seq bigint not null,
  created_at  timestamptz not null default now()
);
create index investigation_log_campaign_idx on public.investigation_log (campaign_id, created_seq);

-- ---------------------------------------------------------------------
-- Histórico de eventos, checkpoints e metadados de sincronização
-- ---------------------------------------------------------------------
create table public.campaign_events (
  campaign_id uuid not null references public.campaigns (id) on delete cascade,
  seq         bigint not null check (seq > 0),
  event_id    uuid not null,
  action_id   uuid not null,
  actor_id    uuid,
  type        text not null,
  visibility  text not null check (visibility in ('all', 'master')),
  payload     jsonb not null,
  created_at  timestamptz not null,
  primary key (campaign_id, seq),
  unique (campaign_id, event_id),
  unique (campaign_id, action_id)
);

-- Checkpoints contêm o estado completo (inclusive segredos): acesso só via service_role.
create table public.session_checkpoints (
  campaign_id uuid not null references public.campaigns (id) on delete cascade,
  seq         bigint not null check (seq >= 0),
  state       jsonb not null,
  created_at  timestamptz not null default now(),
  primary key (campaign_id, seq)
);

create table public.sync_state (
  campaign_id        uuid primary key references public.campaigns (id) on delete cascade,
  last_persisted_seq bigint not null default 0,
  last_checkpoint_seq bigint not null default 0,
  updated_at         timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Gatilhos
-- ---------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name', split_part(coalesce(new.email, ''), '@', 1)))
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.handle_new_campaign()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.campaign_members (campaign_id, user_id, role)
  values (new.id, new.owner_id, 'master');
  insert into public.sync_state (campaign_id) values (new.id);
  return new;
end $$;

create trigger on_campaign_created
  after insert on public.campaigns
  for each row execute function public.handle_new_campaign();
