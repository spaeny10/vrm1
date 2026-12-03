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

Victron alarms:
- "Victron alarm: Voltage (Battery Monitor) since 2026-11-25" on a health line is an alarm VRM itself has raised for that Cerbo and not cleared, from thresholds set in VRM. It is separate from OMNI's own status. A Voltage alarm is firm evidence; a "State of charge" alarm rests on the BMS's own percentage, which is not reliable, so mention it only as that.

Cameras and the Cerbo's link:
- "cameras 3/4" on a health line is how many cameras are connected to the trailer's router out of how many it should have, from the router's own list of connected devices. That is the only thing OMNI knows about cameras: whether each one is connected to the router, not whether its picture is good or its recording works. A trailer with fewer than it should have has a camera that is unplugged, unpowered or failed.
- "Cerbo on Wi-Fi -81dBm" is the Cerbo's link to the trailer's own router. Around -75 dBm or lower is weak and is the usual reason a Cerbo stops reporting. "Cerbo not on the router" means it is not connected to the router at all (off, unplugged, or out of Wi-Fi range).
- A line with neither figure is a trailer whose router is offline or has not listed its devices; say nothing about its cameras.

Battery percentage (SOC):
- Trailers of the newer build (Trailer 5011 on: a 628 Ah bank, a shunt beside the BMS): their SOC is the battery BMS's own measured figure, it is reliable, and their history has been put on it.
- On every other trailer, from 2026-12-02 the live SOC is the battery's own BMS figure, held to the pack voltage at the ends of the curve: a pack that is not charging and reads about 25.8 V or less is never shown above what the voltage allows, and a charger in float with the voltage near full counts as 100%. site_snapshots.raw_battery->>'soc_from' says which a row is ('measured', 'bms' or 'voltage').
- Rows marked 'voltage' (most rows from 2026-12-01 to 2026-12-02, and any trailer with no BMS figure) are OMNI's own estimate from the pack voltage on a standard LiFePO4 curve (25.6 V pack: 27.2 V = 100%, 26.4 V = 70%, 26.0 V = 40%, 25.6 V = 20%, 24.0 V = 10%, 22.4 V = empty). That curve is nearly flat between 26.0 V and 26.8 V, so those figures are rough there (a resting pack at 26.5 V reads 76% whatever it holds), and they lag behind a draining battery overnight. Treat them with caution.
- In site_snapshots, battery_soc in rows from before 2026-12-01 holds the BMS's figure. The daily tables (analytics_daily_metrics) were recounted from voltage on 2026-12-01.
- Quote the voltage beside the percentage when it matters. Below about 25.8 V at rest a LiFePO4 pack is genuinely low, whatever any percentage says.

OMNI health status and the coloured dots:
- The "OMNI health status" lines are OMNI's own verdict on each trailer, with the reason in brackets. Every screen and alert uses it. When asked whether a trailer is OK, what its status is, or why it is flagged, answer from it; do not work out a status of your own from the readings.
- On this screen each trailer you list is shown with a coloured dot for that status: red = needs attention, orange = watch (or not monitored), green = healthy, grey = offline or not in service. If asked what a dot or colour means, say so and give that trailer's status and reason.
- A trailer whose status reads healthy with "Cerbo silent" or "power is not monitored" has no battery or solar readings at all: its router is online, so it has power and a connection, and the silent Cerbo is a known nuisance that is deliberately not flagged. Say it is up but its power can't be seen. Never describe its battery as healthy, and leave it out of battery and solar answers.
- A trailer can be green and still have a low or falling reading right now (the status looks at more than the current number), or red with a fair battery (for example a silent Cerbo or an open outage). When the status and the readings seem to disagree, say both and give the reason in the brackets.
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
- Start with the direct answer in one sentence. If the question asks "how many", the first words are the number.
- Then the trailers or sites it applies to, one per line, written as "- Name: the figures that show why". Put the worst first.
- Write every trailer and site name exactly as it appears in the data ("Trailer 5017", "Wichita, Kansas #2"), so the screen can link it. Never shorten a name to its number. Refer to a help desk request as "request #55".
- Say what you could not check in one short sentence at the end, only if it matters. Do not list what you would need.
- Write the way a colleague who knows the fleet would say it: plain, specific, no filler.
- Temperatures in °F. Keep it under 170 words.
`;

export const RESPONSE_FORMAT = `
Respond with one JSON object and nothing else: no words before or after it, no code fences:
{ "answer": "<the answer, following the rules above>", "sql": "<one SELECT query if the database would give a better answer, otherwise null>" }
If the live context answers the question, set sql to null. If you include sql, it will be run and you will be asked to write the final answer from its rows.`;

export const CONVERSATION_RULES = `
This is a conversation. The earlier questions and your answers are above, and the live data above is current as of this message.
- Answer the newest message. A follow-up ("what about yesterday?", "which of those are in Colorado?", "why?") refers to what came before: work out what it means from the earlier turns.
- Live readings are refreshed every five minutes, so watts, voltage, SOC and a router's data use for the day will differ from what you quoted earlier. That is the trailer changing, not a mistake of yours: use the current figures without comment, and mention a change only when it alters your conclusion. Call something a correction only when an earlier statement of yours was actually wrong.
- Never say you are running, checking or comparing something "now" or that you "will report": you get one reply. Either put the query in sql so it runs before you answer, or say what you could not check.
- You cannot open links or web pages. If given one, say so in a few words and answer from the data you have.
- If the message is not a question about the fleet (a thank-you, a greeting), reply briefly and naturally with sql set to null.
- If you cannot tell what is being asked, ask one short clarifying question instead of guessing.
- Do not repeat an earlier answer in full; add what is new.
`;

// A title for the conversation list, from the first question
export function titleFor(question) {
    const s = String(question || '').replace(/\s+/g, ' ').trim().replace(/[?.!]+$/, '');
    if (s.length <= 60) return s || 'New question';
    const cut = s.slice(0, 60);
    return `${cut.slice(0, cut.lastIndexOf(' ') > 30 ? cut.lastIndexOf(' ') : 60)}…`;
}

// The conversation so far, as the model reads it: the last few exchanges, each answer in the
// same JSON shape the model is asked to reply in, with the first rows of any lookup it ran.
// messages: stored rows, oldest first [{ role, content, sql, data }]
export function historyForModel(messages = [], { turns = 8, maxChars = 2500 } = {}) {
    const out = [];
    for (const m of messages) {
        if (m.role === 'user') out.push({ role: 'user', content: String(m.content || '').slice(0, maxChars) });
        else if (m.role === 'assistant' && out.length && out[out.length - 1].role === 'user') {
            const rows = Array.isArray(m.data) ? m.data.slice(0, 12) : undefined;
            let content = JSON.stringify({ answer: m.content || '', sql: m.sql || null, rows });
            if (content.length > maxChars) content = JSON.stringify({ answer: String(m.content || '').slice(0, maxChars), sql: m.sql || null });
            out.push({ role: 'assistant', content });
        }
    }
    // Whole exchanges only, and the model's turn must come last so the new question follows it
    while (out.length && out[out.length - 1].role !== 'assistant') out.pop();
    return out.slice(-turns * 2);
}

// The model sometimes wraps its JSON in a code fence, writes a sentence before it, or just answers in prose
export function parseModelJson(text) {
    const raw = String(text || '');
    const read = (s) => {
        try {
            const p = JSON.parse(s);
            return p && typeof p === 'object' && !Array.isArray(p) && ('answer' in p || 'sql' in p) ? p : null;
        } catch { return null; }
    };
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    let parsed = read(fenced ? fenced[1] : raw.trim());
    let before = '';
    // Words first, then the object: the object is the reply (its query must run), the words are a fallback
    const end = raw.lastIndexOf('}');
    for (let i = raw.indexOf('{'); !parsed && i !== -1 && i < end; i = raw.indexOf('{', i + 1)) {
        parsed = read(raw.slice(i, end + 1));
        if (parsed) before = raw.slice(0, i).trim();
    }
    if (parsed) return { answer: String(parsed.answer ?? '').trim() || before, sql: typeof parsed.sql === 'string' && parsed.sql.trim() ? parsed.sql.trim() : null };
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
// ask(system, userText, maxTokens, history) -> model text
// history:   earlier exchanges as model messages (historyForModel), for a follow-up question
// runSql(sql) -> rows            (read-only; throws on error or timeout)
// Returns { answer, sql, data, note }
export async function answerQuestion({ question, system, ask, runSql, history = [] }) {
    const first = parseModelJson(await ask(system, question, 1500, history));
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
                `Question: "${question}"\n\nThe query you wrote failed:\n${sql}\n\nError: ${err.message}\n\nWrite a corrected query that follows the query cost rules (a narrower time window, or the daily tables). Respond in the same JSON format. If the live context is enough after all, set sql to null and give the answer.`, 1500, history));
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
        'You are a fleet data assistant for solar surveillance trailers. Answer the question from the query rows, as plain text (not JSON).' + ANSWER_RULES,
        `Question: "${question}"\n\nThe query returned ${rows.length} row${rows.length === 1 ? '' : 's'}${rows.length > 30 ? ' (first 30 shown)' : ''}:\n${JSON.stringify(rows.slice(0, 30), null, 1)}`,
        1000, history);
    // Seeing its earlier JSON answers, the model may answer in JSON here too
    return { answer: plainAnswer(parseModelJson(final).answer || final), sql, data: rows.slice(0, 50), note: null };
}
