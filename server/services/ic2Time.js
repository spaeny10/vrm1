// ============================================================
// InControl's times.
//
// InControl writes its times with no zone ("2026-12-02T18:00:43"),
// on the clock of the group's own timezone (group_timezone_label,
// "America/Chicago" for this fleet). Read as UTC they are hours out.
//
// What its fields mean, checked against production on 2026-12-03:
//   last_online  when the router last CAME online (a router that is
//                online now can show one weeks old)
//   offline_at   when the router went offline: the last time it was
//                heard from
//   ts           (on a position) when the router took that GPS fix
// ============================================================
import { ic2Clock } from '../state.js';
import { parseDeviceTime } from '../lib/util.js';

const formats = new Map();
function formatFor(timeZone) {
    if (!formats.has(timeZone)) {
        let f = null;
        try {
            f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
        } catch { /* not a zone this runtime knows */ }
        formats.set(timeZone, f);
    }
    return formats.get(timeZone);
}

// A time on the wall clock of a zone ("2026-12-02T18:00:43" in America/Chicago), as ms. null when
// the text is not a time or the zone is not known.
export function zonedTime(text, timeZone) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(text ?? '').trim());
    const fmt = m && timeZone ? formatFor(timeZone) : null;
    if (!fmt) return null;
    const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    // what the zone's clock shows at a given instant, as if that were UTC
    const shown = (at) => {
        const p = Object.fromEntries(fmt.formatToParts(new Date(at)).map(x => [x.type, x.value]));
        return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
    };
    let at = wall - (shown(wall) - wall);
    at = wall - (shown(at) - at);       // once more: the first guess can sit on the other side of a clock change
    return at;
}

// One of InControl's times, as ms.
//   tz: the group's timezone when InControl names it (else the one last seen on any router)
//   offsetMs: otherwise, how far InControl's clock is from UTC, as worked out from the online routers
// A time that says its own zone is taken at its word. null when there is no telling.
export function ic2Time(text, tz = null, offsetMs = ic2Clock.offsetMs) {
    if (text == null || text === '') return null;
    if (typeof text === 'number') return parseDeviceTime(text);
    const s = String(text).trim();
    if (/(Z|[+-]\d{2}:?\d{2})$/.test(s)) { const t = Date.parse(s); return Number.isFinite(t) ? t : null; }
    const zoned = zonedTime(s, tz || ic2Clock.tz);
    if (zoned != null) return zoned;
    const naive = parseDeviceTime(s);
    return naive != null && offsetMs != null ? naive + offsetMs : null;
}

// When an offline router was last heard from: the time it went offline. (Where InControl gives none,
// the time it last came online, which it was at least heard from at.) null for an online router,
// and when InControl's clock is not known.
//   pw: the router as the poller keeps it (online, offline_at, last_online, timezone)
export function routerOfflineAt(pw) {
    if (!pw || pw.online) return null;
    const times = [ic2Time(pw.offline_at, pw.timezone), ic2Time(pw.last_online, pw.timezone)].filter(t => t != null);
    return times.length ? Math.max(...times) : null;
}
