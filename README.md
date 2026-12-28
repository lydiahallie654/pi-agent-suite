# pi-agent-suite

基于 Pi 的个人自治代理套件。方案见 [docs/architecture.md](docs/architecture.md)，进度见 `npm run loop -- next`。

```sh
npm ci --ignore-scripts   # Node >= 22.19
npm run check             # 账本 + typecheck + 测试，与 CI 相同，不需要任何 API key
npm run loop -- next      # 现在能做什么、谁在做
```

开发由 agent 会话按 [CLAUDE.md](CLAUDE.md) 的循环推进，任务和阶段出口在 [docs/plan.json](docs/plan.json)。
