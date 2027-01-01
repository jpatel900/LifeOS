-- psql, isolated migrated PostgreSQL 15+. A deployment retry must be safe.
\set ON_ERROR_STOP on
begin;
\ir ../migrations/20270101090000_guard_uncertain_calendar_inserts.sql
\ir ../migrations/20270101090000_guard_uncertain_calendar_inserts.sql
do $$
begin
  if (select count(*) from pg_trigger
      where tgrelid = 'public.external_write_events'::regclass
        and tgfoid = 'public.guard_uncertain_calendar_insert()'::regprocedure
        and tgenabled = 'O') <> 1 then
    raise exception 'Expected one enabled insert guard';
  end if;
  if has_function_privilege('authenticated','public.guard_uncertain_calendar_insert()', 'execute')
     or has_function_privilege('anon','public.guard_uncertain_calendar_insert()', 'execute') then
    raise exception 'Reinstall exposed the guard';
  end if;
end;
$$;
rollback;
