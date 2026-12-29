import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { start } from '../server.mjs';

// No ngrok traffic, Codex process, user credentials or real conversation history.
class FixtureEngine {
  account = 'test';
  live = new Map();
  rpc = { close() {} };
  sends = 0;
  async ready() {}
  async list() {
    return { threads: [] };
  }
  async models() {
    return { choices: [] };
  }
  async send() {
    this.sends++;
    return { id: randomUUID() };
  }
}
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pocket-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'state');
  const app = await start({
    folder,
    workspace: join(root, 'project'),
    port: 0,
    EngineClass: FixtureEngine,
  });
  t.after(() => app.shutdown());
  const host = 'https://phone.example.invalid';
  const post = (route, data = {}, local = false, headers = {}) =>
    new Promise((resolve, reject) => {
      const origin = local ? app.local : host;
      const req = request(
        {
          host: '127.0.0.1',
          port: local ? new URL(app.local).port : app.mobilePort,
          path: route,
          method: 'POST',
          headers: {
            Host: new URL(origin).host,
            Origin: origin,
            'X-Pocket': '1',
            'Content-Type': 'application/json',
            ...headers,
          },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (part) => (body += part));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              data: JSON.parse(body),
              cookie: res.headers['set-cookie']?.[0],
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(data));
    });
  const ctl = async (op, data) => {
    const r = await post('/control/' + op, data, true);
    assert.equal(r.status, 200);
    return r.data;
  };
  return { app, host, folder, post, ctl };
}

test('new profile starts locally with history and remote access off', async (t) => {
  const { app, post, ctl } = await fixture(t);
  const info = await ctl('state');
  assert.equal(info.phase, 'off');
  assert.equal(info.history, false);
  assert.equal(info.saved, false);
  assert.equal(info.devices.length, 0);
  assert.equal((await fetch(app.local)).status, 200);
  assert.equal((await post('/api/list')).status, 403);
});

test('separate origins and pairing attempt budget', async (t) => {
  const { app, host, post, ctl } = await fixture(t);
  app.tunnel.url = host;
  assert.equal((await post('/control/state', {}, true, { Origin: host })).status, 403);
  assert.equal((await post('/control/state', {}, true, { Host: 'other.invalid' })).status, 403);
  assert.equal((await post('/api/list')).status, 401);
  assert.equal((await post('/api/send')).status, 401);
  await ctl('pair');
  const { pair } = await ctl('state');
  assert.match(pair.qr, /^data:image\/gif/);
  for (let i = 0; i < 6; i++) assert.equal((await post('/auth/request', { pin: 'wrong' })).status, 403);
  assert.equal((await post('/auth/request', { pin: pair.pin })).status, 403);
  assert.equal(app.engine.sends, 0);
});

test('one-time pairing requires local confirmation and supports revocation', async (t) => {
  const { app, host, folder, post, ctl } = await fixture(t);
  app.tunnel.url = host;
  await ctl('pair');
  const { pin } = (await ctl('state')).pair;
  const {
    data: { secret, code },
  } = await post('/auth/request', { pin });
  assert.equal((await post('/auth/request', { pin })).status, 403);
  const pending = (await ctl('state')).pending;
  assert.equal(code, pending.code);
  assert.equal((await post('/auth/check', { secret })).data.ok, false);
  assert.equal((await post('/auth/check', { secret: 'bad' })).status, 403);
  await ctl('approve', { id: pending.id });
  const { cookie } = await post('/auth/check', { secret });
  assert.match(cookie, /^__Host-pocket=.*; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  const Cookie = cookie.split(';')[0];
  const saved = readFileSync(join(folder, 'state.json'), 'utf8');
  assert.equal(saved.includes(Cookie.split('=')[1]), false);
  assert.equal(saved.includes(secret), false);
  assert.equal((await post('/auth/check', { secret })).status, 403);
  const mobile = (route, data = {}) => post(route, data, false, { Cookie });
  assert.equal((await mobile('/api/list')).status, 200);
  assert.equal((await mobile('/control/state')).status, 404);
  const job = { request: randomUUID(), text: 'example' };
  const first = await mobile('/api/send', job);
  assert.equal(first.status, 200);
  assert.deepEqual((await mobile('/api/send', job)).data, first.data);
  assert.equal(app.engine.sends, 1);
  await ctl('revoke', { id: pending.id });
  assert.equal((await mobile('/api/list')).status, 401);
  assert.equal((await mobile('/api/send', job)).status, 401);
});
