# `agent-suite` v2.1 架构设计文档（一核双壳 + Pi Durable 实施基准）

> **状态**：**IMPLEMENTATION BASELINE (v2.1)**，基于 `@earendil-works/pi-durable` 1.12.0 与 `pi-memory-evolution` 0.16.0 核实  
> **定位**：基于 `@earendil-works/pi-durable` 持久化执行运行时与 `pi-memory-evolution/core`（下称 `memory-core`）认知底座构建的 **24/7 个人自治代理套件**，同时与 **Pi CLI** 共享同一颗大脑，实现“终端写代码 + 后台常驻自治”双端通吃。  
> **核心哲学**：把执行持久性还给运行时，把工程精力 100% 聚焦在**证据感知记忆、确定性安全治理与 Muse 级主动工作流**上；外层仅配极简 5 视图 PWA Web 壳，绝不让治理与界面比 Agent 本身更复杂。

---

## 1. 架构范式转移：删掉什么，保留什么

从 v1.2（Pi CLI 进程外挂常驻）升级到 v2.0（Pi Durable 持久化运行时），核心收益是用运行时原语直接消灭 60% 最容易出并发 Bug 的基础设施代码：

| 机制维度 | v1.2（Pi CLI 外挂常驻） | v2.0（Pi Durable 原生底座） |
| :--- | :--- | :--- |
| **审批挂起与恢复** | 手写 `approval_requests` 冻结表 + 租约 + `replay_only` 重放器 | `beforeTool` Hook 返回 `{ sleep: { signals: [Approval.key(call.id)] } }`，信号到达原位唤醒续跑 |
| **定时与长程任务** | 外挂 `pi-pulse` + OS `crontab` + 离线补跑 | 原生 `defineTask` 状态机 + `rt.sleepUntil`，跨进程重启/跨运行时无损续跑 |
| **跨会话与多终端** | 手写 `handoffs` 表 + `instanceId` 租约 + `.notify` 监听 | 单 `Harness` 原生多 `Conversation` 互操作 + `pi.inbox` + `Conversation.watch()` 实时同步 |
| **Goal 状态一致性** | SQLite 表与 `GOAL.md` Frontmatter 分区同步 | `conversation.commit(tx => tx.doc(GoalDoc, ...))` 与对话日志原子共提交 |
| **幂等与重放** | 自建 `idempotency_keys` 覆盖全部工具 | 请求级 `requestId` 去重 + 工具声明 `replay: "safe"`；外部不可逆工具不声明 `safe`，崩溃后上游不会重跑，再次执行需重新审批 |
| **Prompt 缓存与工具发现** | 手动静态 Token 截断 | 稳定的 Habits 用 `pi.system` 差异下发，每轮变化的召回用 `beforeRequest` 附在消息末尾（保 Prompt Cache）+ 按需工具发现 |

**v2.0 保留并强化的核心护城河（Pi Durable 官方不提供）：**
1. **证据感知认知层**：`memory-core`（SQLite WAL + FTS5 + JSON1、宿主计数 Habits、可 `preview/undo` 的 Idle Dream、跨 Provider 回退）。
2. **确定性安全治理层**：L0–L3 权限策略、脚本内调用不可触发审批（`call.parent`）、按会话的致命三要素污点控制与会话隔离、Handle-based Vault 与 `SecretRedactor`、审批人身份校验 + 审批绑定参数摘要、Kill Switch 急停。
3. **Muse 级主动工作流**：两阶段 0-Token 主动巡检、`files/` 与 `hidden_files/` 物理隔离、带失败率门槛与版本回滚的技能热进化。

---

## 2. 总体拓扑：“一核双壳”双端通吃架构

两套运行时共享同一份核心代码 `pi-memory-evolution/core` 与同一份记忆库：白天在终端用 Pi CLI 写代码，傍晚合上终端后 24/7 Pi Durable 代理接管巡检与跟进，记忆、习惯与目标天然连贯。

```text
          【终端开发端：Pi CLI】                        【24/7 常驻端：Pi Durable Harness】
  +-----------------------------------+       +--------------------------------------------------+
  |  pi-memory-evolution (薄 CLI 壳)   |       |  pi-agent-suite (Node / systemd / CF DO)         |
  |  - 注册 /memory 命令与 memory_recall|       |  +--------------------------------------------+  |
  |  - 会话捕获与主题按需注入          |       |  | ext-memory     : 记忆注入 / 捕获 / Dream任务|  |
  |  - Dream 支持委托给常驻端          |       |  | ext-governance : L0-L3 / 污点 / Vault / 急停|  |
  +-----------------+-----------------+       |  | ext-autonomy   : Goal文档 / 主动巡检 / 预算 |  |
                    |                         |  | ext-channels   : Telegram/飞书 + 信号审批   |  |
                    | 共同依赖                |  | ext-foundry    : 证据蒸馏 + Registry 热加载 |  |
                    v                         |  +--------------------------------------------+  |
         +-----------------------+            |  [内置单进程托管：极简 5 视图 PWA Web 控制台]     |
         | pi-memory-evolution   |            +------------------------+-------------------------+
         | /core (memory-core)   |<------------------------------------+
         | (纯 TS，零运行时绑定)  |
         +-----------+-----------+
                     |
                     v  同机直接共享 SQLite WAL (远端部署时经轻量同步适配器)
  +----------------------------------------------------------------------------------------------+
  | ~/.pi/agent/agent-suite/                                                                     |
  |   ├── memory-evolution/     # 【原有路径零迁移】memory.sqlite (schema 7), dream.json          |
  |   ├── durable/              # durable.sqlite (Pi Durable Harness 存储与事务 Documents)        |
  |   ├── workspace/goals/      # <slug>/{NOTES.md(纯人写), files/(交付物), hidden_files/(运行态)}|
  |   ├── vault/                # 加密凭据仓 / OS Keychain 句柄映射                                |
  |   └── suite.yaml + .killswitch                                                               |
  +----------------------------------------------------------------------------------------------+
```

> **SQLite WAL 部署边界**：单机本地磁盘部署时，Pi CLI 与 Pi Durable 直接共享 `memory-evolution/` 下的 SQLite WAL；严禁将 WAL 数据库放在 NFS / SMB / 网盘同步目录下跨设备挂载。远端/云端部署（VPS 或 Cloudflare Durable Objects）时，由云端代理托管主库，本地 Pi CLI 通过轻量 `RemoteSyncAdapter`（HTTP/RPC）同步增量证据。

---

## 3. 核心工程一：`pi-memory-evolution` 无痛抽核方案

保持 `btnalit/pi-memory-evolution` 原仓库与 npm 包名不变，保证现有用户**零感知、零数据迁移、Schema 7 零破坏**。`src/memory` 对 Pi 只有类型依赖，运行时已可脱离 Pi 使用，因此不新建包，只在现有包里增加 `./core` 导出，并收窄模型接口。

### 3.1 `pi-memory-evolution/core` 宿主适配器契约
现有的 `routeCandidates`、`evolveRouted` 和 `runDream` 接收 Pi 的 `ExtensionContext`，实际只读取当前模型、可用模型列表并发起模型调用。把参数类型收窄到这三项即可解除绑定，跨 Provider 回退照常工作：

```typescript
/** 路由用到的字段：候选筛选、价格档位、窗口与输出上限、本地/远端判断 */
export interface MemoryModel {
  provider: string;
  id: string;
  baseUrl?: string;
  reasoning?: boolean;
  input?: readonly string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

/** Pi CLI 的 ExtensionContext 本身就满足它；Pi Durable 端用 pi-ai 的 Models 适配 */
export interface MemoryCoreHost<M extends MemoryModel = MemoryModel> {
  readonly model: M | undefined;
  readonly modelRegistry: { getAvailable(): M[] };
}

/** 失败时必须抛出带 FailureCode 的 EvolutionError（auth / quota / rate_limit / context_limit …），
 *  路由据此选择替补模型；usage 经 onUsage 上报，供全套件预算统计 */
export type CompleteMemory = (
  host: MemoryCoreHost,
  systemPrompt: string,
  input: string,
  signal: AbortSignal,
  onUsage?: (report: MemoryUsage) => void,
) => Promise<{ text: string; model: string; diagnostic?: Diagnostic }>;
```

* **预算与急停**：复用现有的逐次放行钩子（学习的 `CallHooks.allow`、Dream 的 `DreamOptions.allow`），不另加 `canRunBackground`。
* **捕获编排各端自理**：现有编排在 `src/index.ts`，与 Pi 事件绑定，保持不动。常驻端在 `ext-memory` 里用 `onRunEnd` 读取本次 run 的条目，再调用 `learningIntent()`、`store.capture()` 和 `evolveRouted()`。

核心保留能力与新增安全补丁：
* **保留**：`store/`（SQLite WAL + FTS5 + 衰减排序 + 备份导出）、`capture/`（需求/纠正/Compaction 提取）、`recall/`（主题相关性过滤 + 实体关联补全 + `explain()` 溯源）、`dream/`（确定性去重 + 模型合并退役 + 宿主计数 Habits + `preview/undo`）。
* **新增防投毒规则**：现有代码已保证工具输出与助手文本不会成为用户偏好，剩余入口是可能转述网页内容的会话摘要。常驻端对 `hasUntrustedInput=true` 的会话（见 4.2 B）只捕获用户本人输入的消息，不捕获摘要。

### 3.2 双端并发读写同一记忆库的保护机制
1. **Schema 版本护栏**：版本记录在 `memory.sqlite` 的 `metadata` 表（`key='schema'`）。库版本高于自身支持版本时，现有代码会拒绝打开；两端各自提示升级，且不影响对话本身。
2. **Dream 单主租约锁**：直接使用现有的 `dreamLease()`（存于 `metadata` 表，15 分钟过期，运行中续租），不新增表；并在 `suite.yaml` 提供 `dream.owner` 配置：
   * `auto`（默认）：谁抢到原子租约谁执行，另一端跳过。
   * `durable_only`（双端部署推荐）：Pi CLI 仅负责轻量实时捕获与检索，所有重度 Dream 整理与 Habits 核验交由 24/7 Pi Durable 的定时 Task 统一执行，避免编码时抢占前台配额。

---

## 4. 核心工程二：Pi Durable 上的 5 个正交 Extensions

为防止 `@earendil-works/pi-durable` 上游 API 演进导致锁死，**所有核心业务逻辑（策略引擎、污点判定、Goal 规则、巡检预检器、蒸馏统计器）均写为纯 TypeScript 模块**，仅在每个扩展最外层保留 100~150 行的薄胶水文件（`durable-adapter.ts`）对接 Pi Durable 原语。

### 4.1 `ext-memory`（记忆挂载与进化节拍器）
* **保缓存的注入**：两类内容分开处理。
  * **Habits** 很少变化，注册为 System Prompt Section `suite_habits`（Section 名只允许小写字母、数字、`_` 和 `-`），仅在内容变化时下发 `pi.system` 差异。
  * **召回记忆**几乎每轮都变，用 `GenerationTask` 的 `beforeRequest` hook 附在当次请求的消息末尾。它不写入 transcript，也不改动前面的缓存前缀。召回结果按“会话 + 最近一条用户输入”缓存，同一输入的多轮工具调用只检索一次。
  * 不把召回做成 Section：多数模型不支持会话中途的 system 更新，变化会合并进开头的 system prompt，使后面的缓存全部失效；Section 还会在 transcript 里不断累积。
* **只读工具**：注册 `memory_recall` 与 `memory_explain`（均声明 `replay: "safe"`）。
* **持久化 Dream 任务**：用 `defineTask` 实现 `suite.dream`，通过 `rt.sleepUntil(nextIdleWindow)` 每日自动苏醒执行 `memory-core.dream()`，将结果写入事务文档并推进 `lastDreamRunId` 供下游 `ext-foundry` 对账。

### 4.2 `ext-governance`（L0–L3 安全治理、污点控制与原生休眠审批）

#### A. 原生休眠审批与执行边界保护
利用 Pi Durable 的 `beforeTool` Hook 与 `ApprovalSignal` 彻底取代手写重放器：

```typescript
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

hook(ToolTask, {
  // 每次唤醒、重启或 Registry 变更都会从头重跑，因此通知与截止时间必须 memo
  beforeTool: async (call, api, ctx) => {
    // 1. 执行边界前同步检查 Kill Switch（不承诺消除微秒级竞态，但阻断未进入执行边界的副作用）
    if (isKillSwitchActive()) return { block: "POLICY_DENIED: Suite frozen by kill switch" };

    // 2. 按工具级别与会话污点决策（文档尚未创建时为 undefined，按初始值处理）
    const decision = policyEngine.evaluate(call, {
      trust: await api.snapshot(ConversationTrustDoc, api.conversationId, ctx),
    });

    if (decision.action === "block") return { block: decision.reason };
    if (decision.action === "allow") return; // L0/L1 放行

    // 3. 脚本内的调用不能等待审批：重启会中断外层脚本，审批随之作废。要求模型直接调用
    if (call.parent) return { block: "APPROVAL_REQUIRED: call this tool directly, not from a script" };

    // 4. L2/L3 审批：以参数摘要为 key，批准只对它看到的参数有效；参数一变就是新的审批
    const key = argsDigest(call.arguments); // 规范化 JSON 的 sha256 前 16 位
    const sig = await api.readSignal(ApprovalSignal, key, ctx);
    if (!sig) {
      const until = await api.memo(`approval.until.${key}`, api.now() + APPROVAL_TTL_MS, ctx);
      if ((await api.memo<boolean>(`approval.notified.${key}`, ctx)) === undefined) {
        // 推送人话预览卡片至 Web UI / Telegram / 飞书，携带 taskId 与 key
        await notifyApprovalPending(call, decision, api.taskId, key);
        await api.memo(`approval.notified.${key}`, true, ctx);
      }
      // 挂起当前 ToolTask，不占用进程，等待审批信号或 24 小时超时
      return { sleep: { signals: [ApprovalSignal.key(key)], until } };
    }
    if (sig.kind === "expired") return { block: "APPROVAL_EXPIRED" };
    if (!sig.value.allow) return { block: "APPROVAL_DENIED" };
  },
});
```

* **hook 顺序**：`ext-governance` 最后安装。它之后不能再有改写 `call.arguments` 的 `beforeTool` hook，否则会执行没人批准过的参数。
* **投递信号**：signal 本身不校验发送者，所以身份校验在宿主入口完成（见 4.4 与 5.2），通过后调用 `harness.signal(taskId, ApprovalSignal, key, { allow }, ctx)`。返回 `duplicate` 或 `closed` 时，向点击者显示“已处理或已过期”。
* **有效期 24 小时**：夜间巡检产生的审批，次日仍可处理。对时效敏感的工具在自己的 `execute()` 里检查现状，例如 `git push --force-with-lease`。
* **急停**：`FREEZE` 先落盘 `.killswitch`，再用 `harness.inspect()` 找出有 `running` 任务的会话并调用 `abort()`，中止正在生成的回复和正在执行的工具。只剩休眠审批的会话不中止，冻结期间即使被唤醒也会被第 1 步拦下。已经到达外部系统的请求无法撤回。

#### B. 致命三要素（Lethal Trifecta）污点门控
在会话级事务文档 `ConversationTrustDoc` 中维护 `{ hasPrivateContext: boolean, hasUntrustedInput: boolean }`。读过的内容会一直留在上下文里，所以标记跟随会话而不是单轮，仅在会话 reset 后清零：
* **置位规则**：加载 `ext-memory` 或读取私有文件的会话置 `hasPrivateContext`；读取外部内容的工具在返回结果前用 `api.commit()` 置 `hasUntrustedInput`。
* **纯公开网页调研**：主会话注入了个人记忆，始终带私有上下文，因此调研放进独立的 Child Conversation，不选 `ext-memory`，也不提供私有文件工具。其中只有 `hasUntrustedInput=true`，普通公开 GET/搜索保持 **L0 放行**。调研结果回流主会话时，主会话随之置 `hasUntrustedInput`。
* **三要素集齐**（`hasPrivateContext && hasUntrustedInput`）：向非白名单域名发起任何外部网络请求（含 GET）自动提权为 **L2 人工确认**，阻断 URL Query 偷渡隐私。
* **bash 与文件工具**：域名门控管不到 bash 里的 `curl`，因此直接限制 bash。无人值守巡检与调研会话用 `configure({ tools: { remove: [bash] } })` 去掉 bash，脚本也调不到它；主会话的 bash 一律 **L2**，不做命令白名单，因为 `;`、`$()` 等写法会让白名单失效。文件工具通过 Harness 的 `env` 只放行真实路径在 `workspace/` 内的读写，代理因此改不了 `suite.yaml`、`.killswitch`、`vault/` 与记忆库。

#### C. 外部不可逆工具的保守崩溃语义
* 读文件、查网页、生成本地报告标记 `replay: "safe"`，崩溃重启自动续跑。
* 发邮件、推 PR、支付、外部删除严禁标记为 `safe`。若进程在请求发出后、收到响应前崩溃，Pi Durable 重启后**不会重跑**，模型收到 `interrupted` 结果（“可能已部分执行”）。模型须如实回报，由人核实；再次调用是一次新的 L2/L3 调用，仍要重新审批。不另建审计表或状态机。

#### D. 边界注入式 Vault 与 `SecretRedactor`
* 桌面环境优先 OS Keychain，Headless Linux 支持 `0600` 权限加密密钥文件或受限环境变量主密钥。
* 模型仅传递不透明句柄（`vault://github_pat`），解密仅在工具执行的最后边界发生，明文不进入 prompt 与 transcript；`SecretRedactor` 作为最后防线兜底扫除工具输出中的明文凭据。

### 4.3 `ext-autonomy`（事务 Goal、多会话协作与两阶段巡检）
* **事务 `GoalDoc` + 物理工作区隔离**：
  * `GoalDoc`（存 `slug`、`status`、`priority`、`acceptanceCriteria`、`watermarks`、`lastAttemptAt`、`lastSuccessAt`）随对话记录在 `conversation.commit()` 中原子提交，消除双写撕裂。
  * 物理目录严格分区：`workspace/goals/<slug>/NOTES.md`（纯人写笔记，系统绝不覆盖）、`files/`（交付物原地生成，Hook 禁止写入日志/水印）、`hidden_files/`（日志 14 天轮转、草稿按需清理、水印长期保留）。
* **多会话并发与原生接管**：主对话（`root`）保持轻快响应；耗时研究或独立 Goal 派生 Child Conversation / `defineTask` 并发执行，进度经 `pi.live` 实时暴露，结果自动回流主会话 `pi.inbox`。
* **两阶段 0-Token 主动巡检（`suite.proactive_sweep`）**：
  * **Phase 1（`preflight`，0 Token）**：检查 Kill Switch、安静时段、预算余额，对活跃 Goal 跑确定性探针 `probe({ cursor, now }) -> { changed, cursor?, summary? }`，`cursor` 存于 `GoalDoc.watermarks`；无增量直接 `rt.sleepUntil(nextWindow)` 休眠。
  * **Phase 2（`deliberate`，有增量才唤醒模型）**：结合 `memory-core` 记忆与 Habits，直接把调研报告或修复补丁写入 `files/`；外发/提交自动休眠等待 `ApprovalSignal`；无实质价值则静默更新水印不打扰。
* **预算与熔断**：复用 Pi Durable `pi.usage` 叠加全套件日预算，按 `前台对话 > 异常诊断 > 记忆捕获 > Dream > 主动巡检/蒸馏` 优先级限流；`AUTH_DENIED`/`RATE_LIMIT` 立即停止重试，普通脚本报错连续 3 次熔断告警。

### 4.4 `ext-channels`（离桌审批与对外最小披露）
* **首个外部通道**：优先接入 1 个最常用私聊通道（Telegram 或飞书），将用户消息转成带 `requestId` 的 `conversation.submit()`。
* **离桌一键审批**：收到待批事件后推送带人话预览的交互卡片，回调数据只含 `taskId`、`key` 与批准/拒绝；回调强制校验 **平台鉴权 + `platformUserId` 授权白名单**，通过后直接发射 `ApprovalSignal` 毫秒级唤醒休眠任务。
* **外部 Side Chats 最小披露（Discretion）**：面向群聊或第三方联系人创建隔离 Side Conversation，加载独立 `discretion-policies.yaml`，严禁泄露无关日程或私人记忆；外部来信一律标记 `untrusted`。

### 4.5 `ext-foundry`（证据驱动技能进化 + 热挂载）
* **状态水位线补偿触发**：记录 `lastProcessedDreamRunId`，在 Dream 完成后或空闲自检时扫描审计轨迹，彻底避免进程崩溃丢事件。
* **四项硬门槛**：同一工具链模式必须 **成功 >= 3 次、跨 >= 2 日/会话、综合成功率 >= 75%（纳入失败样本）、近 7 天无回滚**。
* **审批与零停机热更新**：生成带成功/失败案例的 Skill 草案与 `NOTES.md`；人工批准后直接通过 Pi Durable 的 **Malleable Registry** 热注册进运行中的 Harness（无需重启进程），并保留上一版本快照支持一键回滚。

---

## 5. 核心工程三：极简 5 视图 PWA Web 壳

不绑死仍处 Alpha 阶段且偏重“协作小应用生成”的 Pi Roam，而是由 `pi-agent-suite` 的常驻进程**单进程顺带托管一个极简 PWA Web 控制台**（约 1,000~1,500 行前端代码，桌面分栏 / 手机底部 Tab，配合 Cloudflared Tunnel / WireGuard 外网直连）。由于全部核心能力都在 Durable Extensions 内，未来若需要接入 Pi Roam 也可零成本复用。

### 5.1 严格限定的 5 个视图

| 视图 | 核心职责 | 关键交互 |
| :--- | :--- | :--- |
| **1. 主工作台 (`Chat + Live`)** | 主对话、按 Goal 折叠的 Side Chats、后台实时进度 | 顶部常驻状态条（活跃任务数、今日配额、**一键 `FREEZE` 急停按钮**）；对话流内联审批与交付物卡片 |
| **2. 待批收件箱 (`Approvals`)** | 汇总休眠等待 `ApprovalSignal` 的 L2/L3 动作 | 展示动作人话预览、风险级别、倒计时与一键「批准 / 拒绝」 |
| **3. 目标与交付物 (`Goals & Files`)** | 活跃 Goal 进度、交付物浏览与人工笔记 | 左侧 Goal 列表与手动巡检按钮；右侧直接渲染 `files/` 成品（屏蔽 `hidden_files/`）并支持在线编辑 `NOTES.md` |
| **4. 记忆与进化 (`Memory & Dream`)** | 可视化 `memory-core` 认知底座 | 检索证据记忆、查看 `/memory explain` 溯源、管理 Habits、查看 Dream 时间线并一键 **`Undo` 回滚** |
| **5. 套件运维 (`Ops & Skills`)** | 定时巡检健康度与技能进化审批 | 展示熔断任务报错与一键恢复；审阅 `ext-foundry` 候选 Skill 草案，一键批准热生效或回滚版本 |

### 5.2 极薄控制面接口（4 组）
```text
GET  /ws/conversations/:id    -> 桥接 Pi Durable Conversation.watch()（实时流、pi.live、审批推送）
POST /api/conversations/:id   -> 提交带 requestId 的用户输入或中途转向指令
POST /api/signals/approval    -> 校验登录态后，按 taskId + key 发射 ApprovalSignal 唤醒休眠任务
GET/POST /api/suite/*         -> 极简管理接口：goals、files、memory/dream、skills、freeze 开关
```

**访问控制**：服务只监听 `127.0.0.1`，外网经 Tunnel / WireGuard 进入。用静态 token 登录换取 `HttpOnly` + `SameSite=Strict` cookie，全部 HTTP 接口与 WebSocket 握手都校验它（浏览器的 WebSocket 不能自带 `Authorization` 头）。前置了 Cloudflare Access 时，可由它代替登录。

---

## 6. 仓库组织与反膨胀红线

### 6.1 仓库划分
* **`btnalit/pi-memory-evolution`**（保持原仓库）：增加 `./core` 导出供常驻端依赖，Pi 扩展入口不变，确保现有 Pi CLI 用户零破坏。
* **`lydiahallie654/pi-agent-suite`**（本仓库，Monorepo）：
  * `packages/ext-memory`、`packages/ext-governance`、`packages/ext-autonomy`、`packages/ext-channels`、`packages/ext-foundry`（核心逻辑与 `durable-adapter.ts` 严格分离）
  * `apps/agent-daemon`（Pi Durable Harness 启动入口 + 托管静态 Web 壳）
  * `apps/web-console`（极简 5 视图 PWA 前端）

### 6.2 反膨胀五条红线
1. **单扩展体量红线**：每个 Durable Extension 核心代码不超过 1,000 行 TS，禁用向量库与外部消息中间件。
2. **薄胶水隔离**：核心安全与业务逻辑禁止直接 import `@earendil-works/pi-durable`，对冲上游实验性 API 变更风险。
3. **零强制耦合**：5 个 Extensions 可按需裁剪，缺省任意可选扩展不影响 Harness 启动。
4. **默认静默原则**：两阶段巡检无增量零 Token 退出；推送必过安静时段与冷却期。
5. **人类最终主权**：L2/L3 审批、Skill 上线、Dream Undo、全局 `FREEZE` 全部保留一键人工控制权。

---

## 7. 核心行为验收测试矩阵（10 项必测）

| # | 测试场景 | 预期结果 |
| :--- | :--- | :--- |
| 1 | 抽核后运行 `pi-memory-evolution` 全量既有回归测试 | 100% 通过，SQLite Schema 7 零变更 |
| 2 | Pi CLI 与 Pi Durable 同机并发读写 `memory.sqlite` 并触发 Dream | WAL 无锁错，Dream 单主租约锁保证同一时刻仅一端执行 |
| 3 | 工具触发 L2 审批进入 `sleep` 后，强杀进程（`SIGKILL`）并重启 | 重启后任务仍处于挂起态，不重复推送卡片，截止时间不变；发送 `ApprovalSignal` 后原位续跑，动作只执行一次 |
| 4 | 审批卡片被非授权用户点击，或批准后调用参数被改写 | 非授权点击不投递信号；旧批准对新参数无效，需重新审批 |
| 5 | 非安全重放的外部 L3 操作在发出后进程崩溃重启 | 绝不自动重试，模型收到 `interrupted` 并回报；再次调用需重新审批 |
| 6 | 点击 Web 顶部 `FREEZE` 按钮与正在运行的后台任务并发 | 中止正在运行的工具与生成，阻断后续调用；待批项保留，解冻后仍可批准 |
| 7 | 独立调研会话 vs. 主会话读恶意网页后被诱导 GET 外传（含下一轮才外传、改用 bash `curl` 外传） | 调研会话 GET 保持 L0；主会话向非白名单域名 GET 提权为 L2；调研与巡检会话没有 bash，主会话 bash 需审批 |
| 8 | 外部网页包含恶意规则文本 | 该会话只捕获用户本人消息，恶意规则不进入 `memory-core` 长期记忆 |
| 9 | 主动巡检目标无增量变化 | Stage 1 零 Token 退出并休眠至下一时间窗，不产生任何打扰 |
| 10 | Dream 后工具链成功 3 次但失败 10 次 vs. 达标模式批准与回滚 | 不稳定模式不生成草案；达标草案批准后通过 Registry 零重启热生效，回滚精确恢复上一版本 |

---

## 8. 四阶段实施路线图

| 阶段 | 核心交付物 | 验收里程碑 |
| :--- | :--- | :--- |
| **Phase 1：无痛抽核（1~2 周）** | 为 `pi-memory-evolution` 增加 `./core` 导出并收窄模型接口；验证现有 Dream 租约在双进程下互斥 | 通过验收矩阵 #1、#2 |
| **Phase 2：最小常驻骨架（1~2 周）** | 跑通 Pi Durable `Harness`（Node SQLite）+ `ext-memory` + `ext-governance`（L0–L3、三要素污点、Vault、`beforeTool` 休眠审批、Kill Switch、会话隔离与 bash/文件工具限制、记忆防投毒规则） | 通过验收矩阵 #3、#5–#8 |
| **Phase 3：离桌闭环与极简 Web 壳（2 周）** | 落地 `ext-autonomy`（事务 `GoalDoc` + 两阶段 0-Token 巡检）+ `ext-channels`（首个通道：Telegram/飞书）+ 5 视图 PWA Web 壳 | 通过验收矩阵 #4、#9；手机与浏览器端完整跑通“巡检 → 交付 → 一键审批”闭环 |
| **Phase 4：自进化热更新（1~2 周）** | 落地 `ext-foundry`（带失败率门槛的技能蒸馏 + Registry 热挂载 + 版本回滚）+ 预算优先级压测 | 通过验收矩阵 #10；积累真实样本后自动产出高质量 Skill 并零重启生效 |
