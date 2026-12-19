import nodemailer from 'nodemailer';

let cachedTransport = null;

/**
 * Creates (and caches) a Nodemailer SMTP transport configured for iCloud Mail
 * over port 587 with STARTTLS upgrade.
 */
export function getMailTransport() {
  if (cachedTransport) {
    return cachedTransport;
  }

  const user = process.env.ICLOUD_AUTH_USER;
  const pass = process.env.ICLOUD_APP_PASSWORD;

  if (!user || !pass) {
    throw new Error(
      'Missing iCloud SMTP credentials. Set ICLOUD_AUTH_USER and ICLOUD_APP_PASSWORD.'
    );
  }

  cachedTransport = nodemailer.createTransport({
    host: 'smtp.mail.me.com',
    port: 587,
    secure: false, // Upgrade to TLS via STARTTLS
    requireTLS: true,
    auth: {
      user,
      pass
    },
    tls: {
      minVersion: 'TLSv1.2'
    },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000
  });

  return cachedTransport;
}

/**
 * Resets the cached transport (primarily useful in unit tests).
 */
export function resetMailTransport() {
  cachedTransport = null;
}

/**
 * Dispatches an email with optional attachments through iCloud Mail SMTP.
 * Supports SMTP_DRY_RUN=true for local verification without hitting Apple SMTP.
 *
 * @param {object} payload
 * @param {string[]} payload.to
 * @param {string[]} [payload.cc]
 * @param {string} payload.subject
 * @param {string} payload.text
 * @param {string} [payload.html]
 * @param {string} [payload.issueKey]
 * @param {Array<{filename: string, contentType: string, content: Buffer}>} [payload.attachments]
 */
export async function sendEmail({
  to,
  cc = [],
  subject,
  text,
  html,
  issueKey,
  attachments = []
}) {
  const aliasFrom = process.env.ICLOUD_ALIAS_FROM || process.env.ICLOUD_AUTH_USER;
  const fromName = (process.env.ICLOUD_FROM_NAME || 'Jira Showcase').replace(/["\r\n]/g, '');

  if (!aliasFrom) {
    throw new Error('Missing ICLOUD_ALIAS_FROM environment variable.');
  }

  const mailOptions = {
    from: `"${fromName}" <${aliasFrom}>`,
    to: to.join(', '),
    ...(cc.length > 0 ? { cc: cc.join(', ') } : {}),
    subject,
    text,
    ...(html ? { html } : {}),
    headers: {
      'X-Mailer': 'Jira-Forge-iCloud-Relay/1.0',
      ...(issueKey ? { 'X-Jira-Issue-Key': issueKey } : {})
    },
    attachments: attachments.map((att) => ({
      filename: att.filename,
      content: att.content,
      contentType: att.contentType
    }))
  };

  if (process.env.SMTP_DRY_RUN === 'true') {
    const simulatedId = `<dry-run-${Date.now()}@icloud-smtp-relay.local>`;
    return {
      messageId: simulatedId,
      accepted: [...to, ...cc],
      rejected: [],
      dryRun: true
    };
  }

  const transport = getMailTransport();
  const info = await transport.sendMail(mailOptions);

  return {
    messageId: info.messageId,
    accepted: info.accepted || [],
    rejected: info.rejected || [],
    dryRun: false
  };
}
