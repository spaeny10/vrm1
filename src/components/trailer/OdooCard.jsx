import { useCallback } from 'react'
import { useApiPolling } from '../../hooks/useApiPolling'
import { apiGet } from '../../api/vrm'
import { Card, KV } from '../../ui'

// What Odoo's fleet records say about this trailer. Read-only: Odoo is where these
// are changed. Renders nothing when Odoo isn't connected or doesn't list the unit.
export default function OdooCard({ unit }) {
    const fn = useCallback(() => (unit ? apiGet(`/odoo/vehicle?unit=${encodeURIComponent(unit)}`) : Promise.resolve(null)), [unit])
    const { data } = useApiPolling(fn, 300000)
    const v = data?.vehicle
    if (!v) return null
    return (
        <Card title="In Odoo" actions={<a className="btn ghost sm" href={v.url} target="_blank" rel="noreferrer">Open in Odoo</a>}>
            <KV items={[
                ['Status', v.status],
                ['Customer', v.customer || '—'],
                ['Location', v.location || '—'],
                ['Plate', v.plate],
                v.vin && ['VIN', <span key="v" className="mono">{v.vin}</span>],
            ]} />
        </Card>
    )
}
