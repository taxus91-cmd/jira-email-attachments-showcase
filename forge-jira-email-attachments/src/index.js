import Resolver from '@forge/resolver';
import {
  getIssueMetadata,
  uploadAttachmentsToIssue,
  postEmailCommentToIssue,
  downloadAttachmentAsBase64
} from './jiraService.js';
import { dispatchToSmtpRelay } from './relayClient.js';
import {
  parseEmailList,
  validateIssueKey,
  assertSafeFilename,
  validateTotalAttachmentSize,
  estimateBase64ByteLength,
  MAX_TOTAL_ATTACHMENT_BYTES
} from './validators.js';

const ResolverClass = Resolver?.default || Resolver;
const resolver = new ResolverClass();

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildHtmlEmailBody({ issueKey, summary, messageBody }) {
  const escapedBody = escapeHtml(messageBody).replace(/\r?\n/g, '<br />');
  return [
    '<div style="font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, sans-serif; color: #172B4D; line-height: 1.5;">',
    `  <p style="margin: 0 0 12px 0; font-size: 12px; color: #5E6C84;">Jira Issue: <strong>${escapeHtml(issueKey)}</strong>${summary ? ` &mdash; ${escapeHtml(summary)}` : ''}</p>`,
    `  <div style="font-size: 14px; margin-bottom: 16px;">${escapedBody}</div>`,
    '  <hr style="border: none; border-top: 1px solid #DFE1E6; margin: 16px 0;" />',
    '  <p style="font-size: 11px; color: #6B778C; margin: 0;">Sent directly from Jira Cloud via Forge Direct Email with Attachments.</p>',
    '</div>'
  ].join('\n');
}

/**
 * Shared core helper used by:
 *  - Custom UI Modal (`sendEmailWithAttachments` resolver)
 *  - Jira Automation Webtrigger (`webtriggerHandler`)
 *  - Jira Workflow Post-Function (`postFunctionHandler`)
 *
 * Tracks per-step execution status so that partial failures (for example, Jira
 * attachment upload succeeded while the SMTP relay returned an error) are reported
 * clearly without causing users to double-upload files.
 */
export async function sendIssueAttachments({
  issueKey,
  to,
  cc = [],
  subject,
  messageBody,
  newFiles = [],
  existingAttachmentIds = [],
  includeAllExisting = false,
  latestAttachmentOnly = false,
  includeLatestComment = false,
  postComment = true,
  asApp = false
}) {
  const validatedKey = validateIssueKey(issueKey);
  const parsedTo = parseEmailList(to);
  const parsedCc = parseEmailList(cc);

  if (parsedTo.invalid.length > 0) {
    throw new Error(`Invalid "To" email address(es): ${parsedTo.invalid.join(', ')}`);
  }
  if (parsedTo.valid.length === 0) {
    throw new Error('At least one valid "To" recipient email address is required.');
  }
  if (parsedCc.invalid.length > 0) {
    throw new Error(`Invalid "CC" email address(es): ${parsedCc.invalid.join(', ')}`);
  }

  const steps = {
    uploadAttachments: { status: 'skipped', count: 0, uploaded: [], message: 'No new files selected.' },
    postComment: { status: 'skipped', commentId: null, message: 'Comment posting disabled.' },
    prepareAttachments: { status: 'pending', count: 0, message: '' },
    sendEmail: { status: 'pending', messageId: null, message: '' }
  };

  // Fetch current issue metadata (summary, existing attachments, latest comment)
  const issueMeta = await getIssueMetadata(validatedKey, { asApp });
  const finalSubject = (subject && subject.trim()) || `[${validatedKey}] ${issueMeta.summary}`;

  let finalBody = typeof messageBody === 'string' ? messageBody.trim() : '';
  if (!finalBody && includeLatestComment && issueMeta.latestComment?.text) {
    finalBody = issueMeta.latestComment.text;
  }
  if (!finalBody) {
    finalBody = `Please find the attached file(s) from Jira issue ${validatedKey} (${issueMeta.summary}).`;
  }

  // Validate new files and existing selection against the 10 MB combined budget upfront
  const selectedIdSet = new Set((existingAttachmentIds || []).map(String));
  let selectedExistingMeta;
  if (selectedIdSet.size > 0) {
    selectedExistingMeta = issueMeta.attachments.filter((att) => selectedIdSet.has(String(att.id)));
  } else if (latestAttachmentOnly) {
    const sorted = [...issueMeta.attachments].sort((a, b) => {
      const timeDiff = (Date.parse(b.created || 0) || 0) - (Date.parse(a.created || 0) || 0);
      return timeDiff !== 0 ? timeDiff : Number(b.id) - Number(a.id);
    });
    selectedExistingMeta = sorted.length > 0 ? [sorted[0]] : [];
  } else if (includeAllExisting) {
    selectedExistingMeta = issueMeta.attachments;
  } else {
    selectedExistingMeta = [];
  }

  const sanitizedNewFiles = (newFiles || []).map((file) => ({
    filename: assertSafeFilename(file.filename),
    contentType: file.contentType || 'application/octet-stream',
    contentBase64: file.contentBase64,
    sizeBytes: estimateBase64ByteLength(file.contentBase64)
  }));

  validateTotalAttachmentSize([
    ...sanitizedNewFiles.map((f) => ({ filename: f.filename, sizeBytes: f.sizeBytes })),
    ...selectedExistingMeta.map((a) => ({ filename: a.filename, sizeBytes: a.size }))
  ]);

  // Step 1: Upload any newly selected files to Jira
  if (sanitizedNewFiles.length > 0) {
    try {
      const uploaded = await uploadAttachmentsToIssue(validatedKey, sanitizedNewFiles, { asApp });
      steps.uploadAttachments = {
        status: 'success',
        count: uploaded.length,
        uploaded,
        message: `Uploaded ${uploaded.length} file(s) to ${validatedKey}.`
      };
    } catch (err) {
      steps.uploadAttachments = {
        status: 'failed',
        count: 0,
        uploaded: [],
        message: err.message
      };
      return {
        ok: false,
        error: `Step 1 failed while uploading attachments to Jira: ${err.message}`,
        steps
      };
    }
  }

  const allAttachmentNames = [
    ...sanitizedNewFiles.map((f) => f.filename),
    ...selectedExistingMeta.map((a) => a.filename)
  ];

  // Step 2: Post ADF audit comment on the Jira issue
  if (postComment) {
    try {
      const commentResult = await postEmailCommentToIssue(
        validatedKey,
        {
          to: parsedTo.valid,
          cc: parsedCc.valid,
          subject: finalSubject,
          messageBody: finalBody,
          attachmentNames: allAttachmentNames
        },
        { asApp }
      );
      steps.postComment = {
        status: 'success',
        commentId: commentResult.id,
        message: `Posted audit comment on ${validatedKey}.`
      };
    } catch (err) {
      steps.postComment = {
        status: 'failed',
        commentId: null,
        message: err.message
      };
      return {
        ok: false,
        error: `Step 2 failed while posting Jira comment: ${err.message}`,
        steps
      };
    }
  }

  // Step 3: Download selected existing Jira attachments & combine with newly uploaded Base64 files
  const emailAttachments = sanitizedNewFiles.map((file) => ({
    filename: file.filename,
    contentType: file.contentType,
    contentBase64: file.contentBase64,
    sizeBytes: file.sizeBytes
  }));

  try {
    for (const attMeta of selectedExistingMeta) {
      const downloaded = await downloadAttachmentAsBase64(attMeta, { asApp });
      emailAttachments.push(downloaded);
    }

    validateTotalAttachmentSize(emailAttachments);
    steps.prepareAttachments = {
      status: 'success',
      count: emailAttachments.length,
      message: emailAttachments.length > 0
        ? `Prepared ${emailAttachments.length} attachment(s) for email dispatch.`
        : 'No attachments included.'
    };
  } catch (err) {
    steps.prepareAttachments = {
      status: 'failed',
      count: emailAttachments.length,
      message: err.message
    };
    return {
      ok: false,
      error: `Step 3 failed while downloading existing attachments from Jira: ${err.message}`,
      steps
    };
  }

  // Step 4: Dispatch JSON payload to the external iCloud SMTP relay
  try {
    const relayResult = await dispatchToSmtpRelay({
      to: parsedTo.valid,
      cc: parsedCc.valid,
      subject: finalSubject,
      text: finalBody,
      html: buildHtmlEmailBody({
        issueKey: validatedKey,
        summary: issueMeta.summary,
        messageBody: finalBody
      }),
      issueKey: validatedKey,
      attachments: emailAttachments
    });

    steps.sendEmail = {
      status: 'success',
      messageId: relayResult.messageId || null,
      message: `Email delivered to ${parsedTo.valid.join(', ')} with ${emailAttachments.length} attachment(s).`
    };

    return {
      ok: true,
      issueKey: validatedKey,
      attachmentCount: emailAttachments.length,
      messageId: relayResult.messageId || null,
      steps
    };
  } catch (err) {
    steps.sendEmail = {
      status: 'failed',
      messageId: null,
      message: err.message
    };
    return {
      ok: false,
      error: `Email delivery failed at SMTP relay: ${err.message}`,
      steps
    };
  }
}

// ---------------------------------------------------------------------------
// 1. Custom UI Issue Action Resolver
// ---------------------------------------------------------------------------
resolver.define('getIssueContext', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) {
    throw new Error('Unable to determine Jira issue key from Forge context.');
  }
  const meta = await getIssueMetadata(issueKey, { asApp: false });
  return {
    ...meta,
    maxTotalBytes: MAX_TOTAL_ATTACHMENT_BYTES
  };
});

resolver.define('sendEmailWithAttachments', async ({ payload, context }) => {
  const issueKey = payload?.issueKey || context?.extension?.issue?.key;
  return sendIssueAttachments({
    issueKey,
    to: payload?.to,
    cc: payload?.cc,
    subject: payload?.subject,
    messageBody: payload?.messageBody,
    newFiles: payload?.newFiles || [],
    existingAttachmentIds: payload?.existingAttachmentIds || [],
    postComment: payload?.postComment !== false,
    asApp: false
  });
});

export const handler = resolver.getDefinitions();

// ---------------------------------------------------------------------------
// 2. Jira Automation Webtrigger Handler (Transition-to-Self / Rule Integration)
// ---------------------------------------------------------------------------
export async function webtriggerHandler(request) {
  try {
    const rawBody = typeof request.body === 'string' ? request.body : JSON.stringify(request.body || {});
    const payload = rawBody ? JSON.parse(rawBody) : {};

    // Support both Jira Automation custom payloads ({ issueKey, to, ... })
    // and native Jira Workflow Webhook payloads ({ issue: { key }, ... }).
    const issueKey = payload.issueKey || payload.issue?.key;
    const isNativeWebhook = !payload.issueKey && Boolean(payload.issue?.key);
    const to = payload.to || process.env.DEFAULT_POST_FUNCTION_TO;
    const cc = payload.cc || process.env.DEFAULT_POST_FUNCTION_CC || '';

    const attachmentIds = Array.isArray(payload.attachmentIds)
      ? payload.attachmentIds.filter(Boolean).map(String)
      : typeof payload.attachmentIds === 'string' && payload.attachmentIds.trim()
        ? payload.attachmentIds.split(',').map((s) => s.trim()).filter(Boolean)
        : [];

    // For native Jira workflow webhooks, prefer attachment(s) added in this transition's
    // changelog; if none appear in changelog, fall back to only the single latest attachment.
    const changelogAttachmentIds = isNativeWebhook && Array.isArray(payload.changelog?.items)
      ? payload.changelog.items
          .filter((item) => item?.field === 'Attachment' && item?.to)
          .map((item) => String(item.to))
      : [];

    const resolvedAttachmentIds = attachmentIds.length > 0
      ? attachmentIds
      : changelogAttachmentIds;

    const latestOnly = payload.latestAttachmentOnly === true || (isNativeWebhook && resolvedAttachmentIds.length === 0);

    const result = await sendIssueAttachments({
      issueKey,
      to,
      cc,
      subject: payload.subject,
      messageBody: payload.messageBody || payload.text,
      existingAttachmentIds: resolvedAttachmentIds,
      includeAllExisting: !latestOnly && resolvedAttachmentIds.length === 0,
      latestAttachmentOnly: latestOnly,
      includeLatestComment: payload.includeLatestComment !== false,
      postComment: isNativeWebhook ? true : payload.postComment === true,
      asApp: true
    });

    return {
      statusCode: result.ok ? 200 : 502,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify(result)
    };
  } catch (err) {
    return {
      statusCode: 400,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({
        ok: false,
        error: err?.message || 'Invalid webtrigger payload.'
      })
    };
  }
}

// ---------------------------------------------------------------------------
// 3. Jira Workflow Post-Function Handler
// ---------------------------------------------------------------------------
export async function postFunctionHandler(event) {
  console.log('[postFunctionHandler] Invoked:', JSON.stringify({
    issueKey: event?.issue?.key,
    transitionName: event?.transition?.name,
    hasConfig: Boolean(event?.configuration)
  }));

  try {
    const issueKey = event?.issue?.key;
    let config = event?.configuration || {};
    if (typeof config === 'string') {
      try {
        config = JSON.parse(config);
      } catch {
        config = {};
      }
    }

    // Recipients can be configured on the post-function or via fallback Forge variable
    const to = config.to || process.env.DEFAULT_POST_FUNCTION_TO;
    const cc = config.cc || process.env.DEFAULT_POST_FUNCTION_CC || '';

    if (!issueKey || !to) {
      console.warn(
        '[postFunctionHandler] Skipping email dispatch: missing issueKey or recipient configuration.',
        { issueKey, hasTo: Boolean(to) }
      );
      return { ok: false, skipped: true, reason: 'Missing issueKey or recipient email.' };
    }

    const result = await sendIssueAttachments({
      issueKey,
      to,
      cc,
      subject: config.subject,
      messageBody: config.messageBody,
      includeAllExisting: true,
      includeLatestComment: true,
      postComment: true,
      asApp: true
    });

    console.log('[postFunctionHandler] Result:', JSON.stringify(result));
    return result;
  } catch (err) {
    console.error('[postFunctionHandler] Unhandled error:', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}
