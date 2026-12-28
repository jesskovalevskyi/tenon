# Security hardening & operations (Tenon hosted)

Date: 2026-12-22. Source review: `security/reviews/tenon-hosted-pentest-2026-12-22.md`
(findings T5–T9, T12–T15).

## Controls added

- **OIDC browser binding (T5):** `/auth/google/start` sets a short-lived
  `__Host-tenon_oidc` cookie (`HttpOnly; Secure; SameSite=Lax`, 10 minutes) and stores
  `sha256(binding)` with the single-use state. The callback requires the cookie and a
  constant-time hash match, then clears it. A callback URL replayed in another browser
  fails with 400.
- **Trusted client IP & amplification limits (T6):** when proxy trust is on (Firestore
  hosted mode), only the rightmost `X-Forwarded-For` entry is used — Cloud Run appends the
  real client IP there, while leading entries are client-controlled. `/login`,
  `/auth/google/start`, and `/auth/google/callback` are limited per IP; failed `/api/*`
  bearer attempts are limited per IP before any Firestore lookup. `oidc_states` rows are
  pruned on startup requests (throttled) and by a 10-minute maintenance interval.
- **Audit trail (T7):** append-only `audit_events` (SQLite table / Firestore collection)
  records `auth.login`, `auth.login_denied`, `session.revoke`, `invite.create`,
  `invite.claim`, `invite.revoke`, `key.create`, `key.revoke`, `member.role`,
  `member.remove`, `workspace.rename`, and `workspace.delete` with actor, workspace, target, IP, request id,
  and timestamp. Events never contain key material, hashes, session ids, or CSRF tokens.
  Login denials record only an HMAC email fingerprint, never the address.
- **Workspace deletion:** `scripts/admin.mjs delete-workspace` hard-deletes a workspace's
  tenant data (goals, tasks, action items, events, heartbeats, memberships, invites, keys,
  slug lock) and appends a `workspace.delete` audit event. Operator-run from a checkout;
  procedure, retained-data notes and verification are in `docs/workspace-delete-runbook.md`.
- **Audit retention (12 months):** `pruneAuditEvents` runs in the 10-minute maintenance
  job in both deployments and deletes `audit_events` whose `created_at` is older than 12
  months (calendar months, batched at 500 rows per batch, up to 20 batches per run). The
  Firestore adapter also writes an `expires_at` Timestamp on new audit events so a native
  TTL policy can act as defense in depth; rows written before `expires_at` existed are
  still covered by the app prune. The maintenance timer runs for both SQLite and Firestore,
  with or without Google auth enabled.
  The privacy policy sentence in `docs/privacy.md` under "How long we keep it" states:
  "Security audit records are kept for up to 12 months."
- **Key identity (T8):** API-key writes are attributed to `key:<prefix>`. The
  member-chosen label is display metadata and never overrides the actor.
- **Invite expiry (T9):** invites expire after 14 days (`expires_at`). Expired invites are
  not pending, cannot be claimed or auto-claimed at login, are shown as expired in the UI,
  and are marked by `pruneExpiredInvites` (10-minute maintenance interval). A fresh invite
  to the same email is allowed once the old one expires.
- **Security headers (T12):** every HTML/API/redirect response carries
  `Strict-Transport-Security`, a `Content-Security-Policy` (`default-src 'self'`;
  the inline refresh script is allowed by SHA-256 hash), `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff`, and `Referrer-Policy: same-origin`.
- **Same-origin enforcement (T12):** mutating requests reject any
  `Sec-Fetch-Site` other than `same-origin`, and a present `Origin` must match the
  request `Host`. Some same-origin form POST contexts (opaque origins or strict
  referrer policies) send the literal `Origin: null`; the server accepts that only
  when `Sec-Fetch-Site: same-origin` is also present. The check remains safe
  because every state-changing browser form also carries the per-session `_csrf`
  token verified with a constant-time comparison, and the session cookie is
  `SameSite=Lax`. `Referrer-Policy: same-origin` sends full URLs only to the same
  origin and no referrer to other origins.
- **Log hygiene (T13):** auth-denial logs use an HMAC fingerprint of the email, not the
  address.

## Supply chain (T14)

- `Dockerfile` pins `node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f`.
- The Tenon runtime image copies only `server.mjs`, `lib/`, `docs/`, `assets/`, and
  `skills/`; it does not copy `scripts/`. `Dockerfile.workforce` (the local Crew image)
  copies only `scripts/seed-workforce.mjs` so the seed command works inside the container.
  `scripts/` stays in the Docker build context (it is not excluded by `.dockerignore`)
  because that file is needed; no other script is copied into either image.
- `npm ci --omit=dev --ignore-scripts` installs from the lockfile without lifecycle scripts.
- **Vulnerability scan evidence (2026-12-22):** `npm audit --omit=dev` reported 0 known
  vulnerabilities for `openid-client@6.9.1` and `@google-cloud/firestore@9.4.1` (also
  recorded in the review). Enable Artifact Registry vulnerability scanning + SBOM
  generation in the build pipeline and alert on new critical findings.

## Secret rotation (T15)

The stale `status: placeholder` label was removed from `tenon-google-client-secret`
(version 2 enabled; version 1 disabled) and rotation notes were added to both Tenon
secrets.

- **`tenon-google-client-secret`** — rotate with the Google OAuth client owner: create a
  new Secret Manager version, deploy/roll a Cloud Run revision that reads `latest`,
  verify login, then disable the previous version. Suggested cadence: annually or on any
  suspected exposure.
- **`tenon-session-secret`** — rotating this invalidates **all** active sessions (users
  sign in again), so plan a maintenance window: create a new version, roll the UI service
  (and any service that verifies sessions), verify login, disable the old version.
  Suggested cadence: annually or immediately on suspected leak.
- Alert on spikes in Secret Manager access (ops monitoring); do not read secret values in
  logs or tickets.

## Firestore TTL policies (ops)

The app prunes `oidc_states` and expired invites every 10 minutes. Also configure native
Firestore TTL policies as defense in depth:

- `oidc_states`: field `expires_at`
- `sessions`: field `expires_at`
- `audit_events`: field `expires_at` (enable after the retention deploy; see command below)

Enable the `audit_events` TTL policy:
```bash
gcloud firestore fields ttls update expires_at \
  --collection-group=audit_events --enable-ttl \
  --project your-gcp-project-id --database='(default)'
```

Verify with:
```bash
gcloud firestore fields ttls list --project your-gcp-project-id --database='(default)'
```
