> **关于文中路径**：本规格写于开发工作区，文中出现的 `plugins/dsh-task-radar/**`、`packages/agent-radar/**`、`docs/DEV.md`、`docs/PRD.md`、`docs/verify/**` 属于开发工作区路径；本仓库只包含独立 App 运行所需源码（见根 `README.md` 的仓库结构），不含插件版本与验收证据目录。

# AR-SA 可复刻规格 v0.1（2026-12-11）

2026-12-11 用户已确认规格并同意按建议执行。制定：Claude Code Opus 5.5（主响应 `claude-opus-5-5-high`）；本稿整合其优先勘误。确认仅允许进入实施，不代表已经通过真机或批准发布。

## 1. 安装与写域

下载签名 DMG → 安装 → 独立启动 → 点击「发现并接入」→ 查看各源预览 → 授权所选来源及系统弹窗 → 分别显示结果。不需要 DSH 或选择宿主模式。运行列表、接入诊断分开。真实安装、在线、历史均不得冒充运行任务。

| 路径 | 分工 |
|---|---|
| `packages/radar-core/{src,test}/**` | 唯一归一、去重、状态与投影、确定性回放 |
| `packages/agent-radar/src/{constants.js,index.js,adapters/*.js}` | 来源探测、授权、撤销、订阅及动作路由 |
| `packages/radar-hud/**` | 共用呈现层；胶囊默认、可选宠物 |
| `packages/agent-radar-app/**`（候选路径） | 独立 App 生命周期与签名安装包 |
| `plugins/dsh-task-radar/**` | 兼容基线，当前只读；若 DSH 交换需要修改插件，另行确认范围 |
| `docs/DEV.md`、`docs/verify/ar-sa/**` | 复刻与验收；历史 PRD 保留 |

用户级 App 自有数据只写 `~/Library/{Application Support,Logs,Caches}/<BundleID>/` 和 `~/Library/Preferences/<BundleID>.plist`；登录启动仅在用户启用后。宿主日志只读；宿主配置只写授权预览中有路径、差异和所有权标记的条目。不代登、不接管账号，不读存储的凭据、Keychain、浏览器 Cookie；默认不申请完全磁盘访问、辅助功能、录屏。App 名、Bundle ID、最低 macOS 待确认。

## 2. 六源及逐源验证（全部待真机）

已有行为是仓库证据，不是本 App 验收。打开 App、精确恢复、派发、审批/作答分别声明；未知能力置灰并说明，不将打开 App 宣称为精确恢复。DSH 缺席不得阻断其他五源；安装但无结构化通道的豆包（历史单次 toast）与 Comate（unsupported）不计入。

| 来源 | 通道 / 动作边界 | 真机断言 |
|---|---|---|
| Claude Code (t8) | hooks，用户级配置写入；精确恢复、派发、审批待证据 | 开始、运行、等待、结束应正确上报；验证行定位、hooks 幂等与撤销 |
| Codex (t9) | 链式 notify / hooks + rollout；`codex://threads/<id>` 候选；派发、审批待证据 | 保留已有通知链；独立线程、子任务；真机精确跳转或显式降级 |
| Claude Desktop (t10) | 独立只读索引；现有仅跳回 App，不提供内联回执 | 与 CLI 同标题不串索引、状态、行或计数；无明确失败时长任务为进行中或未知，不因静默判失败 |
| WorkBuddy (t11) | 只读审计，观察待批准，不代理审批、保证终态或推断成功 | 等待只提醒一次；没有明确终态时结果未知 |
| DuMate (t12) | 只读结构化日志，`dumate://session/<ref>` 候选；派发/批准待证据 | 并发子任务归根，孤儿不入列；测精确跳转或显式降级 |
| DSH (t13，可选) | 平级接入；交换通道候选；宿主既有能力不承诺可从独立 App 调用 | 有/无 DSH 两种场景；前者验证既有提醒、调用边界及去重，后者其余五源不受影响 |

证据：[`constants.js`](<../../packages/agent-radar/src/constants.js#L16-L17>)、[`index.js` 独立装配](<../../packages/agent-radar/src/index.js#L76-L108>)、[宿主注册及只读通道](<../../plugins/dsh-task-radar/index.js#L2302-L3378>)、[精确恢复与根会话历史约束](<../PRD.md#L230-L234>)。

## 3. 接入与会话契约

Adapter：`detect()` → `plan(): {reads,writes:[{path,marker,beforeHash,diff}],dialogs,risks}` → `apply(plan,consent)` → `subscribe(cursor,emit)`；另有 `capabilities()`, `invoke(action,ref)`, `revoke(contribs)`。探测无写入。应用逐源事务，预览后检查散列和宿主版本，临时文件原子替换并回读；配置漂移则拒绝写、刷新预览，单源失败仅回滚自身。既有标记不重复插入；保留第三方链。撤销解绑订阅并移除自身标记，冲突时显示待处理；卸载不动原有配置或账户，直接丢入废纸篓时挂钩空操作（候选 ≤50ms）。

诊断：未安装 / 已安装未运行 / 只探测 / 权限不足 / 已连接 / 不支持，可附版本冲突、部分授权等原因。Core `normalize → reduce → project`；事件最小字段 `{src,sessionId,parentId?,eventId?,seq?,ts,kind,state}`，来源空间不混用。结构化证据确认独立根才入列表；子信号归根、成员仅内嵌，孤儿和身份未知仅诊断。运行 ⇄ 等待（审批/输入）→ 明确终态（完成/失败/取消）；陈旧或断连为 `stale`，置灰、不计数、不是失败；重连续游标，新轮新 epoch。冷启动历史回放无通知；`src|sessionId|eventId` 去重（无事件 ID 使用稳定事件散列），用序号或时间拒绝乱序回退；提醒键为 `root|epoch|waiting:reqId` 或 `root|epoch|terminal`，终态提醒不因重启重发。陈旧时间窗口按来源定，候选 30 分钟；孤儿保留候选 10 秒后归诊断，不提升。

## 4. 两种外观

默认胶囊；宠物作为可选形态，可以附加开启，不能替代必交付胶囊，无第三种形态。两种形态共享投影、动作、键盘焦点顺序和门禁；每项读屏「来源·标题·状态·时长」，状态不能只靠颜色，支持减少动态与高对比。列表动作必须与逐源权限一致；接入诊断为独立入口，不混入会话计数。

## 5. 真机步骤与发布门禁

- **G-INST / G-SIGN / G-PRIV**：干净无 DSH macOS 安装候选 DMG；另测装有 DSH。记录系统、架构、版本及来源配置白名单哈希，依次试一键接入、拒绝一个来源、重试、逐源撤销、卸载和直接拖入废纸篓。撤销后仅允许明确导出的自有留存；原有配置和凭据不得改变。检查 `codesign --verify --deep --strict -v`、`spctl -a -t exec -vv`、`xcrun stapler validate`、Hardened Runtime 与 entitlements；不得自动部署或上传公证。
- **G-AUTH / G-CORE / G-SRC-id**：每源先未安装、已装未运行、在线但未授权，再核对授权预览和弹窗；创建有结构化证据的根与子，触发该源实际可观察的等待与终态；执行已验证动作；断连/重连、连点三次接入、撤销并对照基线。逐源补测表中专项。没有证据的终态不能作成功。负向测试覆盖安装/在线不入列、历史不提醒、孤儿不提升、没有可信事件不能标运行/失败。
- **G-A11Y**：两形态同一 fixture 检查键盘、VoiceOver、对比、减少动态与一致投影；可用独立 QA。
- **G-LOAD**：L1 Claude Code/Codex/DuMate/WorkBuddy 各 4 并发，未知终态单列；L2 Claude Code 与 Desktop 同目录、同标题共 8，Codex 同仓库 8；L3 注入 10% 重复、5% 乱序、断连 30 秒、负载期间冷启。测试默认胶囊与启用宠物，分别测共享投影；同机接电，记芯片及内存，预热 5 分钟，记录固定种子、随机来源顺序；每组合回放至少 30 次、真机至少 5 次，全部上报并逐源统计。标记 T0 来源信号（文件 mtime 为近似需注明）→ T1 adapter → T2 projection → T3 UI/A11y → T4 通知。候选阈值：hook T0→T3 p50≤300ms、p95≤1s、p99≤2s；日志 p95≤轮询间隔+1s；误计数、误提升、重复或漏报可证提醒 0；闲时平均 CPU≤1%、负载 p95≤10%、RSS≤250MB，1h FD/线程增长≤5%，hook≤100ms。阈值待用户确认，不得在验收失败时改阈值或跳测。
- **G-PROC**：自动归类 ENV / PERM / VERSION / ADAPTER / CORE / UI / TEST / FLAKE（最后一类至少三次重跑证据），只在写域内最多修两轮，重跑失败项、全 G-CORE、受影响来源，再由非作者独立复审；超界即停并报告。用户确认规格不等于真机或发布许可。

证据路径 `docs/verify/ar-sa/<gate>/<date>-<runId>/`：`manifest.json` 含提交、候选包散列、硬件、系统与源版本、执行人、种子、判定；`steps.md`、`metrics.csv`、`summary.json`、配置前后 diff、脱敏截图/日志、`review.md`。缺结果或包无法对应已审字节即阻断；缺失、失败、待真机均不是通过。不自动发包、打 tag 或上线。
