#!/bin/bash
# AR-SA-13: remove only what the local source installer wrote (the app bundle and its receipt).
# User data under Application Support and host agent configuration are deliberately kept.
set -euo pipefail
umask 022

app_name='Agent Radar.app'
bundle_id='dev.agent-radar.standalone.local'
receipt_name='.agent-radar-install.v1.json'

info() { printf '%s\n' "$*"; }
die() { printf '错误: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法: bash packages/agent-radar-app/scripts/uninstall-local.sh [--dest <Applications 目录>]
  默认目标为 "${HOME}/Applications/Agent Radar.app"。
  只删除该 App 与本安装脚本写入的 receipt；保留 Application Support 中的授权/提醒数据、
  各 Agent 的宿主配置与其它来源。
EOF
}

dest="${HOME:-}/Applications"
while (($#)); do
  case "$1" in
    --dest)
      (($# >= 2)) || die "--dest 需要一个目录参数"
      dest=$2
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数: $1（见 --help）" ;;
  esac
done
[[ -n "${HOME:-}" ]] || die "HOME 未设置；请显式传 --dest"
[[ "${dest}" = /* ]] || die "--dest 必须是绝对路径: ${dest}"
target="${dest}/${app_name}"
receipt="${dest}/${receipt_name}"

if [[ ! -e "${target}" ]]; then
  if [[ -e "${receipt}" ]]; then rm -f "${receipt}"; info "App 不存在，已清理本安装脚本的 receipt：${receipt}"; fi
  info "未安装：${target}"
  exit 0
fi

[[ -d "${target}" && -f "${target}/Contents/Info.plist" ]] || die "目标不是 App 目录：${target}"
id=$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "${target}/Contents/Info.plist" 2>/dev/null) ||
  die "无法读取 Bundle ID，拒绝删除：${target}"
[[ "${id}" == "${bundle_id}" ]] || die "拒绝删除：${target} 的 Bundle ID 是 ${id}，不属于本项目"

if command -v pgrep >/dev/null 2>&1 && pgrep -f "${target}/Contents/MacOS/AgentRadar" >/dev/null 2>&1; then
  die "App 正在运行。请先从菜单栏退出 Agent Radar，再重跑卸载"
fi

created_dest=false
if [[ -f "${receipt}" ]]; then
  receipt_created=$(/usr/bin/plutil -extract createdDest raw -o - "${receipt}" 2>/dev/null) || receipt_created=false
  [[ "${receipt_created}" == "true" || "${receipt_created}" == "1" ]] && created_dest=true
fi

files=$(/usr/bin/find "${target}" -type f 2>/dev/null | /usr/bin/wc -l | /usr/bin/tr -d ' ')
info "移除 App：${target}（${files} 个文件）"
rm -rf "${target}"
if [[ -e "${receipt}" ]]; then
  info "移除安装 receipt：${receipt}"
  rm -f "${receipt}"
fi

kept="${HOME}/Library/Application Support/${bundle_id}"
if [[ -e "${kept}" ]]; then
  info "保留用户数据（授权、提醒账、私有 socket/锁）：${kept}"
else
  info "无 Application Support 用户数据需要保留"
fi
# Remove the Applications directory only when this install created it and it is now empty.
if [[ "${created_dest}" == true ]]; then
  rmdir "${dest}" 2>/dev/null || true
else
  info "保留安装前已存在的目录：${dest}（receipt 未记录本次创建）"
fi
info "保留各 Agent 自身配置与其它来源；本安装脚本从未改写它们。"
info "卸载完成。"
