-- Only server-side receivers may record provider delivery reports.
create function editferry_reminders.record_event(
  p_key uuid, p_account text, p_event text, p_status text, p_sequence integer
) returns void language sql security definer set search_path = '' as $$
  with job as (
    select id from editferry_reminders.deliveries
    where id = p_key and account_id = p_account
      and (status = 'ambiguous' or submitted_at is not null)
      and p_status in ('delivered', 'failed') and p_sequence > 0
      and length(p_event) between 1 and 200
    for update
  ), recorded as (
    insert into editferry_reminders.events (account_id, event_id)
    select p_account, p_event from job
    on conflict do nothing
    returning event_id
  )
  update editferry_reminders.deliveries
  set status = p_status, provider_sequence = p_sequence, claim = null,
      submitted_at = coalesce(submitted_at, clock_timestamp())
  where id in (select id from job) and exists (select 1 from recorded)
    and provider_sequence < p_sequence
$$;
revoke all on function editferry_reminders.record_event(uuid,text,text,text,integer)
  from public, anon, authenticated;
grant usage on schema editferry_reminders to service_role;
grant execute on function editferry_reminders.record_event(uuid,text,text,text,integer) to service_role;

create function public.editferry_record_reminder_event(
  p_key uuid, p_account text, p_event text, p_status text, p_sequence integer
) returns void language sql security invoker set search_path = '' as $$
  select editferry_reminders.record_event(p_key, p_account, p_event, p_status, p_sequence)
$$;
revoke all on function public.editferry_record_reminder_event(uuid,text,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.editferry_record_reminder_event(uuid,text,text,text,integer) to service_role;
