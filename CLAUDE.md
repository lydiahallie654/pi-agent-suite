# pi-agent-suite

原则：**不要过度设计，不要过度防御。** 只做任务和它的 exits 要求的；没有真实场景会触发的抽象、配置项和兜底不写。

## 循环

任务和阶段出口只有一处：`docs/plan.json`。会话没有别的状态，谁来都从这里接着做。

全流程走 PR：方案、任务拆分、实现、测试、出口验收、改流程本身，都以合并的 PR 为准，不直接推 main。这样每个环节都经过自审，并听到外部独立审查的意见。发布和部署只用已合并到 main 的 commit。

1. **取任务**：`npm run loop -- next`，从 `ready` 里取第一个。有 `external opinions to answer first` 就先处理：要改的开 PR，不采纳的写明理由，然后关掉 issue。`ready` 为空就停下，告诉 Victor 在等什么。
2. **认领**：从最新 main 开分支，尽早开 draft PR，标题 `type(任务 id): 说明`。标题就是认领，别人的 `next` 会跳过它。
3. **做**：先写会红的测试，再写实现。任务太大就在同一个 PR 里把 `plan.json` 拆细。
4. **收尾**：`npm run check` 通过。同一个 PR 里把任务标 `done: true`；出口真的达成时写 `met`，内容是证明它的测试文件路径或 `https://` 链接。本阶段出口全部达成时，把 `phase` 加一。
5. **自审**：CI 绿后标为 ready，用 `reviewer` subagent（`.claude/agents/reviewer.md`）评审，只给它 repo 和 PR 号。没有这个 agent 类型时，用通用 subagent 并让它先读那个文件。把它的结论原样发成 PR 评论，最后一行是裁定。`fail` 就修，然后对新 head 重审；连续三次不过就停下找 Victor。
6. **外部独立审查**：自审通过后向 `lydiahallie654` 请求 review，每个 PR 都要。那边用另一家的模型，说明见 [docs/external-review.md](docs/external-review.md)。她给的是独立意见，不做决定：逐条核实，对的就改，不采纳的写明理由，由作者会话裁定。每份 review 回一条 PR 评论，最后一行 `EXTERNAL <review id> answered`。改了代码就对新 head 重新自审，不需要等她再审或批准。自审通过 2 小时后仍没有意见就继续往下走。
7. **合并门**：在最新 main 的检出上跑 `node scripts/loop.mjs gate <pr>`，最后一行是 `RESULT ok` 才能合。落后 main 就先合入 main，再对新 head 自审。
8. **合并**：过门后作者会话直接 squash 合并，带上过门的 head：`gh api -X PUT repos/lydiahallie654/pi-agent-suite/pulls/<pr>/merge -f merge_method=squash -f sha=<head>`。例外：PR 里有「只有 Victor 能做」的决定，过门后还要他明确同意才合。合完回到 1。

`btnalit/pi-memory-evolution` 是独立项目，**不动它**：不推分支、不开 PR。我们只参考它的部分代码，在本仓库独立开发；觉得它有可优化的地方，只给它提 Issue。

## 只有 Victor 能做

改变目标或边界（包括阶段出口的含义、`owner` 是他的任务、放宽这一节）、需要他账户权限的操作、不可逆的对外操作（发布 npm、部署、动真实凭据或数据）。需要时说清楚要他做什么，同时继续做不依赖它的任务。其余自行决定并推进。

## 三个度量

`next` 每次先报这三个数，全部从 `plan.json` 和已合并的 PR 自动算，没有要手工填的。

| 度量 | 怎么算 | 目标 | 没达标时 |
|---|---|---|---|
| 高效率 | 近 7 天完成的任务，每个任务的 PR 打开时间合计，取中位数；同时报完成了几个 | ≤ 24 小时（暂定） | 找出卡在哪一步（CI、自审、等意见），先改那一步。还开着的 PR 超时会在 `in flight` 里标出 |
| 高质量 | 最近完成的 20 个任务里，合并后没有再被 `fix` 或 `revert` 的比例 | ≥ 90%（暂定） | 看列出的返工任务，把漏过的那类问题补成规则和测试。不停下取任务 |
| 高完成度 | 到当前阶段为止，已达成出口的比例；同时报全项目的进度 | 100% 才能进下一阶段，由 `check` 强制 | 照 `next` 做未完成的任务 |

只要 PR 里修了已合并的东西，标题就用 `fix(原任务 id)`，否则质量数是假的；同时做了新任务，就把两个 id 都写上：`fix(P1-1, P1-2)`。多开 PR 不会让时间变短，因为按任务合计；拆碎任务能让时间变短，但完成度按出口算，不会跟着变好，所以三个数要一起看。Phase 1 结束时按实际数据提出新目标，由 Victor 定。

## 代码

- TypeScript 由 Node 直接运行，没有构建步骤：import 带 `.ts` 后缀，不用 `enum` 等需要转译的语法。测试用 `node:test`，放在被测文件旁边。
- 测试不用真实模型和 API key：模型用 pi-ai 的 `fauxProvider`，崩溃恢复用真实子进程加 `SIGKILL`，写法见 `test/durable-resume.test.ts`。
- Pi 的包锁定精确版本。`@earendil-works/pi-durable` 的 API 会不经通知改变，用之前读 `node_modules` 里的 README 和 `.d.ts`，不凭记忆写。升级单独开 PR。
- 这个仓库是公开的：不提交凭据、真实记忆数据和个人信息。

## 改这套流程

漏过一次的事，能由仓库内容判断的，加进 `scripts/loop.mjs` 并带一个会红的测试；判断不了的，在这里加一行。从没拦住过东西的规则就删掉。
