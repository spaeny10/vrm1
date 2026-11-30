// ============================================================
// Reading the assistant's text: its shape (headings, lists, "Label: text"
// lines) and the things it names (trailers, sites, requests), so the
// screens can lay it out and link it. Pure: no React, no fetching.
// ============================================================

const strip = (s) => String(s).replace(/^\*\*(.+?)\*\*:?$/, '$1').replace(/:$/, '').trim();

// "Trailer 5017: 0% SOC, ..." -> a lead and the rest. The lead has to look like a name or a
// label (short, no sentence inside it), so "Last data was Nov 29 at 3:35 PM; ..." stays whole.
export function splitLead(text) {
    const bold = /^\*\*([^*]+?):?\*\*:?\s+(.+)$/s.exec(text);
    if (bold) return { lead: bold[1].trim(), text: bold[2].trim() };
    const m = /^([^:]{2,48}):\s+(.+)$/s.exec(text);
    if (!m) return { lead: null, text };
    const lead = m[1].trim();
    if (/[.;!?]/.test(lead) || lead.split(/\s+/).length > 6) return { lead: null, text };
    return { lead, text: m[2].trim() };
}

// text -> [{ type: 'heading', text } | { type: 'list', ordered, items: [{ lead, text }] }
//          | { type: 'field', label, text } | { type: 'p', text }]
export function parseBlocks(text) {
    const blocks = [];
    let list = null, para = null;
    const flush = () => {
        if (list) blocks.push(list);
        if (para) blocks.push({ type: 'p', text: para.join('\n') });
        list = null; para = null;
    };
    for (const raw of String(text ?? '').replace(/\r/g, '').split('\n')) {
        const line = raw.trimEnd();
        if (!line.trim()) { flush(); continue; }
        const hash = /^\s{0,3}#{1,4}\s+(.+)$/.exec(line);
        const boldLine = /^\s*\*\*([^*]+)\*\*:?\s*$/.exec(line);
        const caps = /^[A-Z][A-Z0-9 &/'-]{3,40}:?$/.test(line.trim()) && /[A-Z]{3}/.test(line);
        if (hash || boldLine || caps) { flush(); blocks.push({ type: 'heading', text: strip(hash ? hash[1] : boldLine ? boldLine[1] : line.trim()) }); continue; }
        const bullet = /^\s*[-*•]\s+(.+)$/.exec(line);
        const number = /^\s*\d+[.)]\s+(.+)$/.exec(line);
        if (bullet || number) {
            const ordered = !bullet;
            if (!list || list.ordered !== ordered) { flush(); list = { type: 'list', ordered, items: [] }; }
            list.items.push(splitLead((bullet || number)[1].trim()));
            continue;
        }
        // "Likely cause: ..." / "Next step: ..." / a bare "Evidence:" that heads what follows
        const label = /^([A-Z][A-Za-z]*(?: [A-Za-z]+){0,3}):\s*(.*)$/.exec(line.trim());
        if (label && label[1].length <= 28) {
            flush();
            blocks.push(label[2] ? { type: 'field', label: label[1], text: label[2] } : { type: 'heading', text: label[1], minor: true });
            continue;
        }
        if (list) flush();
        (para ||= []).push(line.trim());
    }
    flush();
    return blocks;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const HEALTH_WORD = { good: 'Healthy', watch: 'Watch', attention: 'Needs attention', offline: 'Offline', unknown: 'Not monitored', inactive: 'Not in service' };

// What the fleet's names point to.
// trailers: board rows [{ unit, site_id, health, site: { name } }]   sites: [{ id, name, customer }]
// Returns find(text) -> [{ start, end, text, to, kind, health, hint }] in reading order.
export function buildRefMatcher({ trailers = [], sites = [] } = {}) {
    const byName = new Map();
    const unitByNumber = new Map();
    for (const t of trailers) {
        if (t.site_id == null || !t.unit || String(t.unit).trim().length < 3) continue;
        const ref = { to: `/trailer/${t.site_id}`, kind: 'trailer', health: t.health || null, hint: [HEALTH_WORD[t.health], t.site?.name].filter(Boolean).join(' · ') };
        byName.set(String(t.unit).trim().toLowerCase(), ref);
        const n = /^trailer\s+(\d{3,5})$/i.exec(String(t.unit).trim());
        if (n) unitByNumber.set(n[1], ref);
    }
    for (const s of sites) {
        if (!s.name || String(s.name).trim().length < 4) continue;
        const key = String(s.name).trim().toLowerCase();
        if (!byName.has(key)) byName.set(key, { to: `/site/${s.id}`, kind: 'site', health: null, hint: [s.job, s.customer?.name].filter(Boolean).join(' · ') });
    }
    // Longest first, so "Wichita, Kansas #12" is not read as "Wichita, Kansas #1" or "Wichita, Kansas"
    const names = [...byName.keys()].sort((a, b) => b.length - a.length).map(esc);
    const named = names.length ? new RegExp(`(?<![A-Za-z0-9])(?:${names.join('|')})(?![A-Za-z0-9])`, 'gi') : null;
    const request = /\b(?:request|ticket)\s+#(\d{1,6})\b/gi;
    // "Trailers 545, 565 and 566": each number is a trailer
    const several = /\btrailers\s+(\d{3,5}(?:\s*(?:,|&|and|,\s*and)\s*\d{3,5})+)/gi;

    return function find(text) {
        const s = String(text ?? '');
        const hits = [];
        let m;
        if (named) { named.lastIndex = 0; while ((m = named.exec(s))) hits.push({ start: m.index, end: m.index + m[0].length, text: m[0], ...byName.get(m[0].toLowerCase()) }); }
        request.lastIndex = 0;
        while ((m = request.exec(s))) hits.push({ start: m.index, end: m.index + m[0].length, text: m[0], to: `/helpdesk/${m[1]}`, kind: 'request', health: null, hint: 'Open the request' });
        several.lastIndex = 0;
        while ((m = several.exec(s))) {
            const offset = m.index + m[0].length - m[1].length;
            const num = /\d{3,5}/g;
            let n;
            while ((n = num.exec(m[1]))) {
                const ref = unitByNumber.get(n[0]);
                if (ref) hits.push({ start: offset + n.index, end: offset + n.index + n[0].length, text: n[0], ...ref });
            }
        }
        hits.sort((a, b) => a.start - b.start || b.end - a.end);
        const out = [];
        let at = 0;
        for (const h of hits) { if (h.start >= at && h.to) { out.push(h); at = h.end; } }
        return out;
    };
}

// One line of text as pieces: [{ bold?, code?, ref?, text }]. find comes from buildRefMatcher (or is absent).
export function tokenize(text, find) {
    const out = [];
    const plain = (s, bold) => {
        if (!s) return;
        let at = 0;
        for (const h of find ? find(s) : []) {
            if (h.start > at) out.push({ text: s.slice(at, h.start), bold });
            out.push({ text: s.slice(h.start, h.end), bold, ref: { to: h.to, kind: h.kind, health: h.health, hint: h.hint } });
            at = h.end;
        }
        if (at < s.length) out.push({ text: s.slice(at), bold });
    };
    for (const part of String(text ?? '').split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g)) {
        if (!part) continue;
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) plain(part.slice(2, -2), true);
        else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) out.push({ text: part.slice(1, -1), code: true });
        else plain(part, false);
    }
    return out;
}
