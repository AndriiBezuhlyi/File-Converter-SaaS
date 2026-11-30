# Private Northflank sandbox compatibility probe

Preparation only. No deployment, resource creation, registry push, host policy
activation or implementation-plan Items 17–18 is authorized by these files.
Production Dockerfiles, profiles and the release gate are unchanged.

The probe is a finite Node entrypoint derived separately from each existing
runtime. It never imports Nest bootstrap, connects to application infrastructure,
opens a listener, decodes files or accepts uploads. Its only input is a generated
ASCII sentinel. It calls the production `sandboxArguments` builder with a trusted
inline diagnostic instead of the conversion program. This checks namespace setup
and restrictions without processing untrusted files. It does not test conversion
correctness, resource performance, peer-attempt races or full engine deadlines.

## Build locally

From a reviewed checkout, with repository root as Docker build context:

```bash
docker build -f infra/docker/api.Dockerfile --target runtime -t flux-probe-api-runtime:local .
docker build -f infra/docker/worker.Dockerfile --target runtime -t flux-probe-worker-runtime:local .
docker build -f infra/northflank-probe/Dockerfile --build-arg RUNTIME_IMAGE=flux-probe-api-runtime:local -t flux-security-probe-api:local .
docker build -f infra/northflank-probe/Dockerfile --build-arg RUNTIME_IMAGE=flux-probe-worker-runtime:local -t flux-security-probe-worker:local .
```

Retain commit, architecture, Docker version and immutable runtime/probe image IDs
using `docker image inspect --format '{{.Id}} {{.Architecture}}' IMAGE`. For an
approved registry build, replace `RUNTIME_IMAGE` with its exact reviewed digest.
The probe Dockerfile sets `USER node`, `/app/apps/backend`, and
`ENTRYPOINT ["node", "security-probe.mjs"]`; it runs no application CMD. Derived
API images can inherit EXPOSE metadata, but the probe never listens. Do not
configure any platform port, domain, proxy, tunnel or HTTP health check.

Local diagnostic invocation, once per role (replace both worker values with api):

```bash
docker run --rm --init --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --security-opt seccomp=infra/security/worker-seccomp.json \
  --cpus 0.2 --memory 512m --memory-swap 512m --pids-limit 128 \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m,mode=1777 \
  -e SANDBOX_ROLE=worker -e FLUX_DEMO_MODE=true flux-security-probe-worker:local
```

Do not add an AppArmor option unless the exact role policy is already loaded
under separately approved native activation. Do not load policies, change sysctls,
use privileged mode, add capabilities or disable seccomp to make the probe pass.
This diagnostic may run with platform defaults to report missing controls; that
does not authorize those defaults for production.

After building both images, run the focused local regression checks from the
repository root: `node --test infra/northflank-probe/local.test.mjs`. They use
local images only (`--pull=never`), no published ports and no network. They
verify both roles return BLOCKED rather than a release success, reject a writable
root, and detect nested-sandbox failure under the local Docker default seccomp.
The last result is host/runtime-specific, not a claim about Northflank defaults.

## Northflank setup, only after explicit approval

Use a **manual job**, not an always-running service. Run API and worker probes
sequentially; no databases, Redis, storage, SMTP or application secret groups.
The [manual-job API](https://northflank.com/docs/v1/api/project/jobs/create-manual-job)
documents `backoffLimit`, `activeDeadlineSeconds`, `runtimeEnvironment` and
`deployment.external`. [External images](https://northflank.com/docs/v1/application/run/run-an-image-from-a-container-registry)
can be used as manual-job sources. These docs were checked through Context7.

1. First obtain approval for the exact project, one-off runs, registry publication
   if required, and zero-cost account entitlement. No paid plan/trial, compute
   upgrade or automatic billing. If free job execution cannot be confirmed, stop.
2. Use prebuilt reviewed images by registry digest. Registry credentials, if
   required, are pull-only platform credentials, never runtime environment.
   No cloud build is needed. Alternatively, approved Northflank builds use
   Dockerfile `infra/northflank-probe/Dockerfile`, root context, and
   `RUNTIME_IMAGE=<approved accessible runtime digest>`; approve any build cost
   separately. Do not substitute an unrelated minimal Linux image.
3. Configure the inactive `manual-job.example.json`: replace image placeholder,
   use `nf-compute-20` **only if the account confirms 0.2 CPU / 512 MiB within its
   free allowance**. Exactly one run at a time; retries zero; deadline 60 seconds;
   run-on-source-change never. No cron, autoscaling, ports, domain, public
   endpoint, health checks, volumes, runtime files, addons or linked secrets.
4. Keep default image command/entrypoint. Runtime env is only
   `SANDBOX_ROLE=worker` (then `api` for the other image), `FLUX_DEMO_MODE=true`.
   The job exits intentionally; do not add a keepalive or restart loop.
5. Ask Northflank for its **Sandbox-specific** controls: UID 1000, all capability
   sets zero, NoNewPrivs, read-only rootfs, bounded `/tmp` tmpfs (256 MiB), PID cap
   <=128, no swap, custom seccomp and role-specific enforcing AppArmor. Configure
   only supported controls through approved platform/operator settings. The
   example JSON intentionally invents no unsupported `securityContext` fields.
   Dockerfiles cannot apply these host controls. If controls are unavailable,
   retain the resulting FAIL/BLOCKED evidence; do not broaden permissions.
6. Manually run once, save sanitized JSON lines, exit code, job revision, image
   digest, architecture and effective platform configuration. Repeat for API.
   A failed status is expected for exit 1/2: do not auto-retry. No environment
   dumps, raw proc/mount inventories, credentials or user files belong in evidence.
7. Stop any timed-out run, preserve logs/config evidence, then remove only the
   separately approved disposable jobs. Do not delete shared project resources.

## Reading evidence

| Control               | PASS                                                                                                                                                                                | FAIL / BLOCKED                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| UID/capabilities/NNP  | UID 1000, five capability sets zero, NoNewPrivs=1                                                                                                                                   | FAIL on mismatch                                                               |
| Seccomp               | Seccomp=2 in outer and inner process                                                                                                                                                | FAIL if absent; exact loaded filter remains BLOCKED                            |
| Cgroups               | v2 files show 512 MiB, 0.2 CPU, finite <=128 PIDs, zero swap                                                                                                                        | FAIL if inaccessible, unlimited or mismatched; no resource benchmarking        |
| Root/tmpfs            | Root mount ro; /tmp tmpfs <=256 MiB                                                                                                                                                 | FAIL on missing/unbounded controls                                             |
| Bubblewrap            | 0.8.0, trusted nested script completes through production arguments                                                                                                                 | FAIL on setup/timeout/proc mount/namespace errors                              |
| Nested isolation      | Changed user/mount/PID/net/IPC/UTS identities, single UID mapping, procfs, empty external IPv4 routes, hidden orchestrator paths/environment, denied writes, bounded writable /work | FAIL if any assertion fails; no arbitrary-host network request is made         |
| AppArmor label        | Exact flux-api-s1 / flux-worker-s1 enforcing label                                                                                                                                  | BLOCKED if absent/different/unreadable; label alone never attests policy bytes |
| Host policy/isolation | Requires independent host/operator evidence                                                                                                                                         | Always BLOCKED from inside the container                                       |

Output is JSONL, with one row per check. `nested-sandbox` is a conjunction: PASS
means every listed assertion passed; FAIL does not identify a kernel/LSM cause.
Raw child stderr is deliberately not logged. An operator can correlate the exact
run with restricted kernel audit records; do not infer AppArmor versus seccomp
denial from a failed Bubblewrap launch alone.

A failed child launch emits only a fixed procfs/namespace/general failure
category, exit status and timeout flag, never raw stderr. The nested script also
checks that an arbitrary bounded tmpfs mount is denied after setup.

Exit **1** means at least one required control failed. Exit **2** means observable
checks passed but qualification is BLOCKED. The probe never emits an overall
PASS, exit 0 or a release receipt. Missing/mismatched AppArmor labels are BLOCKED
because a managed container cannot attest the loaded policy identity and bytes.

## Public-demo decision

Reject this hosting configuration if Northflank confirms a mandatory isolation
control unavailable or refuses the required production settings. Keep it blocked
when settings or evidence cannot be verified. Successful nested Bubblewrap alone
is insufficient. Provider documentation/support must establish host policy bytes,
enforcement, system-path protections, userns restrictions, host namespace
separation and production-equivalent runtime settings; container Seccomp=2 cannot
identify the loaded filter or rule out weaker additional policy settings.

The unchanged release gate additionally requires approved native ARM64 execution,
host AppArmor ABI/parser checks, source/compiled/exported-policy matching, audit
evidence, original tests and receipt binding to exact images/commit. Its current
1 CPU/1 GiB qualification also does not qualify 0.2 CPU/512 MiB automatically.
Any proposal to revise that gate or security architecture requires separate
explicit approval. The existing unsandboxed API JPEG/PNG metadata path remains
unchanged and is not qualified by this nested-sandbox probe.

Only consider public-demo approval after both roles have acceptable runtime
evidence and the unchanged release process is satisfied or a concrete reviewed
change is separately authorized. Items 17–18 remain pending. No public deployment
or cloud execution has been performed by preparing these artifacts.

## Local validation, 2026-11-30

Fresh API and worker runtime builds from the unchanged production Dockerfiles
completed on local Linux amd64 Docker Desktop, followed by both derived probe
builds. `node --test infra/northflank-probe/local.test.mjs`: **5/5 passed**.
For both roles all observable required controls passed, including nested proc/dev
read-only mounts and denied arbitrary mount; final verdict BLOCKED / exit 2.
Writable-root negative case returned FAIL / exit 1. Local Docker default seccomp
negative case returned nested-sandbox FAIL / exit 1. No policy was loaded or
modified. No benchmark or conversion test was run.

Syntax validation, targeted ESLint, Prettier and `git diff --check` passed.
Existing runtime builds emitted Prisma OpenSSL-detection and npm package/script
warnings; no dependency or build-policy changes were made to suppress them.
Production sandbox profiles and release-gate files have no task changes.
Test containers used `--rm`; local runtime/probe images and Docker build cache
are retained. No worktrees were created. Branch: `security/northflank-probe`;
no merge into `demo/limited-portfolio`, registry push or cloud resources.
