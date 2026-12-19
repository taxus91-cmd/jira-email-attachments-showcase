import { fetch } from '@forge/api';

/**
 * Sends a structured email payload with Base64-encoded attachments to the
 * external icloud-smtp-relay service using Bearer token authentication.
 *
 * Configure these Forge environment variables before deploying:
 *   forge variables set RELAY_URL https://your-smtp-relay.example.com
 *   forge variables set --encrypt RELAY_SECRET <your-64-char-secret>
 *
 * @param {object} payload
 * @param {string[]} payload.to
 * @param {string[]} [payload.cc]
 * @param {string} payload.subject
 * @param {string} payload.text
 * @param {string} [payload.html]
 * @param {string} [payload.issueKey]
 * @param {Array<{filename: string, contentType: string, contentBase64: string}>} [payload.attachments]
 */
export async function dispatchToSmtpRelay(payload) {
  const relayBaseUrl = (process.env.RELAY_URL || '').trim().replace(/\/+$/, '');
  const relaySecret = (process.env.RELAY_SECRET || '').trim();

  if (!relayBaseUrl) {
    throw new Error(
      'RELAY_URL environment variable is not configured. Run: forge variables set RELAY_URL https://your-relay-host'
    );
  }

  if (!relaySecret) {
    throw new Error(
      'RELAY_SECRET environment variable is not configured. Run: forge variables set --encrypt RELAY_SECRET <secret>'
    );
  }

  const endpoint = `${relayBaseUrl}/send`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${relaySecret}`
    },
    body: JSON.stringify({
      to: payload.to,
      cc: payload.cc || [],
      subject: payload.subject,
      text: payload.text,
      ...(payload.html ? { html: payload.html } : {}),
      ...(payload.issueKey ? { issueKey: payload.issueKey } : {}),
      attachments: (payload.attachments || []).map((att) => ({
        filename: att.filename,
        contentType: att.contentType,
        contentBase64: att.contentBase64
      }))
    })
  });

  const rawBody = await response.text();
  let parsedBody = null;
  try {
    parsedBody = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    parsedBody = { raw: rawBody };
  }

  if (!response.ok) {
    const detail = parsedBody?.message || parsedBody?.error || rawBody || `HTTP ${response.status}`;
    throw new Error(`SMTP relay rejected request (HTTP ${response.status}): ${detail}`);
  }

  return parsedBody || { status: 'sent' };
}
