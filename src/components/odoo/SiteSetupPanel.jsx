import { useCallback, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useApiPolling } from '../../hooks/useApiPolling'
import { apiGet, apiPost } from '../../api/vrm'
import { useToast } from '../ToastProvider'
import { Card, Badge, Stats, Stat, Chips, DataTable, Modal, Loading, Icon } from '../../ui'
import { fmtDateTime, plural } from '../../ui/format'

// The one-time setup: a site for every live Odoo rental subscription, named by its Customer
// Reference; each trailer on the site its subscription is for; everything else on no site
// (Site Unknown). It is shown here first, a person starts it, and it runs once. After that
// sites are made and trailers moved by hand.
const HOW = { confirmed: 'Confirmed subscription', high: 'Likely subscription', medium: 'Likely subscription', yard: 'In the yard, nobody paying', none: 'No subscription found' }

export default function SiteSetupPanel({ isAdmin, onChanged }) {
    const toast = useToast()
    const fn = useCallback(() => apiGet('/site-setup'), [])
    const { data, loading, refetch } = useApiPolling(fn, 5 * 60 * 1000)
    const [view, setView] = useState('sites')
    const [confirming, setConfirming] = useState(false)
    const [busy, setBusy] = useState(false)
    const plan = data?.plan
    const s = plan?.summary

    const unknown = useMemo(() => (plan?.trailers || []).filter(t => t.to === 'unknown'), [plan])
    const moving = useMemo(() => (plan?.trailers || []).filter(t => t.to !== 'unknown' && t.moves), [plan])

    if (loading && !data) return <Loading />
    if (!data?.enabled) return null

    if (data.done) {
        const d = data.done
        return (
            <Card title="Sites from Odoo subscriptions" actions={<Badge tone="ok" dot>Set up</Badge>}>
                <div style={{ fontSize: 14 }}>
                    Sites were set up from Odoo{d.at ? ` on ${fmtDateTime(d.at)}` : ''}{d.by ? ` by ${d.by}` : ''}:
                    {' '}{plural(d.sites_created || 0, 'site')} created, {d.sites_renamed || 0} renamed, {plural(d.trailers_moved || 0, 'trailer')} moved,
                    {' '}{d.trailers_unknown || 0} sent to Site Unknown, {plural(d.sites_archived || 0, 'old site')} put away.
                </div>
                <div className="faint" style={{ fontSize: 12.5, marginTop: 8 }}>
                    From here on OMNI does not make sites or move trailers. People do both on the <Link className="link" to="/sites">Sites</Link> page: a new site is made from an active subscription, and a trailer stays where it was put until someone moves it.
                </div>
            </Card>
        )
    }

    const run = async () => {
        setBusy(true)
        try {
            const r = await apiPost('/site-setup/run')
            toast.success(`Done: ${plural(r.done.sites_created, 'site')} created, ${r.done.sites_renamed} renamed, ${plural(r.done.trailers_moved, 'trailer')} moved, ${r.done.trailers_unknown} to Site Unknown`)
            setConfirming(false)
            await Promise.all([refetch(), onChanged?.()])
        } catch (err) { toast.error(err.message) }
        setBusy(false)
    }

    const siteCols = [
        { key: 'name', label: 'Site', sort: x => x.name, render: x => <div><span className="primary">{x.name}</span>{x.needs_name && <> <Badge tone="warn">No reference in Odoo</Badge></>}<div className="sub">{x.customer_name} · {x.order_name}</div></div> },
        { key: 'action', label: 'How', sort: x => x.action, render: x => x.action === 'reuse' ? <span className="muted">Takes over {x.was ? `"${x.was}"` : 'the site of the same name'}</span> : x.action === 'keep' ? <span className="muted">Already set</span> : <span>New site</span> },
        { key: 'trailers', label: 'Trailers', sort: x => x.trailers.length, render: x => x.trailers.length ? <span>{x.trailers.map(u => String(u).replace(/^trailer /i, '')).join(', ')}</span> : <span className="faint">None found yet</span> },
        { key: 'slots', label: 'Pays for', align: 'r', sort: x => x.slots, render: x => <span className="num">{x.slots}</span> },
        { key: 'flags', label: 'Check', render: x => <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
            {x.over > 0 && <Badge tone="warn">{x.over} more than paid for</Badge>}
            {x.apart.length > 0 && <span title={x.apart.join(', ')}><Badge tone="warn">Trailers not in one place</Badge></span>}
            {x.no_customer && <Badge tone="warn">Customer not in OMNI yet</Badge>}
        </span> },
    ]
    const trailerCols = [
        { key: 'unit', label: 'Trailer', sort: x => x.unit, render: x => <span className="primary">{x.unit}</span> },
        { key: 'from', label: 'Now on', sort: x => x.from?.name || '', render: x => <span className="muted">{x.from?.name || 'No site'}</span> },
        { key: 'to', label: 'Goes to', sort: x => x.site_name || '', render: x => x.to === 'unknown' ? <Badge tone="warn">Site Unknown</Badge> : <span>{x.site_name}</span> },
        { key: 'how', label: 'Why', sort: x => x.how, render: x => <span className="muted">{HOW[x.how] || x.how}{x.to === 'unknown' && x.rental_id != null ? ' · on rent' : ''}{x.hint ? ` · maybe ${x.hint.name} (${x.hint.order_name})` : ''}</span> },
    ]

    return (
        <div className="stack">
            <Card title="Set up sites from Odoo subscriptions" actions={<Badge tone="off" dot>Not done yet</Badge>}>
                <div style={{ fontSize: 14 }}>
                    This runs once. Every active rental subscription in Odoo gets a site named by its Customer Reference, with the subscription's customer.
                    A trailer goes on the site its subscription is for. A trailer with no subscription goes to Site Unknown for someone to place.
                </div>
                <div style={{ marginTop: 14 }}><Stats>
                    <Stat label="Sites" value={s.subscriptions} hint={`${s.sites_reuse} take over an existing site, ${s.sites_create} new`} />
                    <Stat label="Trailers placed" value={s.placed} hint={`${s.placed_confirmed} confirmed, ${s.placed_suggested} likely`} />
                    <Stat label="Site Unknown" value={s.unknown} hint={`${s.unknown_on_rent} on rent, ${s.unknown_with_hint} with a guess`} />
                    <Stat label="Old sites put away" value={s.sites_retire} hint="kept, hidden from lists" />
                </Stats></div>
                <div className="faint" style={{ fontSize: 12.5, marginTop: 10 }}>
                    A site that takes over an existing one keeps that site's notes, contacts and requests. Nothing is deleted. Rentals are pointed at the same site as their trailer; prices and customers on rentals are not touched.
                    {s.sites_need_name > 0 && ` ${plural(s.sites_need_name, 'subscription')} ${s.sites_need_name === 1 ? 'has' : 'have'} no Customer Reference in Odoo, so the site is named after the customer and order until someone renames it.`}
                    {' '}After this, nothing moves by itself.
                </div>
                {isAdmin
                    ? <div className="btn-row" style={{ marginTop: 14 }}><button className="btn primary sm" onClick={() => setConfirming(true)}>Set up sites from Odoo…</button></div>
                    : <div className="faint" style={{ fontSize: 12.5, marginTop: 10 }}>An admin starts this.</div>}
            </Card>

            <Card flush title="What it will do" actions={
                <Chips value={view} onChange={setView} options={[
                    { key: 'sites', label: 'Sites', count: plan.sites.length },
                    { key: 'unknown', label: 'To Site Unknown', dot: 'warn', count: unknown.length },
                    { key: 'moving', label: 'Trailers that move', count: moving.length },
                    { key: 'retire', label: 'Old sites put away', count: plan.retire.length },
                ]} />}>
                {view === 'sites' && <DataTable columns={siteCols} rows={plan.sites} rowKey="order_id" />}
                {view === 'unknown' && <DataTable columns={trailerCols} rows={unknown} rowKey="key" />}
                {view === 'moving' && <DataTable columns={trailerCols} rows={moving} rowKey="key" />}
                {view === 'retire' && <DataTable rowKey="site_id" rows={plan.retire} columns={[
                    { key: 'name', label: 'Old site', sort: x => x.name, render: x => <span className="primary">{x.name}</span> },
                    { key: 'trailers', label: 'Trailers on it now', align: 'r', sort: x => x.trailers, render: x => <span className="num">{x.trailers}</span> },
                ]} />}
            </Card>

            {confirming && (
                <Modal title="Set up sites from Odoo" onClose={() => setConfirming(false)}
                    footer={<>
                        <button className="btn ghost" onClick={() => setConfirming(false)}>Cancel</button>
                        <button className="btn primary" onClick={run} disabled={busy}>{busy ? 'Working…' : 'Set up sites'}</button>
                    </>}>
                    <div className="callout">
                        <Icon name="alert" size={16} />
                        <span>
                            This creates {plural(s.sites_create, 'site')}, renames {s.sites_reuse}, moves {plural(moving.length, 'trailer')}, sends {s.unknown} to Site Unknown and puts {plural(s.sites_retire, 'old site')} away.
                            It runs once and can't be undone in one step; every change is written to the audit log with what it was before.
                        </span>
                    </div>
                </Modal>
            )}
        </div>
    )
}
