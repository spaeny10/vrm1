import { Card, KV, DataTable, Empty } from '../../ui'
import { fmtAgo, fmtNum } from '../../ui/format'
import { TrailerStatusBadge } from '../RentalLifecycle'

// Hardware: the Victron devices on the Cerbo, plus asset and router facts.
export default function HardwareTab({ system, d, device, row }) {
    const devices = system?.devices || []
    const b = row?.battery || null
    const modules = b?.modules_online != null ? b.modules_online + (b.modules_offline || 0) : null
    const columns = [
        { key: 'name', label: 'Device', render: x => <span className="primary">{x.customName || x.name || '—'}</span> },
        { key: 'product', label: 'Product code', render: x => x.productCode ? <span className="mono">{x.productCode}</span> : <span className="faint">—</span> },
        { key: 'serial', label: 'Serial', render: x => x.machineSerialNumber ? <span className="mono">{x.machineSerialNumber}</span> : <span className="faint">—</span> },
        { key: 'fw', label: 'Firmware', render: x => x.firmwareVersion || <span className="faint">—</span> },
    ]

    return (
        <div className="grid-main">
            <Card title="Victron devices" meta={devices.length || null} flush>
                <DataTable columns={columns} rows={devices} rowKey={x => `${x.name}-${x.machineSerialNumber || x.productCode || ''}`}
                    empty={<Empty compact title="No devices reported">The Cerbo GX hasn't sent a device list for this trailer.</Empty>} />
            </Card>
            <div className="stack">
                <Card title="System">
                    <KV items={[
                        ['Cerbo firmware', row?.cerbo?.firmware || d.firmware || '—'],
                        row?.cerbo?.timezone && ['Cerbo clock', <span key="tz">{row.cerbo.timezone}{row.cerbo.clock ? <span className="faint"> · about {row.cerbo.clock.hours_off} h from where the trailer is</span> : null}</span>],
                        row?.cerbo_started_at && ['Cerbo last restarted', fmtAgo(row.cerbo_started_at)],
                        ['Lifetime solar yield', d.lifetimeYield != null ? `${fmtNum(d.lifetimeYield)} kWh` : '—'],
                        d.maxPowerToday != null && ['Peak solar today', `${fmtNum(d.maxPowerToday)} W`],
                        d.mpptMode && ['Charger tracking', d.mpptMode],
                        d.pvVoltage != null && ['PV voltage', `${Number(d.pvVoltage).toFixed(1)} V`],
                        !b && d.minCell != null && ['Cell range', `${Number(d.minCell).toFixed(2)}–${Number(d.maxCell).toFixed(2)} V`],
                        d.consumedAh != null && ['Consumed since full', `${Number(Math.abs(d.consumedAh)).toFixed(0)} Ah`],
                    ]} />
                </Card>
                {b && (
                    <Card title="Battery">
                        <KV items={[
                            ['Bank', `${fmtNum(b.capacity_ah)} Ah${b.build === 'new' ? ' (newer build)' : ''}`],
                            ['Percentage from', row.soc_from === 'measured' ? 'The BMS (measured)' : row.soc_from === 'bms' ? 'The BMS (checked against voltage)' : row.soc_from === 'voltage' ? 'Pack voltage (OMNI’s estimate)' : '—'],
                            b.soh != null && ['Battery health', `${Math.round(b.soh)}%`],
                            modules != null && ['Modules', b.modules_offline ? <span key="m" style={{ color: 'var(--crit)' }}>{b.modules_online} of {modules} online</span> : `${b.modules_online} of ${modules} online`],
                            b.cell_min_v != null && b.cell_max_v != null && ['Cells', `${Number(b.cell_min_v).toFixed(2)}–${Number(b.cell_max_v).toFixed(2)} V`],
                            b.shunt_soc != null && ['Shunt (BMV)', b.shunt_out_of_step ? <span key="s">{Math.round(b.shunt_soc)}% <span className="faint">· not synchronised</span></span> : `${Math.round(b.shunt_soc)}%`],
                        ]} />
                    </Card>
                )}
                {row && (
                    <Card title="Asset">
                        <KV items={[
                            ['Unit', row.unit],
                            ['Product', row.product_code || '—'],
                            ['VIN / serial', row.vin ? <span className="mono">{row.vin}</span> : '—'],
                            ['Status', row.asset_status ? <TrailerStatusBadge status={row.asset_status} /> : <span className="faint">Not in registry</span>],
                            ['VRM site ID', row.site_id > 0 ? <span className="mono">{row.site_id}</span> : '—'],
                        ]} />
                    </Card>
                )}
                {device && (
                    <Card title="Router">
                        <KV items={[
                            ['Model', device.model || '—'],
                            ['Firmware', device.firmware || '—'],
                            ['Serial', device.sn ? <span className="mono">{device.sn}</span> : '—'],
                            ['IMEI', device.cellular?.imei ? <span className="mono">{device.cellular.imei}</span> : '—'],
                        ]} />
                    </Card>
                )}
            </div>
        </div>
    )
}
