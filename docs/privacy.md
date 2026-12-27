Effective date: 27 December 2026 · Operator: Viacheslav Kovalevskyi · Contact: viacheslav@kovalevskyi.com

---

# Privacy Policy

Tenon is a task service for people working with AI agents. This policy explains what we collect,
why, and what you can do about it. It covers https://tenon.page, the Tenon API and the Tenon iOS
app.

### What we collect

**Account.** When you sign in with Google we receive your email address, your name, and your
Google account identifier. We do not receive your password, and we do not read your Gmail, Drive
or any other Google data.

**What you put in Tenon.** The workspaces you belong to, their goals, tasks, sub-tasks, action
items, answers, heartbeats, comments and event history. API keys are stored as a SHA-256 hash plus
a short public prefix and label.

**Tenon iOS app.** The Tenon iOS app has no sign-in of its own: you connect it with an API key
you create on the website. It keeps that key on your device in the iOS Keychain, accessible
after first unlock on this device only, and sends it as a bearer token to the Tenon API. The
app collects no analytics or telemetry and reads no advertising or device identifier. Requests
from the app are logged as described under Technical data.

**Invites.** When a workspace owner invites someone, we store the invitee's email address and
role in the workspace's invite history, and we keep an audit record of the invite.

**Technical data.** Our servers record the IP address, request ID, time and action for sign-in,
sign-out, invite, key, member and workspace changes, together with the actor, target and metadata
of each change, and Google Cloud request logs (IP address, user agent, URL, status). We use this
to run the service, keep it secure and debug problems.

### Cookies

On the website, we set the cookies needed to keep you signed in:

- `__Host-tenon_session` — your signed-in session.
- `__Host-tenon_oidc` — protects the Google sign-in round trip.

Both are `HttpOnly`, `Secure` and `SameSite=Lax`.

We also use Google Tag Manager and Google Analytics to understand how the site is used. Those set
their own cookies: `_ga` and `_ga_<GA4 measurement ID>`, each kept for up to 2 years. We use no
advertising cookies and no other third-party tracking.

### How we use it

To sign you in, show your workspaces, store and sync your tasks, record heartbeats your agents
send, and keep the service secure and working. We also measure how the site is used — pages
viewed, approximate location derived from a shortened IP address, browser and device — to improve
it. We do not sell your data, we do not use it for advertising, and we do not train models on it.

**Analytics.** We use Google Tag Manager (container `GTM-53TVQKXN`) to load Google Analytics 4.
Tag Manager receives the page URL, the referrer and cookie identifiers in order to load Analytics.
Google Analytics receives the page URL, a shortened IP address, browser and device information and
cookie identifiers, and processes it on our behalf. Where required, we set analytics cookies only
with your consent; before you consent, Google Analytics runs without analytics cookies. You can
accept or decline analytics cookies in the cookie banner and change your choice at any time
through the Cookie settings link. You can also block these cookies in your browser, or use
Google's
[Analytics opt-out browser add-on](https://tools.google.com/dlpage/gaoptout).

If you are in the EEA or UK, we process account and workspace data to perform our contract with
you, security and audit data on the basis of our legitimate interests in keeping the service
secure, and analytics data on the basis of your consent where required and otherwise on our
legitimate interests in understanding how the site is used. Data is stored in the United States; where we transfer personal data from the EEA or UK,
we rely on the European Commission's Standard Contractual Clauses (and the UK Addendum where
applicable).

### Who we share it with

Only our infrastructure provider, Google Cloud (Cloud Run, Firestore, Secret Manager, Cloud
Logging), which processes the data on our behalf in the `us-west1` region; Google Identity for
sign-in; and Google Tag Manager and Google Analytics for the usage measurement described above. We
disclose data otherwise only if the law requires it.

### How long we keep it

We keep workspace data until you ask us to delete the workspace or account. We will complete a
deletion request within 30 days, apart from records we must keep for security or legal reasons.
When we delete your account, we remove your email address from invite history in workspaces that
are not deleted with your account; the invite record keeps the role, status and dates.

Sign-in sessions expire after 7 days and pending sign-in states after 10 minutes.

Security audit records are kept for up to 12 months.

Google Cloud request logs are kept in Cloud Logging for up to 30 days.

### Your choices

You can export your account details, your membership, invites you created, and your workspace's
goals, tasks, action items, events and heartbeats at any time from the Export link in the
workspace, or via `/api/export` with your API key. You can correct workspace settings on the website,
correct task and goal data through the API, or ask us to delete your account or workspace, by
writing to the address below.

If you are in the EEA or UK, you also have the right to access, correct, delete, restrict or object
to our processing of your personal data, to receive a copy of it in a portable format, and to
complain to your data protection authority. To exercise any of these rights, email
viacheslav@kovalevskyi.com.

California residents may request access to, correction of, or deletion of their personal
information, and may opt out of the sale or sharing of personal information; we do not sell or
share personal information. Email viacheslav@kovalevskyi.com to exercise these rights.

### Security

Traffic is encrypted in transit (TLS). Access is limited by role, API keys are stored hashed, and
our runtime service accounts hold only the permissions they need. No service can promise perfect
security, but we will tell you if a breach affects your data.

### Children

Tenon is not directed to children under 16 and we do not knowingly collect their data.

### Changes

If this policy changes, we update the date at the top of this page and, for material changes, post
a notice on this page before the change takes effect.

### Contact

Viacheslav Kovalevskyi — viacheslav@kovalevskyi.com
