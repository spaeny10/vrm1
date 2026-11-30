import sgMail from '@sendgrid/mail';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY;
const ALERT_EMAIL_RECIPIENTS = (process.env.ALERT_EMAIL_RECIPIENTS || '')
    .split(',')
    .map(e => e.trim())
    .filter(Boolean);
const FROM_EMAIL = process.env.ALERT_FROM_EMAIL || 'noreply@bigview.ai';

if (SENDGRID_API_KEY) {
    sgMail.setApiKey(SENDGRID_API_KEY);
}

// How the last send went, whoever sent it (an alert, the digest, a help desk reply, a test).
// A key SendGrid accepts can still be refused at send time, so this is what "working" goes by.
let lastSend = null;   // { ok, at, problem }
let lastSendLoaded = false;
// Kept in the settings table as well, so a restart doesn't forget that email is being refused
const LAST_SEND_SETTING = 'email_last_send';
const rememberSend = (outcome) => {
    lastSend = outcome; lastSendLoaded = true;
    import('./db.js').then(db => db.setSetting(LAST_SEND_SETTING, JSON.stringify(outcome))).catch(() => { });
};
async function recallSend() {
    if (lastSendLoaded) return;
    lastSendLoaded = true;
    try {
        const db = await import('./db.js');
        const saved = JSON.parse(await db.getSetting(LAST_SEND_SETTING, 'null'));
        if (saved && typeof saved.ok === 'boolean' && !lastSend) lastSend = saved;
    } catch { /* nothing remembered */ }
}
const rawSend = sgMail.send.bind(sgMail);
sgMail.send = async (...args) => {
    try {
        const out = await rawSend(...args);
        rememberSend({ ok: true, at: Date.now() });
        return out;
    } catch (err) {
        rememberSend({ ok: false, at: Date.now(), problem: explainEmailError(err) });
        throw err;
    }
};

// ---------------------------------------------------------------------------
// Rate-limiting (in-memory, per site, 6-hour window)
// ---------------------------------------------------------------------------

const rateLimitMap = new Map(); // siteId -> timestamp (ms)
const RATE_LIMIT_MS = 6 * 60 * 60 * 1000; // 6 hours

export function checkRateLimit(siteId) {
    const lastSent = rateLimitMap.get(siteId);
    if (!lastSent) return false;
    return (Date.now() - lastSent) < RATE_LIMIT_MS;
}

export function markNotified(siteId) {
    rateLimitMap.set(siteId, Date.now());
}

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

export function isEmailConfigured() {
    return Boolean(SENDGRID_API_KEY);
}

// Why SendGrid refused, in words a person can act on. SendGrid's own message is "Unauthorized" or "Forbidden".
export function explainEmailError(err) {
    const code = err?.code ?? err?.response?.statusCode ?? err?.status;
    const detail = err?.response?.body?.errors?.[0]?.message || err?.message || 'unknown error';
    // SendGrid answers 401 both for a bad key and for an account that may not send any more
    if (/credit/i.test(detail)) return `SendGrid says "${detail}". The key is fine; the SendGrid account has used up what its plan allows, or its trial has ended. Email starts again when the plan is renewed or upgraded in SendGrid.`;
    if (code === 401 && /unauthorized/i.test(detail) && detail.length < 16) return 'SendGrid refused the send as unauthorized and gave no reason. If the key was replaced recently, check SENDGRID_API_KEY in Railway; otherwise check the account in SendGrid (plan, credits, suspension).';
    if (code === 401) return `SendGrid refused the send: "${detail}". If that is about the key, create a new one with Mail Send permission in SendGrid and put it in SENDGRID_API_KEY in Railway.`;
    if (code === 403) return `SendGrid refused to send: ${detail}. This usually means the key has no Mail Send permission, or ${FROM_EMAIL} is not a verified sender in SendGrid.`;
    if (code === 429) return 'SendGrid is limiting how much this account can send right now. Try again later.';
    return `SendGrid could not send: ${detail}`;
}

// Does SendGrid accept the key, and may it send mail? Asked of SendGrid itself (no email is sent),
// and remembered for a few minutes. Returns { ok: true } | { ok: false, problem } | { ok: null } when it can't be checked.
let keyCheck = null;   // { at, result }
export async function checkEmailKey({ maxAgeMs = 5 * 60 * 1000 } = {}) {
    if (!SENDGRID_API_KEY) return { ok: false, problem: 'No SendGrid key is set (SENDGRID_API_KEY).' };
    await recallSend();
    if (lastSend && !lastSend.ok) return { ok: false, problem: lastSend.problem };       // the last real send was refused
    if (lastSend?.ok && Date.now() - lastSend.at < 6 * 3600 * 1000) return { ok: true };
    if (keyCheck && Date.now() - keyCheck.at < maxAgeMs) return keyCheck.result;
    let result;
    try {
        const res = await fetch('https://api.sendgrid.com/v3/scopes', { headers: { Authorization: `Bearer ${SENDGRID_API_KEY}` }, signal: AbortSignal.timeout(8000) });
        if (res.status === 401) result = { ok: false, problem: 'SendGrid rejected the API key. It has been revoked, deleted or mistyped. Create a new key with Mail Send permission in SendGrid and put it in SENDGRID_API_KEY in Railway.' };
        else if (res.ok) {
            const scopes = (await res.json().catch(() => ({}))).scopes || [];
            result = scopes.includes('mail.send') ? { ok: true } : { ok: false, problem: 'The SendGrid key is valid but has no Mail Send permission. Create a key that has it and put it in SENDGRID_API_KEY in Railway.' };
        } else result = { ok: null };          // SendGrid is having trouble, or this key may not read its own scopes: not proof of a bad key
    } catch { result = { ok: null }; }
    keyCheck = { at: Date.now(), result };
    return result;
}
export const forgetEmailKeyCheck = () => { keyCheck = null; };

// ---------------------------------------------------------------------------
// Shared HTML helpers
// ---------------------------------------------------------------------------

const SEVERITY_COLORS = {
    critical: '#e74c3c',
    warning: '#f39c12',
    caution: '#f1c40f',
};

function severityColor(severity) {
    return SEVERITY_COLORS[severity] || '#95a5a6';
}

function wrapHtml(title, bodyContent) {
    return `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
</head>
<body style="margin:0; padding:0; background-color:#1a1d23; font-family:Arial, Helvetica, sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#1a1d23;">
        <tr>
            <td align="center" style="padding:24px 16px;">
                <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px; width:100%; background-color:#23272e; border-radius:8px; overflow:hidden;">
                    <!-- Header -->
                    <tr>
                        <td style="padding:24px 32px; background-color:#2c3038; border-bottom:2px solid #3a3f4b;">
                            <span style="font-size:22px; font-weight:bold; color:#ecf0f1; letter-spacing:0.5px;">BIGView OMNI</span>
                            <span style="font-size:13px; color:#7f8c8d; margin-left:10px;">Fleet Management</span>
                        </td>
                    </tr>
                    <!-- Body -->
                    <tr>
                        <td style="padding:32px; color:#ecf0f1; font-size:14px; line-height:1.6;">
                            ${bodyContent}
                        </td>
                    </tr>
                    <!-- Footer -->
                    <tr>
                        <td style="padding:20px 32px; background-color:#2c3038; border-top:1px solid #3a3f4b; text-align:center;">
                            <a href="https://omni.bigview.ai" style="color:#3498db; text-decoration:none; font-size:13px;">omni.bigview.ai</a>
                            <p style="margin:8px 0 0; color:#7f8c8d; font-size:11px;">This is an automated notification from BIGView OMNI.</p>
                        </td>
                    </tr>
                </table>
            </td>
        </tr>
    </table>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// sendAlertEmail
// ---------------------------------------------------------------------------

export async function sendAlertEmail(alert) {
    if (!isEmailConfigured() || ALERT_EMAIL_RECIPIENTS.length === 0) return;

    const { site_id, site_name, job_site_name, streak_days, severity, deficit_days } = alert;
    const color = severityColor(severity);

    const deficitRows = (deficit_days || []).map(d => {
        const throttleBadge = d.throttled
            ? `<span style="display:inline-block;background:#f39c12;color:#1a1d23;padding:2px 6px;border-radius:3px;font-size:10px;margin-left:6px;">THROTTLED</span>`
            : '';
        return `
        <tr>
            <td style="padding:8px 12px; border-bottom:1px solid #3a3f4b; color:#ecf0f1;">${d.date}</td>
            <td style="padding:8px 12px; border-bottom:1px solid #3a3f4b; color:#ecf0f1; text-align:right;">${(d.yield_wh / 1000).toFixed(2)} kWh</td>
            <td style="padding:8px 12px; border-bottom:1px solid #3a3f4b; color:#ecf0f1; text-align:right;">${(d.consumed_wh / 1000).toFixed(2)} kWh</td>
            <td style="padding:8px 12px; border-bottom:1px solid #3a3f4b; color:${color}; text-align:right; font-weight:bold;">
                -${(d.deficit_wh / 1000).toFixed(2)} kWh${throttleBadge}
            </td>
        </tr>`;
    }).join('');

    const hasThrottled = (deficit_days || []).some(d => d.throttled);
    const throttleNote = hasThrottled
        ? `<p style="font-size:13px;color:#95a5a6;margin-top:16px;">
             <strong>Note:</strong> Days marked "THROTTLED" had high battery SOC (≥88%) with MPPT in Float/Storage mode.
             Small deficits on these days are typically due to intentional solar throttling, not energy shortage.
           </p>`
        : '';

    const body = `
        <div style="margin-bottom:24px;">
            <span style="display:inline-block; padding:4px 12px; border-radius:4px; background-color:${color}; color:#fff; font-size:12px; font-weight:bold; text-transform:uppercase;">${severity}</span>
        </div>
        <h2 style="margin:0 0 8px; color:#ecf0f1; font-size:18px;">Energy Deficit Alert</h2>
        <p style="margin:0 0 20px; color:#bdc3c7;">
            <strong>${site_name}</strong> (ID&nbsp;${site_id})${job_site_name ? ` at <strong>${job_site_name}</strong>` : ''} has been in energy deficit for
            <strong style="color:${color};">${streak_days} consecutive day${streak_days !== 1 ? 's' : ''}</strong>.
        </p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#1a1d23; border-radius:6px; overflow:hidden; margin-bottom:20px;">
            <tr style="background-color:#2c3038;">
                <th style="padding:10px 12px; text-align:left; color:#7f8c8d; font-size:12px; font-weight:600;">Date</th>
                <th style="padding:10px 12px; text-align:right; color:#7f8c8d; font-size:12px; font-weight:600;">Yield</th>
                <th style="padding:10px 12px; text-align:right; color:#7f8c8d; font-size:12px; font-weight:600;">Consumed</th>
                <th style="padding:10px 12px; text-align:right; color:#7f8c8d; font-size:12px; font-weight:600;">Deficit</th>
            </tr>
            ${deficitRows}
        </table>
        <p style="margin:0; color:#7f8c8d; font-size:13px;">Review this trailer's solar and battery configuration to prevent further energy loss.</p>
        ${throttleNote}`;

    const subject = `[${severity.toUpperCase()}] Energy deficit — ${site_name}${job_site_name ? ` @ ${job_site_name}` : ''} (${streak_days} day${streak_days !== 1 ? 's' : ''})`;

    const msg = {
        to: ALERT_EMAIL_RECIPIENTS,
        from: FROM_EMAIL,
        subject,
        html: wrapHtml(subject, body),
    };

    await sgMail.send(msg);
}

// ---------------------------------------------------------------------------
// sendAlertResolvedEmail
// ---------------------------------------------------------------------------

export async function sendAlertResolvedEmail(alert) {
    if (!isEmailConfigured() || ALERT_EMAIL_RECIPIENTS.length === 0) return;

    const { site_id, site_name, severity, streak_days } = alert;
    const color = severityColor(severity);

    const body = `
        <div style="margin-bottom:24px;">
            <span style="display:inline-block; padding:4px 12px; border-radius:4px; background-color:#27ae60; color:#fff; font-size:12px; font-weight:bold; text-transform:uppercase;">RESOLVED</span>
        </div>
        <h2 style="margin:0 0 8px; color:#ecf0f1; font-size:18px;">Energy Deficit Resolved</h2>
        <p style="margin:0 0 20px; color:#bdc3c7;">
            The <span style="color:${color}; font-weight:bold;">${severity}</span> energy deficit alert for
            <strong>${site_name}</strong> (ID&nbsp;${site_id}) has been resolved after
            <strong>${streak_days} day${streak_days !== 1 ? 's' : ''}</strong>.
        </p>
        <p style="margin:0; color:#7f8c8d; font-size:13px;">The trailer is now generating enough solar energy to meet consumption. No action is required.</p>`;

    const subject = `[RESOLVED] Energy deficit cleared — ${site_name}`;

    const msg = {
        to: ALERT_EMAIL_RECIPIENTS,
        from: FROM_EMAIL,
        subject,
        html: wrapHtml(subject, body),
    };

    await sgMail.send(msg);
}

// ---------------------------------------------------------------------------
// sendGeofenceEmail
// ---------------------------------------------------------------------------

export async function sendGeofenceEmail(data) {
    if (!isEmailConfigured() || ALERT_EMAIL_RECIPIENTS.length === 0) return;

    const { site_name, job_site_name, distance_m, geofence_radius_m } = data;
    const overshoot = distance_m - geofence_radius_m;

    const body = `
        <div style="margin-bottom:24px;">
            <span style="display:inline-block; padding:4px 12px; border-radius:4px; background-color:#e74c3c; color:#fff; font-size:12px; font-weight:bold; text-transform:uppercase;">GEOFENCE BREACH</span>
        </div>
        <h2 style="margin:0 0 8px; color:#ecf0f1; font-size:18px;">Geofence Breach Detected</h2>
        <p style="margin:0 0 20px; color:#bdc3c7;">
            <strong>${site_name}</strong> has moved outside the geofence for
            <strong>${job_site_name}</strong>.
        </p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#1a1d23; border-radius:6px; overflow:hidden; margin-bottom:20px;">
            <tr>
                <td style="padding:10px 16px; color:#7f8c8d; font-size:13px; border-bottom:1px solid #3a3f4b;">Current Distance</td>
                <td style="padding:10px 16px; color:#e74c3c; font-size:13px; font-weight:bold; text-align:right; border-bottom:1px solid #3a3f4b;">${distance_m.toLocaleString()} m</td>
            </tr>
            <tr>
                <td style="padding:10px 16px; color:#7f8c8d; font-size:13px; border-bottom:1px solid #3a3f4b;">Geofence Radius</td>
                <td style="padding:10px 16px; color:#ecf0f1; font-size:13px; text-align:right; border-bottom:1px solid #3a3f4b;">${geofence_radius_m.toLocaleString()} m</td>
            </tr>
            <tr>
                <td style="padding:10px 16px; color:#7f8c8d; font-size:13px;">Distance Beyond Fence</td>
                <td style="padding:10px 16px; color:#e74c3c; font-size:13px; font-weight:bold; text-align:right;">${overshoot.toLocaleString()} m</td>
            </tr>
        </table>
        <p style="margin:0; color:#7f8c8d; font-size:13px;">Verify this trailer's location immediately. It may have been moved without authorization.</p>`;

    const subject = `[GEOFENCE] ${site_name} outside ${job_site_name} boundary`;

    const msg = {
        to: ALERT_EMAIL_RECIPIENTS,
        from: FROM_EMAIL,
        subject,
        html: wrapHtml(subject, body),
    };

    await sgMail.send(msg);
}

// ---------------------------------------------------------------------------
// sendDigestEmail
// ---------------------------------------------------------------------------

export async function sendDigestEmail(recipients, digestData) {
    if (!isEmailConfigured()) return;

    const to = Array.isArray(recipients) ? recipients : [recipients];
    if (to.length === 0) return;

    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayStr = yesterday.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

    // === YESTERDAY'S FLEET SUMMARY ===
    const yesterdaySection = `
        <h2 style="margin:0 0 8px; color:#ecf0f1; font-size:18px;">📊 Yesterday's Fleet Performance</h2>
        <p style="margin:0 0 12px; color:#7f8c8d; font-size:12px;">${yesterdayStr} — Complete 24-hour metrics</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
            <tr>
                <td width="23%" style="padding:12px; background-color:#1a1d23; border-radius:6px; text-align:center;">
                    <div style="font-size:20px; font-weight:bold; color:#3498db;">${digestData.fleet_size || 0}</div>
                    <div style="font-size:10px; color:#7f8c8d; margin-top:4px;">Trailers in service</div>
                    <div style="font-size:9px; color:#5a6c7d; margin-top:2px;">${digestData.yard?.total || 0} more in the yard</div>
                </td>
                <td width="4"></td>
                <td width="23%" style="padding:12px; background-color:#1a1d23; border-radius:6px; text-align:center;">
                    <div style="font-size:20px; font-weight:bold; color:#2ecc71;">${digestData.yesterday?.avg_eod_soc?.toFixed(1) || 0}%</div>
                    <div style="font-size:10px; color:#7f8c8d; margin-top:4px;">Avg EOD SOC</div>
                    <div style="font-size:9px; color:#5a6c7d; margin-top:2px;">End of day</div>
                </td>
                <td width="4"></td>
                <td width="23%" style="padding:12px; background-color:#1a1d23; border-radius:6px; text-align:center;">
                    <div style="font-size:20px; font-weight:bold; color:#f39c12;">${digestData.yesterday?.total_yield_kwh?.toFixed(1) || 0}</div>
                    <div style="font-size:10px; color:#7f8c8d; margin-top:4px;">Total Yield (kWh)</div>
                    <div style="font-size:9px; color:#5a6c7d; margin-top:2px;">All day</div>
                </td>
                <td width="4"></td>
                <td width="23%" style="padding:12px; background-color:#1a1d23; border-radius:6px; text-align:center;">
                    <div style="font-size:20px; font-weight:bold; color:#9b59b6;">${digestData.yesterday?.total_data_gb?.toFixed(1) || 0}</div>
                    <div style="font-size:10px; color:#7f8c8d; margin-top:4px;">Data Usage (GB)</div>
                    <div style="font-size:9px; color:#5a6c7d; margin-top:2px;">Network</div>
                </td>
            </tr>
        </table>`;

    // === CURRENT STATUS ===
    const currentSection = `
        <h2 style="margin:0 0 10px; color:#ecf0f1; font-size:16px;">🔋 Current Status</h2>
        <p style="margin:0 0 12px; color:#7f8c8d; font-size:11px;">Right now — ${digestData.current?.online || 0} of ${digestData.current?.total || 0} in-service trailers reporting · average battery ${digestData.current?.avg_soc?.toFixed(0) || 0}%</p>`;

    // === NEEDS ATTENTION ===
    let needsAttentionSection = '';
    const criticalItems = digestData.critical_items || [];
    const watchItems = digestData.watch_items || [];

    if (criticalItems.length > 0 || watchItems.length > 0) {
        // Every item reads the same way: the trailer, where it is, and what is wrong
        const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const row = (item, color) => {
            const where = [item.site, item.customer].filter(Boolean).map(esc).join(' · ');
            return `<tr><td style="padding:8px 12px; border-bottom:1px solid #3a3f4b; color:#ecf0f1; white-space:nowrap; vertical-align:top;"><strong>${esc(item.trailer)}</strong>${where ? `<div style="font-size:11px; color:#7f8c8d;">${where}</div>` : ''}</td><td style="padding:8px 12px; border-bottom:1px solid #3a3f4b; color:${color}; text-align:right;">${esc(item.reason) || (item.type === 'offline' ? 'Offline' : '')}</td></tr>`;
        };
        const criticalRows = criticalItems.map(i => row(i, '#e74c3c')).join('');
        const watchRows = watchItems.slice(0, 10).map(i => row(i, '#f39c12')).join('');

        needsAttentionSection = `
            <h2 style="margin:0 0 10px; color:#ecf0f1; font-size:16px;">🚨 Needs Attention Today</h2>
            ${criticalItems.length > 0 ? `
                <h3 style="margin:0 0 8px; color:#e74c3c; font-size:13px;">Offline or needs attention (${criticalItems.length})</h3>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#1a1d23; border-radius:6px; overflow:hidden; margin-bottom:16px;">
                    ${criticalRows}
                </table>` : ''}
            ${watchItems.length > 0 ? `
                <h3 style="margin:0 0 8px; color:#f39c12; font-size:13px;">Watch (${watchItems.length})</h3>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#1a1d23; border-radius:6px; overflow:hidden; margin-bottom:24px;">
                    ${watchRows}
                </table>` : ''}`;
    }

    // === PERFORMANCE HIGHLIGHTS ===
    let performanceSection = '';
    const topPerformers = digestData.top_performers || [];
    const underperformers = digestData.underperformers || [];

    if (topPerformers.length > 0 || underperformers.length > 0) {
        performanceSection = `<h2 style="margin:0 0 10px; color:#ecf0f1; font-size:16px;">📈 Performance Highlights</h2>`;

        if (topPerformers.length > 0) {
            const topRows = topPerformers.map(p =>
                `<tr><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#ecf0f1;">${p.site_name}</td><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#2ecc71; text-align:right; font-weight:bold;">${p.percent.toFixed(0)}%</td><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#7f8c8d; text-align:right; font-size:11px;">${p.yield_kwh.toFixed(1)} kWh</td></tr>`
            ).join('');
            performanceSection += `
                <h3 style="margin:0 0 8px; color:#2ecc71; font-size:13px;">Top Performers</h3>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#1a1d23; border-radius:6px; overflow:hidden; margin-bottom:16px;">
                    ${topRows}
                </table>`;
        }

        if (underperformers.length > 0) {
            const underRows = underperformers.map(p =>
                `<tr><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#ecf0f1;">${p.site_name}</td><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#e74c3c; text-align:right; font-weight:bold;">${p.percent.toFixed(0)}%</td><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#7f8c8d; text-align:right; font-size:11px;">${p.yield_kwh.toFixed(1)} kWh</td></tr>`
            ).join('');
            performanceSection += `
                <h3 style="margin:0 0 8px; color:#e74c3c; font-size:13px;">Underperformers</h3>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#1a1d23; border-radius:6px; overflow:hidden; margin-bottom:24px;">
                    ${underRows}
                </table>`;
        }
    }

    // === NETWORK SUMMARY ===
    let networkSection = '';
    if (digestData.network) {
        const net = digestData.network;
        networkSection = `
            <h2 style="margin:0 0 10px; color:#ecf0f1; font-size:16px;">📡 Network Summary</h2>
            <p style="margin:0 0 12px; color:#7f8c8d; font-size:11px;">Avg Signal: ${net.avg_signal_dbm?.toFixed(0) || 0} dBm · Total Usage: ${net.total_data_gb?.toFixed(1) || 0} GB</p>`;

        if (net.high_usage && net.high_usage.length > 0) {
            const highRows = net.high_usage.map(h =>
                `<tr><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#ecf0f1;">${h.device}</td><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#f39c12; text-align:right; font-weight:bold;">${h.usage_gb.toFixed(2)} GB</td></tr>`
            ).join('');
            networkSection += `
                <h3 style="margin:0 0 8px; color:#f39c12; font-size:13px;">High Data Usage (>500 MB)</h3>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#1a1d23; border-radius:6px; overflow:hidden; margin-bottom:24px;">
                    ${highRows}
                </table>`;
        }
    }

    // === OVERDUE MAINTENANCE ===
    let maintenanceSection = '';
    const overdue = digestData.overdue_maintenance || [];
    if (overdue.length > 0) {
        const rows = overdue.map(m =>
            `<tr><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#ecf0f1;">${m.title}</td><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#7f8c8d;">${m.job_site_name}</td><td style="padding:6px 12px; border-bottom:1px solid #3a3f4b; color:#e74c3c; text-align:right;">${m.scheduled_date}</td></tr>`
        ).join('');
        maintenanceSection = `
            <h2 style="margin:0 0 10px; color:#ecf0f1; font-size:16px;">🔧 Overdue Field Service</h2>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#1a1d23; border-radius:6px; overflow:hidden; margin-bottom:24px;">
                ${rows}
            </table>`;
    }

    // === ALL SYSTEMS NOMINAL ===
    const noIssues = (criticalItems.length === 0 && watchItems.length === 0)
        ? '<p style="color:#2ecc71; font-size:14px; margin:0 0 20px;">✓ All systems nominal. No critical issues to report.</p>'
        : '';

    const bodyContent = `${yesterdaySection}${currentSection}${noIssues}${needsAttentionSection}${maintenanceSection}${performanceSection}${networkSection}`;

    const today = new Date().toISOString().slice(0, 10);
    const subject = `BIGView OMNI — Morning Digest for ${today}`;

    const msg = {
        to,
        from: FROM_EMAIL,
        subject,
        html: wrapHtml(subject, bodyContent),
    };

    await sgMail.send(msg);
}

// ---------------------------------------------------------------------------
// sendMentionNotification — notify users when @mentioned in a site note
// ---------------------------------------------------------------------------

export async function sendMentionNotification({ recipientEmail, recipientName, authorName, siteName, noteText }) {
    if (!isEmailConfigured() || !recipientEmail) return;

    const body = `
        <div style="margin-bottom:24px;">
            <span style="display:inline-block; padding:4px 12px; border-radius:4px; background-color:#6366f1; color:#fff; font-size:12px; font-weight:bold; text-transform:uppercase;">MENTIONED</span>
        </div>
        <h2 style="margin:0 0 8px; color:#ecf0f1; font-size:18px;">You were mentioned in a note</h2>
        <p style="margin:0 0 20px; color:#bdc3c7;">
            <strong>${authorName}</strong> mentioned you in a note on <strong>${siteName}</strong>.
        </p>
        <div style="background-color:#1a1d23; border-radius:6px; padding:16px; margin-bottom:20px; border-left:3px solid #6366f1;">
            <p style="margin:0; color:#ecf0f1; font-size:14px; white-space:pre-wrap;">${noteText}</p>
        </div>
        <p style="margin:0; color:#7f8c8d; font-size:13px;">Log in to BIGView OMNI to view and respond.</p>`;

    const subject = `[MENTION] ${authorName} mentioned you on ${siteName}`;

    const msg = {
        to: recipientEmail,
        from: FROM_EMAIL,
        subject,
        html: wrapHtml(subject, body),
    };

    try {
        await sgMail.send(msg);
        console.log(`[Email] Mention notification sent to ${recipientEmail}`);
    } catch (err) {
        console.error(`[Email] Failed to send mention notification to ${recipientEmail}:`, err.message);
    }
}

// ---------------------------------------------------------------------------
// sendTicketEmail — help desk messages, to staff or to the customer.
// Every piece of text here was typed by a person, so all of it is escaped.
// ---------------------------------------------------------------------------

const APP_URL = (process.env.APP_URL || 'https://omni.bigview.ai').replace(/\/+$/, '');
const HELPDESK_EMAIL_RECIPIENTS = (process.env.HELPDESK_EMAIL_RECIPIENTS || '')
    .split(',')
    .map(e => e.trim())
    .filter(Boolean);

export function helpDeskExtraRecipients() {
    return HELPDESK_EMAIL_RECIPIENTS;
}

function escapeHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// { to, subject, label, heading, intro, quote, facts: [[k, v]], path, cta }
export async function sendTicketEmail({ to, subject, label = 'HELP DESK', heading, intro, quote, facts = [], path, cta = 'Open the request' }) {
    const recipients = [...new Set((Array.isArray(to) ? to : [to]).filter(Boolean).map(e => String(e).trim().toLowerCase()))];
    if (!isEmailConfigured() || recipients.length === 0) return false;

    const factRows = facts.filter(f => f && f[1]).map(([k, v]) => `
            <tr>
                <td style="padding:4px 12px 4px 0; color:#7f8c8d; font-size:13px; white-space:nowrap; vertical-align:top;">${escapeHtml(k)}</td>
                <td style="padding:4px 0; color:#ecf0f1; font-size:13px;">${escapeHtml(v)}</td>
            </tr>`).join('');

    const body = `
        <div style="margin-bottom:24px;">
            <span style="display:inline-block; padding:4px 12px; border-radius:4px; background-color:#3498db; color:#fff; font-size:12px; font-weight:bold; text-transform:uppercase;">${escapeHtml(label)}</span>
        </div>
        <h2 style="margin:0 0 8px; color:#ecf0f1; font-size:18px;">${escapeHtml(heading)}</h2>
        ${intro ? `<p style="margin:0 0 20px; color:#bdc3c7;">${escapeHtml(intro)}</p>` : ''}
        ${quote ? `<div style="background-color:#1a1d23; border-radius:6px; padding:16px; margin-bottom:20px; border-left:3px solid #3498db;">
            <p style="margin:0; color:#ecf0f1; font-size:14px; white-space:pre-wrap;">${escapeHtml(quote)}</p>
        </div>` : ''}
        ${factRows ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:20px;">${factRows}</table>` : ''}
        ${path ? `<p style="margin:0;"><a href="${APP_URL}${path}" style="display:inline-block; padding:10px 18px; border-radius:6px; background-color:#3498db; color:#fff; text-decoration:none; font-size:14px; font-weight:bold;">${escapeHtml(cta)}</a></p>` : ''}`;

    try {
        // One message per person, so recipients never see each other's addresses
        await Promise.all(recipients.map(email => sgMail.send({ to: email, from: FROM_EMAIL, subject, html: wrapHtml(escapeHtml(subject), body) })));
        console.log(`[Email] Help desk "${subject}" sent to ${recipients.length} recipient(s)`);
        return true;
    } catch (err) {
        console.error(`[Email] Help desk email failed:`, err.message);
        return false;
    }
}
