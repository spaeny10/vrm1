import { useCallback } from 'react'
import { Link } from 'react-router-dom'
import { useApiPolling } from '../hooks/useApiPolling'
import { apiGet } from '../api/vrm'
import { Page, Card, Badge, Dot, Empty, AllClear, Loading, Icon } from '../ui'
import { plural } from '../ui/format'
import RequestBadge from '../components/helpdesk/RequestBadge'

// Everything that needs someone on site (outages, deliveries, pickups, scheduled service),
// grouped into trips by area and put in a sensible driving order.

const KIND = {
    offline: { tone: 'off', label: 'Offline' },
    attention: { tone: 'crit', label: 'Needs attention' },
    pickup: { tone: 'warn', label: 'Pickup' },
    delivery: { tone: 'info', label: 'Delivery' },
    service: { tone: 'plain', label: 'Service' },
}
const miles = (km) => Math.round(km * 0.621)

export default function VisitPlanner() {
    const fn = useCallback(() => apiGet('/visits/plan'), [])
    const { data, loading, error } = useApiPolling(fn, 120000)
    const areas = data?.areas || []
    const unlocated = data?.unlocated || []

    return (
        <Page title="Visit planner" crumbs={[{ label: 'Field service', to: '/maintenance' }, { label: 'Visit planner' }]}
            sub={data ? `${plural(data.total, 'stop')} in ${plural(areas.length, 'area')} · outages, deliveries, pickups and service due in 14 days` : 'Loading…'}>
            {loading && !data ? <Loading /> : error && !data ? <div className="card"><Empty title="Couldn't build the plan">{error}</Empty></div>
                : data.total === 0 ? <Card><AllClear>Nothing needs a site visit right now.</AllClear></Card> : (
                    <div className="stack">
                        {areas.map((a, i) => (
                            <Card key={i} title={a.name} flush
                                meta={`${plural(a.stops.length, 'stop')}${a.sites > 1 ? ` at ${a.sites} sites · about ${miles(a.km)} mi between them` : a.stops.length > 1 ? ' at one site' : ''}`}
                                actions={a.urgent > 0 ? <Badge tone="crit">{plural(a.urgent, 'outage')}</Badge> : null}>
                                <div className="list">
                                    {a.stops.map((s, n) => <Stop key={s.id} s={s} n={n + 1} />)}
                                </div>
                            </Card>
                        ))}
                        {unlocated.length > 0 && (
                            <Card title="No location on record" meta={unlocated.length} flush>
                                <div className="muted" style={{ padding: '12px 18px', borderBottom: '1px solid var(--border)', fontSize: 13 }}>
                                    These have no GPS position and no site with an address, so they can’t be placed in a trip.
                                </div>
                                <div className="list">{unlocated.map(s => <Stop key={s.id} s={s} />)}</div>
                            </Card>
                        )}
                        <div className="faint" style={{ fontSize: 12.5 }}>
                            Stops within about 75 miles of each other are grouped. Each trip starts at its most urgent stop and goes to the nearest one next; distances are straight-line, so road miles will be higher.
                        </div>
                    </div>
                )}
        </Page>
    )
}

function Stop({ s, n }) {
    const k = KIND[s.kind] || KIND.service
    const body = (
        <>
            {n ? <span className="faint num" style={{ width: 18, textAlign: 'right', flexShrink: 0 }}>{n}</span> : <Dot tone={k.tone} />}
            <div className="main">
                <div className="title">{s.unit || s.site || 'Site visit'} <Badge tone={k.tone}>{k.label}</Badge><RequestBadge request={s.request} /></div>
                <div className="desc" style={{ overflowWrap: 'anywhere' }}>{s.reason}</div>
                {s.site && <div className="faint" style={{ fontSize: 12.5, marginTop: 2 }}>{s.site}</div>}
            </div>
            {s.link && <Icon name="chevron" />}
        </>
    )
    return s.link ? <Link to={s.link} className="list-row">{body}</Link> : <div className="list-row">{body}</div>
}
