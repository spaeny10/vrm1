// Ask the fleet: what the assistant is told, what happens when its query fails, and what is shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerQuestion, parseModelJson, plainAnswer, trendAndSky, skyWord, isReadOnlySql } from './askFleet.js';

// A scripted model: returns the next reply each time it is asked, and records what it was asked
function scripted(...replies) {
    const calls = [];
    const ask = async (system, user) => { calls.push({ system, user }); return replies.shift(); };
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
});

test('Markdown the model used anyway is flattened to plain lines', () => {
    const md = '**Current observations:**\n- Most trailers are `charging`\n\n\n\n## Concerns\n* **Trailer 558**: 5% SOC\n1. keep numbers';
    assert.equal(plainAnswer(md), 'Current observations:\n- Most trailers are charging\n\nConcerns\n- Trailer 558: 5% SOC\n1. keep numbers');
});
