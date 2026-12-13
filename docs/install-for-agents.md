# 让任意 agent 安装 Agent Radar

Agent Radar 以**源码**分发：安装脚本在本机构建一个 ad-hoc 未签名的本地 App。全程不需要 Apple 开发者证书、公证、Gatekeeper 放行、管理员权限或应用商店；也不需要预先安装 DSH。

## 前提

- **Apple Silicon Mac**。本项目只在 arm64 上构建和验证；Intel 路径未验证，不作为支持承诺。
- 已安装 Command Line Tools：`xcode-select -p` 返回路径；没有时脚本会提示 `xcode-select --install`。
- Node.js ≥ 22 的官方 macOS 发行包，根目录含 `bin/node`、`LICENSE`、`include/node/node_api.h`。设置 `NODE_HOME` 指向它；未设置时脚本会尝试从 PATH 中的 `node` 推导，不满足时打印下载地址和下一步。
- 已获取源码，二选一：`git clone https://github.com/pawsey0319/agent-radar.git`（带 `.git`），或从 GitHub 仓库页 **Code → Download ZIP** 下载后解压。下面的命令都在源码根目录执行；ZIP 副本没有 `.git`，构建证据的 `Git base` 记为 `unknown`，不影响构建/安装。

## 获取源码（二选一）


```bash
# A. git clone（带 .git）
git clone https://github.com/pawsey0319/agent-radar.git
cd agent-radar
```

```bash
# B. GitHub 仓库页 Code → Download ZIP；解压后进入目录
# 目录名以浏览器下载为准，通常形如 agent-radar-main
unzip agent-radar-main.zip
cd agent-radar-main
```

两条路径的后续命令完全相同。ZIP/tarball 没有 `.git`，`build-evidence.txt` 的 `Git base` 为 `unknown`，这是预期值，不是失败。

## 复制给 agent 的中文提示词

> 请在当前仓库根目录安装 Agent Radar。先阅读 `docs/install-for-agents.md`，确认 `xcode-select -p` 成功、`node -v` 为 v22 或更高（若使用离线发行包，设置 `NODE_HOME` 指向其根目录）。然后依次执行：
>
> ```bash
> bash packages/agent-radar-app/scripts/install-local.sh
> node packages/agent-radar-app/scripts/doctor.mjs
> ```
>
> 安装成功后 App 位于 `~/Applications/Agent Radar.app`。把 doctor 的 6 项 PASS 原样报告给我；任何 FAIL 或非零退出码都不要忽略，也不要用 sudo、关闭 Gatekeeper、`xattr` 或手工复制 App 来绕过。需要卸载时执行：
>
> ```bash
> bash packages/agent-radar-app/scripts/uninstall-local.sh
> ```
>
> 卸载只删除该 App 和安装 receipt，保留 `~/Library/Application Support/dev.agent-radar.standalone.local/` 中的授权/提醒数据，以及各 Agent 自己的配置。安装或自检失败时，把脚本最后 10 行输出和退出码报告给我。

## English prompt to copy to an agent

> Install Agent Radar from the root of this repository. Read `docs/install-for-agents.md` first, then verify `xcode-select -p` succeeds and `node -v` is v22 or newer (set `NODE_HOME` to the root of an official offline distribution if needed). Run, in order:
>
> ```bash
> bash packages/agent-radar-app/scripts/install-local.sh
> node packages/agent-radar-app/scripts/doctor.mjs
> ```
>
> On success the app is at `~/Applications/Agent Radar.app`. Report the six doctor PASS lines verbatim. Do not ignore a FAIL or a non-zero exit code, and do not use sudo, disable Gatekeeper, run `xattr`, or copy the app by hand to work around a failure. To uninstall:
>
> ```bash
> bash packages/agent-radar-app/scripts/uninstall-local.sh
> ```
>
> Uninstall removes only the app bundle and the installer receipt; it keeps Application Support data (consents, reminder ledger) and every agent's own configuration.

## 命令与脚本对应关系

| 命令 | 作用 | 退出码 |
|---|---|---|
| `bash packages/agent-radar-app/scripts/install-local.sh` | 检查 CLT/Node → 调用 `build-local-candidate.sh` 构建 → 安装到 `$HOME/Applications/Agent Radar.app`；已安装且校验通过时不动文件 | 0 成功；非 0 缺依赖/构建失败 |
| `bash packages/agent-radar-app/scripts/install-local.sh --dest <目录>` | 安装到指定 Applications 目录（目录不存在时创建） | 同上 |
| `node packages/agent-radar-app/scripts/doctor.mjs` | 只读检查 App、架构/ad-hoc 签名、内置 Node、六源注册、私有 socket、残留锁 | 0 全部 PASS；1 有 FAIL |
| `node packages/agent-radar-app/scripts/doctor.mjs --app <App 路径>` | 检查指定 App | 同上 |
| `bash packages/agent-radar-app/scripts/uninstall-local.sh` | 只移除本安装器写入的 App 与 receipt；保留用户数据/宿主配置 | 0 成功或未安装；非 0 拒绝删除非本项目 App/App 运行中 |

首次启动由用户在自己桌面执行安装输出中的 `open "$HOME/Applications/Agent Radar.app"`；App 只驻留菜单栏。安装器不改写任何 Agent 的 hook 或配置；hook 只在 App 内逐源授权时由适配器写入，卸载不会擅自重写这些宿主文件。

## 验证（干净副本可直接执行）

在全新 clone 或 ZIP 解压副本的根目录、隔离 HOME 下，下面四条命令都可以直接执行，不需要 `/private/tmp` 历史夹具或开发机残留：

```bash
node --test packages/agent-radar-app/test/*.test.mjs
bash packages/agent-radar-app/scripts/install-local.sh
node packages/agent-radar-app/scripts/doctor.mjs
bash packages/agent-radar-app/scripts/uninstall-local.sh
```

预期结果：测试为 `84 tests / 83 pass / 1 skip / 0 fail`；install、doctor、uninstall 均 exit 0，doctor 六项全部 PASS。最后一条会卸载本次安装，验证后如需使用请重新安装。

### 仓库内部门禁（不是新用户步骤）

开发工作区里那套 109 项历史回归检查依赖开发机的运行状态与临时夹具，在干净副本中不保证可复现，**不随本仓库发布**；它不是用户安装路径的一部分。本仓库的完整验证面就是上面的命令。

## 交付文件 SHA-256（当前字节）

| 文件 | SHA-256 |
|---|---|
| `packages/agent-radar-app/scripts/install-local.sh` | `08d5e5a4590cb76f537e5150f83d1030d39175a79b6a04a0fd3e7ee738395a79` |
| `packages/agent-radar-app/scripts/uninstall-local.sh` | `588e86b8c13fc4d20de01f69eea885f6591793c0617a95746add21384345d6d4` |
| `packages/agent-radar-app/scripts/doctor.mjs` | `c47ab7d5b3d39aea8acbeaa23ca0d16fbe24eb99541a6e1643ff2861cb28c038` |

本文件的 SHA 与交付文件清单见仓库根 `README.md`，实跑记录见 `docs/verification.md`。修改任何交付文件后必须重算，不能沿用旧值。

## 失败时 agent 应做什么

1. 原样保留脚本输出（尤其 `错误:` 行）和退出码。
2. `xcode-select --install` 后等安装完成，再重跑安装脚本。
3. Node 缺失或版本不足时，从 https://nodejs.org/en/download 取得官方 macOS 发行包，解压后 `export NODE_HOME=...`，不要只下载单个 `node` 二进制。
4. 不要用 `sudo`、`xattr -d com.apple.quarantine`、关闭 SIP/Gatekeeper 或手工复制 App 绕过；源码分发路径不需要这些操作。
5. 若 doctor 报 FAIL，按输出中的具体项处理；不要删除 Application Support 数据来“修复”签名或 socket 检查。

## 已知限制与证据

- 当前已知限制（WorkBuddy、DuMate、纯键盘无障碍、整管上界、ad-hoc 签名）见仓库根 `README.md` 的“已知限制”。
- 安装路径的隔离实测与逐字节记录：`docs/verification.md`。
- 已知限制与能力边界：`docs/known-limitations.md`。
