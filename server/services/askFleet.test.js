// Ask the fleet: what the assistant is told, what happens when its query fails, and what is shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerQuestion, parseModelJson, plainAnswer, trendAndSky, skyWord, isReadOnlySql, historyForModel, titleFor } from './askFleet.js';

// A scripted model: returns the next reply each time it is asked, and records what it was asked
function scripted(...replies) {
    const calls = [];
    const ask = async (system, user, maxTokens, history) => { calls.push({ system, user, history }); return replies.shift(); };
    return { ask, calls };
}
const json = (o) => JSON.stringify(o);

test('a trailer line gains its 3-hour trend and the sky above it', () => {
    const line = trendAndSky({ battery_voltage: 25.9, battery_soc: 61 }, { battery_voltage: 26.42, battery_soc: 68 }, { cloud_cover_pct: 94.6, weather_code: 3, temperature_current: 2 });
    assert.equal(line, 'dV3h=-0.52V, dSOC3h=-7%, cloud=95%(overcast), air=36F');
});

test('missing history or missing position leaves those parts out', () => {
    assert.equal(trendAndSky({ battery_voltage: 26, battery_soc: 80 }, null, { cloud_cover_pct: 10, weather_code: 0 }), 'cloud=10%(clear)');
    assert.equal(trendAndSky({ battery_voltage: 26.5, battery_soc: 80 }, { battery_voltage: 26, battery_soc: 78 }, null), 'dV3h=+0.50V, dSOC3h=+2%');
    assert.equal(trendAndSky({ battery_voltage: null, battery_soc: null }, { battery_voltage: 26 }, null), '');
    assert.equal(skyWord(null), null);
});

test('an answer from live context needs no query', async () => {
    const { ask, calls } = scripted(json({ answer: '3 trailers.\n- Trailer 558', sql: null }));
    let ran = 0;
    const r = await answerQuestion({ question: 'how many?', system: 'S', ask, runSql: async () => { ran++; return []; } });
    assert.deepEqual(r, { answer: '3 trailers.\n- Trailer 558', sql: null, data: null, note: null });
    assert.equal(ran, 0);
    assert.equal(calls.length, 1);
});

test('a query that works is run and the answer is written from its rows', async () => {
    const { ask, calls } = scripted(json({ answer: 'draft', sql: 'SELECT 1 AS n' }), '**2 trailers** dropped.');
    const r = await answerQuestion({ question: 'q', system: 'S', ask, runSql: async () => [{ n: 1 }, { n: 2 }] });
    assert.equal(r.answer, '2 trailers dropped.');
    assert.equal(r.sql, 'SELECT 1 AS n');
    assert.equal(r.data.length, 2);
    assert.match(calls[1].user, /returned 2 rows/);
});

test('a query that times out is rewritten once, and the rewrite is used', async () => {
    const { ask, calls } = scripted(
        json({ answer: 'draft', sql: 'SELECT * FROM site_snapshots' }),
        json({ answer: 'draft', sql: 'SELECT site_id FROM analytics_daily_metrics LIMIT 5' }),
        'Final answer.');
    const seen = [];
    const runSql = async (sql) => { seen.push(sql); if (/site_snapshots/.test(sql)) throw new Error('canceling statement due to statement timeout'); return [{ site_id: 1 }]; };
    const r = await answerQuestion({ question: 'q', system: 'S', ask, runSql });
    assert.equal(r.answer, 'Final answer.');
    assert.equal(r.sql, 'SELECT site_id FROM analytics_daily_metrics LIMIT 5');
    assert.equal(seen.length, 2);
    assert.match(calls[1].user, /statement timeout/);
    assert.equal(r.note, null);
});

test('when the rewrite fails too, the person gets the live answer and a plain note, not a database error', async () => {
    const { ask } = scripted(json({ answer: 'From live data: **4 trailers**.', sql: 'SELECT a' }), json({ answer: 'x', sql: 'SELECT b' }));
    const r = await answerQuestion({ question: 'q', system: 'S', ask, runSql: async () => { throw new Error('canceling statement due to statement timeout'); } });
    assert.equal(r.answer, 'From live data: 4 trailers.');
    assert.equal(r.note, 'This answer uses live readings only: the history lookup took too long.');
    assert.equal(r.sql, null);
    assert.doesNotMatch(r.answer + r.note, /SQL|statement/i);
});

test('after a failed query the model may decide the live context was enough', async () => {
    const { ask } = scripted(json({ answer: 'draft', sql: 'SELECT a' }), json({ answer: '5 trailers, all under overcast.', sql: null }));
    const r = await answerQuestion({ question: 'q', system: 'S', ask, runSql: async () => { throw new Error('boom'); } });
    assert.deepEqual([r.answer, r.note], ['5 trailers, all under overcast.', null]);
});

test('anything but a single read is never run', async () => {
    const { ask } = scripted(json({ answer: 'a', sql: 'DELETE FROM trailers' }));
    let ran = 0;
    const r = await answerQuestion({ question: 'q', system: 'S', ask, runSql: async () => { ran++; return []; } });
    assert.equal(ran, 0);
    assert.match(r.note, /skipped/);
    assert.equal(isReadOnlySql('SELECT 1; DROP TABLE x'), false);
    assert.equal(isReadOnlySql('with t as (select 1) select * from t;'), true);
    assert.equal(isReadOnlySql('  select 1'), true);
});

test('model output is read whether it is bare JSON, fenced JSON or prose', () => {
    assert.deepEqual(parseModelJson('{"answer":"a","sql":null}'), { answer: 'a', sql: null });
    assert.deepEqual(parseModelJson('```json\n{"answer":"a","sql":" SELECT 1 "}\n```'), { answer: 'a', sql: 'SELECT 1' });
    assert.deepEqual(parseModelJson('Just words.'), { answer: 'Just words.', sql: null });
    // A sentence, then the object (what the model did when asked to double-check a figure): the query must not be lost
    assert.deepEqual(parseModelJson('I can\'t open the link, so I\'m checking the database.\n{"answer":"The 2,435 Wh sat in consumed_wh.","sql":"WITH sid AS (SELECT 1) SELECT * FROM sid"}'),
        { answer: 'The 2,435 Wh sat in consumed_wh.', sql: 'WITH sid AS (SELECT 1) SELECT * FROM sid' });
    assert.deepEqual(parseModelJson('Checking. {"answer":"","sql":"SELECT 1"} Done.'), { answer: 'Checking.', sql: 'SELECT 1' });
    // Braces in ordinary prose are not a reply object
    assert.deepEqual(parseModelJson('Use {curly} braces {"x":1}'), { answer: 'Use {curly} braces {"x":1}', sql: null });
});

test('Markdown the model used anyway is flattened to plain lines', () => {
    const md = '**Current observations:**\n- Most trailers are `charging`\n\n\n\n## Concerns\n* **Trailer 558**: 5% SOC\n1. keep numbers';
    assert.equal(plainAnswer(md), 'Current observations:\n- Most trailers are charging\n\nConcerns\n- Trailer 558: 5% SOC\n1. keep numbers');
});

test('a conversation is handed to the model as whole exchanges, newest last', () => {
    const stored = [
        { role: 'user', content: 'Which trailers are below 30%?' },
        { role: 'assistant', content: '2 trailers.\n- Trailer 558: 8%', sql: 'SELECT 1', data: [{ unit: 'Trailer 558', soc: 8 }] },
        { role: 'user', content: 'Which of those is in Colorado?' },
        { role: 'assistant', content: 'Trailer 558.', sql: null, data: null },
    ];
    const h = historyForModel(stored);
    assert.deepEqual(h.map(m => m.role), ['user', 'assistant', 'user', 'assistant']);
    assert.deepEqual(JSON.parse(h[1].content), { answer: '2 trailers.\n- Trailer 558: 8%', sql: 'SELECT 1', rows: [{ unit: 'Trailer 558', soc: 8 }] });
    assert.deepEqual(JSON.parse(h[3].content), { answer: 'Trailer 558.', sql: null });
    assert.deepEqual(historyForModel([]), []);
});

test('history keeps only the last exchanges, drops a question that never got an answer, and caps long rows', () => {
    const many = [];
    for (let i = 0; i < 12; i++) many.push({ role: 'user', content: 'q' + i }, { role: 'assistant', content: 'a' + i });
    const h = historyForModel([...many, { role: 'user', content: 'unanswered' }], { turns: 3 });
    assert.equal(h.length, 6);
    assert.equal(h[0].content, 'q9');
    assert.equal(h[h.length - 1].role, 'assistant');
    const big = historyForModel([{ role: 'user', content: 'q' }, { role: 'assistant', content: 'short', data: Array.from({ length: 12 }, () => ({ text: 'x'.repeat(600) })) }], { maxChars: 1000 });
    assert.deepEqual(JSON.parse(big[1].content), { answer: 'short', sql: null });
});

test('a follow-up is asked with the conversation, including when the answer is written from query rows', async () => {
    const history = historyForModel([{ role: 'user', content: 'Which trailers are low?' }, { role: 'assistant', content: 'Trailer 558.' }]);
    const { ask, calls } = scripted(json({ answer: 'draft', sql: 'SELECT 1' }), json({ answer: 'It dropped 12% yesterday.', sql: null }));
    const r = await answerQuestion({ question: 'What about yesterday?', system: 'S', ask, runSql: async () => [{ n: 1 }], history });
    assert.equal(calls[0].history, history);
    assert.equal(calls[1].history, history);
    assert.equal(r.answer, 'It dropped 12% yesterday.');      // the model answered in JSON again; only the words are shown
});

test('a conversation is titled from its first question', () => {
    assert.equal(titleFor('Which trailers are below 30% battery?'), 'Which trailers are below 30% battery');
    assert.equal(titleFor('   '), 'New question');
    const long = titleFor('How many of my trailers have a reducing voltage that is directly related to overcast skies this week?');
    assert.ok(long.length <= 61 && long.endsWith('…') && !long.includes('  '));
});
