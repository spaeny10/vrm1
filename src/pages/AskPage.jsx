import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiGet, apiPost, apiDelete } from '../api/vrm'
import { useToast } from '../components/ToastProvider'
import RichText, { RefText } from '../components/RichText'
import { Page, Empty, Loading, Icon } from '../ui'
import { fmtAgo, fmtDateTime, plural } from '../ui/format'

// Ask the fleet: a conversation with the assistant about the fleet. Each person's
// conversations are kept, so a follow-up can lean on what was asked before and an
// old answer can be found again.

const SUGGESTIONS = [
    'Which trailers are below 30% battery?',
    'Which trailers are losing charge under overcast skies right now?',
    'Which trailers have been offline the longest?',
    'How many trailers does each customer have on rent?',
    'Which trailers used the most data yesterday?',
]

// JSON/array cells from query rows must render as text, not React children
const cellText = (v) => (v == null ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v))

export default function AskPage() {
    const { id } = useParams()
    const convId = id ? Number(id) : null
    const navigate = useNavigate()
    const toast = useToast()
    const [list, setList] = useState(null)              // conversations, newest first
    const [ai, setAi] = useState(true)
    const [messages, setMessages] = useState([])
    const [loadingThread, setLoadingThread] = useState(false)
    const [pending, setPending] = useState(null)        // the question being answered
    const [error, setError] = useState(null)
    const [input, setInput] = useState('')
    const [showHistory, setShowHistory] = useState(false)
    const loaded = useRef(null)                          // conversation the thread on screen belongs to
    const endRef = useRef(null)
    const boxRef = useRef(null)

    const refreshList = useCallback(() => apiGet('/ask/conversations').then(d => { setList(d.conversations || []); setAi(d.ai !== false) }).catch(() => setList([])), [])
    useEffect(() => { refreshList() }, [refreshList])

    // Open a conversation (or a blank one)
    useEffect(() => {
        setError(null); setShowHistory(false)
        if (convId == null) { loaded.current = null; setMessages([]); boxRef.current?.focus(); return }
        if (loaded.current === convId) return           // just created or already on screen
        let alive = true
        setLoadingThread(true); setMessages([])
        apiGet(`/ask/conversations/${convId}`)
            .then(d => { if (alive) { loaded.current = convId; setMessages(d.messages || []) } })
            .catch(err => { if (alive) setError(err.message) })
            .finally(() => { if (alive) setLoadingThread(false) })
        return () => { alive = false }
    }, [convId])

    useEffect(() => { endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }) }, [messages.length, pending])

    // The box grows with what is typed, up to a point
    useEffect(() => {
        const el = boxRef.current
        if (!el) return
        el.style.height = 'auto'
        el.style.height = `${Math.min(el.scrollHeight, 160)}px`
    }, [input])

    const send = async (text) => {
        const question = (text ?? input).trim()
        if (!question || pending) return
        setPending(question); setError(null); setInput('')
        try {
            const d = await apiPost(convId == null ? '/ask/conversations' : `/ask/conversations/${convId}/messages`, { question })
            setMessages(m => [...m, ...d.messages])
            if (convId == null) { loaded.current = d.conversation.id; navigate(`/ask/${d.conversation.id}`, { replace: true }) }
            refreshList()
        } catch (err) {
            setError(err.message)
            setInput(question)                          // nothing was saved: it can be sent again as it was
        } finally {
            setPending(null)
            boxRef.current?.focus()
        }
    }

    const remove = async (c) => {
        if (!confirm(`Delete “${c.title}”? This removes the conversation for good.`)) return
        try {
            await apiDelete(`/ask/conversations/${c.id}`)
            if (c.id === convId) navigate('/ask', { replace: true })
            refreshList()
        } catch (err) { toast.error(err.message) }
    }

    const onKey = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() } }
    const blank = convId == null && !pending && messages.length === 0

    return (
        <Page title="Ask the fleet"
            sub="Ask about trailers, sites, rentals or service. A follow-up remembers what you asked before."
            actions={<>
                <button className="btn ask-history-toggle" onClick={() => setShowHistory(v => !v)}><Icon name="list" />History{list?.length ? ` (${list.length})` : ''}</button>
                {!blank && <button className="btn" onClick={() => navigate('/ask')}><Icon name="plus" />New conversation</button>}
            </>}>
            {!ai ? <Empty title="AI assistant not configured">Ask the fleet needs an Anthropic API key on the server. Ask an administrator to add one.</Empty> : (
                <div className="ask">
                    <nav className={`ask-history ${showHistory ? 'open' : ''}`} aria-label="Earlier conversations">
                        <div className="ask-history-label">Earlier conversations</div>
                        {list == null ? <div className="faint" style={{ fontSize: 13, padding: '6px 10px' }}>Loading…</div>
                            : list.length === 0 ? <div className="faint" style={{ fontSize: 13, padding: '6px 10px' }}>Your questions will be kept here.</div>
                                : list.map(c => (
                                    <div key={c.id} className={`ask-conv ${c.id === convId ? 'on' : ''}`} role="link" tabIndex={0}
                                        onClick={() => navigate(`/ask/${c.id}`)} onKeyDown={e => { if (e.key === 'Enter') navigate(`/ask/${c.id}`) }}
                                        title={`${c.title} · ${plural(c.questions, 'question')} · ${fmtDateTime(c.updated_at)}`}>
                                        <span className="t">{c.title}</span>
                                        <span className="when">{fmtAgo(c.updated_at)}</span>
                                        <button className="icon-btn" aria-label={`Delete ${c.title}`} title="Delete" onClick={e => { e.stopPropagation(); remove(c) }}><Icon name="x" /></button>
                                    </div>
                                ))}
                    </nav>

                    <div className="ask-main">
                        {blank ? (
                            <div className="ask-empty">
                                <h2>What do you want to know?</h2>
                                <div className="muted" style={{ fontSize: 14, maxWidth: 560 }}>
                                    OMNI answers from the live readings and looks at the history when it needs to. Trailers, sites and requests in an answer link to their pages.
                                </div>
                                <div className="chips">
                                    {SUGGESTIONS.map(s => <button key={s} className="chip" onClick={() => send(s)}>{s}</button>)}
                                </div>
                            </div>
                        ) : loadingThread ? <Loading label="Opening conversation…" /> : (
                            <div className="ask-thread" aria-live="polite">
                                {messages.map(m => (m.role === 'user' ? <div key={m.id} className="ask-q">{m.content}</div> : <Answer key={m.id} m={m} />))}
                                {pending && <div className="ask-q">{pending}</div>}
                                {pending && (
                                    <div className="ask-a">
                                        <div className="who"><Icon name="sparkle" /></div>
                                        <div className="body"><span className="thinking" aria-label="Thinking"><i /><i /><i /></span></div>
                                    </div>
                                )}
                                <div ref={endRef} />
                            </div>
                        )}

                        <div className="ask-composer">
                            {error && <div className="callout crit" style={{ marginBottom: 10 }}><Icon name="alert" size={18} /><div>{error}</div></div>}
                            <div className="ask-box">
                                <textarea ref={boxRef} rows={1} value={input} autoFocus disabled={!!pending}
                                    onChange={e => setInput(e.target.value)} onKeyDown={onKey}
                                    placeholder={messages.length ? 'Ask a follow-up…' : 'Ask anything about trailers, sites, rentals or service…'}
                                    aria-label="Your question" />
                                <button className="btn primary" disabled={!!pending || !input.trim()} onClick={() => send()}>
                                    <Icon name="sparkle" />{pending ? 'Thinking…' : 'Ask'}
                                </button>
                            </div>
                            <div className="ask-hint">Enter to send, Shift+Enter for a new line. Answers come from live readings and can be wrong; check before acting.</div>
                        </div>
                    </div>
                </div>
            )}
        </Page>
    )
}

// One answer: the words, then what they were worked out from
function Answer({ m }) {
    const toast = useToast()
    const rows = Array.isArray(m.data) ? m.data : []
    const cols = rows.length ? Object.keys(rows[0]).slice(0, 7) : []
    const copy = async () => {
        try { await navigator.clipboard.writeText(m.content); toast.success('Copied') } catch { toast.error('Copy failed. Select the text and copy it by hand.') }
    }
    return (
        <div className="ask-a">
            <div className="who"><Icon name="sparkle" /></div>
            <div className="body">
                <RichText text={m.content} lead />
                {m.note && <div className="faint" style={{ fontSize: 12.5, marginTop: 6 }}>{m.note}</div>}
                {rows.length > 0 && (
                    <details className="ask-details">
                        <summary>The {plural(rows.length, 'row')} this came from</summary>
                        <div className="table-wrap card" style={{ marginTop: 8 }}>
                            <table className="table">
                                <thead><tr>{cols.map(c => <th key={c}>{c.replace(/_/g, ' ')}</th>)}</tr></thead>
                                <tbody>
                                    {rows.slice(0, 25).map((r, i) => <tr key={i}>{cols.map(c => <td key={c}><RefText text={cellText(r[c])} /></td>)}</tr>)}
                                </tbody>
                            </table>
                            {rows.length > 25 && <div className="card-foot">Showing 25 of {rows.length} rows</div>}
                        </div>
                        {m.sql && <div className="ask-sql">{m.sql}</div>}
                    </details>
                )}
                <div className="ask-meta">
                    <span title={fmtDateTime(m.created_at)}>{fmtAgo(m.created_at)}</span>
                    <button onClick={copy}>Copy</button>
                </div>
            </div>
        </div>
    )
}
