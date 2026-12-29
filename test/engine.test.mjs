import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Engine } from '../codex.mjs';

const cwd = process.cwd();
const create = (history = false) =>
  new Engine(
    () => [{ id: 'default', path: cwd }],
    () => {},
    () => history,
  );
test('only allowed project roots are included by default', () => {
  const engine = create();
  const t = { id: randomUUID(), cwd: join(cwd, 'other'), preview: 'example' };
  assert.equal(engine.row(t, false), null);
  assert.equal(create(true).row(t, false).project, 'history');
  assert.equal(engine.row({ ...t, cwd }, false).project, 'default');
  assert.equal(engine.row({ ...t, cwd, ephemeral: true }, false), null);
  assert.throws(() => engine.project('other'), { status: 403 });
});
test('model, effort and speed are validated against the catalog', async () => {
  const e = create();
  e.models = async () => ({ choices: [{ id: 'example', efforts: ['low', 'high'], fast: false }] });
  assert.deepEqual(await e.preferences('example', 'high'), { model: 'example', effort: 'high' });
  await assert.rejects(e.preferences('unknown', 'low'), { status: 400 });
  await assert.rejects(e.preferences('example', 'unsupported'), { status: 400 });
  await assert.rejects(e.preferences('example', 'low', 'priority'), { status: 400 });
});
test('new turns use a fixed working directory and sandbox', async () => {
  const e = create(),
    id = randomUUID();
  const calls = [];
  e.call = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/start')
      return {
        cwd,
        thread: { id },
        approvalPolicy: 'never',
        sandbox: { type: 'workspaceWrite', networkAccess: false },
      };
    if (method === 'turn/start') return { turn: { id: randomUUID() } };
    assert.fail(method);
  };
  await e.send({ project: 'default', text: 'test', cwd: join(cwd, 'other') }, () => true);
  assert.deepEqual(
    calls.map((x) => x.method),
    ['thread/start', 'turn/start'],
  );
  const { params } = calls[1];
  assert.equal(params.cwd, cwd);
  assert.equal(params.approvalPolicy, 'never');
  assert.equal(params.sandboxPolicy.networkAccess, false);
  assert.equal(params.sandboxPolicy.type, 'workspaceWrite');
  assert.deepEqual(params.sandboxPolicy.writableRoots, []);
});
test('a broader sandbox prevents a turn from starting', async () => {
  const e = create();
  e.rpc.call = async (method) => assert.equal(method, 'thread/unsubscribe');
  e.call = async (method) => {
    assert.equal(method, 'thread/start');
    return {
      thread: { id: randomUUID() },
      cwd,
      approvalPolicy: 'never',
      sandbox: { type: 'workspaceWrite', networkAccess: true },
    };
  };
  await assert.rejects(
    e.send({ project: 'default', text: 'test' }, () => true),
    { status: 400 },
  );
  assert.equal(e.live.size, 0);
});
