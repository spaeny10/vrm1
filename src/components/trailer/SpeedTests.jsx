import { useEffect, useMemo, useState } from 'react'
import { Line } from 'react-chartjs-2'
import { apiGet } from '../../api/vrm'
import { Card, KV, Badge, Seg, Empty, Loading, DataTable } from '../../ui'
import { fmtAgo, fmtDateTime } from '../../ui/format'
import { baseOptions, chartColors, alpha, cssVar } from '../../ui/chart'

// Speed tests: the results of the test InControl runs on the router on its own schedule (for this
// fleet, once a day on the cellular connection). OMNI runs nothing; it reads the results and keeps them.

const RANGES = [{ key: '30', label: '30 days' }, { key: '90', label: '90 days' }, { key: '365', label: '1 year' }]
const DAY = 24 * 3600 * 1000

const mbps = (v) => (v == null ? '—' : `${Number(v) >= 100 ? Math.round(v) : Number(v).toFixed(1)} Mbps`)
function median(list) {
    const s = list.filter(v => v != null).map(Number).sort((a, b) => a - b)
    if (!s.length) return null
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}
// A test InControl recorded with no speed either way (0 down, 0 up) measured nothing: it did not get
// through, which is not the same as a connection running at zero.
const measured = (t) => Number(t.down_mbps) > 0 || Number(t.up_mbps) > 0
const Result = ({ t }) => (!measured(t) ? <Badge tone="crit">No result</Badge>
    : t.success == null ? <span className="faint">—</span> : t.success ? <Badge tone="ok">Passed</Badge> : <Badge tone="crit">Failed</Badge>)

export default function SpeedTests({ device }) {
    const [range, setRange] = useState('30')
    const [data, setData] = useState(null)
    const [showAll, setShowAll] = useState(false)

    useEffect(() => {
        let alive = true
        setData(null)
        apiGet(`/fleet/network/${encodeURIComponent(device.name)}/speed-tests?days=365`)
            .then(res => { if (alive) setData(res) })
            .catch(() => { if (alive) setData({ tests: [], failed_to_load: true }) })
        return () => { alive = false }
    }, [device.name])

    const all = data?.tests || []
    const shown = useMemo(() => { const from = Date.now() - Number(range) * DAY; return all.filter(t => t.taken_at >= from) }, [all, range])
    const latest = all.length ? all[all.length - 1] : null
    const bar = data?.bar || null
    const c = chartColors()

    const options = useMemo(() => {
        const o = baseOptions({ time: true, unit: 'day', legend: true, yMin: 0, ySuffix: ' Mbps' })
        o.elements = { point: { radius: 2.5, hoverRadius: 5 }, line: { borderWidth: 2, tension: 0 } }
        return o
    }, [])
    const crit = cssVar('--crit')
    const ran = useMemo(() => shown.filter(measured), [shown])
    const dots = (color) => ran.map(t => (t.success === false ? crit : color))

    const columns = [
        { key: 'when', label: 'Tested', render: t => <span>{fmtDateTime(t.taken_at)}</span> },
        { key: 'down', label: 'Download', align: 'r', render: t => (measured(t) ? <span className="num">{mbps(t.down_mbps)}</span> : <span className="faint">—</span>) },
        { key: 'up', label: 'Upload', align: 'r', render: t => (measured(t) ? <span className="num">{mbps(t.up_mbps)}</span> : <span className="faint">—</span>) },
        { key: 'result', label: 'Result', render: t => <Result t={t} /> },
    ]
    const newestFirst = useMemo(() => [...shown].reverse(), [shown])
    const failed = ran.filter(t => t.success === false).length
    const noResult = shown.length - ran.length
    const barText = bar && (bar.down_mbps != null || bar.up_mbps != null)
        ? `InControl fails a test under ${[bar.down_mbps != null && `${bar.down_mbps.toFixed(1)} Mbps down`, bar.up_mbps != null && `${bar.up_mbps.toFixed(1)} Mbps up`].filter(Boolean).join(' or ')}${bar.set_down_kbps != null && bar.set_up_kbps != null ? ` (set there as ${bar.set_down_kbps.toLocaleString()} and ${bar.set_up_kbps.toLocaleString()} kbps)` : ''}.`
        : null

    return (
        <Card title="Speed test" meta={latest ? `last ${fmtAgo(latest.taken_at)}` : null}
            actions={all.length ? <Seg options={RANGES} value={range} onChange={setRange} /> : null}
            foot={<span>
                Run by InControl on the router's cellular connection, on the schedule set there{bar?.schedule?.type === 'daily' ? ' (once a day)' : ''}. OMNI reads the results and keeps them; it does not run tests.
                {barText ? ` ${barText}` : ''}
            </span>}>
            {!data ? <Loading /> : all.length === 0 ? (
                <Empty compact title={data.failed_to_load ? 'Speed tests could not be loaded' : 'No speed test on record'}>
                    {data.failed_to_load ? 'Try again in a moment.'
                        : device.online ? 'InControl has given OMNI no speed test for this router. Results appear here within a couple of hours of a test running.'
                            : 'InControl has given OMNI no speed test for this router, and the router is offline, so none can run.'}
                </Empty>
            ) : (
                <>
                    <div className="grid-2">
                        <div style={{ minWidth: 0 }}>
                            <KV items={[
                                ['Last test', `${fmtDateTime(latest.taken_at)} (${fmtAgo(latest.taken_at)})`],
                                ['Download', measured(latest) ? <b key="d">{mbps(latest.down_mbps)}</b> : '—'],
                                ['Upload', measured(latest) ? <b key="u">{mbps(latest.up_mbps)}</b> : '—'],
                                ['Result', <Result key="r" t={latest} />],
                                ran.length > 1 && [`Typical download, last ${range} days`, mbps(median(ran.map(t => t.down_mbps)))],
                                ran.length > 1 && [`Typical upload, last ${range} days`, mbps(median(ran.map(t => t.up_mbps)))],
                                [`Tests, last ${range} days`, shown.length ? `${shown.length}${failed ? `, ${failed} failed` : ', none failed'}${noResult ? `, ${noResult} with no result` : ''}` : 'none'],
                            ]} />
                            {ran.length > 1 && <div className="faint" style={{ fontSize: 12, marginTop: 8 }}>Typical is the middle result (the median), so one odd test does not move it.</div>}
                            {noResult > 0 && <div className="faint" style={{ fontSize: 12, marginTop: 4 }}>"No result" is a test InControl recorded with no speed either way: it did not get through. Those are left out of the typical speeds and the chart.</div>}
                        </div>
                        <div style={{ minWidth: 0 }}>
                            {ran.length === 0 ? <Empty compact title={shown.length ? 'No test in this period measured a speed' : 'No test in this period'}>The last test was {fmtAgo(latest.taken_at)}.</Empty> : (
                                <div style={{ height: 230 }}>
                                    <Line data={{
                                        datasets: [
                                            { label: 'Download', data: ran.map(t => ({ x: t.taken_at, y: t.down_mbps })), borderColor: c.accent, backgroundColor: alpha(c.accent, 0.1), pointBackgroundColor: dots(c.accent), pointBorderColor: dots(c.accent) },
                                            { label: 'Upload', data: ran.map(t => ({ x: t.taken_at, y: t.up_mbps })), borderColor: c.series[2], pointBackgroundColor: dots(c.series[2]), pointBorderColor: dots(c.series[2]) },
                                        ],
                                    }} options={options} />
                                </div>
                            )}
                            {failed > 0 && <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>Red points are tests InControl marked as failed.</div>}
                        </div>
                    </div>
                    {shown.length > 0 && (
                        <div style={{ marginTop: 16 }}>
                            <DataTable columns={columns} rows={showAll ? newestFirst : newestFirst.slice(0, 7)} rowKey="report_id" />
                            {newestFirst.length > 7 && (
                                <button className="btn sm ghost" style={{ marginTop: 8 }} onClick={() => setShowAll(v => !v)}>
                                    {showAll ? 'Show the last 7' : `Show all ${newestFirst.length}`}
                                </button>
                            )}
                        </div>
                    )}
                </>
            )}
        </Card>
    )
}
