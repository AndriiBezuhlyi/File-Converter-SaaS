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

## Manual GHCR publication workflow (prepared, not executed)

`.github/workflows/publish-security-probes.yml` replaces the local PAT/login
approach. It has only `workflow_dispatch`, no push/PR/schedule trigger. Source is
fixed to `359e54497d60fea721e4376ca3abd6454e3038d9`; the separate `workflow_sha`
input must equal the reviewed dispatched workflow commit. Both images are built
from an archive of that source using unchanged production/probe Dockerfiles,
with Linux amd64, source/revision labels and maximum BuildKit provenance.
Only the two final probe images can be published; runtime base images stay local.
The workflow never runs conversions, changes AppArmor, invokes the release gate
or deploys. Items 17–18 remain pending.

Publication uses the built-in `GITHUB_TOKEN`, with only `contents: read` and
`packages: write`. Checkout credentials are not persisted. No PAT, repository
secret, `docker login` or credential store is needed. A task-local helper passes
the ephemeral token to Docker over its credential-helper pipe. Its config and
executable contain no token; token-bearing output goes to Docker's private pipe,
not the workflow log. Only the preflight/publication steps receive the token in
their environment, after the source context has been archived separately.

By default, before either push, package REST lookups must return HTTP 200 and
visibility `private` for BOTH packages. The separate `approve_first_publication`
input defaults false and enables only the narrowly scoped bootstrap described
below. Public visibility, HTTP 403/429/5xx or ambiguous registry responses stop
without pushing. Existing
commit tags also stop; they are never intentionally overwritten. Visibility/tag
checks repeat at publication, and visibility/digest checks repeat after each
push. GHCR tags are not registry-enforced immutable: the workflow refuses reuse
and serializes its runs, but cannot prevent another administrator racing it.
Use the recorded digest references, not mutable tags, for Northflank.

The image audit checks Linux/amd64, user, entrypoint, working directory, no app
CMD, allowed environment names, revision/source labels, local build digest,
history, every exported layer (including deleted files), exact probe/seccomp
hashes against archived source, and subject-bound BuildKit SLSA statements.
Known public AWS documentation examples and five previously fingerprinted GnuTLS
self-test keys are allowed only at their specific dependency paths; npm's builtin
`.npmrc` may contain comments only. Unrecognized credential markers or sensitive
paths block publication without printing their contents. This is a bounded
credential-pattern/source-integrity check, not a proof that every possible
secret encoding is detectable. Provenance is BuildKit evidence, not a signed
GitHub artifact attestation or the sandbox release receipt.

### Required GitHub configuration and approval boundaries

1. Review the workflow/scripts update, then obtain separate explicit approvals
   for the probe-branch push, the registration-only main push, and dispatch.
   The earlier workflow commit was pushed with approval; these bootstrap changes
   have not been pushed or run. Existing CI can run on an approved push, but
   this publication workflow cannot publish automatically.
2. The repository must remain public for the workflow's free-hosted-runner guard;
   packages must remain PRIVATE. Confirm account entitlement without enabling a
   paid plan. The runner is Ubuntu 24.04 with a 40-minute job limit. The official
   pinned setup-docker action enables the containerd image store only on this
   disposable runner so loaded attestations survive inspection and push.
3. Configure the `ghcr-probe-publication` environment with a required reviewer,
   restrict it to `security/northflank-probe`, and provide no environment secrets.
   Restrict package write/admin access to the intended owner and repository.
   Grant this repository Actions **write** access to each existing private
   `flux-security-probe-api` and `flux-security-probe-worker` package. Package
   linking alone is not always sufficient. No Northflank pull credential is
   created or exposed by the workflow.
4. **First-publication approval:** `approve_first_publication=true` separately
   approves creating ONLY the two fixed package names in personal account
   `AndriiBezuhlyi` (verified numeric owner ID 245422656, type User). The
   authenticated REST lookups must return 404, followed by authenticated registry
   tag HEAD 404. Anonymous REST metadata may return 401 (authentication required)
   or 404; neither establishes absence or privacy. Other anonymous responses block.
   A 404 may mean inaccessible, not absent: it is not sufficient by itself to
   establish absence. Registry credentials are exchanged for a scoped Bearer token
   before HEAD; subsequent 401/403 responses never count as tag absence. An initial
   anonymous Registry 401 challenge is distinct from a GitHub REST API 401 and
   does not establish package privacy.
   An existing 200 response must still be private. No broad PAT or visibility
   mutation is permitted. Initial creation relies on GitHub's documented
   [private default for personal packages](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility#configuring-visibility-of-packages-for-your-personal-account),
   not the public repository's visibility. Immediately after each push, require
   authenticated visibility `private`, unavailable anonymous REST metadata for bootstrap,
   and the exact remote digest before attempting the other image. If any check
   fails, stop and request review; never continue, expose pull credentials or
   automatically change/delete a package. This intentionally cannot protect
   against an independent administrator changing visibility concurrently or a
   future change in GitHub's documented default. Re-confirm that default before
   approving bootstrap. Existing inaccessible packages still require Actions
   access configuration; the bootstrap input is not a permission fallback.
5. **Registration-only main change:** a separate branch `ci/register-ghcr-probes`
   based on remote main `ea887779664210d2ca74b1f49d44de67d713d962` contains ONLY
   `.github/workflows/publish-security-probes.yml`. The stub declares the same
   three dispatch inputs, has `permissions: {}`, performs no checkout/build/push,
   and always exits 1 with an instruction to select the probe branch. Main needs
   neither probe code nor helper scripts. Publishing still executes the reviewed
   implementation on `security/northflank-probe`. Obtain explicit approval before
   a main push; if main has advanced or branch protection requires a PR, stop and
   prepare a new reviewed registration change without force or merging the probe
   branch. There is no automatic forwarding or push-trigger publication.

   Prepared registration commit: `367afb2ba85c45c2d76e195f7617ebf20f427923`.
   Review its one-file diff with `git show 367afb2`. After separately approved
   pushes only (neither command has been executed):

   ```bash
   git push origin refs/heads/ci/register-ghcr-probes:refs/heads/main
   git push origin refs/heads/security/northflank-probe:refs/heads/security/northflank-probe
   ```

   First re-check remote main still equals the recorded parent SHA. These are
   ordinary non-force pushes; do not override branch protection or integrate the
   full probe branch into main. The registration worktree is retained at sibling
   `Converter-ghcr-registration` with unique unintegrated work.

6. Once prerequisites and approvals exist, select this workflow in Actions,
   choose `security/northflank-probe`, supply its full reviewed workflow SHA and
   set `approve_publication=true`, and separately approve first publication only
   when needed. CLI equivalent for the approved bootstrap, **not executed here**:

   ```bash
   gh workflow run publish-security-probes.yml \
     --repo AndriiBezuhlyi/File-Converter-SaaS \
     --ref security/northflank-probe \
     -f workflow_sha=<full-reviewed-workflow-commit> \
     -f approve_publication=true \
     -f approve_first_publication=true
   ```

   Only the owner may dispatch; reruns are rejected. The workflow re-checks
   source/workflow commits and performs no registry writes until both image
   audits pass. Do not put credentials in any input.

7. Download the sanitized seven-day evidence artifact and read the job summary.
   `audit.json` and the two build metadata files record local digests/provenance;
   `published.json` records actual GHCR `Docker-Content-Digest` references and
   verified private visibility. No image archives or token/config files are
   uploaded as artifacts. If the second push fails, the first private image may
   already exist: retain partial evidence and request a reviewed recovery action;
   do not delete, overwrite or retry automatically.

Local validation command: `node --test --test-isolation=none
scripts/ghcr-probes/publication.test.mjs`. Also run targeted ESLint, Prettier and
actionlint. No network authentication/publication is performed by these tests.
Actual GitHub environment gates, token permissions, package REST access and the
remote digests can only be verified during a separately approved Actions run.

### Environment availability and observed configuration

Read-only GitHub REST inspection on 2026-11-30 confirmed this repository is
**public**, owned by a personal User, default branch `main`. The environment
`ghcr-probe-publication` exists but reports **zero required reviewers and no
deployment branch policy**. No GitHub settings were changed. The private billing
plan name is not exposed by the available read-only account tools; it is not
claimed as verified. For the actual public visibility, GitHub documents required
reviewers/protection rules as supported on all current plans, including Free:
[environment availability](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments).
There is no need to upgrade to a paid plan for this public repository.

The workflow now reads the actual public environment metadata without any added
token scope, both before build and immediately before publication. It requires
at least one configured required reviewer and exactly one custom branch policy:
type `branch`, name `security/northflank-probe`. Unknown/unsupported metadata,
missing reviewers or wildcard/extra branches stop publication. Configure these
settings first; if GitHub's actual UI/API cannot provide them, stop for review
rather than relying on an unavailable rule or removing the gate. If only the
owner can review, do not enable Prevent self-review without arranging a second
eligible reviewer: GitHub's self-review setting is separate from availability.
