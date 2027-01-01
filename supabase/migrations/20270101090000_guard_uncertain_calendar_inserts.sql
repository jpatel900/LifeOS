-- Use the database clock for the one-hour reconciliation window. An older
-- server can still mark a lost POST or a retryable 404 as failed. Neither
-- should give a second proposal permission to send from one negative read.
-- No audit rewrites at install time. The existing service-only grants apply.
create or replace function public.guard_uncertain_calendar_insert()
returns trigger language plpgsql security invoker
set search_path = public, pg_temp
as $$
declare
  cutoff timestamptz := statement_timestamp() - interval '1 hour';
begin
  if tg_op = 'UPDATE' then
    -- A late poll must not downgrade a confirmed send or a real refusal.
    if old.result_status = 'succeeded' or (old.result_status = 'failed' and
       old.result_summary_json @> '{"provider_event_created":false}') then
      raise exception using errcode = 'PCA01', message = 'Calendar approval conflict';
    end if;
    if old.result_status = 'failed' then
      if new.result_status <> 'succeeded' then
        raise exception using errcode = 'PCA01', message = 'Calendar approval conflict';
      end if;
      -- An absence check may predate this late success. Serialize with the
      -- replacement claim and protect the same audit ID for another window.
      perform pg_advisory_xact_lock(hashtextextended('calendar-approval:' || old.user_id::text, 0));
      new.result_summary_json := new.result_summary_json ||
        jsonb_build_object('late_confirmation_at', clock_timestamp());
    elsif new.result_status = 'failed'
       and not (new.result_summary_json @> '{"provider_event_created":false}') then
      -- Only the new poller identifies a cancellation or an absent event
      -- that can no longer be retried. Recheck eligibility under DB time.
      -- Never set provider_event_created=false here: the claim RPC must
      -- still demand fresh absence evidence for this exact audit ID.
      if old.created_at > cutoff
         or not (new.result_summary_json @> '{"reconciled":true,"provider_event_id_present":false}')
         or not exists (
        select 1 from public.google_calendar_connections c
        left join public.time_block_proposals p
          on p.user_id = c.user_id and p.id::text = old.target_id
        where c.user_id = old.user_id
          -- Deletion alone cannot release a task. Require the original
          -- durable claim, verified calendar and a qualifying poll below.
          and (p.id is not null or (
            old.request_summary_json->>'proposal_id' = old.target_id
            and jsonb_typeof(old.request_summary_json->'claim_task_id') = 'string'
          ))
          and c.status = 'connected' and c.credential_verified_at = c.connected_at
          and c.id::text = old.request_summary_json->>'claim_connection_id'
          and c.calendar_id = old.request_summary_json->>'calendar_id'
          and c.connected_at = (old.request_summary_json->>'claim_connected_at')::timestamptz
          and (
            new.result_summary_json->>'release_reason' = 'cancelled'
            or (new.result_summary_json->>'release_reason' = 'not_retryable' and (
              p.id is null or p.status in ('superseded', 'rejected') or p.proposed_start <= statement_timestamp()
              or exists (
                select 1 from public.calendar_blocks b
                where b.user_id = p.user_id and b.proposal_id = p.id
                  and (
                    b.google_event_id = 'lifeos' || replace(old.target_id, '-', '')
                    or (b.google_event_id is null and b.status in ('cancelled','completed','missed'))
                  )
              )
            ))
          )
      ) then
        new.result_status := 'pending';
      end if;
    elsif new.result_status = 'succeeded' and new.result_summary_json @> '{"reconciled":true}'
          and old.created_at > cutoff then
      -- A shared event does not settle another tab's still-fresh attempt.
      new.result_status := 'pending';
    end if;
    return new;
  end if;

  if new.result_status <> 'pending' then
    return new;
  end if;

  -- Unplanning leaves the proposal accepted. A stale tab must not reserve
  -- that same time after its local block disappeared from Plan.
  if exists (
    select 1 from public.calendar_blocks b
    where b.user_id = new.user_id and b.proposal_id::text = new.target_id
      and b.google_event_id is null and b.status in ('cancelled','completed','missed')
  ) then
    raise exception using errcode = 'PCA01', message = 'Calendar approval conflict';
  end if;
  if new.request_summary_json->>'claim_task_id' is null then
    return new;
  end if;

  -- The task may have closed since the route read the proposal.
  if exists (
    select 1 from public.tasks t
    where t.user_id = new.user_id and t.id::text = new.request_summary_json->>'claim_task_id'
      and t.status in ('done','dropped','archived')
  ) then
    raise exception using errcode = 'PCA01', message = 'Calendar approval conflict';
  end if;

  -- The RPC bars pending siblings and rechecks the exact finished attempts.
  -- Cover recent pre-upgrade results too, without permanently freezing old
  -- failures. Raising here rolls back any tentative block retirement.
  if exists (
    select 1 from public.external_write_events e
    left join public.time_block_proposals p
      on p.user_id = e.user_id and p.id::text = e.target_id
    where e.user_id = new.user_id and e.provider = new.provider
      and e.operation = new.operation and e.target_type = new.target_type
      and e.target_id is distinct from new.target_id
      and (case when e.request_summary_json ? 'claim_task_id'
           then e.request_summary_json->>'claim_task_id' else p.task_id::text end)
          = new.request_summary_json->>'claim_task_id'
      and (
        (e.created_at > cutoff and (
          (e.result_status = 'failed' and
            not (e.result_summary_json @> '{"provider_event_created":false}'))
          or (e.result_status = 'succeeded' and e.result_summary_json @> '{"reconciled":true}')
        ))
        or (e.result_summary_json->>'late_confirmation_at')::timestamptz > cutoff
      )
  ) then
    raise exception using errcode = 'PCA01', message = 'Calendar approval conflict';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_uncertain_calendar_insert() from public, anon, authenticated;

create or replace trigger guard_uncertain_calendar_insert
before insert or update of result_status, result_summary_json on public.external_write_events
for each row when (
  new.provider = 'google_calendar' and new.operation = 'calendar.events.insert'
  and new.target_type = 'time_block_proposal'
)
execute function public.guard_uncertain_calendar_insert();
