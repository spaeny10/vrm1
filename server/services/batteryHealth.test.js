// What a battery's daily peak charge has been doing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batteryTrend, batteryTrendText } from './batteryHealth.js';

// 'DD:peak' for November 2026, as production returned them on Dec 1
const nov = (s) => s.trim().split(/\s+/).map(x => { const [d, peak] = x.split(':'); return { date: `2026-11-${d}`, max_soc: Number(peak), min_soc: null }; });
const TODAY = '2026-12-01';

const t601 = nov('01:100 02:100 03:98 04:100 05:100 06:98 07:100 08:100 09:100 10:100 11:100 12:100 13:100 14:100 15:100 16:100 17:100 18:100 19:90 20:90 21:82 22:82 23:70 24:76 25:53 26:62 27:86 28:86 29:86 30:86');
const t558 = nov('01:86 02:86 03:82 04:76 05:62 06:62 07:40 08:20 09:13 10:1 11:1 12:1 13:1 14:1 15:1 16:1 17:1 18:1 19:19 20:20 21:13 22:3 23:17 24:1 25:32 26:36 27:32 28:19 29:1 30:32');
const t5014 = nov('24:80 25:89 26:88 27:88 28:89 29:88 30:87');

test('Trailer 601: a dip the last days have come back from is not a decline, and no date is put on it', () => {
    // the old card: "Declining (-1.01% a day). At this rate it drops to 20% in about 65 days."
    const t = batteryTrend(t601, TODAY);
    assert.equal(t.trend, 'improving');
    assert.equal(t.days_until_critical, null);
    assert.deepEqual(t.low_point, { date: '2026-11-25', soc: 53 });
    assert.equal(t.last_full, '2026-11-18');
    assert.equal(batteryTrendText(t), 'Peak charge is climbing: 86% on Nov 30, up from a low of 53% on Nov 25. It last reached full on Nov 18.');
});

test('the same trailer a week earlier, while it was falling: declining, with a date', () => {
    const t = batteryTrend(t601, '2026-11-26');
    assert.equal(t.trend, 'declining');
    assert.equal(t.latest_peak.soc, 53);
    assert.ok(t.days_until_critical >= 3 && t.days_until_critical <= 8, `got ${t.days_until_critical}`);
    assert.match(batteryTrendText(t), /^Peak charge is down to 53% on Nov 25 from 90% on Nov 20\. If it keeps falling at the week's rate it reaches 20% in about \d days\.$/);
});

test('Trailer 558 in its first week: falling, about a week from 20%', () => {
    const t = batteryTrend(t558, '2026-11-07');
    assert.equal(t.trend, 'declining');
    assert.ok(t.days_until_critical >= 4 && t.days_until_critical <= 10, `got ${t.days_until_critical}`);
});

test('Trailer 558 now: flat on the floor is not "stable" and not a projection', () => {
    const t = batteryTrend(t558, TODAY);
    assert.equal(t.trend, 'below_full');
    assert.equal(t.days_until_critical, null);
    assert.equal(t.last_full, null);
    assert.match(batteryTrendText(t), /^Peak charge has held around \d+% over the last 7 days without reaching full\. It has not reached full in the period shown\.$/);
});

test('Trailer 5014: seven days at 87-89% is below full, not improving', () => {
    // the old card called this "Improving" off the first day
    assert.equal(batteryTrend(t5014, TODAY).trend, 'below_full');
});

test('one cloudy day is not a trend', () => {
    const t = batteryTrend(nov('24:100 25:100 26:100 27:100 28:100 29:100 30:60'), TODAY);
    assert.equal(t.trend, 'stable');
    assert.equal(t.days_until_critical, null);
    assert.equal(batteryTrendText(t), 'Reached full on 6 of the last 7 days; peak charge averaged 94%.');
});

test('falling, then one better day: declining still, but no date', () => {
    const t = batteryTrend(nov('24:100 25:95 26:88 27:80 28:70 29:60 30:66'), TODAY);
    assert.equal(t.trend, 'declining');
    assert.equal(t.days_until_critical, null);
    assert.equal(batteryTrendText(t), 'Peak charge is down to 66% on Nov 30 from 100% on Nov 24.');
});

test('a battery that fills every day is stable, and today so far is not counted', () => {
    const rows = [...nov('24:100 25:98 26:100 27:100 28:96 29:100 30:100'), { date: '2026-12-01', max_soc: 62, min_soc: 60 }];
    const t = batteryTrend(rows, TODAY);
    assert.equal(t.trend, 'stable');
    assert.equal(t.latest_peak.date, '2026-11-30');
    assert.equal(batteryTrendText(t), 'Reached full on each of the last 7 days.');
});

test('days without readings keep their place, and too few recent ones give no trend', () => {
    // 100 then 70 six days apart is five points a day, not thirty
    const t = batteryTrend(nov('24:100 27:85 30:70'), TODAY);
    assert.equal(t.avg_daily_change, -5);
    assert.equal(batteryTrend(nov('01:100 02:100 03:100 04:100 29:80 30:70'), TODAY).trend, 'insufficient_data');
    assert.equal(batteryTrend([], TODAY).trend, 'insufficient_data');
});

test('dates as the database returns them', () => {
    const rows = [24, 25, 26, 27, 28, 29, 30].map(d => ({ date: new Date(2026, 10, d), max_soc: '100', min_soc: '76' }));
    assert.equal(batteryTrend(rows, TODAY).latest_peak.date, '2026-11-30');
});

test('Trailer 5016 on Dec 2: five days down, then past where it began, is on its way up', () => {
    // the BMS's own daily peaks; read as a slope, most of the week was falling
    const t = batteryTrend(nov('24:71 25:70 26:66 27:61 28:57 29:52 30:59').concat([{ date: '2026-12-01', max_soc: 77, min_soc: 54 }]), '2026-12-02');
    assert.equal(t.trend, 'improving');
    assert.equal(t.days_until_critical, null);
    assert.equal(batteryTrendText(t), 'Peak charge is climbing: 77% on Dec 1, up from a low of 52% on Nov 29. It has not reached full in the period shown.');
    // the day before, it was still lower than it had been
    assert.equal(batteryTrend(nov('24:71 25:70 26:66 27:61 28:57 29:52 30:59'), '2026-12-01').trend, 'declining');
});
