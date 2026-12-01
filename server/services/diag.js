// ============================================================
// Which of a Cerbo's diagnostics are current readings.
//
// VRM goes on listing a device that has been unplugged or replaced,
// with the last values it ever sent, and it can list it ahead of the
// device that took its place. Read as they come, a trailer whose solar
// charger was swapped shows no sun for ever, and one whose BMS dropped
// off shows this morning's voltage all day. So a reading counts only
// while it keeps up with the rest of what the Cerbo is sending.
// "Behind" is measured against the Cerbo's own newest reading, not the
// clock: a Cerbo that has gone silent altogether keeps all its last
// readings, which is how OMNI knows what it last said. Pure: no I/O.
// ============================================================

// A live device re-sends its readings with every upload (minutes apart). An hour behind is gone.
export const GONE_AFTER_S = 3600;

// Readings that are only true while fresh. Other codes (alarm reasons, names, settings) are sent
// when they change, so their age says nothing.
const MEASURED = new Set(['V', 'bv', 'I', 'bc', 'P', 'SOC', 'bs', 'bst', 'BT', 'bT', 'CE', 'TTG', 'mcV', 'McV',
    'ScW', 'Pdc', 'ScV', 'PVV', 'ScS', 'YT', 'YY', 'Pc', 'dc', 'IL']);

const keyOf = (r) => `${r.Device}#${r.instance}`;

function times(records) {
    let newest = 0;
    const last = new Map();
    for (const r of records) {
        const t = Number(r.timestamp) || 0;
        if (t > (last.get(keyOf(r)) || 0)) last.set(keyOf(r), t);
        if (t > newest) newest = t;
    }
    return { newest, last };
}

// The records that are current: nothing from a device that has stopped sending, and no measured
// value that has stopped being refreshed.
export function liveRecords(records = []) {
    const { newest, last } = times(records);
    if (!newest) return records;
    return records.filter(r => {
        if (r.Device === 'Gateway') return true;                 // the Cerbo itself: its settings are sent once
        const seen = last.get(keyOf(r));
        if (!seen) return true;                                  // no times on it at all: nothing to judge by
        if (newest - seen > GONE_AFTER_S) return false;
        return !(MEASURED.has(r.code) && r.timestamp && newest - Number(r.timestamp) > GONE_AFTER_S);
    });
}

// Devices VRM still lists that have stopped sending: [{ device, instance, last_at (ms), hours_behind,
// replaced }]. `replaced` is true when another device of the same kind is sending.
export function goneDevices(records = []) {
    const { newest, last } = times(records);
    if (!newest) return [];
    const kindOf = (k) => k.slice(0, k.lastIndexOf('#'));
    const liveKinds = new Set([...last].filter(([, t]) => t && newest - t <= GONE_AFTER_S).map(([k]) => kindOf(k)));
    const out = [];
    for (const [k, t] of last) {
        if (!t || newest - t <= GONE_AFTER_S || kindOf(k) === 'Gateway') continue;
        const instance = k.slice(k.lastIndexOf('#') + 1);
        out.push({ device: kindOf(k), instance: instance === 'undefined' ? null : instance, last_at: t * 1000, hours_behind: Math.round((newest - t) / 360) / 10, replaced: liveKinds.has(kindOf(k)) });
    }
    return out;
}

// Was the solar figure being read from a device that has stopped sending while another one is live?
// That is what reading the records as they come did. Returns { device, instance, since (ms) }, the
// moment the dead device last sent, or null.
export function misreadSolar(records = []) {
    const isYield = (r) => r.code === 'YT' && r.Device !== 'Gateway';
    const first = records.find(isYield);
    const current = liveRecords(records).find(isYield);
    if (!first || !current || keyOf(first) === keyOf(current)) return null;
    const { last } = times(records);
    return { device: first.Device, instance: first.instance, since: (last.get(keyOf(first)) || 0) * 1000 };
}
