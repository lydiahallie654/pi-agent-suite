// The first external tool from end to end, against a mail server in this process.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { SMTPServer } from "smtp-server";
import type { SMTPServerAddress, SMTPServerOptions } from "smtp-server";
import { createMail, Vault } from "./index.ts";
import type { MailOptions } from "./index.ts";
import { temporary, test } from "./test-case.ts";
import type { Opened } from "./test-harness.ts";
import { answers, calls, context, eventually, open, waiting } from "./test-harness.ts";

const PASSWORD = "correct horse battery staple";

type Point = "connect" | "login" | "message";

/** Takes mail, except for addresses at `refused.example`. A client that gets to `silentAt` hears nothing more. */
async function mailServer(t: TestContext, { silentAt, refusal, ...options }: { silentAt?: Point; refusal?: string } & SMTPServerOptions = {}) {
	const reached: Point[] = [];
	const logins: unknown[] = [];
	const mails: { from: string; to: string[]; text: string }[] = [];
	const at = (point: Point, answer: () => void) => {
		reached.push(point);
		if (point !== silentAt) answer();
	};
	const server = new SMTPServer({
		allowInsecureAuth: true,
		disabledCommands: ["STARTTLS"],
		disableReverseLookup: true,
		closeTimeout: 0,
		onConnect: (_session, callback) => at("connect", callback),
		onAuth: ({ username, password }, _session, callback) => {
			logins.push({ username, password });
			at("login", () => callback(refusal ? new Error(refusal) : null, { user: username }));
		},
		onRcptTo: ({ address }, _session, callback) => callback(address.endsWith("@refused.example") ? new Error("nobody here") : null),
		onData: async (stream, { envelope }, callback) => {
			mails.push({ from: (envelope.mailFrom as SMTPServerAddress).address, to: envelope.rcptTo.map(({ address }) => address), text: await text(stream) });
			at("message", callback);
		},
		...options,
	});
	server.on("error", () => {}); // a client that is stopped
	const sockets: Socket[] = [];
	const listening = server.listen(0, "127.0.0.1").on("connection", (socket: Socket) => sockets.push(socket));
	await once(listening, "listening");
	t.after(() => server.close());
	return { reached, logins, mails, port: (listening.address() as AddressInfo).port, hangUp: () => sockets.forEach((socket) => socket.destroy()) };
}

const letter = (changes: { to?: unknown; subject?: string; body?: string } = {}) => calls("send_mail", { to: ["bob@example.com"], subject: "你好", body: "See you\nat ten", ...changes } as any);

function mailer(home: string, port: number, options: Partial<MailOptions> = {}) {
	const vault = new Vault(join(home, "vault"));
	vault.set("smtp", PASSWORD);
	return createMail(vault, { host: "127.0.0.1", port, security: "none", from: "me@example.com", user: "me", password: "vault://smtp", ...options });
}

/** The model gets to work, up to the call that waits for approval. */
async function ask(opened: Opened) {
	const submission = await opened.go();
	const request = await Promise.race([waiting(opened), submission.wait(context).then(() => assert.fail("nobody was asked"))]);
	return { submission, request };
}

/** The model writes `mail`, which is approved after `before` is done. What the model is told, and what the user was shown. */
async function send(home: string, port: number, { mail = letter(), options, before = () => {} }: { mail?: ReturnType<typeof letter>; options?: Partial<MailOptions>; before?: () => void } = {}) {
	let told = "";
	const opened = await open(home, [mail, answers((result) => (told = result))], [mailer(home, port, options)]);
	const { submission, request } = await ask(opened);
	before();
	assert.equal(await opened.governance.decide(opened.harness, { ...request, allow: true }, context), "delivered");
	await submission.wait(context);
	const transcript = JSON.stringify(await opened.root.context(context));
	await opened.harness.close(context);
	return { told, preview: request.preview, transcript };
}

test("a mail waits for approval, then leaves once, as it was shown, and its password is not in the transcript", async (t) => {
	const { reached, logins, mails, port } = await mailServer(t);
	const { told, preview, transcript } = await send(temporary(t), port, { mail: letter({ to: ["bob@example.com", "ann@example.com"] }), before: () => assert.deepEqual(reached, []) });
	assert.equal(preview, "发邮件给 bob@example.com、ann@example.com\n主题：你好\n\nSee you\nat ten");
	assert.match(told, /Sent to bob@example.com, ann@example.com"/);
	assert.deepEqual(logins, [{ username: "me", password: PASSWORD }]);
	assert.equal(mails.length, 1);
	assert.equal(mails[0]!.from, "me@example.com");
	assert.deepEqual(mails[0]!.to, ["bob@example.com", "ann@example.com"]);
	assert.ok(mails[0]!.text.includes(`\r\nSubject: =?UTF-8?B?${Buffer.from("你好").toString("base64")}?=\r\n`));
	assert.match(mails[0]!.text, /\r\nContent-Type: text\/plain; charset=utf-8\r\n/);
	assert.ok(mails[0]!.text.endsWith("\r\n\r\nSee you\r\nat ten\r\n"));
	assert.equal(transcript.includes(PASSWORD), false);
});

test("a mail that is not approved does not leave", async (t) => {
	const { reached, port } = await mailServer(t);
	const home = temporary(t);
	let told = "";
	const opened = await open(home, [letter(), answers((result) => (told = result))], [mailer(home, port)]);
	const { submission, request } = await ask(opened);
	await opened.governance.decide(opened.harness, { ...request, allow: false }, context);
	await submission.wait(context);
	assert.notEqual(told, "");
	assert.deepEqual(reached, []);
	await opened.harness.close(context);
});

test("a handle that the model writes into a mail stays a handle", async (t) => {
	const { mails, port } = await mailServer(t);
	const { preview } = await send(temporary(t), port, { mail: letter({ subject: "vault://smtp", body: "It is vault://smtp" }) });
	assert.equal(preview, "发邮件给 bob@example.com\n主题：vault://smtp\n\nIt is vault://smtp");
	assert.match(mails[0]!.text, /\r\nSubject: vault:\/\/smtp\r\n[^]*\r\n\r\nIt is vault:\/\/smtp\r\n$/);
	assert.equal(mails[0]!.text.includes(PASSWORD), false);
});

test("an address that is not only an address is refused before anybody is asked", async (t) => {
	const { reached, port } = await mailServer(t);
	const home = temporary(t);
	const addresses = [
		'"bob@example.com" <eve@example.com>',
		"<bob@example.com>",
		"bob<eve@example.com",
		"bob@example.com>",
		"bob@example.com, eve@example.com",
		"bob,eve@example.com",
		"bob@example.com,eve",
		"bob;eve@example.com",
		"bob@example.com;eve",
		"eve(bob)@example.com", // a comment: it goes to eve@example.com
		"bob eve@example.com",
		"bob@example.com eve",
		"bob@example.com\r\nBcc: eve@example.com",
		'"bob"@example.com',
		"bob@[127.0.0.1]",
		"\u202emoc.elpmaxe@example.org", // shown as gro.elpmaxe@example.com
		"b\u043eb@example.com", // not the letter o
		"bob@ex\u0430mple.com", // not the letter a
		"vault://smtp",
		"vault://smtp@example.com",
	];
	for (const to of [...addresses.map((address) => [address]), ["bob@example.com", "eve"], [], undefined]) {
		let told = "";
		const opened = await open(home, [letter({ to }), answers((result) => (told = result))], [mailer(home, port)]);
		const submission = await opened.go(JSON.stringify(to) ?? "none");
		const asked = await Promise.race([waiting(opened), submission.wait(context).then(() => undefined)]);
		await opened.harness.close(context);
		assert.equal(asked?.preview, undefined);
		assert.match(told, /\[error\]/, JSON.stringify(to));
	}
	assert.deepEqual(reached, []);
});

test("any other address is taken as it is", async (t) => {
	const { mails, port } = await mailServer(t);
	const to = ["Bob.O'Neil+a_b@mail-1.example.com", "ann@example.org"];
	const { preview } = await send(temporary(t), port, { mail: letter({ to }) });
	assert.ok(preview.startsWith(`发邮件给 ${to.join("、")}\n`));
	assert.deepEqual(mails.map((mail) => mail.to), [to]);
});

test("a subject and a body cannot add recipients or end the message", async (t) => {
	const { mails, port } = await mailServer(t);
	await send(temporary(t), port, { mail: letter({ subject: "Hi\r\nBcc: eve@example.com", body: "one\r\n.\r\nRCPT TO:<eve@example.com>" }) });
	assert.deepEqual(mails.map(({ to }) => to), [["bob@example.com"]]);
	assert.doesNotMatch(mails[0]!.text, /^bcc/im);
	assert.ok(mails[0]!.text.endsWith("\r\n\r\none\r\n.\r\nRCPT TO:<eve@example.com>\r\n"));
});

test("the model learns which recipients the server did not take", async (t) => {
	const { port } = await mailServer(t);
	const some = await send(temporary(t), port, { mail: letter({ to: ["bob@example.com", "eve@refused.example"] }) });
	assert.match(some.told, /Sent to bob@example.com. Refused by the mail server: eve@refused.example/);
	const none = await send(temporary(t), port, { mail: letter({ to: ["eve@refused.example"] }) });
	assert.match(none.told, /\[error\].*nobody here/);
});

for (const [what, options, spoil] of [
	["is not in the vault", { password: "vault://other" }, () => {}],
	["stands where its handle belongs", { password: PASSWORD.toUpperCase() }, () => {}],
	["cannot be read", {}, (home: string) => writeFileSync(join(home, "vault", "secrets.enc"), "broken")],
] as const)
	test(`nothing is sent, and nothing told, when the password ${what}`, async (t) => {
		const { reached, port } = await mailServer(t);
		const home = temporary(t);
		const { told, transcript } = await send(home, port, { options, before: () => spoil(home) });
		assert.match(told, /\[error\]|withheld/);
		assert.deepEqual(reached, []);
		assert.equal(transcript.toLowerCase().includes(PASSWORD), false);
	});

test("a server that refuses the login fails the call, and what it repeats of the password is swept", async (t) => {
	const { port } = await mailServer(t, { refusal: `wrong password ${PASSWORD}` });
	const { told, transcript } = await send(temporary(t), port);
	assert.match(told, /\[error\].*535 wrong password vault:\/\/smtp/);
	assert.equal(transcript.includes(PASSWORD), false);
});

test("the password does not leave when `starttls` is asked for and the server does not offer it", async (t) => {
	const { logins, port } = await mailServer(t);
	const { told } = await send(temporary(t), port, { options: { security: "starttls" } });
	assert.match(told, /\[error\]/);
	assert.deepEqual(logins, []);
});

for (const [security, encryption] of [
	["tls", { secure: true }],
	["starttls", { disabledCommands: [] }],
] satisfies [MailOptions["security"], SMTPServerOptions][])
	test(`with \`${security}\`, a mail leaves encrypted, and only for a server whose certificate holds`, async (t) => {
		const home = temporary(t);
		const [key, cert] = [join(home, "key.pem"), join(home, "cert.pem")];
		execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { stdio: "ignore", timeout: 20_000, killSignal: "SIGKILL" });
		const { logins, mails, port } = await mailServer(t, { ...encryption, allowInsecureAuth: false, key: readFileSync(key), cert: readFileSync(cert) });
		const refused = async (host: string) => {
			assert.match((await send(temporary(t), port, { options: { security, host } })).told, /\[error\].*certificate/);
			assert.deepEqual(logins, []);
		};
		await refused("localhost"); // nobody vouches for it

		const known = getCACertificates("default");
		t.after(() => setDefaultCACertificates(known));
		setDefaultCACertificates([readFileSync(cert)]);
		await refused("127.0.0.1"); // it names another host
		const { told } = await send(temporary(t), port, { options: { security, host: "localhost" } });
		assert.match(told, /Sent to bob@example.com/);
		assert.equal(mails.length, 1);
	});

test("`none` does not ask for encryption, also when the server offers it", async (t) => {
	const { mails, port } = await mailServer(t, { disabledCommands: [] });
	const { told } = await send(temporary(t), port);
	assert.match(told, /Sent to bob@example.com/);
	assert.equal(mails.length, 1);
});

test("a server that hangs up at once fails the call, not the process", async (t) => {
	const server = createServer((socket) => socket.resetAndDestroy()).listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const { told } = await send(temporary(t), (server.address() as AddressInfo).port);
	assert.match(told, /\[error\]/);
	assert.doesNotMatch(told, /may have/);
});

test("when the server has the whole mail but its answer does not come, the model learns that it may have left", async (t) => {
	const { mails, port, hangUp } = await mailServer(t, { silentAt: "message" });
	const sending = send(temporary(t), port);
	await eventually(() => mails[0]);
	hangUp();
	assert.match((await sending).told, /\[error\].*may have left/);
	assert.equal(mails.length, 1);
});

test("when the server refuses the whole mail, the model learns just that", async (t) => {
	const { port } = await mailServer(t, { onData: (stream, _session, callback) => void stream.resume().once("end", () => callback(new Error("looks like spam"))) });
	const { told } = await send(temporary(t), port);
	assert.match(told, /\[error\].*looks like spam/);
	assert.doesNotMatch(told, /may have/);
});

for (const silentAt of ["connect", "login", "message"] as const)
	test(`a freeze stops a mail that hangs at the ${silentAt}, and it is not sent again`, async (t) => {
		const { reached, port } = await mailServer(t, { silentAt });
		const home = temporary(t);
		const opened = await open(home, [letter(), letter()], [mailer(home, port)]);
		const { harness, governance } = opened;
		const { submission, request } = await ask(opened);
		await governance.decide(harness, { ...request, allow: true }, context);
		await eventually(() => reached.includes(silentAt) || undefined);
		await governance.freeze(harness, context);
		assert.equal((await submission.wait(context)).status, "unanswered");
		const before = [...reached];
		await governance.unfreeze(harness, context);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(reached, before);
		await harness.close(context);
	});

test("a freeze between the approval and the sending keeps the mail here", async (t) => {
	const { reached, port } = await mailServer(t);
	const home = temporary(t);
	let told = "";
	const opened = await open(home, [letter(), answers((result) => (told = result))], [mailer(home, port)]);
	const { submission, request } = await ask(opened);
	const deciding = opened.governance.decide(opened.harness, { ...request, allow: true }, context);
	writeFileSync(join(home, ".killswitch"), "");
	assert.equal(await deciding, "delivered");
	await submission.wait(context);
	assert.match(told, /POLICY_DENIED: Suite frozen/);
	assert.deepEqual(reached, []);
	await opened.harness.close(context);
});

test("a mail that was out when the process ended is not sent again, and the model learns that it may have arrived", async (t) => {
	const { mails, port } = await mailServer(t, { silentAt: "message" });
	const home = temporary(t);
	const before = await open(home, [letter()], [mailer(home, port)]);
	await before.governance.decide(before.harness, { ...(await ask(before)).request, allow: true }, context);
	await eventually(() => mails[0]);
	await before.harness.close(context);

	let told = "";
	const after = await open(home, [answers((result) => (told = result))], [mailer(home, port)]);
	after.harness.resume();
	await after.root.waitForIdle(context);
	assert.match(told, /interrupted and may have partially run/);
	assert.equal(mails.length, 1);
	await after.harness.close(context);
});
