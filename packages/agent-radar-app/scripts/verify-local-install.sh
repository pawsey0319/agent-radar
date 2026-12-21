#!/bin/bash
# Exercise install, idempotence, upgrade, foreign-bundle refusal, and revoke in a disposable HOME.
set -euo pipefail
umask 077
app_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
node_home=${NODE_HOME:?set NODE_HOME to a complete offline Darwin Node >=22 distribution}
[[ "$node_home" = /* && -x "$node_home/bin/node" ]]
fixture=$(mktemp -d /private/tmp/agent-radar-install-check.XXXXXXXX)
[[ "$fixture" =~ ^/private/tmp/agent-radar-install-check\.[A-Za-z0-9]+$ ]]
build_roots="$fixture/build-roots.txt"
: > "$build_roots"
cleanup() {
  while IFS= read -r path; do
    [[ "$path" =~ ^/private/tmp/agent-radar-local\.[A-Za-z0-9]+$ ]] && rm -rf "$path"
  done < "$build_roots"
  rm -rf "$fixture"
}
trap cleanup EXIT
home="$fixture/home"
dest="$home/Applications"
mkdir -p "$home/.claude"
printf '{"thirdParty":"preserve-me"}\n' > "$home/.claude/settings.json"
cp "$home/.claude/settings.json" "$fixture/original-settings"
export TMPDIR="$fixture"
scripts="$fixture/scripts"
mkdir -p "$scripts"
cp "$app_dir/scripts/install-local.sh" "$app_dir/scripts/uninstall-local.sh" "$scripts/"
installer="$scripts/install-local.sh"
uninstaller="$scripts/uninstall-local.sh"
target="$dest/Agent Radar.app"
support="$home/Library/Application Support/dev.agent-radar.standalone.local"

if [[ $# -eq 1 ]]; then
  [[ "$1" =~ ^/private/tmp/agent-radar-local\.[a-zA-Z0-9]+$ && -d "$1/Agent Radar - LOCAL UNSIGNED.app" && -f "$1/candidate-sha256.txt" ]]
  # Return the already-built bytes instead of recompiling different snapshots on each test arm.
  printf '#!/bin/bash\nprintf "%%s\\n" "%s"\n' "$1" > "$scripts/build-local-candidate.sh"
  echo "Testing staged candidate $1"
elif [[ $# -eq 0 ]]; then
  # A minimal fake builder isolates installer transaction behavior from compiler/UI integration.
cat > "$scripts/build-local-candidate.sh" <<'EOF'
#!/bin/bash
set -euo pipefail
build=$(mktemp -d /private/tmp/agent-radar-local.XXXXXXXX)
printf '%s\n' "$build" >> "$AGENT_RADAR_TEST_BUILD_ROOTS"
app="$build/Agent Radar - LOCAL UNSIGNED.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
/usr/bin/plutil -create xml1 "$app/Contents/Info.plist"
/usr/bin/plutil -insert CFBundleIdentifier -string dev.agent-radar.standalone.local "$app/Contents/Info.plist"
printf '#!/bin/sh\nexit 0\n' > "$app/Contents/MacOS/AgentRadar"
chmod 700 "$app/Contents/MacOS/AgentRadar"
printf '%s\n' "$build"
EOF
else exit 2; fi
chmod 700 "$scripts/build-local-candidate.sh"

env HOME="$home" NODE_HOME="$node_home" AGENT_RADAR_TEST_BUILD_ROOTS="$build_roots" bash "$installer" --dest "$dest"
[[ -x "$target/Contents/MacOS/AgentRadar" && -f "$dest/.agent-radar-install.v1.json" ]]
if [[ $# -eq 1 ]]; then
  manifest="$1/candidate-sha256.txt"
  (cd "$target" && /usr/bin/shasum -a 256 -c "$manifest") > "$fixture/install-hashes.log"
  env -i PATH=/usr/bin:/bin HOME="$home" "$target/Contents/Resources/node/bin/node" "$app_dir/scripts/doctor.mjs" --app "$target"
fi
cp "$dest/.agent-radar-install.v1.json" "$fixture/original-receipt"
env HOME="$home" NODE_HOME="$node_home" AGENT_RADAR_TEST_BUILD_ROOTS="$build_roots" bash "$installer" --dest "$dest" > "$fixture/idempotent.log"
grep -F '未重新构建、未覆盖任何文件（幂等）' "$fixture/idempotent.log" >/dev/null
printf 'old-install-marker\n' > "$target/Contents/Resources/upgrade-marker.txt"

stubbin="$fixture/stubbin"
mkdir -p "$stubbin"
cat > "$stubbin/mv" <<'EOF'
#!/bin/bash
if [[ "$1" == -f ]]; then shift; fi
source=${1:-}
target=${2:-}
if [[ ${FAIL_MV_MODE:-} == staging && "$source" == */.agent-radar-staging.* && "$target" == "${FAIL_MV_TARGET:-}" ]]; then exit 73; fi
if [[ ${FAIL_MV_MODE:-} == receipt && "$source" == *.agent-radar-install.v1.json.tmp.* && "$target" == "${FAIL_MV_TARGET:-}" ]]; then exit 74; fi
exec /bin/mv "$@"
EOF
chmod 700 "$stubbin/mv"

# A failed first install must leave no partial bundle or receipt.
first_fail="$fixture/first-install-fails"
if env HOME="$home" NODE_HOME="$node_home" AGENT_RADAR_TEST_BUILD_ROOTS="$build_roots" PATH="$stubbin:/usr/bin:/bin" FAIL_MV_MODE=staging \
  FAIL_MV_TARGET="$first_fail/Agent Radar.app" bash "$installer" --dest "$first_fail" --force > "$fixture/first-fail.log" 2>&1; then
  printf '%s\n' 'FAIL first install unexpectedly survived staging move failure' >&2
  exit 1
fi
[[ ! -e "$first_fail/Agent Radar.app" && ! -e "$first_fail/.agent-radar-install.v1.json" && ! -e "$first_fail" ]]
if env HOME="$home" NODE_HOME="$node_home" AGENT_RADAR_TEST_BUILD_ROOTS="$build_roots" PATH="$stubbin:/usr/bin:/bin" FAIL_MV_MODE=receipt \
  FAIL_MV_TARGET="$first_fail/.agent-radar-install.v1.json" bash "$installer" --dest "$first_fail" --force > "$fixture/first-receipt.log" 2>&1; then exit 1; fi
grep -F '无法原子更新安装 receipt' "$fixture/first-receipt.log" >/dev/null
[[ ! -e "$first_fail" ]]

# A failed replacement move must restore the existing bundle byte-for-byte, including sentinel.
if env HOME="$home" NODE_HOME="$node_home" AGENT_RADAR_TEST_BUILD_ROOTS="$build_roots" PATH="$stubbin:/usr/bin:/bin" FAIL_MV_MODE=staging \
  FAIL_MV_TARGET="$target" bash "$installer" --dest "$dest" --force > "$fixture/staging-fail.log" 2>&1; then
  printf '%s\n' 'FAIL upgrade unexpectedly survived staging move failure' >&2
  exit 1
fi
[[ -x "$target/Contents/MacOS/AgentRadar" && "$(<"$target/Contents/Resources/upgrade-marker.txt")" == old-install-marker ]]

# Receipt replacement is the last install step; its failure must also roll back the new App.
if env HOME="$home" NODE_HOME="$node_home" AGENT_RADAR_TEST_BUILD_ROOTS="$build_roots" PATH="$stubbin:/usr/bin:/bin" FAIL_MV_MODE=receipt \
  FAIL_MV_TARGET="$dest/.agent-radar-install.v1.json" bash "$installer" --dest "$dest" --force > "$fixture/receipt-fail.log" 2>&1; then
  printf '%s\n' 'FAIL upgrade unexpectedly survived receipt replacement failure' >&2
  exit 1
fi
[[ -x "$target/Contents/MacOS/AgentRadar" && "$(<"$target/Contents/Resources/upgrade-marker.txt")" == old-install-marker ]]

# Invalid Node input is a build/preflight validation failure; the installed version must survive.
grep -F '无法将暂存 App 安装到目标目录' "$fixture/staging-fail.log" >/dev/null
grep -F '无法原子更新安装 receipt' "$fixture/receipt-fail.log" >/dev/null
cmp "$dest/.agent-radar-install.v1.json" "$fixture/original-receipt"
if [[ $# -eq 1 ]]; then (cd "$target" && /usr/bin/shasum -a 256 -c "$manifest") > "$fixture/rollback-hashes.log"; fi
if env HOME="$home" NODE_HOME="$fixture/no-such-node" bash "$installer" --dest "$dest" --force > "$fixture/validation-fail.log" 2>&1; then
  printf '%s\n' 'FAIL installer accepted invalid build input' >&2
  exit 1
fi
[[ -x "$target/Contents/MacOS/AgentRadar" && "$(<"$target/Contents/Resources/upgrade-marker.txt")" == old-install-marker ]]

env HOME="$home" NODE_HOME="$node_home" AGENT_RADAR_TEST_BUILD_ROOTS="$build_roots" bash "$installer" --dest "$dest" --force
[[ -x "$target/Contents/MacOS/AgentRadar" && ! -e "$target/Contents/Resources/upgrade-marker.txt" ]]
if [[ $# -eq 1 ]]; then (cd "$target" && /usr/bin/shasum -a 256 -c "$manifest") > "$fixture/upgrade-hashes.log"; fi

foreign="$fixture/foreign/Agent Radar.app"
mkdir -p "$foreign/Contents"
/usr/bin/plutil -create xml1 "$foreign/Contents/Info.plist"
/usr/bin/plutil -insert CFBundleIdentifier -string com.example.foreign "$foreign/Contents/Info.plist"
if env HOME="$home" NODE_HOME="$node_home" bash "$installer" --dest "$fixture/foreign" --force > "$fixture/foreign.log" 2>&1; then
  printf '%s\n' 'FAIL installer accepted a foreign bundle' >&2
  exit 1
fi
grep -F '拒绝覆盖非本项目 App' "$fixture/foreign.log" >/dev/null

# A bundle claiming our identifier but missing the executable fails ownership validation.
malformed="$fixture/malformed/Agent Radar.app"
mkdir -p "$malformed/Contents"
/usr/bin/plutil -create xml1 "$malformed/Contents/Info.plist"
/usr/bin/plutil -insert CFBundleIdentifier -string dev.agent-radar.standalone.local "$malformed/Contents/Info.plist"
if env HOME="$home" NODE_HOME="$node_home" bash "$installer" --dest "$fixture/malformed" --force > "$fixture/malformed.log" 2>&1; then
  printf '%s\n' 'FAIL installer accepted malformed owned bundle' >&2
  exit 1
fi
grep -F '拒绝覆盖非本项目 App' "$fixture/malformed.log" >/dev/null
[[ -f "$malformed/Contents/Info.plist" ]]

mkdir -p "$support"
printf 'preserve-me\n' > "$support/user-data-sentinel"
env HOME="$home" bash "$uninstaller" --dest "$dest"
[[ ! -e "$target" && ! -e "$dest/.agent-radar-install.v1.json" ]]
[[ -f "$support/user-data-sentinel" && "$(<"$support/user-data-sentinel")" == preserve-me ]]
cmp "$home/.claude/settings.json" "$fixture/original-settings"
printf '%s\n' 'PASS isolated install, idempotence, staging/receipt rollback, preflight and bundle validation, upgrade, refusal, and revoke; fixture user data preserved'
