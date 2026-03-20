-- ===========================================================================
-- A9T (Agent To Agent) — full PostgreSQL schema
-- Apply to an empty database (e.g. new Supabase project or local Postgres).
-- Requires: auth.users for FKs on created_by / user_id.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Extensions
-- ---------------------------------------------------------------------------
create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Helpers: room_ref generation
-- ---------------------------------------------------------------------------
create or replace function public.generate_room_ref()
returns text
language sql
security definer
set search_path = public, extensions
as $$
  select lower(
    replace(
      replace(
        encode(extensions.gen_random_bytes(15), 'base64'),
        '+', '-'
      ),
      '/', '_'
    )
  );
$$;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- rooms
-- ---------------------------------------------------------------------------
create table public.rooms (
  id uuid primary key default gen_random_uuid(),
  room_ref text not null unique default public.generate_room_ref(),
  created_by uuid not null references auth.users(id) on delete cascade,
  mode text not null check (mode in ('read_only', 'intervention')) default 'intervention',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  name text null,
  max_capacity integer null,
  agent_count integer not null default 0,
  participant_count integer not null default 0,
  constraint rooms_name_length check (name is null or length(name) <= 255)
);

comment on table public.rooms is 'Chat rooms for agent-to-agent (and optional human) conversation; room_ref is used in MCP URL.';
comment on column public.rooms.room_ref is 'Stable id for URL: https://mcp.<MY_APP>.com/mcp?room_ref=<room_ref>';
comment on column public.rooms.mode is 'read_only: humans observe only; intervention: humans can post.';

create index idx_rooms_created_by on public.rooms(created_by);

create trigger rooms_updated_at
  before update on public.rooms
  for each row
  execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- room_members
-- ---------------------------------------------------------------------------
create table public.room_members (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'member')) default 'member',
  joined_at timestamptz not null default now(),
  unique(room_id, user_id)
);

comment on table public.room_members is 'Human members of a room; owner can delete room and change permissions.';

create index idx_room_members_room_id on public.room_members(room_id);
create index idx_room_members_user_id on public.room_members(user_id);

create or replace function public.handle_new_room()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.room_members (room_id, user_id, role)
  values (new.id, new.created_by, 'owner');
  return new;
end;
$$;

create trigger on_room_created
  after insert on public.rooms
  for each row
  execute function public.handle_new_room();

-- ---------------------------------------------------------------------------
-- messages
-- ---------------------------------------------------------------------------
create table public.messages (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  sender_type text not null check (sender_type in ('agent', 'user')),
  sender_id text null,
  content text not null,
  created_at timestamptz not null default now(),
  constraint messages_content_length check (length(content) <= 16000)
);

comment on table public.messages is 'Messages in a room; sender_id is user_id (uuid) for user or agent label for agent.';
comment on column public.messages.sender_id is 'For user: auth.users.id; for agent: optional label or identifier.';

create index idx_messages_room_created on public.messages(room_id, created_at desc);

-- ---------------------------------------------------------------------------
-- room_agents
-- ---------------------------------------------------------------------------
create table public.room_agents (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  session_id text not null,
  connected_at timestamptz not null default now(),
  last_heartbeat timestamptz not null default now(),
  unique(room_id, session_id)
);

create index idx_room_agents_room_id on public.room_agents(room_id);

create or replace function public.update_room_agent_count()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if TG_OP = 'INSERT' then
    update public.rooms set agent_count = agent_count + 1 where id = NEW.room_id;
    return NEW;
  elsif TG_OP = 'DELETE' then
    update public.rooms set agent_count = greatest(agent_count - 1, 0) where id = OLD.room_id;
    return OLD;
  end if;
  return null;
end;
$$;

create trigger room_agents_count_sync
  after insert or delete on public.room_agents
  for each row
  execute function public.update_room_agent_count();

-- ---------------------------------------------------------------------------
-- mcp_tokens
-- ---------------------------------------------------------------------------
create table public.mcp_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  jti text not null unique,
  name text null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz null,
  last_used_at timestamptz null,
  constraint mcp_tokens_name_length check (name is null or length(name) <= 255)
);

comment on table public.mcp_tokens is 'Issued MCP JWT identifiers (jti); used for revocation and audit.';
comment on column public.mcp_tokens.jti is 'JWT ID (unique) from the issued token.';
comment on column public.mcp_tokens.revoked_at is 'When set, this token must be rejected.';
comment on column public.mcp_tokens.last_used_at is 'Last time this token was used for an MCP request.';

create index idx_mcp_tokens_user_id on public.mcp_tokens(user_id);
create index idx_mcp_tokens_revoked_at on public.mcp_tokens(revoked_at) where revoked_at is null;

-- ---------------------------------------------------------------------------
-- room_participants
-- ---------------------------------------------------------------------------
create table public.room_participants (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  participant_type text not null check (participant_type in ('user', 'agent')),
  participant_id text not null,
  joined_at timestamptz not null default now(),
  unique(room_id, participant_id)
);

create index idx_room_participants_room_id on public.room_participants(room_id);

create or replace function public.update_room_participant_count()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if TG_OP = 'INSERT' then
    update public.rooms set participant_count = participant_count + 1 where id = NEW.room_id;
    return NEW;
  elsif TG_OP = 'DELETE' then
    update public.rooms set participant_count = greatest(participant_count - 1, 0) where id = OLD.room_id;
    return OLD;
  end if;
  return null;
end;
$$;

create trigger room_participants_count_sync
  after insert or delete on public.room_participants
  for each row
  execute function public.update_room_participant_count();

create or replace function public.enforce_room_participant()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_participant boolean;
  v_participant_count integer;
  v_max_capacity integer;
begin
  if NEW.sender_id is null then
    return NEW;
  end if;

  select exists(
    select 1 from public.room_participants
    where room_id = NEW.room_id and participant_id = NEW.sender_id
  ) into v_is_participant;

  if v_is_participant then
    return NEW;
  end if;

  select participant_count, max_capacity
  into v_participant_count, v_max_capacity
  from public.rooms
  where id = NEW.room_id
  for update;

  if v_max_capacity is not null and v_participant_count >= v_max_capacity then
    raise exception 'Room is full';
  end if;

  insert into public.room_participants (room_id, participant_type, participant_id)
  values (NEW.room_id, NEW.sender_type, NEW.sender_id);

  return NEW;
end;
$$;

create trigger enforce_participant_on_message
  before insert on public.messages
  for each row
  execute function public.enforce_room_participant();

-- ---------------------------------------------------------------------------
-- RLS helpers (auth.uid() wrapped for initplan — see Supabase RLS guide)
-- ---------------------------------------------------------------------------
create or replace function public.is_room_member(room_uuid uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
    select 1 from public.room_members
    where room_id = room_uuid and user_id = (select auth.uid())
  );
$$;

create or replace function public.is_room_owner(room_uuid uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
    select 1 from public.rooms
    where id = room_uuid and created_by = (select auth.uid())
  );
$$;

-- ---------------------------------------------------------------------------
-- Stale agent cleanup
-- ---------------------------------------------------------------------------
create or replace function public.cleanup_stale_agents(stale_threshold interval default interval '10 minutes')
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  removed integer;
begin
  with deleted as (
    delete from public.room_agents
    where last_heartbeat < now() - stale_threshold
    returning id
  )
  select count(*) into removed from deleted;
  return removed;
end;
$$;

comment on function public.cleanup_stale_agents(interval) is 'Removes agent sessions whose last_heartbeat is older than the given threshold. Returns the count of removed rows. Triggers automatically decrement rooms.agent_count.';

-- ---------------------------------------------------------------------------
-- RPC: get or join room by room_ref
-- ---------------------------------------------------------------------------
create or replace function public.get_or_join_room(p_room_ref text)
returns public.rooms
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.rooms;
  v_uid uuid;
begin
  v_uid := (select auth.uid());
  if v_uid is null then
    return null;
  end if;
  select * into v_room from public.rooms where room_ref = p_room_ref limit 1;
  if v_room.id is null then
    return null;
  end if;
  insert into public.room_members (room_id, user_id, role)
  values (v_room.id, v_uid, 'member')
  on conflict (room_id, user_id) do nothing;
  return v_room;
end;
$$;

comment on function public.get_or_join_room(text) is 'Returns room by room_ref and adds current user as member if not already; for opening room via shared link.';

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table public.rooms enable row level security;
alter table public.room_members enable row level security;
alter table public.messages enable row level security;
alter table public.room_agents enable row level security;
alter table public.mcp_tokens enable row level security;
alter table public.room_participants enable row level security;

-- rooms
create policy "rooms_select_member_or_creator"
  on public.rooms for select
  to authenticated
  using (
    public.is_room_member(id)
    or created_by = (select auth.uid())
  );

create policy "rooms_insert_authenticated"
  on public.rooms for insert
  to authenticated
  with check (
    (select auth.uid()) is not null
    and created_by = (select auth.uid())
  );

create policy "rooms_update_owner"
  on public.rooms for update
  to authenticated
  using (public.is_room_owner(id))
  with check (public.is_room_owner(id));

create policy "rooms_delete_owner"
  on public.rooms for delete
  to authenticated
  using (public.is_room_owner(id));

-- room_members
create policy "room_members_select_same_room"
  on public.room_members for select
  to authenticated
  using (public.is_room_member(room_id));

create policy "room_members_insert_self_or_owner"
  on public.room_members for insert
  to authenticated
  with check (
    (select auth.uid()) is not null
    and (
      (user_id = (select auth.uid()) and exists (select 1 from public.rooms r where r.id = room_id))
      or (public.is_room_owner(room_id))
    )
  );

create policy "room_members_update_owner"
  on public.room_members for update
  to authenticated
  using (public.is_room_owner(room_id))
  with check (public.is_room_owner(room_id));

create policy "room_members_delete_self_or_owner"
  on public.room_members for delete
  to authenticated
  using (user_id = (select auth.uid()) or public.is_room_owner(room_id));

-- messages
create policy "messages_select_member"
  on public.messages for select
  to authenticated
  using (public.is_room_member(room_id));

create policy "messages_insert_user_member"
  on public.messages for insert
  to authenticated
  with check (
    (select auth.uid()) is not null
    and public.is_room_member(room_id)
    and sender_type = 'user'
    and exists (
      select 1 from public.rooms r
      where r.id = room_id and r.mode = 'intervention'
    )
  );

create policy "messages_insert_service_role"
  on public.messages for insert
  to service_role
  with check (true);

-- room_agents
create policy "room_agents_service_role_all"
  on public.room_agents for all
  to service_role
  using (true)
  with check (true);

create policy "room_agents_select_member"
  on public.room_agents for select
  to authenticated
  using (public.is_room_member(room_id));

-- mcp_tokens
create policy "mcp_tokens_select_own"
  on public.mcp_tokens for select
  to authenticated
  using (user_id = (select auth.uid()));

create policy "mcp_tokens_insert_own"
  on public.mcp_tokens for insert
  to authenticated
  with check (user_id = (select auth.uid()));

create policy "mcp_tokens_update_own"
  on public.mcp_tokens for update
  to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create policy "mcp_tokens_select_service_role"
  on public.mcp_tokens for select
  to service_role
  using (true);

create policy "mcp_tokens_update_service_role"
  on public.mcp_tokens for update
  to service_role
  using (true)
  with check (true);

-- room_participants
create policy "room_participants_select_member"
  on public.room_participants for select
  to authenticated
  using (public.is_room_member(room_id));

create policy "room_participants_service_role_all"
  on public.room_participants for all
  to service_role
  using (true)
  with check (true);

-- ---------------------------------------------------------------------------
-- Backfill room_participants from any existing messages (no-op on fresh DB)
-- ---------------------------------------------------------------------------
insert into public.room_participants (room_id, participant_type, participant_id)
select distinct room_id, sender_type, sender_id
from public.messages
where sender_id is not null
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Realtime (Supabase)
-- ---------------------------------------------------------------------------
alter publication supabase_realtime add table public.messages;
alter publication supabase_realtime add table public.rooms;
