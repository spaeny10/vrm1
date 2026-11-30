import { useState } from 'react'
import { Link } from 'react-router-dom'
import { apiPost } from '../../api/vrm'
import { useToast } from '../ToastProvider'
import { Card, Badge, Empty, AllClear, Loading, Icon } from '../../ui'
import { plural } from '../../ui/format'

// What following Odoo will change in OMNI's customers, contacts, trailers and sites.
// A person reads this and presses the button; after that each sync keeps them in step.
export default function CustomersPanel({ plan, canApply, onChanged }) {
    const toast = useToast()
    const [busy, setBusy] = useState(false)
    if (!plan) return <Card><Loading /></Card>

    const p = plan.pending
    const set = async (on) => {
        setBusy(true)
        try {
            const { result } = await apiPost('/odoo/customers-apply', { on })
            await onChanged()
            if (!on) toast.success('Paused. Nothing already brought in is removed.')
            else if (result?.errors?.length) toast.error(`Applied, but ${plural(result.errors.length, 'change')} failed: ${result.errors[0].message}`)
            else toast.success(summary(result) || 'Already up to date')
        } catch (err) { toast.error(err.message) } finally { setBusy(false) }
    }

    const adds = plan.companies.filter(c => c.action === 'create')
    const links = plan.companies.filter(c => c.action === 'link')
    const updates = plan.companies.filter(c => c.action === 'update')
    const lines = [
        p.companies_create ? `add ${plural(p.companies_create, 'customer')}` : null,
        p.companies_link ? `match ${plural(p.companies_link, 'existing customer')} to Odoo` : null,
        p.companies_update ? `update ${plural(p.companies_update, 'customer')}` : null,
        p.contacts_create + p.contacts_link + p.contacts_update ? `add or update ${plural(p.contacts_create + p.contacts_link + p.contacts_update, 'contact')}` : null,
        p.sites_assign ? `give ${plural(p.sites_assign, 'site')} ${p.sites_assign === 1 ? 'its' : 'their'} customer` : null,
        p.trailers_link ? `tie ${plural(p.trailers_link, 'trailer')} to ${p.trailers_link === 1 ? 'its' : 'their'} Odoo record` : null,
        p.trailers_vin ? `fill in ${plural(p.trailers_vin, 'missing VIN')}` : null,
    ].filter(Boolean)

    return (
        <div className="stack">
            <Card title="Customers, contacts and sites" actions={<Badge tone={plan.following ? 'ok' : 'off'} dot>{plan.following ? 'Following Odoo' : 'Not started'}</Badge>}>
                {p.total === 0 ? (
                    <AllClear>{plan.following ? 'Customers, contacts, trailers and sites match Odoo.' : 'Nothing to bring in from Odoo right now.'}</AllClear>
                ) : (
                    <>
                        <div style={{ fontSize: 14 }}>
                            {plan.following ? 'Waiting for you: this will ' : 'Following Odoo will '}
                            {lines.join(', ')}.
                        </div>
                        <div className="faint" style={{ fontSize: 12.5, marginTop: 8 }}>
                            {plan.following
                                ? 'Scheduled syncs apply small changes by themselves. A batch this size waits for someone to look at it.'
                                : 'Odoo’s names, addresses and contact details replace what OMNI has for these customers. Rentals and prices are not touched, a customer already set on a site is never replaced, and nothing changes in Odoo.'}
                        </div>
                    </>
                )}
                {canApply && (
                    <div className="btn-row" style={{ marginTop: 14 }}>
                        {(p.total > 0 || !plan.following) && (
                            <button className="btn primary sm" disabled={busy || (p.total === 0 && plan.following)} onClick={() => set(true)}>
                                {busy ? 'Applying…' : plan.following ? `Apply ${plural(p.total, 'change')}` : p.total ? `Apply ${plural(p.total, 'change')} and follow Odoo` : 'Start following Odoo'}
                            </button>
                        )}
                        {plan.following && <button className="btn ghost sm" disabled={busy} onClick={() => set(false)}>Pause</button>}
                    </div>
                )}
            </Card>

            {plan.sites.conflicts.length > 0 && (
                <Card title="Sites shared by more than one customer" meta={plan.sites.conflicts.length} flush>
                    <div className="muted" style={{ padding: '12px 18px', borderBottom: '1px solid var(--border)', fontSize: 13 }}>
                        Odoo has these sites’ trailers leased to different customers, so OMNI can’t pick one. Usually the site is really two jobs and should be split, or a trailer has moved. Set the customer on the site page.
                    </div>
                    <div className="list">
                        {plan.sites.conflicts.map(s => (
                            <Link key={s.site_id} to={`/site/${s.site_id}`} className="list-row">
                                <div className="main">
                                    <div className="title">{s.site_name}</div>
                                    {s.options.map(o => <div key={o.partner_id} className="desc" style={{ overflowWrap: 'anywhere' }}>{o.name}: {o.units.join(', ')}</div>)}
                                </div>
                                <Icon name="chevron" />
                            </Link>
                        ))}
                    </div>
                </Card>
            )}

            {plan.sites.assign.length > 0 && (
                <Card title="Sites that get a customer" meta={plan.sites.assign.length} flush>
                    <div className="list">
                        {plan.sites.assign.map(s => (
                            <Link key={s.site_id} to={`/site/${s.site_id}`} className="list-row">
                                <div className="main">
                                    <div className="title">{s.site_name}</div>
                                    <div className="desc" style={{ overflowWrap: 'anywhere' }}>{s.name}</div>
                                    <div className="faint" style={{ fontSize: 12.5, marginTop: 2, overflowWrap: 'anywhere' }}>{s.units.join(', ')}</div>
                                </div>
                                <Icon name="chevron" />
                            </Link>
                        ))}
                    </div>
                </Card>
            )}

            {plan.sites.misplaced.length > 0 && (
                <Card title="Trailers left out because Odoo has them somewhere else" meta={plan.sites.misplaced.length} flush>
                    <div className="muted" style={{ padding: '12px 18px', borderBottom: '1px solid var(--border)', fontSize: 13 }}>
                        Odoo’s location for these names a different state from the site OMNI has them on, so they don’t decide that site’s customer. One of the two systems is out of date.
                    </div>
                    <div className="list">
                        {plan.sites.misplaced.map(m => (
                            <Link key={m.unit} to={`/site/${m.site_id}`} className="list-row">
                                <div className="main">
                                    <div className="title">{m.unit}</div>
                                    <div className="desc" style={{ overflowWrap: 'anywhere' }}><span className="faint">Odoo:</span> {m.customer} · {m.odoo_location}</div>
                                    <div className="desc"><span className="faint">OMNI:</span> {m.site_name}</div>
                                </div>
                                <Icon name="chevron" />
                            </Link>
                        ))}
                    </div>
                </Card>
            )}

            {(adds.length > 0 || links.length > 0 || updates.length > 0) && (
                <Card title="Customers" meta={adds.length + links.length + updates.length}>
                    <NameList label="To add" names={adds.map(c => c.name)} />
                    <NameList label="Already in OMNI, to be matched to Odoo" names={links.map(c => c.name)} />
                    <NameList label="To update from Odoo" names={updates.map(c => `${c.name} (${c.changes.join(', ')})`)} />
                </Card>
            )}

            {p.total === 0 && plan.sites.conflicts.length === 0 && plan.sites.misplaced.length === 0 && !plan.following && (
                <Card><Empty compact>Odoo has no customers on leased trailers or rental subscriptions yet.</Empty></Card>
            )}
        </div>
    )
}

function NameList({ label, names }) {
    if (!names.length) return null
    return (
        <div style={{ marginBottom: 12 }}>
            <div className="faint" style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 4 }}>{label} · {names.length}</div>
            <div style={{ fontSize: 13.5, lineHeight: 1.6, overflowWrap: 'anywhere' }}>{names.join(' · ')}</div>
        </div>
    )
}

function summary(r) {
    if (!r) return ''
    const parts = [
        r.companies_created ? `${plural(r.companies_created, 'customer')} added` : null,
        r.companies_linked ? `${r.companies_linked} matched` : null,
        r.companies_updated ? `${r.companies_updated} updated` : null,
        r.contacts_created + r.contacts_linked + r.contacts_updated ? plural(r.contacts_created + r.contacts_linked + r.contacts_updated, 'contact') : null,
        r.sites_assigned ? `${plural(r.sites_assigned, 'site')} given a customer` : null,
        r.trailers_linked ? `${plural(r.trailers_linked, 'trailer')} tied to Odoo` : null,
    ].filter(Boolean)
    return parts.join(', ')
}
