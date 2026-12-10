-- Run explicitly in a disposable Supabase project with Cron enabled, as the database owner.
select cron.schedule('editferry-prototype-reminders', '* * * * *',
  'select editferry_reminders.run_due()');
