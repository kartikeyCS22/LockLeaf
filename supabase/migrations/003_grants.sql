-- LockLeaf: table privileges for signed-in users. RLS policies still decide WHICH rows each user can touch.
-- Fixes "permission denied for table ..." on projects that do not auto-grant new public tables.
grant usage on schema public to authenticated;
grant select, update                 on public.profiles          to authenticated;
grant select, insert, update, delete on public.folders           to authenticated;
grant select, insert, update, delete on public.documents         to authenticated;
grant select, insert, delete         on public.favorites         to authenticated;
grant select, insert, update, delete on public.recent_activity   to authenticated;
grant select                        on public.audit_logs        to authenticated;  -- writes use trusted triggers / RPC only
-- document_versions and share_links are not used yet, so they stay closed to the browser.
