-- =====================================================================
-- 0002 — Autorização no banco (RLS + grants)
-- Regra geral: o frontend LÊ diretamente pelo Supabase (protegido por RLS);
-- toda ESCRITA de estado de jogo passa pelo Worker/Durable Object, que usa
-- a secret key (service_role) somente no servidor.
-- =====================================================================

-- Helpers (security definer para evitar recursão de RLS em campaign_members)
create or replace function public.is_campaign_member(p_campaign_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.campaign_members m
    where m.campaign_id = p_campaign_id and m.user_id = auth.uid() and m.revoked_at is null
  );
$$;

create or replace function public.is_campaign_master(p_campaign_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.campaign_members m
    where m.campaign_id = p_campaign_id and m.user_id = auth.uid()
      and m.role = 'master' and m.revoked_at is null
  );
$$;

revoke all on function public.is_campaign_member(uuid) from public, anon;
revoke all on function public.is_campaign_master(uuid) from public, anon;
grant execute on function public.is_campaign_member(uuid) to authenticated, service_role;
grant execute on function public.is_campaign_master(uuid) to authenticated, service_role;

-- RLS em todas as tabelas
alter table public.profiles            enable row level security;
alter table public.campaigns           enable row level security;
alter table public.campaign_members    enable row level security;
alter table public.characters          enable row level security;
alter table public.items               enable row level security;
alter table public.master_notes        enable row level security;
alter table public.investigation_log   enable row level security;
alter table public.campaign_events     enable row level security;
alter table public.session_checkpoints enable row level security;
alter table public.sync_state          enable row level security;

-- Nenhum acesso anônimo
revoke all on all tables in schema public from anon;

-- Grants mínimos para usuários autenticados (RLS filtra as linhas)
revoke all on all tables in schema public from authenticated;
grant select, update (display_name) on public.profiles to authenticated;
grant select, insert, update (name), delete on public.campaigns to authenticated;
grant select on public.campaign_members to authenticated;
grant select on public.characters, public.items, public.investigation_log,
                public.master_notes, public.campaign_events to authenticated;
-- session_checkpoints e sync_state: nenhum grant => apenas service_role.

-- profiles
create policy profiles_select on public.profiles for select to authenticated
  using (
    id = auth.uid()
    or exists (
      select 1 from public.campaign_members me
      join public.campaign_members other on other.campaign_id = me.campaign_id
      where me.user_id = auth.uid() and me.revoked_at is null and other.user_id = profiles.id
    )
  );
create policy profiles_update on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- campaigns
create policy campaigns_select on public.campaigns for select to authenticated
  using (owner_id = auth.uid() or public.is_campaign_member(id));
create policy campaigns_insert on public.campaigns for insert to authenticated
  with check (owner_id = auth.uid());
create policy campaigns_update on public.campaigns for update to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy campaigns_delete on public.campaigns for delete to authenticated
  using (owner_id = auth.uid());

-- campaign_members: leitura para quem participa; escrita só via RPC/servidor
create policy members_select on public.campaign_members for select to authenticated
  using (public.is_campaign_member(campaign_id));

-- Fichas e inventário: leitura para participantes (escrita só pelo Durable Object)
create policy characters_select on public.characters for select to authenticated
  using (public.is_campaign_member(campaign_id));
create policy items_select on public.items for select to authenticated
  using (public.is_campaign_member(campaign_id));
create policy log_select on public.investigation_log for select to authenticated
  using (public.is_campaign_member(campaign_id));

-- Segredos do mestre: somente o mestre
create policy master_notes_select on public.master_notes for select to authenticated
  using (public.is_campaign_master(campaign_id));

-- Eventos: públicos para participantes; 'master' apenas para o mestre
create policy events_select on public.campaign_events for select to authenticated
  using (
    public.is_campaign_member(campaign_id)
    and (visibility = 'all' or public.is_campaign_master(campaign_id))
  );
