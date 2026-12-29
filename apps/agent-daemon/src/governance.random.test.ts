// 常驻进程里始终要成立的几条，不靠逐个举例：委派调研、写信、模型回答、批准、急停、解冻、中止、重启以任意先后发生时，
// 1. 急停完成后（含冻结着启动）到解冻前，不向模型发请求，也没有任务在跑；急停文件一出现，新的工具调用就被拒绝；
// 2. 没批准的信不发，批准的最多发一次，批准后没有别的事打断就恰好发一次；每份开始了的调研恰好回报一次，没有急停就不会说自己被停了；
// 3. 解冻后一切都能做完，主会话照常回答。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseFactory, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ApprovalRequest } from "@pi-agent-suite/ext-governance";
import { type Daemon, startDaemon } from "./daemon.ts";
import { mailServer, storePassword } from "./mail.testing.ts";

/** 固定种子的随机数，0 到 1 */
function mulberry32(state: number) {
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let bits = Math.imul(state ^ (state >>> 15), 1 | state);
		bits = (bits + Math.imul(bits ^ (bits >>> 7), 61 | bits)) ^ bits;
		return ((bits ^ (bits >>> 14)) >>> 0) / 2 ** 32;
	};
}

type Mailbox = Awaited<ReturnType<typeof mailServer>>;
type Web = { url: string; /** 每次读网页时调用，参数是网址里的编号 */ read: (page: number) => void };

async function life(seed: number, web: Web, { mails, yaml }: Mailbox): Promise<void> {
	const chance = mulberry32(seed);
	const happened: string[] = [];
	const violations: string[] = [];
	const say = (what: string) => void happened.push(what);

	/** 急停已完成、还没解冻 */
	let quiet = false;
	let froze = false;
	/** 模型在冻结期间要求读的网页 */
	const refused = new Set<number>();
	let pages = 0;
	web.read = (page) => void (refused.has(page) && violations.push(`page ${page} was read while frozen`));
	/** 等着回答的模型请求 */
	let thinking: { slow: boolean; answer(): void }[] = [];
	const respond: FauxResponseFactory = (request, options) => {
		const last = JSON.stringify(request.messages.at(-1)!);
		const what = last.slice(0, 160);
		say(`model asked: ${what}`);
		if (quiet) violations.push(`model asked while frozen: ${what}`);
		const reply = () => {
			if (last.includes("look up")) return fauxAssistantMessage(last.match(/topic \d+/g)!.map((topic) => fauxToolCall("research", { question: `about ${topic}` })), { stopReason: "toolUse" });
			const mail = /"content":"write (mail \d+)"/.exec(last)?.[1];
			if (mail) return fauxAssistantMessage([fauxToolCall("send_mail", { to: ["bob@example.com"], subject: "Hi", body: mail })], { stopReason: "toolUse" });
			if (last.includes('"content":"about topic')) {
				pages++;
				if (daemon.governance!.isFrozen()) refused.add(pages);
				return fauxAssistantMessage([fauxToolCall("web_fetch", { url: `${web.url}${pages}` })], { stopReason: "toolUse" });
			}
			return fauxAssistantMessage("answered");
		};
		return new Promise((resolve, reject) => {
			const stop = () => reject(new Error("aborted"));
			if (options!.signal!.aborted) return stop();
			options!.signal!.addEventListener("abort", stop);
			thinking.push({ slow: /hello|"about topic \d*[13579]"/.test(last), answer: () => resolve(reply()) });
		});
	};

	const home = mkdtempSync(join(tmpdir(), "agent-random-"));
	writeFileSync(join(home, "suite.yaml"), `model: { provider: faux, modelId: faux-1 }\n${yaml}`);
	storePassword(home);
	mails.length = 0;
	const open = async () => {
		const faux = fauxProvider();
		faux.setResponses(Array(1000).fill(respond));
		const models = createModels();
		models.setProvider(faux.provider);
		quiet = existsSync(join(home, ".killswitch"));
		return startDaemon({ home, models });
	};
	let daemon: Daemon = await open();
	const pending = () => daemon.governance!.pending(daemon.harness, context);
	/** 批准了的信；批准之后又有急停、中止或重启的，可能没发出去 */
	const allowed = new Map<string, "sure" | "disturbed">();
	const disturb = () => allowed.forEach((_, mail) => allowed.set(mail, "disturbed"));
	const decide = async (request: ApprovalRequest, allow: boolean) => {
		const result = await daemon.governance!.decide(daemon.harness, { ...request, allow }, context);
		const mail = request.preview.split("\n").at(-1)!;
		say(`${allow ? "allow" : "deny"} ${mail}: ${result}`);
		if (!allow || result !== "delivered") return;
		const frozen = daemon.governance!.isFrozen();
		allowed.set(mail, frozen ? "disturbed" : "sure");
		// 发一封信比一步慢得多：多半等到信被收下，后面的事才赶得上“已收下、还没答复”的时候，最要紧的是重启
		if (frozen || chance() < 0.3) return;
		const sent = mails.length;
		for (const end = Date.now() + 200; mails.length === sent && Date.now() < end; ) await sleep(1);
		if (chance() < 0.3) await restart();
	};
	const restart = async () => {
		say("restart");
		disturb();
		await daemon.harness.close(context);
		thinking = [];
		daemon = await open();
		say(`restarted, frozen: ${quiet}`);
	};
	const thaw = async () => {
		say("unfreeze");
		refused.clear();
		quiet = false;
		await daemon.governance!.unfreeze(daemon.harness, context);
	};
	/** 有的回答很慢：主会话还在答，调研的结论就到了；一份调研做完，另一份还在做 */
	const answer = () => {
		const index = Math.floor(chance() * thinking.length);
		if (thinking[index]?.slow && chance() < 0.8) return;
		thinking.splice(index, 1)[0]?.answer();
	};

	let topics = 0;
	const submit = async (content: string) => {
		say(`user: ${content}`);
		await daemon.root.submit({ type: "input", content }, context);
	};
	const lookUp = () => submit(`look up topic ${++topics} and topic ${++topics}`);
	const chat = () => submit("hello");
	let letters = 0;
	const write = () => submit(`write mail ${++letters}`);
	const stop = async () => {
		say("user stops the main conversation");
		disturb();
		await daemon.root.abort(context);
	};
	const writes = seed % 2 === 0;
	const freezes = seed % 3 > 0;
	const freeze = async () => {
		froze = true;
		disturb();
		say("freeze");
		const freezing = daemon.governance!.freeze(daemon.harness, context);
		// 有时不等它停完就解冻
		if (chance() < 0.3) return void (await Promise.all([sleep(chance() * 3).then(thaw), freezing]));
		await freezing;
		quiet = true;
		say("frozen");
		// 看 Pi 算出的状态：库里写着 waiting 的，等的东西可能已经结束，马上要接着跑
		const running = (await daemon.harness.inspect(context)).tasks.filter(({ state }) => state.kind !== "waiting" && state.kind !== "sleeping");
		if (running.length) violations.push(`running while frozen: ${JSON.stringify(running.map(({ record, state }) => [record.kind, state]))}`);
	};
	/** README 里写的停法：先建文件，再重启 */
	const byHand = async () => {
		froze = true;
		disturb();
		say("the switch is set by hand");
		writeFileSync(join(home, ".killswitch"), "");
		if (chance() < 0.5) await restart();
	};
	try {
		for (let step = 0; step < 60; step++) {
			const frozen = daemon.governance!.isFrozen();
			const [request] = await pending();
			const events = [
				...(thinking.length ? Array(6).fill(answer) : []),
				...(request ? [...Array(3).fill(() => decide(request, true)), () => decide(request, false)] : []),
				// 冻结期间不提交输入，是 ext-governance 对宿主的要求
				stop,
				...(frozen ? Array(3).fill(thaw) : [lookUp, chat, ...(writes ? [write, write] : [lookUp, chat]), ...(freezes && thinking.length ? [freeze, byHand] : [])]),
				restart,
			];
			await events[Math.floor(chance() * events.length)]!();
			if (chance() < 0.6) await sleep(chance() * 4);
		}
		await thaw();
		await daemon.root.submit({ type: "input", content: "the end" }, context);
		for (const end = Date.now() + 5_000; (await daemon.harness.inspect(context)).tasks.length; ) {
			assert.ok(Date.now() < end, `life ${seed} never ends\n${happened.join("\n")}`);
			for (const request of await pending()) await decide(request, chance() < 0.5);
			answer();
			await sleep(1);
		}
		const { items } = await daemon.root.entries({ order: "ascending" }, 1000, undefined, context);
		const entries = items.map((entry) => JSON.stringify(entry));
		if (!entries.at(-1)!.includes("answered")) violations.push(`the last input got no answer: ${entries.at(-1)}`);
		for (let topic = 1; topic <= topics; topic++) {
			const question = `about topic ${topic}`;
			const reports = entries.filter((entry) => entry.includes(`Question: ${question}\\n`)).length;
			const id = new RegExp(`"id":"([^"]+)","name":"research","arguments":{"question":"${question}"`).exec(entries.join("\n"))?.[1];
			const started = id !== undefined && entries.some((entry) => entry.includes(`"toolCallId":"${id}"`) && entry.includes("Research started"));
			if (reports > 1 || (started && reports !== 1)) violations.push(`${question}: started ${started}, reported ${reports} times`);
			if (!froze && entries.some((entry) => entry.includes(`Question: ${question}\\n`) && entry.includes("stopped before it finished"))) violations.push(`${question} was stopped without a freeze`);
		}
		for (let letter = 1; letter <= letters; letter++) {
			const mail = `mail ${letter}`;
			const sent = mails.filter((text) => text.endsWith(`\r\n${mail}\r\n`)).length;
			if (sent > 1 || (sent && !allowed.has(mail)) || (!sent && allowed.get(mail) === "sure")) violations.push(`${mail}: ${allowed.get(mail) ?? "never allowed"}, sent ${sent} times`);
		}
		assert.deepEqual(violations, [], `life ${seed}\n${happened.join("\n")}`);
	} finally {
		await daemon.harness.close(context);
		rmSync(home, { recursive: true, force: true });
	}
}

test("what the daemon promises holds in any order of events", { timeout: 60_000 }, async (t) => {
	t.mock.method(console, "log", () => {});
	const web: Web = { url: "", read: () => {} };
	const server = createServer((request, response) => {
		web.read(Number(request.url!.slice(1)));
		setTimeout(() => response.setHeader("content-type", "text/plain").end("a page"), 2);
	}).listen(0, "127.0.0.1");
	t.after(() => (server.close(), server.closeAllConnections()));
	await new Promise((resolve) => server.once("listening", resolve));
	web.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	const mailbox = await mailServer(t);
	for (let seed = 1; seed <= 40; seed++) await life(seed, web, mailbox);
});
