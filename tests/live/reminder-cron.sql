-- Run with psql in a fresh, disposable PostgreSQL cluster with pg_cron preloaded.
\set ON_ERROR_STOP on
create role anon;
create role authenticated;
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to authenticated;
\ir ../../supabase/migrations/20261210095940_task_title_pilot.sql
\ir ../../supabase/migrations/20261210110323_prototype_reminders.sql
create extension pg_cron;

insert into auth.users values ('00000000-0000-4000-8000-000000000001');
insert into public.editferry_tasks (id, workspace_id, title)
values ('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','Overdue'),
       ('20000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','On time');
insert into public.editferry_task_grants (user_id, workspace_id, task_id, read_title, rename_title)
select '00000000-0000-4000-8000-000000000001', workspace_id, id, true, true from public.editferry_tasks;
insert into editferry_reminders.accounts values ('cron-fake', '10000000-0000-4000-8000-000000000001');
insert into editferry_reminders.schedules (workspace_id, task_id, account_id, due_at, reminder_title)
select workspace_id, id, 'cron-fake',
  case title when 'Overdue' then clock_timestamp() - interval '1 minute'
    else clock_timestamp() + interval '2 seconds' end,
  'Cron reminder title'
from public.editferry_tasks;

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-4000-8000-000000000001';
select public.editferry_complete_task('00000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002',
  '30000000-0000-4000-8000-000000000001');
reset role;

\ir ../../examples/server/schedule-reminders.sql
-- Keep the same scheduled command and shorten the interval for the isolated fixture.
select cron.alter_job(jobid, schedule := '1 second') from cron.job
where jobname = 'editferry-prototype-reminders';

do $$
declare
  stop_at timestamptz := clock_timestamp() + interval '20 seconds';
begin
  loop
    exit when (select count(*) from editferry_reminders.schedules where reminder_decided_at is not null) = 2
      and (select count(*) from cron.job_run_details d join cron.job j using (jobid)
           where j.jobname = 'editferry-prototype-reminders' and d.status = 'succeeded') >= 2;
    if clock_timestamp() >= stop_at then
      raise exception 'Cron did not run successfully twice and decide both schedules';
    end if;
    perform pg_sleep(0.2);
  end loop;

  if (select count(*) from editferry_reminders.deliveries where kind = 'reminder') <> 1
    or not exists (
      select 1 from public.editferry_tasks where title = 'Cron reminder title' and title_version = 2
    )
    or not exists (
      select 1 from public.editferry_tasks where title = 'On time' and title_version = 1
    ) then
    raise exception 'Unexpected Cron reminder count, title or revision';
  end if;
end $$;

select cron.unschedule('editferry-prototype-reminders');
\echo PASS actual pg_cron runs twice, enqueues once, advances the title revision, and suppresses the timely completion reminder
