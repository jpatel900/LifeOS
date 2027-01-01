-- In a disposable, migrated database, run with psql -v ON_ERROR_STOP=1.
-- Each scenario starts with a real approval. Only the provider is fictional.
begin;
do $$
declare
  u uuid := gen_random_uuid();
  a uuid := gen_random_uuid();
  c uuid := gen_random_uuid();
  t uuid;
  p uuid;
  b uuid;
  newer uuid;
  event_id text;
  scenario text;
  refused boolean;
  failures text[] := '{}';
  start_at_utc timestamptz := now() + interval '1 day';
  end_at_utc timestamptz := start_at_utc + interval '1 hour';
begin
  insert into public.areas(id,user_id,name,slug) values (a,u,'Fixture','late-placement');
  insert into public.google_calendar_connections(id,user_id,status,connected_at,
    credential_verified_at,first_write_warning_acknowledged_at,encrypted_refresh_token)
  values (c,u,'connected',now(),now(),now(),'fixture-only');
  perform set_config('request.jwt.claim.sub',u::text,true);

  foreach scenario in array array['unplanned','done','dropped','archived','rejected','superseded','replay'] loop
    set local role authenticated;
    insert into public.tasks(user_id,area_id,title,status)
    values(u,a,'Fixture','active') returning id into t;
    insert into public.time_block_proposals(user_id,area_id,task_id,proposed_start,proposed_end)
    values(u,a,t,start_at_utc,end_at_utc) returning id into p;
    event_id := 'lifeos'||replace(p::text,'-','');
    if scenario = 'unplanned' then
      b := (public.place_time_block(t,p,start_at_utc,end_at_utc,'Fixture',p::text)
        ->'block'->>'id')::uuid;
    end if;
    set local role service_role;
    perform public.claim_google_calendar_approval(u,p,t,start_at_utc,end_at_utc,c,now(),'primary','{}');
    if scenario = 'replay' then
      perform public.claim_google_calendar_approval(u,p,t,start_at_utc,end_at_utc,c,now(),'primary','{}');
    end if;
    set local role authenticated;
    if scenario = 'unplanned' then
      perform public.unplan_calendar_block(b);
    elsif scenario = 'replay' then
      b := (public.record_google_calendar_placement(p,event_id)->'block'->>'id')::uuid;
      update public.calendar_blocks set status='completed' where id=b;
      update public.tasks set status='done' where id=t;
    elsif scenario in ('rejected','superseded') then
      -- "Drop it" stays usable while Google answers. Placing another draft
      -- of the same task replaces this one.
      update public.time_block_proposals set status=scenario where id=p;
    else
      update public.tasks set status=scenario where id=t;
      -- The initial claim can be in flight when a task closes. A stale tab
      -- cannot start a second send even if it read the task before closing.
      set local role service_role;
      begin
        perform public.claim_google_calendar_approval(u,p,t,start_at_utc,end_at_utc,c,now(),'primary','{}');
        raise exception 'Claim accepted after task closed: %',scenario;
      exception when sqlstate 'PCA01' then null; end;
      set local role authenticated;
    end if;
    insert into public.time_block_proposals(user_id,area_id,task_id,proposed_start,proposed_end)
    values(u,a,t,start_at_utc+interval '1 day',end_at_utc+interval '1 day') returning id into newer;

    refused := false;
    begin
      perform public.record_google_calendar_placement(p,event_id);
    exception when sqlstate 'PCA01' then
      if scenario = 'replay' then raise; end if;
      refused := true;
    end;
    -- The app needs this exact code to say that the plan closed. Any other
    -- error stops this test.
    if refused is distinct from (scenario <> 'replay')
       or (scenario in ('rejected','superseded') and
         (select status from public.time_block_proposals where id=p) is distinct from scenario)
       or (select status from public.time_block_proposals where id=newer) is distinct from 'proposed'
       or (select status from public.tasks where id=t) is distinct from
          (case when scenario in ('unplanned','rejected','superseded') then 'active'
            when scenario = 'replay' then 'done' else scenario end)
       or (scenario <> 'replay' and exists(select 1 from public.calendar_blocks
         where proposal_id=p and google_event_id is not null))
       or (scenario = 'replay' and not exists(select 1 from public.calendar_blocks
         where id=b and status='completed' and google_event_id=event_id)) then
      failures := array_append(failures,scenario);
    end if;
  end loop;
  if cardinality(failures)>0 then
    raise exception 'Late answers changed a newer plan: %',failures;
  end if;

  -- An unknown draft is not a closed plan. It keeps its plain error.
  begin
    perform public.record_google_calendar_placement(gen_random_uuid(),'lifeosfixture');
    raise exception 'An unknown draft was placed';
  exception when raise_exception then
    if sqlerrm <> 'Planning proposal was not found.' then raise; end if;
  end;
end;
$$;
rollback;
