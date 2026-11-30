// Looking ahead: forecast watch, visit planning, and one company under two Odoo names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forecastWatch, planVisits, relatedCustomers, km } from './outlook.js';

const SPECS = { total_watts: 1305, system_efficiency: 0.7, total_wh: 11776 };
// radiation in MJ/m² per day: 18 is a clear winter day (5 sun-hours), 2 is heavy overcast
const forecast = (radiation, tempMin = [5, 5, 5], tempMax = [15, 15, 15]) => ({ dates: ['2026-11-30', '2026-12-01', '2026-12-02'], radiation, temp_min: tempMin, temp_max: tempMax });
const trailer = (unit, soc, radiation, over = {}) => ({ key: `v${unit}`, unit: `Trailer ${unit}`, site_id: unit, site: 'Somewhere', soc, useWh: 2400, forecast: forecast(radiation), ...over });

test('a trailer with sun ahead is not flagged', () => {
    const r = forecastWatch({ trailers: [trailer(501, 55, [18, 18, 18])], specs: SPECS });
    assert.equal(r.trailers.length, 0);
    assert.equal(r.checked, 1);
});

test('two overcast days pull a half-full battery under the line, and the reason says so', () => {
    const r = forecastWatch({ trailers: [trailer(558, 45, [10, 2, 2])], specs: SPECS });
    assert.equal(r.trailers.length, 1);
    const t = r.trailers[0];
    assert.equal(t.soc_now, 45);
    assert.deepEqual(t.days.map(d => [d.day, d.soc, d.sun_hours]), [['Tue', 29, 0.6], ['Wed', 13, 0.6]]);
    assert.equal(t.soc_low, 13);
    assert.equal(t.low_day, 'Wed');
    assert.equal(t.level, 'critical');
    assert.match(t.reasons[0], /Tue 0.6 sun-hours, less than it uses/);
});

test('a day that never gets above freezing gives no charge however sunny', () => {
    const r = forecastWatch({ trailers: [trailer(600, 35, [18, 18, 18], { forecast: forecast([18, 18, 18], [-12, -12, -10], [-3, -2, 4]) })], specs: SPECS });
    const t = r.trailers[0];
    assert.equal(t.days[0].soc, 15);                 // lost a day's use with nothing coming in
    assert.match(t.reasons.join('; '), /below freezing all Tue, so no charging/);
    assert.match(t.reasons.join('; '), /freezing Wed morning \(14°F\)/);
});

test('a battery that is low but holding steady is left to the ordinary alerts', () => {
    assert.equal(forecastWatch({ trailers: [trailer(1, 22, [18, 18, 18])], specs: SPECS }).trailers.length, 0);
});

test('a trailer with no usage history or no forecast is counted as unknown, not guessed', () => {
    const r = forecastWatch({ trailers: [trailer(1, 40, [2, 2, 2], { useWh: null }), trailer(2, 40, [2, 2, 2], { forecast: null }), trailer(3, null, [2, 2, 2])], specs: SPECS });
    assert.deepEqual([r.trailers.length, r.checked, r.unknown], [0, 0, 3]);
});

test('the worst projection comes first', () => {
    const r = forecastWatch({ trailers: [trailer(1, 45, [2, 4, 4]), trailer(2, 30, [2, 2, 2])], specs: SPECS });
    assert.deepEqual(r.trailers.map(t => t.unit), ['Trailer 2', 'Trailer 1']);
    assert.equal(r.trailers[1].level, 'watch');
});

const stop = (id, kind, lat, lon, site) => ({ id, kind, unit: `T${id}`, reason: kind, site, site_id: site, lat, lon });
const WICHITA = [37.69, -97.34], ANDOVER = [37.71, -97.14], DENVER = [39.74, -104.99], COSPRINGS = [38.83, -104.82], AUSTIN = [30.27, -97.74];

test('stops near each other become one trip; far ones become their own', () => {
    const r = planVisits({ stops: [
        stop(1, 'offline', ...WICHITA, 'Wichita, Kansas #7'), stop(2, 'service', ...ANDOVER, 'Andover, Kansas'),
        stop(3, 'attention', ...DENVER, 'Denver, Colorado'), stop(4, 'pickup', ...COSPRINGS, 'Colorado Springs, Colorado #4'),
        stop(5, 'delivery', ...AUSTIN, 'Austin, Texas #2'),
    ] });
    assert.deepEqual(r.areas.map(a => a.stops.map(s => s.id)), [[3, 4], [1, 2], [5]]);
    assert.deepEqual(r.areas.map(a => a.name), ['Denver, Colorado', 'Wichita, Kansas', 'Austin, Texas']);
    assert.equal(r.areas[2].urgent, 0);
});

test('a trip starts at its most urgent stop and then goes to the nearest one each time', () => {
    const r = planVisits({ stops: [stop(1, 'service', 37.70, -97.30, 'A'), stop(2, 'service', 37.70, -97.10, 'B'), stop(3, 'offline', 37.70, -97.40, 'C'), stop(4, 'service', 37.70, -97.20, 'D')] });
    assert.deepEqual(r.areas[0].stops.map(s => s.id), [3, 1, 4, 2]);
    assert.ok(r.areas[0].km > 20 && r.areas[0].km < 35);
});

test('trips with outages come first, and stops with no position are listed apart', () => {
    const r = planVisits({ stops: [stop(1, 'service', ...AUSTIN, 'Austin, Texas'), stop(2, 'offline', ...DENVER, 'Denver, Colorado'), { id: 3, kind: 'offline', unit: 'T3', site: null, lat: null, lon: null }] });
    assert.deepEqual(r.areas.map(a => a.name), ['Denver, Colorado', 'Austin, Texas']);
    assert.deepEqual(r.unlocated.map(s => s.id), [3]);
    assert.ok(Math.abs(km({ lat: 37.69, lon: -97.34 }, { lat: 39.74, lon: -104.99 }) - 700) < 40);
});

const group = (id, name, unpaid, unused) => ({ customer_id: id, customer_name: name, unpaid, unused });

test('a trailer with no slot and a similarly named customer with a spare slot are paired up', () => {
    const groups = [group(1, 'Jaco', 1, 0), group(2, 'Jaco General Contractor', 0, 1), group(3, 'JE Dunn Construction', 2, 0), group(4, 'JE Dunn Construction KC MO', 0, 1), group(5, 'JE Dunn Construction OKC', 0, 1), group(6, 'Koch security', 0, 0)];
    const r = relatedCustomers(groups);
    assert.deepEqual(r.get(1).map(x => x.customer_name), ['Jaco General Contractor']);
    assert.deepEqual(r.get(2).map(x => x.customer_name), ['Jaco']);
    assert.deepEqual(r.get(3).map(x => x.customer_name), ['JE Dunn Construction KC MO', 'JE Dunn Construction OKC']);
    assert.equal(r.has(6), false);
});

test('similar names with nothing to trade, or different companies, are not paired', () => {
    assert.equal(relatedCustomers([group(1, 'Harris Constructors', 1, 0), group(2, 'Harris Miniature Golf Courses', 0, 2)]).size, 0);
    assert.equal(relatedCustomers([group(1, 'Jaco', 1, 0), group(2, 'Jaco General Contractor', 1, 0)]).size, 0);
});
