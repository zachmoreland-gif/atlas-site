// Atlas Vision Systems - contact form endpoint (Vercel serverless)
// Sends lead notifications via Resend. Requires env var: RESEND_API_KEY
// From-address requires atlasvisionsystems.com verified in Resend.

const NOTIFY_TO = 'support@atlasvisionsystems.com';
const FROM = 'Atlas Website <notifications@atlasvisionsystems.com>';

const esc = (s) =>
  String(s || '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );

const row = (k, v) =>
  `<tr><td style="padding:8px 14px;border:1px solid #d7dde5;background:#f2f5f9;font-weight:600">${k}</td>` +
  `<td style="padding:8px 14px;border:1px solid #d7dde5">${esc(v) || '&mdash;'}</td></tr>`;

async function sendEmail(payload) {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  return r;
}

// Rate limiting. In-memory, so it resets on cold start and is per-instance:
// a speed bump against scripted abuse, not a hard wall. The abuse this guards
// against is someone pointing the auto-reply at a third party's inbox.
// For a real limit, use Vercel Firewall rate limiting or Turnstile on the form.
const HITS = new Map();
const WINDOW_MS = 60 * 60 * 1000; // 1 hour
const MAX_PER_IP = 4;
const MAX_PER_EMAIL = 2;

function tooMany(key, max) {
  const now = Date.now();
  const hits = (HITS.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (hits.length >= max) {
    HITS.set(key, hits);
    return true;
  }
  hits.push(now);
  HITS.set(key, hits);
  if (HITS.size > 5000) {
    for (const [k, v] of HITS) if (!v.some((t) => now - t < WINDOW_MS)) HITS.delete(k);
  }
  return false;
}

// Spam scoring. Likely spam is still emailed (subject tagged) so a real lead is
// never lost, but it gets no auto-reply and the page does not report it to
// Google Ads as a conversion, which keeps bidding data clean.
const SPAM_PHONES = ['7162140133', '6076006692']; // repeat "family office" bot (New York Savings / Scituate Capital)
const SPAM_EMAIL_RE = /(@team\.[a-z0-9-]+\.co$|@zenvobird\.com$|@hiberchat\.com$)/i;
const PITCH_RE = /\b(seo|backlinks?|search rankings?|web ?design|website (design|redesign)|marketing (services|agency)|digital marketing|lead generation|more leads|funding|business loans?|line of credit|working capital|savings program|merchant (services|processing)|crypto|ai[- ]powered|chat ?bot|what if you could|guest post|virtual assistants?|outsourc\w*|appointment setting|book more (calls|meetings)|family office|unsubscribe|free trial|try it free|special offer)\b/i;
const URL_RE = /(https?:\/\/|www\.)/i;

function spamScore({ email, phone, property, message, elapsed_ms }) {
  const reasons = [];
  let score = 0;
  const digits = String(phone || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (SPAM_PHONES.includes(digits)) { score += 3; reasons.push('known spam phone'); }
  if (SPAM_EMAIL_RE.test(String(email || '').trim())) { score += 3; reasons.push('known spam sender'); }
  if (PITCH_RE.test(String(message || ''))) { score += 2; reasons.push('sales pitch wording'); }
  if (PITCH_RE.test(String(property || ''))) { score += 1; reasons.push('pitch in company field'); }
  if (URL_RE.test(String(message || ''))) { score += 1; reasons.push('link in message'); }
  const ms = Number(elapsed_ms);
  if (Number.isFinite(ms) && ms >= 0 && ms < 3000) { score += 2; reasons.push('form filled in under 3s'); }
  // block: certain enough to drop silently (never emailed). Score 5+ needs a
  // known spam sender or phone plus pitch wording, so real leads cannot reach it.
  return { spam: score >= 2, block: score >= 5, score, reasons };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { name, email, phone, property, message, company, contact_ref, js_token, elapsed_ms } = req.body || {};

  const ip = String(
    req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || ''
  ).split(',')[0].trim() || 'unknown';

  if (tooMany(`ip:${ip}`, MAX_PER_IP)) {
    console.log('Rate limit hit (ip):', ip);
    return res.status(429).json({ error: 'Too many requests. Please try again later, or call us.' });
  }
  if (email && tooMany(`em:${String(email).toLowerCase().trim()}`, MAX_PER_EMAIL)) {
    console.log('Rate limit hit (email)');
    return res.status(429).json({ error: 'Too many requests. Please try again later, or call us.' });
  }

  // Bot check. A filled honeypot only counts as a bot when the browser
  // JS token is missing: real visitors (even with autofill stuffing the
  // hidden field) always have the token; direct-POST bots never do.
  const isHuman = js_token === 'avs-human-2026';
  if ((company || contact_ref) && !isHuman) {
    console.log('Honeypot drop (no js_token):', { company: !!company, contact_ref: !!contact_ref });
    return res.status(200).json({ ok: true });
  }

  if (!name || !email) {
    return res.status(400).json({ error: 'Name and email are required.' });
  }

  const verdict = spamScore({ email, phone, property, message, elapsed_ms });
  if (verdict.block) {
    console.log('Blocked spam:', verdict.score, verdict.reasons.join(', '));
    return res.status(200).json({ ok: true, lead: false });
  }
  if (verdict.spam) console.log('Likely spam:', verdict.score, verdict.reasons.join(', '));

  // Lead notification to Atlas
  const notify = await sendEmail({
    from: FROM,
    to: [NOTIFY_TO],
    reply_to: String(email),
    subject:
      (verdict.spam ? '[Likely spam] ' : '') +
      'New walkthrough request from atlasvisionsystems.com',
    html:
      `<div style="font-family:Arial,sans-serif;color:#1b2733">` +
      `<h2 style="margin:0 0 12px">New walkthrough request</h2>` +
      `<p style="margin:0 0 16px">Submitted on atlasvisionsystems.com</p>` +
      `<table style="border-collapse:collapse;font-size:14px">` +
      row('Name', name) +
      row('Email', email) +
      row('Phone', phone) +
      row('Property / company', property) +
      row('Message', message) +
      (verdict.spam ? row('Spam check', verdict.reasons.join(', ')) : '') +
      `</table></div>`,
  });

  if (!notify.ok) {
    const detail = await notify.text().catch(() => '');
    console.error('Resend notify failed:', notify.status, detail);
    return res.status(502).json({ error: 'Email send failed' });
  }

  if (verdict.spam) {
    return res.status(200).json({ ok: true, lead: false });
  }

  // Auto-reply to the lead - best effort, never fails the request.
  try {
    await sendEmail({
      from: FROM,
      to: [String(email)],
      reply_to: NOTIFY_TO,
      subject: 'We got your walkthrough request',
      html:
        `<div style="font-family:Arial,sans-serif;color:#1b2733;font-size:15px;line-height:1.6">` +
        `<p>Hi ${esc(name)},</p>` +
        `<p>Thanks for reaching out! Your free walkthrough request is in. We'll contact you within one business day to set up a time.</p>` +
        `<p>In the meantime, if it's urgent, just reply to this email or write us at ` +
        `<a href="mailto:${NOTIFY_TO}">${NOTIFY_TO}</a>.</p>` +
        `<p>Atlas Vision Systems<br>One vendor. One platform. No surprise fees.</p></div>`,
    });
  } catch (e) {
    console.error('Auto-reply failed:', e);
  }

  console.log('Lead sent:', String(email));
  return res.status(200).json({ ok: true, lead: true });
}
