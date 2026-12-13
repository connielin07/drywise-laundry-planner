import {
  MINUTE, HOUR, RAIN_LIMIT, environments, fabrics, fromLocal, localInput, planLaundry,
} from './planner.mjs';
import { demoWeather, loadWeather, locations } from './weather.mjs';
import { setUpThinQ } from './thinq.mjs';

const $ = (id) => document.getElementById(id);
const timeFormat = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const clockFormat = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const dayFormat = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric',
});
const methodLabels = { ...environments, standard: '一般烘乾', low: '低溫烘乾' };
const storageKey = 'drywise.settings.v1';
const defaultRange = { start: '07:00', end: '23:00', date: '' };
const state = { demo: false, weather: new Map(), page: 0, dirty: false };

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function updateRemoveButtons(container) {
  for (const button of container.querySelectorAll('.remove-row')) {
    button.hidden = container.children.length <= 1;
  }
}

function appendRow(container, template, initialize) {
  const row = $(template).content.firstElementChild.cloneNode(true);
  initialize(row);
  row.querySelector('.remove-row').addEventListener('click', () => {
    row.remove();
    updateRemoveButtons(container);
    markDirty();
    $(container.id === 'clothes' ? 'add-clothes' : 'add-range').focus();
  });
  container.append(row);
  updateRemoveButtons(container);
  return row;
}

function addClothing(value = { fabric: 'cotton', care: '0' }) {
  return appendRow($('clothes'), 'clothing-template', (row) => {
    row.querySelector('.fabric').value = Object.hasOwn(fabrics, value.fabric) ? value.fabric : 'cotton';
    row.querySelector('.care').value = ['0', '1', '2'].includes(value.care) ? value.care : '0';
  });
}

function addRange(value = defaultRange) {
  return appendRow($('ranges'), 'range-template', (row) => {
    const date = row.querySelector('.range-date');
    for (let day = 0; day <= 3; day++) {
      const time = Date.now() + day * 24 * HOUR;
      date.add(new Option(dayFormat.format(time), localInput(time).slice(0, 10)));
    }
    date.value = [...date.options].some((option) => option.value === value.date) ? value.date : '';
    row.querySelector('.range-start').value = value.start;
    row.querySelector('.range-end').value = value.end;
  });
}

function readSettings() {
  try {
    return JSON.parse(localStorage.getItem(storageKey)) ?? {};
  } catch {
    return {};
  }
}

function saveSettings(config) {
  const { deadline, ...preferences } = config;
  try {
    localStorage.setItem(storageKey, JSON.stringify(preferences));
  } catch {
    // The current form still works when browser storage is unavailable.
  }
}

function syncDeviceFields() {
  $('indoor-option').hidden = $('environment').value === 'indoor';
  for (const mode of ['standard', 'low']) {
    $(mode + '-minutes').disabled = !$(mode).checked;
    $(mode + '-minutes').required = $(mode).checked;
  }
}

function setUp() {
  for (const name of Object.keys(locations)) $('location').add(new Option(name, name));

  const settings = readSettings();
  $('location').value = Object.hasOwn(locations, settings.location) ? settings.location : '臺北市';
  $('environment').value = Object.hasOwn(environments, settings.environment) ? settings.environment : 'covered';
  $('indoor-fallback').checked = settings.indoorFallback ?? true;
  $('wash').value = settings.washMinutes ?? 30;
  $('deadline').value = localInput(Date.now() + 24 * HOUR).slice(0, 10) + 'T21:00';

  for (const mode of ['standard', 'low']) {
    $(mode).checked = Boolean(settings.dryer?.[mode]);
    const minutes = settings.dryer?.[mode + 'Minutes'];
    if (minutes > 0) $(mode + '-minutes').value = minutes;
  }
  $('standard').closest('details').open = $('standard').checked || $('low').checked;

  for (const clothing of settings.clothes?.length ? settings.clothes : [undefined]) {
    addClothing(clothing);
  }
  const today = localInput(Date.now()).slice(0, 10);
  const lastDate = localInput(Date.now() + 72 * HOUR).slice(0, 10);
  const ranges = settings.ranges?.filter(({ date }) => !date || date >= today && date <= lastDate);
  for (const range of ranges?.length ? ranges : [defaultRange]) addRange(range);
  syncDeviceFields();
}

function readConfig(now, { allowPastDeadline = false } = {}) {
  const deadline = fromLocal($('deadline').value);
  if (!Number.isFinite(deadline) || (!allowPastDeadline && deadline <= now) || deadline > now + 72 * HOUR) {
    throw new Error('請選擇現在起 72 小時內的收衣期限。');
  }
  const ranges = [...$('ranges').children].map((row) => ({
    date: row.querySelector('.range-date').value,
    start: row.querySelector('.range-start').value,
    end: row.querySelector('.range-end').value,
  }));
  if (ranges.some(({ start, end }) => start === end)) {
    throw new Error('可操作時段的開始與結束時間須不同。結束早於開始時，系統會視為跨日。');
  }
  return {
    deadline,
    ranges,
    location: $('location').value,
    environment: $('environment').value,
    indoorFallback: $('indoor-fallback').checked,
    washMinutes: Number($('wash').value),
    clothes: [...$('clothes').children].map((row) => ({
      fabric: row.querySelector('.fabric').value,
      care: row.querySelector('.care').value,
    })),
    dryer: {
      standard: $('standard').checked,
      standardMinutes: Number($('standard-minutes').value),
      low: $('low').checked,
      lowMinutes: Number($('low-minutes').value),
    },
  };
}

function markDirty() {
  $('form-error').hidden = true;
  if (!state.dirty && state.config) {
    state.dirty = true;
    renderResults();
  }
}

function duration(minutes) {
  const whole = Math.round(minutes);
  const hours = Math.floor(whole / 60);
  const remainder = whole % 60;
  return hours ? hours + ' 小時' + (remainder ? ' ' + remainder + ' 分' : '') : whole + ' 分鐘';
}

function appendTimeline(container, plan) {
  const timeline = element('ol', 'timeline');
  const machine = plan.priority === 1;
  const completionLabels = { thinq: 'LG 回報行程完成', manual: '已確認洗衣完成', simulation: '洗衣完成（模擬）' };
  const actual = state.completionSource === 'thinq' || state.completionSource === 'manual';
  const steps = [
    ...(!actual || state.originalStart !== null ? [
      [plan.washStart, actual ? '首次偵測運轉' : '開始洗衣', !actual],
    ] : []),
    [plan.washEnd, completionLabels[state.completionSource] ?? '洗衣完成', false],
    [plan.handoff, machine ? '開始' + methodLabels[plan.method] : methodLabels[plan.method] + ' · 掛衣', true],
    [plan.dry, machine ? '預計烘乾完成' : '預計晾乾', false],
    [plan.collect, '可收衣', true],
  ];
  for (const [value, label, action] of steps) {
    const row = element('li', action ? 'action' : '');
    const time = element('time', '', timeFormat.format(value));
    time.dateTime = new Date(value).toISOString();
    row.append(time, element('span', '', label));
    timeline.append(row);
  }
  container.append(timeline);
}

function renderPlan(container, plan, late, alternate) {
  const card = element('div', 'recommendation' + (late ? ' is-late' : ''));
  const label = late ? '較晚可行 · 超過期限' : alternate ? '備選方案' : '推薦方案';
  let reason = '室內時間依衣物種類估算。';
  if (plan.priority === 1) {
    reason = '符合這批衣物的洗標及設備設定。';
  } else if (plan.rain !== null) {
    reason = '掛衣至收衣期間，最高降雨機率 ' + plan.rain + '%。';
  }
  const durations = element('div', 'summary-durations');
  if (!['thinq', 'manual'].includes(state.completionSource)) {
    durations.append(element('span', '', '洗衣 ' + duration((plan.washEnd - plan.washStart) / MINUTE)));
  }
  durations.append(
    element('span', '', '乾燥約 ' + duration((plan.dry - plan.handoff) / MINUTE)),
    element('span', '', timeFormat.format(plan.collect) + ' 可收衣'),
  );
  card.append(
    element('span', 'summary-label', label),
    element('h3', 'summary-value', methodLabels[plan.method]),
    element('p', 'summary-reason', reason),
    durations,
  );
  container.append(card);
  if (plan.handoff - plan.washEnd >= HOUR) {
    container.append(element('p', 'handoff-note', '排程安排在洗衣完成約 '
      + duration((plan.handoff - plan.washEnd) / MINUTE)
      + '後轉移衣物。'));
  }
  appendTimeline(container, plan);
}

function renderAlternatives(container, plans) {
  if (plans.length < 2) return;
  const details = element('details', 'alternatives');
  details.open = state.activePlan > 0;
  details.append(element('summary', '', '比較方案'));
  const list = element('div', 'alternate-list');
  plans.forEach((plan, index) => {
    const button = element('button', 'button button-outline alternate-button');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(index === state.activePlan));
    button.append(
      element('strong', '', methodLabels[plan.method] + (index === 0 ? ' · 推薦' : '')),
      element('span', '', (state.finished === null
        ? '開洗 ' + timeFormat.format(plan.washStart) : '乾燥 ' + timeFormat.format(plan.handoff))
        + ' ／ 收衣 ' + timeFormat.format(plan.collect)),
    );
    button.onclick = () => {
      state.activePlan = index;
      renderResults();
      $('result-title').focus({ preventScroll: true });
    };
    list.append(button);
  });
  details.append(list);
  container.append(details);
}

function renderResults() {
  const body = $('results-body');
  body.replaceChildren();
  $('simulation').hidden = true;
  if (state.dirty) {
    body.append(element('p', 'empty-state', '條件已修改。請重新計算以更新建議。'));
    return;
  }
  if (!state.result) return;
  const { best, alternatives, later, failures, canDryByMachine } = state.result;
  const plans = [best, ...alternatives].filter(Boolean);
  const current = plans[state.activePlan] ?? later;

  if (state.finished !== null) {
    const detail = {
      thinq: '已依 LG 回報的完成狀態及追蹤時設定的期限重排。',
      manual: '已依手動確認的完成時間重排。',
      simulation: '已依模擬完成時間重排。',
    };
    body.append(element('p', 'notice neutral', timeFormat.format(state.finished) + ' · '
      + detail[state.completionSource]));
  }
  if (!best) {
    const notice = element('div', 'notice');
    notice.append(element('p', '', '期限內暫時找不到可行排程。'));
    if (failures.includes('rain')) notice.append(element('p', '', '部分陽台時段降雨機率達 ' + RAIN_LIMIT + '%，已避開。'));
    if (failures.includes('forecast')) notice.append(element('p', '', '部分時段缺少預報，無法確認陽台是否適合晾衣。'));
    if (!canDryByMachine) notice.append(element('p', '', '目前沒有符合洗標且已啟用的機烘模式。'));
    if (later || failures.includes('time')) {
      notice.append(element('p', '', '可嘗試延後收衣期限、增加可操作時段或調整晾衣方式。'));
    }
    body.append(notice);
  }
  if (current) renderPlan(body, current, !best, state.activePlan > 0);
  renderAlternatives(body, plans);

  if ((current || state.finished !== null) && !['thinq', 'manual'].includes(state.completionSource)) {
    $('simulation').hidden = false;
    $('finished').value = localInput(state.finished ?? current.washEnd);
    $('reset-simulation').hidden = state.finished === null;
  }
}

function renderForecast() {
  const container = $('forecast-body');
  container.replaceChildren();
  $('forecast-controls').hidden = !state.weather.size;
  if (!state.weather.size) {
    const message = state.loading ? '正在取得預報…' : '預報目前無法使用。可重試或查看示範資料。';
    container.append(element('p', 'hint', message));
    return;
  }

  const readings = [...state.weather.entries()].filter(([time]) => state.weather.has(time + HOUR));
  const readingsPerPage = 6;
  const pageStart = state.page * readingsPerPage;
  const grid = element('div', 'forecast-grid');
  const measurement = (value, unit) => Number.isFinite(value) ? Math.round(value) + unit : '—';
  for (const [time, data] of readings.slice(pageStart, pageStart + readingsPerPage)) {
    const rain = state.weather.get(time + HOUR)?.rain;
    const tile = element('div', 'forecast-tile');
    const stamp = element('time', '', timeFormat.format(time));
    stamp.dateTime = new Date(time).toISOString();
    tile.append(stamp, element('strong', '', measurement(data.temperature, '°')));
    tile.append(element('div', '', '濕度 ' + measurement(data.humidity, '%')));
    tile.append(element('div', '', '風 ' + measurement(data.wind, ' km/h')));
    tile.append(element('div', rain >= RAIN_LIMIT ? 'wet' : '', '降雨 ' + measurement(rain, '%')));
    grid.append(tile);
  }
  container.append(grid);
  $('earlier').disabled = state.page === 0;
  $('later').disabled = pageStart + readingsPerPage >= readings.length;
}

function setWeatherStatus(kind, text) {
  const pill = $('weather-pill');
  pill.dataset.kind = kind;
  pill.textContent = text;
}

function updatePlan(finished = null, originalStart = null, source = finished === null ? null : 'simulation') {
  state.finished = finished;
  state.originalStart = originalStart;
  state.completionSource = source;
  state.activePlan = 0;
  state.result = planLaundry(state.config, state.weather, { now: state.now, finished, originalStart });
  renderResults();
}

async function calculate({ focus = false, completion = null } = {}) {
  if (!completion && !$('settings').reportValidity()) return;
  const now = Math.ceil(Date.now() / MINUTE) * MINUTE;
  let config;
  try {
    config = completion?.config ?? readConfig(now);
  } catch (error) {
    $('form-error').textContent = error.message;
    $('form-error').hidden = false;
    return;
  }
  $('form-error').hidden = true;
  if (!completion) saveSettings(config);

  state.request?.abort();
  const request = new AbortController();
  state.request = request;
  state.config = config;
  state.now = now;
  state.loading = true;
  state.dirty = false;
  state.weather = new Map();
  state.page = 0;
  $('result-location').textContent = config.location;
  $('results-body').setAttribute('aria-busy', 'true');
  $('results-body').replaceChildren(element('p', 'empty-state', '正在計算建議排程…'));
  $('simulation').hidden = true;
  $('calculate').disabled = true;
  $('refresh-weather').disabled = true;
  $('forecast-caption').textContent = config.location;
  setWeatherStatus('pending', '正在取得預報');
  renderForecast();

  try {
    const weather = state.demo ? demoWeather(now)
      : await loadWeather(config.location, AbortSignal.any([request.signal, AbortSignal.timeout(8000)]));
    if (request.signal.aborted) return;
    state.weather = weather;
    setWeatherStatus(state.demo ? 'demo' : 'live', state.demo ? '示範天氣' : config.location + ' · 即時預報');
    $('forecast-caption').textContent = config.location + ' · '
      + (state.demo ? '示範資料' : clockFormat.format(Date.now()) + ' 取得')
      + ' · 降雨欄為該時刻起一小時的機率';
  } catch {
    if (request.signal.aborted) return;
    setWeatherStatus('error', '預報暫時無法使用');
    $('forecast-caption').textContent = config.location + ' · 取得失敗';
  }

  if (request.signal.aborted) return;
  state.loading = false;
  $('calculate').disabled = false;
  $('refresh-weather').disabled = false;
  $('results-body').setAttribute('aria-busy', 'false');
  if (completion) updatePlan(completion.finished, completion.observedStart, completion.source);
  else updatePlan();
  renderForecast();
  if (focus && !state.dirty) {
    $('result-title').focus({ preventScroll: true });
    $('results').scrollIntoView({ block: 'nearest' });
  }
}

$('settings').addEventListener('submit', (event) => {
  event.preventDefault();
  void calculate({ focus: true });
});
$('settings').addEventListener('input', () => {
  syncDeviceFields();
  markDirty();
});
$('add-clothes').onclick = () => {
  const row = addClothing();
  markDirty();
  row.querySelector('select').focus();
};
$('add-range').onclick = () => {
  const row = addRange({ date: '', start: '17:30', end: '21:00' });
  markDirty();
  row.querySelector('select').focus();
};
function setDemo(mode) {
  state.demo = mode;
  $('demo').setAttribute('aria-pressed', String(mode));
  $('demo').textContent = mode ? '離開示範' : '示範模式';
}

$('demo').onclick = () => {
  setDemo(!state.demo);
  void calculate();
};
$('refresh-weather').onclick = () => void calculate();
$('earlier').onclick = () => {
  state.page--;
  renderForecast();
};
$('later').onclick = () => {
  state.page++;
  renderForecast();
};
$('simulation-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = $('finished');
  const finished = fromLocal(input.value);
  const { best, alternatives, later } = state.result;
  const selected = [best, ...alternatives][state.activePlan] ?? later;
  const originalStart = state.originalStart ?? selected?.washStart;
  if (!Number.isFinite(finished) || finished < originalStart || finished > state.now + 72 * HOUR) {
    input.setCustomValidity('完成時間須在原開洗時間之後，且落在本次排程的 72 小時內。');
    input.reportValidity();
    return;
  }
  updatePlan(finished, originalStart);
});
$('finished').addEventListener('input', (event) => event.target.setCustomValidity(''));
$('reset-simulation').onclick = () => updatePlan();

setUp();
void calculate();
setUpThinQ({
  capturePlan(options) {
    if (!$('settings').reportValidity()) return null;
    try {
      return readConfig(Date.now(), options);
    } catch {
      return null;
    }
  },
  onComplete({ config, observedStart = null }, source) {
    setDemo(false);
    void calculate({ completion: { config, observedStart, source, finished: Date.now() } });
  },
});
