-- psql -v ON_ERROR_STOP=1 on disposable, migrated PostgreSQL.
-- A deleted draft cannot be retried. Its audit still reserves the task until
-- the original calendar is checked twice, just like a rejected draft.
begin;
do $$
declare
  u uuid := gen_random_uuid();
  a uuid := gen_random_uuid();
  t uuid := gen_random_uuid();
  p uuid := gen_random_uuid();
  sibling uuid := gen_random_uuid();
  c uuid := gen_random_uuid();
  attempt uuid;
  origin timestamptz := now();
  starts timestamptz := now()+interval '3 days';
  ends timestamptz := starts+interval '1 hour';
  poll jsonb := '{"reconciled":true,"provider_event_id_present":false,"release_reason":"not_retryable"}';
  saved text;
begin
  insert into public.areas(id,user_id,name,slug) values(a,u,'Fixture','deleted-approval');
  insert into public.tasks(id,user_id,area_id,title) values(t,u,a,'Task');
  insert into public.time_block_proposals(id,user_id,area_id,task_id,proposed_start,proposed_end)
    values(p,u,a,t,starts,ends),(sibling,u,a,t,starts,ends);
  insert into public.google_calendar_connections(id,user_id,status,connected_at,
    credential_verified_at,first_write_warning_acknowledged_at,encrypted_refresh_token)
  values(c,u,'connected',origin,origin,origin,'fixture-only');
  set local role service_role;
  attempt := (public.claim_google_calendar_approval(u,p,t,starts,ends,c,origin,'primary','{}')->>'id')::uuid;
  set local role authenticated;
  perform set_config('request.jwt.claim.sub',u::text,true);
  delete from public.time_block_proposals where id=p;
  if not found then raise exception 'Expected the fixture to be deleted'; end if;
  set local role service_role;

  update public.external_write_events set result_status='failed',result_summary_json=poll
    where id=attempt returning result_status into saved;
  if saved <> 'pending' then raise exception 'Young claim released'; end if;
  update public.external_write_events set created_at=now()-interval '2 hours' where id=attempt;
  update public.google_calendar_connections set connected_at=origin+interval '1 day',
    credential_verified_at=origin+interval '1 day' where id=c;
  update public.external_write_events set result_status='failed',result_summary_json=poll
    where id=attempt returning result_status into saved;
  if saved <> 'pending' then raise exception 'Reconnect released original claim'; end if;
  update public.google_calendar_connections set connected_at=origin,credential_verified_at=origin where id=c;

  update public.external_write_events set result_status='failed',result_summary_json=poll
    where id=attempt returning result_status into saved;
  if saved is distinct from 'failed' then raise exception 'Deleted draft still reserves task forever'; end if;
  begin
    perform public.claim_google_calendar_approval(u,sibling,t,starts,ends,c,origin,'primary','{}');
    raise exception 'Released on a single negative read';
  exception when sqlstate 'PCA01' then null; end;
  perform public.claim_google_calendar_approval(u,sibling,t,starts,ends,c,origin,'primary','{}',array[attempt]);
end;
$$;
rollback;
