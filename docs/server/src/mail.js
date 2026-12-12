'use strict';
// Sends account emails through Resend. It never throws: a mail failure must not break registration.
function build(kind, token) {
  if (kind === 'VERIFY') return {
    subject: 'Your Givana verification code',
    text: `Welcome to Givana.\n\nYour email verification code (valid for 24 hours):\n\n${token}\n\nPaste it into the verify-email box on the Givana page.\nIf you did not register, you can ignore this message.`,
  };
  if (kind === 'RESET') return {
    subject: 'Reset your Givana password',
    text: `We received a request to reset your Givana password.\n\nYour reset code (valid for 1 hour):\n\n${token}\n\nPaste it into the reset-password box on the Givana page.\nIf you did not ask for this, you can ignore this message.`,
  };
  return null;
}

function makeMailer({ apiKey = process.env.RESEND_API_KEY, from = process.env.EMAIL_FROM,
                      fetchFn = globalThis.fetch, log = console } = {}) {
  if (!apiKey || !from) return null;          // not configured: caller keeps its old behaviour
  return async ({ to, kind, token }) => {
    const m = build(kind, token); if (!m) return;
    try {
      const res = await fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject: m.subject, text: m.text }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) log.error('[mail] send failed', kind, 'status', res.status);
    } catch (e) {
      log.error('[mail] send error', kind, (e && (e.name || e.code)) || 'unknown');
    }
  };
}
module.exports = { makeMailer, build };
