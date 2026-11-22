#!/usr/bin/env bash
# Mandatory manual release verification; never loads or modifies host policies.
set -euo pipefail

blocked() {
  printf 'BLOCKED: %s\n' "$1" >&2
  exit 1
}

cd "$(dirname "$0")/.."
test "$(uname -s)" = Linux || blocked 'A qualified native Linux release host is required.'
test "$(uname -m)" = aarch64 || blocked 'This candidate requires a native ARM64 qualification host, not emulation.'
: "${RELEASE_NATIVE_RUN_APPROVED:?Separate native execution approval is required}"
test "$RELEASE_NATIVE_RUN_APPROVED" = true || blocked 'Native execution is not approved.'
: "${RELEASE_SHA:?Set the full reviewed release commit SHA}"
: "${RELEASE_ENVIRONMENT_ID:?Set the approved disposable environment review identifier}"
: "${RELEASE_API_PROFILE_SHA256:?Set the separately approved API profile source SHA-256}"
: "${RELEASE_WORKER_PROFILE_SHA256:?Set the separately approved worker profile source SHA-256}"
for hash in "$RELEASE_API_PROFILE_SHA256" "$RELEASE_WORKER_PROFILE_SHA256"; do
  [[ "$hash" =~ ^[0-9a-f]{64}$ ]] || blocked 'Profile approval requires full SHA-256 hashes.'
done
[[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]] || blocked 'RELEASE_SHA must be a full reviewed commit SHA.'
[[ "$RELEASE_ENVIRONMENT_ID" =~ ^[A-Za-z0-9._-]{1,100}$ ]] || blocked 'Invalid environment review identifier.'
test "$(git rev-parse HEAD)" = "$RELEASE_SHA" || blocked 'Checkout does not match the reviewed release commit.'
checkout_status=$(git status --porcelain)
test -z "$checkout_status" || blocked 'A clean release checkout is required.'
test ! -e .env || blocked 'The synthetic release checkout must not contain .env.'
test ! -e .env.production || blocked 'The synthetic release checkout must not contain .env.production.'
test "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs || blocked 'cgroup v2 is required.'
test -r /sys/module/apparmor/parameters/enabled || blocked 'AppArmor is unavailable; Docker Desktop checks cannot satisfy this gate.'
test "$(cat /sys/module/apparmor/parameters/enabled)" = Y || blocked 'AppArmor must be enabled on the qualified host.'
test -z "${DOCKER_HOST:-}" || blocked 'DOCKER_HOST overrides are not allowed on the qualified local host.'
test -z "${DOCKER_CONTEXT:-}" || blocked 'DOCKER_CONTEXT overrides are not allowed; select the reviewed local context explicitly.'
docker info --format '{{json .SecurityOptions}}' | grep -q 'name=apparmor' || blocked 'Docker must enforce AppArmor; no unconfined fallback is permitted.'
test "$(docker info --format '{{.Architecture}}')" = aarch64 || blocked 'The Docker daemon must also be native ARM64.'
test "$(docker context inspect --format '{{.Endpoints.docker.Host}}')" = unix:///var/run/docker.sock || blocked 'Use the qualified local Docker daemon only.'
command -v apparmor_parser >/dev/null || blocked 'The qualified host parser is required for read-only compilation.'
printf '%s  %s\n' "$RELEASE_API_PROFILE_SHA256" infra/security/flux-api.apparmor \
  "$RELEASE_WORKER_PROFILE_SHA256" infra/security/flux-worker.apparmor | sha256sum --check

mkdir -p .cache/tasks/ci-sandbox-release
evidence=$(mktemp -d "$PWD/.cache/tasks/ci-sandbox-release/${RELEASE_SHA:0:12}-XXXXXXXX")
name="flux-sandbox-release-$(basename "$evidence")"
started=$(date --iso-8601=seconds)
host_mnt=$(readlink /proc/self/ns/mnt)
host_root=$(awk '$5 == "/"' /proc/self/mountinfo)
audit_log() {
  # This is a disposable synthetic host; retain only this candidate's LSM records.
  if command -v journalctl >/dev/null; then
    journalctl -k --since "$started" --no-pager 2>"$evidence/audit-read.log" |
      grep -E 'apparmor=.*profile="flux-(api|worker)-s1"' > "$evidence/apparmor-audit.log" || true
  fi
}
cleanup() {
  local ids remaining
  ids=$(docker ps -aq --filter "name=^/${name}$") || return 1
  if test -n "$ids"; then
    docker rm -f "$ids" >/dev/null || return 1
  fi
  remaining=$(docker ps -aq --filter "name=^/${name}$") || return 1
  test -z "$remaining"
}
finish() {
  local result=$?
  audit_log
  cleanup || result=1
  exit "$result"
}
trap finish EXIT
printf '%s\n' "$RELEASE_SHA" > "$evidence/commit.sha"
printf '%s\n' "$RELEASE_ENVIRONMENT_ID" > "$evidence/environment-review.txt"
uname -a > "$evidence/kernel.txt"
docker version > "$evidence/docker-version.txt"
sha256sum infra/security/worker-seccomp.json infra/security/flux-{api,worker}.apparmor \
  infra/security/sandbox-probes.mjs infra/compose.apparmor-review.yaml \
  scripts/ci-sandbox-release-gate.sh apps/backend/test/{conversion-engine,engine-crash}.linux.mjs > "$evidence/source.sha256"
apparmor_parser --version > "$evidence/parser-version.txt"
for setting in /proc/sys/kernel/{unprivileged_userns_clone,apparmor_restrict_unprivileged_userns} /proc/sys/user/max_user_namespaces; do
  if test -r "$setting"; then printf '%s=%s\n' "$setting" "$(cat "$setting")"; fi
done > "$evidence/userns-settings.txt"

verify_policy() {
  local role=$1 entry found=0
  grep -Fxq "flux-${role}-s1 (enforce)" /sys/kernel/security/apparmor/profiles || blocked "Missing enforcing $role profile."
  for entry in /sys/kernel/security/apparmor/policy/profiles/*; do
    test -r "$entry/name" || continue
    if test "$(cat "$entry/name")" = "flux-${role}-s1"; then
      test "$found" = 0 || blocked 'Ambiguous loaded policy identity.'
      found=1
      # Exported raw_data is the decompressed load blob, not the source-file hash.
      # Compare bytes with a fresh compile against this host's kernel features.
      cmp "$evidence/$role.bin" "$entry/raw_data" || blocked "Loaded $role policy differs from the reviewed compilation."
      cat "$entry/mode" > "$evidence/$role.mode"
      test "$(cat "$entry/mode")" = enforce || blocked 'Policy is not enforcing.'
    fi
  done
  test "$found" = 1 || blocked 'Kernel policy export is unavailable; a label alone is insufficient.'
}
for role in api worker; do
  # -Q and -K prohibit kernel loading and cache use/writes. No host policy mutation.
  apparmor_parser --skip-kernel-load --skip-cache --warn=rule-not-enforced --warn=rule-downgraded --warn=abi --Werror --stdout "infra/security/flux-$role.apparmor" > "$evidence/$role.bin"
  verify_policy "$role"
done
sha256sum "$evidence/"{api,worker}.bin > "$evidence/compiled.sha256"

# No credentials, host services, caches or uploaded data. Nothing loads policies.
docker build --iidfile "$evidence/image.id" -f infra/docker/worker.Dockerfile . 2>&1 | tee "$evidence/build.log"
image=$(cat "$evidence/image.id")
[[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]]
docker image inspect "$image" > "$evidence/image.json"
test "$(docker image inspect --format '{{.Architecture}}' "$image")" = arm64 || blocked 'Worker image is not ARM64.'
args=(--name "$name" --init --read-only --network none
  --cpus 1 --memory 1g --pids-limit 128 --cap-drop ALL
  --security-opt no-new-privileges:true
  --security-opt "seccomp=$PWD/infra/security/worker-seccomp.json"
  --security-opt apparmor=flux-worker-s1
  --env SANDBOX_ROLE=worker --env "EXPECTED_HOST_MOUNT_NS=$host_mnt"
  --tmpfs /tmp:rw,nosuid,nodev,size=256m,mode=1777
  --mount "type=bind,source=$PWD/infra/security/sandbox-probes.mjs,target=/app/apps/backend/sandbox-probes.mjs,readonly"
  --mount "type=bind,source=$PWD/apps/backend/test,target=/app/apps/backend/test,readonly")

timeout --kill-after=10s 30s docker run "${args[@]}" "$image" node -e '
  const assert=require("node:assert/strict"), fs=require("node:fs");
  const status=fs.readFileSync("/proc/self/status","utf8");
  assert.equal(process.getuid(),1000);
  assert.equal(fs.readFileSync("/proc/self/attr/current","utf8").trim(),"flux-worker-s1 (enforce)");
  for(const field of ["CapInh","CapPrm","CapEff","CapBnd","CapAmb"])
    assert.match(status,new RegExp("^"+field+":[ "+String.fromCharCode(9)+"]+0+$","m"));
  assert.match(status,/^NoNewPrivs:\s+1$/m);
  assert.match(status,/^Seccomp:\s+2$/m);
  assert.equal(fs.readFileSync("/sys/fs/cgroup/memory.max","utf8").trim(),"1073741824");
  assert.equal(fs.readFileSync("/sys/fs/cgroup/pids.max","utf8").trim(),"128");
  const [quota,period]=fs.readFileSync("/sys/fs/cgroup/cpu.max","utf8").trim().split(/\s+/).map(Number);
  assert.equal(quota/period,1);
  assert.throws(()=>fs.writeFileSync("/escape","synthetic"));
  assert.ok(!fs.existsSync("/sys/class/net/eth0"));
  console.log("PASS: release container security prerequisites");
' 2>&1 | tee "$evidence/security.log"
container_policy() {
  local masked readonly privileged cap_add
  masked=$(docker inspect --format '{{json .HostConfig.MaskedPaths}}' "$name")
  readonly=$(docker inspect --format '{{json .HostConfig.ReadonlyPaths}}' "$name")
  privileged=$(docker inspect --format '{{.HostConfig.Privileged}}' "$name")
  cap_add=$(docker inspect --format '{{json .HostConfig.CapAdd}}' "$name")
  printf 'masked=%s\nreadonly=%s\nprivileged=%s\ncap_add=%s\n' "$masked" "$readonly" "$privileged" "$cap_add" >> "$evidence/docker-systempaths.log"
  # Keep Docker's sensitive system-path masks and read-only proc subtrees.
  for path in /proc/kcore /proc/keys /proc/timer_list /sys/firmware; do
    [[ "$masked" == *\""$path"\"* ]] || blocked "Missing Docker system-path mask: $path"
  done
  for path in /proc/bus /proc/fs /proc/irq /proc/sys /proc/sysrq-trigger; do
    [[ "$readonly" == *\""$path"\"* ]] || blocked "Missing Docker read-only system path: $path"
  done
  test "$privileged" = false || blocked 'Privileged mode detected.'
  [[ "$cap_add" = null || "$cap_add" = '[]' ]] || blocked 'Added capabilities detected.'
}
container_policy
cleanup

# Run diagnostics before nested setup so a proc-mount failure retains its outer context.
timeout --kill-after=10s 30s docker run "${args[@]}" "$image" node sandbox-probes.mjs --outer-only \
  2>&1 | tee "$evidence/worker-outer.log"
cleanup
timeout --kill-after=10s 90s docker run "${args[@]}" "$image" node sandbox-probes.mjs \
  2>&1 | tee "$evidence/worker-probes.log"
cleanup

timeout --kill-after=10s 300s docker run "${args[@]}" "$image" \
  node --test --test-reporter=tap --test-concurrency=1 \
  test/conversion-engine.linux.mjs test/engine-crash.linux.mjs \
  2>&1 | tee "$evidence/tests.tap"
for summary in '# tests 4' '# pass 4' '# fail 0' '# cancelled 0' '# skipped 0' '# todo 0'; do
  test "$(grep -Fxc "$summary" "$evidence/tests.tap")" = 1
done
cleanup

# Qualify the API build and image-validation sandbox under its own exact profile.
docker build --iidfile "$evidence/api-image.id" -f infra/docker/api.Dockerfile . 2>&1 | tee "$evidence/api-build.log"
api_image=$(cat "$evidence/api-image.id")
[[ "$api_image" =~ ^sha256:[0-9a-f]{64}$ ]]
docker image inspect "$api_image" > "$evidence/api-image.json"
test "$(docker image inspect --format '{{.Architecture}}' "$api_image")" = arm64 || blocked 'API image is not ARM64.'
api_args=("${args[@]}")
for index in "${!api_args[@]}"; do
  case "${api_args[$index]}" in
    apparmor=flux-worker-s1) api_args[$index]=apparmor=flux-api-s1 ;;
    SANDBOX_ROLE=worker) api_args[$index]=SANDBOX_ROLE=api ;;
  esac
done
timeout --kill-after=10s 30s docker run "${api_args[@]}" "$api_image" node sandbox-probes.mjs --outer-only \
  2>&1 | tee "$evidence/api-outer.log"
container_policy
cleanup
timeout --kill-after=10s 90s docker run "${api_args[@]}" "$api_image" node sandbox-probes.mjs \
  2>&1 | tee "$evidence/api-probes.log"
cleanup
for role in api worker; do verify_policy "$role"; done
test "$(readlink /proc/self/ns/mnt)" = "$host_mnt" || blocked 'Controller mount namespace changed.'
test "$(awk '$5 == "/"' /proc/self/mountinfo)" = "$host_root" || blocked 'Controller root mount changed.'
audit_log
trap - EXIT
# Receipt exists only after real tests, exact TAP totals and cleanup all succeed.
printf 'PASS\ncommit=%s\nimage=%s\napi_image=%s\nenvironment=%s\napi_profile_source=%s\nworker_profile_source=%s\n' \
  "$RELEASE_SHA" "$image" "$api_image" "$RELEASE_ENVIRONMENT_ID" \
  "$RELEASE_API_PROFILE_SHA256" "$RELEASE_WORKER_PROFILE_SHA256" > "$evidence/PASSED"
printf 'Sandbox gate passed for this commit/image/environment only: %s\n' "$evidence"
