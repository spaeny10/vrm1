// ============================================================
// Odoo client: the only file that talks to Odoo.
//
// OMNI copies from Odoo and never writes to it, so only read
// methods can be called from here; anything else throws before a
// request is made.
//
// Transport: Odoo 19 "JSON-2" external API.
//   POST <ODOO_URL>/json/2/<model>/<method>
//   Authorization: bearer <API key>
//   body: the method's arguments by name
// A success is HTTP 200 with the bare return value; an error is
// 4xx/5xx with { name, message, arguments, context, debug }.
// ============================================================
import { ODOO_URL, ODOO_API_KEY, ODOO_DB } from '../config.js';

const READ_METHODS = new Set(['search_read', 'read', 'search_count']);
const PAGE_SIZE = 200;
const TIMEOUT_MS = 30000;
const RETRIES = 2;

// The key was refused (wrong, revoked or expired). Retrying will not help.
export class OdooAuthError extends Error {
    constructor(message) { super(message); this.name = 'OdooAuthError'; }
}

export const odooConfigured = () => !!(ODOO_URL && ODOO_API_KEY);

const pause = (ms) => new Promise(r => setTimeout(r, ms));

async function call(model, method, args = {}) {
    if (!READ_METHODS.has(method)) throw new Error(`Odoo client is read-only: refusing ${model}.${method}`);
    if (!odooConfigured()) throw new Error('Odoo is not configured');
    const url = `${ODOO_URL.replace(/\/+$/, '')}/json/2/${model}/${method}`;
    const headers = {
        'Authorization': `bearer ${ODOO_API_KEY}`,
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'BIGView-OMNI-sync',
    };
    if (ODOO_DB) headers['X-Odoo-Database'] = ODOO_DB;

    let lastError;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
        if (attempt > 0) await pause(1000 * attempt);
        let res;
        try {
            res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(args), signal: AbortSignal.timeout(TIMEOUT_MS) });
        } catch (err) {
            lastError = new Error(`Odoo did not answer (${err.name === 'TimeoutError' ? 'timed out' : err.message})`);
            continue;
        }
        if (res.ok) return res.json();
        let detail = '';
        try { const body = await res.json(); detail = body?.message || body?.name || ''; } catch { /* not JSON */ }
        if (res.status === 401 || res.status === 403) {
            throw new OdooAuthError(`Odoo refused the API key (${res.status}${detail ? `: ${detail}` : ''}). It may have expired; Odoo keys last three months at most.`);
        }
        lastError = new Error(`Odoo ${model}.${method} failed (${res.status}${detail ? `: ${detail}` : ''})`);
        // A bad request will be just as bad the second time
        if (res.status !== 429 && res.status < 500) break;
    }
    throw lastError;
}

// Every record matching the domain, read a page at a time in id order
export async function searchReadAll(model, { domain = [], fields = [] } = {}) {
    const out = [];
    let lastId = 0;
    for (;;) {
        const page = await call(model, 'search_read', {
            domain: [...domain, ['id', '>', lastId]],
            fields, limit: PAGE_SIZE, order: 'id',
        });
        if (!Array.isArray(page)) throw new Error(`Odoo ${model}.search_read returned something other than a list`);
        out.push(...page);
        if (page.length < PAGE_SIZE) return out;
        lastId = page[page.length - 1].id;
        await pause(250);
    }
}

// Specific records by id, in chunks
export async function readByIds(model, ids, fields = []) {
    const out = [];
    const unique = [...new Set(ids.filter(id => Number.isInteger(id)))];
    for (let i = 0; i < unique.length; i += PAGE_SIZE) {
        out.push(...await call(model, 'read', { ids: unique.slice(i, i + PAGE_SIZE), fields }));
        if (i + PAGE_SIZE < unique.length) await pause(250);
    }
    return out;
}

export const searchCount = (model, domain = []) => call(model, 'search_count', { domain });
