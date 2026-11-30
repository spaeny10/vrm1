// ============================================================
// Job names: what the customer calls each site.
//
// OMNI names a site after where it is ("Centennial, Colorado"). The
// name everyone actually uses ("Havana") lives in Odoo, in the
// subscription's Customer Reference. This file works out which
// subscription's job each OMNI site is, and which job a help desk
// request is talking about. Pure: no I/O, nothing is applied here.
// ============================================================
import { normalizeCompanyName } from './odooMap.js';
import { customerResolver, pairTrailers, stateInText, locationCheck } from './odooCustomers.js';
import { placeWords } from './odooMatch.js';

// Odoo fills the reference with "<salesperson>'s opportunity" when nobody typed one
export const jobName = (ref) => {
    const s = String(ref ?? '').replace(/\s+/g, ' ').trim();
    return !s || /opportunity$/i.test(s) ? null : s;
};

// Words that turn up in references and requests without naming a place
const GENERIC = new Set([
    'bvt', 'unit', 'units', 'number', 'additional', 'recurring', 'trailer', 'trailers', 'plus', 'month', 'months', 'year',
    'agreement', 'care', 'construction', 'north', 'south', 'east', 'west', 'city', 'county', 'offline', 'online', 'camera', 'cameras',
]);
export const jobWords = (text) => new Set([...placeWords(text)].filter(w => !w.startsWith('state:') && !GENERIC.has(w)));

// "Pointe" and "Point": the same word typed twice
const same = (a, b) => a === b || (a.length >= 5 && b.length >= 5 && (a.startsWith(b) || b.startsWith(a)));
const has = (set, w) => { for (const x of set) if (same(x, w)) return true; return false; };
const shared = (a, b) => [...a].filter(w => has(b, w));

// One company entered under two names in Odoo ("Jaco" / "Jaco General Contractor")
export function sameCompany(a, b) {
    const x = normalizeCompanyName(a).split(' ').filter(Boolean), y = normalizeCompanyName(b).split(' ').filter(Boolean);
    if (!x.length || !y.length) return false;
    const [small, big] = x.length <= y.length ? [x, y] : [y, x];
    return small.join('').length >= 3 && small.every((w, i) => big[i] === w);
}

// One job per live subscription that has a usable reference (an order's lines share it)
export function listJobs(subs = []) {
    const byOrder = new Map();
    for (const s of subs) {
        const ref = jobName(s.ref);
        if (s.ended || s.customer_id == null || !ref || byOrder.has(s.order_id)) continue;
        byOrder.set(s.order_id, {
            order_id: s.order_id, order_name: s.name, ref, customer_id: s.customer_id, customer_name: s.customer_name,
            words: jobWords(`${ref} ${s.ship_text || ''}`), state: stateInText(`${ref} ${s.ship_text || ''}`),
        });
    }
    return [...byOrder.values()];
}

// How many of a set of jobs use each word: a word few jobs use says more
function wordCounts(jobs) {
    return (w) => jobs.filter(j => has(j.words, w)).length;
}

// The jobs that best fit a set of words: [{ job, common, score }] for the top score, or [].
// counted: the jobs a word's rarity is measured over (defaults to the jobs offered).
function bestJobs(jobs, words, counted = jobs) {
    const count = wordCounts(counted);
    const scored = jobs.map(job => {
        const common = shared(job.words, words);
        return { job, common, score: common.reduce((n, w) => n + 1 / count(w), 0) };
    }).filter(s => s.score > 0);
    const top = Math.max(0, ...scored.map(s => s.score));
    return scored.filter(s => top - s.score < 1e-9);
}

const brief = (j, how) => ({ order_id: j.order_id, order_name: j.order_name, ref: j.ref, customer_id: j.customer_id, customer_name: j.customer_name, how });

// Which job each OMNI site is.
// subs: live subscriptions (buildSubscriptions)   rows: fleet board rows   vehicles / partners: Odoo mirror
// sites: OMNI job sites   companies: OMNI customers [{ id, name, odoo_partner_id }]
// Returns {
//   sites:     [{ site_id, site_name, job_name, order_names, jobs: [{ order_name, ref, customer_name, how }] }]
//   ambiguous: [{ site_id, site_name, jobs }]   two or more of the customer's jobs fit equally
//   unplaced:  [{ order_name, ref, customer_name }]   jobs no site was found for
// }
// how: 'name'  the reference and the site (or its trailers' Odoo locations) share a telling word
//      'state' the customer's only job in that state, at their only unnamed site in that state
//      'left'  two of the customer's jobs fit, and the other one is already somewhere else
//      'only'  the customer's one job, at their one site
// Odoo's Location for a trailer describes the job Odoo thinks it is on, which is not always
// where the trailer is: one that names another state is ignored, and a job that some site's
// own name already points to is not moved to wherever one of its trailers has ended up.
export function siteJobs({ subs = [], rows = [], vehicles = [], partners = [], sites = [], companies = [], modelName = 'BV1305' }) {
    const jobs = listJobs(subs);
    const customerOf = customerResolver(partners);
    const vehicleByRow = new Map(pairTrailers({ rows, vehicles, modelName }).map(p => [p.row.key, p.vehicle]));
    const partnerOfCompany = new Map(companies.filter(c => c.odoo_partner_id != null).map(c => [c.id, { id: c.odoo_partner_id, name: c.name }]));

    // Jobs grouped by company, counting two spellings of one company as one
    const families = [];
    for (const j of jobs) {
        const f = families.find(x => x.jobs.some(o => o.customer_id === j.customer_id || sameCompany(o.customer_name, j.customer_name)));
        if (f) f.jobs.push(j); else families.push({ jobs: [j], places: [] });
    }

    // Each site, once per company Odoo has there, with every description of the place we have
    for (const site of sites) {
        if (site.is_headquarters) continue;
        const customers = new Map();
        const owner = partnerOfCompany.get(site.company_id);
        if (owner) customers.set(owner.id, owner.name);
        const said = [];
        for (const r of rows) {
            if (r.site?.id !== site.id) continue;
            const v = vehicleByRow.get(r.key);
            if (!v || locationCheck(v.location, site) === 'differ') continue;   // Odoo has it somewhere else: it says nothing about this site
            const c = customerOf(v.driver_id);
            if (c) customers.set(c.id, c.name);
            if (v.location) said.push(v.location);
        }
        const state = stateInText(site.name) || stateInText(site.address);
        const own = jobWords([site.name, site.address].filter(Boolean).join(' '));
        const words = jobWords([site.name, site.address, ...said].filter(Boolean).join(' '));
        for (const f of families) {
            if (![...customers].some(([id, name]) => f.jobs.some(j => j.customer_id === id || sameCompany(j.customer_name, name)))) continue;
            f.places.push({ site, state, own, words, picked: null, tied: null });
        }
    }

    for (const f of families) {
        // 1. the words say so
        const fitsState = (j, p) => !(j.state && p.state && j.state !== p.state);
        // Jobs that some site's own name or address points to
        const anchored = new Set(f.places.flatMap(p => f.jobs.filter(j => fitsState(j, p) && shared(j.words, p.own).length > 0).map(j => j.order_id)));
        for (const p of f.places) {
            const offered = f.jobs.filter(j => fitsState(j, p) && (!anchored.has(j.order_id) || shared(j.words, p.own).length > 0));
            const fits = bestJobs(offered, p.words, f.jobs);
            if (fits.length === 1) p.picked = brief(fits[0].job, 'name');
            else if (fits.length > 1) p.tied = fits.map(x => brief(x.job, 'name'));
        }
        // 2. what is left over pairs off when there is only one way to do it
        const taken = new Set(f.places.filter(p => p.picked).map(p => p.picked.order_id));
        // Several jobs fit a site equally, and all but one of them already have a site of their own
        const leftover = f.places.filter(p => !p.picked && p.tied).map(p => ({ p, left: p.tied.filter(j => !taken.has(j.order_id)) })).filter(x => x.left.length === 1);
        for (const { p, left } of leftover) { p.picked = { ...left[0], how: 'left' }; taken.add(left[0].order_id); }
        const freeJobs = f.jobs.filter(j => !taken.has(j.order_id));
        const freePlaces = f.places.filter(p => !p.picked);
        if (f.jobs.length === 1 && f.places.length === 1 && freePlaces.length === 1) {
            const [j] = f.jobs, [p] = f.places;
            if (!(j.state && p.state && j.state !== p.state)) p.picked = brief(j, 'only');
        } else {
            for (const state of new Set(freePlaces.map(p => p.state).filter(Boolean))) {
                const there = freePlaces.filter(p => p.state === state), named = freeJobs.filter(j => j.state === state);
                if (there.length === 1 && named.length === 1) there[0].picked = brief(named[0], 'state');
            }
        }
    }

    // A site shared by two companies carries both jobs
    const bySite = new Map(), tiedBySite = new Map();
    for (const f of families) for (const p of f.places) {
        if (p.picked) { if (!bySite.has(p.site.id)) bySite.set(p.site.id, { site: p.site, jobs: [] }); bySite.get(p.site.id).jobs.push(p.picked); }
        else if (p.tied) { if (!tiedBySite.has(p.site.id)) tiedBySite.set(p.site.id, { site: p.site, jobs: [] }); tiedBySite.get(p.site.id).jobs.push(...p.tied); }
    }
    const named = [...bySite.values()].map(({ site, jobs: list }) => {
        const refs = [...new Set(list.map(j => j.ref))];
        return {
            site_id: site.id, site_name: site.name, jobs: list,
            job_name: refs.length <= 2 ? refs.join(' · ') : `${refs.slice(0, 2).join(' · ')} +${refs.length - 2} more`,
            order_names: [...new Set(list.map(j => j.order_name))].join(', '),
        };
    });
    const placed = new Set(named.flatMap(s => s.jobs.map(j => j.order_id)));
    return {
        sites: named.sort((a, b) => a.site_name.localeCompare(b.site_name, undefined, { numeric: true })),
        ambiguous: [...tiedBySite.values()].filter(t => !bySite.has(t.site.id)).map(t => ({ site_id: t.site.id, site_name: t.site.name, jobs: t.jobs })),
        unplaced: jobs.filter(j => !placed.has(j.order_id)).map(j => brief(j, null)),
    };
}

// Words in a company's name that don't tell it from another company
const COMPANY_FILLER = new Set(['construction', 'constructors', 'companies', 'general', 'contractor', 'contractors', 'development', 'group', 'systems', 'holdings', 'sales', 'auto', 'property', 'experts', 'civil', 'security', 'division', 'services', 'management', 'miniature', 'golf']);
// Long words that describe a kind of place rather than name one: not enough on their own
const COMMON = new Set(['stadium', 'airport', 'apartments', 'storage', 'parking', 'dealership', 'amphitheater', 'restaurant', 'industrial', 'residence', 'extension', 'football', 'boarding', 'workforce', 'maintenance', 'wireless', 'mountain', 'highlands', 'crossing', 'landscaping', 'laydown', 'project', 'investigate', 'missing', 'remediation']);
const companyWords = (name) => normalizeCompanyName(name).split(' ').filter(w => w.length >= 4 && !COMPANY_FILLER.has(w));

// Which job a request is about, going by its subject.
// Returns null, or { jobs, customer: { id, name }, how }:
//   how: 'job'      the subject names the job (jobs holds it; two when they fit equally)
//        'only'     the subject names the customer, who has one job
//        'customer' the subject names the customer and nothing more (jobs is empty)
export function matchRequestToJob(subject, subs = []) {
    const jobs = listJobs(subs);
    const words = jobWords(subject);
    if (!words.size) return null;

    const customers = new Map();
    for (const s of subs) if (!s.ended && s.customer_id != null) customers.set(s.customer_id, s.customer_name);
    const named = [...customers].filter(([, name]) => companyWords(name).some(w => has(words, w))).map(([id, name]) => ({ id, name }));
    // Two different customers in one subject: can't tell whose request it is
    if (named.length > 1 && !named.every(c => sameCompany(c.name, named[0].name))) return null;
    const customer = named[0] || null;
    const pool = customer ? jobs.filter(j => named.some(c => c.id === j.customer_id)) : jobs;
    const customerWordSet = new Set(named.flatMap(c => companyWords(c.name)));
    const asked = new Set([...words].filter(w => !has(customerWordSet, w)));

    const fits = bestJobs(pool, asked);
    if (fits.length) {
        const count = wordCounts(pool);
        const oneCompany = fits.every(x => x.job.customer_id === fits[0].job.customer_id || sameCompany(x.job.customer_name, fits[0].job.customer_name));
        // Words nobody outside the best fits uses
        const telling = [...new Set(fits.flatMap(x => x.common))].filter(w => count(w) === fits.filter(x => x.common.includes(w)).length);
        // With no customer named, one short or everyday word is not enough to go on
        const strong = customer ? telling.length > 0
            : oneCompany && (telling.filter(w => !COMMON.has(w)).length >= 2 || telling.some(w => w.length >= 7 && !COMMON.has(w)));
        if (strong) return { jobs: fits.map(x => x.job), customer: customer || { id: fits[0].job.customer_id, name: fits[0].job.customer_name }, how: 'job' };
    }
    if (!customer) return null;
    if (pool.length === 1) return { jobs: pool, customer, how: 'only' };
    return { jobs: [], customer, how: 'customer' };
}
