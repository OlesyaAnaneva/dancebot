begin;

alter table public.users add column phone_verified_at timestamptz;

alter table public.applications
  add column payment_hold_until timestamptz,
  add column payment_reported_at timestamptz;

create index dancebot_pending_applications_program
  on public.applications (program_id) where status in ('pending', 'approved');
create index dancebot_pending_applications_user
  on public.applications (user_id) where status in ('pending', 'approved');

-- NULL hold dates identify requests submitted by earlier versions.
-- A reported payment preserves its hold only if it was reported on time.
create function public.dancebot_available_places(
  p_program_id bigint, p_session_id bigint, p_ignore_application bigint
) returns integer
language sql security invoker set search_path = ''
as $$
  select greatest(0, coalesce(p.max_participants, 0) - (
    select count(*) from public.bookings b
    where b.program_id = p.id and b.status::text in ('confirmed', 'paid')
      and (p_session_id is null or b.session_id = p_session_id or exists (
        select 1 from public.booking_sessions bs
        where bs.booking_id = b.id and bs.session_id = p_session_id
      ))
  ) - (
    select count(*) from public.applications a
    where a.program_id = p.id and a.id is distinct from p_ignore_application
      and a.status::text in ('pending', 'approved') and a.payment_hold_until is not null
      and ((a.payment_reported_at is null and a.payment_hold_until > clock_timestamp())
        or a.payment_reported_at <= a.payment_hold_until)
      and (p_session_id is null or a.session_id = p_session_id
        or to_jsonb(a.session_ids) @> jsonb_build_array(p_session_id))
  ))::integer
  from public.programs p where p.id = p_program_id;
$$;

create function public.dancebot_check_reservations(
  p_program_id bigint, p_session_ids bigint[], p_ignore_application bigint
) returns void
language plpgsql security invoker set search_path = ''
as $$
begin
  if (cardinality(p_session_ids) = 0
       and public.dancebot_available_places(p_program_id, null, p_ignore_application) = 0)
     or exists (
       select 1 from unnest(p_session_ids) as selected(id)
       where public.dancebot_available_places(p_program_id, selected.id, p_ignore_application) = 0
     ) then
    raise exception using errcode = 'P0001', message = 'no_places';
  end if;
end;
$$;

create function public.dancebot_session_availability(p_program_id bigint)
returns table (id bigint, session_date date, session_time text, free_places integer)
language sql security invoker set search_path = ''
as $$
  select s.id::bigint, s.session_date::date, s.session_time::text,
         public.dancebot_available_places(p_program_id, s.id, null)
  from public.program_sessions s
  where s.program_id = p_program_id and s.session_date::date >= (now() at time zone 'Europe/Moscow')::date
  order by s.session_date, s.session_time, s.id;
$$;

create function public.dancebot_reserve_payment(p_application jsonb)
returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  draft public.applications := jsonb_populate_record(null::public.applications, p_application);
  program public.programs;
  app public.applications;
  ids bigint[];
  deadline timestamptz;
  first_start timestamptz;
begin
  perform 1 from public.users where id = draft.user_id for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'invalid_user';
  end if;
  select * into program from public.programs where id = draft.program_id for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'program_unavailable';
  end if;

  select * into app from public.applications
  where user_id = draft.user_id and program_id = draft.program_id and status in ('pending', 'approved')
    and (payment_hold_until is null or payment_reported_at is not null or payment_hold_until > clock_timestamp())
  order by id desc limit 1;
  if found then return to_jsonb(app); end if;

  if exists (
    select 1 from public.applications
    where user_id = draft.user_id and status in ('pending', 'approved')
      and payment_hold_until > clock_timestamp() and payment_reported_at is null
  ) then
    raise exception using errcode = 'P0001', message = 'payment_hold_open';
  end if;
  if (select count(*) from public.applications
      where user_id = draft.user_id and status in ('pending', 'approved')
        and (payment_hold_until is null or payment_reported_at is not null)) >= 3 then
    raise exception using errcode = 'P0001', message = 'payment_review_limit';
  end if;

  ids := public.dancebot_check_booking(program, draft.user_id, draft.session_id,
    to_jsonb(draft.session_ids), draft.amount);
  perform public.dancebot_check_reservations(program.id, ids, null);
  deadline := clock_timestamp() + interval '240 minutes';

  select min(starts_at) into first_start
  from (
    select (s.session_date::date + case when s.session_time::text ~ '^([01]?[0-9]|2[0-3]):[0-5][0-9]'
      then substring(s.session_time::text from '^[0-9]{1,2}:[0-9]{2}')::time end)
      at time zone 'Europe/Moscow' as starts_at
    from public.program_sessions s where s.program_id = program.id
      and (cardinality(ids) = 0 or s.id = any(ids))
  ) times where starts_at > clock_timestamp();
  deadline := least(deadline, first_start);
  if deadline < clock_timestamp() + interval '2 minutes' then
    raise exception using errcode = 'P0001', message = 'invalid_sessions';
  end if;

  insert into public.applications
    (program_id, user_id, user_name, user_phone, user_notes, payment_method,
     session_id, session_ids, amount, status, payment_hold_until, created_at, updated_at)
  values
    (draft.program_id, draft.user_id, draft.user_name, draft.user_phone, draft.user_notes,
     draft.payment_method, draft.session_id, draft.session_ids, draft.amount, 'pending', deadline, now(), now())
  returning * into app;
  return to_jsonb(app);
end;
$$;

create function public.dancebot_report_payment(p_application_id bigint, p_user_id bigint)
returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  app public.applications;
  reported timestamptz;
begin
  select * into app from public.applications where id = p_application_id and user_id = p_user_id for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'application_missing';
  end if;
  if app.status::text not in ('pending', 'approved', 'paid') then
    raise exception using errcode = 'P0001', message = 'application_closed';
  end if;
  if app.payment_hold_until is null or app.payment_reported_at is not null or app.status = 'paid' then
    return jsonb_build_object('application', to_jsonb(app), 'changed', false);
  end if;
  -- The timestamp is taken after acquiring the capacity lock. A report cannot
  -- restore an expired hold after a concurrent reservation takes its place.
  perform 1 from public.programs where id = app.program_id for update;
  reported := clock_timestamp();
  if app.payment_hold_until < reported - interval '7 days' then
    raise exception using errcode = 'P0001', message = 'payment_too_old';
  end if;
  update public.applications set payment_reported_at = reported, updated_at = reported
  where id = app.id returning * into app;
  return jsonb_build_object('application', to_jsonb(app), 'changed', true);
end;
$$;

create function public.dancebot_release_reservation(p_application_id bigint, p_user_id bigint)
returns boolean
language plpgsql security invoker set search_path = ''
as $$
begin
  update public.applications set status = 'rejected', updated_at = clock_timestamp()
  where id = p_application_id and user_id = p_user_id and status = 'pending'
    and payment_hold_until is not null and payment_reported_at is null;
  return found;
end;
$$;

create or replace function public.dancebot_confirm_payment(p_application_id bigint)
returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  app public.applications;
  program public.programs;
  validation_program public.programs;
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

  if app.payment_hold_until is not null and app.payment_reported_at is null then
    raise exception using errcode = 'P0001', message = 'payment_not_reported';
  end if;
  select * into program from public.programs where id = app.program_id for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'program_unavailable';
  end if;
  validation_program := program;
  if app.payment_hold_until is not null then
    -- A transfer is checked against the amount shown with the reservation.
    if app.session_id is not null then
      validation_program.single_price := app.amount;
    else
      validation_program.price := app.amount;
    end if;
  end if;
  session_ids := public.dancebot_check_booking(
    validation_program, app.user_id, app.session_id, to_jsonb(app.session_ids), app.amount
  );
  perform public.dancebot_check_reservations(program.id, session_ids, app.id);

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

revoke all on function public.dancebot_available_places(bigint, bigint, bigint) from public, anon, authenticated;
grant execute on function public.dancebot_available_places(bigint, bigint, bigint) to service_role;
revoke all on function public.dancebot_check_reservations(bigint, bigint[], bigint) from public, anon, authenticated;
grant execute on function public.dancebot_check_reservations(bigint, bigint[], bigint) to service_role;
revoke all on function public.dancebot_session_availability(bigint) from public, anon, authenticated;
grant execute on function public.dancebot_session_availability(bigint) to service_role;
revoke all on function public.dancebot_reserve_payment(jsonb) from public, anon, authenticated;
grant execute on function public.dancebot_reserve_payment(jsonb) to service_role;
revoke all on function public.dancebot_report_payment(bigint, bigint) from public, anon, authenticated;
grant execute on function public.dancebot_report_payment(bigint, bigint) to service_role;
revoke all on function public.dancebot_release_reservation(bigint, bigint) from public, anon, authenticated;
grant execute on function public.dancebot_release_reservation(bigint, bigint) to service_role;

create function public.dancebot_archive_program(p_program_id bigint)
returns boolean
language plpgsql security invoker set search_path = ''
as $$
begin
  perform 1 from public.programs where id = p_program_id for update;
  if not found then return false; end if;
  if exists (
    select 1 from public.applications where program_id = p_program_id and status in ('pending', 'approved')
      and (payment_hold_until is null or payment_reported_at is not null or payment_hold_until > clock_timestamp())
  ) then
    raise exception using errcode = 'P0001', message = 'program_has_open_payments';
  end if;
  update public.programs set status = 'deleted', updated_at = clock_timestamp()
  where id = p_program_id and status is distinct from 'deleted';
  return found;
end;
$$;

revoke all on function public.dancebot_archive_program(bigint) from public, anon, authenticated;
grant execute on function public.dancebot_archive_program(bigint) to service_role;

notify pgrst, 'reload schema';
commit;
