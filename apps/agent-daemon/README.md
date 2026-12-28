# agent-daemon

常驻进程：打开 `~/.pi-agent-suite/durable/durable.sqlite`，续跑上次没做完的事。

`~/.pi-agent-suite/suite.yaml`：

```yaml
model: { provider: anthropic, modelId: claude-opus-5-6 }
# search: tavily   # 不写就没有搜索工具，只能读网页；要配 TAVILY_API_KEY
```

模型的 API key 走各 Provider 自己的环境变量，和 `TAVILY_API_KEY` 一起写在 `~/.pi-agent-suite/env`（一行一个 `NAME=value`，权限 `0600`）。

用 systemd 用户服务常驻。`agent-daemon.service` 假设仓库在 `~/pi-agent-suite`、node 在 `/usr/bin/node`，不同就改 `ExecStart`：

```sh
mkdir -p ~/.config/systemd/user
cp apps/agent-daemon/agent-daemon.service ~/.config/systemd/user/
systemctl --user enable --now agent-daemon
loginctl enable-linger              # 退出登录后继续运行
journalctl --user -u agent-daemon -f
```
