# Jira Cloud Forge App: Direct Email with Attachments

A production-minded Atlassian Forge portfolio showcase that lets Jira Cloud users and Jira Automation rules send **real file attachments** directly via email—without relying on Jira's native share links—while logging every outbound email as an Atlassian Document Format (ADF) audit comment on the issue.

Because Atlassian Forge's sandboxed runtime only permits outbound HTTP/HTTPS requests (and blocks raw TCP/SMTP sockets), this repository is cleanly split into two decoupled components:

1. **`forge-jira-email-attachments/`** — Atlassian Forge app (Node.js 22 runtime + React/Vite Custom UI modal + Jira Automation Webtrigger + Workflow Post-Function).
2. **`icloud-smtp-relay/`** — Hardened Node.js (Express + Nodemailer) HTTP-to-SMTP relay microservice configured for **iCloud Mail** (`smtp.mail.me.com:587` over STARTTLS) using a dedicated iCloud alias and App-Specific Password.

---

## Architecture

```mermaid
sequenceDiagram
    autonumber
    actor User as Jira User / Automation
    participant Jira as Jira Cloud (REST API v3)
    participant Forge as Forge Backend (Resolver / Webtrigger / Post-Function)
    participant Relay as iCloud SMTP Relay (Express + Nodemailer)
    participant iCloud as Apple iCloud SMTP (smtp.mail.me.com:587)
    participant Inbox as Recipient Inbox

    rect rgb(235, 245, 255)
        Note over User,Forge: Flow A — Interactive Custom UI Issue Action Modal
        User->>Forge: Open "Send Email with Attachments" (jira:issueAction)
        Forge->>Jira: GET /rest/api/3/issue/{key}?fields=summary,attachment,comment
        Jira-->>Forge: Issue metadata + existing attachments
        User->>Forge: Submit recipients, subject, body, new files, existing attachment IDs
        Forge->>Jira: POST /rest/api/3/issue/{key}/attachments (X-Atlassian-Token: no-check)
        Forge->>Jira: POST /rest/api/3/issue/{key}/comment (ADF audit comment)
        Forge->>Jira: GET /rest/api/3/attachment/content/{id} (follows 303 CDN redirect)
        Forge->>Relay: POST /send (Authorization: Bearer RELAY_SECRET + Base64 attachments)
        Relay->>iCloud: STARTTLS + AUTH + MIME email with real attachments
        iCloud-->>Inbox: Deliver email with attached files
        Relay-->>Forge: 200 OK { status: "sent", messageId, attachmentCount }
        Forge-->>User: Per-step status feedback (Upload, Comment, Prepare, Email)
    end

    rect rgb(245, 240, 255)
        Note over User,Forge: Flow B — Jira Automation Self-Transition / Workflow Post-Function
        User->>Jira: Trigger self-transition or Automation rule
        Jira->>Forge: POST Forge Webtrigger URL (issueKey, to, cc, subject, attachmentIds)
        Forge->>Jira: Fetch issue metadata, latest comment & attachment binaries (asApp)
        Forge->>Relay: POST /send (Bearer auth + Base64 attachments)
        Relay->>iCloud: STARTTLS + AUTH + MIME email
        iCloud-->>Inbox: Deliver email with attached files
        Relay-->>Forge: 200 OK
        Forge-->>Jira: 200 OK JSON execution summary
    end
```

---

## Repository Structure

```text
jira-email-attachments-showcase/
├── README.md
├── forge-jira-email-attachments/
│   ├── manifest.yml              # Scopes, external fetch egress, modules, functions
│   ├── package.json
│   ├── src/
│   │   ├── index.js              # Custom UI resolver, webtrigger & post-function handlers
│   │   ├── jiraService.js        # Jira REST API v3 helpers (multipart upload, binary download, ADF)
│   │   ├── relayClient.js        # Authenticated HTTP client calling icloud-smtp-relay
│   │   └── validators.js         # Email list, 10 MB cap, and filename sanitization
│   ├── static/ui/                # React + Vite Custom UI modal
│   │   ├── package.json
│   │   ├── vite.config.js
│   │   ├── index.html
│   │   └── src/
│   │       ├── main.jsx
│   │       ├── App.jsx
│   │       └── styles.css
│   └── test/
│       └── validators.test.js
└── icloud-smtp-relay/
    ├── package.json
    ├── .env.example
    ├── Dockerfile
    ├── server.js                 # Express server (GET /health, POST /send, rate limit, helmet)
    ├── mailer.js                 # Nodemailer STARTTLS transport for smtp.mail.me.com:587
    ├── middleware/
    │   └── auth.js               # Constant-time Bearer token check (crypto.timingSafeEqual)
    └── test/
        └── relay.test.js
```

---

## Step-by-Step Setup Guide

### 1. Generate an Apple ID App-Specific Password

1. Sign in to [account.apple.com](https://account.apple.com) with your Apple ID (Two-Factor Authentication must be enabled).
2. Navigate to **Sign-In and Security → App-Specific Passwords**.
3. Click **Generate an app-specific password**, label it `Jira Forge SMTP Relay`, and copy the generated `xxxx-xxxx-xxxx-xxxx` password.
4. Keep your primary Apple ID email (`ICLOUD_AUTH_USER`) and this password (`ICLOUD_APP_PASSWORD`) ready for Step 3.

### 2. Configure a Dedicated iCloud Mail Alias

Using a dedicated alias isolates Jira notifications from your personal address and lets you revoke or rotate the sender without touching your Apple ID:

1. Open [icloud.com/mail](https://www.icloud.com/mail) → click the **Gear icon → Settings → Account**.
2. Click **Add an alias**, create an address such as `jira-showcase-relay@icloud.com`, and save.
3. Set `ICLOUD_ALIAS_FROM` to this alias. Nodemailer authenticates with `ICLOUD_AUTH_USER` + `ICLOUD_APP_PASSWORD` while sending `From: "Jira Showcase" <ICLOUD_ALIAS_FROM>`.

### 3. Run or Deploy `icloud-smtp-relay`

#### Option A: Local Development with a Tunnel (Cloudflare Tunnel or ngrok)

```bash
cd icloud-smtp-relay
cp .env.example .env
# Edit .env with your RELAY_SECRET, ICLOUD_AUTH_USER, ICLOUD_APP_PASSWORD, and ICLOUD_ALIAS_FROM
npm install
npm start
```

Expose port `3000` over HTTPS so Forge can reach it:

```bash
# Using Cloudflare Tunnel
cloudflared tunnel --url http://localhost:3000

# OR using ngrok
ngrok http 3000
```

#### Option B: Deploy via Docker (Fly.io, Render, Railway, or local Docker)

```bash
cd icloud-smtp-relay
docker build -t icloud-smtp-relay .
docker run -p 3000:3000 --env-file .env icloud-smtp-relay
```

### 4. Register, Configure, Deploy, and Install the Forge App

1. Update `permissions.external.fetch.backend` in `forge-jira-email-attachments/manifest.yml` to your deployed relay HTTPS base URL (replacing `https://your-smtp-relay.example.com`).
2. Install dependencies and build the Custom UI bundle:

```bash
cd forge-jira-email-attachments
npm install
npm --prefix static/ui install
npm run build:ui
```

3. Register (if starting fresh), set Forge environment variables, deploy, and install:

```bash
forge register --developer-space-id <YOUR_DEV_SPACE_ID> "Jira Direct Email with Attachments"

forge variables set RELAY_URL https://your-smtp-relay.example.com
forge variables set --encrypt RELAY_SECRET <YOUR_STRONG_SECRET>

forge deploy
forge install --site your-site.atlassian.net --product jira
```

4. Retrieve the generated Webtrigger URL (needed for Jira Automation):

```bash
forge webtrigger
```

### 5. Configure a Workflow Self-Transition or Jira Automation Rule

Because Jira Cloud does not allow injecting a Custom UI modal directly inside a native Workflow Transition Screen, you can trigger email dispatch cleanly on a global self-transition (*Any status → Itself*) in either of two ways:

#### Option A: Native Workflow Webhook + Transition Screen (Recommended for Self-Transitions)

1. Create a Jira Transition Screen (e.g. **Send Email with Attachments Screen**) containing the **Attachment** field (Jira automatically includes the **Comment** field on transition screens).
2. In **Project Settings → Workflows**, add a global self-transition (*Any status → Itself*) named **Send Email with Attachments** and attach that screen.
3. In **Settings → System → WebHooks**, create a Webhook pointing to your Forge Webtrigger URL (`forge webtrigger create ...`) with no global events selected, then attach **Post Function → Trigger a webhook** to your self-transition.
4. Set a default recipient in Forge: `forge variables set DEFAULT_POST_FUNCTION_TO "recipient@example.com"`.
   - When triggered from a workflow webhook, `webtriggerHandler` automatically sends **only the attachment(s) added in that transition dialog** (via `changelog.items`, falling back to the single most recent attachment on the issue) along with the latest comment, and logs an ADF audit comment on the issue.

#### Option B: Jira Automation Rule (`Send web request`)

1. In Jira Cloud, open **Project Settings → Automation → Create rule**.
2. **Trigger**: *Manual trigger from issue* (appears under the `⚡` **Automations** button and supports user input fields for `to`, `cc`, and `message`) or *Issue transitioned*.
3. **Action**: *Send web request*:
   - **Web request URL**: Paste the Forge Webtrigger URL from `forge webtrigger create`.
   - **HTTP method**: `POST`
   - **Web request body**: *Custom data*
   - **Content-Type**: `application/json`

#### Sample Jira Automation JSON Payload

Paste the following smart-value JSON directly into the **Send web request** action:

```json
{
  "issueKey": "{{issue.key}}",
  "to": ["recipient@example.com"],
  "cc": ["it-ops@example.com"],
  "subject": "[{{issue.key}}] {{issue.summary}}",
  "messageBody": "{{comment.body.jsonEncode}}",
  "includeLatestComment": true,
  "latestAttachmentOnly": true,
  "postComment": true,
  "attachmentIds": [{{#issue.attachment}}"{{id}}"{{^last}},{{/last}}{{/issue.attachment}}]
}
```

> **Tip:** To send only the single attachment that triggered an *Attachment added* rule, replace `attachmentIds` with `["{{attachment.id}}"]`, or set `"attachmentIds": []` with `"latestAttachmentOnly": true` to send only the newest attachment on the issue.

---

## Local Verification

Before connecting Forge, verify `icloud-smtp-relay` independently (you can set `SMTP_DRY_RUN=true` in `.env` to test without hitting Apple's SMTP servers):

```bash
# 1. Health check
curl -s http://localhost:3000/health | jq

# 2. Authenticated POST /send with a Base64-encoded text attachment
curl -i -X POST http://localhost:3000/send \
  -H "Authorization: Bearer replace-with-strong-64-char-hex-secret" \
  -H "Content-Type: application/json" \
  -d '{
    "to": ["recipient@example.com"],
    "cc": ["cc-user@example.com"],
    "subject": "[FTSD-1] Onboarding Equipment Package",
    "text": "Hi team,\n\nPlease find the attached onboarding checklist.\n",
    "issueKey": "FTSD-1",
    "attachments": [
      {
        "filename": "onboarding-checklist.txt",
        "contentType": "text/plain",
        "contentBase64": "TWFjQm9vayBQcm8gMTQiICsgWXViaUtleSArIE9rdGEgU1NPICsgMVBhc3N3b3Jk"
      }
    ]
  }'
```

---

## Security & Reliability Notes

- **Constant-Time Authentication**: `icloud-smtp-relay/middleware/auth.js` hashes both tokens with SHA-256 and compares digests using `crypto.timingSafeEqual`, preventing timing side-channel leaks.
- **No Hardcoded Secrets**: Relay URL and secret live in Forge encrypted environment variables (`forge variables set --encrypt RELAY_SECRET ...`), and iCloud credentials live exclusively in the relay's runtime environment.
- **Hardened HTTP Layer**: `helmet` security headers, `express-rate-limit` throttling on `/send`, `15mb` JSON cap, `10 MB` decoded attachment budget, path-traversal filename sanitization, and executable extension blocking (`.exe`, `.bat`, `.ps1`, `.sh`, etc.).
- **Defensive Multi-Step Error Handling**: Every submission reports step-by-step status (`1. Upload to Jira`, `2. Jira Comment`, `3. Prepare Files`, `4. SMTP Relay`). If Jira attachment upload or comment creation succeeds while the SMTP relay fails, the UI automatically moves uploaded files into the existing attachments list and unchecks duplicate comment posting so retrying never double-uploads or double-comments.
