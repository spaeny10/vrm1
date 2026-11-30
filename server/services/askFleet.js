// ============================================================
// "Ask the fleet": the parts that don't need the network.
//
// The route builds the live context and supplies two functions,
// ask() (one model call) and runSql() (one read-only query); this
// file decides what is asked, what happens when the query fails,
// and what the person finally reads.
// ============================================================

// WMO weather codes, in words
const SKY = [[0, 'clear'], [1, 'mostly clear'], [2, 'partly cloudy'], [3, 'overcast'], [48, 'fog'], [57, 'drizzle'], [67, 'rain'], [77, 'snow'], [82, 'showers'], [86, 'snow showers'], [99, 'thunderstorms']];
export function skyWord(code) {
    if (code == null) return null;
    return (SKY.find(([max]) => code <= max) || [])[1] || null;
}

const signed = (n, digits) => `${n > 0 ? '+' : ''}${n.toFixed(digits)}`;

// What changed on one trailer over the last few hours, and the sky above it.
// Appended to the trailer's live line so trend and weather questions can be
// answered without a history query.
//   earlier: the trailer's reading from about `hours` ago ({ battery_voltage, battery_soc }) or null
//   weather: cached forecast for its position ({ cloud_cover_pct, weather_code, temperature_current }) or null
export function trendAndSky(snap, earlier, weather, hours = 3) {
    const parts = [];
    if (earlier && snap.battery_voltage != null && earlier.battery_voltage != null) {
        parts.push(`dV${hours}h=${signed(snap.battery_voltage - earlier.battery_voltage, 2)}V`);
    }
    if (earlier && snap.battery_soc != null && earlier.battery_soc != null) {
        parts.push(`dSOC${hours}h=${signed(snap.battery_soc - earlier.battery_soc, 0)}%`);
    }
    if (weather?.cloud_cover_pct != null) {
        const sky = skyWord(weather.weather_code);
        parts.push(`cloud=${Math.round(weather.cloud_cover_pct)}%${sky ? `(${sky})` : ''}`);
    }
    if (weather?.temperature_current != null) parts.push(`air=${Math.round(weather.temperature_current * 9 / 5 + 32)}F`);
    return parts.join(', ');
}

export const CONTEXT_NOTES = `
Reading the live VRM lines:
- dV3h / dSOC3h = change in battery voltage / state of charge over the last 3 hours (negative = falling). Absent when the trailer has no reading from 3 hours ago.
- cloud = cloud cover right now at the trailer's position, with the sky in words; air = outside temperature in °F. Absent when the trailer has no GPS position.
- A trailer is losing charge because of weather when its voltage or SOC is falling, its solar output is low, and cloud cover is high (roughly 70% or more). Falling at night (solar 0W everywhere) is normal discharge, not weather. Low solar under a clear sky points at the trailer, not the weather.
- Questions about "now", "currently" or "the last few hours" should be answered from these lines, without SQL.
`;

export const SQL_RULES = `
Query cost rules (queries are cancelled after 20 seconds):
- site_snapshots and pepwave_snapshots are large: one row per trailer every 5 minutes, months of history. EVERY query on them must restrict timestamp to a window, written against the raw column so the index is used, e.g. timestamp >= (extract(epoch from now()) * 1000 - 6 * 3600 * 1000)::bigint. Never wrap the timestamp column in a function inside WHERE.
- Keep raw-snapshot windows to 48 hours or less. For anything longer (days, weeks, trends), use analytics_daily_metrics or daily_energy_summary, which have one row per trailer per day.
- Never join site_snapshots to itself without a time window on both sides.
`;

export const ANSWER_RULES = `
How to write "answer":
- Plain text only. No Markdown: no **bold**, no # headings, no backticks, no tables.
- Start with the direct answer. If the question asks "how many", the first words are the number.
- Then name the trailers it applies to, one per line starting with "- ", with the figures that show why.
- Say what you could not check in one short sentence at the end, only if it matters. Do not list what you would need.
- Temperatures in °F. Keep it under 150 words.
`;

export const RESPONSE_FORMAT = `
Respond with JSON only, no code fences:
{ "answer": "<the answer, following the rules above>", "sql": "<one SELECT query if the database would give a better answer, otherwise null>" }
If the live context answers the question, set sql to null. If you include sql, it will be run and you will be asked to write the final answer from its rows.`;

// The model sometimes wraps its JSON in a code fence, or just answers in prose
export function parseModelJson(text) {
    const raw = String(text || '');
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    try {
        const parsed = JSON.parse(fenced ? fenced[1] : raw);
        if (parsed && typeof parsed === 'object') return { answer: String(parsed.answer ?? ''), sql: typeof parsed.sql === 'string' && parsed.sql.trim() ? parsed.sql.trim() : null };
    } catch { /* not JSON */ }
    return { answer: raw, sql: null };
}

export const isReadOnlySql = (sql) => /^\s*(select|with)\b/i.test(sql || '') && !/;\s*\S/.test(String(sql).trim().replace(/;\s*$/, ''));

// Markdown the model used anyway, turned into plain lines
export function plainAnswer(text) {
    return String(text || '')
        .replace(/```[\s\S]*?```/g, m => m.replace(/```\w*\n?|```/g, ''))
        .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/__([^_\n]+)__/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/^([ \t]*)[*•][ \t]+/gm, '$1- ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

const friendly = (err) => (/statement timeout|canceling statement/i.test(err.message) ? 'the history lookup took too long' : 'the history lookup failed');

// question:  what the person asked
// system:    schema + rules + live context
// ask(system, userText, maxTokens) -> model text
// runSql(sql) -> rows            (read-only; throws on error or timeout)
// Returns { answer, sql, data, note }
export async function answerQuestion({ question, system, ask, runSql }) {
    const first = parseModelJson(await ask(system, question, 1500));
    if (!first.sql || !runSql) return { answer: plainAnswer(first.answer), sql: null, data: null, note: null };
    if (!isReadOnlySql(first.sql)) return { answer: plainAnswer(first.answer), sql: null, data: null, note: 'A database lookup was skipped because it was not a plain read.' };

    let sql = first.sql;
    let rows = null;
    let failure = null;
    try {
        rows = await runSql(sql);
    } catch (err) {
        failure = err;
        // One repair: show the model what went wrong and let it write a cheaper or corrected query
        try {
            const retry = parseModelJson(await ask(system,
                `Question: "${question}"\n\nThe query you wrote failed:\n${sql}\n\nError: ${err.message}\n\nWrite a corrected query that follows the query cost rules (a narrower time window, or the daily tables). Respond in the same JSON format. If the live context is enough after all, set sql to null and give the answer.`, 1500));
            if (!retry.sql) return { answer: plainAnswer(retry.answer || first.answer), sql: null, data: null, note: null };
            if (isReadOnlySql(retry.sql)) {
                sql = retry.sql;
                rows = await runSql(sql);
                failure = null;
            }
        } catch (err2) {
            failure = err2;
        }
    }
    if (failure || !rows) {
        return { answer: plainAnswer(first.answer), sql: null, data: null, note: `This answer uses live readings only: ${friendly(failure || new Error('failed'))}.` };
    }

    const final = await ask(
        'You are a fleet data assistant for solar surveillance trailers. Answer the question from the query rows.' + ANSWER_RULES,
        `Question: "${question}"\n\nThe query returned ${rows.length} row${rows.length === 1 ? '' : 's'}${rows.length > 30 ? ' (first 30 shown)' : ''}:\n${JSON.stringify(rows.slice(0, 30), null, 1)}`,
        1000);
    return { answer: plainAnswer(final), sql, data: rows.slice(0, 50), note: null };
}
