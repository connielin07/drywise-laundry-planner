import { observeWash } from './thinq-tracking.mjs';

const POLL_MS = 60_000;
const $ = (id) => document.getElementById('thinq-' + id);
const errors = {
  invalid_token: 'LG 權杖無效或已失效，請重新連線。',
  device_forbidden: '此權杖無法讀取或控制這台洗衣機。',
  device_unavailable: '找不到這台洗衣機，請重新連線。',
  offline: '洗衣機目前離線。',
  not_ready: '洗衣機尚未準備好遠端啟動。',
  start_unsupported: '此洗衣機未提供開洗指令，請使用 ThinQ。',
  start_disabled: 'DryWise 立即開洗功能尚未開放，請使用 ThinQ。',
  connection_disabled: 'ThinQ 連線尚未開放。',
  rate_limited: '查詢過於頻繁，請等候後再試。',
  start_pending: '已送出開洗請求，請先確認目前的行程狀態。',
};
const statusLabels = {
  INITIAL: '待機', STANDBY: '待機', PAUSE: '暫停', DETECTING: '偵測衣量',
  WASHING: '洗衣中', RINSING: '洗清中', SPINNING: '脫水中', WASH_END: '洗衣階段完成',
  POWER_OFF: '已關機', OFF: '已關機', ERROR: '設備錯誤', RESERVED: '已預約',
};

function getClientId() {
  const key = 'drywise.thinq.client.v1';
  const id = crypto.randomUUID();
  try {
    const saved = localStorage.getItem(key);
    if (saved) return saved;
    localStorage.setItem(key, id);
  } catch {
    // Device discovery also works with a temporary client ID.
  }
  return id;
}

function label(status) {
  if (status.drying) return '乾燥中';
  if (status.finished) return '行程完成';
  return statusLabels[status.state] ?? (status.running ? '運轉中' : '等待 LG 回報狀態');
}

export function setUpThinQ({ capturePlan, onComplete }) {
  const entry = $('entry');
  const message = $('message');
  if (document.documentElement.dataset.thinqMode !== 'worker') {
    if (entry.dataset.workerUrl) {
      entry.href = entry.dataset.workerUrl;
      const link = document.createElement('a');
      link.className = 'button button-text';
      link.href = entry.href;
      link.textContent = '前往連線';
      message.parentElement.append(link);
      message.textContent = '使用自己的 ThinQ 帳號連接洗衣機。';
    } else {
      message.textContent = '連線入口尚未開放。本頁可獨立規劃洗衣。';
    }
    return;
  }

  let token = '';
  let clientId;
  let current;
  let tracked;
  let inFlight;
  let connection = new AbortController();
  let timer;
  let lastPoll = 0;
  let waitUntil = 0;
  let startEnabled = false;
  let startPending = false;
  let startRequest = false;
  let startWaitUntil = 0;

  function showStart() {
    $('start').hidden = !startEnabled || !current?.ready;
    $('start').disabled = startPending || startRequest || Boolean(inFlight) || Date.now() < startWaitUntil;
    if ($('start').hidden && $('confirm').open) $('confirm').close();
    $('start-info').textContent = !startEnabled
      ? '立即開洗尚未開放，請使用 LG ThinQ。'
      : current?.ready
        ? '實際行程由洗衣機決定。請先在機旁確認衣物、機門與遠端啟動設定。'
        : current?.supportsStart ? '洗衣機就緒時即可在 DryWise 確認開洗。' : '請在 LG ThinQ 開洗。';
  }

  function setTracking(value) {
    tracked = value;
    $('track').textContent = tracked ? '停止追蹤' : '追蹤這次洗衣';
    $('track').setAttribute('aria-pressed', String(Boolean(tracked)));
  }

  function disconnect(notice = '已中斷連線。重新貼上權杖即可載入洗衣機。') {
    connection.abort();
    connection = new AbortController();
    clearTimeout(timer);
    token = '';
    current = null;
    inFlight = null;
    lastPoll = 0;
    waitUntil = 0;
    startPending = false;
    startRequest = false;
    startWaitUntil = 0;
    setTracking(null);
    $('token').value = '';
    $('device').replaceChildren();
    $('device').disabled = false;
    $('refresh').disabled = false;
    $('washer').hidden = true;
    $('disconnect').hidden = true;
    $('connect').hidden = false;
    $('submit').disabled = false;
    if ($('confirm').open) $('confirm').close();
    message.textContent = notice;
  }

  async function request(action, body = {}) {
    const response = await fetch('./api/thinq/' + action, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'x-drywise-client': clientId,
      },
      body: JSON.stringify(body),
      signal: connection.signal,
    });
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(errors[result.error] ?? '目前無法取得 ThinQ 資料，請稍後再試。');
      error.status = response.status;
      error.code = result.error;
      const wait = response.headers.get('Retry-After');
      error.retryAfter = wait ? Number(wait) * 1000 || Date.parse(wait) - Date.now() : POLL_MS;
      throw error;
    }
    return result;
  }

  function handleError(error) {
    if (error.status === 401) {
      disconnect(error.message);
      return;
    }
    if (error.status === 429) waitUntil = Date.now() + Math.max(POLL_MS, error.retryAfter || 0);
    message.textContent = error.status ? error.message : 'ThinQ 連線中斷，請稍後更新狀態。';
  }

  function schedule() {
    clearTimeout(timer);
    if (!token || !$('device').value || document.hidden) return;
    const due = Math.max(lastPoll + POLL_MS, waitUntil);
    timer = setTimeout(() => void poll(), Math.max(0, due - Date.now()));
  }

  async function poll() {
    const deviceId = $('device').value;
    if (!token || !deviceId || document.hidden || inFlight || startRequest) return;
    if (Date.now() < waitUntil) {
      schedule();
      return;
    }

    const call = { signal: connection.signal, deviceId };
    inFlight = call;
    lastPoll = Date.now();
    $('refresh').disabled = true;
    showStart();
    try {
      const status = await request('status', { deviceId });
      if (call.signal.aborted || deviceId !== $('device').value) return;
      current = status;
      const pending = startPending;
      if (startPending && (status.running || Date.now() >= startWaitUntil)) startPending = false;
      const next = observeWash(tracked, status);
      if (next?.completed) {
        setTracking(null);
        onComplete(next, 'thinq');
        message.textContent = '收到本次洗衣完成狀態，正在更新排程。';
      } else {
        tracked = next;
        message.textContent = pending && status.running
          ? 'LG 已確認洗衣機開始運轉。'
          : startPending ? '等待 LG 確認開洗。'
            : pending ? '尚未確認開洗，請先查看洗衣機狀態。'
              : '已連接至 LG ThinQ。';
      }
      const minutes = status.remainingMinutes;
      $('state').textContent = label(status) + (minutes > 0 ? ' · 剩約 ' + minutes + ' 分鐘' : '');
    } catch (error) {
      if (!call.signal.aborted && deviceId === $('device').value) {
        current = null;
        $('state').textContent = '狀態無法確認';
        handleError(error);
      }
    } finally {
      if (inFlight === call) {
        inFlight = null;
        $('refresh').disabled = false;
        showStart();
        if (deviceId !== $('device').value) void poll();
        else schedule();
      }
    }
  }

  $('connect').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (token) return;
    if (Date.now() < waitUntil) {
      $('token').value = '';
      message.textContent = errors.rate_limited;
      return;
    }
    clientId ??= getClientId();
    token = $('token').value.trim();
    $('token').value = '';
    const signal = connection.signal;
    $('submit').disabled = true;
    $('disconnect').hidden = false;
    message.textContent = '正在載入洗衣機…';
    try {
      const { devices } = await request('devices');
      if (signal.aborted) return;
      if (!devices.length) {
        disconnect('這個帳號沒有可用的洗衣機。請確認設備已在 ThinQ App 加入。');
        return;
      }
      for (const device of devices) {
        $('device').add(new Option([device.name, device.model].filter(Boolean).join(' · '), device.id));
      }
      $('connect').hidden = true;
      $('washer').hidden = false;
      message.textContent = '已載入洗衣機。';
      void poll();
    } catch (error) {
      if (signal.aborted) return;
      const delay = error.status === 429 ? Math.max(POLL_MS, error.retryAfter || 0) : 0;
      disconnect(error.status ? error.message : '無法連接 ThinQ，請稍後再試。');
      waitUntil = Date.now() + delay;
    }
  });

  $('disconnect').onclick = () => disconnect();
  $('refresh').onclick = () => {
    if (Date.now() >= waitUntil) void poll();
  };
  $('device').onchange = () => {
    current = null;
    startPending = false;
    startWaitUntil = 0;
    $('state').textContent = '正在讀取洗衣機狀態…';
    setTracking(null);
    showStart();
    void poll();
  };
  $('track').onclick = () => {
    if (tracked) {
      setTracking(null);
      return;
    }
    const config = capturePlan();
    if (!config) {
      message.textContent = '請先填好有效的洗衣排程條件。';
      return;
    }
    const newTracking = { config };
    setTracking(current ? observeWash(newTracking, current) : newTracking);
    message.textContent = '正在追蹤這次洗衣。收到完成狀態後將重算排程。';
    void poll();
  };
  $('complete').onclick = () => {
    const job = tracked ?? { config: capturePlan({ allowPastDeadline: true }) };
    if (!job.config) {
      message.textContent = '請先填好有效的洗衣排程條件。';
      return;
    }
    setTracking(null);
    onComplete(job, 'manual');
    message.textContent = '已手動確認洗完，正在更新排程。';
  };
  $('start').onclick = () => $('confirm').showModal();

  $('confirm-start').onclick = async () => {
    $('confirm').close();
    if (!token || !current?.ready || startRequest || startPending || Date.now() < startWaitUntil) return;

    startRequest = true;
    startPending = true;
    startWaitUntil = Date.now() + POLL_MS;
    const signal = connection.signal;
    const deviceId = $('device').value;
    $('device').disabled = true;
    showStart();
    message.textContent = '正在送出開洗請求…';
    try {
      const { outcome } = await request('start', { deviceId });
      if (signal.aborted) return;
      message.textContent = outcome === 'unconfirmed'
        ? '尚未確認是否開洗，正在讀取設備狀態。'
        : '已送出開洗請求，正在讀取設備狀態。';
    } catch (error) {
      if (signal.aborted) return;
      if (error.status && ['device_forbidden', 'not_ready', 'start_unsupported', 'start_disabled'].includes(error.code)) {
        startPending = false;
        current = null;
      }
      handleError(error);
    } finally {
      if (!signal.aborted) {
        startRequest = false;
        $('device').disabled = false;
        showStart();
        void poll();
      }
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else if (Date.now() >= waitUntil) void poll();
    else schedule();
  });
  window.addEventListener('pagehide', () => {
    if (!token) return;
    disconnect();
    $('device').disabled = false;
  });

  void fetch('./api/thinq/config', { cache: 'no-store' })
    .then((response) => response.ok ? response.json() : null)
    .then((config) => {
      startEnabled = config?.startEnabled === true;
      $('connect').hidden = !config?.available;
      message.textContent = config?.available ? '貼上由 LG 發行的權杖即可連線。' : errors.connection_disabled;
    })
    .catch(() => { message.textContent = '目前無法確認 ThinQ 連線功能。'; });
}
