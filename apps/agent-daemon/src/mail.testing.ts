// 只给测试用：本机的假 SMTP 和连它的 suite.yaml 片段。
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { Vault } from "@pi-agent-suite/ext-governance";
import { SMTPServer } from "smtp-server";

const PASSWORD = "correct horse battery staple";

/** 只收用对了密码的信；`mails` 是收到的，按先后。收下后过一会儿才答复，好让重启和急停赶在中间 */
export async function mailServer(t: TestContext) {
	const mails: string[] = [];
	const server = new SMTPServer({
		disabledCommands: ["STARTTLS"],
		allowInsecureAuth: true,
		disableReverseLookup: true,
		closeTimeout: 0,
		onAuth: ({ username, password }, _session, callback) => callback(password === PASSWORD ? null : new Error("wrong password"), { user: username }),
		onData: async (stream, _session, callback) => (mails.push(await text(stream)), setTimeout(callback, 20)),
	});
	server.on("error", () => {}); // 发到一半被急停的连接
	const listening = server.listen(0, "127.0.0.1");
	await once(listening, "listening");
	t.after(() => server.close());
	const { port } = listening.address() as AddressInfo;
	return { mails, yaml: `mail: { host: 127.0.0.1, port: ${port}, security: none, from: me@example.com, user: me, password: vault://smtp }\n` };
}

export const storePassword = (home: string) => new Vault(join(home, "vault")).set("smtp", PASSWORD);
