# `agent-suite` v2.1 架构设计文档（Pi Durable 24/7 自治代理）

> **状态**：**IMPLEMENTATION BASELINE (v2.1)**，基于 `@earendil-works/pi-durable` 1.12.0 核实；2026-12-29 加入多代理项目协作（第 4.6 节，Phase 5）  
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
| **幂等与重放** | 自建 `idempotency_keys` 覆盖全部工具 | 请求级 `requestId` 去重 + 工具声明 `replay: "safe"`；外部不可逆工具不声明 `safe`，崩溃后上游不会重跑，再次调用需重新审批 |
| **Prompt 缓存与工具发现** | 手动静态 Token 截断 | 稳定的 Habits 用 `pi.system` 差异下发，每轮变化的召回用 `beforeRequest` 附在消息末尾，并把缓存断点放在召回之前（保 Prompt Cache）+ 按需工具发现 |

**v2.0 保留并强化的核心护城河（Pi Durable 官方不提供）：**
1. **证据感知认知层**：`memory-core`（SQLite WAL + FTS5 + JSON1、宿主计数 Habits、可 `preview/undo` 的 Idle Dream、跨 Provider 回退）。
2. **确定性安全治理层**：L0–L3 权限策略（只拦外部不可逆动作）、脚本内调用同样逐次过 gate、Handle-based Vault 与 `SecretRedactor`、审批人身份 + 参数摘要校验、Kill Switch 急停。
3. **Muse 级主动工作流**：两阶段 0-Token 主动巡检、`files/` 与 `hidden_files/` 物理隔离、带失败率门槛与版本回滚的技能热进化。

---

## 2. 总体拓扑：单机常驻代理

```text
  +----------------------------------------------------------------------------------------------+
  | pi-agent-suite 常驻进程 (Node / systemd，Pi Durable Harness)                                 |
  |   ext-memory     : 记忆注入 / 捕获 / Dream 任务   ---> memory-core（本仓库自带，纯 TS）      |
  |   ext-governance : L0-L3 / Vault / 急停                                                      |
  |   ext-autonomy   : Goal 文档 / 主动巡检 / 预算                                               |
  |   ext-channels   : 飞书 + 信号审批                                                           |
  |   ext-foundry    : 证据蒸馏 + Registry 热加载                                                |
  |   ext-projects   : 多代理项目协作（可选）                                                    |
  |   [内置单进程托管：极简 5 视图 PWA Web 控制台]                                               |
  +----------------------------------------------+-----------------------------------------------+
                                                 |
                                                 v
  +----------------------------------------------------------------------------------------------+
  | ~/.pi-agent-suite/                                                                           |
  |   ├── memory/               # memory.sqlite（只由常驻进程读写）                              |
  |   ├── durable/              # durable.sqlite (Pi Durable Harness 存储与事务 Documents)       |
  |   ├── workspace/goals/     # <slug>/{NOTES.md(纯人写), files/(交付物), hidden_files/(运行态)}|
  |   ├── workspace/projects/  # <slug>/{NOTES.md(纯人写), files/(交付物), worktrees/<threadId>/}|
  |   ├── vault/                # 加密凭据仓                                                     |
  |   └── suite.yaml + .killswitch                                                               |
  +----------------------------------------------------------------------------------------------+
```

> **部署边界**：一台本机或 VPS，一个常驻进程。两个 SQLite 库都放在本地磁盘，严禁放在 NFS / SMB / 网盘同步目录。

---

## 3. 核心工程一：自带记忆模块 `memory-core`

`pi-memory-evolution` 是为 Pi CLI 开发的独立项目，本项目**不修改它、不依赖它的包、不读写它的库**。常驻代理的记忆模块 `packages/memory-core` **以它 0.16.0（commit `aed6c8e`）的代码为基础移植**：核心和测试一起搬过来，能原样用的不改，不搬的写明理由；搬来后独立维护，用自己的记忆库，在该包内保留它的 MIT 版权声明。给原项目的改进建议以 Issue 提出。

### 3.1 能力与接口
* **移植的部分**：
  * **存储**：SQLite WAL + FTS5，衰减排序，备份导出；库版本高于自身支持时拒绝打开。
  * **捕获**：从用户本人的消息里提取需求与纠正；工具输出与助手文本不会成为用户偏好。
  * **召回**：主题相关性过滤，实体关联补全，`explain()` 溯源。
  * **Dream**：确定性去重，模型合并退役，宿主计数 Habits，`preview/undo`。
* **不搬的部分**：Pi CLI 的事件编排、`/memory` 命令与终端界面，常驻代理没有终端；旧记忆不导入，核心文件里带着的导入代码留着不用，不为删它去改库和测试。
* **与原项目不同的地方**：原项目主要从会话摘要学习，用户的话先经 `learningIntent` 筛一遍。常驻代理只捕获用户本人的消息，并把每条都交给模型判断，不用这层筛选：它是为编码终端调的，实测“我对花生过敏”“会议改到三点”都会被判为不学。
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
* **防投毒规则**：只捕获用户本人输入的消息。会话摘要与子会话回流的结果可能转述网页内容，一律不捕获。
* **Dream 串行**：只有一个进程、一个 `suite.dream` 任务。移植的代码靠租约让清空记忆停下正在跑的 Dream，所以租约保留；进程启动时清掉上次留下的。每批合并在一个 SQLite 事务里提交，中途崩溃不会留下半批结果；重启后新开一次运行接着处理剩下的，已提交的不重做。

---

## 4. 核心工程二：Pi Durable 上的 6 个正交 Extensions

动手前先看 6.3：哪些部分有现成的可用，以及用它们时试出来的坑。

为防止 `@earendil-works/pi-durable` 上游 API 演进导致锁死，**所有核心业务逻辑（策略引擎、Goal 规则、巡检预检器、蒸馏统计器）均写为纯 TypeScript 模块**，仅在每个扩展最外层保留 100~150 行的薄胶水文件（`durable-adapter.ts`）对接 Pi Durable 原语。

### 4.1 `ext-memory`（记忆挂载与进化节拍器）
* **保缓存的注入**：两类内容分开处理。
  * **Habits** 很少变化，注册为 System Prompt Section `suite_habits`（Section 名只允许小写字母、数字、`_` 和 `-`），仅在内容变化时下发 `pi.system` 差异。它单独做成一个可选用的扩展，和捕获、召回分开，因为项目会话只要 Habits（见 4.6）。
  * **召回记忆**几乎每轮都变，用 `GenerationTask` 的 `beforeRequest` hook 附在当次请求的消息末尾，不写入 transcript。召回结果按“会话 + 最近一条用户输入”缓存，同一输入的多轮工具调用只检索一次。
  * **缓存断点**：`pi-ai` 对 Anthropic 只在最后一条消息上放历史断点，会正好落在召回上，历史永远不命中。因此用 `beforeProviderRequest` 把断点移到召回之前的一块；自动前缀缓存的 Provider 不用处理。测试断言：后一次请求的断点前缀包含前一次写入的前缀。
  * 不把召回做成 Section：多数模型不支持会话中途的 system 更新，变化会合并进开头的 system prompt，使后面的缓存全部失效；Section 还会在 transcript 里不断累积。
* **只读工具**：注册 `memory_recall` 与 `memory_explain`（均声明 `replay: "safe"`）。
* **持久化 Dream 任务**：用 `defineTask` 实现 `suite.dream`，通过 `rt.sleepUntil(nextIdleWindow)` 每日自动苏醒执行 `memory-core.dream()`，将结果写入事务文档并推进 `lastDreamRunId` 供下游 `ext-foundry` 对账。

### 4.2 `ext-governance`（L0–L3 安全治理与原生休眠审批）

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

    // 2. 按工具级别决策，见 B
    const decision = policyEngine.evaluate(call);
    if (decision.action === "allow") return; // L0/L1 放行

    // 3. L2/L3 审批：校验是否已有审批信号
    if (!sig) {
      const until = await api.memo(`approval.until.${key}`, api.now() + APPROVAL_TTL_MS, ctx);
      if ((await api.memo<boolean>(`approval.notified.${key}`, ctx)) === undefined) {
        // 推送预览卡片至 Web UI / 飞书（携带 taskId + key）。
        // 推送失败返回 false 而不抛错（hook 抛错会直接拒绝调用）：照常休眠，Web 收件箱仍可审批，下次唤醒再推
        const sent = await notifyApprovalPending(call, decision, api.taskId, key);
        if (sent) await api.memo(`approval.notified.${key}`, true, ctx);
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
* **脚本内的审批**：Code Mode 的脚本会随待审批的内层调用一起挂起，重启后回放续跑，不需要特殊处理。自研工具若用 `executeTool()` 调用其他工具，自身必须声明 `replay: "safe"`，否则重启会中断它，等待中的审批随之作废。
* **投递信号**：signal 不校验发送者，宿主入口先验明身份（见 4.4 与 5.2），再调用 `harness.signal(taskId, ApprovalSignal, key, { allow }, ctx)`。返回 `duplicate` 或 `closed` 时，向点击者显示“已处理或已过期”。
* **有效期 24 小时**：夜间巡检产生的审批，次日仍可处理。对时效敏感的工具在自己的 `execute()` 里检查现状，例如 `git push --force-with-lease`。
* **急停**：`FREEZE` 先落盘 `.killswitch`，再用 `harness.inspect()` 查看未结束的任务，分两种处理。冻结期间宿主不投递审批；解冻时与进程启动时一样，补建缺失的定时任务。已经到达外部系统的请求无法撤回。
  * **只在等审批的会话**：不中止，待批项在解冻后仍可批准，冻结期间重启也不丢。
  * **还有任务在运行、排队或退避重试的会话**：调用 `abort()`；同会话里若有待批项，随之取消并告知用户。运行中的 `background` 任务另用 `abortTask()`，因为 `abort()` 停不下它们。工具须响应 `context.abortSignal`。

#### B. 工具分级：默认自动放行
| 级别 | 动作 | 处理 |
| :--- | :--- | :--- |
| **L0/L1** | 读写文件、bash、搜索与访问任意网页、委派调研 | 自动放行 |
| **L2/L3** | 发邮件、推 PR、支付、外部删除等外部不可逆动作 | 休眠等待审批 |

* **会话工具集**：调研放进独立的 Child Conversation，不选 `ext-memory`，只带网页工具；无人值守的巡检会话不带 bash；外部 Side Chats 由陌生人直接下指令，不选 `ext-memory`，也不带 bash 和文件工具；项目里的统筹与 Thread 见 4.6。
* **接受的残余风险**：主会话同时带有私人记忆、读网页、执行 bash 和自由联网，恶意网页可能诱导它外传私人信息；巡检会话也带私人记忆并能联网，同样可能被诱导。bash 能绕过上表的审批和 D 的凭据句柄，也能读写 `memory.sqlite`、`NOTES.md`、`suite.yaml` 和 `.killswitch`；巡检会话没有 bash，但文件工具不限路径，同样改得到这些文件。现在不为此加防护，发生过一次再补成规则和测试。

#### C. 外部不可逆工具的保守崩溃语义
* 读文件、查网页、生成本地报告标记 `replay: "safe"`，崩溃重启自动续跑。
* 发邮件、推 PR、支付、外部删除严禁标记为 `safe`。若进程在请求发出后、收到响应前崩溃，Pi Durable 重启后**绝不自动重试**，模型收到 `interrupted`（“可能已部分执行”）并如实回报；再次调用是一次新的 L2/L3 调用，仍要重新审批。

#### D. 边界注入式 Vault 与 `SecretRedactor`
* 凭据存在一个加密文件里，主密钥是 `0600` 权限的文件或受限环境变量 `SUITE_VAULT_KEY`。
* 模型仅传递不透明句柄（`vault://github_pat`），解密仅在工具执行的最后边界发生，明文不进入 prompt 与 transcript；`SecretRedactor` 作为最后防线兜底扫除工具输出中的明文凭据，凭据仓读不出来时整段输出都不给。只扫原样出现的明文；工具运行途中的实时输出（`pi.live`）不扫，它只给用户自己看，不进模型。

### 4.3 `ext-autonomy`（事务 Goal、多会话协作与两阶段巡检）
* **事务 `GoalDoc` + 物理工作区隔离**：
  * `GoalDoc`（存 `slug`、`status`、`priority`、`acceptanceCriteria`、`probe`（看什么，例如网址）、`watermarks`、`lastAttemptAt`、`lastSuccessAt`）随对话记录在 `conversation.commit()` 中原子提交，消除双写撕裂。
  * 物理目录严格分区：`workspace/goals/<slug>/NOTES.md`（纯人写笔记，系统绝不覆盖）、`files/`（交付物原地生成，Hook 禁止写入日志/水印）、`hidden_files/`（日志 14 天轮转、草稿按需清理、水印长期保留）。
* **多会话并发与原生接管**：主对话（`root`）保持轻快响应；耗时研究或独立 Goal 派生 Child Conversation / `defineTask` 并发执行，每个 Goal 一个 `ownerless` 子会话，`GoalDoc` 存在其中，巡检也在里面跑；进度经 `pi.live` 实时暴露，子会话由 `background` 任务持有（或 `ownerless`），不归父会话的工具调用所有，否则急停中止父会话时会连带取消子会话的待批项，等审批期间也会卡住主会话；持有任务要休眠等待，一直处于运行中的话，急停中止它时同样会取消；结果自动回流主会话 `pi.inbox`，并使用自己的 entry kind（默认的 `pi.user` 会被记忆捕获当成用户本人的消息）；Goal 的结果只追加成条目，不引出新的回答，由第 4.4 节的主动推送告诉用户（会话空闲时要直接 `appendEntry`：`admit` 会顺带放入排队的输入并启动生成，写法见 `apps/agent-daemon/src/research.ts`）。
* **两阶段 0-Token 主动巡检（`suite.proactive_sweep`）**：
  * **Phase 1（`preflight`，0 Token）**：检查 Kill Switch、安静时段、预算余额，对活跃 Goal 跑确定性探针 `probe({ cursor, now }) -> { changed, cursor?, summary? }`，`cursor` 存于 `GoalDoc.watermarks`；无增量直接 `rt.sleepUntil(nextWindow)` 休眠。
  * **Phase 2（`deliberate`，有增量才唤醒模型）**：结合 `memory-core` 记忆与 Habits，直接把调研报告或修复补丁写入 `files/`；外发/提交自动休眠等待 `ApprovalSignal`；无实质价值则静默更新水印不打扰。
* **预算与熔断**：复用 Pi Durable `pi.usage` 叠加全套件日预算，按 `前台对话 > 异常诊断 > 记忆捕获 > Dream > 主动巡检/蒸馏 > 外部 Side Chat` 优先级限流，每次请求模型前都查，不只在开跑前查；装了 `ext-projects` 时，统筹与主会话同级，Thread 排在异常诊断之后、记忆捕获之前；`AUTH_DENIED`/`RATE_LIMIT` 立即停止重试，普通脚本报错连续 3 次熔断告警。

### 4.4 `ext-channels`（离桌审批与对外最小披露）
* **首个外部通道**：飞书（Victor 选定），用企业自建应用的长连接，不需要公网地址；将用户消息转成带 `requestId` 的 `conversation.submit()`，`requestId` 取飞书的 `message_id`，因为飞书可能重复推送。
* **离桌一键审批**：收到待批事件后推送带人话预览的交互卡片，回调数据只含 `taskId`、`key` 与批准/拒绝；回调强制校验 **点击人的 `open_id` 授权白名单**（长连接在建连时鉴权，没有逐条签名），通过后直接发射 `ApprovalSignal` 毫秒级唤醒休眠任务。
* **推什么、何时推**：用户最近一条消息来自飞书时，主会话的回答发回飞书，包括委派调研送回结论后的那次回答；主会话的审批卡片随时发。Goal 会话的交付与待批、项目 Thread 的待批、熔断告警属于主动推送：安静时段和同一个 Goal 或项目的冷却期内先不推，结束后合成一条，不丢弃。
* **外部 Side Chats 最小披露（Discretion）**：面向群聊或第三方联系人创建隔离 Side Conversation，加载独立 `discretion-policies.yaml`，严禁泄露无关日程或私人记忆；外部来信不算用户本人的消息，不进入记忆。

### 4.5 `ext-foundry`（证据驱动技能进化 + 热挂载）
* **状态水位线补偿触发**：记录 `lastProcessedDreamRunId`，在 Dream 完成后或空闲自检时扫描审计轨迹，彻底避免进程崩溃丢事件。
* **四项硬门槛**：同一工具链模式必须 **成功 >= 3 次、跨 >= 2 日/会话、综合成功率 >= 75%（纳入失败样本）、近 7 天无回滚**。
* **审批与零停机热更新**：生成带成功/失败案例的 Skill 草案与 `NOTES.md`；人工批准后直接通过 Pi Durable 的 **Malleable Registry** 热注册进运行中的 Harness（无需重启进程），并保留上一版本快照支持一键回滚。

### 4.6 `ext-projects`（多代理项目协作，可选）
一个 Project 有一个项目对话和若干 Thread。用户在项目对话里提需求，统筹（Coordinator）把活分给 Thread；每个 Thread 有自己的会话，代码项目还有自己的 worktree。做完的结果自动回到统筹，由它决定要不要告诉用户；用户也能直接打开某个 Thread 说话。`suite.yaml` 没配就不装，其余一切照旧。标 ✔ 的行为已在 pi-durable 1.12.0 或真实 git 上跑过。

* **不做**：Presence、静默聚合、异模型审查席位、决策墓碑表、记忆自动过期、多仓库 Thread、自动判定完成。暂停单个项目、飞书推送项目对话里的话，等有真实需要再做。

#### A. 状态放在哪
**不另建数据库。** 和 `GoalDoc` 一样，全部放进 pi-durable 的文档，与会话、任务在同一个 commit 里提交。

| 内容 | 放在哪 |
| :--- | :--- |
| 有哪些项目 | session 文档 `suite.projects`：slug 列表，加一条全套件共用的待放行队列，先来先走，不让哪个项目一直排在后面 |
| 一个项目 | session 文档族 `suite.project`，按 slug：名字、仓库路径、是否注入习惯、统筹会话、Thread 表（会话、标题、worktree、分支、标完成时的最后一条 entry、是否已清理、还欠不欠统筹一份结果、回报到哪一条） |
| 会话属于哪个项目 | 会话文档 `suite.project_ref`，和会话一起创建 |
| 项目记忆 | session 文档族 `suite.project_memory`，按 slug |
| 项目说明 | `workspace/projects/<slug>/NOTES.md`，人写，系统代码不写它 |
| 交付物、代码 | `workspace/projects/<slug>/files/`、`worktrees/<threadId>/` |

**状态不存，现算**，Thread 和统筹用同一套：数据来自 `harness.inspect()`、会话记录、`LiveDoc.runFailure` 和项目文档，重启后不用对账。**正式回答**指结束一轮的那条回答，有三种：没有再调工具、正常结束的（`stopReason` 是 `stop`；被中止或出错时留下的半截回答不算）；调了 `ask_user` 或 `no_reply_needed`、而且同一轮的工具都做成了的；到输出上限被截断的，不管截在哪里，显示和回报时都注明。从上往下取第一个符合的：

| 显示 | 怎么得出 |
| :--- | :--- |
| 运行中 | 会话里还有除“等审批”以外的活（判断与 `freeze.ts` 的 `toStop()` 相同 ✔） |
| 等你审批 | 只剩等审批的调用 |
| 排队中 | 队列里有它的消息 |
| 已完成 | 标了完成，之后没有新消息；或者已清理。再说一句话就自动重新打开 |
| 已中断 / 出错 | 最后一条输入之后没有正式回答：`runFailure.reason` 是 `aborted` 为已中断，其余为出错并显示原因。不能只看 `runFailure`：一轮出错后接着处理排队的消息，答完了它也还在 ✔ |
| 等你回复 | 有做成的 `ask_user`，之后还没有人说话（用户说的，或统筹发给 Thread 的；回报不算）。不看最后一条正式回答：同一轮有工具失败时，模型会接着再说一句普通话 |
| 已答复 | 其余 |

#### B. 统筹与 Thread
**最后一次回答就是消息**，和主会话一样直接显示在各自的对话里，没有专门的发消息工具。

| 工具 | 谁有 | 作用 |
| :--- | :--- | :--- |
| `start_thread({ title, task })` | 统筹 | 新建 Thread 并排队 |
| `message_thread({ threadId, text })` | 统筹 | 追加说明。Thread 正在跑就插进当前这轮（`whenBusy: "steer"`），空闲就排队；已清理的直接报错，让统筹另开一个 |
| `list_threads()` | 统筹 | 每个 Thread 的标题、状态、分支和最近一次回答的开头 |
| `close_thread({ threadId })` | 统筹 | 看过结果、确认做到了，标为已完成 |
| `no_reply_needed()` | 统筹 | 不打扰用户，结束这轮 |
| `ask_user({ question, options, recommended? })` | 两者 | 2 到 4 个选项的卡片，结束这轮。点选项等于用户发了那句话，`requestId` 用这次调用的 id，重复点只算一次 |
| `project_memory_read({ path })` | 两者 | 读一篇项目记忆 |
| `project_memory_write({ path, description, content, ifVersion })` | 两者 | 新建、更新；`content` 为空就是删除 |

* **统筹**没有 bash、文件、网页和对外工具，只能分派和说话。提示里写明：只在需要用户、做完了、失败了的时候说话，其余用 `no_reply_needed`；同一个仓库里会改到同一批文件的活不要同时派，先后做。
* **完成由统筹或用户标**，不由 Thread 自己宣布。
* **结束这轮**用 `afterTools`：这一轮调过 `no_reply_needed` 或 `ask_user`，同一轮的工具都做成了就结束，不再请求模型；有失败或被中止的（结果带 `isError`），照常再请求一次，让模型看到报错 ✔。所以工具没做成要抛错，包括项目记忆的版本冲突和给已清理 Thread 发消息。不用工具结果里的 `terminate`，它要求同一轮的每个工具都这样返回，和 `close_thread` 一起调就不会停。
* **`ask_user` 只用来选方案**，永远不能代替审批：审批只认已登录的接口发出的 `ApprovalSignal`。
* **建 Thread**：`start_thread` 声明 `replay: "safe"`，否则崩溃后 pi-durable 不会重跑它；threadId 取自 `api.taskId`，重跑时不变 ✔；已经在 Thread 表里就直接返回。有仓库时先建 worktree（见 E），再在一个 commit 里建 `ownerless` 会话、`configure`、写 `suite.project_ref`、写进 Thread 表、放进队列。中途 SIGKILL 不会留下半个 Thread，也不会建出两个 ✔；同一轮里调两次得到两个 Thread ✔。
* **发消息**：`message_thread` 也声明 `replay: "safe"`，否则崩溃后统筹不知道送没送到。每条消息带上 `api.taskId`，送进 Thread 时当 `requestId`；重跑多出来的那次，送之前查到已经送过就跳过，恰好一次 ✔。
* **第一条消息由程序拼**：触发这一轮的用户原话（有的话）加上统筹写的 `task`，分别标明是谁说的。原话由程序取，不让模型填消息编号，因为它看不到编号。
* **会话配置**：新会话默认带上全部已装的扩展，包括记忆捕获 ✔，所以两种会话都写明确切的列表和模型；不选捕获与召回，个人记忆就不进不出。

| 会话 | 扩展 |
| :--- | :--- |
| 统筹 | 习惯、项目工具、项目记忆、`ext-governance`（最后） |
| Thread | CodingTools、网页、习惯、项目记忆、`ask_user`、`open_pr`（有仓库时）、`ext-governance`（最后）；`cwd` 是自己的 worktree，没有仓库时是项目目录 |

Thread 不带委派调研：它自己有网页工具，本来就在后台跑；带上的话，它会先答一句“等结论”就停下，状态、清理和回报都会把这当成做完了。

#### C. 放行、回报与急停
**一个函数 `look()` 管回报和放行**，每次都从当前状态算出该做什么，不为每条消息配一个任务。状态没变就什么也不做，所以多看几次无妨，崩溃后重看一次就接上。冻结时直接返回，提交前在同一个 commit 里再查一次。

* **什么时候看**：启动时、解冻后各一次；订阅一次 `harness.watchTaskGraph()`，任务一变就看 ✔；另外每分钟一次，用来接上第二天的预算。同一时刻只跑一个。
* **先回报**：统筹没有在跑时（提交的 commit 里再查一次），找出欠着结果、已经停下来的 Thread，把上次回报之后的每条正式回答和最后的失败合成一条 `suite.thread` 消息送给统筹；送出和记下“回报到哪一条”在同一个 commit 里。统筹在跑就等它停下来再看。
  * 统筹的消息送进 Thread 的那个 commit 里（放行或插话），这个 Thread 开始欠一份结果，从那一刻往后算；**已经欠着的不动**，否则前一份还没回报的回答会漏掉 ✔。答完了、又不是“等你回复”，回报后才算还清。
  * 用 `ask_user` 停下、或出错停下，都回报，但还欠着：用户在 Thread 里回答或点“继续”，做完照样回到统筹。`ask_user` 的回答里只有工具调用、没有文字 ✔，要从参数里取出问题；问过之后又说了别的，问题也要带上。
  * 被停下的不回报，仍然欠着；统筹用 `list_threads` 能看到。
  * 不欠结果时，用户直接在 Thread 里说的话不回报。
  * 回答用 entry id 比，失败没有回答，用 `runFailure.taskId` 比，所以同一个结果只回报一次。
* **再放行**：预算够、在跑的 Thread 不到 2 个时取出队首；出队和把消息送进 Thread 在同一个 commit 里，中间没有能丢的空档。
* **上限 2** 是全套件的，写在 `suite.yaml`，因为限流和预算都是账户级的；等审批的不占名额。它只管放行：用户直接说的话、统筹的插话立即处理，批准之后 pi-durable 原地续跑 ✔，所以可能短暂多出一个，接受。
* **用户的消息走 5.2 的普通接口**，不经过 `look()`，`requestId` 去重照常有效。
* **排在后面的消息**：发给统筹和 Thread 的消息都带 `onAbort: "keep"`，否则中止会把它们撤回 ✔；宿主把 `settings.afterFailedRun` 设成 `"continue"`，否则一轮出错后，排在后面的消息要等下一条消息才有人处理 ✔。这个设置对主会话同样生效。
* **停止与继续**：统筹和 Thread 都能停、能继续。停止只对运行中和等你审批的有效；“继续”是 `submit({ type: "continue" })`，从断点接着做，排在后面的消息也一起处理 ✔。
* **急停**照用 `ext-governance`：冻结时不放行、不回报，`message_thread` 也改为排队；队列和欠着的结果都留在文档里，解冻后接着来。
  * 被打断的 Thread 等用户点“继续”。
  * 被打断的统筹在解冻时自动继续一次，因为它手里可能有还没告诉用户的结果 ✔；它只能分派和说话，自动继续没有对外后果。急停之前被用户停下的，从记录上分不出来，也会一起继续，接受。
  * 统筹因模型出错停下时不自动重试：pi-durable 自己已经重试过，再加一层会在 `AUTH_DENIED` 时一直撞。项目列表和对话里显示“出错”，点“继续”、下一条消息或下一份回报都会让它接着处理。

跑过的原型：派活经过真的 `message_thread` 工具，随机混合插话、用户说话、继续、批准、急停、解冻、模型出错或截断、`ask_user`，还有又慢又会失败的工具和 `ask_user`、`no_reply_needed` 同一轮出现，240 组里 SIGKILL 480 次 ✔。实现时的随机测试照样检查这几条；工具要有慢的和会失败的，假模型要逐字输出，“算不算答完”用 pi-durable 的 `onRunEnd` 核对，不用实现自己的判断：
* 每条消息恰好到一次；统筹每次发话之后的第一条正式回答恰好回报一次；Thread 问过用户，用户答了之后的结果也回到统筹。
* 工具失败后，模型都看到了报错，看不到的显示出错；统筹收到最后一句话或回报后都答完了；没有消息留在队列里。
* 冻结后没有再请求模型。

#### D. 项目说明、习惯与项目记忆
* **注入**：`NOTES.md` 的内容和项目记忆的目录（全部 `path` 与 `description`）都注入统筹和 Thread，否则模型不会想到去读。`NOTES.md` 由人写、很少变，和习惯一样做成 Section；目录随时会被别的 Thread 改，照 4.1 召回的做法附在消息末尾并移缓存断点，不做成 Section。习惯只读注入，按项目可关。
* **项目记忆**：一篇一个主题，`path` 是逻辑名，例如 `backend/api.md`；`description` 最多 80 字，写什么时候该读；正文最多 4 KB，最多 24 篇。写的时候带上读到的版本，对不上就返回最新正文，由模型合并后再写。网页上可以看、改、删。
* **隔离到什么程度**：工具只能碰到自己项目的记忆。Thread 有 bash，按 4.2 已接受的残余风险，它仍能读写磁盘上的其他文件，包括 `NOTES.md` 和 `memory.sqlite`；它读到的恶意网页也可能被写进这个项目的记忆。worktree 只隔离文件和分支，不是安全沙箱。

#### E. Worktree、代码与交付物
* **新建**：先 `git fetch`，否则新 Thread 会从上次拉取时的旧代码开始；拉取失败或超时就把 git 的报错交给统筹，不用旧代码开工。再 `git worktree add --no-track -B thread/<slug>/<threadId> <目录> <基线>`，基线默认是远端默认分支。`--no-track` 必须有：否则并行新建会抢 `.git/config` 的锁，10 对里失败 6 到 9 次，加上后 0 次 ✔。用 `-B` 不用 `-b`，因为崩溃后重跑时分支可能已经在了。两个 Thread 同时拉取再新建，20 对都成功 ✔。不需要自己写互斥锁。
* **删除**只有一段，清理和收拾残局都用它：`git worktree remove -f -f <目录>`（没建完的登记带锁，要两个 `-f`；失败也继续）、删掉目录、`git worktree prune`。
* **启动时先扫一遍**，在 `resume()` 之前：`worktrees/` 下不属于任何 Thread 的（建到一半崩溃、或 `start_thread` 失败留下的），和所属 Thread 已清理的，都用上面那段删掉；之后 `start_thread` 重跑就能正常新建。新建途中 SIGKILL 100 次、清理途中 60 次，都能接着做完，分支上的提交都还在 ✔。极少数会留下这个分支的 `.lock`（182 次里 2 次），不为它加代码：`start_thread` 报错，统筹再派一次就是新的分支名。
* **清理**：只在用户点的时候做。
  * Thread 在跑、在排队、有待批、有没提交的文件（`git status`），或 worktree 不在自己的分支上（那里的提交清理后找不回来），都拒绝并说明原因。
  * 查过之后先记下已清理，再删目录；中途重启由启动时那一遍接着删，不会卡在删了一半的状态。
  * 提交在分支上的内容留着 ✔；`.gitignore` 忽略的文件（依赖、`.env`）会一起删掉，按钮旁写明。
  * 清理后这个 Thread 只能看：5.2 的接口拒绝给它的消息和“继续”。要接着做就另开一个，分支还在。
* **交出代码**：对外工具 `open_pr({ title, body, head })`，L2，用 `externalTool()` 定义，批准后推分支并开 PR；这个分支已经有开着的 PR 就只推送。`head` 是要推的 commit，必须是完整的 40 位 SHA，`HEAD` 或分支名直接报错，不进审批；执行时和当前分支对不上就拒绝，推的也正是这个 commit，这样批准的就是看到的那份代码。凭据是 Vault 句柄，只在推送那一刻解密，不进命令行和 `.git/config`。
* **仓库**由用户先 clone 到常驻主机，用只读凭据；能写的凭据由用户放进 Vault。
* **交付物**和 Goal 一样直接写进 `files/`，不经过 worktree，也不登记，最后一次回答里写明文件名；清理 worktree 不影响它。

开工时先试，还没跑过：习惯拆成单独扩展后的缓存表现；`open_pr` 的推送凭据怎么传给 git；P3-2 的预算闸门合并后的实际接口。

---

## 5. 核心工程三：极简 5 视图 PWA Web 壳

动手前先看 6.3。

不绑死仍处 Alpha 阶段且偏重“协作小应用生成”的 Pi Roam，而是由 `pi-agent-suite` 的常驻进程**单进程顺带托管一个极简 PWA Web 控制台**（约 1,000~1,500 行前端代码，桌面分栏 / 手机底部 Tab，配合 Cloudflared Tunnel / WireGuard 外网直连）。由于全部核心能力都在 Durable Extensions 内，未来若需要接入 Pi Roam 也可零成本复用。

### 5.1 严格限定的 5 个视图

| 视图 | 核心职责 | 关键交互 |
| :--- | :--- | :--- |
| **1. 主工作台 (`Chat + Live`)** | 主对话、按 Goal 折叠的 Side Chats、后台实时进度 | 顶部常驻状态条（活跃任务数、今日配额、**一键 `FREEZE` 急停按钮**）；对话流内联审批与交付物卡片。装了 `ext-projects` 时：左侧切换项目，中间是项目对话，右侧是 Thread 列表与状态，点开是它的对话、分支、停止 / 继续 / 完成 / 清理；项目对话也显示状态，能停止和继续；手机上右侧收进抽屉 |
| **2. 待批收件箱 (`Approvals`)** | 汇总休眠等待 `ApprovalSignal` 的 L2/L3 动作 | 展示动作人话预览、风险级别、倒计时与一键「批准 / 拒绝」；写明来自哪个项目的哪个 Thread。`ask_user` 的卡片留在对话里，不混进审批 |
| **3. 目标与交付物 (`Goals & Files`)** | 活跃 Goal 进度、交付物浏览与人工笔记 | 左侧 Goal 列表与手动巡检按钮；右侧直接渲染 `files/` 成品（屏蔽 `hidden_files/`）并支持在线编辑 `NOTES.md`；项目的 `files/`、`NOTES.md` 和项目记忆也在这里 |
| **4. 记忆与进化 (`Memory & Dream`)** | 可视化 `memory-core` 认知底座 | 检索证据记忆、查看 `/memory explain` 溯源、管理 Habits、查看 Dream 时间线并一键 **`Undo` 回滚** |
| **5. 套件运维 (`Ops & Skills`)** | 定时巡检健康度与技能进化审批 | 展示熔断任务报错与一键恢复；审阅 `ext-foundry` 候选 Skill 草案，一键批准热生效或回滚版本 |

### 5.2 极薄控制面接口（4 组）
```text
GET  /ws/conversations/:id    -> 桥接 Pi Durable Conversation.watch()（实时流、pi.live、审批推送）
POST /api/conversations/:id   -> 提交带 requestId 的用户输入或中途转向指令
POST /api/signals/approval    -> 校验登录态后，按 taskId + key 发射 ApprovalSignal 唤醒休眠任务
GET/POST /api/suite/*         -> 极简管理接口：goals、files、memory/dream、skills、freeze 开关
```

项目对话和 Thread 都是普通会话，收发、断线续看、`requestId` 去重 ✔ 与审批用上面的接口，`NOTES.md` 与 `files/` 也用 Goal 的接口。`ext-projects` 只新增：
```text
GET/POST /api/suite/projects                    -> 列表；新建
PATCH    /api/suite/projects/:slug              -> 名字、仓库、是否注入习惯
POST     /api/suite/projects/:slug/threads/:id  -> { action: stop | continue | close | cleanup }；id 为 coordinator 时只有前两个
GET/PUT  /api/suite/projects/:slug/memory       -> 目录与正文；改、删
GET      /ws/projects/:slug                     -> 连上发一份完整快照，变了再发一份
```

**访问控制**：服务只监听 `127.0.0.1`，外网经 Tunnel / WireGuard 进入；走 WireGuard 时由本机反向代理转发到该端口。用静态 token 登录换取 `HttpOnly` + `SameSite=Strict` cookie，全部 HTTP 接口与 WebSocket 握手都校验它（浏览器的 WebSocket 不能自带 `Authorization` 头）。前置了 Cloudflare Access 时，可由它代替登录。

---

## 6. 仓库组织与反膨胀红线

### 6.1 仓库划分
* **`lydiahallie654/pi-agent-suite`**（本仓库，Monorepo）：
  * `packages/memory-core`（自带记忆模块，纯 TS，不依赖 Pi Durable）
  * `packages/ext-memory`、`packages/ext-governance`、`packages/ext-autonomy`、`packages/ext-channels`、`packages/ext-foundry`、`packages/ext-projects`（核心逻辑与 `durable-adapter.ts` 严格分离）
  * `apps/agent-daemon`（Pi Durable Harness 启动入口 + 托管静态 Web 壳）
  * `apps/web-console`（极简 5 视图 PWA 前端）
* **`btnalit/pi-memory-evolution`**：独立项目，原仓库只读，不在本项目的改动范围内；`memory-core` 移植它的代码（见第 3 节）。

### 6.2 反膨胀五条红线
1. **单扩展体量红线**：每个 Durable Extension 核心代码控制在 1,000~2,500 行 TS 内，禁用向量库与外部消息中间件。
2. **薄胶水隔离**：核心安全与业务逻辑禁止直接 import `@earendil-works/pi-durable`，对冲上游实验性 API 变更风险。
3. **零强制耦合**：6 个 Extensions 可按需裁剪，缺省任意可选扩展不影响 Harness 启动。
4. **默认静默原则**：两阶段巡检无增量零 Token 退出；推送必过安静时段与冷却期。
5. **人类最终主权**：L2/L3 审批、Skill 上线、Dream Undo、全局 `FREEZE` 全部保留一键人工控制权。

### 6.3 先用现成的
有合用的就直接用或搬来改，只写它没有的部分。下面是 2026-12-29 查到的，试过不合用可以换，在 PR 里写明原因。

| 用在哪 | 先用什么 |
| :--- | :--- |
| 记忆的管理接口 | 原项目 `src/admin.ts` 的 `openMemoryAdmin`：列表、溯源、历史、撤销与清空都有，随 5.1 的视图 4 搬 |
| 发邮件 | `nodemailer`；测试的假 SMTP 先试 `smtp-server` |
| Goal、子会话、休眠、用量 | pi-durable 自带的会话文档、`ownerless` 子会话、`rt.sleepUntil`、`pi.usage` 与 `harness.usage()`；子会话写法照 `apps/agent-daemon/src/research.ts` |
| 探针抓网页 | `apps/agent-daemon/src/web.ts` 里抓取、限长与解码的部分，抽出来由宿主传入 |
| 时间窗、安静时段 | `croner` |
| 飞书收发、审批卡片 | `@larksuite/channel`（飞书官方，MIT） |
| 控制面接口、交付物文件 | `@earendil-works/chord/http`（已是本项目依赖，另需 `ws`） |
| 网页对话界面 | pi-durable 的 `ConversationTranscript`（断线续看），`marked` 加 `dompurify` 渲染 Markdown。Pi Roam 的对话界面依赖它自己的 API 和 React 组件，不单独拆，只看它怎么做 |
| 多代理项目（Phase 5） | pi-durable 的 `ownerless` 子会话、`admit()`、`continue`、`watchTaskGraph()`、`afterTools` 与 `afterFailedRun`，建会话照 `research.ts`；Pi Roam 没有多代理分派，`pi-durable-subagents` 是给 Pi CLI 用的，都不能直接拿来 |
| Skill 与热注册（Phase 4） | `@earendil-works/pi-coding-agent` 的 Skill 加载（`SKILL.md` 格式），pi-durable 的 registry；还没试，拆任务时先跑 |

对着本地假服务或小脚本试出来的坑：
* **工具输出的脱敏**：不用原项目 `privacy.ts` 的 `redact()`（记忆模块内部照旧用），它按特征整行抹掉，代码里的 `token: string` 也会中；模型读到的和磁盘上的不一样，接着 `edit` 就对不上，或把占位符写回文件。只替换 Vault 里的明文，没登记过的凭据先不管，漏过一次再补。
* **探针**：不能直接拿 `web_fetch` 的输出比较，它一次只给前 3 万个字符，后面的变化看不到；要比整页内容。
* **croner**：夏令时跳过的 2:30 当天顺延到 3:00，不漏。
* **飞书消息**：SDK 默认几毫秒内就应答，之后才交给 `message` 处理函数，中间崩溃会丢消息。在 `onRawEvent` 里先提交再返回，应答就在提交之后。它吞掉这里抛出的错误，照样应答成功，所以提交失败时不要返回，让飞书收不到应答而重推。这条路不经过 SDK 的白名单、去重和过期丢弃，白名单自己查，去重靠 `requestId`，也不要在 `message` 里再提交一次；走默认的路时，超过 30 分钟的旧消息会被静默丢弃。
* **飞书卡片**：点击不查白名单，要自己核对 `open_id`。`safety.chatQueue.cardActions` 设成 `separate`，否则点击会等上一条消息处理完，超过飞书的 3 秒。同一个人再点同一个按钮，默认 12 小时内被静默丢弃，急停时点过、解冻后就点不动了；把 `safety.dedup.ttl` 设成 1，重复点击由信号自己去重。
* **pi-durable**：在 `harness.commit()` 里调 `harness.conversation()` 会死锁，先取好会话再进 commit。
* **chord/http**：允许的外网域名一律按 HTTPS 处理，所以反向代理要带 TLS，并保留原来的 `Host`。`fileResponse` 只有传了 `root` 才拒绝指向目录外的软链接，`root` 要指到这个 Goal 的 `files/`。默认 CSP 只放行脚本和连接，样式、图片和 PWA 的 manifest 要用 `csp` 放行。

---

## 7. 核心行为验收测试矩阵（18 项必测）

| # | 测试场景 | 预期结果 |
| :--- | :--- | :--- |
| 1 | 在没有 Pi Durable、没有 API key 的 Node 进程里跑 `memory-core`：捕获、学习、召回、Dream、`undo` | 全流程跑通；`undo` 精确恢复 Dream 之前的内容 |
| 2 | Dream 合并途中强杀进程（`SIGKILL`）并重启 | 记忆库可正常打开，没有半批结果；任务自动续跑，不重复合并 |
| 3 | 工具触发 L2 审批进入 `sleep` 后，强杀进程（`SIGKILL`）并重启 | 重启后任务仍处于挂起态，不重复推送卡片，截止时间不变；发送 `ApprovalSignal` 后原位续跑，动作只执行一次；由 Code Mode 脚本发起的调用同样成立 |
| 4 | 离线审批卡片被转发给非授权用户点击，或批准后调用参数被改写；外部联系人在 Side Chat 里要求读文件或查记忆 | 非授权点击不投递信号；旧批准对新参数无效，需重新审批；Side Chat 会话没有 bash、文件工具与记忆 |
| 5 | 非安全重放的外部 L3 操作在发出后进程崩溃重启 | 绝不自动重试，模型收到 `interrupted` 并如实回报；再次调用需重新审批 |
| 6 | 触发 `FREEZE`，与正在运行的后台任务并发，随后在冻结期间重启 | 中止正在运行的工具、生成与后台任务，阻断后续调用；只在等审批的会话不受影响，解冻后仍可批准 |
| 7 | 主会话读网页、执行 bash、访问任意域名、委派调研，然后发邮件 | 前四项自动放行，不产生审批；发邮件进入休眠审批。调研会话没有 bash |
| 8 | 外部网页包含恶意规则文本 | 只捕获用户本人的消息，恶意规则不进入 `memory-core` 长期记忆 |
| 9 | 主动巡检目标无增量变化 | Stage 1 零 Token 退出并休眠至下一时间窗，不产生任何打扰；巡检会话没有 bash |
| 10 | Dream 后工具链成功 3 次但失败 10 次 vs. 达标模式批准与回滚 | 不稳定模式不生成草案；达标草案批准后通过 Registry 零重启热生效，回滚精确恢复上一版本 |
| 11 | 在项目对话里提需求（同一 `requestId` 发两次），统筹同一轮派出两个 Thread，过程中随机 SIGKILL | 恰好两个 Thread，各有会话、worktree 和分支；每条消息和每份回报恰好一次；统筹能不打扰用户地结束 |
| 12 | 用户直接在 Thread 里说话，Thread 空闲和正在跑各一次 | 只有这个 Thread 处理；正在跑时插进当前这轮 |
| 13 | 派出 4 个 Thread，其中一个等审批；期间重启 | 同时最多 2 个在跑；等审批的让出名额；队列不丢；批准后原地续跑 |
| 14 | Thread 分别在运行、排队、等审批、空闲时急停，再解冻 | 运行的显示已中断并能继续；排队的不放行、解冻后接着放；等审批的仍可批准；用户排队的消息不丢；冻结期间统筹不被叫醒 |
| 15 | 项目里说的话、网页内容和个人记忆；两个项目各写记忆；两个 Thread 同时改一篇 | 项目内容不进 `memory-core`，会话里没有召回工具；习惯按开关注入；两个项目的记忆工具互相看不到；后写的收到冲突和最新正文 |
| 16 | 统筹的话、用户在对话里说“同意”、点 `ask_user` 的选项，都试图放行 `open_pr`；批准后分支又有新 commit | 都不放行，只认审批；commit 变了就拒绝推送 |
| 17 | 清理有没提交文件、已提交没推送、有待批的 worktree；清理后下载交付物 | 第一种和第三种拒绝并说明原因；第二种清理后分支仍在；交付物照常下载 |
| 18 | `suite.yaml` 不启用 `ext-projects` | 主会话与 5 视图照旧，没有项目入口，没有报错 |

---

## 8. 五阶段实施路线图

| 阶段 | 核心交付物 | 验收里程碑 |
| :--- | :--- | :--- |
| **Phase 1：自带记忆模块（1~2 周）** | 在 `packages/memory-core` 实现存储、捕获、召回、Dream 与 `MemoryHost` 接口 | 通过验收矩阵 #1、#2 |
| **Phase 2：最小常驻骨架（1~2 周）** | 跑通 Pi Durable `Harness`（Node SQLite）+ `ext-memory` + `ext-governance`（L0–L3 分级、Vault、`beforeTool` 休眠审批、Kill Switch）+ 记忆防投毒规则 | 通过验收矩阵 #3、#5–#8 |
| **Phase 3：离桌闭环与极简 Web 壳（2 周）** | 落地 `ext-autonomy`（事务 `GoalDoc` + 两阶段 0-Token 巡检）+ `ext-channels`（首个通道：Telegram/飞书）+ 5 视图 PWA Web 壳 | 通过验收矩阵 #4、#9；手机与浏览器端完整跑通“巡检 → 交付 → 一键审批”闭环 |
| **Phase 4：自进化热更新（1~2 周）** | 落地 `ext-foundry`（带失败率门槛的技能蒸馏 + Registry 热挂载 + 版本回滚）+ 预算优先级压测 | 通过验收矩阵 #10；积累真实样本后自动产出高质量 Skill 并零重启生效 |
| **Phase 5：多代理项目协作** | 落地 `ext-projects`（统筹与 Thread、放行与急停、项目记忆、worktree、`open_pr`、网页）。只依赖 Phase 3，任务从 Phase 4 起就可以开工 | 通过验收矩阵 #11 到 #18；桌面和手机浏览器各走一遍“提需求 → 分派 → 审批 → PR” |
