#!/bin/bash
# Use a private directory with symlinks to the actual staged runtime. Keep test files out of the app.
set -euo pipefail
umask 077
build=${1:?private candidate root required}
[[ "$build" =~ ^/private/tmp/agent-radar-local\.[A-Za-z0-9]+$ && -d "$build/sources" ]]
resources="$build/Agent Radar - LOCAL UNSIGNED.app/Contents/Resources"
fixture=$(mktemp -d /private/tmp/ar-prov.XXXXXXXX)
[[ "$fixture" =~ ^/private/tmp/ar-prov\.[A-Za-z0-9]+$ ]]
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/home" "$fixture/tmp" "$fixture/runtime"
cp -R "$build/sources/app/test" "$fixture/runtime/"
ln -s "$resources/runtime/src" "$fixture/runtime/src"
ln -s "$resources/radar-core" "$fixture/radar-core"
ln -s "$build/sources/dsh-radar-connector" "$fixture/dsh-radar-connector"
# The DSH tests deliberately create a mode-0644 file inside their private temp directory.
umask 022
env -i HOME="$fixture/home" TMPDIR="$fixture/tmp" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  "$resources/node/bin/node" --test --test-concurrency=1 "$fixture/runtime/test/"{codex,codex-navigation,dumate,workbuddy,claude-desktop,dsh,dsh-default,dsh-sqlite,dsh-connector}.test.mjs
