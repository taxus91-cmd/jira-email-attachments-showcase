const EMAIL_REGEX = /^[^\s@<>,"'\\]+@[^\s@<>,"'\\]+\.[^\s@<>,"'\\]{2,}$/;
const ISSUE_KEY_REGEX = /^[A-Z][A-Z0-9_]{1,15}-\d+$/;

export const MAX_TOTAL_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB cap

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.scr', '.pif',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.ps1', '.sh'
]);

/**
 * Parses a comma/semicolon-separated string or array of email addresses,
 * returning deduplicated valid addresses plus any invalid entries.
 */
export function parseEmailList(input) {
  const rawItems = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[,;\n]+/)
      : [];

  const valid = [];
  const invalid = [];
  const seen = new Set();

  for (const raw of rawItems) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;

    const lower = trimmed.toLowerCase();
    if (!EMAIL_REGEX.test(trimmed)) {
      invalid.push(trimmed);
    } else if (!seen.has(lower)) {
      seen.add(lower);
      valid.push(trimmed);
    }
  }

  return { valid, invalid };
}

/**
 * Validates a Jira issue key (e.g., FTSD-12, OPS-104).
 */
export function validateIssueKey(issueKey) {
  if (typeof issueKey !== 'string' || !ISSUE_KEY_REGEX.test(issueKey.trim())) {
    throw new Error(`Invalid Jira issue key: "${issueKey}"`);
  }
  return issueKey.trim();
}

/**
 * Sanitizes an attachment filename to prevent path traversal, header injection,
 * or disallowed executable extensions.
 */
export function sanitizeFilename(rawName) {
  if (typeof rawName !== 'string' || !rawName.trim()) {
    return 'attachment.bin';
  }

  const basename = rawName.split(/[\\/]/).pop() || 'attachment.bin';
  const cleaned = basename
    .replace(/[\r\n\t\0<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 180);

  return cleaned || 'attachment.bin';
}

/**
 * Checks whether a filename has a disallowed executable extension.
 */
export function assertSafeFilename(filename) {
  const sanitized = sanitizeFilename(filename);
  const dotIdx = sanitized.lastIndexOf('.');
  const ext = dotIdx >= 0 ? sanitized.slice(dotIdx).toLowerCase() : '';
  if (BLOCKED_EXTENSIONS.has(ext)) {
    throw new Error(`File "${sanitized}" has a disallowed executable extension (${ext}).`);
  }
  return sanitized;
}

/**
 * Validates that the combined byte size of all attachments does not exceed the 10 MB cap.
 *
 * @param {Array<{filename: string, sizeBytes: number}>} items
 * @param {number} [limitBytes]
 */
export function validateTotalAttachmentSize(items, limitBytes = MAX_TOTAL_ATTACHMENT_BYTES) {
  const totalBytes = items.reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0);
  if (totalBytes > limitBytes) {
    const totalMb = (totalBytes / (1024 * 1024)).toFixed(2);
    const limitMb = (limitBytes / (1024 * 1024)).toFixed(1);
    throw new Error(
      `Combined attachment size (${totalMb} MB) exceeds the ${limitMb} MB limit.`
    );
  }
  return totalBytes;
}

/**
 * Computes the decoded byte length of a Base64 string without allocating a full Buffer.
 */
export function estimateBase64ByteLength(base64) {
  if (typeof base64 !== 'string' || !base64.length) return 0;
  const cleaned = base64.replace(/\s+/g, '');
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}
