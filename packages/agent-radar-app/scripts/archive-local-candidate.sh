#!/bin/bash
# Archive only the staged app, never HOME, evidence, fixture inputs, or the enclosing build directory.
set -euo pipefail
umask 077
build=${1:?private build root required}
[[ "$build" =~ ^/private/tmp/agent-radar-local\.[A-Za-z0-9]+$ && -d "$build" && ! -L "$build" ]]
name='Agent Radar - LOCAL UNSIGNED.app'
bundle="$build/$name"
[[ -d "$bundle" && ! -L "$bundle" ]]
version=$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$bundle/Contents/Info.plist")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
archive="Agent-Radar-v$version-LOCAL-UNSIGNED.zip"
[[ ! -e "$build/$archive" && ! -L "$build/$archive" ]]
check=$(mktemp -d "$build/unpacked.XXXXXXXX")
(cd "$build/sources" && /usr/bin/shasum -a 256 -c "$build/source-sha256.txt") > "$check/source-verify.log"
(cd "$bundle" && /usr/bin/shasum -a 256 -c "$build/candidate-sha256.txt") > "$check/bundle-verify.log"
/usr/bin/ditto -c -k --norsrc --keepParent "$bundle" "$check/$archive"
/usr/bin/ditto -x -k "$check/$archive" "$check/contents"
unpacked="$check/contents/$name"
[[ -x "$unpacked/Contents/MacOS/AgentRadar" && -x "$unpacked/Contents/Resources/node/bin/node" ]]
[[ $(/usr/bin/plutil -extract CFBundleShortVersionString raw "$unpacked/Contents/Info.plist") == "$version" ]]
[[ -z $(/usr/bin/find "$check/contents" -type l -print -quit) ]]
(cd "$unpacked" && /usr/bin/find . -type f -print0 | /usr/bin/xargs -0 /usr/bin/shasum -a 256 | /usr/bin/sed 's|  \./|  |' | LC_ALL=C /usr/bin/sort) > "$build/unpacked-sha256.txt"
/usr/bin/cmp "$build/candidate-sha256.txt" "$build/unpacked-sha256.txt"
/usr/bin/diff -qr "$bundle" "$unpacked"
/bin/ln "$check/$archive" "$build/$archive"
(cd "$build" && /usr/bin/shasum -a 256 "$archive") | tee "$build/zip-sha256.txt"
printf 'PASS v%s staged and extracted manifests identical, %s files, executable app and bundled Node\n' "$version" "$(wc -l < "$build/unpacked-sha256.txt" | tr -d ' ')"
