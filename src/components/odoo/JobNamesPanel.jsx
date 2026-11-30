import { useCallback, useState } from 'react'
import { Link } from 'react-router-dom'
import { useApiPolling } from '../../hooks/useApiPolling'
import { apiGet, apiPost } from '../../api/vrm'
import { useToast } from '../ToastProvider'
import { Card, Badge, Icon } from '../../ui'
import { plural } from '../../ui/format'

// The name the customer uses for a site lives in Odoo, in the subscription's Customer
// Reference. This shows which job OMNI thinks each site is, and the open requests it
// would put on a site because their subject names the job.
const HOW = { state: 'Only job in that state', left: 'Only job left for that town', only: 'Customer’s only job' }

export default function JobNamesPanel({ canApply }) {
    const toast = useToast()
    const fn = useCallback(() => apiGet('/odoo/jobs'), [])
    const { data: plan, refetch } = useApiPolling(fn, 5 * 60 * 1000)
    const [busy, setBusy] = useState(false)
    const [showAll, setShowAll] = useState(false)
    if (!plan?.enabled) return null

    const p = plan.pending
    const set = async (on) => {
        setBusy(true)
        try {
            const { result } = await apiPost('/odoo/jobs/apply', { on })
            await refetch()
            if (!on) toast.success('Paused. Job names already brought in stay.')
            else if (result?.errors?.length) toast.error(`Applied, but ${plural(result.errors.length, 'change')} failed: ${result.errors[0].message}`)
            else toast.success([
                result.sites_named ? `${plural(result.sites_named, 'site')} named` : null,
                result.requests_placed ? `${plural(result.requests_placed, 'request')} put on a site` : null,
                result.requests_customer ? `${plural(result.requests_customer, 'request')} given a customer` : null,
                result.requests_corrected ? `${plural(result.requests_corrected, 'request')} given the job’s customer` : null,
            ].filter(Boolean).join(', ') || 'Already up to date')
        } catch (err) { toast.error(err.message) } finally { setBusy(false) }
    }
    const lines = [
        p.sites ? `update the job name on ${plural(p.sites, 'site')}` : null,
        p.requests ? `place ${plural(p.requests, 'open request')}` : null,
    ].filter(Boolean)
    const shown = showAll ? plan.sites : plan.sites.slice(0, 8)

    return (
        <div className="stack">
            <Card title="Job names" actions={<Badge tone={plan.following ? 'ok' : 'off'} dot>{plan.following ? 'Following Odoo' : 'Not started'}</Badge>}>
                <div style={{ fontSize: 14 }}>
                    The Customer Reference on an Odoo subscription is what the customer calls the site.
                    OMNI found the job for {plural(plan.sites.length, 'site')}
                    {lines.length ? <>. {plan.following ? 'Waiting: this will ' : 'Following it will '}{lines.join(' and ')}.</> : '.'}
                </div>
                <div className="faint" style={{ fontSize: 12.5, marginTop: 8 }}>
                    The job name is shown beside the site’s own name, which doesn’t change. A request is put on a site only when its subject names that job, and only once: if someone takes the site off, it stays off. Nothing changes in Odoo.
                </div>
                {canApply && (
                    <div className="btn-row" style={{ marginTop: 14 }}>
                        {(p.total > 0 || !plan.following) && (
                            <button className="btn primary sm" disabled={busy} onClick={() => set(true)}>
                                {busy ? 'Applying…' : plan.following ? `Apply ${plural(p.total, 'change')}` : 'Use Odoo’s job names'}
                            </button>
                        )}
                        {plan.following && <button className="btn ghost sm" disabled={busy} onClick={() => set(false)}>Pause</button>}
                    </div>
                )}
            </Card>

            {plan.requests.length > 0 && (
                <Card title="Requests that will be placed" meta={plan.requests.length} flush>
                    <div className="list">
                        {plan.requests.map(r => (
                            <Link key={r.ticket_id} to={`/helpdesk/${r.ticket_id}`} className="list-row">
                                <div className="main">
                                    <div className="title">#{r.ticket_id} {r.subject}</div>
                                    <div className="desc" style={{ overflowWrap: 'anywhere' }}>
                                        {r.site_name ? <>Site: {r.site_name}</> : <>Customer only: {r.customer}</>}
                                        {r.job && <span className="muted"> · job “{r.job}”</span>}
                                    </div>
                                    {!r.site_name && <div className="faint" style={{ fontSize: 12.5, marginTop: 2 }}>OMNI doesn’t know which site that job is yet.</div>}
                                </div>
                                <Icon name="chevron" />
                            </Link>
                        ))}
                    </div>
                </Card>
            )}

            {plan.sites.length > 0 && (
                <Card title="Sites and their jobs" meta={plan.sites.length} flush
                    foot={plan.sites.length > 8 ? <button className="btn ghost sm" onClick={() => setShowAll(v => !v)}>{showAll ? 'Show fewer' : `Show all ${plan.sites.length}`}</button> : null}>
                    <div className="list">
                        {shown.map(s => (
                            <Link key={s.site_id} to={`/site/${s.site_id}`} className="list-row">
                                <div className="main">
                                    <div className="title">{s.site_name}</div>
                                    {s.jobs.map(j => (
                                        <div key={j.order_id} className="desc" style={{ overflowWrap: 'anywhere' }}>
                                            {j.ref} <span className="faint">· {j.order_name} · {j.customer_name}</span>
                                            {HOW[j.how] && <Badge tone="plain">{HOW[j.how]}</Badge>}
                                        </div>
                                    ))}
                                </div>
                                <Icon name="chevron" />
                            </Link>
                        ))}
                    </div>
                </Card>
            )}

            {plan.ambiguous.length > 0 && (
                <Card title="Sites where more than one job fits" meta={plan.ambiguous.length} flush>
                    <div className="muted" style={{ padding: '12px 18px', borderBottom: '1px solid var(--border)', fontSize: 13 }}>
                        The customer has several jobs in the same town and nothing says which one this site is. Putting the job name in the trailer’s Location in Odoo settles it.
                    </div>
                    <div className="list">
                        {plan.ambiguous.map(s => (
                            <Link key={s.site_id} to={`/site/${s.site_id}`} className="list-row">
                                <div className="main">
                                    <div className="title">{s.site_name}</div>
                                    <div className="desc" style={{ overflowWrap: 'anywhere' }}>{s.jobs.map(j => j.ref).join(' · ')}</div>
                                </div>
                                <Icon name="chevron" />
                            </Link>
                        ))}
                    </div>
                </Card>
            )}

            {plan.unplaced.length > 0 && (
                <Card title="Jobs OMNI couldn’t find a site for" meta={plan.unplaced.length}>
                    <div style={{ fontSize: 13.5, lineHeight: 1.7, overflowWrap: 'anywhere' }}>
                        {plan.unplaced.map(j => <div key={j.order_id}>{j.ref} <span className="faint">· {j.order_name} · {j.customer_name}</span></div>)}
                    </div>
                </Card>
            )}
        </div>
    )
}
