import { createLgClient, deviceIdValid, inspectWasher, listWashers, ThinQError } from './lg.mjs';

const routePrefix = '/api/thinq/';
const cooldown = 60_000;
const paths = new Set(['devices', 'status', 'start']);

function json(body, status = 200, extra = {}) {
  return Response.json(body, { status, headers: {
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra,
  } });
}

function failure(error, operation) {
  const expected = error instanceof ThinQError;
  const status = expected ? error.status : 502;
  const code = expected ? error.code : 'lg_unavailable';
  // Status only. Request data, LG messages, and device or token identifiers are private.
  console.info('thinq', operation, status, code);
  const retryAfter = expected && error.retryAfter;
  return json({ error: code }, status, retryAfter ? { 'Retry-After': retryAfter } : {});
}

async function readBody(request) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json' || !request.body) {
    throw new ThinQError(400, 'invalid_request');
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let body = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 2048) {
      await reader.cancel();
      throw new ThinQError(400, 'invalid_request');
    }
    body += decoder.decode(value, { stream: true });
  }
  try {
    const parsed = JSON.parse(body + decoder.decode());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new ThinQError(400, 'invalid_request');
  }
}

async function fingerprint(env, purpose, value) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.THINQ_HASH_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(purpose + ':' + value));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function lgClient(request, env) {
  const token = request.headers.get('authorization')?.match(/^Bearer (thinqpat_[a-zA-Z0-9.+_~\/-]+={0,2})$/)?.[1];
  const clientId = request.headers.get('x-drywise-client');
  if (!token || token.length > 1024) throw new ThinQError(401, 'invalid_token');
  if (!clientId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId)) {
    throw new ThinQError(400, 'invalid_request');
  }
  return { token, lg: createLgClient({ token, clientId, apiKey: env.THINQ_API_KEY }) };
}

function startEnabled(env) {
  return env.THINQ_START_ENABLED === 'true';
}

function serviceEnabled(env) {
  return env.THINQ_ENABLED === 'true' && Boolean(env.THINQ_API_KEY && env.THINQ_HASH_KEY);
}

function controlUnavailable() {
  return new ThinQError(503, 'start_disabled');
}

async function checkRate(limiter, key) {
  if (!(await limiter.limit({ key })).success) throw new ThinQError(429, 'rate_limited', '60');
}

async function handleApi(request, env, url) {
  const action = url.pathname.slice(routePrefix.length);
  if (action === 'config' && request.method === 'GET') {
    return json({ available: serviceEnabled(env), startEnabled: serviceEnabled(env) && startEnabled(env) });
  }
  if (!paths.has(action)) return json({ error: 'not_found' }, 404);
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  if (request.headers.get('origin') !== url.origin || request.headers.get('sec-fetch-site') === 'cross-site') {
    return json({ error: 'wrong_origin' }, 403);
  }
  if (!serviceEnabled(env)) return json({ error: 'connection_disabled' }, 503);
  if (action === 'start' && !startEnabled(env)) return json({ error: 'start_disabled' }, 503);

  try {
    const ip = request.headers.get('cf-connecting-ip') ?? 'local';
    await checkRate(env.THINQ_IP_LIMIT, await fingerprint(env, 'ip', ip));
    const { token, lg } = lgClient(request, env);
    await checkRate(env.THINQ_TOKEN_LIMIT, await fingerprint(env, 'token', token));
    const { deviceId } = await readBody(request);
    if (action === 'devices') return json({ devices: listWashers(await lg.devices()) });
    if (!deviceIdValid(deviceId)) throw new ThinQError(400, 'invalid_request');

    if (action === 'start') {
      const key = await fingerprint(env, 'device', deviceId);
      await checkRate(env.THINQ_START_LIMIT, key);
      const stub = env.WASHER_STARTS.getByName(key);
      return await stub.fetch(new Request('https://washer-start.internal/', {
        method: 'POST',
        headers: {
          'Authorization': request.headers.get('authorization'),
          'x-drywise-client': request.headers.get('x-drywise-client'),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ deviceId }),
      }));
    }
    const { snapshot } = await inspectWasher(lg, deviceId);
    return json({ ...snapshot, ready: snapshot.ready && startEnabled(env) });
  } catch (error) {
    return failure(error, action);
  }
}

export class WasherStart {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    try {
      if (!serviceEnabled(this.env) || !startEnabled(this.env)) throw controlUnavailable();
      const { deviceId } = await readBody(request);
      const { lg } = lgClient(request, this.env);
      const { snapshot, command } = await inspectWasher(lg, deviceId);
      if (!snapshot.supportsStart) throw new ThinQError(409, 'start_unsupported');
      if (!snapshot.ready) throw new ThinQError(409, 'not_ready');

      const storage = this.ctx.storage;
      const remaining = await storage.transaction(async (transaction) => {
        const now = Date.now();
        const until = await transaction.get('holdUntil');
        if (until > now) return until - now;
        await transaction.put('holdUntil', now + cooldown);
        return 0;
      });
      if (remaining) throw new ThinQError(429, 'start_pending', String(Math.ceil(remaining / 1000)));
      await storage.setAlarm(Date.now() + cooldown);

      try {
        await lg.start(deviceId, command);
        return json({ outcome: 'pending' }, 202);
      } catch (error) {
        if (error instanceof ThinQError && error.status !== 502) throw error;
        console.info('thinq', 'start', 202, 'start_unconfirmed');
        return json({ outcome: 'unconfirmed' }, 202);
      }
    } catch (error) {
      return failure(error, 'start');
    }
  }

  async alarm() {
    const storage = this.ctx.storage;
    await storage.transaction(async (transaction) => {
      const until = await transaction.get('holdUntil');
      if (until <= Date.now()) await transaction.delete('holdUntil');
    });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith(routePrefix)) return handleApi(request, env, url);
    const response = await env.ASSETS.fetch(request);
    if (!response.headers.get('content-type')?.startsWith('text/html')) return response;
    const headers = new Headers(response.headers);
    headers.set('Content-Security-Policy', "default-src 'self'; style-src 'self' https://cdn.jsdelivr.net; img-src 'self' data:; connect-src 'self' https://api.open-meteo.com; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'");
    headers.set('Referrer-Policy', 'no-referrer');
    return new HTMLRewriter().on('html', {
      element(element) { element.setAttribute('data-thinq-mode', 'worker'); },
    }).transform(new Response(response.body, { status: response.status, headers }));
  },
};
