-- =====================================================================
-- 0003 — Funções RPC
--   join_campaign            -> usuários autenticados (entrar por código)
--   persist_session_batch    -> service_role (Durable Object grava eventos/projeções)
--   load_session             -> service_role (DO recupera checkpoint + eventos)
--   get_membership           -> service_role (Worker/DO autorizam conexões)
--   revoke_member            -> service_role (Worker, após validar que quem pede é mestre)
-- =====================================================================

create or replace function public.join_campaign(p_invite_code text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_campaign uuid;
  v_existing public.campaign_members;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  select id into v_campaign from public.campaigns where invite_code = p_invite_code;
  if v_campaign is null then
    raise exception 'invalid_invite' using errcode = 'P0002';
  end if;
  select * into v_existing from public.campaign_members
   where campaign_id = v_campaign and user_id = auth.uid();
  if found then
    if v_existing.revoked_at is not null then
      raise exception 'access_revoked' using errcode = '42501';
    end if;
    return v_campaign;
  end if;
  insert into public.campaign_members (campaign_id, user_id, role)
  values (v_campaign, auth.uid(), 'player');
  return v_campaign;
end $$;

revoke all on function public.join_campaign(text) from public, anon;
grant execute on function public.join_campaign(text) to authenticated;

-- ---------------------------------------------------------------------
-- persist_session_batch: idempotente e ordenada.
--  * Eventos com seq <= last_persisted_seq são ignorados (reenvio após timeout).
--  * Lacuna (primeiro seq novo > last+1) => erro 'seq_gap' (nunca grava fora de ordem).
--  * Projeções só sobrescrevem linhas com updated_seq menor (nada antigo vence o novo).
-- ---------------------------------------------------------------------
create or replace function public.persist_session_batch(
  p_campaign_id  uuid,
  p_events       jsonb,
  p_characters   jsonb default '[]'::jsonb,
  p_items        jsonb default '[]'::jsonb,
  p_item_deletes jsonb default '[]'::jsonb,
  p_master_notes jsonb default '[]'::jsonb,
  p_log          jsonb default '[]'::jsonb,
  p_checkpoint   jsonb default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_last  bigint;
  v_first bigint;
  v_max   bigint;
  v_count int;
begin
  insert into public.sync_state (campaign_id) values (p_campaign_id)
  on conflict (campaign_id) do nothing;

  select last_persisted_seq into v_last
    from public.sync_state where campaign_id = p_campaign_id for update;

  select min((e ->> 'seq')::bigint), max((e ->> 'seq')::bigint), count(*)
    into v_first, v_max, v_count
    from jsonb_array_elements(p_events) e
   where (e ->> 'seq')::bigint > v_last;

  if v_count = 0 then
    return jsonb_build_object('last_persisted_seq', v_last, 'applied', 0);
  end if;
  if v_first <> v_last + 1 or (v_max - v_first + 1) <> v_count then
    raise exception 'seq_gap: last=% first=% max=% count=%', v_last, v_first, v_max, v_count
      using errcode = 'P0001';
  end if;

  insert into public.campaign_events
    (campaign_id, seq, event_id, action_id, actor_id, type, visibility, payload, created_at)
  select p_campaign_id, (e ->> 'seq')::bigint, (e ->> 'eventId')::uuid, (e ->> 'actionId')::uuid,
         nullif(e ->> 'actorId', '')::uuid, e ->> 'type', e ->> 'visibility',
         coalesce(e -> 'payload', '{}'::jsonb), to_timestamp((e ->> 'ts')::double precision / 1000)
    from jsonb_array_elements(p_events) e
   where (e ->> 'seq')::bigint > v_last
   order by (e ->> 'seq')::bigint;

  insert into public.characters as c
    (id, campaign_id, owner_id, name, pathway, sequence, attributes, hp, max_hp,
     sanity, max_sanity, public_notes, version, updated_seq)
  select (x ->> 'id')::uuid, p_campaign_id, nullif(x ->> 'ownerId', '')::uuid, x ->> 'name',
         x ->> 'pathway', (x ->> 'sequence')::smallint, coalesce(x -> 'attributes', '{}'::jsonb),
         (x ->> 'hp')::int, (x ->> 'maxHp')::int, (x ->> 'sanity')::int, (x ->> 'maxSanity')::int,
         coalesce(x ->> 'publicNotes', ''), (x ->> 'version')::bigint, (x ->> 'updatedSeq')::bigint
    from jsonb_array_elements(p_characters) x
  on conflict (id) do update set
    owner_id = excluded.owner_id, name = excluded.name, pathway = excluded.pathway,
    sequence = excluded.sequence, attributes = excluded.attributes, hp = excluded.hp,
    max_hp = excluded.max_hp, sanity = excluded.sanity, max_sanity = excluded.max_sanity,
    public_notes = excluded.public_notes, version = excluded.version, updated_seq = excluded.updated_seq
  where c.updated_seq < excluded.updated_seq and c.campaign_id = p_campaign_id;

  insert into public.items as i (id, campaign_id, character_id, name, quantity, rarity, updated_seq)
  select (x ->> 'id')::uuid, p_campaign_id, (x ->> 'characterId')::uuid, x ->> 'name',
         (x ->> 'quantity')::int, x ->> 'rarity', (x ->> 'updatedSeq')::bigint
    from jsonb_array_elements(p_items) x
  on conflict (id) do update set
    character_id = excluded.character_id, name = excluded.name, quantity = excluded.quantity,
    rarity = excluded.rarity, updated_seq = excluded.updated_seq
  where i.updated_seq < excluded.updated_seq and i.campaign_id = p_campaign_id;

  delete from public.items i
   using jsonb_array_elements(p_item_deletes) d
   where i.id = (d ->> 'id')::uuid and i.campaign_id = p_campaign_id
     and i.updated_seq < (d ->> 'seq')::bigint;

  insert into public.master_notes (id, campaign_id, character_id, body, created_seq)
  select (x ->> 'id')::uuid, p_campaign_id, nullif(x ->> 'characterId', '')::uuid, x ->> 'body',
         (x ->> 'seq')::bigint
    from jsonb_array_elements(p_master_notes) x
  on conflict (id) do nothing;

  insert into public.investigation_log (id, campaign_id, author_id, body, created_seq)
  select (x ->> 'id')::uuid, p_campaign_id, nullif(x ->> 'authorId', '')::uuid, x ->> 'body',
         (x ->> 'seq')::bigint
    from jsonb_array_elements(p_log) x
  on conflict (id) do nothing;

  if p_checkpoint is not null and (p_checkpoint ->> 'seq')::bigint <= v_max then
    insert into public.session_checkpoints (campaign_id, seq, state)
    values (p_campaign_id, (p_checkpoint ->> 'seq')::bigint, p_checkpoint -> 'state')
    on conflict (campaign_id, seq) do nothing;
    update public.sync_state set last_checkpoint_seq = greatest(last_checkpoint_seq, (p_checkpoint ->> 'seq')::bigint)
     where campaign_id = p_campaign_id;
    -- limpeza de checkpoints antigos (mantém os 3 mais recentes; eventos nunca são apagados)
    delete from public.session_checkpoints sc
     where sc.campaign_id = p_campaign_id
       and sc.seq < (select min(seq) from (select seq from public.session_checkpoints
                       where campaign_id = p_campaign_id order by seq desc limit 3) k);
  end if;

  update public.sync_state set last_persisted_seq = v_max, updated_at = now()
   where campaign_id = p_campaign_id;

  return jsonb_build_object('last_persisted_seq', v_max, 'applied', v_count);
end $$;

create or replace function public.load_session(p_campaign_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_cp public.session_checkpoints;
  v_from bigint := 0;
begin
  if not exists (select 1 from public.campaigns where id = p_campaign_id) then
    return null;
  end if;
  select * into v_cp from public.session_checkpoints
   where campaign_id = p_campaign_id order by seq desc limit 1;
  if found then v_from := v_cp.seq; end if;
  return jsonb_build_object(
    'checkpoint', case when v_cp.campaign_id is null then null
                       else jsonb_build_object('seq', v_cp.seq, 'state', v_cp.state) end,
    'last_persisted_seq', coalesce((select last_persisted_seq from public.sync_state where campaign_id = p_campaign_id), 0),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
               'seq', e.seq, 'eventId', e.event_id, 'actionId', e.action_id, 'actorId', e.actor_id,
               'type', e.type, 'visibility', e.visibility, 'payload', e.payload,
               'ts', (extract(epoch from e.created_at) * 1000)::bigint
             ) order by e.seq)
        from public.campaign_events e
       where e.campaign_id = p_campaign_id and e.seq > v_from), '[]'::jsonb)
  );
end $$;

create or replace function public.get_membership(p_campaign_id uuid, p_user_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('role', m.role, 'revoked', m.revoked_at is not null,
                            'display_name', coalesce(p.display_name, ''))
    from public.campaign_members m
    left join public.profiles p on p.id = m.user_id
   where m.campaign_id = p_campaign_id and m.user_id = p_user_id;
$$;

create or replace function public.revoke_member(p_campaign_id uuid, p_user_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.campaign_members set revoked_at = now()
   where campaign_id = p_campaign_id and user_id = p_user_id
     and role <> 'master' and revoked_at is null;
  return found;
end $$;

revoke all on function public.persist_session_batch(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.load_session(uuid) from public, anon, authenticated;
revoke all on function public.get_membership(uuid, uuid) from public, anon, authenticated;
revoke all on function public.revoke_member(uuid, uuid) from public, anon, authenticated;
grant execute on function public.persist_session_batch(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb) to service_role;
grant execute on function public.load_session(uuid) to service_role;
grant execute on function public.get_membership(uuid, uuid) to service_role;
grant execute on function public.revoke_member(uuid, uuid) to service_role;
