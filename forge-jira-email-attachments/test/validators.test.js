import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseEmailList,
  validateIssueKey,
  sanitizeFilename,
  assertSafeFilename,
  validateTotalAttachmentSize,
  estimateBase64ByteLength,
  MAX_TOTAL_ATTACHMENT_BYTES
} from '../src/validators.js';

test('parseEmailList deduplicates valid emails and flags invalid ones', () => {
  const res = parseEmailList('Alice@Example.com, bob@corp.io; alice@example.com, not-an-email');
  assert.deepEqual(res.valid, ['Alice@Example.com', 'bob@corp.io']);
  assert.deepEqual(res.invalid, ['not-an-email']);
});

test('validateIssueKey accepts standard Jira keys and rejects malformed input', () => {
  assert.equal(validateIssueKey('FTSD-42'), 'FTSD-42');
  assert.throws(() => validateIssueKey('ftsd-42'));
  assert.throws(() => validateIssueKey('DROP TABLE'));
});

test('sanitizeFilename and assertSafeFilename block executables and traversal', () => {
  assert.equal(sanitizeFilename('../secret/report.pdf'), 'report.pdf');
  assert.equal(assertSafeFilename('invoice-2026.pdf'), 'invoice-2026.pdf');
  assert.throws(() => assertSafeFilename('payload.exe'));
  assert.throws(() => assertSafeFilename('script.ps1'));
});

test('validateTotalAttachmentSize enforces 10 MB cap', () => {
  const okTotal = validateTotalAttachmentSize([
    { filename: 'a.pdf', sizeBytes: 4 * 1024 * 1024 },
    { filename: 'b.png', sizeBytes: 5 * 1024 * 1024 }
  ]);
  assert.equal(okTotal, 9 * 1024 * 1024);

  assert.throws(() =>
    validateTotalAttachmentSize([
      { filename: 'big.zip', sizeBytes: MAX_TOTAL_ATTACHMENT_BYTES + 1 }
    ])
  );
});

test('estimateBase64ByteLength computes accurate byte length', () => {
  const sample = Buffer.from('Hello Jira Cloud Forge!').toString('base64');
  assert.equal(estimateBase64ByteLength(sample), 23);
});
