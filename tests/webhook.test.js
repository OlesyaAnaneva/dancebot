const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { createWebhookHandler } = require('../dist/webhook');

test('Supabase client initializes without a native WebSocket', () => {
  execFileSync(process.execPath, ['-e', `
    globalThis.WebSocket = undefined;
    const { supabase } = require('./dist/database/supabase');
    supabase.from('programs').select('id');
  `], {
    env: {
      ...process.env, NODE_ENV: 'test', BOT_MODE: 'webhook',
      TELEGRAM_BOT_TOKEN: 'unused-test-token', SUPABASE_URL: 'https://supabase.invalid',
      SUPABASE_KEY: 'sb_secret_test',
    },
    timeout: 10_000,
  });
});

async function serve(t, secret, handleUpdate) {
  const app = express();
  const { authenticate, receive } = createWebhookHandler(secret, handleUpdate);
  app.post('/api/bot', authenticate, express.json({ limit: '128kb' }), receive);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  return (body, token = secret, contentType = 'application/json') => fetch(
    `http://127.0.0.1:${server.address().port}/api/bot`, {
      method: 'POST',
      headers: { 'content-type': contentType, 'X-Telegram-Bot-Api-Secret-Token': token },
      body,
    }
  );
}

test('webhook rejects missing or incorrect authentication and malformed bodies', async t => {
  const send = await serve(t, 'local-test-secret', () => assert.fail('update dispatched unexpectedly'));
  assert.equal((await send('{}', '')).status, 403);
  assert.equal((await send('{}', 'local-test-secreu')).status, 403);
  assert.equal((await send('{}', undefined, 'text/plain')).status, 415);
  assert.equal((await send('{}')).status, 400);
  assert.equal((await send('{"update_id":1,"message":null}')).status, 400);
});

test('webhook fails closed without a configured secret', async t => {
  const send = await serve(t, '', () => assert.fail('update dispatched unexpectedly'));
  assert.equal((await send('{"update_id":10}')).status, 403);
});

test('HTTP waits for dispatch and coalesces concurrent and repeated delivery', async t => {
  let handled = 0;
  let release;
  let dispatchStarted;
  const started = new Promise(resolve => { dispatchStarted = resolve; });
  const send = await serve(t, 'local-test-secret', async () => {
    handled++;
    dispatchStarted();
    await new Promise(resolve => { release = resolve; });
  });
  const body = '{"update_id":10}';
  let replied = false;
  const first = send(body).then(response => { replied = true; return response; });
  await started;
  assert.equal(replied, false);
  const second = send(body);
  release();
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  assert.equal((await send(body)).status, 200);
  assert.equal(handled, 1);
});

test('transient error allows another delivery of the same update', async t => {
  let calls = 0;
  const send = await serve(t, 'local-test-secret', async () => {
    if (++calls === 1) throw new Error('temporary');
  });
  assert.equal((await send('{"update_id":11}')).status, 500);
  assert.equal((await send('{"update_id":11}')).status, 200);
  assert.equal(calls, 2);
});
