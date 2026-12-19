import api, { route } from '@forge/api';
import FormData from 'form-data';
import { assertSafeFilename } from './validators.js';

function getJiraClient(asApp = false) {
  const forgeApi = api?.default || api;
  return asApp ? forgeApi.asApp() : forgeApi.asUser();
}

/**
 * Extracts plain text recursively from a Jira Atlassian Document Format (ADF) node.
 */
export function extractTextFromAdf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text' && typeof node.text === 'string') return node.text;
  if (node.type === 'hardBreak') return '\n';

  if (Array.isArray(node.content)) {
    const parts = node.content.map(extractTextFromAdf).filter(Boolean);
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'listItem') {
      return `${parts.join('')}\n`;
    }
    return parts.join('');
  }

  return '';
}

/**
 * Builds a valid Atlassian Document Format (ADF) comment document with a clear
 * email dispatch header banner followed by the message body paragraphs.
 */
export function buildEmailAuditCommentAdf({ to, cc = [], subject, messageBody, attachmentNames = [] }) {
  const recipientParts = [`To: ${to.join(', ')}`];
  if (cc.length > 0) {
    recipientParts.push(`CC: ${cc.join(', ')}`);
  }

  const headerText = `Sent via email to ${recipientParts.join(' | ')}`;
  const metaLine = attachmentNames.length > 0
    ? `Subject: ${subject} • Attachments (${attachmentNames.length}): ${attachmentNames.join(', ')}`
    : `Subject: ${subject} • No attachments`;

  const bodyLines = String(messageBody || '').split(/\r?\n/);
  const bodyParagraphs = bodyLines.map((line) => ({
    type: 'paragraph',
    content: line.length > 0
      ? [{ type: 'text', text: line }]
      : [{ type: 'hardBreak' }]
  }));

  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'panel',
        attrs: { panelType: 'info' },
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: headerText,
                marks: [{ type: 'strong' }]
              }
            ]
          },
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: metaLine,
                marks: [{ type: 'em' }]
              }
            ]
          }
        ]
      },
      ...bodyParagraphs
    ]
  };
}

/**
 * Fetches issue summary, existing attachments, and comments from Jira REST API v3.
 */
export async function getIssueMetadata(issueKey, { asApp = false } = {}) {
  const client = getJiraClient(asApp);
  const response = await client.requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=summary,attachment,comment,reporter,assignee,status`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' }
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to fetch issue ${issueKey} (HTTP ${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const fields = data.fields || {};
  const rawAttachments = Array.isArray(fields.attachment) ? fields.attachment : [];
  const rawComments = Array.isArray(fields.comment?.comments) ? fields.comment.comments : [];

  const attachments = rawAttachments.map((att) => ({
    id: String(att.id),
    filename: att.filename,
    mimeType: att.mimeType || 'application/octet-stream',
    size: Number(att.size) || 0,
    created: att.created,
    author: att.author?.displayName || 'Unknown'
  }));

  const latestCommentObj = rawComments.length > 0 ? rawComments[rawComments.length - 1] : null;
  const latestCommentText = latestCommentObj
    ? extractTextFromAdf(latestCommentObj.body).trim()
    : '';

  return {
    issueKey: data.key || issueKey,
    summary: fields.summary || '',
    status: fields.status?.name || '',
    reporterEmail: fields.reporter?.emailAddress || '',
    attachments,
    latestComment: latestCommentObj
      ? {
          id: latestCommentObj.id,
          author: latestCommentObj.author?.displayName || 'Unknown',
          created: latestCommentObj.created,
          text: latestCommentText
        }
      : null
  };
}

/**
 * Uploads one or more new files to a Jira issue using multipart/form-data.
 * Requires the `'X-Atlassian-Token': 'no-check'` header to satisfy Jira's XSRF protection.
 *
 * @param {string} issueKey
 * @param {Array<{filename: string, contentType: string, contentBase64: string}>} files
 * @param {{asApp?: boolean}} [options]
 * @returns {Promise<Array<{id: string, filename: string, mimeType: string, size: number}>>}
 */
export async function uploadAttachmentsToIssue(issueKey, files, { asApp = false } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    return [];
  }

  const FormDataClass = FormData?.default || FormData;
  const form = new FormDataClass();
  for (const file of files) {
    const safeFilename = assertSafeFilename(file.filename);
    const binaryBuffer = Buffer.from(file.contentBase64, 'base64');
    form.append('file', binaryBuffer, {
      filename: safeFilename,
      contentType: file.contentType || 'application/octet-stream',
      knownLength: binaryBuffer.length
    });
  }

  const client = getJiraClient(asApp);
  const response = await client.requestJira(
    route`/rest/api/3/issue/${issueKey}/attachments`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'X-Atlassian-Token': 'no-check',
        ...form.getHeaders()
      },
      body: form.getBuffer()
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Failed to upload attachments to ${issueKey} (HTTP ${response.status}): ${errorText}`
    );
  }

  const uploaded = await response.json();
  return (Array.isArray(uploaded) ? uploaded : []).map((att) => ({
    id: String(att.id),
    filename: att.filename,
    mimeType: att.mimeType || 'application/octet-stream',
    size: Number(att.size) || 0
  }));
}

/**
 * Posts an ADF-formatted audit comment on the Jira issue recording the email dispatch.
 */
export async function postEmailCommentToIssue(
  issueKey,
  { to, cc = [], subject, messageBody, attachmentNames = [] },
  { asApp = false } = {}
) {
  const client = getJiraClient(asApp);
  const body = buildEmailAuditCommentAdf({
    to,
    cc,
    subject,
    messageBody,
    attachmentNames
  });

  const response = await client.requestJira(
    route`/rest/api/3/issue/${issueKey}/comment`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ body })
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Failed to post comment on ${issueKey} (HTTP ${response.status}): ${errorText}`
    );
  }

  const created = await response.json();
  return {
    id: String(created.id),
    created: created.created
  };
}

/**
 * Downloads an existing Jira attachment binary and converts it to Base64.
 *
 * NOTE ON JIRA'S 303 REDIRECT:
 * Jira Cloud's `GET /rest/api/3/attachment/content/{id}` endpoint responds with an
 * HTTP 303 See Other redirecting to a short-lived, pre-signed Atlassian Media CDN URL.
 * Forge's `requestJira` uses the Fetch standard default (`redirect: 'follow'`) and
 * transparently follows the 303 redirect while stripping Jira OAuth credentials on the
 * cross-origin CDN hop, returning the raw binary payload directly in `response.arrayBuffer()`.
 */
export async function downloadAttachmentAsBase64(attachmentMeta, { asApp = false } = {}) {
  const client = getJiraClient(asApp);
  const response = await client.requestJira(
    route`/rest/api/3/attachment/content/${attachmentMeta.id}`,
    {
      method: 'GET',
      redirect: 'follow'
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Failed to download attachment "${attachmentMeta.filename}" (ID ${attachmentMeta.id}, HTTP ${response.status}): ${errorText}`
    );
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  return {
    filename: assertSafeFilename(attachmentMeta.filename),
    contentType: attachmentMeta.mimeType || 'application/octet-stream',
    contentBase64: buffer.toString('base64'),
    sizeBytes: buffer.length
  };
}
