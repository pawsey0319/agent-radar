# 验证记录

本文件记录**这份仓库交付的字节**实际跑过什么、结果是什么。每条都写明执行环境与命令，不把未跑的项写成通过。

## 1. 独立复审（2026-12-13，非作者，绑定当前字节）

在自建 rsync 副本（1560 文件，隔离 `HOME`/`TMPDIR`，`PATH` 只含 Node 24.20.0）里严格按 README 四条命令执行：

| 命令 | 结果 |
| --- | --- |
| `node --test packages/agent-radar-app/test/*.test.mjs` | exit 0，`84 tests / 83 pass / 1 skip / 0 fail` |
| `bash packages/agent-radar-app/scripts/install-local.sh` | exit 0 |
| `node packages/agent-radar-app/scripts/doctor.mjs` | exit 0，6/6 PASS |
| `bash packages/agent-radar-app/scripts/uninstall-local.sh` | exit 0，移除 37 个文件 + receipt |

卸载后 `HOME` 为空；副本 before/after `sha256` 逐字节相同。核对时字节：根 README `ae9f75dc…c4eb`、`docs/install-for-agents.md` `b5ea10ab…a135`。

同一轮核对：申请 `docs/verify` 下的交付物清单 54/54、25/25、29/29、30/30、14/14、34/34、12/12、20/20 全部通过；旧的构建记录 SHA 只出现在标注为历史的说明里。

## 2. 本仓库（瘦身后）实跑（2026-12-13）

本仓库只保留运行所需目录，不含开发证据目录。为确认瘦身没有破坏安装路径，在同一台机器上重新跑了一遍：

- 环境：`HOME=/private/tmp/ar-stage-home`（隔离，空目录）；`NODE_HOME=/Users/pawsey/.agent-reach/runtime/node-v24.20.0-darwin-arm64`；macOS 26.6.2 arm64，Command Line Tools。
- 结果：`84 tests / 83 pass / 1 skip / 0 fail`；`install-local.sh` exit 0（构建产物 `/private/tmp/agent-radar-local.R6Kn7nA4`）；`doctor.mjs` 6/6 PASS（`app`、`arch-signature`、`bundled-node`、`sources`、`socket`、`lock`）；`uninstall-local.sh` exit 0（移除 37 个文件 + receipt），卸载后 `HOME` 为空。

## 3. 真机 DSH 来源复证

在真实 DeepSeek Harness 宿主（回环监听 52412，`/x-radar/health` eventModel 1.0.0）上用本产品的只读链路验证：`feed` 恰好 2 条 running，digest 逐一匹配运行中的会话；`done` 行不进入 running；授权前对宿主 HTTP 连接采样为 0，`discover`/`connect` 之后才出现。该次验证同时修复了两个真实缺陷：宿主端口目录过多被误判 `CONFLICT`、`lsof -Fp` 输出解析失配导致来源恒 `UNSUPPORTED`。

## 4. 不随本仓库提供的东西

- **开发仓库的历史回归门禁**（一个 109 项检查的脚本）依赖开发机既有运行状态与临时夹具，在干净副本中不保证可复现，因此不随本仓库发布；它不是用户安装路径的一部分。本仓库的验证面就是上面四条命令。
- **验收证据目录**（数十 MB 的日志与逐文件清单）留在开发工作区，不进入本仓库，避免 clone 体积失控。

## 5. 复核方式

任何人都可以按第 1 节的四条命令在干净副本里复跑；预期与上表一致。若要更严格，可先 `git clone` 到空目录，再按 README「获取源码」一节的提示词交给任意 agent 执行。
