-- Fictional pilot domain. The adopting app owns the ACL, title policy and write.
create schema editferry_private;
revoke all on schema editferry_private from public, anon, authenticated;
grant usage on schema editferry_private to authenticated;

create table public.editferry_tasks (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  title text not null check (length(btrim(title)) between 1 and 200),
  title_version integer not null default 1 check (title_version > 0),
  private_notes text,
  unique (workspace_id, id)
);
create table public.editferry_task_grants (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  task_id uuid not null,
  user_id uuid not null references auth.users on delete cascade,
  read_title boolean not null default false,
  rename_title boolean not null default false,
  unique (user_id, workspace_id, task_id),
  foreign key (workspace_id, task_id) references public.editferry_tasks(workspace_id, id) on delete cascade
);
alter table public.editferry_tasks enable row level security;
alter table public.editferry_task_grants enable row level security;
revoke all on public.editferry_tasks, public.editferry_task_grants from public, anon, authenticated;
grant select (id, workspace_id, title, title_version) on public.editferry_tasks to authenticated;
grant select on public.editferry_task_grants to authenticated;
create policy own_grants on public.editferry_task_grants for select to authenticated
  using (user_id = (select auth.uid()));
create policy my_task_titles on public.editferry_tasks for select to authenticated
  using (exists (select 1 from public.editferry_task_grants g
    where g.task_id = editferry_tasks.id and g.workspace_id = editferry_tasks.workspace_id
      and g.user_id = (select auth.uid()) and g.read_title));

create table editferry_private.rename_receipts (
  actor uuid not null,
  operation uuid not null,
  fingerprint bytea not null,
  result jsonb not null,
  primary key (actor, operation)
);
revoke all on editferry_private.rename_receipts from public, anon, authenticated;

create function public.editferry_task_access(p_actor uuid, p_workspace uuid, p_task uuid)
returns boolean language sql stable security invoker set search_path = '' as $$
  select auth.uid() = p_actor and exists (
    select 1 from public.editferry_tasks where workspace_id = p_workspace and id = p_task
  )
$$;

create function editferry_private.rename_task(p_actor uuid, p_workspace uuid, p_task uuid,
    p_operation uuid, p_base integer, p_title text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  allowed_to_rename boolean;
  version_now integer;
  request_hash bytea;
  receipt editferry_private.rename_receipts;
  outcome text;
begin
  if auth.uid() is null or auth.uid() is distinct from p_actor then
    return jsonb_build_object('status', 'denied');
  end if;

  -- Hold the grant through commit so revocation and rename have a defined order.
  select g.rename_title into allowed_to_rename from public.editferry_task_grants g
    where g.user_id = p_actor and g.task_id = p_task and g.workspace_id = p_workspace
      and g.read_title for share;
  if not found then return jsonb_build_object('status', 'denied'); end if;
  if p_operation is null then return jsonb_build_object('status', 'rejected'); end if;

  -- Serialize retries even if the caller accidentally reuses a key across two tasks.
  perform pg_advisory_xact_lock(hashtextextended(p_actor::text || p_operation::text, 0));
  request_hash := sha256(convert_to(jsonb_build_array(p_workspace,p_task,p_base,p_title)::text, 'UTF8'));
  select * into receipt from editferry_private.rename_receipts
    where actor = p_actor and operation = p_operation;
  if found then
    if receipt.fingerprint = request_hash then return receipt.result; end if;
    return jsonb_build_object('status', 'rejected');
  end if;

  select title_version into strict version_now from public.editferry_tasks
    where id = p_task and workspace_id = p_workspace for update;
  if not allowed_to_rename or p_title is null or length(btrim(p_title)) not between 1 and 200
     or p_base is null then
    outcome := 'rejected';
  elsif p_base <> version_now then
    outcome := 'conflict';
  else
    update public.editferry_tasks set title = btrim(p_title), title_version = title_version + 1
      where id = p_task returning title_version into version_now;
    outcome := 'synced';
  end if;
  receipt.result := jsonb_build_object('status', outcome, 'version', version_now);
  insert into editferry_private.rename_receipts values (p_actor, p_operation, request_hash, receipt.result);
  return receipt.result;
end $$;

create function public.editferry_rename_task(p_actor uuid, p_workspace uuid, p_task uuid,
    p_operation uuid, p_base integer, p_title text)
returns jsonb language sql security invoker set search_path = '' as $$
  select editferry_private.rename_task(p_actor,p_workspace,p_task,p_operation,p_base,p_title)
$$;
revoke all on function public.editferry_task_access(uuid,uuid,uuid),
  public.editferry_rename_task(uuid,uuid,uuid,uuid,integer,text),
  editferry_private.rename_task(uuid,uuid,uuid,uuid,integer,text) from public, anon, authenticated;
grant execute on function public.editferry_task_access(uuid,uuid,uuid),
  public.editferry_rename_task(uuid,uuid,uuid,uuid,integer,text),
  editferry_private.rename_task(uuid,uuid,uuid,uuid,integer,text) to authenticated;
