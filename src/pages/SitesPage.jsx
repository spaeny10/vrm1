import { useCallback, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useApiPolling } from '../hooks/useApiPolling'
import { fetchBoardSites } from '../api/vrm'
import { useAuth } from '../components/AuthProvider'
import { SiteUnknownCard, NewSiteModal, SubscriptionBadge } from '../components/sites/SiteTools'
import { Page, Card, DataTable, Chips, Search, Badge, Dot, Loading, Empty, Icon } from '../ui'
import { plural } from '../ui/format'

const WORST = {
    offline: { tone: 'off', label: 'Trailer offline' },
    attention: { tone: 'crit', label: 'Needs attention' },
    watch: { tone: 'warn', label: 'Watch' },
    good: { tone: 'ok', label: 'Healthy' },
    unknown: { tone: 'warn', label: 'Not monitored' },
    inactive: { tone: 'off', label: 'Yard' },
    empty: { tone: 'plain', label: 'No trailers' },
}

// Every job site with its health rollup, who is paying for it, and rental activity.
// A site is made by a person from an active Odoo subscription; trailers on no site are
// listed first (Site Unknown) for someone to place.
export default function SitesPage() {
    const navigate = useNavigate()
    const [q, setQ] = useState('')
    const [filter, setFilter] = useState('all')
    const [creating, setCreating] = useState(false)
    const { user } = useAuth()
    const canEdit = user?.role === 'admin' || user?.role === 'technician'
    const fetchFn = useCallback(() => fetchBoardSites(), [])
    const { data, loading, refetch } = useApiPolling(fetchFn, 60000)
    const sites = data?.sites || []
    // With Odoo connected every site but the yard says who is paying for it
    const fromOdoo = sites.some(s => s.subscription)
    const unpaid = (s) => !!s.subscription && s.subscription.state !== 'active'

    const counts = useMemo(() => ({
        all: sites.length,
        issues: sites.filter(s => s.worst === 'attention' || s.worst === 'offline').length,
        active: sites.filter(s => s.trailers > 0 && !s.is_hq).length,
        empty: sites.filter(s => s.trailers === 0).length,
        unpaid: sites.filter(unpaid).length,
    }), [sites])

    const filtered = useMemo(() => {
        const term = q.trim().toLowerCase()
        return sites.filter(s => {
            if (filter === 'issues' && !(s.worst === 'attention' || s.worst === 'offline')) return false
            if (filter === 'active' && !(s.trailers > 0 && !s.is_hq)) return false
            if (filter === 'empty' && s.trailers !== 0) return false
            if (filter === 'unpaid' && !unpaid(s)) return false
            return !term || [s.name, s.job, s.customer?.name, s.address, s.uid].some(v => v && v.toLowerCase().includes(term))
        })
    }, [sites, q, filter])

    const columns = [
        {
            key: 'name', label: 'Site', sort: s => s.name,
            render: s => <div><span className="primary">{s.name}</span>{s.is_hq && <Badge tone="info">HQ</Badge>}{s.archived && <> <Badge tone="off">Old site</Badge></>}<div className="sub">{s.job ? <>{s.job} · </> : null}{s.customer?.name || (s.is_hq ? 'Big View yard' : 'No customer')}</div></div>
        },
        {
            key: 'health', label: 'Health', sort: s => ['offline', 'attention', 'watch', 'good', 'empty'].indexOf(s.worst),
            render: s => {
                const w = WORST[s.worst]
                const issues = (s.health.attention || 0) + (s.health.offline || 0)
                return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Dot tone={w.tone} />{w.label}{issues > 0 && <span className="faint">({issues})</span>}</span>
            }
        },
        { key: 'trailers', label: 'Trailers', align: 'r', sort: s => s.trailers, render: s => <span className="num">{s.trailers}</span> },
        ...(fromOdoo ? [{ key: 'subscription', label: 'Odoo subscription', sort: s => (s.subscription ? s.subscription.state : 'z'), render: s => s.is_hq ? <span className="faint">—</span> : <SubscriptionBadge subscription={s.subscription} trailers={s.trailers} /> }] : []),
        { key: 'billing', label: 'Billing', align: 'r', sort: s => s.rentals_billing, render: s => s.rentals_open ? <span className="num">{s.rentals_billing}<span className="faint"> / {s.rentals_open} open</span></span> : <span className="faint">—</span> },
        { key: 'address', label: 'Address', sort: s => s.address, render: s => <span className="muted">{s.address || '—'}</span> },
    ]

    return (
        <Page title="Sites" sub={data ? `${plural(counts.active, 'active site')} · ${plural(counts.all, 'site')} total` : 'Loading…'}
            actions={fromOdoo && canEdit && <button className="btn primary" onClick={() => setCreating(true)}><Icon name="plus" />New site</button>}>
            <div className="stack">
                <SiteUnknownCard sites={sites} canEdit={canEdit} onMoved={refetch} />
            <div>
                <div className="toolbar">
                    <Search value={q} onChange={setQ} placeholder="Search site, customer, address…" />
                    <Chips value={filter} onChange={setFilter} options={[
                        { key: 'all', label: 'All', count: counts.all },
                        { key: 'issues', label: 'Has issues', dot: 'crit', count: counts.issues },
                        { key: 'active', label: 'Active', count: counts.active },
                        { key: 'empty', label: 'No trailers', count: counts.empty },
                        ...(fromOdoo ? [{ key: 'unpaid', label: 'No active subscription', dot: 'warn', count: counts.unpaid }] : []),
                    ]} />
                </div>
                <Card flush foot={fromOdoo
                    ? 'A site is made from an active Odoo rental subscription and named by its Customer Reference. Trailers stay where they were put until someone moves them.'
                    : "New sites are added from the customer's page so every site belongs to a customer."}>
                    {loading && !data ? <Loading /> : (
                        <DataTable columns={columns} rows={filtered} onRowClick={s => navigate(`/site/${s.id}`)}
                            empty={<Empty compact title="No sites match">Try a different search.</Empty>} />
                    )}
                </Card>
            </div>
            </div>
            {creating && <NewSiteModal onClose={() => setCreating(false)} onCreated={(site) => { setCreating(false); refetch(); if (site?.id) navigate(`/site/${site.id}`) }} />}
        </Page>
    )
}
