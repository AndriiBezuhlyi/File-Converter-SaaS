# Limited portfolio demo

## Status and scope

Prepared on 2026-11-30. Local Docker conversion and HTTP smoke tests pass under
0.2 CPU / 512 MiB per application container. **Public deployment remains blocked**
by runtime security qualification and external-provider verification. No cloud
resources, deployment, push, AppArmor activation, or implementation-plan Items
17–18 were performed. These are focused demo checks, not the full acceptance gate.

Set `FLUX_DEMO_MODE=true` in the API **and** worker process environment before
Node starts. Set `VITE_FLUX_DEMO_MODE=true` when building the frontend. Do not rely
on a Nest-loaded `.env` for this flag: policy and multipart limits are evaluated
at module import. Omitted/`false` preserves the full application; other nonempty
backend values fail startup. Do not share demo queues, database, bucket or cookies
with the full application. Restart both backend processes when changing mode.

Demo policy:

- Only actual JPEG → PNG and PNG → JPEG, regardless of filename extension.
- At most 2,000,000 input bytes and 4,000,000 decoded pixels, one upload at a time.
- Conversion consumer concurrency remains one; Sharp concurrency remains one.
- Other formats fail before archive parsing/decoding; worker checks the direction
  again, including inside the existing sandbox.
- Existing guest quota, ownership, authentication, one-hour temporary retention,
  retry/lease rules, downloads and cleanup remain active. Accounts still require
  the existing email verification. Demo mode does not create unlimited guests.
- Active-job UI polling is 3 seconds, stops on terminal states, and retains the
  existing error backoff. Durable dispatch reconciliation is 10 seconds instead
  of 2; direct queue submission remains immediate. Crash recovery may therefore
  take longer. No deletion or storage-integrity checks were removed.

The inactive `infra/compose.demo.yaml` overlay caps API/worker resources and reduces
their PostgreSQL pools to two connections each. It sets infrastructure health
cache/worker heartbeat intervals to 60 seconds, reducing repeated HeadBucket,
SMTP and Redis checks. Worker-probe freshness already derives from this interval.
Readiness can consequently lag a dependency failure by up to one minute. These
settings were not used for the measurements below (the measured heartbeat was
the existing 5 seconds). Base production Compose/Dockerfiles/security policies
and the full frontend build remain available unchanged.

## Security assessment

### Public trusted-sample portfolio mode

Set `FLUX_EXECUTION_MODE=trusted-samples` and `FLUX_DEMO_MODE=true` on both existing
API and worker services. This is a separate explicit mode: production `sandbox`
and UUID-allowlisted `private-demo` retain their existing behavior. No migration,
new dependency or new hosting resource is needed. Never mix worker modes in one queue.

The public visitor selects a bundled RGB gradient: `gradient-jpg` (JPG to PNG) or
`gradient-png` (PNG to JPG), both 96 x 64 pixels. Exact bytes and fixed SHA-256
hashes are embedded in `trusted-sample-data.ts`, compiled into both builds:

| ID           | SHA-256                                                            |
| ------------ | ------------------------------------------------------------------ |
| gradient-jpg | `268e9220a7a0cafe35b9b88494afaeb0e824aa9cea3b837ec2084f4a70a38ae5` |
| gradient-png | `daf612b6bda3f8749f8522f332cf88134fa9efa87730c27d7609d4ac1208d383` |

`POST /api/v1/conversions/samples` accepts only JSON
`{"sampleId":"gradient-jpg"}` or `{"sampleId":"gradient-png"}`. Unknown IDs,
URLs, paths and additional fields are rejected. Multipart is rejected without
Multer or native parsing. Regular `POST /conversions` is disabled for every
principal in this mode, including signed-in users and API keys. The sample
endpoint rejects API keys and reuses first-party guest/account Origin and CSRF
validation, rate limits, preflight, transactional guest reservations and ownership.
The existing guest quota remains one successful conversion per guest context;
this is not a permanent per-person abuse prevention guarantee.

The API selects and verifies server-owned bytes before metadata parsing and
stores them using the existing S3/PostgreSQL admission path. BullMQ carries only
the conversion ID. Before decoding, the worker independently checks exact source
hash, canonical sample filename and permitted direction against its bundled
manifest. The engine repeats the byte/direction check. No database field is needed
for sample identity: hash and canonical source metadata identify it. Modified or
stale non-sample jobs fail closed and use normal terminal cleanup. Status and
download remain protected by the owning guest/account credentials, with existing
temporary guest retention and expiry. Limits remain 2 MB / 4 MP.

Execution reuses the explicit credential-free child path with unchanged rlimits,
memory/CPU cgroup checks, deadlines, output cap and attempt cleanup. This mode
accepts `pids.max=max`, just as the trusted private-fixture exception does.
There is no filesystem/network sandbox or guaranteed PID/thread budget. A native
decoder defect can still compromise worker resources or exhaust processes before
cleanup; timeouts and memory limits do not replace PID isolation. Restricting the
decoder to fixed trusted bytes removes visitor-controlled image content, not all
native-code or public-service abuse risk. Production Bubblewrap gates are unchanged.

For deployment, rebuild both existing Dockerfiles from the same reviewed code,
set the two backend flags above, retain existing database/Redis/storage/SMTP
settings, resume the API and deploy the worker. Confirm Redis is running and both
services are ready. Keep the existing private DB/bucket and queue namespace.
On Vercel set `VITE_FLUX_DEMO_MODE=true`, `VITE_FLUX_TRUSTED_SAMPLES=true` and
`VITE_API_BASE_URL=/api/v1`, then rebuild. Root `vercel.json` retains the reserved
`api.example.invalid` rewrite placeholder: substitute only the actual Northflank
HTTPS API hostname, preserving `/api/:path*` before SPA fallback. Configure trusted
proxies only from verified ingress information. Before publishing, verify fresh
guest selection/conversion/download, quota, CSRF, foreign-owner download denial,
multipart rejection and ordinary-upload rejection through the public Vercel origin.

Local checks use `trusted-samples.spec.ts`, `trusted-samples-http.spec.ts`,
`test/trusted-samples-engine.linux.mjs` (Linux built worker, both backend mode flags)
and `test/trusted-samples-http.mjs` (local API on port 3000, origin port 5173,
existing disposable test dependencies and worker). The HTTP smoke exercises both
directions with separate guest contexts and validates actual downloaded image bytes.

### Controlled private execution without Bubblewrap

An explicitly approved private test may set the following runtime variables on
both the API and worker before Node starts:

```dotenv
FLUX_EXECUTION_MODE=private-demo
FLUX_DEMO_MODE=true
FLUX_PRIVATE_DEMO_USER_IDS=<comma-separated UUIDs of approved verified accounts>
```

Missing demo mode, an empty/malformed account allowlist, or an unknown execution
mode prevents startup. The default is `FLUX_EXECUTION_MODE=sandbox`; sandbox
failure never selects the private path automatically. Private mode rejects guest
and API-key conversion access, as well as sessions outside the UUID allowlist,
in the existing guard before multipart parsing. Existing session verification,
Origin, CSRF, rate limits and ownership checks still apply. The worker rejects
queued guest/unapproved-owner jobs before reading S3 and uses existing terminal
failure and input cleanup handling. Use a dedicated demo queue/database/bucket,
and only operator-owned JPG/PNG fixtures. Do not mix workers in different modes.

The private path reuses the Sharp entrypoint in a separate Linux subprocess with
an explicit non-secret environment, per-attempt temporary directory, existing
rlimits, cgroup checks, deadlines and output cap. Input remains 2 MB / 4 MP;
Sharp cache is disabled, concurrency is one, and its decode/format checks remain.
Normal attempt cleanup also removes private child files on success/failure.
Existing PostgreSQL, Redis/BullMQ, S3 and SMTP integrations are unchanged.

This child has no Bubblewrap filesystem or network isolation and is not qualified
for untrusted public uploads. A native decoder exploit could access the worker
filesystem, network or parent-process secrets despite the empty child environment.
Only explicitly trusted accounts may submit files. Keep the API private until
the new guard and mode are active on both workloads; do not expose an older API.
The existing production release gate remains blocked and unchanged.

Northflank deployment uses the existing runtime Dockerfiles and commands. Keep
one instance, 0.2 CPU / 512 MiB and a writable private temporary directory. The
engine still requires readable cgroup v2 limits: `memory.max <=1073741824` and
positive CPU quota no greater than one CPU. Only explicit `private-demo` accepts
`pids.max=max`; finite PID limits must still be at most 128. Production Bubblewrap
continues to require finite `pids.max <=128`, with no automatic fallback.

With `pids.max=max`, private-demo has no enforced process-tree PID/thread budget.
A decoder defect or compromised child could exhaust processes/threads and deny
service to the worker or other workloads before cleanup. Memory/CPU limits,
Sharp concurrency and timeouts do not replace a PID limit or eliminate this risk.
This exception is accepted only for operator-owned, trusted JPG/PNG test fixtures
submitted by verified allowlisted accounts. Allowlisting does not establish file
trust automatically; operators must not submit third-party or untrusted files.

Root `vercel.json` is prepared from `infra/vercel.portfolio.example.json` with
reserved placeholder `api.example.invalid`. Replace it with the actual Northflank
HTTPS hostname before deploying; the placeholder is not a live API address. Keep the existing
`/api/:path*` to `https://<API-host>/api/:path*` rewrite before SPA fallback and
the `no-store` header. Build with `VITE_API_BASE_URL=/api/v1` and
`VITE_FLUX_DEMO_MODE=true`. Set backend `APP_ORIGIN` to
`https://flux-converter-six.vercel.app`; preserve Secure cookies and CSRF.
Configure `AUTH_TRUSTED_PROXIES` only from verified ingress IPs/CIDRs. Do not use
trust-all or expose credentials as `VITE_*` values. End-to-end testing must verify
approved account login, CSRF, both conversions/downloads, and 403 rejection of
guest/non-allowlisted/API-key uploads before enabling the private demo.

The remaining assessment below describes the production Bubblewrap path.

Bubblewrap, `--unshare-all`, empty inherited environment, namespace-local proc/dev,
bounded tmpfs, no network in the attempt, subprocess deadlines/rlimits and cgroup
checks remain enabled. Only the non-secret demo flag is added to the sandbox's
explicit environment allowlist. Seccomp, zero outer capabilities, NoNewPrivs,
read-only rootfs and PID limits were used in local Docker tests.

Existing JPEG/PNG admission reads metadata using native Sharp in the API process;
this existing path is not a Bubblewrap-isolated decoder. Demo mode bounds its
bytes/pixels and concurrent uploads, but does not eliminate native-parser risk.
The worker performs the real conversion in Bubblewrap. Moving API image admission
to a different isolation architecture requires separate review and approval.

Docker Desktop reported only `seccomp` and `cgroupns`, with no enforcing AppArmor.
These tests **cannot** satisfy the unchanged [sandbox release gate](../infra/ci-sandbox-review/README.md).
Review-only S1 profiles were not activated. The gate currently qualifies 1 CPU /
1 GiB and requires approved native execution: demo cgroup limits also require
production-representative evidence accepted by that process. Do not alter the
gate or set approval variables just to obtain a passing receipt.

Northflank Dockerfile settings do not automatically apply Compose `security_opt`,
tmpfs, PID limits or read-only rootfs. Obtain proof for the actual Sandbox tier:
enforcing approved AppArmor profiles, custom seccomp, non-root UID, zero
capabilities, NoNewPrivs, unprivileged user/PID/network/mount namespaces, required
proc mounts, bounded writable tmpfs and cgroup access. If any mandatory control
cannot be configured, this deployment is blocked. Do not use privileged mode,
unconfined profiles, a no-sandbox fallback or merge worker/API to work around it.

## Actual local evidence

Environment: Linux amd64 Docker Desktop on Windows; current host-compiled
API/worker `dist` mounted read-only into existing `flux-readiness-api:local` and
`flux-readiness-worker:local` runtime images. These are **not fresh release image
builds**. Disposable PostgreSQL 18, Redis 8 (local private network), MinIO and
Mailpit provided dependencies. Seven existing migrations applied successfully to
the new disposable database. Prisma emitted an OpenSSL detection warning, but
migrations completed. Cloud TLS/provider behavior was not tested.

Both application containers had `NanoCpus=200000000`, `Memory=536870912`, swap
disabled, 128 PIDs, 256 MiB `/tmp`, default image user, `--init`, read-only rootfs,
all capabilities dropped, NoNewPrivs and `infra/security/worker-seccomp.json`.
This emulates the requested hard caps; it cannot emulate shared-host contention.

| Check                                        | Observed result                                                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| API bootstrap/HTTP checks                    | Started; cgroup peak after smoke 186,241,024 bytes (177.6 MiB)                                                     |
| Worker bootstrap/HTTP checks                 | Started; cgroup peak after smoke 228,286,464 bytes (217.7 MiB)                                                     |
| API / worker idle Docker CPU sample          | 0.02% / 0.36% of one CPU; instantaneous samples, not monthly averages                                              |
| API / worker Docker memory sample            | 133.1 / 131.3 MiB; Docker working-set accounting differs from cgroup peak                                          |
| 4 MP solid JPG → PNG engine, first run       | PASS, 2.100 s                                                                                                      |
| 4 MP solid PNG → JPG engine, first run       | PASS, 1.895 s                                                                                                      |
| Corrupt PNG engine, first run                | PASS: conversion rejected, 1.189 s                                                                                 |
| First engine suite cgroup peak               | 97,222,656 bytes (92.7 MiB), no OOM                                                                                |
| Expanded engine suite                        | 4/4 PASS; peak 141,815,808 bytes (135.2 MiB), no OOM                                                               |
| High-entropy 4 MP JPEG → PNG                 | PASS, 4.789 s; 700,065 input bytes, 11,466,713 output bytes                                                        |
| Expanded suite CPU                           | 3.002363 CPU seconds over 14.298 s wall time; cpu.max `20000 100000`; 147 throttled periods                        |
| HTTP JPG → PNG                               | PASS; queued → processing → completed; download validated 2000×2000 PNG; 2.997 s including polling/download        |
| HTTP PNG → JPG                               | PASS; queued → processing → completed; download validated 2000×2000 JPEG; 3.518 s including polling/download       |
| HTTP disabled target / corrupt input / >2 MB | 422 / 422 / 413 in both direction sessions, followed by successful conversion                                      |
| Unauthenticated result download              | 401 in both sessions                                                                                               |
| Backend unit suites                          | 17 suites, 116 tests PASS                                                                                          |
| Frontend selection suites                    | 2 suites, 3 tests PASS, demo and full defaults                                                                     |
| Backend/web typecheck; backend build         | PASS                                                                                                               |
| Demo frontend production build               | PASS; existing >500 kB chunk warning remains                                                                       |
| Chrome browser                               | Real JPEG selected, PNG-only target, conversion completed, download clicked; no console errors in isolated context |

Chrome's filesystem upload/screenshot save was denied by its workspace allowlist.
The browser fixture was generated directly using Canvas (6,714-byte JPEG), with
no filesystem access workaround. DOM/network verified real `202`, status `200`
and download `200`. The initial non-isolated tab had stale guest credentials;
an isolated context correctly established its own guest session. No auth controls
were changed to bypass this. Browser tests do not establish cloud proxy behavior.

An additional HTTP run accepted a truncated JPEG (`202`), reached `failed`, and
denied downloading a result. The next valid submission with the same guest
succeeded, verifying release of the failed job's trial reservation. Both valid
directions passed again (2.486 s / 2.316 s including polling/download).

CPU samples and small synthetic fixtures do not prove sustained concurrency,
worst-case codec memory, native AppArmor compatibility or platform availability.
No paid compute is needed for the observed workload; this is not a guarantee for
all allowed inputs. The 60-second engine deadline and 45-second Sharp deadline
remain unchanged.

## Free dependency candidates and blockers

| Component              | Configuration and assessment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Northflank             | Two separate services, one instance each, requested 0.2 shared CPU / 512 MiB; sole addon PostgreSQL. [Sandbox pricing](https://northflank.com/pricing) lists two services/one database and limited compute. Verify the account's exact entitlement and all security controls before approval.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Redis/BullMQ           | [Aiven Valkey Free](https://aiven.io/docs/products/valkey/concepts/valkey-free-tier) is the preferred candidate: single node, 1 GB RAM, 50% maxmemory, backups, no card or time limit. Its [default is noeviction and persistence uses snapshots](https://aiven.io/docs/products/valkey/concepts/memory-usage). Use only password-authenticated `rediss://` with certificate verification, persistence enabled, an isolated namespace and the real node-redis/BullMQ 6 clients. Provisioning, region availability, TLS trust chain, commands, connection count and restart recovery remain unverified. Snapshot loss implications must be accepted; PostgreSQL remains the durable job authority. No dependency/client change has been introduced. |
| Rejected Redis choices | [Redis Cloud Free lacks TLS](https://redis.io/docs/latest/operate/rc/security/database-security/tls-ssl/), so do not expose credentials over public plaintext. [Upstash Free](https://upstash.com/pricing/redis) has 500K commands/month; [BullMQ polls even when idle](https://upstash.com/docs/redis/integrations/bullmq). Two live consumers plus health/session operations require measured budgeting; it is not established as a viable always-on free configuration. No paid Fixed plan is proposed.                                                                                                                                                                                                                                         |
| Private S3 storage     | Existing adapter remains unchanged. [Backblaze B2 caps](https://www.backblaze.com/docs/cloud-storage-data-caps-and-alerts) are a candidate for bounded-cost S3: enforce zero paid allowance for storage/download/Class A/B/C, no Class D features, private bucket and scoped application key; validate all adapter operations and cap behavior before use. Account eligibility, free allowances and zero-billing enforcement remain blockers. Versioned hidden/deleted objects need provider lifecycle handling.                                                                                                                                                                                                                                   |
| R2 alternative         | [R2 Standard free usage](https://developers.cloudflare.com/r2/pricing/) includes 10 GB-month, 1M Class A and 10M Class B; excess is billed. Free allowance is not a guaranteed zero-cost cap. Do not enable a metered account without explicit cost-policy approval.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| SMTP/auth              | Keep SMTP and email verification; do not use Mailpit publicly or log verification links. [Brevo Free](https://help.brevo.com/hc/en-us/articles/208589409-About-Brevo-s-pricing-plans) provides 300 emails/day; confirm account activation, verified sender/domain and SMTP access. Existing Nodemailer adapter uses STARTTLS on 587 with `SMTP_REQUIRE_TLS=true`. No OAuth/paid auth service is required.                                                                                                                                                                                                                                                                                                                                          |
| Vercel                 | [Hobby](https://vercel.com/docs/plans/hobby) permits personal non-commercial use. Use the existing SPA/proxy example, no Pro trial or paid extras.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Thus a plausible free topology exists without changing processing architecture,
but no fully qualified, guaranteed-zero-cost public stack has been established.
Do not treat candidate providers as configured or approved resources.

## Exact intended Northflank settings (conditional, do not deploy yet)

1. Resolve the security/cost/provider blockers above and obtain deployment approval.
   Pin reviewed commit and immutable built image IDs. Build using repository root
   context and existing `infra/docker/api.Dockerfile` / `worker.Dockerfile`, runtime
   target. Keep LibreOffice installed: worker startup still checks all engines;
   removing it requires a separately reviewed image/startup change.
2. Create two services, one instance each, 0.2 CPU / 512 MiB, autoscaling off.
   API command: `node dist/api/entrypoints/api.main.js`; port 3000 HTTP with public
   HTTPS ingress. Worker command: `node dist/worker/entrypoints/worker.main.js`;
   no public port. Working directory `/app/apps/backend`, image non-root user.
   Configure the mandatory controls above on the platform explicitly; do not
   assume the Compose overlay configures Northflank.
3. Use a single private PostgreSQL addon, dedicated demo DB/user, provider TLS
   requirements and exact private connection URI. Use the existing migrate target
   once with only the target DB credential, before application rollout. No schema
   changes are added by demo mode. Keep backups appropriate for disposable data.
4. Inject all required secret/config names from `.env.production.example` into a
   private secret group. Do not upload `.env` to Vercel or copy secrets into images.
   Add these shared process overrides:

   ```dotenv
   NODE_ENV=production
   FLUX_DEMO_MODE=true
   DATABASE_POOL_MAX=2
   DATABASE_STATEMENT_TIMEOUT_MS=10000
   REDIS_NAMESPACE=flux_portfolio_demo
   HEALTH_CHECK_INTERVAL_MS=60000
   INFRA_TIMEOUT_MS=5000
   SHUTDOWN_TIMEOUT_MS=20000
   WORKER_TEMP_DIR=/tmp/converter
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_REQUIRE_TLS=true
   ```

   API additionally: `API_HOST=0.0.0.0`, `API_PORT=3000`.
   Required private values: `DATABASE_URL`, authenticated TLS `REDIS_URL`, private
   S3 endpoint/region/bucket/access credentials, SMTP host/from/user/password,
   independent random 64-hex `SESSION_SECRET` and `NOTIFICATION_ENCRYPTION_KEY`.
   `APP_ORIGIN` must be the exact stable Vercel HTTPS origin, no path/trailing slash.
   `AUTH_TRUSTED_PROXIES` must contain only verified Vercel/Northflank ingress
   addresses/CIDRs. Do not use `0.0.0.0/0`, disable Secure cookies, permit arbitrary
   origins or disable certificate checks. Verify the proxy chain rather than
   guessing these platform-specific values.

5. API readiness: HTTP `/api/v1/health/ready`, 10 s interval, 8 s timeout, 3 failures,
   startup allowance 120 s. Liveness `/api/v1/health/live`, 10 s/3 s/3 failures.
   Worker command probe: `node dist/worker/infrastructure/health/worker-probe.js`,
   10 s/3 s/3 failures, 120 s startup allowance. Ensure graceful stop >=30 s.
6. Require the existing native release gate and production-equivalent demo-cap
   evidence before exposing any untrusted public uploads. Obtain approval before
   any needed gate/policy change; a passing Desktop smoke is insufficient.

## Exact intended Vercel settings (after separate approval)

Use repository root, Node 24, framework Other. Existing
`infra/vercel.portfolio.example.json` supplies the exact pinned-npm install
command, frontend build command, `apps/web/dist` output, no-store API headers and
SPA fallback. After approval, make that file the active Vercel configuration and
replace only the placeholder API destination with the approved Northflank HTTPS
origin. Preserve `/api/:path*` before the SPA rewrite.

Set Production-only public variables `VITE_FLUX_DEMO_MODE=true` and
`VITE_API_BASE_URL=/api/v1`. Build command remains the example's
`npm run build --workspace=@converter/web` through its pinned npm executable.
No backend secrets belong in `VITE_*`. Do not point arbitrary Preview deployments
at the production demo backend: its fixed Origin/CSRF policy deliberately rejects
them. Verify forwarded headers, Secure host cookies, multipart ingress and real
download through the approved public proxy before opening the demo.

## Local reproduction

Build backend normally, inject the demo flag before process start and use a
dedicated disposable dependency project. `apps/backend/test/demo-http.mjs` is
hardcoded to localhost and synthetic data; it exercises both directions, failed
admission, terminal tracking, real downloads and unauthenticated denial:

```bash
npm run build --workspace=@converter/backend
node apps/backend/test/demo-http.mjs
```

The HTTP test requires both local demo processes and the existing dependencies,
with `APP_ORIGIN=http://127.0.0.1:5173`. Each direction uses a separate synthetic
guest credential; credentials are held in memory and never printed.

Build a current worker image, then run the focused engine suite (Linux shell;
resource flags are mandatory, no sandbox fallback):

```bash
docker build -f infra/docker/worker.Dockerfile -t flux-demo-worker:local .
docker run --rm --init --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --security-opt seccomp=infra/security/worker-seccomp.json \
  --cpus 0.2 --memory 512m --memory-swap 512m --pids-limit 128 \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m,mode=1777 \
  -e FLUX_DEMO_MODE=true \
  --mount "type=bind,source=$PWD/apps/backend/test/demo-engine.linux.mjs,target=/app/apps/backend/test/demo-engine.linux.mjs,readonly" \
  flux-demo-worker:local node --test test/demo-engine.linux.mjs
```

The suite prints cgroup peak/OOM/CPU statistics without credentials. For the
running API/worker inspect `HostConfig.Memory`, `HostConfig.NanoCpus` and
`State.OOMKilled`; sample `docker stats --no-stream`, and read `memory.peak`,
`memory.current`, `memory.events`, `cpu.max`, `cpu.stat` from their cgroup v2
directories. Distinguish idle samples, lifetime CPU and per-attempt timings.

No security receipt is generated by either test. Stop/remove only task-owned
containers after checks; never reuse production credentials or remove shared
volumes. Remaining approval boundaries: native profile activation/execution,
provider resources, any security architecture/gate change, public deployment,
push and implementation-plan Items 17–18.

Final verification also passed targeted ESLint, Compose overlay rendering and
the existing security regressions (3 passed, 1 POSIX-only test skipped on Windows).
The first sandboxed Node test-runner attempt hit `spawn EPERM`; the same security
command passed after permitted local process execution. No checks were weakened.

Task-owned API, worker, engine and dependency containers/network were stopped and
removed. Vite was stopped. Three disposable dependency volumes named
`flux-demo-resource_*` remain with synthetic test data; `.cache/tasks/limited-demo/`
retains synthetic fixtures. The ignored sanitized report is
`reports/conversion-tests/conversion-test-2026-11-30-213500.md`. No worktree was
created. Implementation is on branch `demo/limited-portfolio`; no integration
into the previous branch or push has been performed.
