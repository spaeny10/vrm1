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
