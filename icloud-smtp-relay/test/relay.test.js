import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp, sanitizeFilename } from '../server.js';

function startTestServer() {
  return new Promise((resolve) => {
    const app = createApp();
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test('sanitizeFilename removes path traversal and control characters', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('report\r\n2026?.pdf'), 'report__2026_.pdf');
  assert.equal(sanitizeFilename('   '), 'attachment.bin');
});

test('GET /health returns ok without exposing secrets', async () => {
  process.env.RELAY_SECRET = 'super-secret-test-token-123456';
  process.env.SMTP_DRY_RUN = 'true';
  process.env.ICLOUD_ALIAS_FROM = 'jira-test@icloud.com';

  const { server, baseUrl } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { status: 'ok', service: 'icloud-smtp-relay' });
  } finally {
    server.close();
  }
});

test('POST /send enforces Bearer auth and validates payloads', async () => {
  process.env.RELAY_SECRET = 'super-secret-test-token-123456';
  process.env.SMTP_DRY_RUN = 'true';
  process.env.ICLOUD_ALIAS_FROM = 'jira-test@icloud.com';

  const { server, baseUrl } = await startTestServer();
  try {
    // Missing auth
    const unauth = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(unauth.status, 401);

    // Wrong token
    const forbidden = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token'
      },
      body: JSON.stringify({})
    });
    assert.equal(forbidden.status, 403);

    // Valid dry-run email with attachment
    const ok = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super-secret-test-token-123456'
      },
      body: JSON.stringify({
        to: ['alice@example.com'],
        cc: ['bob@example.com'],
        subject: '[FTSD-1] Hardware Request',
        text: 'Please find the attached onboarding checklist.',
        issueKey: 'FTSD-1',
        attachments: [
          {
            filename: 'checklist.txt',
            contentType: 'text/plain',
            contentBase64: Buffer.from('Laptop + YubiKey + Okta').toString('base64')
          }
        ]
      })
    });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.status, 'sent');
    assert.equal(data.attachmentCount, 1);
    assert.equal(data.dryRun, true);

    // Blocked executable extension
    const blocked = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super-secret-test-token-123456'
      },
      body: JSON.stringify({
        to: ['alice@example.com'],
        subject: 'Test',
        text: 'Test body',
        attachments: [
          {
            filename: 'malware.exe',
            contentType: 'application/octet-stream',
            contentBase64: Buffer.from('MZ').toString('base64')
          }
        ]
      })
    });
    assert.equal(blocked.status, 400);
  } finally {
    server.close();
  }
});
