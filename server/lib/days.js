// ============================================================
// The fleet's day.
//
// Every daily figure (solar, consumption, battery, alerts) runs from
// midnight to midnight where the trailers are, not on UTC. On UTC the
// "day" turned over at 6 pm Central, so an evening's totals started
// again from nothing while the sun's work was still on the screen.
// One timezone for the whole fleet (FLEET_TIMEZONE, Central by
// default): across the continental US its midnight falls in the dark
// everywhere, so a day's solar is whole wherever the trailer stands.
// Pure: no I/O.
// ============================================================
import { FLEET_TIMEZONE } from '../config.js';

export const FLEET_TZ = FLEET_TIMEZONE;

const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: FLEET_TZ, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function wall(ms) {
    const p = {};
    for (const x of parts.formatToParts(new Date(ms))) p[x.type] = x.value;
    return p;
}

// The fleet's calendar date at a moment: 'YYYY-MM-DD'
export function dayOf(ms = Date.now()) {
    const p = wall(ms);
    return `${p.year}-${p.month}-${p.day}`;
}

// A calendar date, n days on (or back)
export function addDays(dateStr, n) {
    const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export const daysAgo = (n, now = Date.now()) => addDays(dayOf(now), -n);

// How far the fleet's clock stands from UTC at a moment, in ms (negative west of Greenwich)
function offsetAt(ms) {
    const p = wall(ms);
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - Math.floor(ms / 1000) * 1000;
}

// The moment (ms) the fleet's day begins: midnight there, on that date
export function dayStart(dateStr) {
    const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
    const naive = Date.UTC(y, m - 1, d);
    let at = naive - offsetAt(naive);
    at = naive - offsetAt(at);          // again with the offset in force at that moment (clock changes)
    return at;
}
