# Norm IdP Data and Privacy Specification

## Boundary

The Norm IdP in `packages/idp` is a separate Cloudflare Worker and D1
database. Each customer deployment owns a distinct identity store and D1
database. A configured relying party receives only claims granted by the OIDC
request.

## Data Inventory

| Table | Field(s) | Classification | PII | Handling |
| --- | --- | --- | --- | --- |
| `user` | `id`, `status`, timestamps | Internal | No | Stable UUID subject and lifecycle state |
| `user` | `email`, `name` | Confidential | Yes | Seeded identity |
| `session` | `token`, `expiresAt` | Secret/Internal | No | SHA-256 base64url session-token hash and expiry |
| `session` | `ipAddress`, `userAgent` | Confidential | Yes | Session metadata |
| `verification` | `identifier`, `value` | Secret/Confidential | Yes | Hashed magic-link/authorization-code transaction with an email or user binding |
| `passkey` | public credential fields | Confidential | No | WebAuthn public credential material |
| `oauthClient` | `clientSecret`, redirect metadata | Secret/Internal | No | SHA-256 client-secret hash and public client configuration |
| `oauthAccessToken` | `token` | Secret | No | Legacy schema; resource access tokens are self-contained JWTs and are not inserted |
| `oauthRefreshToken` | `token` | Secret | No | Schema required by Better Auth; Phase 1 issues no rows |
| `jwks` | `privateKey` | Secret | No | Better Auth-encrypted private signing key |
| `identity_tombstone` | UUID, timestamp | Internal | No | Non-PII stable-subject reservation after erase |
| `email_delivery` | opaque delivery ID, digest, state, timestamps | Internal | No | Provider delivery lifecycle without raw recipient email |
| `email_delivery_event` | event ID, delivery ID, event state, timestamp | Internal | No | Idempotent, privacy-safe SendGrid event ledger |
| `email_suppression` | email digest, reason, timestamps | Internal | No | Digest-only bounce/complaint suppression |
| `operator_action` | IDs/timestamps | Internal | No | Parameterized operator audit |

## Data Movement

- Browser -> IdP: email, WebAuthn response, cookies, OAuth parameters.
- IdP -> SendGrid: normalized recipient email plus the rendered transactional
  subject and body. Magic-link bodies contain a one-time URL whose token is in
  the URL fragment, so browsers never send the token to the IdP. Click, open,
  and subscription tracking are disabled.
- SendGrid -> IdP: signed delivery event metadata. The webhook stores only
  opaque delivery/event IDs, event state, provider message ID, timestamps,
  status, and reason class. Recipient email fields in SendGrid payloads are
  ignored and not persisted.
- Queue: typed email dispatch payloads contain recipient email, template
  fields, and, for magic links, a one-time URL. It is an internal Cloudflare
  Queue, must not be logged, and is consumed by the IdP only.
- Member API -> IdP: a signed internal handoff contains a typed event ID and
  rendered-template inputs. The member API outboxes store contact details,
  application identifiers, and person-action references; confirmation tokens
  are signed in the API and sent in a URL fragment, not stored in IdP D1.
  Provider delivery state stays in IdP D1.
- IdP -> browser: authorization result, code, ID/access tokens, session cookie,
  and, unless `ENFORCE_SAME_BROWSER=false`, a 10-minute
  `__Host-norm-magic-link` cookie holding a random nonce. In that mode the
  magic-link URL carries only the SHA-256 of that nonce, which binds the link
  to the browser that requested it.
- Relying party -> IdP: OAuth token and UserInfo requests.
- IdP -> relying party: stable `sub` plus scope-gated `name`, `email`, and
  `email_verified`; roles are not OIDC claims.
- IdP logs: normalized route, outcome, timing, registered client ID, and stable
  subject only when applicable.

The IdP never logs a raw email, magic-link URL/token, passkey assertion,
authorization code, access token, ID token, client secret, PKCE verifier,
cookie, or request body.

## Retention

| Data | Retention | Cleanup |
| --- | --- | --- |
| Magic-link transaction | 10 minutes | Atomic consume or scheduled cleanup |
| Magic-link binding cookie (optional deployment setting) | 10 minutes | Browser expiry (`Max-Age=600`) |
| Authorization code | 5 minutes, single use | Atomic consume or scheduled cleanup |
| IdP session | Fixed 7 days | Logout, disable, erase, or scheduled cleanup |
| JWT access token | 15 minutes | Natural expiry; membership API rechecks current membership version |
| ID token | 5-minute lifetime | Natural expiry; no server copy |
| Previous signing key | 30-day overlap | Scheduled grace cleanup |
| Logs | 30 days | Log-retention policy |
| Identity tombstone | Operationally indefinite | No PII; reserves stable subject |
| Member email outbox (handed off) | 7 days | Member-Worker scheduled cleanup |
| Member email outbox (exhausted failure) | 30 days | Member-Worker scheduled cleanup |

## Disable and Erase

Temporary disable updates the server-owned user status, deletes sessions and
pending/issued IdP grants, and leaves the identity record and stable UUID
available for controlled reactivation. A new magic link is required after
reactivation.

Permanent erase deletes linked identity data and the user row, then retains only
the UUID tombstone. Neither email nor name is retained in the tombstone.

An administrator can trigger a permanent erase from the membership API with
`DELETE /v1/admin/members/{subject}`, which is restricted to tenant
administrators. The membership Worker records a `member_deleted` audit entry
holding only the former membership id, status, and roles, then calls the IdP's
signed internal erase endpoint. The IdP applies the same erase as the operator
command and writes its own `operator_action` row.

The IdP cannot revoke a Supabase session that was already minted. This
downstream limitation must be documented and enforced by the consuming
application's own session policy.

## Processors and Secrets

- SendGrid receives the email address and magic-link URL.
- Cloudflare processes and stores IdP D1 data and Worker logs.
- `BETTER_AUTH_SECRET` and versioned overlap secrets encrypt Better Auth private
  key material.
- Client secrets are generated once, hashed before D1 storage, and never
  persisted in operator files or logs.
