#!/bin/bash
# End-to-end candidate checks; all mutable fixtures stay inside the build's private temp root.
set -euo pipefail
umask 077
build=${1:?usage: bash verify-local-candidate.sh /private/tmp/agent-radar-local.<id>}
[[ "$build" =~ ^/private/tmp/agent-radar-local\.[A-Za-z0-9]+$ && -d "$build/sources" ]]
app_dir="$build/sources/app"
node="$build/Agent Radar - LOCAL UNSIGNED.app/Contents/Resources/node/bin/node"
[[ -x "$node" ]]
printf '%s\n' '== isolated worker and six-source contract =='
/usr/bin/env -i PATH=/usr/bin:/bin HOME="$build/fixture-home" TMPDIR="$build" "$node" "$app_dir/scripts/check-local-candidate.mjs" "$build"
[[ -s "$build/selection.json" ]]
addon_source="$build/sources/app/src/providers/claude-code-process.c"
addon="$build/Agent Radar - LOCAL UNSIGNED.app/Contents/Resources/runtime/src/providers/claude-code-process.node"
if [[ -f "$addon_source" ]]; then
  [[ -f "$addon" ]]
  /usr/bin/env -i PATH=/usr/bin:/bin "$node" -e 'const addon = require(process.argv[1]); for (const name of ["peerPid", "inspect", "terminalAllowed"]) if (typeof addon[name] !== "function") throw new Error(`missing addon export: ${name}`)' "$addon"
  printf '%s\n' 'PASS bundled claude-code-process Node-API addon exports peerPid/inspect/terminalAllowed (not invoked)'
fi
printf '%s\n' '== native AppKit fixture (both orientations) =='
bash "$app_dir/scripts/check-local-native.sh" "$build"
printf '%s\n' '== frozen Swift window and exact-target regressions =='
fixtures=$(mktemp -d "$build/regression.XXXXXXXX")
mkdir "$fixtures/home" "$fixtures/tmp"
hud="$build/sources/hud"
flags=(-swift-version 6 -warnings-as-errors -framework AppKit)
isolated=(/usr/bin/env -i HOME="$fixtures/home" TMPDIR="$fixtures/tmp" PATH=/usr/bin:/bin:/usr/sbin:/sbin)
"${isolated[@]}" xcrun swiftc "${flags[@]}" "$hud/StandaloneRadarPresentation.swift" "$hud/WindowTransitionTests.swift" -o "$fixtures/window"
"${isolated[@]}" "$fixtures/window"
"${isolated[@]}" xcrun swiftc "${flags[@]}" "$hud/StandaloneRadarPresentation.swift" "$hud/InstanceTargetTests.swift" -o "$fixtures/targets"
"${isolated[@]}" "$fixtures/targets"
"${isolated[@]}" xcrun swiftc "${flags[@]}" "$hud/StandaloneRadarPresentation.swift" "$hud/UpdateCheckTests.swift" -o "$fixtures/updates"
"${isolated[@]}" "$fixtures/updates"
printf '%s\n' 'PASS local candidate verification'
