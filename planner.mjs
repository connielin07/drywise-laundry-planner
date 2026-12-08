export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
const TAIPEI_OFFSET = 8 * HOUR;
const DAY = 24 * HOUR;
const STEP = 15 * MINUTE;
export const RAIN_LIMIT = 30;

export const fabrics = {
  light: { label: '薄衣／排汗衣', hours: 3 },
  cotton: { label: '一般棉衣', hours: 5 },
  heavy: { label: '厚衣／毛巾', hours: 8 },
};

export const environments = {
  open: '開放式陽台',
  covered: '遮蔽陽台',
  indoor: '室內晾衣',
};

export function localInput(time) {
  return new Date(time + TAIPEI_OFFSET).toISOString().slice(0, 16);
}

export function fromLocal(input) {
  return input ? Date.parse(input + ':00+08:00') : NaN;
}

export function availability(ranges, now, horizon) {
  const intervals = [];
  const firstDay = Math.floor((now + TAIPEI_OFFSET) / DAY) * DAY - TAIPEI_OFFSET;
  const minuteOfDay = (value) => {
    const [hours, minutes] = value.split(':').map(Number);
    return hours * 60 + minutes;
  };

  for (let day = firstDay - DAY; day < horizon; day += DAY) {
    for (const range of ranges) {
      if (range.date && range.date !== localInput(day).slice(0, 10)) continue;
      const begin = minuteOfDay(range.start);
      const end = minuteOfDay(range.end);
      const start = Math.max(now, day + begin * MINUTE);
      const finish = Math.min(horizon, day + end * MINUTE + (end < begin ? DAY : 0));
      if (start <= finish) intervals.push([start, finish]);
    }
  }

  const merged = [];
  for (const interval of intervals.sort((a, b) => a[0] - b[0])) {
    const previous = merged.at(-1);
    if (previous && interval[0] <= previous[1]) {
      previous[1] = Math.max(previous[1], interval[1]);
    } else {
      merged.push(interval);
    }
  }
  return merged;
}

function nextAvailable(time, intervals) {
  const interval = intervals.find(([, end]) => end >= time);
  return interval ? Math.max(time, interval[0]) : null;
}

function candidateTimes(intervals) {
  const times = new Set();
  for (const [start, end] of intervals) {
    times.add(start);
    for (let time = Math.ceil(start / STEP) * STEP; time <= end; time += STEP) {
      times.add(time);
    }
  }
  return [...times];
}

function dryingMethods(config) {
  const baseHours = Math.max(...config.clothes.map(({ fabric }) => fabrics[fabric].hours));
  const methods = [{ id: config.environment, baseHours, priority: 0 }];
  if (config.indoorFallback && config.environment !== 'indoor') {
    methods.push({ id: 'indoor', baseHours, priority: 0 });
  }

  const restriction = Math.max(...config.clothes.map(({ care }) => Number(care)));
  if (!restriction && config.dryer.standard) {
    methods.push({ id: 'standard', minutes: config.dryer.standardMinutes, priority: 1 });
  }
  if (restriction < 2 && config.dryer.low) {
    methods.push({ id: 'low', minutes: config.dryer.lowMinutes, priority: 1 });
  }
  return methods;
}

function dryingRate(weather, environment) {
  const wind = weather.wind * (environment === 'covered' ? 0.55 : 1);
  const temperature = Math.max(0.65, Math.min(1.35, 1 + (weather.temperature - 24) * 0.035));
  const humidity = Math.max(0.25, Math.min(1.45, 1 + (65 - weather.humidity) * 0.025));
  const airflow = 0.8 + Math.min(wind, 25) * 0.035;
  return temperature * humidity * airflow;
}

function outdoorDrying(start, method, forecast, horizon, failures) {
  let remaining = method.baseHours;
  for (let time = start; time < horizon;) {
    const hour = Math.floor(time / HOUR) * HOUR;
    const weather = forecast.get(hour);
    const rain = forecast.get(hour + HOUR)?.rain;
    if (!weather || ![weather.temperature, weather.humidity, weather.wind, rain].every(Number.isFinite)) {
      failures.add('forecast');
      return null;
    }
    if (rain >= RAIN_LIMIT) {
      failures.add('rain');
      return null;
    }
    const end = Math.min(hour + HOUR, horizon);
    const rate = dryingRate(weather, method.id);
    const progress = rate * (end - time) / HOUR;
    if (progress >= remaining) {
      return Math.ceil((time + remaining / rate * HOUR) / MINUTE) * MINUTE;
    }
    remaining -= progress;
    time = end;
  }
  failures.add('time');
  return null;
}

function exposureRisk(start, collection, forecast, failures) {
  let highest = 0;
  for (let hour = Math.floor(start / HOUR) * HOUR; hour < collection; hour += HOUR) {
    const rain = forecast.get(hour + HOUR)?.rain;
    if (!Number.isFinite(rain)) {
      failures.add('forecast');
      return null;
    }
    if (rain >= RAIN_LIMIT) {
      failures.add('rain');
      return null;
    }
    highest = Math.max(highest, rain);
  }
  return highest;
}

function evaluate(method, handoff, intervals, forecast, horizon, failures) {
  let dry;
  if (method.minutes) {
    dry = handoff + method.minutes * MINUTE;
  } else if (method.id === 'indoor') {
    dry = handoff + method.baseHours * 1.5 * HOUR;
  } else {
    dry = outdoorDrying(handoff, method, forecast, horizon, failures);
  }
  if (dry === null) return null;

  const collect = nextAvailable(dry, intervals);
  if (collect === null || collect > horizon) {
    failures.add('time');
    return null;
  }

  const outdoor = method.id === 'open' || method.id === 'covered';
  const rain = outdoor ? exposureRisk(handoff, collect, forecast, failures) : null;
  if (rain === null && outdoor) return null;
  return { method: method.id, priority: method.priority, handoff, dry, collect, rain };
}

export function planLaundry(config, forecast, { now, finished = null, originalStart = null }) {
  const horizon = now + 72 * HOUR;
  const intervals = availability(config.ranges, now, horizon);
  const starts = candidateTimes(intervals);
  const washDuration = config.washMinutes * MINUTE;
  const methods = dryingMethods(config);
  const failures = new Set();
  const handoffs = new Set(starts);

  if (finished === null) {
    for (const start of starts) {
      const handoff = nextAvailable(start + washDuration, intervals);
      if (handoff !== null) handoffs.add(handoff);
    }
  } else {
    const handoff = nextAvailable(finished, intervals);
    if (handoff !== null) handoffs.add(handoff);
  }

  const plans = [];
  let startIndex = -1;
  for (const handoff of [...handoffs].sort((a, b) => a - b)) {
    let washStart = finished === null ? null : originalStart ?? finished - washDuration;
    if (finished === null) {
      while (starts[startIndex + 1] <= handoff - washDuration) startIndex++;
      if (startIndex < 0) continue;
      washStart = starts[startIndex];
    } else if (handoff < finished) {
      continue;
    }

    for (const method of methods) {
      const plan = evaluate(method, handoff, intervals, forecast, horizon, failures);
      if (plan) plans.push({ ...plan, washStart, washEnd: finished ?? washStart + washDuration });
    }
  }

  const compare = (a, b) => a.priority - b.priority
    || a.collect - b.collect || a.washStart - b.washStart || a.dry - b.dry
    || Number(b.method === config.environment) - Number(a.method === config.environment);
  const inTime = plans.filter(({ collect }) => collect <= config.deadline).sort(compare);
  const best = inTime[0] ?? null;
  const otherMethods = best ? inTime.filter(({ method }) => method !== best.method) : [];
  const alternateTimes = best ? inTime.filter(({ method, collect }) =>
    method === best.method && collect !== best.collect) : [];
  const unique = new Set();
  const alternatives = [];

  for (const plan of [...otherMethods, ...alternateTimes]) {
    const key = otherMethods.includes(plan) ? plan.method : plan.collect;
    if (unique.has(key)) continue;
    alternatives.push(plan);
    unique.add(key);
    if (alternatives.length === 2) break;
  }

  const later = best ? null : plans.sort((a, b) => a.collect - b.collect || compare(a, b))[0] ?? null;
  if (!handoffs.size || !plans.length && !failures.size) failures.add('time');
  return {
    best, alternatives, later, failures: [...failures],
    canDryByMachine: methods.some(({ priority }) => priority === 1),
  };
}
