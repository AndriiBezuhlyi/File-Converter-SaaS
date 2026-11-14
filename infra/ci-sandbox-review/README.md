# Sandbox release gate and archived hosted experiments

**Release status: BLOCKED. The mandatory sandbox gate has not passed in a qualified production-representative environment.** Ordinary CI success, image builds, local Docker Desktop results and failed experiments cannot authorize deployment. No further hosted AppArmor experiments are authorized. The manual experiment files remain preserved for investigation, not for normal CI or releases.

## Mandatory sandbox release gate

Before any release, a release owner must approve a dedicated disposable Linux VM matching the target production kernel, Docker/runtime, cgroup v2, user-namespace restrictions and enforcing LSM policy. Current Compose uses Docker's default AppArmor profile; the gate requires `docker-default (enforce)` and the production worker seccomp file. No suitable passing environment has been established. If this combination cannot run bubblewrap safely, release remains blocked until a separately reviewed security solution and real test evidence exist. Do not disable AppArmor or choose a weaker host merely to obtain a pass.

Use only a reviewed commit, an empty clean checkout, synthetic fixtures and public dependency downloads. No production credentials, databases, storage, host mounts, uploaded documents or untrusted PRs. The gate builds the unchanged production worker Dockerfile and tests that exact immutable image ID. Environment approval must record kernel/Docker versions, active policy versions or hashes, user-namespace settings and the comparison with production; an environment identifier alone is not proof of equivalence.

On that already approved VM, from the repository root:

```bash
export RELEASE_SHA="<full-40-character-reviewed-release-commit>"
export RELEASE_ENVIRONMENT_ID="<approved-environment-review-id>"
test "$(git rev-parse HEAD)" = "$RELEASE_SHA"
bash scripts/ci-sandbox-release-gate.sh
```

The script never changes or loads host policies. It keeps the image ENTRYPOINT, `--init`, read-only rootfs, no network, all capabilities dropped, NoNewPrivs, production seccomp, 1 CPU/1 GiB RAM/128 PIDs and bounded staging tmpfs. A container prerequisite check verifies enforcement and resource settings. It then runs these **unchanged original files**, serially, with the TAP reporter:

```bash
node --test --test-reporter=tap --test-concurrency=1 \
  test/conversion-engine.linux.mjs test/engine-crash.linux.mjs
```

These four tests cover real JPG/PNG/DOCX conversion and malformed input, credential/filesystem/network isolation and resource bounds, wall-clock process-tree termination, and crash/orphan cleanup. Require process exit zero and exactly `tests 4`, `pass 4`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`. Missing runtime/dependencies, prerequisite failure, timeout, skipped/blocked tests, absent evidence or failed cleanup all block release. No fallback, automatic retry, test modification or experimental profile is permitted.

Only after actual execution, exact TAP totals and successful container cleanup does the script write `.cache/tasks/ci-sandbox-release/<unique-run>/PASSED`. Retain the entire evidence directory: reviewed source SHA, source/seccomp checksums, image ID/metadata, environment review ID, kernel/Docker versions, build/security logs and TAP. The release owner must verify the receipt, complete logs and approved environment review belong to the exact commit/image being released; stale, copied or manually authored receipts do not satisfy the gate. Destroy the disposable VM afterward, retain the evidence in the controlled release record, and record VM teardown confirmation. Do not delete unrelated resources or local volumes.

**Deployment rule:** stop before any migration/publish/deploy command unless ordinary required CI and this sandbox gate both have valid evidence and explicit release approval. No automated deployment workflow currently exists, so this is a mandatory operator procedure, not a claim of platform-enforced deployment protection. Any future deployment automation must require a verified matching gate result and fail on every other state; implementing that integration needs separate approval. The four-test gate does not replace full 26-direction acceptance, real-provider checks or other release prerequisites.

## Hosted results and remaining gaps

| Run                                                                                           | Reviewed SHA                               | Observed result                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [43593004971](https://github.com/AndriiBezuhlyi/File-Converter-SaaS/actions/runs/43593004971) | `0ff984c6d1301d83f393a799d7fd4ffd6bc7f44d` | FAIL before probes: tini could not exec the image's docker-entrypoint.sh, exit 126. The candidate lacks execute permission for that wrapper. No matching kernel audit record was collected.                   |
| [43594083270](https://github.com/AndriiBezuhlyi/File-Converter-SaaS/actions/runs/43594083270) | `b484ee3dc42055d317a976e65ca51e4c38226514` | Empty experiment-only ENTRYPOINT allowed Node/bwrap to start. Outer security assertions passed, then peer setup failed mounting proc on /newroot/proc with EPERM. Exact kernel/LSM cause remains unconfirmed. |

Both runs used Ubuntu 24.04, exact reviewed commits, synthetic fixtures and the unchanged profile SHA-256 `928cc9e35fd24192dea3920afc974bdcf98789a9d974a22bbb5babafc01eb79c`. Profile parsing/loading in enforcing mode succeeded. Both docker-default controls and host root/mount-namespace invariants passed; owned container/profile cleanup and job cleanup succeeded. GitHub's disposable VM lifecycle is the final boundary, not an independently obtained physical destruction receipt. Neither run completed per-attempt probes or any of the four original tests. Successful outer checks do not prove proc mounts, namespace escape resistance, conversion behavior, deadline/crash behavior or production compatibility.

Native Actions logs remain at the linked runs, subject to GitHub retention. Downloaded full logs are preserved locally in ignored `.cache/tasks/ci-linux-sandbox/experiment-43593004971.log` and `experiment-43594083270.log`; they are not committed or published. Preserve copies in a controlled evidence store before Actions retention expires. No retention guarantee beyond the existing local copies is claimed.

Ordinary `ci.yml` is unchanged: its required worker probe/tests still fail when the hosted sandbox is unavailable, while independent passing checks remain intact. No failed or blocked check is relabeled successful. `main` currently has the earlier CI plus only the inactive dispatch-registration stub; the comprehensive CI branch has not been merged. Neither green `main` nor the stub validates sandbox compatibility.

## Current experiment

- Provider: standard GitHub-hosted `ubuntu-24.04`, public repository only, 4 vCPU/16 GiB RAM/14 GiB SSD. Maximum job time 30 minutes. No external cloud account, new self-hosted runner, artifact upload, cache storage or billable larger runner. Runtime guards reject a private repository. The selected Ubuntu label is fixed; GitHub's underlying image updates, so actual versions are evidence, not an immutable-image claim.
- Trigger: **only `workflow_dispatch`**, repository-owner actor, exact 40-character reviewed SHA equal to the dispatched workflow SHA, separately approved 64-character profile SHA-256 and explicit kernel-load approval boolean. False/missing approval fails before checkout or profile loading. No PR event or automatic retry; failures stop, never broaden policy.
- Before load: verify enforcing AppArmor support and cgroup v2, compile without kernel load, check the approved file hash and refuse an existing profile of the same name. Snapshot the profile root-owned/read-only and verify its hash again. Load only with `--add`, never replace `docker-default` or use unconfined/privileged mode.
- Run the original failing default-profile control before and after the experiment. Named-profile probes verify the exact resource limits, all zero capability masks, NoNewPrivs/seccomp, distinct namespaces, single-entry UID map, unchanged AppArmor label, synthetic input visibility and work writes. Negative probes require hidden credentials/other attempts, denied writes/network, a mount denial **after** successful nested namespace setup, and seccomp denial of the `ADDR_NO_RANDOMIZE` personality value. Then require all four original tests to pass with zero skips; no test/assertion changes.
- `always()` cleanup removes only containers with this run/attempt label and the profile owned by this job, even if load/test steps failed. Cleanup errors fail the job. GitHub VM disposal is the final boundary if cancellation/timeout prevents cleanup. This does not provide an independently observable physical-disk destruction receipt.
- The project remains stopped. Preparation checks and the two failed hosted attempts above are the complete experiment evidence; no further dispatch is authorized.

### Narrowed permissions for approval

The previous candidate's global `file`, `capability`, `umount` and cross-product bind permission are removed. Specific read/map/exec and scratch write rules replace them, including Docker's injected init executable for the existing `--init` process-reaping boundary. Broad `/oldroot/** r` and `/tmp/** rwkl` have also been removed after independent review. Six named namespace-local capability checks cover mount/pivot, chroot, UID/GID changes, capability dropping and loopback configuration; they do **not** grant an outer capability. The outer Docker capability sets remain zero. A successful runtime/audit is still needed to establish sufficiency and minimality; no such result is claimed.

| Permission                                                     | Reason and boundary                                                                                                                                       |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `userns`, six named capabilities                               | Nested setup only; no host capability grant or sysctl change                                                                                              |
| Writes to proc `uid_map`, `gid_map`, `setgroups` only          | Establish newly created user-namespace mappings; kernel ownership checks still apply; no general proc writes                                              |
| Unix/netlink sockets                                           | IPC and private loopback setup; no inet/inet6 permission                                                                                                  |
| Specific file read/map/exec                                    | Node, prlimit, bwrap, LibreOffice, runtime libraries and probe utilities; no global file permission                                                       |
| `/tmp`, `/work`, `/newroot` writes                             | Test scratch and staging, bounded by tmpfs/cgroup; runtime/service files stay read-only                                                                   |
| Three explicit unmount roots                                   | Detach bwrap staging roots, not arbitrary mountpoints                                                                                                     |
| Signal receive/self-profile operations and same-profile ptrace | Docker termination, process-tree tests and proc inspection; no cross-profile trace permission                                                             |
| A1-A3                                                          | User namespace, recursive slave propagation and exact tmpfs/proc/devpts staging mounts                                                                    |
| A4                                                             | Exact library/module/device source-to-destination mappings, synthetic input prefixes only, mandatory read-only remount flags; no blanket mount permission |
| A5                                                             | Two exact staging root pivots, retaining the enforcing profile                                                                                            |

The profile is a static final candidate for this single experiment, **not proven minimal or runtime-compatible**. Any missing permission ends the experiment. A subsequent policy change needs a new diff, hash and approval. Existing file/proc/sys denials, seccomp, cgroup bounds, read-only root, NoNewPrivs and both network isolation layers remain intact.

The capability allowlist is explicit: `sys_admin` covers namespace-local mounts/pivots; `sys_chroot` covers root setup; `setuid` and `setgid` cover namespace identity setup/drop; `setpcap` covers capability dropping; `net_admin` covers loopback setup in the new network namespace. None is a Docker `--cap-add`. Read/map rules support ELF/native modules; inherited exec (`ix`) never changes the AppArmor profile; scratch write/lock/link rules support staging and LibreOffice's temporary files only. The existing `attach_disconnected`/`mediate_deleted` flags and proc/sys write denials retain the earlier baseline behavior. These are reasoned static requirements, not runtime proof that every listed permission is exercised.

### Independent review follow-up

- `/oldroot` is bwrap's temporary view of the container root during mount setup, not the host root. General recursive reads are unnecessary: the candidate now names runtime libraries, selected configuration, six engine modules, saved-proc-fd metadata, devices and synthetic input prefixes. `/oldroot/etc/passwd` and unrelated old-root paths are not granted by these rules.
- General `/tmp` writes are unnecessary: unchanged tests need `engine-test-*`, `isolation-test-*`, `worker-crash-*`; extra probes use `flux-probe-*`. Only those prefixes and bwrap's `newroot`/`oldroot` staging directories remain writable there. An additional outer-container negative probe requires an unrelated `flux-unapproved-*` write to fail with EACCES/EPERM. LibreOffice's per-attempt temporary files resolve to `/work/tmp`, so `/work` remains the bounded writable sandbox workspace. The trusted orchestrator can manage multiple test attempts; these permissions are not a claim that it is isolated from its own scratch files.
- `umount /` remains reasoned necessary for bwrap 0.8.0's second pivot: it keeps a descriptor to the former staging root, calls `pivot_root('.', '.')`, changes back through that descriptor and detaches the old mount. AppArmor path permission alone is **not** proof of host isolation. Safety also requires Docker's separate mount namespace, zero outer caps, no host namespace descriptors or host proc mount, bwrap's fresh mount/user namespaces and one-way/private propagation. The orchestration script now snapshots the controller mount namespace/root mount and checks them after execution; outer probes require a different namespace from the controller and no shared mounts. No live host-isolation result is claimed yet.
- Source inspection also identified the omitted `rprivate` operation on `/oldroot` before its first detach. Only that exact propagation rule is added; this is an explicitly reviewed static change, not an automatic response to a failed runtime probe.
- Debugger attach/trace was not justified. `ptrace (trace,tracedby,read,readby)` becomes **`ptrace (read,readby)`** for bwrap/proc namespace/fd metadata and original crash-test process inspection. No `CAP_SYS_PTRACE` is added. This permits kernel ptrace-mode read checks, not debugger attach. A shared AppArmor label is not an attempt identity boundary; separate PID/user/mount namespaces provide that boundary.
- The new negative probe keeps attempt B alive, identifies it from the trusted parent, then requires attempt A to see neither B's input directory nor PID/proc-memory path and to receive `ESRCH` for signal-0 lookup. The parent verifies B is still alive afterward; cleanup kills only B's owned process group. This exercises PID/filesystem/proc-memory separation, **not an actual ptrace attach syscall**. The four original tests remain unchanged.
- [PR #1](https://github.com/AndriiBezuhlyi/File-Converter-SaaS/pull/1) merged only the inactive default-branch registration stub: one file, 27 additions, no checkout or policy commands, explicit failure on dispatch. Merge SHA `8126416bf541d9e069c9e408fc5a0ea78627ebde`; post-merge main CI passed 6/6 jobs. This does not integrate the runtime experiment or comprehensive CI branch.

### Dispatch registration and authorization

The inactive stub on main registered manual dispatch. The runtime workflow exists only on the CI branch, uses workflow_dispatch exclusively and has never been enabled in normal push/PR CI. The two one-run approvals are exhausted. Do not dispatch it again or load the candidate without new explicit authorization; this finalization authorizes no experiments or policy changes.

### Approval scope and evidence

Review `git diff e3df752 -- infra/ci-sandbox-review/flux-ci-bwrap.apparmor` and the new profile SHA-256, plus the committed workflow/probe code. The old `81f58de3...` hash is superseded, not approved for the revised candidate. The approved SHA must include this follow-up; do not run an arbitrary branch tip. The incremental delta is retained in ignored `.cache/tasks/ci-linux-sandbox/profile-review-v2.patch`; the earlier patch is preserved separately. No profile is loaded by a local verification command. Native Actions logs are the only proposed persisted hosted evidence, avoiding extra artifact storage charges. Integration into every-push CI is a separate decision after one successful approved experiment.

## Existing diagnostic evidence

- Run [43519896030](https://github.com/AndriiBezuhlyi/File-Converter-SaaS/actions/runs/43519896030): four original tests failed before conversion on Ubuntu 24.04.
- Diagnostic commit 4e2e070, run [43521533855](https://github.com/AndriiBezuhlyi/File-Converter-SaaS/actions/runs/43521533855): ubuntu-latest selected Ubuntu 26.04; minimal probe reproduced the mount-propagation denial with docker-default enforcing, zero capability masks, NoNewPrivs=1 and Seccomp=2. No matching bwrap kernel audit record was emitted. Seven other automatic jobs passed; manual live matrix skipped.
- Earlier local four-test success used Docker Desktop without AppArmor. It does not validate this candidate.

Sources: [Docker AppArmor](https://docs.docker.com/engine/security/apparmor/), [bubblewrap 0.8.0](https://github.com/containers/bubblewrap/tree/v0.8.0), [AppArmor syntax](https://manpages.ubuntu.com/manpages/noble/man5/apparmor.d.5.html), [manual dispatch](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch), [runner lifecycle](https://docs.github.com/en/actions/concepts/runners/github-hosted-runners), [Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions).
