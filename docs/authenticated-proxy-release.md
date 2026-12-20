# Authenticated proxy split release

This procedure prepares a release; it does not authorize commits, pushes, hosted previews, production configuration or deployment. The published frontend baseline is `f8adf24`; Phase 7E download-integrity changes remain local and uncommitted and require review before publication.

## Sources and platform targets

| Platform                | Candidate branch                       | Base                                       | Scope                                                                               |
| ----------------------- | -------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------- |
| Vercel `flux-converter` | `release/authenticated-vercel-web`     | `ff39d6c4091706c1b3f10d877153609921a7e250` | Production frontend tree plus the server-side Function and scoped configuration     |
| Northflank API          | `release/authenticated-northflank-api` | `7dc0538beb201070d123da10d87c20d7f604c83c` | Current deployed API plus the authenticated boundary and trusted client-IP resolver |
| Northflank worker       | Keep current deployment                | `afd5f27`                                  | No branch, image, environment or deployment change                                  |

Remote `origin/main` was fetched and verified at `ff39d6c`, the merge of PR #12. Its tree equals `deploy/vercel-trusted-samples` at `1f6c3e5`. Local `main` remains divergent and must not be used as the release base. The original split release did not change `apps/web`; local Phase 7E adds frontend download integrity without changing backend release source. The API candidate deliberately retains Northflank trusted-samples, storage recovery and diagnostics absent from production main. Do not merge either complete branch into the other.

## Files for the subsequent reviewed commits

Frontend candidate:

```text
.gitattributes
.env.production.example
api/proxy.ts
apps/backend/src/common/proxy-metadata.ts
docs/authenticated-proxy-release.md
package.json
server/vercel-proxy.ts
server/vercel-proxy.test.ts
tests/proxy/authenticated-release.integration.mjs
tsconfig.json
tsconfig.proxy.json
vercel.json
```

API candidate:

```text
.gitattributes
.env.production.example
apps/backend/src/common/proxy-metadata.ts
apps/backend/src/modules/api-keys/api-key.guard.ts
apps/backend/src/modules/auth/auth-boundary.ts
apps/backend/src/modules/auth/auth-config.ts
apps/backend/src/modules/auth/authenticated-proxy.spec.ts
apps/backend/src/modules/auth/authenticated-proxy.ts
apps/backend/src/modules/auth/configure-auth-api.ts
apps/backend/src/modules/auth/guest/guest-boundary.guard.ts
apps/backend/src/modules/conversions/conversion-boundary.ts
docs/authenticated-proxy-release.md
docs/portfolio-deployment.md
```

Inspect actual diffs before staging these explicit paths. Do not stage original-worktree diagnostics, `.cache`, `node_modules`, build outputs, real environment files, credentials or other changes. The generated `api.d.ts` has identical Git blob content: only its local checkout line endings are normalized. `.gitattributes` fixes future Windows/Linux checkouts without changing `contracts:check` or contract definitions. There is no dependency or lockfile change.

## Runtime configuration

| Platform                           | Variables                                                                                                                                                                                                            |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vercel Function, Production        | `FLUX_API_UPSTREAM_ORIGIN` = approved canonical Northflank HTTPS origin, without path, credentials or trailing slash; `FLUX_PROXY_SECRET` = independent 32-byte random secret encoded as 64 lowercase hex characters |
| Vercel public build                | Preserve `VITE_API_BASE_URL=/api/v1` (or omit), `VITE_FLUX_DEMO_MODE=true`, `VITE_FLUX_TRUSTED_SAMPLES=true`                                                                                                         |
| Northflank API only                | `AUTH_PROXY_MODE=authenticated-vercel`; `AUTH_TRUSTED_PROXIES=`; matching `FLUX_PROXY_SECRET`; existing `APP_ORIGIN=https://flux-converter-six.vercel.app`                                                           |
| Northflank API and existing worker | Preserve existing `FLUX_DEMO_MODE=true`, `FLUX_EXECUTION_MODE=trusted-samples`, storage/database/Redis settings and session namespace                                                                                |
| Worker                             | Do not inject a proxy secret or change its deployment                                                                                                                                                                |

Keep `SESSION_SECRET` unchanged and independent of the proxy secret. Store the new secret only in platform runtime secret settings after approval. Never use `VITE_*`, build arguments, source, logs or URLs for credentials. Do not generate production secrets during local preparation. Production API startup requires an explicit proxy mode; authenticated mode also requires an HTTPS APP_ORIGIN, a valid independent secret and no trusted-proxy IP list. Legacy local development remains supported when mode is omitted. The Vercel Function requires platform metadata and deliberately fails closed outside its intended runtime.

Only exact GET `/api/v1/health/live` and `/api/v1/health/ready`, without queries or trailing slashes, bypass the backend boundary for existing probes. All application paths require authentication, including capabilities and private-network requests. Session cookies remain Secure, HttpOnly, SameSite=Lax, host-only and Path=/. Origin, synchronizer CSRF, account/guest/API-key boundaries, session revocation and Redis limits remain required. Raw forwarded headers are not trusted by the API.

## Local checks and preview constraints

Install using the pinned npm 11.21.1 CLI and the unchanged lockfile. Run lint, typecheck, contracts check, backend/frontend unit suites and builds in each candidate. Run `test:proxy` in the frontend candidate. After the API build exists, set test-only `FLUX_TEST_API_BUILD_DIR` to the absolute `apps/backend/dist/api` directory of the API candidate and run `test:proxy:integration` in the frontend candidate. It uses synthetic Redis/database fixtures and loopback HTTP; it does not contact production or prove native converter/database behavior.

The standalone Node.js Function is `api/proxy.ts`; internal API rewrite precedes the SPA fallback. Function budget is 60 seconds with cancellation enabled; upstream deadline is 55 seconds. Downloads stay streamed, including outputs exceeding 4.5 MB. No redirect following, automatic mutation retries, arbitrary uploads or new S3 authorization flow is introduced. Vercel's request-body limit still applies; future direct-to-S3 presigned uploads require separate design/approval. See [Vercel Function API](https://vercel.com/docs/functions/functions-api-reference), [request headers](https://vercel.com/docs/headers/request-headers) and [limits](https://vercel.com/docs/functions/limitations).

The two Northflank Free service slots are already occupied by API and worker. Do not create a third service, stop the worker, replace production API for a preview, share production databases, add preview origins to production APP_ORIGIN or copy production secrets into previews. A full hosted preview requires a separately approved isolated HTTPS API with its own data, stable preview APP_ORIGIN and independent proxy secret. Use approved temporary external compute or explicitly approved additional capacity if available; do not assume it is free. Until then, local integration and preview static/routing/error checks are not a full hosted browser acceptance test. Record this limitation before approving cutover.

In an isolated preview verify original API paths/query preservation, SPA deep-link refresh, API errors never falling through to HTML, actual Vercel client-IP metadata, separate Set-Cookie values, no caching, a streamed download, cancellation and header spoofing resistance. Use only synthetic accounts/files. Never point a testing preview at the public production API to exercise mutations.

## Query-preserving routing and cancellation acceptance

The API rewrite uses the optional unnamed capture `/api(/.*)?` with the fixed destination `/api/proxy`.
It also captures bare `/api`, preserving JSON proxy rejection instead of sending it to the SPA.
The former named capture `/api/:path*` compiled to `/api/proxy?path=$1`: Vercel's
[routing compiler](https://github.com/vercel/vercel/blob/main/packages/routing-utils/src/superstatic.ts)
adds unused named rewrite captures to the destination query. Phase 7B actually observed
`/api/v1/fixture/metadata?probe=hosted7b&path=v1%2Ffixture%2Fmetadata`.
The real FilesService strict query schema rejects `path` before database access.
The installed Vercel CLI 58.7.1 compiler emits `/api/proxy` without additional query parameters
for the unnamed capture. See [rewrite regex syntax](https://vercel.com/docs/routing/rewrites).

The proxy deliberately retains its original path validation and byte-preserving query forwarding.
It does not interpret, reconstruct paths from, or remove query routing metadata. A request already
containing the Phase 7B `path` value must still fail strict application validation. Even an exact
route mirror could be client input; matching it does not prove platform provenance. Repeated,
empty, encoded and unknown values retain their existing backend semantics.

Alternatives considered:

- Removing one exact `path` mirror in the proxy would hide an otherwise invalid client request;
  duplicate/conflicting values and collisions cannot be safely attributed from the URL alone.
- Low-level `routes` with a regex and fixed `dest` also avoid interpolation. Both current
  [configuration documentation](https://vercel.com/docs/project-configuration/vercel-json#routes-vs-higher-level-properties)
  and the installed compiler support combining them with `headers`/`rewrites`. The local alternative
  compiles successfully, but changes the routing phase/order and adds another configuration mechanism.
  Keeping the existing high-level rewrite is the smaller correction.
- Consuming a named capture in the destination pathname would suppress query injection but would
  require a different Function routing/layout. Dynamic Function routes also introduce route
  parameters. Neither is needed for this correction.

Local compilation and loopback tests are not proof of the hosted CDN/Function runtime. After
separate Preview authorization, confirm the Function still sees the original `/api/v1/...` path,
no numeric or named capture query appears, and legitimate queries reach upstream unchanged.
Test no-filter and filtered files requests, Unicode/encoding/repeats/empty values, explicit
`path` rejection, direct Function rejection and SPA deep-link refresh. Account authentication
on hosted Preview remains unverified; a synthetic principal in the local service test is not
an authenticated account acceptance test.

For cancellation, correlate a unique safe `probe` marker with first browser bytes, browser abort
time, and the fixture's per-stream outcome/byte/timing record. Require upstream `peer_disconnect`
promptly after abort and well before the unchanged 55-second proxy timeout and 65-second fixture
deadline. Test a no-abort timeout control separately. A disconnect alone cannot distinguish a
browser abort from proxy timeout or Cloudflare connection termination. Fixture `completed` means
the response was flushed to its local transport, not that the browser received it; compare the
browser byte count. Larger initial chunks and bounded pulses reduce buffering uncertainty but
do not establish cancellation success. Production cancellation remains unverified until the
separately approved hosted test supplies this evidence.

## Local download integrity and account verification — Phase 7E

Conversion and saved-file gateways now fetch fresh authorized metadata through their existing
status/details GET endpoints before downloading. Every resource download supplies a positive
safe-integer `sizeBytes` to the shared transport; invalid/missing metadata fails closed. The
transport compares the decoded Blob size exactly before returning it to the UI. Partial, empty,
and oversized responses cannot reach object-URL/file-save creation or success feedback. Ukrainian
integrity feedback leaves manual retry available; it repeats only metadata/download GETs with
the existing credentials, never guest issuance or conversion submission. No new dependency or
backend HTTP contract is introduced. Generic transport callers without a resource metadata
contract retain their existing nonempty-Blob semantics; both application resource gateways
require validated metadata. The browser's current Axios timeout remains 30 seconds.

The expected count comes from application resource metadata, not HTTP Content-Length. Backend
processing persists output byte length, storage rejects nonpositive/unsafe sizes, and status,
file-details and download controllers expose the same stored size. Zero-byte converted results
are not supported by the existing contract. HTTP compression/transfer framing can make wire
length differ from decoded resource bytes. The local native-fetch gzip comparison confirms
that the proxy must not blindly forward compressed Content-Length/Content-Encoding; see the
[Undici discussion](https://github.com/nodejs/undici/issues/2514). The check uses Blob.size without
an extra full-buffer copy. It detects size mismatch, not same-length content corruption.

Proxy source and its 55-second deadline remain unchanged. Review of reader cancellation,
backpressure and listener/timer cleanup, plus local direct/core/Node-bridge comparisons, confirms
prompt local abort and body errors after headers on timeout. A status cannot be replaced after
headers are committed. These results do not identify which Vercel/Cloudflare hop translated the
Phase 7D failure into normal EOF, and do not establish production-path cancellation. Increasing
timeouts or forwarding an unverified length would not be a justified correction.

The isolated account suite invokes real controllers/validation, registration, password matching,
email-token issue/consumption, session regeneration, CSRF renewal, discovery, file authorization,
logout and replay rejection. It does not inject a principal. A synthetic encrypted-outbox email
adapter sends no email. PostgreSQL/transactions and Redis/Lua remain synthetic because the local
Docker engine was unavailable; actual database concurrency and Redis interoperability remain
unverified. Trusted-samples does not disable these auth endpoints in the inspected release source.

After separate hosted authorization, test complete/truncated/oversized HTTP 200 downloads and
missing/invalid metadata through the actual Axios/UI flows, including manual retry, no file save
on failure, and identity/gzip responses. Repeat cancellation first against a stable isolated
upstream without Quick Tunnel, then add intermediary hops independently with correlated IDs,
first-byte/abort/close times and a no-abort deadline control. Require a body failure or integrity
rejection instead of successful partial download. Real PostgreSQL/Redis account acceptance and
hosted account login/files/logout verification are still release gaps. No Phase 7E hosting or
production configuration change is authorized by this document.

## Subsequent deployment sequence

1. Review the exact files and checks; separately authorize commits/pushes and any resulting automatic preview builds. Record both immutable release commit IDs and retain prior API image, Vercel deployment ID and configuration securely.
2. Publish the frontend candidate as a preview, not as a blind merge of the old API branch into main. Complete isolated preview acceptance where capacity exists, or obtain explicit acceptance of the documented hosted-preview gap.
3. Configure distinct Preview and Production scopes appropriately. Prepare matching production API/Function credentials only after explicit approval. Avoid attaching the proxy secret to a shared secret group inherited by the worker.
4. Use a short maintenance window. Deploy the API candidate to the API service with mandatory authenticated mode. Preserve Vercel's Production branch `main`: merge only the reviewed frontend candidate through a separately approved PR and let its new Production deployment use Production configuration. Expect application requests from the old frontend to fail until the matching Function is live. Do not merge the API release branch into main or promote a Preview build carrying isolated-backend settings or preview secrets into Production.
5. On the fixed production hostname verify fresh-browser CSRF and guest bootstrap, both bundled sample directions, polling/downloads, Origin/CSRF failures, unauthenticated public/private requests, forged forwarded headers, rate limits and cookie attributes. Keep worker at `afd5f27`. Do not add a legacy unauthenticated fallback.

TLS still terminates at Northflank: the internal HTTP hop is not mTLS. The bearer secret rejects unauthorized callers but can be replayed if stolen; do not claim confidentiality against an internal on-path observer. Slow downloads can exceed the bounded Function deadline. Neither platform quotas nor per-IP limits guarantee zero cost or volumetric DoS protection.

## Rollback

Use the maintenance window to restore the previous API image `7dc0538` and its saved configuration together with the prior Vercel production deployment sourced from `ff39d6c`. Preserve the exact prior dynamic trusted-proxy setting securely for this contingency; do not broaden it. No worker rollback or database migration is required. Keep SESSION_SECRET, cookie names, Redis namespace and session data; do not flush Redis or clear user sessions. A full rollback restores the known intermittent ingress-IP cookie problem. Prefer continued maintenance if that behavior is unacceptable. Never restore only the frontend while leaving mandatory API authentication without its matching proxy.
