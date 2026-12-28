# `agent-suite` v2.1 架构设计文档（Pi Durable 24/7 自治代理）

> **状态**：**IMPLEMENTATION BASELINE (v2.1)**，基于 `@earendil-works/pi-durable` 1.12.0 核实  
> **定位**：基于 `@earendil-works/pi-durable` 持久化执行运行时与自带记忆模块 `memory-core` 构建的 **24/7 个人自治代理套件**。终端里的 Pi CLI 继续使用独立项目 `pi-memory-evolution`，与本套件互不依赖，也不共享记忆库。  
> **核心哲学**：把执行持久性还给运行时，把工程精力 100% 聚焦在**证据感知记忆、确定性安全治理与 Muse 级主动工作流**上；外层仅配极简 5 视图 PWA Web 壳，绝不让治理与界面比 Agent 本身更复杂。

---

## 1. 架构范式转移：删掉什么，保留什么

从 v1.2（Pi CLI 进程外挂常驻）升级到 v2.0（Pi Durable 持久化运行时），核心收益是用运行时原语直接消灭 60% 最容易出并发 Bug 的基础设施代码：

| 机制维度 | v1.2（Pi CLI 外挂常驻） | v2.0（Pi Durable 原生底座） |
| :--- | :--- | :--- |
| **审批挂起与恢复** | 手写 `approval_requests` 冻结表 + 租约 + `replay_only` 重放器 | `beforeTool` Hook 返回 `{ sleep: { signals: [Approval.key(argsDigest)] } }`，信号到达原位唤醒续跑 |
| **定时与长程任务** | 外挂 `pi-pulse` + OS `crontab` + 离线补跑 | 原生 `defineTask` 状态机 + `rt.sleepUntil`，跨进程重启/跨运行时无损续跑 |
| **跨会话与多终端** | 手写 `handoffs` 表 + `instanceId` 租约 + `.notify` 监听 | 单 `Harness` 原生多 `Conversation` 互操作 + `pi.inbox` + `Conversation.watch()` 实时同步 |
| **Goal 状态一致性** | SQLite 表与 `GOAL.md` Frontmatter 分区同步 | `conversation.commit(tx => tx.doc(GoalDoc, ...))` 与对话日志原子共提交 |
| **幂等与重放** | 自建 `idempotency_keys` 覆盖全部工具 | 请求级 `requestId` 去重 + 工具声明 `replay: "safe"`；自研层**仅保留外部不可逆副作用的 `unknown_halted` 保守核查** |
| **Prompt 缓存与工具发现** | 手动静态 Token 截断 | 稳定的 Habits 用 `pi.system` 差异下发，每轮变化的召回用 `beforeRequest` 附在消息末尾，并把缓存断点放在召回之前（保 Prompt Cache）+ 按需工具发现 |

**v2.0 保留并强化的核心护城河（Pi Durable 官方不提供）：**
1. **证据感知认知层**：`memory-core`（SQLite WAL + FTS5 + JSON1、宿主计数 Habits、可 `preview/undo` 的 Idle Dream、跨 Provider 回退）。
2. **确定性安全治理层**：L0–L3 权限策略、脚本内调用同样逐次过 gate、按会话的致命三要素污点控制与会话隔离、双轨 `ContentProvenance`、Handle-based Vault 与 `SecretRedactor`、审批人身份 + 参数摘要 + `precondition_hash` 校验、Kill Switch 急停。
3. **Muse 级主动工作流**：两阶段 0-Token 主动巡检、`files/` 与 `hidden_files/` 物理隔离、带失败率门槛与版本回滚的技能热进化。

---

## 2. 总体拓扑：单机常驻代理

```text
  +----------------------------------------------------------------------------------------------+
  | pi-agent-suite 常驻进程 (Node / systemd，Pi Durable Harness)                                 |
  |   ext-memory     : 记忆注入 / 捕获 / Dream 任务   ---> memory-core（本仓库自带，纯 TS）      |
  |   ext-governance : L0-L3 / 污点 / Vault / 急停                                               |
  |   ext-autonomy   : Goal 文档 / 主动巡检 / 预算                                               |
  |   ext-channels   : Telegram/飞书 + 信号审批                                                  |
  |   ext-foundry    : 证据蒸馏 + Registry 热加载                                                |
  |   [内置单进程托管：极简 5 视图 PWA Web 控制台]                                               |
  +----------------------------------------------+-----------------------------------------------+
                                                 |
                                                 v
  +----------------------------------------------------------------------------------------------+
  | ~/.pi-agent-suite/                                                                           |
  |   ├── memory/               # memory.sqlite（只由常驻进程读写）                              |
  |   ├── durable/              # durable.sqlite (Pi Durable Harness 存储与事务 Documents)       |
  |   ├── workspace/goals/     # <slug>/{NOTES.md(纯人写), files/(交付物), hidden_files/(运行态)}|
  |   ├── vault/                # 加密凭据仓 / OS Keychain 句柄映射                              |
  |   └── suite.yaml + .killswitch                                                               |
  +----------------------------------------------------------------------------------------------+
```

> **部署边界**：一台本机或 VPS，一个常驻进程。两个 SQLite 库都放在本地磁盘，严禁放在 NFS / SMB / 网盘同步目录。

---

## 3. 核心工程一：自带记忆模块 `memory-core`

`pi-memory-evolution` 是为 Pi CLI 开发的独立项目，本项目**不修改它、不依赖它的包、不读写它的库**。常驻代理的记忆模块在本仓库 `packages/memory-core` 独立开发，只参考它（0.16.0，commit `aed6c8e`）已经验证过的部分设计。直接复制代码时，在该包内保留它的 MIT 版权声明。给原项目的改进建议以 Issue 提出。

### 3.1 能力与接口
* **参考的部分**：
  * **存储**：SQLite WAL + FTS5，衰减排序，备份导出；库版本高于自身支持时拒绝打开。
  * **捕获**：提取需求、纠正与 Compaction 摘要；工具输出与助手文本不会成为用户偏好。
  * **召回**：主题相关性过滤，实体关联补全，`explain()` 溯源。
  * **Dream**：确定性去重，模型合并退役，宿主计数 Habits，`preview/undo`。
* **不需要的部分**：Pi CLI 的事件编排、`/memory` 命令与终端界面、旧版数据迁移、跨进程 Dream 租约。
* **模型调用由宿主注入**，因此模块能在没有 Pi Durable 和 API key 的 Node 进程里测试：

```typescript
import type { Api, Model, Usage } from "@earendil-works/pi-ai";

export interface MemoryHost {
  /** 按优先级排列。前一个模型因鉴权、配额、限流或上下文超限失败时换下一个，实现跨 Provider 回退 */
  readonly models: readonly Model<Api>[];
  /** 失败时抛出带 FailureCode 的错误；usage 计入全套件日预算 */
  complete(model: Model<Api>, systemPrompt: string, input: string, signal: AbortSignal): Promise<{ text: string; usage: Usage }>;
  /** 每次模型调用前询问：预算用尽或已急停时返回 false */
  allow(): boolean;
}
```

### 3.2 与常驻端的衔接
* **捕获时机**：`ext-memory` 用 `onRunEnd` 读取本次 run 的条目再捕获。进程恰好在 run 结束时崩溃会漏掉这一次，可以接受。
* **防投毒规则**：剩余入口是可能转述网页内容的会话摘要。对 `hasUntrustedInput=true` 的会话（见 4.2 B）只捕获用户本人输入的消息，不捕获摘要，也不捕获子会话回流的结果。
* **Dream 串行**：只有一个进程、一个 `suite.dream` 任务，不需要租约。每批合并在一个 SQLite 事务里提交，中途崩溃不会留下半批结果。

---

## 4. 核心工程二：Pi Durable 上的 5 个正交 Extensions

为防止 `@earendil-works/pi-durable` 上游 API 演进导致锁死，**所有核心业务逻辑（策略引擎、污点判定、Goal 规则、巡检预检器、蒸馏统计器）均写为纯 TypeScript 模块**，仅在每个扩展最外层保留 100~150 行的薄胶水文件（`durable-adapter.ts`）对接 Pi Durable 原语。

### 4.1 `ext-memory`（记忆挂载与进化节拍器）
* **保缓存的注入**：两类内容分开处理。
  * **Habits** 很少变化，注册为 System Prompt Section `suite_habits`（Section 名只允许小写字母、数字、`_` 和 `-`），仅在内容变化时下发 `pi.system` 差异。
  * **召回记忆**几乎每轮都变，用 `GenerationTask` 的 `beforeRequest` hook 附在当次请求的消息末尾，不写入 transcript。召回结果按“会话 + 最近一条用户输入”缓存，同一输入的多轮工具调用只检索一次。
  * **缓存断点**：`pi-ai` 对 Anthropic 只在最后一条消息上放历史断点，会正好落在召回上，历史永远不命中。因此用 `beforeProviderRequest` 把断点移到召回之前的一块；自动前缀缓存的 Provider 不用处理。测试断言：后一次请求的断点前缀包含前一次写入的前缀。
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
    // 审批以参数摘要为 key：批准只对它看到的参数有效，参数一变就是新的审批
    const key = argsDigest(call.arguments); // 规范化 JSON 的 sha256 前 16 位
    const sig = await api.readSignal(ApprovalSignal, key, ctx);

    // 1. 执行边界前同步检查 Kill Switch（不承诺消除微秒级竞态，但阻断未进入执行边界的副作用）
    //    冻结期间重启也会重跑到这里：已在等审批的调用继续等，其余一律拒绝
    if (isKillSwitchActive()) {
      const until = await api.memo<number>(`approval.until.${key}`, ctx);
      if (sig || until === undefined) return { block: "POLICY_DENIED: Suite frozen by kill switch" };
      return { sleep: { signals: [ApprovalSignal.key(key)], until } };
    }

    // 2. 按工具级别与会话污点决策（文档尚未创建时为 undefined，按初始值处理）
    const decision = policyEngine.evaluate(call, {
      trust: await api.snapshot(ConversationTrustDoc, api.conversationId, ctx),
    });

    if (decision.action === "block") return { block: decision.reason };
    if (decision.action === "allow") return; // L0/L1 放行

    // 3. L2/L3 审批：校验是否已有审批信号
    if (!sig) {
      const until = await api.memo(`approval.until.${key}`, api.now() + APPROVAL_TTL_MS, ctx);
      if ((await api.memo<boolean>(`approval.notified.${key}`, ctx)) === undefined) {
        // 推送预览卡片至 Web UI / Telegram / 飞书（携带 taskId + key + precondition_hash）。
        // 推送失败返回 false 而不抛错（hook 抛错会直接拒绝调用）：照常休眠，Web 收件箱仍可审批，下次唤醒再推
        const sent = await notifyApprovalPending(call, decision, api.taskId, key);
        if (sent) await api.memo(`approval.notified.${key}`, true, ctx);
      }
      // 挂起当前 ToolTask，不占用进程，等待审批信号或 24 小时超时
      return { sleep: { signals: [ApprovalSignal.key(key)], until } };
    }
    if (sig.kind === "expired") return { block: "APPROVAL_EXPIRED" };

    // 4. 校验四元组：平台授权人 ID + HMAC 签名 + 参数摘要 + precondition_hash（防世界漂移）
    const verdict = await verifyApprovalSignal(sig.value, call);
    if (!verdict.ok) return { block: verdict.reason };
  },
});
```

* **hook 顺序**：`ext-governance` 最后安装。它之后不能再有改写 `call.arguments` 的 `beforeTool` hook，否则会执行没人批准过的参数。
* **脚本内的审批**：Code Mode 的脚本会随待审批的内层调用一起挂起，重启后回放续跑，不需要特殊处理。自研工具若用 `executeTool()` 调用其他工具，自身必须声明 `replay: "safe"`，否则重启会中断它，等待中的审批随之作废。
* **投递信号**：signal 不校验发送者，宿主入口先验明身份（见 4.4 与 5.2），再调用 `harness.signal(taskId, ApprovalSignal, key, value, ctx)`。返回 `duplicate` 或 `closed` 时，向点击者显示“已处理或已过期”。
* **有效期 24 小时**：夜间巡检产生的审批，次日仍可处理。
* **前置条件**：`precondition_hash` 只用于声明了前置条件的工具，由工具给出当前状态的摘要（例如推送目标分支的 HEAD）。推送卡片时算一次，批准后重算比对；没有声明的工具跳过此项。
* **急停**：`FREEZE` 先落盘 `.killswitch`，再用 `harness.inspect()` 查看未结束的任务，分两种处理。冻结期间宿主不投递审批；解冻时与进程启动时一样，补建缺失的定时任务。已经到达外部系统的请求无法撤回。
  * **只在等审批的会话**：不中止，待批项在解冻后仍可批准，冻结期间重启也不丢。
  * **还有任务在运行、排队或退避重试的会话**：调用 `abort()`；同会话里若有待批项，随之取消并告知用户。运行中的 `background` 任务另用 `abortTask()`，因为 `abort()` 停不下它们。工具须响应 `context.abortSignal`。

#### B. 致命三要素（Lethal Trifecta）污点门控
在会话级事务文档 `ConversationTrustDoc` 中维护 `{ hasPrivateContext: boolean, hasUntrustedInput: boolean }`。读过的内容会一直留在上下文里，所以标记跟随会话而不是单轮，仅在会话 reset 后清零：
* **置位规则**：加载 `ext-memory` 或读取私有文件的会话置 `hasPrivateContext`；读取外部内容的工具在返回结果前用 `api.commit()` 置 `hasUntrustedInput`。`workspace/` 里除 `NOTES.md` 外的文件可能由读过网页的会话写成，读取时同样置 `hasUntrustedInput`。
* **纯公开网页调研**：主会话注入了个人记忆，始终带私有上下文，因此调研放进独立的 Child Conversation，不选 `ext-memory`，也不提供私有文件工具。其中只有 `hasUntrustedInput=true`，普通公开 GET/搜索保持 **L0 放行**。调研结果回流主会话时，主会话随之置 `hasUntrustedInput`。
* **委派也是出口**：子会话的 GET 不经审批，任务文本就可能把私人信息带出去。
  * 两个标记都已置位的会话可能正被网页诱导，委派调研为 **L2**，卡片展示任务原文。
  * 只有私有标记的会话委派调研仍为 L0。**接受的残余风险**：主模型若把私人信息写进任务文本，子会话读到恶意网页后可能外传这段文本，但也只有这段文本。委派工具的说明须要求任务文本只写公开信息。
* **三要素集齐**（`hasPrivateContext && hasUntrustedInput`）：向非白名单域名发起任何外部网络请求（含 GET）自动提权为 **L2 人工确认**，阻断 URL Query 偷渡隐私。
* **bash 与文件工具**：域名门控管不到 bash 里的 `curl`，因此直接限制 bash。无人值守巡检与调研会话用 `configure({ tools: { remove: [bash] } })` 去掉 bash，脚本也调不到它；主会话的 bash 一律 **L2**，不做命令白名单，因为 `;`、`$()` 等写法会让白名单失效；它的输出可能来自网络，执行后置 `hasUntrustedInput`。文件工具通过 Harness 的 `env` 只放行真实路径在 `workspace/` 内的读写，代理因此改不了 `suite.yaml`、`.killswitch`、`vault/` 与记忆库。
* **双轨来源标注**：同进程走结构化 `ContentProvenance`，落盘文本保留带随机 8 位 Hex Nonce 的围栏标签（转义正文恶意闭合标记）供离线日志使用。记忆防投毒不依赖它，见 3.2。

#### C. 外部不可逆工具的保守崩溃语义
* 读文件、查网页、生成本地报告标记 `replay: "safe"`，崩溃重启自动续跑。
* 发邮件、推 PR、支付、外部删除严禁标记为 `safe`；调用前后写轻量 `external_side_effects` 审计记录。若进程在请求发出后、收到响应前崩溃，重启后**绝不自动重试**（Pi Durable 默认即如此，模型收到 `interrupted`），该调用记为 `L3_UNKNOWN_HALTED`，等待人工核实收敛。

#### D. 边界注入式 Vault 与 `SecretRedactor`
* 桌面环境优先 OS Keychain，Headless Linux 支持 `0600` 权限加密密钥文件或受限环境变量主密钥。
* 模型仅传递不透明句柄（`vault://github_pat`），解密仅在工具执行的最后边界发生，尽量使用可 `.fill(0)` 的 `Buffer` 缩短明文生命周期；`SecretRedactor` 作为最后防线兜底扫除工具输出中的明文凭据。

### 4.3 `ext-autonomy`（事务 Goal、多会话协作与两阶段巡检）
* **事务 `GoalDoc` + 物理工作区隔离**：
  * `GoalDoc`（存 `slug`、`status`、`priority`、`acceptanceCriteria`、`watermarks`、`lastAttemptAt`、`lastSuccessAt`）随对话记录在 `conversation.commit()` 中原子提交，消除双写撕裂。
  * 物理目录严格分区：`workspace/goals/<slug>/NOTES.md`（纯人写笔记，系统绝不覆盖）、`files/`（交付物原地生成，Hook 禁止写入日志/水印）、`hidden_files/`（日志 14 天轮转、草稿按需清理、水印长期保留）。
* **多会话并发与原生接管**：主对话（`root`）保持轻快响应；耗时研究或独立 Goal 派生 Child Conversation / `defineTask` 并发执行，进度经 `pi.live` 实时暴露，父会话不在前台等待子会话，否则急停中止父会话时会连带取消子会话的待批项；结果自动回流主会话 `pi.inbox`，并使用自己的 entry kind（默认的 `pi.user` 会被记忆捕获当成用户本人的消息）。
* **两阶段 0-Token 主动巡检（`suite.proactive_sweep`）**：
  * **Phase 1（`preflight`，0 Token）**：检查 Kill Switch、安静时段、预算余额，对活跃 Goal 跑确定性探针 `probe({ cursor, now }) -> { changed, cursor?, summary? }`，`cursor` 存于 `GoalDoc.watermarks`；无增量直接 `rt.sleepUntil(nextWindow)` 休眠。
  * **Phase 2（`deliberate`，有增量才唤醒模型）**：结合 `memory-core` 记忆与 Habits，直接把调研报告或修复补丁写入 `files/`；外发/提交自动休眠等待 `ApprovalSignal`；无实质价值则静默更新水印不打扰。
* **预算与熔断**：复用 Pi Durable `pi.usage` 叠加全套件日预算，按 `前台对话 > 异常诊断 > 记忆捕获 > Dream > 主动巡检/蒸馏` 优先级限流；`AUTH_DENIED`/`RATE_LIMIT` 立即停止重试，普通脚本报错连续 3 次熔断告警。

### 4.4 `ext-channels`（离桌审批与对外最小披露）
* **首个外部通道**：优先接入 1 个最常用私聊通道（Telegram 或飞书），将用户消息转成带 `requestId` 的 `conversation.submit()`。
* **离桌一键审批**：收到待批事件后推送带 HMAC 签名、24 小时过期（与审批截止时间一致）的交互卡片；回调强制校验 **平台签名 + `platformUserId` 授权白名单 + 参数摘要 + `precondition_hash`**，通过后直接发射 `ApprovalSignal` 毫秒级唤醒休眠任务。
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
| **2. 待批收件箱 (`Approvals`)** | 汇总休眠等待 `ApprovalSignal` 的 L2/L3 动作与 `unknown_halted` 项 | 展示动作人话预览、风险级别、`precondition` 漂移状态、倒计时与一键「批准 / 拒绝」 |
| **3. 目标与交付物 (`Goals & Files`)** | 活跃 Goal 进度、交付物浏览与人工笔记 | 左侧 Goal 列表与手动巡检按钮；右侧直接渲染 `files/` 成品（屏蔽 `hidden_files/`）并支持在线编辑 `NOTES.md` |
| **4. 记忆与进化 (`Memory & Dream`)** | 可视化 `memory-core` 认知底座 | 检索证据记忆、查看 `/memory explain` 溯源、管理 Habits、查看 Dream 时间线并一键 **`Undo` 回滚** |
| **5. 套件运维 (`Ops & Skills`)** | 定时巡检健康度与技能进化审批 | 展示熔断任务报错与一键恢复；审阅 `ext-foundry` 候选 Skill 草案，一键批准热生效或回滚版本 |

### 5.2 极薄控制面接口（4 组）
```text
GET  /ws/conversations/:id    -> 桥接 Pi Durable Conversation.watch()（实时流、pi.live、审批推送）
POST /api/conversations/:id   -> 提交带 requestId 的用户输入或中途转向指令
POST /api/signals/approval    -> 校验登录态 + 参数摘要后，按 taskId 发射 ApprovalSignal 唤醒休眠任务
GET/POST /api/suite/*         -> 极简管理接口：goals、files、memory/dream、skills、freeze 开关
```

**访问控制**：服务只监听 `127.0.0.1`，外网经 Tunnel / WireGuard 进入；走 WireGuard 时由本机反向代理转发到该端口。用静态 token 登录换取 `HttpOnly` + `SameSite=Strict` cookie，全部 HTTP 接口与 WebSocket 握手都校验它（浏览器的 WebSocket 不能自带 `Authorization` 头）。前置了 Cloudflare Access 时，可由它代替登录。

---

## 6. 仓库组织与反膨胀红线

### 6.1 仓库划分
* **`lydiahallie654/pi-agent-suite`**（本仓库，Monorepo）：
  * `packages/memory-core`（自带记忆模块，纯 TS，不依赖 Pi Durable）
  * `packages/ext-memory`、`packages/ext-governance`、`packages/ext-autonomy`、`packages/ext-channels`、`packages/ext-foundry`（核心逻辑与 `durable-adapter.ts` 严格分离）
  * `apps/agent-daemon`（Pi Durable Harness 启动入口 + 托管静态 Web 壳）
  * `apps/web-console`（极简 5 视图 PWA 前端）
* **`btnalit/pi-memory-evolution`**：独立项目，只作参考，不在本项目的改动范围内。

### 6.2 反膨胀五条红线
1. **单扩展体量红线**：每个 Durable Extension 核心代码控制在 1,000~2,500 行 TS 内，禁用向量库与外部消息中间件。
2. **薄胶水隔离**：核心安全与业务逻辑禁止直接 import `@earendil-works/pi-durable`，对冲上游实验性 API 变更风险。
3. **零强制耦合**：5 个 Extensions 可按需裁剪，缺省任意可选扩展不影响 Harness 启动。
4. **默认静默原则**：两阶段巡检无增量零 Token 退出；推送必过安静时段与冷却期。
5. **人类最终主权**：L2/L3 审批、`unknown_halted` 解除、Skill 上线、Dream Undo、全局 `FREEZE` 全部保留一键人工控制权。

---

## 7. 核心行为验收测试矩阵（10 项必测）

| # | 测试场景 | 预期结果 |
| :--- | :--- | :--- |
| 1 | 在没有 Pi Durable、没有 API key 的 Node 进程里跑 `memory-core`：捕获、学习、召回、Dream、`undo` | 全流程跑通；`undo` 精确恢复 Dream 之前的内容 |
| 2 | Dream 合并途中强杀进程（`SIGKILL`）并重启 | 记忆库可正常打开，没有半批结果；任务自动续跑，不重复合并 |
| 3 | 工具触发 L2 审批进入 `sleep` 后，强杀进程（`SIGKILL`）并重启 | 重启后任务仍处于挂起态，不重复推送卡片，截止时间不变；发送 `ApprovalSignal` 后原位续跑，动作只执行一次；由 Code Mode 脚本发起的调用同样成立 |
| 4 | 离线审批卡片被转发给非授权用户点击，或环境、调用参数已变更后点击批准 | `platformUserId`、参数摘要或 `precondition_hash` 校验失败，拒绝执行 |
| 5 | 非安全重放的外部 L3 操作在发出后进程崩溃重启 | 绝不自动重试，落入 `L3_UNKNOWN_HALTED` 等待人工核实 |
| 6 | 点击 Web 顶部 `FREEZE` 按钮与正在运行的后台任务并发，随后在冻结期间重启 | 中止正在运行的工具、生成与后台任务，阻断后续调用；只在等审批的会话不受影响，解冻后仍可批准 |
| 7 | 独立调研会话 vs. 主会话读恶意网页后被诱导 GET 外传（含下一轮才外传、改用 bash `curl` 外传、把私人信息写进调研任务外传） | 调研会话 GET 保持 L0；主会话向非白名单域名 GET 与委派调研都提权为 L2；调研与巡检会话没有 bash，主会话 bash 需审批 |
| 8 | 外部网页包含恶意规则文本 | 该会话只捕获用户本人消息，恶意规则不进入 `memory-core` 长期记忆 |
| 9 | 主动巡检目标无增量变化 | Stage 1 零 Token 退出并休眠至下一时间窗，不产生任何打扰 |
| 10 | Dream 后工具链成功 3 次但失败 10 次 vs. 达标模式批准与回滚 | 不稳定模式不生成草案；达标草案批准后通过 Registry 零重启热生效，回滚精确恢复上一版本 |

---

## 8. 四阶段实施路线图

| 阶段 | 核心交付物 | 验收里程碑 |
| :--- | :--- | :--- |
| **Phase 1：自带记忆模块（1~2 周）** | 在 `packages/memory-core` 实现存储、捕获、召回、Dream 与 `MemoryHost` 接口 | 通过验收矩阵 #1、#2 |
| **Phase 2：最小常驻骨架（1~2 周）** | 跑通 Pi Durable `Harness`（Node SQLite）+ `ext-memory` + `ext-governance`（L0–L3、三要素污点、Vault、`beforeTool` 休眠审批、Kill Switch、会话隔离与 bash/文件工具限制、记忆防投毒规则） | 通过验收矩阵 #3、#5–#8 |
| **Phase 3：离桌闭环与极简 Web 壳（2 周）** | 落地 `ext-autonomy`（事务 `GoalDoc` + 两阶段 0-Token 巡检）+ `ext-channels`（首个通道：Telegram/飞书）+ 5 视图 PWA Web 壳 | 通过验收矩阵 #4、#9；手机与浏览器端完整跑通“巡检 → 交付 → 一键审批”闭环 |
| **Phase 4：自进化热更新（1~2 周）** | 落地 `ext-foundry`（带失败率门槛的技能蒸馏 + Registry 热挂载 + 版本回滚）+ 预算优先级压测 | 通过验收矩阵 #10；积累真实样本后自动产出高质量 Skill 并零重启生效 |
