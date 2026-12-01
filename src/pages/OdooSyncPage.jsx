import { useCallback, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useApiPolling } from '../hooks/useApiPolling'
import { apiGet, apiPost } from '../api/vrm'
import { useAuth } from '../components/AuthProvider'
import { useToast } from '../components/ToastProvider'
import { Page, Card, Stats, Stat, Chips, Seg, Badge, Empty, AllClear, Loading, Icon, KV } from '../ui'
import CustomersPanel from '../components/odoo/CustomersPanel'
import JobNamesPanel from '../components/odoo/JobNamesPanel'
import LinksPanel from '../components/odoo/LinksPanel'
import SiteSetupPanel from '../components/odoo/SiteSetupPanel'
import { useWorkspace } from '../components/WorkspaceProvider'
import { fmtAgo, fmtDateTime, plural } from '../ui/format'

// Odoo is the source for customers, subscriptions and fleet status.
// This page shows how the last copy went and where the two systems
// disagree about the fleet. It changes nothing in either system.

const TONE = {
    leased_no_rental: 'crit', rental_not_leased: 'warn', customer_differs: 'warn', location_differs: 'warn', duplicate_plate: 'warn',
    unparseable_plate: 'warn', in_odoo_not_registered: 'info', registered_not_in_odoo: 'info',
    customer_missing: 'plain', vin_mismatch: 'plain',
}
// What each difference means and what to do about it
const HELP = {
    leased_no_rental: 'Odoo says a customer is leasing these, but OMNI has no rental for them. They may be going unbilled in OMNI’s figures.',
    rental_not_leased: 'OMNI shows these on rent, but Odoo says they are on stand-by, sold or in for service. One of the two is out of date.',
    in_odoo_not_registered: 'Trailers in Odoo’s fleet that OMNI has no record of.',
    registered_not_in_odoo: 'Trailers in OMNI that Odoo’s fleet does not list.',
    customer_differs: 'The two systems name different customers for the same trailer.',
    location_differs: 'Odoo’s location for the trailer names a different state from the site OMNI has it on. Either the trailer has moved and one system was not updated, or its GPS position is old.',
    customer_missing: 'Odoo knows the customer; OMNI has none on the trailer’s rental or site yet.',
    vin_mismatch: 'Both systems have a VIN for the trailer and they are not the same.',
    duplicate_plate: 'Two Odoo vehicles resolve to the same unit number, so neither can be matched. Fix the plates in Odoo.',
    unparseable_plate: 'The Odoo plate is not in the usual “year-unit” form (for example 24-504), so the trailer can’t be matched. Fix the plate in Odoo.',
}
const PLACEMENT = { on_rent: 'On rent', customer_site: 'At a customer site, no rental', unknown: 'On no site, away from the yard', yard: 'In the yard', shop: 'In the shop', unplaced: 'No location', retired: 'Retired' }
const RENTAL = { reserved: 'reserved', delivered: 'delivered, not billing yet', billing: 'billing', called_off: 'called off', awaiting_pickup: 'awaiting pickup' }
const RUN = { ok: ['ok', 'Complete'], partial: ['warn', 'Partly failed'], failed: ['crit', 'Failed'], held: ['warn', 'Held back'] }

export default function OdooSyncPage() {
    const { user } = useAuth()
    const toast = useToast()
    const { workspace } = useWorkspace()
    const showMoney = workspace !== 'tech'
    const canSync = user?.role === 'admin' || user?.role === 'technician'
    const [filter, setFilter] = useState('all')
    const [syncing, setSyncing] = useState(false)
    const [switching, setSwitching] = useState(false)
    // ?view=customers opens straight on the customers view, so other pages can link to it
    const [params, setParams] = useSearchParams()
    const wanted = params.get('view')
    const view = wanted === 'customers' || wanted === 'sites' ? wanted : wanted === 'prices' && showMoney ? 'prices' : 'fleet'
    const setView = (v) => setParams(v === 'fleet' ? {} : { view: v }, { replace: true })

    const statusFn = useCallback(() => apiGet('/odoo/status'), [])
    const diffFn = useCallback(() => apiGet('/odoo/fleet-diff'), [])
    const { data: status, loading, refetch: refetchStatus } = useApiPolling(statusFn, 60000)
    const { data: diff, refetch: refetchDiff } = useApiPolling(diffFn, 120000)
    const planFn = useCallback(() => apiGet('/odoo/customers-plan'), [])
    const { data: plan, refetch: refetchPlan } = useApiPolling(planFn, 120000)
    const linksFn = useCallback(() => (showMoney ? apiGet('/odoo/links') : Promise.resolve(null)), [showMoney])
    const { data: links, refetch: refetchLinks } = useApiPolling(linksFn, 120000)
    const linksTodo = links?.summary ? links.summary.trailers - links.summary.confirmed - links.summary.no_subscription + (links.problems?.length || 0) : 0

    const syncNow = async () => {
        setSyncing(true)
        try {
            const { run } = await apiPost('/odoo/sync')
            await Promise.all([refetchStatus(), refetchDiff(), refetchPlan(), refetchLinks()])
            if (run.status === 'ok') toast.success('Synced with Odoo')
            else toast.error(run.errors?.[0]?.message || 'The sync did not finish cleanly')
        } catch (err) { toast.error(err.message) } finally { setSyncing(false) }
    }

    const setImporting = async (on) => {
        setSwitching(true)
        try {
            const { result } = await apiPost('/odoo/helpdesk-import', { on })
            await refetchStatus()
            if (!on) toast.success('Import paused. Requests already brought in stay in the help desk.')
            else if (result?.errors?.length) toast.error(`${result.imported} brought in, ${result.errors.length} could not be: ${result.errors[0].message}`)
            else toast.success(result?.imported || result?.linked ? `${plural((result.imported || 0) + (result.linked || 0), 'request')} brought into the help desk` : 'Import is on. Nothing new to bring in.')
        } catch (err) { toast.error(err.message) } finally { setSwitching(false) }
    }

    if (loading && !status) return <Loading />
    if (!status?.enabled) {
        return (
            <Page title="Odoo sync">
                <div className="card">
                    <Empty title="Odoo isn’t connected yet">
                        Create an API key in Odoo (Preferences, Account Security, New API Key), then set ODOO_URL and ODOO_API_KEY
                        in Railway. OMNI only reads from Odoo; it never changes anything there.
                    </Empty>
                </div>
            </Page>
        )
    }

    const last = status.last_run
    const [runTone, runLabel] = RUN[last?.status] || ['off', 'Not run yet']
    const s = diff?.summary
    const counts = s?.counts || {}
    const types = diff?.types || {}
    const all = (diff?.differences || [])
    const main = all.filter(d => !d.aside)
    const aside = all.filter(d => d.aside)
    const shown = filter === 'all' ? main : filter === 'aside' ? aside : main.filter(d => d.type === filter)
    const leased = s?.by_state?.find(x => /leased\)/i.test(x.label) && !/not/i.test(x.label))?.count ?? 0

    const chipOptions = [
        { key: 'all', label: 'All', count: main.length },
        ...Object.keys(types).filter(t => counts[t]).map(t => ({ key: t, label: types[t], count: counts[t], dot: TONE[t] === 'plain' ? undefined : TONE[t] })),
        ...(aside.length ? [{ key: 'aside', label: 'Not tracked in Odoo', count: aside.length }] : []),
    ]

    return (
        <Page title="Odoo sync"
            sub={status.last_ok ? `Last copied from ${status.host} ${fmtAgo(status.last_ok.finished_at)} · runs every ${status.every_minutes} minutes`
                : last ? `No copy from ${status.host} has succeeded yet` : `Connected to ${status.host} · first copy is on its way`}
            actions={canSync && <button className="btn" onClick={syncNow} disabled={syncing || status.running}><Icon name="refresh" />{syncing || status.running ? 'Syncing…' : 'Sync now'}</button>}>

            {last && last.status !== 'ok' && (
                <div className="card" style={{ borderColor: 'var(--crit)', marginBottom: 16 }}>
                    <div className="card-body">
                        <b style={{ color: 'var(--crit)' }}>The last sync {last.status === 'held' ? 'was held back' : last.status === 'partial' ? 'only partly worked' : 'failed'}.</b>
                        {(last.errors || []).map((e, i) => <div key={i} className="muted" style={{ marginTop: 4 }}>{e.step}: {e.message}</div>)}
                        {last.status === 'held' && <div className="muted" style={{ marginTop: 4 }}>Odoo returned far fewer records than last time, so nothing was marked as removed. Check the API user’s access in Odoo.</div>}
                        <div className="faint" style={{ marginTop: 6, fontSize: 12.5 }}>
                            OMNI keeps the last good copy{status.last_ok ? ` (${fmtDateTime(status.last_ok.finished_at)})` : ''} until a sync succeeds.
                        </div>
                    </div>
                </div>
            )}

            {!diff ? <Loading /> : !diff.synced ? (
                <div className="card"><Empty title="Nothing copied from Odoo yet">The first sync runs shortly after the server starts. Use “Sync now” to run it straight away.</Empty></div>
            ) : (
                <>
                    <Stats>
                        <Stat label="Leased in Odoo" value={leased} hint={`of ${plural(s.odoo_trailers, 'trailer')} in Odoo’s fleet`} />
                        <Stat label="Covered by subscriptions" value={diff.subscriptions.trailers_covered} hint={`${plural(diff.subscriptions.count, 'subscription')} · ${plural(diff.subscriptions.customers, 'customer')}`} />
                        <Stat label="On rent in OMNI" value={diff.omni.on_rent} hint={`${s.matched} of ${s.omni_trailers} OMNI trailers found in Odoo`} />
                        <Stat label="Differences" value={s.total} dot={s.total ? 'warn' : 'ok'} hint={s.total ? 'to settle below' : 'the fleets agree'} />
                    </Stats>

                    <div className="grid-main">
                        <div className="stack">
                            <div><Seg value={view} onChange={setView} options={[
                                { key: 'fleet', label: `Fleet differences${s.total ? ` (${s.total})` : ''}` },
                                { key: 'sites', label: 'Sites' },
                                { key: 'customers', label: `Customers${plan?.pending?.total ? ` (${plan.pending.total})` : ''}` },
                                ...(showMoney ? [{ key: 'prices', label: `Subscriptions and prices${linksTodo ? ` (${linksTodo})` : ''}` }] : []),
                            ]} /></div>
                            {view === 'sites' && <SiteSetupPanel isAdmin={user?.role === 'admin'} onChanged={() => Promise.all([refetchDiff(), refetchPlan(), refetchLinks()])} />}
                            {view === 'customers' && <CustomersPanel plan={plan?.enabled ? plan : null} canApply={canSync} onChanged={() => Promise.all([refetchPlan(), refetchDiff(), refetchStatus()])} />}
                            {view === 'customers' && <JobNamesPanel canApply={canSync} />}
                            {view === 'prices' && <LinksPanel review={links?.enabled ? links : null} canApply={canSync} onChanged={() => Promise.all([refetchLinks(), refetchDiff(), refetchPlan()])} />}
                            {view === 'fleet' && <div>
                                <div className="toolbar"><Chips value={filter} onChange={setFilter} options={chipOptions} /></div>
                                <Card flush>
                                    {filter !== 'all' && (HELP[filter] || filter === 'aside') && (
                                        <div className="muted" style={{ padding: '12px 18px', borderBottom: '1px solid var(--border)', fontSize: 13 }}>
                                            {filter === 'aside' ? 'Hubs, test rigs, shop units and renamed units. Odoo’s fleet was never going to list these, so they are not counted as differences.' : HELP[filter]}
                                        </div>
                                    )}
                                    {shown.length === 0
                                        ? (filter === 'all' ? <AllClear>Odoo and OMNI agree about every trailer.</AllClear> : <Empty compact>None.</Empty>)
                                        : <div className="list">{shown.map((d, i) => <DiffRow key={`${d.type}-${d.unit}-${i}`} d={d} label={types[d.type]} />)}</div>}
                                </Card>
                            </div>}
                        </div>

                        <div className="stack">
                            <Card title="Odoo fleet status">
                                <KV items={s.by_state.map(x => [x.label, x.count])} />
                                {(s.not_yet_built > 0 || s.sold_unregistered > 0) && (
                                    <div className="faint" style={{ fontSize: 12.5, marginTop: 10 }}>
                                        Not expected in OMNI: {[s.not_yet_built ? `${s.not_yet_built} still being built` : null, s.sold_unregistered ? `${s.sold_unregistered} sold` : null].filter(Boolean).join(', ')}.
                                    </div>
                                )}
                            </Card>
                            {status.help_desk?.available && (
                                <Card title="Help desk">
                                    <KV items={[
                                        ['Open tickets in Odoo', status.help_desk.open_in_odoo],
                                        ['Brought into OMNI', status.help_desk.in_omni ? `${status.help_desk.in_omni} (${status.help_desk.open_in_omni} open)` : 'None yet'],
                                        ['Importing', <Badge key="i" tone={status.help_desk.importing ? 'ok' : 'off'} dot>{status.help_desk.importing ? 'On' : 'Off'}</Badge>],
                                    ]} />
                                    <div className="faint" style={{ fontSize: 12.5, margin: '10px 0' }}>
                                        {status.help_desk.importing
                                            ? 'Each sync brings in new open tickets and new replies from Odoo’s BIGView teams. No emails are sent.'
                                            : 'Brings Odoo’s open BIGView tickets into the help desk with their history, dates and owners, then keeps them up to date. No emails are sent, and nothing changes in Odoo.'}
                                    </div>
                                    {canSync && (status.help_desk.importing
                                        ? <button className="btn sm" disabled={switching} onClick={() => setImporting(false)}>Pause import</button>
                                        : <button className="btn primary sm" disabled={switching || !status.help_desk.open_in_odoo} onClick={() => setImporting(true)}>{switching ? 'Importing…' : `Bring in ${plural(status.help_desk.open_in_odoo, 'open ticket')}`}</button>)}
                                </Card>
                            )}
                            <Card title="Last sync">
                                <KV items={[
                                    ['Result', <Badge key="r" tone={runTone} dot>{runLabel}</Badge>],
                                    last && ['Finished', fmtDateTime(last.finished_at)],
                                    last && ['Started by', /^manual/.test(last.trigger) ? last.trigger.replace(/^manual:\s*/, '') : 'Schedule'],
                                    ['Trailers', status.records['fleet.vehicle']?.present ?? 0],
                                    ['Subscriptions', status.records['sale.order']?.present ?? 0],
                                    ['Customers and contacts', status.records['res.partner']?.present ?? 0],
                                    (status.records['fleet.vehicle']?.missing || 0) > 0 && ['Removed from Odoo', status.records['fleet.vehicle'].missing],
                                    last?.counts?.help_desk && ['Help desk', helpDeskLine(last.counts.help_desk)],
                                    last?.counts?.customer_sync && ['Customers and sites', last.counts.customer_sync.waiting_for_review ? `${plural(last.counts.customer_sync.pending, 'change')} waiting for review` : last.counts.customer_sync.applied ? 'Updated' : 'Up to date'],
                                ]} />
                                <div className="faint" style={{ fontSize: 12.5, marginTop: 10 }}>OMNI reads from Odoo and never changes anything there.</div>
                            </Card>
                        </div>
                    </div>
                </>
            )}
        </Page>
    )
}

// What the last run did to the help desk, in a few words
function helpDeskLine(h) {
    const parts = [
        h.imported ? `${h.imported} new` : null,
        h.messages_added ? plural(h.messages_added, 'new message') : null,
        h.closed ? `${h.closed} closed` : null,
        h.waiting ? `${h.waiting} still to come` : null,
    ].filter(Boolean)
    return parts.length ? parts.join(' · ') : 'Up to date'
}

function odooLine(o, type) {
    if (!o) return 'Not in Odoo’s fleet'
    if (type === 'vin_mismatch') return `VIN ${o.vin}`
    return [o.state, o.customer, o.location].filter(Boolean).join(' · ') || `Plate ${o.plate}`
}

function omniLine(m, type) {
    if (!m) return 'Not in OMNI'
    if (type === 'vin_mismatch') return `VIN ${m.vin}`
    const where = m.rental_status ? `On rent (${RENTAL[m.rental_status] || m.rental_status})` : (PLACEMENT[m.placement] || m.placement)
    return [where, m.customer || 'no customer', m.site?.name].filter(Boolean).join(' · ')
}

function DiffRow({ d, label }) {
    const to = d.omni?.site_id != null ? `/trailer/${d.omni.site_id}` : d.omni?.site ? `/site/${d.omni.site.id}` : null
    const body = (
        <>
            <div className="main">
                <div className="title">
                    {d.omni?.unit || (d.odoo?.plate ? `Plate ${d.odoo.plate}` : d.unit)}
                    <Badge tone={TONE[d.type] || 'plain'}>{label || d.type}</Badge>
                </div>
                <div className="desc" style={{ overflowWrap: 'anywhere' }}><span className="faint">Odoo:</span> {odooLine(d.odoo, d.type)}</div>
                <div className="desc" style={{ overflowWrap: 'anywhere' }}><span className="faint">OMNI:</span> {omniLine(d.omni, d.type)}</div>
            </div>
            {to && <Icon name="chevron" />}
        </>
    )
    return to ? <Link to={to} className="list-row">{body}</Link> : <div className="list-row">{body}</div>
}
