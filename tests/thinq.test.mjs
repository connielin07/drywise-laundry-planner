import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker, { WasherStart } from '../worker/index.mjs';
import { observeWash } from '../thinq-tracking.mjs';

const origin = 'https://drywise.test';
const tokenA = 'thinqpat_test_a';
const tokenB = 'thinqpat_test_b';
const model = 'WD-S90VDW';
const deviceId = 'washer-a';
const operation = { type: 'enum', mode: ['w'], value: { w: ['START', 'PAUSE'] } };
const profile = { property: [{ location: { locationName: 'MAIN' }, operation: { washerOperationMode: operation } }] };
const readyState = [{ location: { locationName: 'MAIN' }, runState: { currentState: 'INITIAL' },
  remoteControlEnable: { remoteControlEnabled: true }, doorStatus: { doorState: 'CLOSED' } }];
const okay = (response) => Response.json({ response });

function endpoint(action, { token = tokenA, headers = {}, body = { deviceId } } = {}) {
  return new Request(origin + '/api/thinq/' + action, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin,
      Authorization: 'Bearer ' + token,
      'x-drywise-client': '12345678-abcd-abcd-abcd-123456789abc',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function makeEnv(options = {}) {
  const limit = async () => ({ success: true });
  const stored = new Map();
  let pending = Promise.resolve();
  const env = {
    THINQ_ENABLED: 'true',
    THINQ_START_ENABLED: 'true',
    THINQ_API_KEY: 'fixture-key',
    THINQ_HASH_KEY: 'fixture-hmac',
    THINQ_IP_LIMIT: { limit }, THINQ_TOKEN_LIMIT: { limit }, THINQ_START_LIMIT: { limit },
    ...options,
  };
  const storage = {
    async get(key) { return stored.get(key); },
    async put(key, value) { stored.set(key, value); },
    async delete(key) { stored.delete(key); },
    async setAlarm() {},
    transaction(callback) {
      const result = pending.then(() => callback(storage));
      pending = result.catch(() => {});
      return result;
    },
  };
  const guard = new WasherStart({ storage }, env);
  env.WASHER_STARTS = { getByName: () => guard };
  return { env, stored };
}

function mockLg(context, { state = readyState, capabilities = profile, timeout = false } = {}) {
  const commands = [];
  context.mock.method(globalThis, 'fetch', async (url, request) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://api-kic.lgthinq.com');
    assert.match(request.headers['x-message-id'], /^[a-zA-Z0-9_-]{22}$/);
    const token = request.headers.Authorization.split(' ')[1];
    if (token !== tokenA && token !== tokenB) {
      return Response.json({ error: { code: '1103', message: 'sensitive value ' + token } }, { status: 400 });
    }
    const owned = token === tokenA ? deviceId : 'washer-b';
    if (target.pathname === '/devices') {
      return okay([
        { deviceId: owned, deviceInfo: { deviceType: 'DEVICE_WASHCOMBO_MAIN', alias: '洗衣機', modelName: model } },
        { deviceId: 'fridge-a', deviceInfo: { deviceType: 'DEVICE_REFRIGERATOR' } },
      ]);
    }
    assert.match(target.pathname, new RegExp('^/devices/' + owned + '/'));
    if (target.pathname.endsWith('/profile')) return okay(capabilities);
    if (target.pathname.endsWith('/state')) return okay(state);
    if (target.pathname.endsWith('/control')) {
      assert.equal(request.headers['x-conditional-control'], 'true');
      commands.push(JSON.parse(request.body));
      if (timeout) throw new Error('request timeout');
      return okay({});
    }
    assert.fail('Unexpected LG operation ' + target.pathname);
  });
  return commands;
}

test('stock Worker disables access and startup by default', async () => {
  const { env } = makeEnv({ THINQ_ENABLED: 'false', THINQ_START_ENABLED: 'false' });
  const config = await worker.fetch(new Request(origin + '/api/thinq/config'), env);
  assert.deepEqual(await config.json(), { available: false, startEnabled: false });
  const blocked = await worker.fetch(endpoint('devices'), env);
  assert.equal(blocked.status, 503);
});

test('device list includes only washers and is scoped to each PAT', async (context) => {
  mockLg(context);
  const { env } = makeEnv();
  const first = await worker.fetch(endpoint('devices'), env);
  const second = await worker.fetch(endpoint('devices', { token: tokenB }), env);
  assert.deepEqual((await first.json()).devices.map(({ id }) => id), [deviceId]);
  assert.deepEqual((await second.json()).devices.map(({ id }) => id), ['washer-b']);
  assert.equal(first.headers.get('Cache-Control'), 'no-store');
  assert.equal((await worker.fetch(endpoint('status', { token: tokenB }), env)).status, 403);
  assert.equal((await worker.fetch(endpoint('start', { token: tokenB }), env)).status, 403);
});

test('cross-origin requests and invalid targets do not reach LG', async (context) => {
  const remote = context.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected LG request'));
  const { env } = makeEnv();
  assert.equal((await worker.fetch(endpoint('devices', { headers: { origin: 'https://example.com' } }), env)).status, 403);
  assert.equal((await worker.fetch(endpoint('status', { body: { deviceId: '../other' } }), env)).status, 400);
  assert.equal(remote.mock.callCount(), 0);
});

test('invalid token is mapped to 401 without returning or logging LG error details', async (context) => {
  mockLg(context);
  const logs = context.mock.method(console, 'info', () => {});
  const { env } = makeEnv();
  const secret = 'thinqpat_invalid_fixture';
  const response = await worker.fetch(endpoint('devices', { token: secret }), env);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'invalid_token' });
  assert.doesNotMatch(JSON.stringify(logs.mock.calls.map(({ arguments: args }) => args)), new RegExp(secret));
});

test('API rate limiting uses a fingerprint and returns a retry time', async () => {
  const { env } = makeEnv({ THINQ_TOKEN_LIMIT: {
    async limit({ key }) {
      assert.match(key, /^[a-f0-9]{64}$/);
      return { success: false };
    },
  } });
  const response = await worker.fetch(endpoint('status'), env);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '60');
});

test('status hides unavailable START and maps an offline washer', async (context) => {
  mockLg(context, { state: { online: false } });
  const { env } = makeEnv({ THINQ_START_ENABLED: 'false' });
  assert.equal((await worker.fetch(endpoint('start'), env)).status, 503);
  const response = await worker.fetch(endpoint('status'), env);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'offline' });
});

test('start rejects unsupported START, remote-start disabled, and open door', async (context) => {
  const { env } = makeEnv();
  const unsupported = { ...operation, value: { w: ['PAUSE'], r: ['START'] } };
  const stub = context.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/devices')) return okay([
      { deviceId, deviceInfo: { deviceType: 'DEVICE_WASHCOMBO_MAIN' } },
    ]);
    if (url.endsWith('/profile')) return okay({ property: { operation: { washerOperationMode: activeOperation } } });
    if (url.endsWith('/state')) return okay(activeState);
    assert.fail('Unexpected control command');
  });

  let activeOperation = unsupported;
  let activeState = readyState;
  assert.deepEqual(await (await worker.fetch(endpoint('start'), env)).json(), { error: 'start_unsupported' });
  activeOperation = operation;
  activeState = [{ ...readyState[0], remoteControlEnable: { remoteControlEnabled: false } }];
  assert.deepEqual(await (await worker.fetch(endpoint('start'), env)).json(), { error: 'not_ready' });
  activeState = [{ ...readyState[0], doorStatus: { doorState: 'OPEN' } }];
  assert.deepEqual(await (await worker.fetch(endpoint('start'), env)).json(), { error: 'not_ready' });
  assert.equal(stub.mock.callCount(), 9);
});

test('concurrent starts send one command and hold the device when the outcome is unknown', async (context) => {
  const commands = mockLg(context, { timeout: true });
  const { env, stored } = makeEnv();
  const responses = await Promise.all([worker.fetch(endpoint('start'), env), worker.fetch(endpoint('start'), env)]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [202, 429]);
  const success = responses.find(({ status }) => status === 202);
  assert.deepEqual(await success.json(), { outcome: 'unconfirmed' });
  assert.deepEqual(commands, [{ location: { locationName: 'MAIN' }, operation: { washerOperationMode: 'START' } }]);
  assert.deepEqual([...stored.keys()], ['holdUntil']);
  assert.equal((await worker.fetch(endpoint('start'), env)).status, 429);
  assert.equal(commands.length, 1);
});

test('tracking ignores old END states and completes once after a real run', () => {
  const result = observeWash({}, { finished: true });
  assert.equal(result.completed, undefined);
  const active = observeWash(result, { running: true, checkedAt: 1000 });
  const done = observeWash(active, { finished: true });
  assert.equal(done.completed, true);
  assert.equal(done.observedStart, 1000);
  assert.equal(observeWash(done, { finished: true }), done);
});

test('combined cycles require drying or a final drying state before replanning', () => {
  const wash = observeWash({}, { running: true, combo: true, checkedAt: 1000 });
  const washEnd = observeWash(wash, { finished: true });
  assert.equal(washEnd.completed, undefined);
  const drying = observeWash(washEnd, { running: true, drying: true });
  assert.equal(observeWash(drying, { finished: true }).completed, true);
  assert.equal(observeWash(wash, { finished: true, dryFinished: true }).completed, true);
});
