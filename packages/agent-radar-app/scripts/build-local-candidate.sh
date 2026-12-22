#!/bin/bash
# Unsigned-for-distribution local artifact only. No download, installer, signing, or launch.
set -euo pipefail
umask 077
app_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
repo=$(cd -- "$app_dir/../.." && pwd -P)
node_home=${NODE_HOME:?Point NODE_HOME at an offline Node >=22 Darwin distribution with bin/node, LICENSE, and include/node}
[[ "$node_home" = /* && -x "$node_home/bin/node" && -f "$node_home/LICENSE" && -f "$node_home/include/node/node_api.h" ]]
[[ $(uname -s) = Darwin ]]
arch=$(uname -m)
node_arch=$arch
if [[ "$arch" == x86_64 ]]; then node_arch=x64; fi
node_env=(/usr/bin/env -i PATH=/usr/bin:/bin)
node_ver=$("${node_env[@]}" "$node_home/bin/node" -p "process.versions.node")
[[ ${node_ver%%.*} -ge 22 && $("${node_env[@]}" "$node_home/bin/node" -p 'process.platform + ":" + process.arch') = "darwin:$node_arch" ]]
build=$(mktemp -d /private/tmp/agent-radar-local.XXXXXXXX)
contents="$build/Agent Radar - LOCAL UNSIGNED.app/Contents"
res="$contents/Resources"
src="$build/sources"
mkdir -p "$contents/MacOS" "$res/node/bin" "$res/runtime/src/providers" "$res/radar-core/src" "$src/app/assembly" "$src/app/scripts" "$src/hud"
# Snapshot bytes once; recorded evidence hashes the actual copied inputs, not a mutable checkout.
cp -R "$app_dir/src" "$app_dir/package.json" "$app_dir/test" "$src/app/"
cp "$app_dir/assembly/assembly.js" "$app_dir/assembly/entry.js" "$app_dir/assembly/writer-lock.c" "$src/app/assembly/"
cp "$app_dir/scripts/build-local-candidate.sh" "$app_dir/scripts/check-local-candidate.mjs" "$app_dir/scripts/local-candidate-fixture.mjs" \
  "$app_dir/scripts/check-local-native.sh" "$app_dir/scripts/LocalCandidateNativeCheck.swift" \
  "$app_dir/scripts/check-local-selection.mjs" "$app_dir/scripts/verify-local-candidate.sh" \
  "$app_dir/scripts/verify-local-install.sh" "$app_dir/scripts/install-local.sh" "$app_dir/scripts/uninstall-local.sh" \
  "$app_dir/scripts/check-packaged-providers.sh" "$app_dir/scripts/archive-local-candidate.sh" \
  "$app_dir/scripts/doctor.mjs" "$src/app/scripts/"
mkdir "$src/dsh-radar-connector"
cp "$repo/packages/dsh-radar-connector/"{client.js,index.js,package.json} "$src/dsh-radar-connector/"
mkdir "$src/core"
cp -R "$repo/packages/radar-core/src" "$repo/packages/radar-core/package.json" "$repo/packages/radar-core/test" "$src/core/"
cp "$repo/packages/radar-hud/StandaloneRadarPresentation.swift" "$src/hud/"
cp "$repo/packages/radar-hud/tests/WindowTransitionTests.swift" "$src/hud/"
cp "$repo/packages/radar-hud/tests/InstanceTargetTests.swift" "$src/hud/"
cp "$repo/packages/radar-hud/tests/UpdateCheckTests.swift" "$src/hud/"
cp "$node_home/bin/node" "$res/node/bin/node"
cp "$node_home/LICENSE" "$res/node/LICENSE"
cp -R "$node_home/include/node" "$src/node-headers"
cp "$src/app/package.json" "$res/runtime/"
cp "$src/app/src/"*.js "$res/runtime/src/"
cp "$src/app/src/providers/"*.js "$res/runtime/src/providers/"
cp "$src/app/assembly/assembly.js" "$res/runtime/src/assembly.js"
cp "$src/core/package.json" "$res/radar-core/"
cp -R "$src/core/src/." "$res/radar-core/src/"
# Bridge AppMain's existing absolute runtime/worker.js path to the real static sibling entry.
cp "$src/app/assembly/entry.js" "$res/runtime/worker.js"
/usr/bin/plutil -create xml1 "$contents/Info.plist"
for pair in 'CFBundleIdentifier dev.agent-radar.standalone.local' 'CFBundleName Agent Radar - LOCAL UNSIGNED' 'CFBundleDisplayName Agent Radar - LOCAL UNSIGNED' 'CFBundleExecutable AgentRadar' 'CFBundlePackageType APPL' 'CFBundleVersion 162' 'CFBundleShortVersionString 0.16.2'; do
  /usr/bin/plutil -insert "${pair%% *}" -string "${pair#* }" "$contents/Info.plist"
done
/usr/bin/plutil -insert LSUIElement -bool YES "$contents/Info.plist"
xcrun clang -std=c11 -D_DARWIN_C_SOURCE -Wall -Wextra -Werror -fvisibility=hidden -bundle -undefined dynamic_lookup \
  -I "$src/node-headers" "$src/app/assembly/writer-lock.c" -o "$res/runtime/src/writer-lock.node"
if [[ -f "$src/app/src/providers/claude-code-process.c" ]]; then
  xcrun clang -std=c11 -D_DARWIN_C_SOURCE -DNAPI_VERSION=8 -Wall -Wextra -Werror -fvisibility=hidden -bundle -undefined dynamic_lookup \
    -I "$src/node-headers" "$src/app/src/providers/claude-code-process.c" \
    -framework ApplicationServices -o "$res/runtime/src/providers/claude-code-process.node"
fi
swift_sources=("$src/hud/StandaloneRadarPresentation.swift" "$src/app/src/AppMain.swift")
xcrun swiftc -swift-version 6 -warnings-as-errors -O -framework AppKit \
  "${swift_sources[@]}" -o "$contents/MacOS/AgentRadar"
# Manifest the separately supplied runtime and attribution without treating either as a source file.
(cd "$res/node"; /usr/bin/shasum -a 256 bin/node LICENSE) > "$build/node-input-sha256.txt"
# Bounded known directories only. Generated hashes describe this candidate, not future rebuilds.
(cd "$src"; /usr/bin/find . -type f -print0 | /usr/bin/xargs -0 /usr/bin/shasum -a 256 | LC_ALL=C /usr/bin/sort) > "$build/source-sha256.txt"
(cd "${contents%/Contents}"; /usr/bin/find Contents -type f -print0 | /usr/bin/xargs -0 /usr/bin/shasum -a 256 | LC_ALL=C /usr/bin/sort) > "$build/candidate-sha256.txt"
{
  printf 'Kind: LOCAL UNSIGNED / development integration only (linker ad hoc signatures may exist)\n'
  printf 'Git base: '; git -C "$repo" rev-parse HEAD 2>/dev/null || printf 'unknown\n'
  printf 'Architecture: %s; bundled Node: %s\n' "$arch" "$node_ver"
  printf 'Swift source order: %s\n' "${swift_sources[*]}"
  /usr/bin/sw_vers
  xcrun swiftc --version
  xcrun clang --version
} > "$build/build-evidence.txt"
printf '%s\n' "$build"
