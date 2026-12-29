# agent-daemon

常驻进程：打开 `~/.pi-agent-suite/durable/durable.sqlite`，续跑上次没做完的事。

`~/.pi-agent-suite/suite.yaml`：

```yaml
model: { provider: anthropic, modelId: claude-opus-5-6 }
# search: tavily   # 不写就没有搜索工具，只能读网页；要配 TAVILY_API_KEY
# extensions: []   # 不写就全装；写了就只装列出的，现在有 ext-governance（审批、急停与凭据）
# mail:            # 不写就不能发邮件；写了就必须装 ext-governance，每封信都要审批
#   host: smtp.example.com
#   port: 465
#   security: tls  # 465 用 tls，587 用 starttls；none 不加密，只用于本机的中继
#   from: me@example.com
#   user: me@example.com
#   password: vault://smtp   # 只写凭据的名字，密码按下面的办法存
```

模型的 API key 走各 Provider 自己的环境变量，和 `TAVILY_API_KEY` 一起写在 `~/.pi-agent-suite/env`（一行一个 `NAME=value`，权限 `0600`）。

工具要用的凭据从标准输入存进加密的凭据仓，模型只看得到 `vault://名字`：`node packages/ext-governance/src/vault.cli.ts ~/.pi-agent-suite smtp`（最后是凭据的名字）。密钥是自动生成的 `~/.pi-agent-suite/vault/master.key`。不要在 `env` 里设 `SUITE_VAULT_KEY`：命令行读不到它，会另建一把密钥，常驻进程就启动不了。

用 systemd 用户服务常驻。`agent-daemon.service` 假设仓库在 `~/pi-agent-suite`、node 在 `/usr/bin/node`，不同就改 `ExecStart`：

```sh
mkdir -p ~/.config/systemd/user
cp apps/agent-daemon/agent-daemon.service ~/.config/systemd/user/
systemctl --user enable --now agent-daemon
loginctl enable-linger              # 退出登录后继续运行
journalctl --user -u agent-daemon -f
```

急停：建一个 `~/.pi-agent-suite/.killswitch` 文件，从这时起每次工具调用都被拒绝；再重启服务，正在跑的也停下。删掉文件并重启就解冻。等待审批的调用只写在日志里（`approval pending`，被急停取消的是 `approval cancelled`），能批准它的界面在 Phase 3。
