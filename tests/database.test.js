const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { readFileSync } = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');

let db;
let first;
let second;

before(async () => {
  db = new PGlite();
  await db.exec(readFileSync('tests/fixtures/schema.sql', 'utf8'));
  await db.exec(readFileSync('supabase/migrations/202612090001_booking_integrity.sql', 'utf8'));
  await db.exec(readFileSync('supabase/migrations/202612090002_payment_reservations.sql', 'utf8'));
  await db.exec(`
    insert into users (id) values (1), (2), (3), (4);
    insert into programs (id, type, price, single_price, max_participants)
      values (1, 'open_group', 4000, 1200, 1), (2, 'group', 800, null, 3);
    insert into program_sessions (id, program_id, session_date, session_time)
      select n, 1, current_date + n, '18:00' from generate_series(1, 5) n;
    insert into program_sessions values
      (99, 2, current_date + 3, '18:00'), (90, 1, current_date - 3, '18:00');
    insert into users (id) select n from generate_series(40, 49) n;
    insert into programs (id, type, price, single_price, max_participants) values
      (40, 'group', 800, null, 1), (41, 'group', 800, null, 1),
      (42, 'open_group', 4000, 1200, 1), (43, 'group', 800, null, 2),
      (44, 'group', 800, null, 1), (45, 'group', 800, null, 1);
    insert into program_sessions (id, program_id, session_date, session_time)
      select n + 60, 42, current_date + n, '18:00' from generate_series(1, 5) n;
    alter table programs alter column id restart with 100;
    alter table program_sessions alter column id restart with 100;
    set role service_role;
  `);
});
after(async () => { await db?.close(); });

async function createApplication(program, user, selection = {}) {
  const { rows } = await db.query('select public.dancebot_create_application($1::jsonb) as result', [
    JSON.stringify({ program_id: program, user_id: user, user_name: 'Ученик', user_phone: '+79990000000',
      amount: program === 2 ? 800 : 4000, ...selection }),
  ]);
  return rows[0].result;
}

async function confirm(id) {
  return (await db.query('select public.dancebot_confirm_payment($1) as result', [id])).rows[0].result;
}

test('application validation rejects past, foreign and repeated dates and incorrect prices', async () => {
  await assert.rejects(createApplication(1, 1, { session_ids: [1, 2, 3, 99] }), /invalid_sessions/);
  await assert.rejects(createApplication(1, 1, { session_ids: [1, 2, 3, 90] }), /invalid_sessions/);
  await assert.rejects(createApplication(1, 1, { session_ids: [1, 2, 2, 3] }), /invalid_sessions/);
  await assert.rejects(createApplication(1, 1, { session_id: 1 }), /price_changed/);
});

test('repeated application returns existing row; approval books all four dates once', async () => {
  first = await createApplication(1, 1, { session_ids: [1, 2, 3, 4] });
  second = await createApplication(1, 2, { session_id: 1, amount: 1200 });
  assert.equal(first.created, true);
  assert.deepEqual(await createApplication(1, 1, { session_ids: [1, 2, 3, 4] }),
    { created: false, application: first.application });
  const booking = await confirm(first.application.id);
  assert.equal(await confirm(first.application.id), null);
  assert.deepEqual(
    (await db.query('select session_id from booking_sessions where booking_id = $1 order by session_id', [booking.id]))
      .rows.map(row => Number(row.session_id)),
    [1, 2, 3, 4]
  );
  assert.equal((await db.query('select current_participants from programs where id = 1')).rows[0].current_participants, 1);
});

test('single booking and pass share capacity; rejected application stays closed', async () => {
  await assert.rejects(confirm(second.application.id), /no_places/);
  const { rows: [app] } = await db.query('select status from applications where id = $1', [second.application.id]);
  assert.equal(app.status, 'pending');
  await db.query("update applications set status = 'rejected' where id = $1", [second.application.id]);
  await assert.rejects(confirm(second.application.id), /application_closed/);
  const differentDate = await createApplication(1, 2, { session_id: 5, amount: 1200 });
  assert.equal(Number((await confirm(differentDate.application.id)).session_id), 5);
});

test('a failure writing a selected date rolls back the booking and the payment status', async () => {
  await db.exec(`
    reset role;
    insert into programs (id, type, price, max_participants) values (3, 'open_group', 4000, 2);
    insert into program_sessions (id, program_id, session_date, session_time)
      select n + 50, 3, current_date + n, '18:00' from generate_series(1, 4) n;
    alter table booking_sessions add constraint fixture_reject_session check (session_id <> 54);
    set role service_role;
  `);
  const { application } = await createApplication(3, 4, { session_ids: [51, 52, 53, 54], amount: 4000 });
  await assert.rejects(confirm(application.id), /fixture_reject_session/);
  assert.equal((await db.query('select status from applications where id = $1', [application.id])).rows[0].status, 'pending');
  assert.equal((await db.query('select id from bookings where application_id = $1', [application.id])).rows.length, 0);
  assert.equal((await db.query('select current_participants from programs where id = 3')).rows[0].current_participants, 0);
});

test('legacy paid row without a booking can be repaired once', async () => {
  const { application } = await createApplication(2, 3);
  await db.query("update applications set status = 'paid' where id = $1", [application.id]);
  assert.equal(Number((await confirm(application.id)).application_id), application.id);
  assert.equal(await confirm(application.id), null);
});

test('publishing a program deduplicates its dates and rolls back on an invalid session', async () => {
  const program = JSON.stringify({ type: 'open_group', title: 'Open group', price: 4000, max_participants: 12 });
  const session = { session_date: '2099-05-08', session_time: '18:00' };
  const create = sessions => db.query('select dancebot_create_program($1::jsonb, $2::jsonb) as id',
    [program, JSON.stringify(sessions)]);
  const { rows: [{ id }] } = await create([session, session]);
  const dates = await db.query('select * from program_sessions where program_id = $1', [id]);
  assert.equal(dates.rows.length, 1);
  await assert.rejects(create([{ session_date: session.session_date }]), /null value/);
  assert.equal((await db.query("select id from programs where title = 'Open group'")).rows.length, 1);
});

test('public API roles have no direct table or RPC access', async () => {
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`set role ${role}`);
    await assert.rejects(db.query('select * from applications'), /permission denied/);
    await assert.rejects(db.query('select public.dancebot_confirm_payment(1)'), /permission denied/);
    await assert.rejects(db.query("select public.dancebot_reserve_payment('{}')"), /permission denied/);
    await assert.rejects(db.query('select public.dancebot_report_payment(1, 1)'), /permission denied/);
  }
  await db.exec('set role service_role');
});


async function rpc(sql, params) {
  return (await db.query(sql, params)).rows[0].result;
}

function reserve(programId, userId, selection = {}) {
  return rpc('select public.dancebot_reserve_payment($1::jsonb) as result', [
    JSON.stringify({ program_id: programId, user_id: userId, user_name: 'Ученица',
      user_phone: '+79990000000', amount: 800, ...selection }),
  ]);
}

function report(app, userId) {
  return rpc('select public.dancebot_report_payment($1, $2) as result', [app.id, userId]);
}

function release(app, userId) {
  return rpc('select public.dancebot_release_reservation($1, $2) as result', [app.id, userId]);
}

test('a reservation protects the last place, has one owner and is idempotent', async () => {
  const app = await reserve(40, 40);
  assert.ok(Date.parse(app.payment_hold_until) > Date.now());
  assert.equal((await reserve(40, 40)).id, app.id);
  await assert.rejects(reserve(40, 41), /no_places/);
  await assert.rejects(reserve(41, 40), /payment_hold_open/);
  await assert.rejects(confirm(app.id), /payment_not_reported/);
  await assert.rejects(rpc('select public.dancebot_archive_program(40) as result', []), /program_has_open_payments/);
  await assert.rejects(report(app, 41), /application_missing/);
  assert.equal(await release(app, 41), false);

  assert.equal((await report(app, 40)).changed, true);
  assert.equal((await report(app, 40)).changed, false);
  assert.equal(await release(app, 40), false);
  // Simulate an administrator reviewing a payment after the deadline and a price edit.
  await db.query(`update applications set payment_hold_until = now() - interval '3 min',
    payment_reported_at = now() - interval '4 min' where id = $1`, [app.id]);
  await db.query('update programs set price = 950 where id = 40');
  await assert.rejects(reserve(40, 41, { amount: 950 }), /no_places/);
  assert.equal((await confirm(app.id)).amount, 800);
  assert.equal(await confirm(app.id), null);
});

test('late transfers reach the queue without reclaiming an expired place', async () => {
  const old = await reserve(41, 41);
  await db.query("update applications set payment_hold_until = now() - interval '1 min' where id = $1", [old.id]);
  const newHold = await reserve(41, 42);
  const { application, changed } = await report(old, 41);
  assert.equal(changed, true);
  assert.ok(Date.parse(application.payment_reported_at) > Date.parse(application.payment_hold_until));
  await assert.rejects(confirm(old.id), /no_places/);
  assert.equal(await release(newHold, 42), true);
  assert.equal(Number((await confirm(old.id)).application_id), old.id);
});

test('four-date holds affect each selected date and leave other dates open', async () => {
  const options = { amount: 4000, session_ids: [61, 62, 63, 64] };
  const pass = await reserve(42, 43, options);
  const { rows } = await db.query('select * from public.dancebot_session_availability(42)');
  assert.deepEqual(rows.map(row => row.free_places), [0, 0, 0, 0, 1]);
  await assert.rejects(reserve(42, 44, { amount: 1200, session_id: 62 }), /no_places/);
  const single = await reserve(42, 44, { amount: 1200, session_id: 65 });
  assert.equal(await release(pass, 43), true);
  assert.equal(await release(pass, 43), false);
  assert.equal((await reserve(42, 45, { amount: 1200, session_id: 62 })).session_id, 62);
  await assert.rejects(report(pass, 43), /application_closed/);
  assert.equal(await release(single, 44), true);
});

test('archive succeeds after unpaid reservations expire and restricts very old payment reports', async () => {
  const old = await reserve(44, 47);
  await db.query("update applications set payment_hold_until = now() - interval '8 days' where id = $1", [old.id]);
  assert.equal(await rpc('select public.dancebot_archive_program(44) as result', []), true);
  await assert.rejects(report(old, 47), /payment_too_old/);
  await assert.rejects(reserve(44, 48), /program_unavailable/);
});
