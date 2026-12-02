// ============================================================
// What a battery's daily peak charge has been doing.
//
// The card used to draw one straight line through thirty days of peaks
// and extend it: a cloudy week three weeks back, long since recovered,
// came out as "Declining, drops to 20% in about 65 days". So the trend
// is judged on the last week only, and a date for running low is given
// only while the peak is still at its lowest and falling.
//
// - Completed days only, each on its real date. Today's peak so far is
//   not a day's peak, and a trailer that reports some days does not get
//   its gaps squeezed out.
// - The slope is the middle one of every pair of days (Theil-Sen), so
//   one cloudy day is not a trend.
// - A battery that filled up every day is stable, whatever else.
// Pure: no I/O.
// ============================================================
import { addDays } from '../lib/days.js';

export const FULL_SOC = 95;          // a day that peaked here filled the battery
const RECENT_DAYS = 7;
const MOVING = 1.5;                  // % a day across the week: ten points, more than one step of the voltage curve
const CRITICAL_SOC = 20;
const HORIZON_DAYS = 30;             // no date is put on anything further off than this

const pad = (n) => String(n).padStart(2, '0');
// pg hands a DATE back as local midnight; a string is already the date
const dateOf = (d) => d instanceof Date ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : String(d).slice(0, 10);
const dayNumber = (date) => Date.parse(`${date}T00:00:00Z`) / 86400000;
const round1 = (v) => Math.round(v * 10) / 10;
const mean = (xs) => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;

function medianSlope(days) {
    const slopes = [];
    for (let i = 0; i < days.length; i++) {
        for (let j = i + 1; j < days.length; j++) {
            const dx = dayNumber(days[j].date) - dayNumber(days[i].date);
            if (dx > 0) slopes.push((days[j].peak - days[i].peak) / dx);
        }
    }
    if (!slopes.length) return 0;
    slopes.sort((a, b) => a - b);
    const mid = slopes.length >> 1;
    return slopes.length % 2 ? slopes[mid] : (slopes[mid - 1] + slopes[mid]) / 2;
}

// rows: [{ date, max_soc, min_soc }] (analytics_daily_metrics). today: the fleet's date.
// trend: 'insufficient_data' | 'stable' | 'declining' | 'improving' | 'below_full'
export function batteryTrend(rows = [], today) {
    const days = rows
        .map(r => ({ date: dateOf(r.date), peak: r.max_soc == null ? null : Number(r.max_soc) }))
        .filter(d => d.date < today && d.peak != null && Number.isFinite(d.peak))
        .sort((a, b) => a.date.localeCompare(b.date));
    const from = addDays(today, -RECENT_DAYS);
    const recent = days.filter(d => d.date >= from);
    if (recent.length < 3) return { trend: 'insufficient_data', recent_days: recent.length, days: days.length };

    const earlier = days.filter(d => d.date < from);
    const latest = recent[recent.length - 1];
    const slope = medianSlope(recent);
    const fullDays = recent.filter(d => d.peak >= FULL_SOC).length;
    const recentAvg = mean(recent.map(d => d.peak));
    const lastFull = [...days].reverse().find(d => d.peak >= FULL_SOC)?.date ?? null;
    const low = days.reduce((a, d) => d.peak <= a.peak ? d : a);
    // the week's best day before the latest one: what a fall is measured from
    const high = recent.slice(0, -1).reduce((a, d) => d.peak >= a.peak ? d : a);

    let trend;
    if (fullDays === recent.length) trend = 'stable';
    // Falling means it is lower than it was. A week that fell for five days and then climbed past where it
    // began (Trailer 5016: 70, 66, 61, 57, 52, 59, 77) is on its way up, whatever most of its days did.
    else if (slope <= -MOVING && latest.peak < FULL_SOC && latest.peak < high.peak) trend = 'declining';
    else if (slope >= MOVING || (latest.peak >= high.peak && latest.peak - Math.min(...recent.map(d => d.peak)) >= 10)) trend = 'improving';
    else trend = fullDays === 0 && recentAvg < 90 ? 'below_full' : 'stable';

    // A date for running low only while the peak is still coming down: the latest day is the lowest of
    // the week, and lower than two days before it
    let daysUntilCritical = null;
    if (trend === 'declining' && latest.peak > CRITICAL_SOC) {
        const lowest = Math.min(...recent.map(d => d.peak));
        if (latest.peak <= lowest && latest.peak < recent[recent.length - 3].peak) {
            const n = Math.max(1, Math.round((latest.peak - CRITICAL_SOC) / -slope));
            if (n <= HORIZON_DAYS) daysUntilCritical = n;
        }
    }

    return {
        trend,
        avg_daily_change: round1(slope),                 // % a day over the last week
        days_until_critical: daysUntilCritical,
        recent_days: recent.length,
        full_days: fullDays,
        recent_peak_avg: Math.round(recentAvg),
        earlier_peak_avg: earlier.length >= 3 ? Math.round(mean(earlier.map(d => d.peak))) : null,
        latest_peak: { date: latest.date, soc: Math.round(latest.peak) },
        last_full: lastFull,
        low_point: { date: low.date, soc: Math.round(low.peak) },
        recent_high: { date: high.date, soc: Math.round(high.peak) },
    };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (date) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;

// The same in a sentence or two (the card, and what the model is told)
export function batteryTrendText(t) {
    if (!t || t.trend === 'insufficient_data') return null;
    const of = `${t.recent_days === 7 ? 'the last 7 days' : `the ${t.recent_days} days with readings in the last week`}`;
    const lastFull = t.last_full ? `It last reached full on ${shortDate(t.last_full)}.` : 'It has not reached full in the period shown.';
    if (t.trend === 'stable' && t.full_days === t.recent_days) return `Reached full on each of ${of}.`;
    if (t.trend === 'stable') return `Reached full on ${t.full_days} of ${of}; peak charge averaged ${t.recent_peak_avg}%.`;
    if (t.trend === 'below_full') return `Peak charge has held around ${t.recent_peak_avg}% over ${of} without reaching full. ${lastFull}`;
    if (t.trend === 'improving') {
        const from = t.low_point.soc < t.latest_peak.soc - 5 ? `, up from a low of ${t.low_point.soc}% on ${shortDate(t.low_point.date)}` : '';
        return `Peak charge is climbing: ${t.latest_peak.soc}% on ${shortDate(t.latest_peak.date)}${from}.${t.latest_peak.soc >= FULL_SOC ? '' : ` ${lastFull}`}`;
    }
    // said as two days anyone can find on the chart, not as a line
    const rate = `Peak charge is down to ${t.latest_peak.soc}% on ${shortDate(t.latest_peak.date)} from ${t.recent_high.soc}% on ${shortDate(t.recent_high.date)}.`;
    return t.days_until_critical != null
        ? `${rate} If it keeps falling at the week's rate it reaches 20% in about ${t.days_until_critical} day${t.days_until_critical === 1 ? '' : 's'}.`
        : rate;
}
