// How the assistant's text is read: its shape, and the fleet names in it that become links.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBlocks, splitLead, buildRefMatcher, tokenize } from './richText.js';

const TRAILERS = [
    { unit: 'Trailer 5017', site_id: 900, health: 'offline', site: { name: 'Andover, Kansas' } },
    { unit: 'Trailer 501', site_id: 901, health: 'good', site: { name: 'Wichita, Kansas #1' } },
    { unit: 'trailer 558', site_id: 902, health: 'attention', site: null },
    { unit: 'Trailer 565', site_id: 903, health: 'watch', site: null },
    { unit: 'BVM-101', site_id: 904, health: 'good', site: null },
    { unit: 'Trailer 700', site_id: null, health: 'unknown', site: null },          // no page to link to
];
const SITES = [
    { id: 1, name: 'Wichita, Kansas' }, { id: 2, name: 'Wichita, Kansas #1' }, { id: 12, name: 'Wichita, Kansas #12' },
    { id: 17, name: 'Centennial, Colorado', job: 'Havana centennial, Colorado', customer: { name: 'The Garrett Companies, LLC' } },
];
const find = buildRefMatcher({ trailers: TRAILERS, sites: SITES });
const links = (text) => find(text).map(h => [h.text, h.to]);

test('an Ask answer: a headline, then one item per trailer with its name as the lead', () => {
    const blocks = parseBlocks('5 trailers are below 30% battery right now:\n\n- Trailer 5017: 0% SOC, down 100% over 3h. Voltage reads 28.31V.\n- Trailer 558: 8% SOC, up 3% over 3h.\n\nTrailer 569 sits exactly at 30%.');
    assert.deepEqual(blocks.map(b => b.type), ['p', 'list', 'p']);
    assert.deepEqual(blocks[1].items[0], { lead: 'Trailer 5017', text: '0% SOC, down 100% over 3h. Voltage reads 28.31V.' });
    assert.equal(blocks[1].ordered, false);
});

test('a triage note: labelled lines, and a bare label heads the list under it', () => {
    const blocks = parseBlocks('Likely cause: Battery is depleted.\n\nEvidence:\n- Battery read 0% on Nov 28.\n- Last data was Nov 29 at 3:35 PM; battery temperature is unknown.\n\nNext step: Pull Cerbo history.\n\nSite visit: Not yet. Confirm the cause remotely first.');
    assert.deepEqual(blocks.map(b => b.type), ['field', 'heading', 'list', 'field', 'field']);
    assert.deepEqual(blocks[0], { type: 'field', label: 'Likely cause', text: 'Battery is depleted.' });
    assert.equal(blocks[1].text, 'Evidence');
    assert.equal(blocks[2].items[1].lead, null);                      // "3:35 PM" is a time, not a label
    assert.equal(blocks[4].label, 'Site visit');
});

test('Markdown headings, bold-only lines and capitals lines are all headings; numbered lists are ordered', () => {
    const blocks = parseBlocks('**STATUS SUMMARY**\nTrailer 585 is in poor health.\n\n## Key findings\n- **Solar underperformance**: Yesterday was 34.4%.\n\nRECOMMENDED ACTIONS\n1. Clean the panels\n2. Check the MPPT');
    assert.deepEqual(blocks.map(b => b.type), ['heading', 'p', 'heading', 'list', 'heading', 'list']);
    assert.equal(blocks[0].text, 'STATUS SUMMARY');
    assert.deepEqual(blocks[3].items[0], { lead: 'Solar underperformance', text: 'Yesterday was 34.4%.' });
    assert.equal(blocks[5].ordered, true);
});

test('a sentence is not mistaken for a label, and plain lines stay together as one paragraph', () => {
    assert.deepEqual(splitLead('The trailer and the subscription sit under two different Odoo customers: trailer 591 under "Jaco".'), { lead: null, text: 'The trailer and the subscription sit under two different Odoo customers: trailer 591 under "Jaco".' });
    assert.deepEqual(splitLead('Caution: the hotel names differ.'), { lead: 'Caution', text: 'the hotel names differ.' });
    const blocks = parseBlocks('Hi Alex,\nThanks for letting us know.\n\nWe will follow up.');
    assert.deepEqual(blocks, [{ type: 'p', text: 'Hi Alex,\nThanks for letting us know.' }, { type: 'p', text: 'We will follow up.' }]);
});

test('trailer names link to the trailer, whatever case they were typed in', () => {
    assert.deepEqual(links('Trailer 5017 and trailer 558 are low; BVM-101 is fine.'), [['Trailer 5017', '/trailer/900'], ['trailer 558', '/trailer/902'], ['BVM-101', '/trailer/904']]);
    assert.deepEqual(links('TRAILER 558 is charging'), [['TRAILER 558', '/trailer/902']]);
    assert.equal(find('Trailer 5017')[0].hint, 'Offline · Andover, Kansas');
    assert.equal(find('Trailer 5017')[0].health, 'offline');
});

test('a shorter name is never read inside a longer one', () => {
    assert.deepEqual(links('Trailer 5017 is offline.'), [['Trailer 5017', '/trailer/900']]);      // not Trailer 501
    assert.deepEqual(links('It is at Wichita, Kansas #12.'), [['Wichita, Kansas #12', '/site/12']]);
    assert.deepEqual(links('It is at Wichita, Kansas #1 now.'), [['Wichita, Kansas #1', '/site/2']]);
    assert.deepEqual(links('Somewhere in Wichita, Kansas.'), [['Wichita, Kansas', '/site/1']]);
    assert.deepEqual(links('Trailer 50170 does not exist'), []);
});

test('sites and requests link too; a trailer with no page, a bare number or an unknown name does not', () => {
    assert.deepEqual(links('See request #55 for Centennial, Colorado.'), [['request #55', '/helpdesk/55'], ['Centennial, Colorado', '/site/17']]);
    assert.equal(find('Centennial, Colorado')[0].hint, 'Havana centennial, Colorado · The Garrett Companies, LLC');
    assert.deepEqual(links('Trailer 700 has no readings. 558 kWh were produced. Trailer 999 is unknown.'), []);
    assert.deepEqual(links('Wichita, Kansas #2 is not a site here'), [['Wichita, Kansas', '/site/1']]);
});

test('"Trailers 545, 565 and 566": each number that is a trailer links', () => {
    assert.deepEqual(links('Trailers 501, 565 and 999 moved.'), [['501', '/trailer/901'], ['565', '/trailer/903']]);
});

test('a line is cut into plain, bold, code and linked pieces, in order', () => {
    const t = tokenize('**Trailer 558**: charge is `bulk` at Wichita, Kansas #12', find);
    assert.deepEqual(t.map(p => [p.text, !!p.bold, !!p.code, p.ref?.to || null]), [
        ['Trailer 558', true, false, '/trailer/902'], [': charge is ', false, false, null], ['bulk', false, true, null],
        [' at ', false, false, null], ['Wichita, Kansas #12', false, false, '/site/12'],
    ]);
    assert.deepEqual(tokenize('no names here'), [{ text: 'no names here', bold: false }]);
    assert.deepEqual(tokenize('Trailer 558 again').map(p => p.ref), [undefined]);     // no matcher yet: plain text
});
