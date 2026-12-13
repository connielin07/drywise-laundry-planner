import test from 'node:test';
import assert from 'node:assert/strict';
import { HOUR, MINUTE, availability, fromLocal, planLaundry } from '../planner.mjs';

const now = fromLocal('2026-12-08T08:00');
const at = (hour, minute = 0) => now + (hour - 8) * HOUR + minute * MINUTE;
const day = { date: '2026-12-08', start: '08:00', end: '21:00' };

function forecast(rain = 10) {
  return new Map(Array.from({ length: 74 }, (_, index) => [now + index * HOUR, {
    temperature: 24, humidity: 65, wind: 10, rain,
  }]));
}

function config(overrides = {}) {
  return {
    washMinutes: 30,
    environment: 'open',
    deadline: at(21),
    ranges: [day],
    clothes: [{ fabric: 'light', care: '0' }],
    dryer: { standard: true, low: true, standardMinutes: 80, lowMinutes: 120 },
    ...overrides,
  };
}

test('low-risk natural drying ranks ahead of faster machine drying', () => {
  const { best, alternatives } = planLaundry(config(), forecast(), { now });
  assert.equal(best.method, 'open');
  assert.equal(best.washStart, now);
  assert.equal(best.handoff, at(8, 30));
  assert.equal(alternatives[0].method, 'standard');
  assert.ok(alternatives[0].collect < best.collect);
});

test('checks for rain until collection even after the estimated dry time', () => {
  const weather = forecast();
  // The 15:00 record covers 14:00–15:00. The clothes are dry before then,
  // but the user can only collect them at 16:00.
  weather.get(at(15)).rain = 30;
  const settings = config({
    ranges: [
      { ...day, end: '09:00' },
      { ...day, start: '16:00', end: '16:15' },
    ],
    deadline: at(16, 15),
  });
  const result = planLaundry(settings, weather, { now });
  assert.equal(result.best.method, 'standard');
  assert.ok(result.failures.includes('rain'));
});

test('a rainfall hour ending at handoff does not affect that exposure', () => {
  const weather = forecast();
  weather.get(at(9)).rain = 90;
  const result = planLaundry(config({ washMinutes: 60 }), weather, { now });
  assert.equal(result.best.handoff, at(9));
  assert.equal(result.best.rain, 10);
});

test('a mixed batch uses the strictest tumble-drying restriction', () => {
  const dryerOnly = forecast(100);
  const cotton = { fabric: 'cotton', care: '0' };
  const low = { fabric: 'heavy', care: '1' };
  const forbidden = { fabric: 'light', care: '2' };
  assert.equal(planLaundry(config({ clothes: [cotton, low] }), dryerOnly, { now }).best.method, 'low');
  const result = planLaundry(config({ clothes: [cotton, low, forbidden] }), dryerOnly, { now });
  assert.equal(result.best, null);
  assert.equal(result.canDryByMachine, false);
});

test('missing forecast leaves indoor and compatible machine plans available', () => {
  const indoor = planLaundry(config({ indoorFallback: true }), new Map(), { now });
  const machine = planLaundry(config(), new Map(), { now });
  assert.equal(indoor.best.method, 'indoor');
  assert.equal(machine.best.method, 'standard');
  assert.ok(machine.failures.includes('forecast'));
});

test('overnight availability is anchored to the start date', () => {
  const end = at(30);
  const ranges = availability([{ ...day, start: '22:00', end: '02:00' }], at(23), end);
  assert.deepEqual(ranges, [[at(23), at(26)]]);
});

test('the later solution is kept separate from on-time recommendations', () => {
  const result = planLaundry(config({ deadline: at(8, 45) }), forecast(), { now });
  assert.equal(result.best, null);
  assert.equal(result.later.method, 'standard');
  assert.ok(result.later.collect > at(8, 45));
});

test('a completion event retains the original wash start and changes subsequent times', () => {
  const settings = config();
  const weather = forecast();
  const { best: original } = planLaundry(settings, weather, { now });
  const finished = original.washEnd + HOUR;
  const { best } = planLaundry(settings, weather, { now, finished, originalStart: original.washStart });
  assert.equal(best.washStart, original.washStart);
  assert.equal(best.washEnd, finished);
  assert.ok(best.handoff >= finished);
  assert.ok(best.collect > original.collect);
});

test('an older completion event cannot schedule a handoff in the past', () => {
  const settings = config({ environment: 'indoor', deadline: at(9) });
  const { best, later } = planLaundry(settings, new Map(), {
    now: at(10), finished: at(9), originalStart: at(8, 30),
  });
  assert.equal(best, null);
  assert.equal(later.washEnd, at(9));
  assert.ok(later.handoff >= at(10));
});
