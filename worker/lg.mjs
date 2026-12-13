const origin = 'https://api-kic.lgthinq.com';
const types = new Map([
  ['DEVICE_WASHER', 'MAIN'],
  ['DEVICE_WASHCOMBO_MAIN', 'MAIN'],
  ['DEVICE_WASHCOMBO_MINI', 'MINI'],
  ['DEVICE_WASHTOWER', 'WASHER'],
  ['DEVICE_WASHTOWER_WASHER', 'WASHER'],
]);
const activeDrying = new Set(['DRYING', 'COOLING', 'COOL_DOWN', 'END_COOLING', 'WRINKLE_CARE']);
const running = new Set(['RUNNING', 'DETECTING', 'PREWASH', 'WASHING', 'SOAKING', 'RINSING', 'SPINNING']);
const ready = new Set(['INITIAL', 'STANDBY']);
const final = new Set(['END', 'COMPLETE', 'COMPLETED', 'FINISHED', 'DRY_END', 'DRY_COMPLETE']);
const notConnected = new Set(['OFFLINE', 'DISCONNECTED']);

export class ThinQError extends Error {
  constructor(status, code, retryAfter) {
    super(code);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function lgError(status, code, retryAfter) {
  if (status === 429 || code === '1306') return new ThinQError(429, 'rate_limited', retryAfter ?? '60');
  if (status === 401 || ['1103', '1218', '1302'].includes(code)) return new ThinQError(401, 'invalid_token');
  if (status === 403 || ['1212', '1308'].includes(code)) return new ThinQError(403, 'device_forbidden');
  if (code === '1222') return new ThinQError(409, 'offline');
  if (['2301', '2302', '2303', '2304', '2305'].includes(code)) return new ThinQError(409, 'not_ready');
  if (status === 404) return new ThinQError(404, 'device_unavailable');
  return new ThinQError(502, 'lg_unavailable');
}

export function createLgClient({ token, clientId, apiKey, fetcher = fetch }) {
  async function request(path, command) {
    const messageId = new Uint8Array(16);
    const uuid = crypto.randomUUID().replaceAll('-', '');
    for (let index = 0; index < messageId.length; index++) {
      messageId[index] = Number.parseInt(uuid.slice(index * 2, index * 2 + 2), 16);
    }
    const headers = {
      Authorization: 'Bearer ' + token,
      'x-country': 'TW',
      'x-client-id': clientId,
      'x-message-id': btoa(String.fromCharCode(...messageId)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''),
      'x-api-key': apiKey,
      'x-service-phase': 'OP',
    };
    if (command) {
      headers['Content-Type'] = 'application/json';
      headers['x-conditional-control'] = 'true';
    }
    let response;
    try {
      response = await fetcher(origin + path, {
        headers, redirect: 'manual',
        method: command ? 'POST' : 'GET',
        body: command && JSON.stringify(command),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new ThinQError(502, 'lg_unavailable');
    }
    if (response.status === 204 && command) return;
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.error) {
      throw lgError(response.status, body?.error?.code, response.headers.get('Retry-After'));
    }
    if (!body || !Object.hasOwn(body, 'response')) throw new ThinQError(502, 'lg_unavailable');
    return body.response;
  }

  const devicePath = (id) => '/devices/' + encodeURIComponent(id);
  return {
    devices: () => request('/devices'),
    profile: (id) => request(devicePath(id) + '/profile'),
    state: (id) => request(devicePath(id) + '/state'),
    start: (id, command) => request(devicePath(id) + '/control', command),
  };
}

export function deviceIdValid(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export function listWashers(response) {
  if (!Array.isArray(response)) throw new ThinQError(502, 'lg_unavailable');
  return response.flatMap((entry) => {
    const { deviceId, deviceInfo } = entry ?? {};
    const type = deviceInfo?.deviceType;
    if (!types.has(type) || !deviceIdValid(deviceId)) return [];
    return [{
      id: deviceId, type, name: deviceInfo.alias || '洗衣機', model: deviceInfo.modelName || '',
      online: deviceInfo.online !== false,
    }];
  });
}

function washerResource(resource, type) {
  const location = types.get(type);
  if (!Array.isArray(resource)) return resource?.[location.toLowerCase()] ?? resource;
  return resource.find((part) => part.location?.locationName === location);
}

export async function inspectWasher(lg, id) {
  const device = listWashers(await lg.devices()).find((washer) => washer.id === id);
  if (!device) throw new ThinQError(403, 'device_forbidden');
  if (!device.online) throw new ThinQError(409, 'offline');
  const [profile, rawStatus] = await Promise.all([lg.profile(id), lg.state(id)]);
  const property = washerResource(profile?.property, device.type);
  const status = washerResource(rawStatus, device.type);
  const operation = property?.operation?.washerOperationMode;
  const hasStart = operation?.mode?.includes?.('w')
    && Array.isArray(operation.value?.w) && operation.value.w.includes('START');
  const connection = rawStatus?.connectionState ?? status?.connectionState;
  if (rawStatus?.online === false || status?.online === false || notConnected.has(connection)) {
    throw new ThinQError(409, 'offline');
  }

  const rawState = status?.runState?.currentState;
  const mode = status?.mode?.washerMode;
  const dryerState = Array.isArray(rawStatus) && rawStatus.find((part) =>
    part.location?.locationName === 'DRYER')?.runState?.currentState;
  const drying = activeDrying.has(rawState) || activeDrying.has(dryerState) || running.has(dryerState)
    || mode === 'DRY' && running.has(rawState);
  const combo = /WASH.*DRY/.test(mode ?? '') || rawState === 'WASH_END';
  const remaining = status?.timer;
  const remainingMinutes = remaining && [remaining.remainHour, remaining.remainMinute].every(Number.isInteger)
    ? remaining.remainHour * 60 + remaining.remainMinute : null;
  const door = status?.doorStatus?.doorState;
  const delayed = [remaining?.relativeHourToStart, remaining?.relativeMinuteToStart,
    remaining?.relativeHourToStop, remaining?.relativeMinuteToStop].some((value) => Number.isInteger(value) && value > 0);
  const remoteEnabled = status?.remoteControlEnable?.remoteControlEnabled === true
    || status?.remoteControlEnable?.remoteControlEnabled === 'ENABLE';
  const location = Array.isArray(profile?.property) ? types.get(device.type) : null;

  return {
    snapshot: {
      state: typeof rawState === 'string' ? rawState : 'UNKNOWN',
      running: drying || running.has(rawState),
      drying,
      combo,
      finished: final.has(rawState) && !drying,
      dryFinished: ['DRY_END', 'DRY_COMPLETE'].includes(rawState),
      remainingMinutes,
      supportsStart: Boolean(hasStart),
      ready: Boolean(hasStart && remoteEnabled && ready.has(rawState) && !delayed && door !== 'OPEN'),
      checkedAt: Date.now(),
    },
    command: {
      ...(location && { location: { locationName: location } }),
      operation: { washerOperationMode: 'START' },
    },
  };
}
