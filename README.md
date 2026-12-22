# Agent Radar

**独立 macOS 多 Agent 运行雷达**：菜单栏里一个不抢焦点的数字胶囊，谁在跑就显示谁——Claude Code、Codex、Claude Desktop、WorkBuddy、DuMate，以及可选的 DSH。它只读本地状态，不接管任何账号，也不需要先装 DSH。

当前是**源码分发**的开源项目，只通过 GitHub 发布，**不上架任何应用商店**。

## 这是什么

- 六源只读接入：Claude Code、Codex、Claude Desktop、WorkBuddy、DuMate、DSH（可选）。
- 菜单栏数字胶囊 + 提醒浮窗；按来源逐个预览、授权、撤销。
- 在设置中手动检查 GitHub 正式版本；发现适用于本机架构的安装包后，可点击下载，由浏览器处理。
- 每个来源独立连接；未授权、断联或能力不足时明确显示，不推断、不代批准、不代回答。
- 本地数据在 `~/Library/Application Support/dev.agent-radar.standalone.local/`；安装器不改写任何 Agent 的 hook 或账号配置。

## 获取源码（clone 或 ZIP 二选一）

两种方式得到的都是同一份源码，后续命令都在解压/克隆出的目录根执行。

```bash
# 方式 A：git clone（带 .git，build-evidence 记录真实 HEAD）
git clone https://github.com/pawsey0319/agent-radar.git
cd agent-radar
```

```bash
# 方式 B：GitHub 仓库页 Code → Download ZIP（或 tarball）
# 解压后进入目录；目录名以浏览器下载为准，通常形如 agent-radar-main
unzip agent-radar-main.zip
cd agent-radar-main
```

ZIP/tarball 副本没有 `.git`，构建证据里的 `Git base` 会写 `unknown`；这不影响构建、安装或自检。

## 安装：把下面这段复制给任意 agent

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

提示词里只出现仓库中真实存在的脚本与命令；完整的中英双语版本、参数和失败处理见 [`docs/install-for-agents.md`](docs/install-for-agents.md)。

### 检查更新

打开“设置与连接”，点击“检查更新”。应用会连接 GitHub，显示当前版本、最新正式版本和简短更新说明。若正式 Release 包含唯一匹配本机架构的 macOS ZIP 或 DMG，点击“下载更新”会在默认浏览器打开下载链接。检查不会发送会话或授权数据，也不会自动安装、替换应用或重启。

当前通过 [GitHub Releases](https://github.com/pawsey0319/agent-radar/releases) 发布源码。新版本仅含源码时，应用会提示发现新版本，但不会启用“下载更新”；请从该版本的源码重新构建。GitHub API 限流时，应用改用官方发布页确认版本；此时只提供“查看发布页”，不把页面当作已验证的安装包。开发者发布安装包时需使用 `v主版本.次版本.修订号` 标签，并在资产文件名中包含 `mac` 或 `darwin` 以及 `arm64`、`x86_64` 或 `universal`。来源链接和资产名必须对应本仓库的 Release。下载链接检查不能代替签名、公证或文件完整性验证。

### 它会执行的三条命令

| 步骤 | 命令 | 结果 |
|---|---|---|
| 安装 | `bash packages/agent-radar-app/scripts/install-local.sh` | 检查 Command Line Tools 与 Node，构建并安装到 `~/Applications/Agent Radar.app`；重复执行不会覆盖已装文件 |
| 自检 | `node packages/agent-radar-app/scripts/doctor.mjs` | 6 项只读 PASS/FAIL，全部 PASS 才 exit 0 |
| 卸载（可选） | `bash packages/agent-radar-app/scripts/uninstall-local.sh` | 只删 App 与安装 receipt，保留 Application Support 数据和其它 App |

安装完成后由用户在自己桌面首次启动：

```bash
open "$HOME/Applications/Agent Radar.app"
```

App 只驻留菜单栏；源码分发路径没有 quarantine，不需要 Gatekeeper 放行。首次打开后按来源逐个预览并授权。

## 分发形态与前提

- **从源码构建安装**：没有预编译/签名二进制，安装脚本在本机调用 `build-local-candidate.sh` 编译 Swift 与原生 worker。
- **Apple Silicon**：本项目只在 arm64 上构建和验证；Intel 路径未验证，不作为支持承诺。
- **Node.js ≥ 22**：需要官方 macOS 发行包（含 `bin/node`、`LICENSE`、`include/node/node_api.h`）；设置 `NODE_HOME` 指向其根目录，或让脚本从 PATH 中的 `node` 推导。
- **Command Line Tools**：`xcode-select -p` 必须成功；Swift 编译与 `xcrun` 由它提供。
- **不需要 Apple 开发者证书**：不签名、不公证、不需要 Gatekeeper 放行或管理员权限。
- **不上架应用商店**：只通过 GitHub 源码分发。
- **不接管任何账号**：不读取登录态、不代批准/回答、不改写 Agent 配置；hook 仅在你于 App 内逐源授权时由适配器写入。
- **不需要先装 DSH**：DSH 只是可选来源。其数据通道不可用时，雷达标注“未含 DSH”，其他已连接来源仍可工作；无连接器的完整 DSH 任务读取及精确会话跳转仍未验证。

## 已知限制（当前字节，不美化）

| 限制 | 实际影响 |
|---|---|
| **WorkBuddy 只有待批提醒级别的 surface** | 只会出现“需要你批准”的提示；没有“正在运行 / 已完成 / 失败”状态，也不进入运行计数。缺少厂商支持的只读实时会话契约，不用启发式推断补状态。 |
| **DuMate 需要真实在跑的任务** | adapter 已接线，但本机尚未完成一次受授权的真实运行验证；DuMate 真的跑任务时才应出现，当前不保证在真机上出行。 |
| **A11Y 系统级纯键盘入口未验** | 鼠标/触控板、VoiceOver 与进入详情后的 Tab/Space/Return/Esc 可用；从系统层面仅用键盘唤出面板（Control-F8）尚未在实物键盘上确认，需菜单栏图标兜底。 |
| **整管上界（A5-05）未验** | 私有管道在“读端暂停”时的整管驻留上界仍未证明；读端长时间不读时回复可能累积，不能当作生产级背压保证。 |
| **ad-hoc 签名与 quarantine** | 产物是 ad-hoc 未签名 App；本机构建不带 quarantine，但把 `.app` 拷到别的机器可能被 Gatekeeper 拦截。没有 Developer ID/公证，也没有可下载的签名包。 |

更完整的发布限定与决策见 [`docs/known-limitations.md`](docs/known-limitations.md)。这些是**未验/外部阻断**，不是已通过项。

## 验证

在全新 clone / ZIP 副本根目录、隔离 HOME 下即可执行，不需要 `/private/tmp` 历史夹具：

```bash
node --test packages/agent-radar-app/test/*.test.mjs
bash packages/agent-radar-app/scripts/install-local.sh
node packages/agent-radar-app/scripts/doctor.mjs
bash packages/agent-radar-app/scripts/uninstall-local.sh
```

测试数会随功能变化。install、doctor、uninstall 的目标均为 exit 0，doctor 6/6 PASS。最后一条会卸载本次安装，验证后如需使用请重新安装。

### 没有别的门禁脚本

开发工作区里那套 109 项历史回归检查依赖开发机的运行状态与临时夹具，在干净副本中不保证可复现，因此**不随本仓库发布**；它不是用户安装路径的一部分。本仓库的完整验证面就是上面四条命令。

## 交付文件 SHA-256（当前字节）

| 文件 | SHA-256 |
|---|---|
| `docs/install-for-agents.md` | `95126e150293effd3f53aee71605bf1826136359aac2830e8d98794b030a32e2` |
| `packages/agent-radar-app/scripts/install-local.sh` | `4ba9f1b4049f6256690ccb544948acd206f30414c7118accecbf2eca171edab3` |
| `packages/agent-radar-app/scripts/uninstall-local.sh` | `588e86b8c13fc4d20de01f69eea885f6591793c0617a95746add21384345d6d4` |
| `packages/agent-radar-app/scripts/doctor.mjs` | `c47ab7d5b3d39aea8acbeaa23ca0d16fbe24eb99541a6e1643ff2861cb28c038` |
| `packages/agent-radar-app/scripts/build-local-candidate.sh` | `e0d465835a7dc6001db89775662f3f50523506108ea34be10735f09da452e266` |

逐字节来源、干净 HOME 实跑与真机复证记录见 [`docs/verification.md`](docs/verification.md)。

## 仓库结构

```
packages/agent-radar-app/   独立 App：Swift 宿主、worker、六源 provider、安装脚本与测试
packages/radar-core/        共享核心：投影、适配器、终态账本
packages/radar-hud/         数字胶囊、会话面板与提醒卡的 Swift 呈现层
docs/specs/                 可复刻规格
docs/install-for-agents.md  给 agent 的安装说明
docs/known-limitations.md   已知限制与能力边界
docs/verification.md        验证记录
```

本仓库只包含独立 App 及其运行所需源码，不包含桌面插件版本的代码与验收证据目录。

## 进一步阅读

- 六源接入与内部结构：[`packages/agent-radar-app/README.md`](packages/agent-radar-app/README.md)
- 可复刻规格：[`docs/specs/agent-radar-standalone.md`](docs/specs/agent-radar-standalone.md)
- 验证记录：[`docs/verification.md`](docs/verification.md)
- 已知限制：[`docs/known-limitations.md`](docs/known-limitations.md)
