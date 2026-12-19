import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invoke, view } from '@forge/bridge';

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const EMAIL_REGEX = /^[^\s@<>,"'\\]+@[^\s@<>,"'\\]+\.[^\s@<>,"'\\]{2,}$/;

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function parseEmailInput(raw) {
  const parts = String(raw || '')
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const valid = [];
  const invalid = [];
  for (const part of parts) {
    if (EMAIL_REGEX.test(part)) valid.push(part);
    else invalid.push(part);
  }
  return { valid, invalid };
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error(`Could not read file "${file.name}".`));
    reader.readAsDataURL(file);
  });
}

function StepBadge({ status }) {
  const labels = {
    success: 'Done',
    failed: 'Failed',
    skipped: 'Skipped',
    pending: 'Not run'
  };
  return <span className={`step-badge step-badge--${status}`}>{labels[status] || status}</span>;
}

export default function App() {
  const fileInputRef = useRef(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [issueMeta, setIssueMeta] = useState(null);
  const [maxBytes, setMaxBytes] = useState(DEFAULT_MAX_BYTES);

  const [toInput, setToInput] = useState('');
  const [ccInput, setCcInput] = useState('');
  const [subject, setSubject] = useState('');
  const [messageBody, setMessageBody] = useState('');
  const [newFiles, setNewFiles] = useState([]);
  const [selectedExistingIds, setSelectedExistingIds] = useState(new Set());
  const [postComment, setPostComment] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [result, setResult] = useState(null);

  async function loadIssueContext() {
    setLoading(true);
    setLoadError('');
    try {
      const data = await invoke('getIssueContext');
      setIssueMeta(data);
      setMaxBytes(data.maxTotalBytes || DEFAULT_MAX_BYTES);
      setSubject((prev) => prev || `[${data.issueKey}] ${data.summary}`);
      if (data.reporterEmail && !toInput) {
        setToInput(data.reporterEmail);
      }
    } catch (err) {
      setLoadError(err?.message || 'Failed to load Jira issue details.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadIssueContext();
  }, []);

  const existingAttachments = issueMeta?.attachments || [];

  const totalSelectedBytes = useMemo(() => {
    const newTotal = newFiles.reduce((sum, f) => sum + (f.size || 0), 0);
    const existingTotal = existingAttachments
      .filter((att) => selectedExistingIds.has(att.id))
      .reduce((sum, att) => sum + (att.size || 0), 0);
    return newTotal + existingTotal;
  }, [newFiles, existingAttachments, selectedExistingIds]);

  const isOverLimit = totalSelectedBytes > maxBytes;
  const usagePercent = Math.min(100, Math.round((totalSelectedBytes / maxBytes) * 100));

  function handleFilePick(event) {
    const picked = Array.from(event.target.files || []);
    if (!picked.length) return;
    setNewFiles((prev) => {
      const existingNames = new Set(prev.map((f) => `${f.name}:${f.size}`));
      const uniqueNew = picked.filter((f) => !existingNames.has(`${f.name}:${f.size}`));
      return [...prev, ...uniqueNew];
    });
    setFormError('');
    event.target.value = '';
  }

  function removeNewFile(index) {
    setNewFiles((prev) => prev.filter((_, i) => i !== index));
  }

  function toggleExistingAttachment(id) {
    setSelectedExistingIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllExisting() {
    if (selectedExistingIds.size === existingAttachments.length) {
      setSelectedExistingIds(new Set());
    } else {
      setSelectedExistingIds(new Set(existingAttachments.map((a) => a.id)));
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setFormError('');
    setResult(null);

    const parsedTo = parseEmailInput(toInput);
    const parsedCc = parseEmailInput(ccInput);

    if (parsedTo.invalid.length > 0) {
      setFormError(`Invalid "To" email address(es): ${parsedTo.invalid.join(', ')}`);
      return;
    }
    if (parsedTo.valid.length === 0) {
      setFormError('Please enter at least one valid recipient in the "To" field.');
      return;
    }
    if (parsedCc.invalid.length > 0) {
      setFormError(`Invalid "CC" email address(es): ${parsedCc.invalid.join(', ')}`);
      return;
    }
    if (!subject.trim()) {
      setFormError('Subject is required.');
      return;
    }
    if (!messageBody.trim()) {
      setFormError('Message / Comment body is required.');
      return;
    }
    if (isOverLimit) {
      setFormError(
        `Total attachment size (${formatBytes(totalSelectedBytes)}) exceeds the ${formatBytes(maxBytes)} limit.`
      );
      return;
    }

    setSubmitting(true);
    try {
      const encodedNewFiles = await Promise.all(
        newFiles.map(async (file) => ({
          filename: file.name,
          contentType: file.type || 'application/octet-stream',
          contentBase64: await readFileAsBase64(file)
        }))
      );

      const response = await invoke('sendEmailWithAttachments', {
        issueKey: issueMeta.issueKey,
        to: parsedTo.valid,
        cc: parsedCc.valid,
        subject: subject.trim(),
        messageBody: messageBody.trim(),
        newFiles: encodedNewFiles,
        existingAttachmentIds: Array.from(selectedExistingIds),
        postComment
      });

      setResult(response);

      // Defensive UX: if Jira upload succeeded but SMTP relay failed, move uploaded
      // files into the existing attachment list & check them so retrying won't double-upload.
      if (response?.steps?.uploadAttachments?.status === 'success') {
        const uploadedList = response.steps.uploadAttachments.uploaded || [];
        setNewFiles([]);
        if (!response.ok && uploadedList.length > 0) {
          setIssueMeta((prev) => {
            if (!prev) return prev;
            const knownIds = new Set(prev.attachments.map((a) => a.id));
            const additions = uploadedList
              .filter((u) => !knownIds.has(u.id))
              .map((u) => ({
                id: u.id,
                filename: u.filename,
                mimeType: u.mimeType,
                size: u.size,
                author: 'Just uploaded'
              }));
            return { ...prev, attachments: [...prev.attachments, ...additions] };
          });
          setSelectedExistingIds((prev) => {
            const next = new Set(prev);
            uploadedList.forEach((u) => next.add(u.id));
            return next;
          });
        }
      }

      // If comment was already posted on Jira before relay failed, uncheck postComment on retry
      if (!response?.ok && response?.steps?.postComment?.status === 'success') {
        setPostComment(false);
      }

      if (response?.ok) {
        // Refresh existing attachments list in background
        loadIssueContext();
      }
    } catch (err) {
      setFormError(err?.message || 'Unexpected error while sending email.');
    } finally {
      setSubmitting(false);
    }
  }

  function handleClose() {
    view.close().catch(() => {});
  }

  if (loading && !issueMeta) {
    return (
      <div className="modal-shell">
        <div className="loading-state">Loading issue details…</div>
      </div>
    );
  }

  if (loadError && !issueMeta) {
    return (
      <div className="modal-shell">
        <div className="banner banner--error">
          <strong>Could not load issue context</strong>
          <p>{loadError}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-shell">
      <header className="modal-header">
        <div>
          <span className="issue-pill">{issueMeta?.issueKey}</span>
          <h1>Send Email with Attachments</h1>
          <p className="subtitle">
            Uploads new files to Jira, logs an ADF audit comment, and dispatches real attachments via iCloud SMTP relay.
          </p>
        </div>
      </header>

      {formError && (
        <div className="banner banner--error" role="alert">
          <strong>Validation Error</strong>
          <p>{formError}</p>
        </div>
      )}

      {result && (
        <div
          className={`banner ${result.ok ? 'banner--success' : 'banner--warning'}`}
          role="status"
        >
          <strong>
            {result.ok
              ? `Email sent with ${result.attachmentCount} attachment(s)`
              : 'Action partially completed — review step status below'}
          </strong>
          {!result.ok && result.error && <p className="banner-detail">{result.error}</p>}
          {result.steps && (
            <ul className="step-list">
              <li>
                <StepBadge status={result.steps.uploadAttachments?.status} />
                <span>
                  <strong>1. Upload to Jira:</strong> {result.steps.uploadAttachments?.message}
                </span>
              </li>
              <li>
                <StepBadge status={result.steps.postComment?.status} />
                <span>
                  <strong>2. Jira Comment:</strong> {result.steps.postComment?.message}
                </span>
              </li>
              <li>
                <StepBadge status={result.steps.prepareAttachments?.status} />
                <span>
                  <strong>3. Prepare Files:</strong> {result.steps.prepareAttachments?.message}
                </span>
              </li>
              <li>
                <StepBadge status={result.steps.sendEmail?.status} />
                <span>
                  <strong>4. SMTP Relay:</strong> {result.steps.sendEmail?.message}
                </span>
              </li>
            </ul>
          )}
        </div>
      )}

      <form className="email-form" onSubmit={handleSubmit}>
        <div className="form-row-two">
          <div className="field">
            <label htmlFor="to-input">
              To <span className="required">*</span>
            </label>
            <input
              id="to-input"
              type="text"
              placeholder="recipient@company.com, ops@partner.com"
              value={toInput}
              onChange={(e) => setToInput(e.target.value)}
              disabled={submitting}
              required
            />
            <span className="helper">Comma-separated email addresses.</span>
          </div>

          <div className="field">
            <label htmlFor="cc-input">CC (optional)</label>
            <input
              id="cc-input"
              type="text"
              placeholder="manager@company.com"
              value={ccInput}
              onChange={(e) => setCcInput(e.target.value)}
              disabled={submitting}
            />
            <span className="helper">Comma-separated copy recipients.</span>
          </div>
        </div>

        <div className="field">
          <label htmlFor="subject-input">
            Subject <span className="required">*</span>
          </label>
          <input
            id="subject-input"
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            disabled={submitting}
            required
          />
        </div>

        <div className="field">
          <label htmlFor="body-input">
            Message / Jira Comment <span className="required">*</span>
          </label>
          <textarea
            id="body-input"
            rows={5}
            placeholder="Write the message to send to recipients and log as a comment on this Jira issue..."
            value={messageBody}
            onChange={(e) => setMessageBody(e.target.value)}
            disabled={submitting}
            required
          />
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={postComment}
              onChange={(e) => setPostComment(e.target.checked)}
              disabled={submitting}
            />
            <span>Also post this message as an audit comment on {issueMeta?.issueKey}</span>
          </label>
        </div>

        <div className="attachments-panel">
          <div className="attachments-header">
            <div>
              <h2>Attachments</h2>
              <span className={`size-counter ${isOverLimit ? 'size-counter--over' : ''}`}>
                {formatBytes(totalSelectedBytes)} / {formatBytes(maxBytes)}
              </span>
            </div>
            <button
              type="button"
              className="btn btn--subtle"
              onClick={() => fileInputRef.current?.click()}
              disabled={submitting}
            >
              + Add Files
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={handleFilePick}
            />
          </div>

          <div className="size-bar">
            <div
              className={`size-bar__fill ${isOverLimit ? 'size-bar__fill--over' : ''}`}
              style={{ width: `${usagePercent}%` }}
            />
          </div>

          {newFiles.length > 0 && (
            <div className="attachment-group">
              <h3>New files to upload to Jira &amp; email ({newFiles.length})</h3>
              <ul className="file-list">
                {newFiles.map((file, idx) => (
                  <li key={`${file.name}-${idx}`} className="file-item">
                    <span className="file-name">{file.name}</span>
                    <span className="file-meta">{formatBytes(file.size)}</span>
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() => removeNewFile(idx)}
                      disabled={submitting}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="attachment-group">
            <div className="group-header">
              <h3>Existing attachments on {issueMeta?.issueKey} ({existingAttachments.length})</h3>
              {existingAttachments.length > 0 && (
                <button
                  type="button"
                  className="btn-link"
                  onClick={toggleAllExisting}
                  disabled={submitting}
                >
                  {selectedExistingIds.size === existingAttachments.length
                    ? 'Deselect all'
                    : 'Select all'}
                </button>
              )}
            </div>

            {existingAttachments.length === 0 ? (
              <p className="empty-hint">No existing attachments on this issue yet.</p>
            ) : (
              <ul className="file-list">
                {existingAttachments.map((att) => (
                  <li key={att.id} className="file-item">
                    <label className="file-checkbox">
                      <input
                        type="checkbox"
                        checked={selectedExistingIds.has(att.id)}
                        onChange={() => toggleExistingAttachment(att.id)}
                        disabled={submitting}
                      />
                      <span className="file-name">{att.filename}</span>
                    </label>
                    <span className="file-meta">
                      {formatBytes(att.size)} • {att.author}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <footer className="modal-footer">
          <button
            type="button"
            className="btn btn--subtle"
            onClick={handleClose}
            disabled={submitting}
          >
            Close
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            disabled={submitting || isOverLimit}
          >
            {submitting ? 'Uploading & Sending…' : 'Send Email with Attachments'}
          </button>
        </footer>
      </form>
    </div>
  );
}
