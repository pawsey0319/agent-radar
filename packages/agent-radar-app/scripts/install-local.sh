#!/bin/bash
# AR-SA-13: agent-executable source install. Builds with the repo's own build script,
# installs an unsigned local app, and never touches host agent configuration.
set -euo pipefail
umask 022

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(cd -- "${script_dir}/../../.." && pwd -P)
build_script="${script_dir}/build-local-candidate.sh"
app_name='Agent Radar.app'
build_name='Agent Radar - LOCAL UNSIGNED.app'
bundle_id='dev.agent-radar.standalone.local'
receipt_name='.agent-radar-install.v1.json'

info() { printf '%s\n' "$*"; }
warn() { printf '提示: %s\n' "$*" >&2; }
die() { printf '错误: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法: bash packages/agent-radar-app/scripts/install-local.sh [--dest <Applications 目录>] [--force]
  默认安装到 "${HOME}/Applications/Agent Radar.app"。
  需要 Command Line Tools、Node >= 22 的离线发行包（bin/node、LICENSE、include/node）。
  NODE_HOME 指向该发行包根目录；未设置时尝试从 PATH 中的 node 推导。
  --force  已安装时重新构建并覆盖（App 必须未运行）。
EOF
}

dest="${HOME:-}/Applications"
force=0
while (($#)); do
  case "$1" in
    --dest)
      (($# >= 2)) || die "--dest 需要一个目录参数"
      dest=$2
      shift 2
      ;;
    --force) force=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数: $1（见 --help）" ;;
  esac
done
[[ -n "${HOME:-}" ]] || die "HOME 未设置；请在真实用户会话中运行，或显式传 --dest"
[[ "${dest}" = /* ]] || die "--dest 必须是绝对路径: ${dest}"
target="${dest}/${app_name}"
receipt="${dest}/${receipt_name}"

app_is_ours() {
  local app=$1 plist="$1/Contents/Info.plist" id
  [[ -d "${app}" && -f "${plist}" && -x "${app}/Contents/MacOS/AgentRadar" ]] || return 1
  id=$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "${plist}" 2>/dev/null) || return 1
  [[ "${id}" == "${bundle_id}" ]]
}

write_receipt() {
  local created_dest=$1 tmp="${receipt}.tmp.$$"
  printf '{"version":1,"app":"%s","bundleId":"%s","createdDest":%s,"source":"packages/agent-radar-app/scripts/install-local.sh"}\n' \
    "${app_name}" "${bundle_id}" "${created_dest}" > "${tmp}" ||
    die "无法写入安装 receipt：${receipt}"
  mv -f "${tmp}" "${receipt}" || die "无法原子更新安装 receipt：${receipt}"
}

print_launch() {
  info "首次启动：open \"${target}\""
  info "App 只驻留菜单栏；源码分发路径没有 quarantine，不需要 Gatekeeper 放行或签名证书。"
  info "自检：node \"${repo}/packages/agent-radar-app/scripts/doctor.mjs\" --app \"${target}\""
  info "卸载：bash \"${repo}/packages/agent-radar-app/scripts/uninstall-local.sh\" --dest \"${dest}\""
}

# Idempotent: an installed, verified bundle is left byte-for-byte untouched.
if [[ -e "${target}" && ${force} -eq 0 ]]; then
  if app_is_ours "${target}"; then
    info "已安装且校验通过：${target}"
    info "未重新构建、未覆盖任何文件（幂等）。需要重建请加 --force。"
    if [[ ! -e "${receipt}" ]]; then
      # Receipt was removed after installation. Repair it without touching the app.
      # createdDest is conservatively false, so uninstall will not remove a pre-existing dest.
      write_receipt false
      info "补写缺失的安装 receipt（未改动 App；createdDest=false，卸载时保留已存在的目录）"
    fi
    print_launch
    exit 0
  fi
  die "目标已存在但不是本项目的 Agent Radar：${target}；请移走或换 --dest"
fi
if [[ -e "${target}" ]]; then
  app_is_ours "${target}" || die "拒绝覆盖非本项目 App：${target}"
fi

command -v xcode-select >/dev/null 2>&1 || die "找不到 xcode-select。请先安装 Command Line Tools：xcode-select --install"
if ! xcode_path=$(xcode-select -p 2>/dev/null) || [[ -z "${xcode_path}" ]]; then
  die "未检测到 Command Line Tools。请运行：xcode-select --install（完成后重开终端再执行本脚本）"
fi
command -v xcrun >/dev/null 2>&1 || die "找不到 xcrun。请运行：xcode-select --install"
xcrun --find clang >/dev/null 2>&1 || die "clang 不可用。请运行：xcode-select --install"
xcrun --find swiftc >/dev/null 2>&1 || die "swiftc 不可用。请运行：xcode-select --install"

node_home=${NODE_HOME:-}
if [[ -z "${node_home}" ]]; then
  if node_path=$(command -v node 2>/dev/null) && [[ -n "${node_path}" ]]; then
    node_home=$(cd -- "$(dirname -- "${node_path}")/.." && pwd -P)
    warn "NODE_HOME 未设置，使用 PATH 中 node 的前缀：${node_home}"
  else
    die "找不到 Node >= 22。请从 https://nodejs.org/en/download 下载 macOS 官方发行包（不要只装单个二进制），解压后执行：export NODE_HOME=/绝对路径/node-v22.x.x-darwin-arm64，再重跑本脚本"
  fi
fi
[[ "${node_home}" = /* ]] || die "NODE_HOME 必须是绝对路径: ${node_home}"
[[ -x "${node_home}/bin/node" ]] || die "NODE_HOME 下缺少可执行 bin/node：${node_home}。请指向官方 darwin 发行包根目录，例如 node-v22.x.x-darwin-arm64"
node_version=$(/usr/bin/env -i PATH=/usr/bin:/bin "${node_home}/bin/node" -p 'process.versions.node' 2>/dev/null) ||
  die "无法执行 ${node_home}/bin/node。请检查 NODE_HOME 是否指向官方 Node 发行包"
node_major=${node_version%%.*}
[[ "${node_major}" =~ ^[0-9]+$ ]] || die "无法识别 Node 版本：${node_version}"
((node_major >= 22)) || die "Node 版本过低：${node_version}（需要 >= 22）。请更换 NODE_HOME 后重试"
node_platform=$(/usr/bin/env -i PATH=/usr/bin:/bin "${node_home}/bin/node" -p 'process.platform + ":" + process.arch' 2>/dev/null) ||
  die "无法读取 Node 平台信息"
host_arch=$(/usr/bin/uname -m)
[[ "${node_platform}" == "darwin:arm64" && "${host_arch}" == arm64 ]] ||
  [[ "${node_platform}" == "darwin:x64" && "${host_arch}" == x86_64 ]] ||
  die "Node 平台不匹配：${node_platform}，主机：${host_arch}"
[[ -f "${node_home}/LICENSE" && -f "${node_home}/include/node/node_api.h" ]] ||
  die "NODE_HOME 缺少 LICENSE 或 include/node/node_api.h（构建原生 writer-lock 需要）。请使用官方完整 darwin 发行包：https://nodejs.org/en/download"

created_dest=false
[[ -d "${dest}" ]] || created_dest=true
mkdir -p "${dest}" || die "无法创建安装目录: ${dest}"
staging="${dest}/.agent-radar-staging.$$"
old="${dest}/.agent-radar-old.$$"
install_swapped=0
cleanup() {
  status=$?
  trap - EXIT
  rm -rf "${staging}"
  rm -f "${receipt}.tmp.$$"
  if [[ ${status} -ne 0 && ${install_swapped} -eq 1 ]]; then
    rm -rf "${target}"
    if [[ -e "${old}" ]]; then
      mv "${old}" "${target}" || warn "自动回滚失败；旧 App 保留在 ${old}"
    fi
  elif [[ ${status} -eq 0 ]]; then
    rm -rf "${old}"
  fi
  if [[ ${status} -ne 0 && "${created_dest:-false}" == true ]]; then rmdir "${dest}" 2>/dev/null || true; fi
  exit "${status}"
}
trap cleanup EXIT
build_log=$(mktemp "${TMPDIR:-/tmp}/agent-radar-install.XXXXXX")

info "构建中（使用 ${node_home}，约 30–90 秒）…"
if ! NODE_HOME="${node_home}" bash "${build_script}" >"${build_log}" 2>&1; then
  printf '构建输出末尾：\n' >&2
  tail -n 30 "${build_log}" >&2
  die "构建失败。完整日志：${build_log}"
fi
build_root=$(grep -oE '/[^[:space:]]*agent-radar-local\.[A-Za-z0-9]+' "${build_log}" | tail -n 1)
built="${build_root}/${build_name}"
[[ -d "${built}" ]] || die "构建脚本未返回有效 App 目录（识别到：${built:-<空>}）。日志：${build_log}"
app_is_ours "${built}" || die "构建产物校验失败（Bundle ID 或可执行文件不符）：${built}"

rm -rf "${staging}"
/usr/bin/ditto "${built}" "${staging}" || die "复制构建产物失败: ${built}"
app_is_ours "${staging}" || die "暂存副本校验失败: ${staging}"

if [[ -e "${target}" ]]; then
  if command -v pgrep >/dev/null 2>&1 && pgrep -f "${target}/Contents/MacOS/AgentRadar" >/dev/null 2>&1; then
    die "App 正在运行，无法替换。请先退出菜单栏中的 Agent Radar，再重跑或加 --force"
  fi
  mv "${target}" "${old}"
  if ! mv "${staging}" "${target}"; then
    mv "${old}" "${target}" || warn "恢复旧 App 失败；旧 App 保留在 ${old}"
    die "无法将暂存 App 安装到目标目录：${target}"
  fi
else
  mv "${staging}" "${target}"
fi
install_swapped=1
write_receipt "${created_dest}"
install_swapped=0

info "已安装：${target}"
info "构建产物：${built}"
print_launch
