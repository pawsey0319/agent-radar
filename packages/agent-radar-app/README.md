# Agent Radar · 独立宿主 v1 接口

依据 [AR-SA 规格](<../../docs/specs/agent-radar-standalone.md>)。此包是独立装配骨架：没有 DSH 进程、插件、模式选择、真实适配器、旧 registry 或第三方网络服务依赖。当前无生产 `assembly.js`；缺 `projection` 时 `feed.ok=false`、`code=PROJECTION_UNAVAILABLE`，绝不以空任务列表冒充可用生产宿主。六个 provider 的真实实现、Core、签名安装包及真机验收分别交付。App 名、Bundle ID、最低系统仍待确认，不在这里预设发布值。

## 生命周期和安装装配

[AppMain.swift](<src/AppMain.swift>) 和 [StandaloneRadarPresentation.swift](<../radar-hud/StandaloneRadarPresentation.swift>) 合并编译成 AppKit 可执行文件。候选集成须把固定版本 Node 放于 `Contents/Resources/node/bin/node`，本包 JS 放在 `Contents/Resources/runtime/`，同时放置 [package.json](<package.json>)（ESM）、静态 `assembly.js` 和所需本地模块。`assembly.js` 导出 `createAssembly({appSupportDirectory})` → `{adapters, projection}`（可 async）；切勿从环境、UI 参数或 URL 选择装配模块。由 AppKit 从 Bundle ID 求得自有 Application Support 目录；JSON 持久记录只包含来源、授权范围和所有权选择器，不存预览原文、配置哈希、账户、凭据或任务内容。未启用登录项，没有 dylib/OS 权限跳过或自动部署。

```sh
npm --prefix packages/agent-radar-app test
swiftc -swift-version 6 -typecheck packages/agent-radar-app/src/AppMain.swift packages/radar-hud/StandaloneRadarPresentation.swift
```

App 用绝对路径拉起一名子进程和私有 stdin/stdout；无 HTTP、用户可输入的 worker 路径或 DSH URL 发现。App 退出等待 worker 清理；超时后终止。停止不等于撤销：已授权来源可在下一次启动恢复只读订阅，当前进程内断线可经发现重连；旧 hooks 不在启动流程中重写。进程崩溃、拖入废纸篓后的 hook 安静退出、签名及 DMG 由集成和逐源真机验证覆盖。

## Adapter v1（逐源负责）

[运行时](<src/runtime.js>) 导出 `createRuntime({adapters, projection, store, onDiagnostics, onFeed, onNotifications})`；`start()`, `stop()`, `discover()`, `connect(selections)`, `revoke(src)`, `invoke(src,action,ref)`, `diagnostics()`, `feed()`。声明只注册一次的 provider ID：`claude-code` / `codex` / `claude-desktop` / `workbuddy` / `dumate` / `dsh`（可选）。不要复用 `claude` 作为 Desktop 和 CLI 的身份键；没有注册就是明确 `NO_ADAPTER`，不是伪造的真机探测。每个方法可同步或 async；超时/错误局限于单源，不能依赖并发调用其他来源。

| Adapter 函数 | 契约 |
|---|---|
| `detect(ctx)` | `{installed:boolean, running?:boolean, supported?:boolean, version?:string}`，探测不读会话内容、不写、不弹授权。写配置的来源必须返回可重验版本。 |
| `plan(ctx)` | `{reads:string[], writes:{path,marker,beforeHash,diff}[], dialogs:string[], risks:string[]}`。规范绝对路径；marker 属于 `agent-radar:<source>` 命名域、要求来源唯一；beforeHash 为原始字节 SHA-256（小写），文件不存在才用 `null`。diff 脱敏，只放预计变更，不包括整份宿主配置。有写入才列 writes；自有项已在位时返回空 writes，仍可声明 reads。预览无写入或授予系统权限。 |
| `apply(plan,consent,ctx)` | 仅授权方可应用；`consent={src,planId,allow:true,version}`。返回本次验证的贡献 `[{path,marker}]`，只读返回 `[]`。**适配器**在原子替换的最后时点重新比对版本 / beforeHash，校验路径和文件类型，不跟随非法符号链接，保留第三方链、回读验证，失败只回滚自身。运行时也在应用前重探，不能代替适配器自己的并发检查与事务。 |
| `subscribe(cursor, emit, ctx)` | 返回 `{unsubscribe()}`。`emit(event,{cursor?,replay:boolean})` → 是否已经接受；来源身份由运行时绑定，未知/不匹配拒绝，连接前事件有界缓存、连接失败丢弃，停止/断连/撤销后旧回调立刻失效。冷启动 `cursor=undefined` 时应区分历史回放与新信号；重连得到本进程上次接收后的不透明、可 structuredClone 游标。适配器须实现可取消的单源读取、捕获异步异常并 `ctx.disconnect(code)`，而不是伪造终态。 |
| `capabilities(ctx)` / `invoke(action,ref,ctx)` | 能力是 action ID 数组；运行时 V1 只允许 `open`、`resume`（需真实证据并在当前 Core 行中有效）。`dispatch/approve/answer` 保留但不调用；不把 open 改名 resume、不通过剪贴板或 UI 代替未支持动作。引用为不透明 ID，由适配器再按来源验证并用本地 API/参数化方式打开。 |
| `revoke(contribs,ctx)` | 仅按 `[{path,marker}]` 审核、移除 Radar 自有贡献；包括崩溃或部分应用后标记可能不存在的项，幂等处理。没有贡献的只读来源仍获得空数组。冲突抛 `contractError('CONFLICT')`，不得静默覆盖用户配置，不修改账户。 |

`ctx={src,phase,signal,detection,disconnect}`；每个可能延时阶段须响应 `AbortSignal`，在发生任何外部效果前再次检查；订阅期间保存信号并及时清理。遇到不可取消写操作，不能在超时后继续改配置。运行时写前做最小授权日志（pending），失败保留为可撤销而非继续订阅；仅适配器清理确认后删除授权。错误使用 `contractError(code)`，例如 `PERMISSION_DENIED` / `VERSION_CHANGED` / `CONFIG_DRIFT` / `CONFLICT` / `OFFLINE`；异常原文和堆栈不会传到诊断。白名单路径、原子写和授权范围是对受信模块的契约；运行时不是进程级沙盒，不允许加载不受信代码。

## radar-core 注入与 HUD

只注入一个同步 Core `projection`，不在 App 层归约、去重、合成失败、计数或发明任务。约定：

- `ingest(event,{replay})`：`{src,sessionId,parentId?,eventId?,seq?,ts,kind,state,...}` 在源空间内处理，`ts` 是 epoch ms，发送历史必须 `replay:true`，重连补历史不得重复提醒。`parentId` 为空不等于可信根，真实结构化证据、事件顺序、epoch、去重、长任务与 stale 全归 Core。状态安装/运行探测不会调用 ingest。
- `setSourceConnected(src,connected)`：连接建成与失效通知，不是任何会话的开始/完成证据；断开旧回调被屏蔽，Core 将现有活动置为 stale，不冒充失败。
- `snapshot()`：现有 HUD 根形状 `{ok:true,counts:{running,approvals,doneUnread,pending},items}`；`items` 根元素 `{kind:'session', id, src, ref, title, status, updatedAt, startedAt?, finishedAt?, actions:string[], children?}`。时间为 epoch ms；可选子项只能内嵌。`status`：`running/needs-approval/needs-answer/done/failed/canceled/stale/unknown`。不连通/未装配返 `ok:false`。Core 负责事件后快照；若以后需要无事件的纯时钟刷新，在装配层明确设置时钟推送，不能推测任务状态。
- `drainNotifications?()`：原子取走已判定且未发过的 `{id,src,title,body}` 数组，Core 拥有跨进程幂等账，App 不由会话行推断提醒。启动历史静默。

## 本地 pipe 协议 v1

换行隔开的 UTF-8 JSON。请求 `{id,method,params}`，成功 `{id,ok:true,result}`，失败 `{id,ok:false,code}`；可并行处理不同来源，以 `id` 匹配回复。推送是 `{event:'diagnostics'|'feed'|'notifications',data}`；只有 worker 可写 stdout。

- `diagnostics` / `discover`：按六源顺序返回 `{src,label,state,reason,version?,running?,authorized,revokePending,actions,plan?}`，状态枚举 `not-installed/not-running/detected/permission-denied/connected/unsupported`。启动 `NOT_CHECKED`；可授权时 `plan` 含 `planId` 与上述展示字段。诊断和任务快照独立。`discover` 不授予/升级权限，允许恢复已有且未扩展授权范围的订阅。
- `connect {selections:[{src,planId,allow:true}]}`：仅授权逐源，跳过或 `allow:false` 无写入，返回全部逐源诊断；无需 DSH。计划与显示内容及版本绑定，过期/不匹配/漂移时拒绝并要求重览；已连同计划重复点击不会再次安装。
- `revoke {src}`：返回单源诊断；`revokePending:true` 代表存在未确认的清理，UI 不应宣称撤销完成。`invoke {src,action,ref}`：成功只返回 `{invoked:true}`，不是对启动、任务或账户操作的保证。
- `feed` 返回 Core 快照，`stop` 清理并关闭输入。输入 EOF 及进程信号也触发停止。

可复用合成夹具：[providers.mjs](<test/fixtures/providers.mjs>)（协议适配器、投影及根事件）；[pipe-child.mjs](<test/fixtures/pipe-child.mjs>)（真实子进程标准管道、假源与假投影）；[runtime.test.mjs](<test/runtime.test.mjs>)（端到端连接样例）。夹具是可重放的合约样本，不替代逐源测试，不包含用户数据。
