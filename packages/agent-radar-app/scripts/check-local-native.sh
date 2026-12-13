#!/bin/bash
set -euo pipefail
umask 077
base=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
build=${1:?local candidate build path}
[[ "$build" =~ ^/private/tmp/agent-radar-local\.[A-Za-z0-9]+$ && -d "$build/sources" ]]
fixture=$(mktemp -d "$build/native.XXXXXXXX")
res="$build/Agent Radar - LOCAL UNSIGNED.app/Contents/Resources"
home="$fixture/home"
mkdir -p "$home/.local/bin"
printf '#!/bin/sh\nprintf "2.1.332 (Claude Code)\\n"\n' > "$home/.local/bin/claude"
chmod 700 "$home/.local/bin/claude"
# Compile the same Swift sources as the staged candidate, with a fixture entrypoint only.
awk '/^@main struct AgentRadarMain / {exit} {print}' "$build/sources/app/src/AppMain.swift" > "$fixture/AppMainWithoutEntry.swift"
xcrun swiftc -swift-version 6 -warnings-as-errors -framework AppKit \
  "$fixture/AppMainWithoutEntry.swift" "$build/sources/hud/StandaloneRadarPresentation.swift" \
  "$base/LocalCandidateNativeCheck.swift" -o "$fixture/check"
/usr/bin/env -i PATH=/usr/bin:/bin HOME="$home" TMPDIR="$fixture" LANG=C \
  /usr/bin/sandbox-exec -p '(version 1) (allow default) (deny network-outbound (remote ip "*:*")) (deny process-exec (subpath "/Applications") (subpath "/opt/homebrew") (subpath "/usr/local"))' \
  "$fixture/check" "$res" "$fixture/support" "$home"
