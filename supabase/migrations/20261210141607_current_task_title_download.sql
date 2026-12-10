-- Give each title projection its own PowerSync bucket, including existing rows.
alter table public.editferry_tasks
  add column title_sync_key uuid not null default gen_random_uuid() unique;

create function editferry_private.refresh_title_sync_key()
returns trigger language plpgsql set search_path = '' as $$
begin
  if (new.id, new.workspace_id, new.title, new.title_version)
    is distinct from (old.id, old.workspace_id, old.title, old.title_version) then
    new.title_sync_key := gen_random_uuid();
  else
    new.title_sync_key := old.title_sync_key;
  end if;
  return new;
end $$;

revoke all on function editferry_private.refresh_title_sync_key() from public, anon, authenticated;

-- Run after the existing BEFORE trigger that sets title_version for scheduled writes.
create trigger editferry_title_visibility
before update on public.editferry_tasks
for each row execute function editferry_private.refresh_title_sync_key();
