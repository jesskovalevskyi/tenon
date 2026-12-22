Effective date: 22 December 2026 · Operator: Viacheslav Kovalevskyi · Contact: viacheslav@kovalevskyi.com

---

# Privacy Policy

Tenon is a task service for people working with AI agents. This policy explains what we collect,
why, and what you can do about it. It covers https://tenon.page and the Tenon API.

### What we collect

**Account.** When you sign in with Google we receive your email address, your name, and your
Google account identifier. We do not receive your password, and we do not read your Gmail, Drive
or any other Google data.

**What you put in Tenon.** The workspaces you belong to, their goals, tasks, sub-tasks, action
items, answers, heartbeats, comments and event history. API keys you create are stored only as
hashes.

**Technical data.** Our servers record the IP address, request ID, time and action for sign-in,
sign-out, invite, key, member and workspace changes, and standard request logs (IP address, user
agent, URL, status). We use this to run the service, keep it secure and debug problems.

### Cookies

We set only the cookies needed to keep you signed in:

- `__Host-tenon_session` — your signed-in session.
- `__Host-tenon_oidc` — protects the Google sign-in round trip.

Both are `HttpOnly`, `Secure` and `SameSite=Lax`. We use no analytics, no advertising and no
third-party tracking cookies.

### How we use it

To sign you in, show your workspaces, store and sync your tasks, send heartbeats you configure,
and keep the service secure and working. We do not sell your data, we do not use it for
advertising, and we do not train models on it.

### Who we share it with

Only our infrastructure provider, Google Cloud (Cloud Run, Firestore, Secret Manager, Cloud
Logging), which processes the data on our behalf in the `us-west1` region, and Google Identity for
sign-in. We disclose data otherwise only if the law requires it.

### How long we keep it

Workspace data stays while your workspace is active. Sign-in sessions and pending sign-in states
expire automatically. Security audit records are kept for up to 12 months. When you ask us to
delete your account or workspace, we remove its data, apart from records we must keep for security
or legal reasons.

### Your choices

You can export your workspace data at any time (`/api/export` with your API key), correct it in
the app, or ask us to delete your account or workspace by writing to the address below. If you are
in the EEA or UK, you also have the right to object to processing and to complain to your data
protection authority.

### Security

Traffic is encrypted in transit (TLS). Access is limited by role, API keys are stored hashed, and
our runtime service accounts hold only the permissions they need. No service can promise perfect
security, but we will tell you if a breach affects your data.

### Children

Tenon is not directed to children under 16 and we do not knowingly collect their data.

### Changes

If this policy changes, we update the date at the top of this page and, for material changes,
tell workspace owners by email.

### Contact

Viacheslav Kovalevskyi — viacheslav@kovalevskyi.com
