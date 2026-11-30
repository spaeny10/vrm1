// Reading Odoo's fields: plates, fleet statuses, rental lines, prices, HTML.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plateToUnit, odooStateInfo, isTrailerVehicle, isRentalLine, effectiveRate, htmlToText, m2oId, m2oName } from './odooMap.js';

test('a plate is the build year, a dash, then the unit number', () => {
    assert.equal(plateToUnit('24-504'), '504');
    assert.equal(plateToUnit('25-5011'), '5011');
    assert.equal(plateToUnit(' 23-501 '), '501');
});

test('a note in brackets after the plate is not part of the unit', () => {
    assert.equal(plateToUnit('24-509 (Loud Speaker)'), '509');
    assert.equal(plateToUnit('24-513(Alarm Permit)'), '513');
});

test('the unit comes back in the same form OMNI compares names in', () => {
    assert.equal(plateToUnit('25-BV-101'), 'bv-101');
    assert.equal(plateToUnit('25-501N'), '501n');
});

test('a plate that does not follow the pattern is not guessed at', () => {
    assert.equal(plateToUnit('KS 123 ABC'), null);
    assert.equal(plateToUnit('504'), null);
    assert.equal(plateToUnit(''), null);
    assert.equal(plateToUnit(null), null);
});

test('Deployed (Leased) expects a rental', () => {
    const s = odooStateInfo('Deployed [ Leased ]');
    assert.equal(s.expectsRental, true);
    assert.equal(s.group, 'leased');
    assert.equal(s.label, 'Deployed (Leased)');
});

test('Sold (Not Leased) expects none, even though it mentions leasing', () => {
    const s = odooStateInfo('Sold [ Not Leased ]');
    assert.equal(s.expectsRental, false);
    assert.equal(s.group, 'sold');
});

test('stand-by, ready, maintenance and the build line expect no rental', () => {
    for (const name of ['Stand by for Deployment', 'Ready', 'Unscheduled Maintenance', 'Next to Build', 'In Production', 'Waiting on Parts']) {
        assert.equal(odooStateInfo(name).expectsRental, false, name);
    }
    assert.equal(odooStateInfo('Next to Build').group, 'building');
    assert.equal(odooStateInfo('In Transit').group, 'building');
});

test('a demo unit or an unknown status says nothing about a rental', () => {
    assert.equal(odooStateInfo('On Demo').expectsRental, null);
    assert.equal(odooStateInfo('Something new').expectsRental, null);
    assert.equal(odooStateInfo(null).label, 'No status');
});

test('only the trailer model counts as a trailer', () => {
    assert.equal(isTrailerVehicle({ model_id: [3, 'BigView/BV1305'] }), true);
    assert.equal(isTrailerVehicle({ model_id: [9, 'Ford/F-150'] }), false);
    assert.equal(isTrailerVehicle({ model_id: false }), false);
});

test('only the rental product is a rental line', () => {
    assert.equal(isRentalLine({ product_id: [7, 'BV+ TR1305 Rental '] }), true);
    assert.equal(isRentalLine({ product_id: [8, 'BV+ Video Monitoring'] }), false);
    assert.equal(isRentalLine({ product_id: [9, 'MO PBC Cellular Alarm Monitoring / Mobile App'] }), false);
});

test('the rate is the list price less the line discount, to the cent', () => {
    assert.equal(effectiveRate(1975, 0), 1975);
    assert.equal(effectiveRate(1975, 10), 1777.5);
    assert.equal(effectiveRate(1975, 36.709), 1250);
    assert.equal(effectiveRate(1975, undefined), 1975);
    assert.equal(effectiveRate('abc', 5), null);
});

test('HTML becomes readable text', () => {
    assert.equal(htmlToText('<p>Hi Stephanie,</p><p>Can you confirm &amp; reply?<br>Thanks!</p>'), 'Hi Stephanie,\nCan you confirm & reply?\nThanks!');
    assert.equal(htmlToText('<ul><li>one</li><li>two</li></ul>'), '- one\n- two');
    assert.equal(htmlToText(false), '');
});

test('a many2one is [id, name] or false', () => {
    assert.equal(m2oId([12, 'Acme']), 12);
    assert.equal(m2oName([12, 'Acme']), 'Acme');
    assert.equal(m2oId(false), null);
    assert.equal(m2oName(false), null);
});
