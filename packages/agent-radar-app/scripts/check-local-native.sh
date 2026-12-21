#!/bin/bash
set -euo pipefail
umask 077
build=${1:?local candidate build path}
[[ "$build" =~ ^/private/tmp/agent-radar-local\.[A-Za-z0-9]+$ && -d "$build/sources" ]]
fixture=$(mktemp -d "$build/native.XXXXXXXX")
res="$build/Agent Radar - LOCAL UNSIGNED.app/Contents/Resources"
home="$fixture/home"
mkdir -p "$home/.local/bin"
# Keep a synthetic CLI instance in the process tree for both Hook invocations.
# Never start a host CLI. The bundled Node addon verifies this fixture's actual PID and start time.
xcrun clang -Wall -Wextra -Werror -x c -o "$home/.local/bin/claude" - <<'C'
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--version") == 0) { puts("2.1.332 (Claude Code)"); return 0; }
    if (argc != 5 || strstr(argv[1], "/private/tmp/agent-radar-local.") != argv[1]) return 2;
    pid_t child = fork();
    if (child == 0) { execv(argv[1], &argv[1]); _exit(127); }
    int status;
    if (child < 0 || waitpid(child, &status, 0) != child || !WIFEXITED(status)) return 3;
    return WEXITSTATUS(status);
}
C
chmod 700 "$home/.local/bin/claude"
# Compile the same Swift sources as the staged candidate, with a fixture entrypoint only.
awk '/^@main struct AgentRadarMain / {exit} {print}' "$build/sources/app/src/AppMain.swift" > "$fixture/AppMainWithoutEntry.swift"
swift_sources=("$fixture/AppMainWithoutEntry.swift" "$build/sources/hud/StandaloneRadarPresentation.swift" "$build/sources/app/scripts/LocalCandidateNativeCheck.swift")
xcrun swiftc -swift-version 6 -warnings-as-errors -framework AppKit \
  "${swift_sources[@]}" -o "$fixture/check"
for direction in upward downward; do
  arm=$(mktemp -d "$fixture/$direction.XXXXXXXX")
  support="$arm/support"
  if [[ $direction == downward ]]; then support="$arm/support-top"; fi
  output=$(/usr/bin/env -i PATH=/usr/bin:/bin HOME="$home" TMPDIR="$arm" LANG=C \
    /usr/bin/sandbox-exec -p '(version 1) (allow default) (deny network-outbound (remote ip "*:*")) (deny process-exec (subpath "/Applications") (subpath "/opt/homebrew") (subpath "/usr/local"))' \
    "$home/.local/bin/claude" "$fixture/check" "$res" "$support" "$home")
  printf '%s\n' "$output"
  if [[ $output != *"PASS AppKit $direction morph"* ]]; then
    step='before first banner'
    if [[ -f "$arm/last-step.txt" ]]; then IFS= read -r step < "$arm/last-step.txt"; fi
    printf 'FAIL AppKit %s: missing completion marker; last step %s (%s)\n' "$direction" "$step" "$arm" >&2
    exit 1
  fi
done
