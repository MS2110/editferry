-- Fictional reminder domain. The existing title RPC still owns its operation receipts.
create schema editferry_reminders;
revoke all on schema editferry_reminders from public, anon, authenticated;
grant usage on schema editferry_reminders to authenticated;

create function editferry_reminders.advance_title_version()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.title is distinct from old.title then
    new.title_version := old.title_version + 1;
  end if;
  return new;
end $$;

create trigger editferry_title_version
before update of title on public.editferry_tasks
for each row execute function editferry_reminders.advance_title_version();

create table editferry_reminders.accounts (
  id text primary key,
  workspace_id uuid not null,
  unique (workspace_id, id)
);

create table editferry_reminders.schedules (
  workspace_id uuid not null,
  task_id uuid not null,
  account_id text not null,
  due_at timestamptz not null,
  reminder_title text check (length(btrim(reminder_title)) between 1 and 200),
  reminder_decided_at timestamptz,
  completed_at timestamptz,
  completed_by uuid,
  completion_operation uuid,
  primary key (workspace_id, task_id),
  unique (completed_by, completion_operation),
  foreign key (workspace_id, task_id) references public.editferry_tasks(workspace_id, id) on delete cascade,
  foreign key (workspace_id, account_id) references editferry_reminders.accounts(workspace_id, id)
);

create index editferry_schedules_due on editferry_reminders.schedules (due_at)
  where reminder_decided_at is null;
create index editferry_schedules_account on editferry_reminders.schedules (workspace_id, account_id);

create table editferry_reminders.deliveries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  task_id uuid not null,
  account_id text not null,
  kind text not null check (kind in ('reminder', 'completion')),
  accepted_at timestamptz not null,
  status text not null default 'server-accepted'
    check (status in ('server-accepted', 'ambiguous', 'delivered', 'failed')),
  submitted_at timestamptz,
  provider_sequence integer not null default 0,
  claim uuid,
  retry_at timestamptz not null default '-infinity',
  unique (workspace_id, task_id, kind),
  foreign key (workspace_id, task_id) references editferry_reminders.schedules on delete cascade,
  foreign key (workspace_id, account_id) references editferry_reminders.accounts(workspace_id, id)
);

create index editferry_deliveries_account on editferry_reminders.deliveries (workspace_id, account_id);
create index editferry_deliveries_retry on editferry_reminders.deliveries (retry_at, accepted_at, id)
  where status in ('server-accepted', 'ambiguous') and submitted_at is null;

create table editferry_reminders.events (
  account_id text not null references editferry_reminders.accounts on delete cascade,
  event_id text not null,
  primary key (account_id, event_id)
);

alter table editferry_reminders.accounts enable row level security;
alter table editferry_reminders.schedules enable row level security;
alter table editferry_reminders.deliveries enable row level security;
alter table editferry_reminders.events enable row level security;
revoke all on all tables in schema editferry_reminders from public, anon, authenticated;

-- One decision per schedule. Both the scheduler and completion serialize on the
-- task row, then consult the schedule in a fresh statement after taking that lock.
create function editferry_reminders.run_due()
returns integer language plpgsql set search_path = '' as $$
declare
  candidate record;
  decided editferry_reminders.schedules;
  decision_time timestamptz;
  enqueued integer := 0;
begin
  for candidate in
    select s.workspace_id, s.task_id
    from editferry_reminders.schedules s
    join public.editferry_tasks t on (t.workspace_id, t.id) = (s.workspace_id, s.task_id)
    where s.reminder_decided_at is null and s.due_at <= statement_timestamp()
    order by s.due_at, s.task_id
    limit 100 for update of t skip locked
  loop
    decision_time := clock_timestamp();
    update editferry_reminders.schedules s set reminder_decided_at = decision_time
    where (s.workspace_id, s.task_id) = (candidate.workspace_id, candidate.task_id)
      and s.reminder_decided_at is null and s.due_at <= decision_time
    returning * into decided;

    if found and (decided.completed_at is null or decided.completed_at >= decided.due_at) then
      if decided.reminder_title is not null then
        update public.editferry_tasks set title = decided.reminder_title
        where (workspace_id, id) = (decided.workspace_id, decided.task_id);
      end if;
      insert into editferry_reminders.deliveries (workspace_id, task_id, account_id, kind, accepted_at)
      values (decided.workspace_id, decided.task_id, decided.account_id, 'reminder', decision_time);
      enqueued := enqueued + 1;
    end if;
  end loop;
  return enqueued;
end $$;

create function editferry_reminders.complete(p_actor uuid, p_workspace uuid, p_task uuid, p_operation uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  allowed_to_write boolean;
  schedule editferry_reminders.schedules;
begin
  if auth.uid() is null or auth.uid() is distinct from p_actor then
    return jsonb_build_object('status', 'denied');
  end if;
  select rename_title into allowed_to_write from public.editferry_task_grants
    where (workspace_id, task_id, user_id) = (p_workspace, p_task, p_actor)
      and read_title for share;
  if not found then return jsonb_build_object('status', 'denied'); end if;
  if p_operation is null then return jsonb_build_object('status', 'rejected'); end if;

  perform pg_advisory_xact_lock(hashtextextended(p_actor::text || p_operation::text, 1));
  select * into schedule from editferry_reminders.schedules
    where (completed_by, completion_operation) = (p_actor, p_operation);
  if found then
    if (schedule.workspace_id, schedule.task_id) is distinct from (p_workspace, p_task) then
      return jsonb_build_object('status', 'rejected');
    end if;
  else
    if not allowed_to_write then return jsonb_build_object('status', 'rejected'); end if;
    perform 1 from public.editferry_tasks where (workspace_id, id) = (p_workspace, p_task) for update;
    update editferry_reminders.schedules set completed_at = clock_timestamp(),
      completed_by = p_actor, completion_operation = p_operation
    where (workspace_id, task_id) = (p_workspace, p_task) and completed_at is null
    returning * into schedule;
    if not found then return jsonb_build_object('status', 'rejected'); end if;

    insert into editferry_reminders.deliveries (workspace_id, task_id, account_id, kind, accepted_at)
    values (schedule.workspace_id, schedule.task_id, schedule.account_id, 'completion', schedule.completed_at);
  end if;

  return jsonb_build_object('status', 'server-accepted', 'decidedAt', schedule.completed_at,
    'late', schedule.completed_at >= schedule.due_at);
end $$;

create function editferry_reminders.delivery_status(p_workspace uuid, p_task uuid)
returns table (kind text, status text, accepted_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select d.kind, d.status, d.accepted_at from editferry_reminders.deliveries d
  where (d.workspace_id, d.task_id) = (p_workspace, p_task)
    and exists (
      select 1 from public.editferry_task_grants g
      where (g.workspace_id, g.task_id, g.user_id) = (p_workspace, p_task, auth.uid())
        and g.read_title
    )
  order by d.kind
$$;

create function public.editferry_complete_task(p_actor uuid, p_workspace uuid, p_task uuid, p_operation uuid)
returns jsonb language sql set search_path = '' as $$
  select editferry_reminders.complete(p_actor, p_workspace, p_task, p_operation)
$$;

create function public.editferry_task_delivery_status(p_workspace uuid, p_task uuid)
returns table (kind text, status text, accepted_at timestamptz)
language sql stable set search_path = '' as $$
  select * from editferry_reminders.delivery_status(p_workspace, p_task)
$$;

revoke all on all functions in schema editferry_reminders from public, anon, authenticated;
revoke all on function public.editferry_complete_task(uuid, uuid, uuid, uuid),
  public.editferry_task_delivery_status(uuid, uuid) from public, anon, authenticated;
grant execute on function public.editferry_complete_task(uuid, uuid, uuid, uuid),
  public.editferry_task_delivery_status(uuid, uuid),
  editferry_reminders.complete(uuid, uuid, uuid, uuid),
  editferry_reminders.delivery_status(uuid, uuid) to authenticated;
