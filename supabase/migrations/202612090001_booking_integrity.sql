-- Run as the database owner in the Supabase project used by the bot.
begin;

do $$
declare
  table_name text;
begin
  foreach table_name in array array['users', 'programs', 'program_sessions', 'applications',
                                    'application_sessions', 'bookings', 'booking_sessions', 'guides', 'admins']
  loop
    if to_regclass(format('public.%I', table_name)) is not null then
      execute format('alter table public.%I enable row level security', table_name);
      execute format('revoke all on table public.%I from public, anon, authenticated', table_name);
      execute format('grant select, insert, update, delete on table public.%I to service_role', table_name);
    end if;
  end loop;
end;
$$;

-- All write paths take the program lock before checking capacity. IDs are
-- passed as bigint and can reference either integer or bigint PKs.
create function public.dancebot_check_booking(
  p_program public.programs,
  p_user_id bigint,
  p_session_id bigint,
  p_session_ids jsonb,
  p_amount numeric
) returns bigint[]
language plpgsql security invoker set search_path = ''
as $$
declare
  ids bigint[] := array[]::bigint[];
  expected_price numeric := p_program.price;
  studio_now timestamp := now() at time zone 'Europe/Moscow';
begin
  if p_program.status is distinct from 'active' or p_program.type = 'individual'
     or (p_program.end_date is not null and p_program.end_date::date < studio_now::date) then
    raise exception using errcode = 'P0001', message = 'program_unavailable';
  end if;
  if p_user_id is null or p_user_id <= 0 then
    raise exception using errcode = 'P0001', message = 'invalid_user';
  end if;

  if exists (
    select 1 from public.bookings b
    where b.user_id = p_user_id and b.program_id = p_program.id
      and b.status::text in ('confirmed', 'paid')
  ) then
    raise exception using errcode = 'P0001', message = 'duplicate_booking';
  end if;

  if p_program.type = 'open_group' then
    if p_session_id is not null and coalesce(p_session_ids, '[]'::jsonb) = '[]'::jsonb then
      ids := array[p_session_id];
      expected_price := p_program.single_price;
    elsif p_session_id is null and jsonb_typeof(p_session_ids) = 'array' then
      select array_agg(distinct element::bigint) into ids
      from jsonb_array_elements_text(p_session_ids) as e(element);
      if jsonb_array_length(p_session_ids) <> 4 or cardinality(ids) is distinct from 4 then
        raise exception using errcode = 'P0001', message = 'invalid_sessions';
      end if;
    else
      raise exception using errcode = 'P0001', message = 'invalid_sessions';
    end if;

    if (select count(*) from public.program_sessions s
        where s.id = any(ids) and s.program_id = p_program.id
          and (s.session_date::date > studio_now::date
               or (s.session_date::date = studio_now::date
                   and case when s.session_time::text ~ '^([01]?[0-9]|2[0-3]):[0-5][0-9]'
                            then substring(s.session_time::text from '^[0-9]{1,2}:[0-9]{2}')::time > studio_now::time
                            else false end))) <> cardinality(ids) then
      raise exception using errcode = 'P0001', message = 'invalid_sessions';
    end if;

    if p_program.max_participants is null or p_program.max_participants <= 0 or exists (
      select 1 from unnest(ids) as selected(session_id)
      where (select count(*) from public.bookings b
             where b.program_id = p_program.id and b.status::text in ('confirmed', 'paid')
               and (b.session_id = selected.session_id or exists (
                 select 1 from public.booking_sessions bs
                 where bs.booking_id = b.id and bs.session_id = selected.session_id
               ))) >= p_program.max_participants
    ) then
      raise exception using errcode = 'P0001', message = 'no_places';
    end if;
  else
    if p_session_id is not null or coalesce(p_session_ids, '[]'::jsonb) <> '[]'::jsonb then
      raise exception using errcode = 'P0001', message = 'invalid_sessions';
    end if;
    if p_program.max_participants is null or p_program.max_participants <= 0 or
      (select count(*) from public.bookings b where b.program_id = p_program.id
       and b.status::text in ('confirmed', 'paid')) >= p_program.max_participants then
      raise exception using errcode = 'P0001', message = 'no_places';
    end if;
  end if;

  if expected_price is null or expected_price <= 0 or p_amount is distinct from expected_price then
    raise exception using errcode = 'P0001', message = 'price_changed';
  end if;
  return ids;
end;
$$;

create function public.dancebot_create_application(p_application jsonb)
returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  draft public.applications := jsonb_populate_record(null::public.applications, p_application);
  program public.programs;
  existing public.applications;
  created public.applications;
begin
  select * into program from public.programs where id = draft.program_id for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'program_unavailable';
  end if;

  select * into existing from public.applications
  where user_id = draft.user_id and program_id = draft.program_id and status::text in ('pending', 'approved')
  order by id limit 1;
  if found then
    return jsonb_build_object('application', to_jsonb(existing), 'created', false);
  end if;

  perform public.dancebot_check_booking(
    program, draft.user_id, draft.session_id, to_jsonb(draft.session_ids), draft.amount
  );
  insert into public.applications
    (program_id, user_id, user_name, user_phone, user_notes, payment_method,
     session_id, session_ids, amount, status, created_at, updated_at)
  values
    (draft.program_id, draft.user_id, draft.user_name, draft.user_phone, draft.user_notes,
     draft.payment_method, draft.session_id, draft.session_ids, draft.amount, 'pending', now(), now())
  returning * into created;
  return jsonb_build_object('application', to_jsonb(created), 'created', true);
end;
$$;

create function public.dancebot_confirm_payment(p_application_id bigint)
returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  app public.applications;
  program public.programs;
  booking public.bookings;
  session_ids bigint[];
begin
  select * into app from public.applications where id = p_application_id for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'application_missing';
  end if;
  if app.status = 'paid' then
    if exists (select 1 from public.bookings where application_id = app.id) then
      return null;
    end if;
    -- Old deployments could mark an application paid before inserting a booking.
    -- Rebuild it only if it still passes all ordinary booking checks.
  elsif app.status::text not in ('pending', 'approved') then
    raise exception using errcode = 'P0001', message = 'application_closed';
  end if;

  select * into program from public.programs where id = app.program_id for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'program_unavailable';
  end if;
  session_ids := public.dancebot_check_booking(
    program, app.user_id, app.session_id, to_jsonb(app.session_ids), app.amount
  );

  insert into public.bookings
    (application_id, program_id, user_id, user_name, user_phone, amount, session_id,
     status, payment_status, created_at, updated_at)
  values
    (app.id, app.program_id, app.user_id, app.user_name, app.user_phone, app.amount,
     app.session_id, 'confirmed', 'paid', now(), now())
  returning * into booking;

  if app.session_id is null then
    insert into public.booking_sessions (booking_id, session_id)
    select booking.id, id from unnest(session_ids) as selected(id);
  end if;

  update public.applications set status = 'paid', updated_at = now() where id = app.id;
  update public.programs p
  set current_participants = least(p.max_participants,
    (select count(*) from public.bookings b where b.program_id = p.id and b.status::text in ('confirmed', 'paid'))),
      updated_at = now()
  where p.id = program.id;
  return to_jsonb(booking);
end;
$$;

create function public.dancebot_create_program(p_program jsonb, p_sessions jsonb)
returns bigint
language plpgsql security invoker set search_path = ''
as $$
declare
  draft public.programs := jsonb_populate_record(null::public.programs, p_program);
  new_id bigint;
begin
  if draft.type in ('intensive', 'open_group') and coalesce(jsonb_array_length(p_sessions), 0) < 1 then
    raise exception using errcode = 'P0001', message = 'invalid_sessions';
  end if;
  insert into public.programs
    (type, title, description, start_date, end_date, duration_minutes, schedule,
     price, single_price, max_participants, current_participants, group_link, status)
  values
    (draft.type, draft.title, draft.description, draft.start_date, draft.end_date,
     draft.duration_minutes, draft.schedule, draft.price, draft.single_price,
     draft.max_participants, 0, draft.group_link, 'active')
  returning id into new_id;
  insert into public.program_sessions (program_id, session_date, session_time)
  select distinct new_id, s.session_date, s.session_time
  from jsonb_populate_recordset(null::public.program_sessions, p_sessions) as s;
  return new_id;
end;
$$;

revoke all on function public.dancebot_create_program(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.dancebot_create_program(jsonb, jsonb) to service_role;
revoke all on function public.dancebot_check_booking(public.programs, bigint, bigint, jsonb, numeric)
  from public, anon, authenticated;
revoke all on function public.dancebot_create_application(jsonb) from public, anon, authenticated;
revoke all on function public.dancebot_confirm_payment(bigint) from public, anon, authenticated;
grant execute on function public.dancebot_check_booking(public.programs, bigint, bigint, jsonb, numeric) to service_role;
grant execute on function public.dancebot_create_application(jsonb) to service_role;
grant execute on function public.dancebot_confirm_payment(bigint) to service_role;

notify pgrst, 'reload schema';
commit;
