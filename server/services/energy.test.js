// Daily solar: counted as the increases in a trailer's own "yield today" counter, whenever that counter resets.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

mock.module('../db.js', { namedExports: { upsertDailyEnergy: async () => { }, getAllDailyEnergy: async () => [] } });

const { dailyEnergy, yieldTracker, setDbAvailable } = await import('../state.js');
const { yieldIncrement, yieldParts, updateDailyEnergy } = await import('./energy.js');
setDbAvailable?.(false);

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
// One reading, then an hour passes
// The clock is pinned to mid-morning UTC and each reading moves it on an hour, so no test can straddle midnight
const MORNING = Date.parse('2026-06-15T08:00:00Z');
mock.timers.enable({ apis: ['Date'], now: MORNING });
const fresh = () => { dailyEnergy.clear(); yieldTracker.clear(); mock.timers.setTime(MORNING); };
const read = (id, yt, yy) => { updateDailyEnergy(id, `Trailer ${id}`, yt, null, 26.8, null, null, null, null, yy); mock.timers.setTime(Date.now() + 3600000); };

test('between two readings, what came in is how far the counter rose', () => {
    near(yieldIncrement({ yt: 0.61, yy: 2.36 }, { yt: 0.68, yy: 2.36 }), 0.07);
    assert.equal(yieldIncrement({ yt: 0.43, yy: 2.25 }, { yt: 0.43, yy: 2.25 }), 0);       // night
});

test('when the trailer’s day turns over, the rest of the old day and the start of the new one both count', () => {
    // Trailer 585: its counter resets around 11:30 in the morning local time. It read 1.71 before the
    // reset; the finished day turned out to be 2.25, and 0.02 has come in since.
    near(yieldIncrement({ yt: 1.71, yy: 2.36 }, { yt: 0.02, yy: 2.25 }, 0.5), 0.02 + (2.25 - 1.71));
    // A normal midnight reset in the dark: nothing came in
    assert.equal(yieldIncrement({ yt: 2.3, yy: 2.1 }, { yt: 0, yy: 2.3 }), 0);
});

test('a reading that dips without the day turning over adds nothing', () => {
    assert.equal(yieldIncrement({ yt: 0.43, yy: 2.25 }, { yt: 0.42, yy: 2.25 }), 0);
});

test('with no "yesterday" figure, only a clear drop is read as a reset', () => {
    near(yieldIncrement({ yt: 1.8, yy: null }, { yt: 0.05, yy: null }), 0.05);
    assert.equal(yieldIncrement({ yt: 1.8, yy: null }, { yt: 1.7, yy: null }), 0);
});

test('more than the panels could make since the counter last moved is a bad reading and is cut down', () => {
    const got = yieldIncrement({ yt: 0.5, yy: 2 }, { yt: 9.5, yy: 2 }, 5 / 60);
    assert.ok(got < 0.25, `kept ${got}`);
});

test('the counter comes through in steps hours apart: a big step after hours of no change is real sun', () => {
    // Trailer 599: 0.53 at 15:58, unchanged for five hours of readings, then 1.94. Readings are 5 minutes apart.
    near(yieldIncrement({ yt: 0.53, yy: 2.13 }, { yt: 1.94, yy: 2.13 }, 5, 5 / 60), 1.41);
    // ...but however long it has been flat, one step is never more than a day of sun on these panels
    const got = yieldIncrement({ yt: 0.5, yy: 2 }, { yt: 40, yy: 2 }, 20, 5 / 60);
    assert.ok(got < 28, `kept ${got}`);
});

test('nothing to compare with, or too long a gap: nothing is added', () => {
    assert.equal(yieldIncrement(null, { yt: 1, yy: 2 }), 0);
    assert.equal(yieldIncrement({ yt: null, yy: 2 }, { yt: 1, yy: 2 }), 0);
    assert.equal(yieldIncrement({ yt: 1, yy: 2 }, { yt: null, yy: 2 }), 0);
    assert.equal(yieldIncrement({ yt: 1, yy: 2 }, { yt: 1.5, yy: 2 }, 30), 0);
    assert.equal(yieldIncrement({ yt: 1, yy: 2 }, { yt: 1.5, yy: 2 }, 2, 30), 0);        // a day and more with no readings
});

test('a day’s solar is what came in that day, even when the counter resets at midday', () => {
    fresh();
    const today = new Date().toISOString().slice(0, 10);
    const feed = (yt, yy) => read(585, yt, yy);
    feed(0.43, 2.25);              // carried over from the trailer's own "day": counts for nothing today
    feed(0.43, 2.25);
    feed(0.90, 2.25);              // morning sun
    feed(1.71, 2.25);
    feed(0.02, 2.20);              // the trailer's day turns over at midday: its day ended on 2.20
    feed(0.40, 2.20);              // afternoon sun
    const got = dailyEnergy.get(585)[today].yield_wh;
    // (1.71 - 0.43) in the morning, (2.20 - 1.71) just before the reset, 0.40 after it
    near(got, Math.round(((1.71 - 0.43) + (2.20 - 1.71) + 0.40) * 1000 * 10) / 10);
    assert.ok(got > 2000, 'the old rule would have recorded 400 Wh');
});

test('after a restart the count carries on from what was recorded, and a new day starts from zero', () => {
    fresh();
    const today = new Date().toISOString().slice(0, 10);
    dailyEnergy.set(7, { [today]: { yield_wh: 800 } });
    read(7, 1.2, 2.0);    // first reading after the restart
    assert.equal(dailyEnergy.get(7)[today].yield_wh, 800);
    read(7, 1.5, 2.0);
    near(dailyEnergy.get(7)[today].yield_wh, 1100);
    // yesterday's tracker, today's first reading
    yieldTracker.set(8, { date: '2000-01-01', wh: 2300, yt: 2.3, yy: 2.0, at: Date.now() - 300000 });
    read(8, 2.3, 2.0);
    assert.equal(dailyEnergy.get(8)[today].yield_wh, 0);
});

test('a missing reading keeps the day’s count', () => {
    fresh();
    const today = new Date().toISOString().slice(0, 10);
    read(9, 1.0, 2.0);
    read(9, 1.4, 2.0);
    read(9, null, null);
    near(dailyEnergy.get(9)[today].yield_wh, 400);
});

test('a finished day’s leftover belongs to the day it was made, not the day the reset was seen', () => {
    // Trailer 569: reporting stalled at 4.32 one afternoon; the next morning the trailer's day turned over
    // and showed the finished day had reached 6.18. The 1.86 was yesterday's sun.
    const parts = yieldParts({ yt: 4.32, yy: 0.01 }, { yt: 0, yy: 6.18 }, 18, 5 / 60);
    near(parts.earlier, 1.86);
    assert.equal(parts.now, 0);

    fresh();
    const DAY = 86400000;
    const today = new Date().toISOString().slice(0, 10), yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);
    dailyEnergy.set(569, { [yesterday]: { yield_wh: 4320 } });
    yieldTracker.set(569, { date: yesterday, wh: 4320, yt: 4.32, yy: 0.01, at: Date.now() - 300000, changedAt: Date.now() - DAY });
    updateDailyEnergy(569, 'Trailer 569', 0, null, 26.8, null, null, null, null, 6.18);
    near(dailyEnergy.get(569)[yesterday].yield_wh, 6180);
    assert.equal(dailyEnergy.get(569)[today].yield_wh, 0);
});

// ---- consumption: the load added up over the time between readings ----
const { consumptionAccumulator } = await import('../state.js');
const { usedBetween } = await import('./energy.js');
const use = (id, watts, minutes, ce = null) => { updateDailyEnergy(id, `Trailer ${id}`, null, ce, 26.4, null, watts); mock.timers.setTime(Date.now() + minutes * 60000); };
const usedToday = (id) => dailyEnergy.get(id)[new Date().toISOString().slice(0, 10)];

test('consumption is the load added up between readings, however far apart the Cerbo uploads', () => {
    fresh(); consumptionAccumulator.clear();
    for (let i = 0; i < 9; i++) use(601, 100, 15);                  // a Cerbo that uploads every fifteen minutes: two hours
    assert.equal(usedToday(601).consumed_wh, 200);
    assert.equal(usedToday(601).consumption_source, 'DC power accumulation');
    fresh(); consumptionAccumulator.clear();
    for (let i = 0; i < 25; i++) use(585, 100, 5);                  // and one read every five
    assert.equal(usedToday(585).consumed_wh, 200);
});

test('a restart carries on from what is recorded for the day instead of starting again', () => {
    fresh(); consumptionAccumulator.clear();
    for (let i = 0; i < 9; i++) use(601, 100, 15);
    consumptionAccumulator.clear();                                 // the server restarts
    use(601, 100, 15);
    assert.equal(usedToday(601).consumed_wh, 200);                  // nothing lost
    use(601, 100, 15);
    assert.equal(usedToday(601).consumed_wh, 225);
});

test('more than an hour without a reading adds nothing, and a missing reading keeps the total', () => {
    assert.equal(usedBetween(100, 100, 0.25), 25);
    assert.equal(usedBetween(80, 120, 0.5), 50);                    // the average of the two
    assert.equal(usedBetween(100, 100, 3), 0);
    assert.equal(usedBetween(null, 100, 0.25), 25);
    assert.equal(usedBetween(100, null, 0.25), 0);
    fresh(); consumptionAccumulator.clear();
    use(7, 100, 30); use(7, 100, 30);
    use(7, null, 30);                                               // no load in this reading
    assert.equal(usedToday(7).consumed_wh, 50);
    use(7, 100, 30);                                                // an hour since the last load reading: still bridged
    assert.equal(usedToday(7).consumed_wh, 150);
});

test("the BMS's consumed-Ah figure is not taken for the day's consumption", () => {
    fresh(); consumptionAccumulator.clear();
    use(5011, 100, 15, -74);                                        // 74 Ah below full is not 1.9 kWh used today
    use(5011, 100, 15, -74);
    assert.equal(usedToday(5011).consumed_wh, 25);
});

// ---- the day is the fleet's day: midnight to midnight Central, not UTC ----
test('an evening reading belongs to the same day as the afternoon; the day turns over at local midnight', () => {
    fresh(); consumptionAccumulator.clear();
    mock.timers.setTime(Date.parse('2026-12-01T02:30:00Z'));        // 8:30 pm Central on Nov 30
    updateDailyEnergy(601, 'Trailer 601', 3.21, null, 26.3, 66, 100, null, null, 1.64);
    mock.timers.setTime(Date.parse('2026-12-01T03:00:00Z'));        // 9:00 pm: UTC is already on Dec 1
    updateDailyEnergy(601, 'Trailer 601', 3.21, null, 26.3, 66, 100, null, null, 1.64);
    assert.deepEqual(Object.keys(dailyEnergy.get(601)), ['2026-11-30']);
    assert.equal(dailyEnergy.get(601)['2026-11-30'].consumed_wh, 50);
    mock.timers.setTime(Date.parse('2026-12-01T06:05:00Z'));        // five past midnight Central
    updateDailyEnergy(601, 'Trailer 601', 0, null, 26.2, 64, 100, null, null, 3.21);
    assert.deepEqual(Object.keys(dailyEnergy.get(601)).sort(), ['2026-11-30', '2026-12-01']);
    assert.equal(dailyEnergy.get(601)['2026-12-01'].yield_wh, 0);
    mock.timers.setTime(MORNING);
});

test('how full the battery got is kept for the day, so midnight does not hide a day that reached full', async () => {
    const { snapshotCache } = await import('../state.js');
    fresh(); consumptionAccumulator.clear();
    const at = (soc, state) => { snapshotCache.set(9, { site_id: 9, charge_state: state }); updateDailyEnergy(9, 'Trailer 9', 1, null, 27, soc, 90); mock.timers.setTime(Date.now() + 3600000); };
    at(62, 3); at(100, 5); at(91, 0); at(84, 0);                    // bulk, float at noon, then the evening's load
    const day = usedToday(9);
    assert.equal(day.battery_soc_eod, 84);
    assert.equal(day.battery_soc_peak, 100);
    assert.equal(day.reached_float, true);
    snapshotCache.delete(9);
});
