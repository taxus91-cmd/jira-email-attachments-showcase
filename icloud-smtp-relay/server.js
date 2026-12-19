import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { requireBearerAuth } from './middleware/auth.js';
import { sendEmail } from './mailer.js';

const EMAIL_REGEX = /^[^\s@<>,"'\\]+@[^\s@<>,"'\\]+\.[^\s@<>,"'\\]{2,}$/;
const MIME_REGEX = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const ISSUE_KEY_REGEX = /^[A-Z][A-Z0-9_]{1,15}-\d+$/;

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.scr', '.pif',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.ps1', '.sh'
]);

const MAX_TOTAL_ATTACHMENT_BYTES = Number(
  process.env.MAX_TOTAL_ATTACHMENT_BYTES || 10 * 1024 * 1024
);

/**
 * Strips path traversal sequences, control characters, and unsafe punctuation
 * from an attachment filename.
 */
export function sanitizeFilename(rawName) {
  if (typeof rawName !== 'string' || !rawName.trim()) {
    return 'attachment.bin';
  }
  const base = rawName.split(/[\\/]/).pop() || 'attachment.bin';
  const cleaned = base
    .replace(/[\r\n\t\0<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 180);

  return cleaned || 'attachment.bin';
}

/**
 * Validates and normalizes an array of email addresses.
 */
function validateEmailArray(list, fieldName, { required = false } = {}) {
  if (list === undefined || list === null) {
    if (required) {
      throw new ValidationError(`Field "${fieldName}" is required and must be a non-empty array of emails.`);
    }
    return [];
  }

  if (!Array.isArray(list)) {
    throw new ValidationError(`Field "${fieldName}" must be an array of email addresses.`);
  }

  const normalized = list
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter(Boolean);

  if (required && normalized.length === 0) {
    throw new ValidationError(`Field "${fieldName}" must contain at least one recipient email.`);
  }

  if (normalized.length > 50) {
    throw new ValidationError(`Field "${fieldName}" exceeds the maximum of 50 recipients.`);
  }

  const invalid = normalized.filter((email) => !EMAIL_REGEX.test(email));
  if (invalid.length > 0) {
    throw new ValidationError(`Invalid email address(es) in "${fieldName}": ${invalid.join(', ')}`);
  }

  return [...new Set(normalized)];
}

/**
 * Validates and decodes Base64 attachment descriptors, enforcing MIME safety,
 * extension restrictions, and total byte budget.
 */
function validateAndDecodeAttachments(rawAttachments) {
  if (rawAttachments === undefined || rawAttachments === null) {
    return [];
  }

  if (!Array.isArray(rawAttachments)) {
    throw new ValidationError('Field "attachments" must be an array.');
  }

  if (rawAttachments.length > 20) {
    throw new ValidationError('A maximum of 20 attachments per email is allowed.');
  }

  let totalBytes = 0;
  const decoded = [];

  for (let i = 0; i < rawAttachments.length; i += 1) {
    const item = rawAttachments[i];
    if (!item || typeof item !== 'object') {
      throw new ValidationError(`Attachment at index ${i} must be an object.`);
    }

    const filename = sanitizeFilename(item.filename);
    const extIndex = filename.lastIndexOf('.');
    const ext = extIndex >= 0 ? filename.slice(extIndex).toLowerCase() : '';
    if (BLOCKED_EXTENSIONS.has(ext)) {
      throw new ValidationError(`Attachment "${filename}" has a blocked executable extension (${ext}).`);
    }

    const rawMime = typeof item.contentType === 'string'
      ? item.contentType.split(';')[0].trim().toLowerCase()
      : 'application/octet-stream';
    const contentType = MIME_REGEX.test(rawMime) ? rawMime : 'application/octet-stream';

    if (typeof item.contentBase64 !== 'string' || item.contentBase64.length === 0) {
      throw new ValidationError(`Attachment "${filename}" is missing "contentBase64".`);
    }

    const buffer = Buffer.from(item.contentBase64, 'base64');
    if (buffer.length === 0) {
      throw new ValidationError(`Attachment "${filename}" decoded to 0 bytes.`);
    }

    totalBytes += buffer.length;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      const limitMb = (MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024)).toFixed(1);
      throw new ValidationError(
        `Total decoded attachment size exceeds the ${limitMb} MB limit.`
      );
    }

    decoded.push({
      filename,
      contentType,
      content: buffer
    });
  }

  return decoded;
}

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}

export function createApp() {
  const app = express();

  // Trust first proxy when deployed behind Fly.io, Render, Railway, or Cloudflare Tunnel
  app.set('trust proxy', 1);

  // Security headers
  app.use(helmet());

  // Body size limit accommodates ~10 MB binary attachments encoded in Base64 (~13.4 MB) + metadata
  app.use(express.json({ limit: '15mb' }));

  // Rate limiting on /send
  const sendLimiter = rateLimit({
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000),
    max: Number(process.env.RATE_LIMIT_MAX_REQUESTS || 30),
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'RATE_LIMITED',
      message: 'Too many email relay requests. Please retry shortly.'
    }
  });

  // Public health check (no secrets exposed)
  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'icloud-smtp-relay'
    });
  });

  // Authenticated email dispatch endpoint
  app.post('/send', sendLimiter, requireBearerAuth, async (req, res, next) => {
    try {
      const body = req.body || {};

      const to = validateEmailArray(body.to, 'to', { required: true });
      const cc = validateEmailArray(body.cc, 'cc', { required: false });

      if (typeof body.subject !== 'string' || !body.subject.trim()) {
        throw new ValidationError('Field "subject" is required and must be a non-empty string.');
      }
      const subject = body.subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 255);

      if (typeof body.text !== 'string' || !body.text.trim()) {
        throw new ValidationError('Field "text" is required and must be a non-empty string.');
      }
      const text = body.text;
      const html = typeof body.html === 'string' && body.html.trim() ? body.html : undefined;

      let issueKey;
      if (body.issueKey !== undefined && body.issueKey !== null && body.issueKey !== '') {
        if (typeof body.issueKey !== 'string' || !ISSUE_KEY_REGEX.test(body.issueKey.trim())) {
          throw new ValidationError('Field "issueKey" must match Jira issue key format (e.g., ITSM-42).');
        }
        issueKey = body.issueKey.trim();
      }

      const attachments = validateAndDecodeAttachments(body.attachments);

      const result = await sendEmail({
        to,
        cc,
        subject,
        text,
        html,
        issueKey,
        attachments
      });

      return res.status(200).json({
        status: 'sent',
        messageId: result.messageId,
        accepted: result.accepted,
        rejected: result.rejected,
        attachmentCount: attachments.length,
        ...(result.dryRun ? { dryRun: true } : {})
      });
    } catch (err) {
      return next(err);
    }
  });

  // 404 handler
  app.use((_req, res) => {
    res.status(404).json({
      error: 'NOT_FOUND',
      message: 'Endpoint not found.'
    });
  });

  // Structured JSON error handler
  app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({
        error: 'PAYLOAD_TOO_LARGE',
        message: 'Request body exceeds the 15 MB JSON limit.'
      });
    }

    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({
        error: 'INVALID_JSON',
        message: 'Request body contains malformed JSON.'
      });
    }

    if (err instanceof ValidationError) {
      return res.status(err.statusCode).json({
        error: 'VALIDATION_ERROR',
        message: err.message
      });
    }

    console.error('[icloud-smtp-relay] Delivery error:', err?.message || err);
    return res.status(502).json({
      error: 'SMTP_DELIVERY_FAILED',
      message: err?.message || 'Failed to deliver email via iCloud SMTP.'
    });
  });

  return app;
}

// Start server only when executed directly
const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  app.listen(port, () => {
    console.log(`[icloud-smtp-relay] Listening on port ${port} (dryRun=${process.env.SMTP_DRY_RUN === 'true'})`);
  });
}
