import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { explain, MemoryStore, recall, type MemoryKind } from "./index.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 28);

function empty(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "memory-core-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const store = new MemoryStore(join(directory, "memory.sqlite"));
	let entry = 0;
	const add = (content: string, terms: string[] = [], { kind = "fact", age = 1 }: { kind?: MemoryKind; age?: number } = {}) =>
		store.add({ kind, content, terms, evidence: [{ message: store.addMessage({ session: "s1", entry: String(++entry), at: NOW - age * DAY, text: content }), quote: content }] });
	const ask = (question: string, limit?: number) => recall(store, question, limit, NOW).map((memory) => memory.content);
	return { store, add, ask };
}

/** A store like one a few weeks old. */
function lived(t: TestContext) {
	const all = empty(t);
	all.add("装依赖一律用 pnpm，不用 yarn", ["依赖", "dependencies", "包管理器", "package manager", "pnpm"], { kind: "preference" });
	all.add("提交信息写英文，一句话说清为什么", ["提交信息", "commit message", "git"], { kind: "preference" });
	all.add("家里的路由器是 MikroTik，管理地址 192.168.88.1", ["路由器", "router", "MikroTik", "RouterOS"]);
	all.add("NAS 上的照片备份在 /volume1/photo，每周日凌晨同步", ["NAS", "照片", "photos", "备份", "backup"]);
	all.add("Hermes keeps its data in PostgreSQL", ["Hermes", "database", "数据库", "PostgreSQL"]);
	all.add("PostgreSQL listens on port 5433", ["PostgreSQL", "端口", "port"]);
	all.add("女儿每周三下午四点上钢琴课", ["女儿", "daughter", "钢琴课", "piano lesson"]);
	all.add("博客迁移到 Astro 做了一半，剩下评论功能", ["博客", "blog", "Astro", "迁移", "migration"], { kind: "state" });
	all.add("周报每周五下班前发给团队", ["周报", "weekly report"], { kind: "preference" });
	all.add("回答用中文，术语保留英文", ["语言", "language", "中文", "Chinese"], { kind: "preference" });
	return all;
}

test("recalls what a question is about, in either language", (t) => {
	const { add, ask } = lived(t);
	assert.deepEqual(ask("路由器的管理地址是多少？"), ["家里的路由器是 MikroTik，管理地址 192.168.88.1"]);
	assert.deepEqual(ask("what's my router's address again?"), ["家里的路由器是 MikroTik，管理地址 192.168.88.1"]);
	assert.deepEqual(ask("我女儿的钢琴课是几点"), ["女儿每周三下午四点上钢琴课"]);
	assert.deepEqual(ask("When are the piano lessons?"), ["女儿每周三下午四点上钢琴课"]);
	add("The garage code is 4711");
	add("The garage door sticks");
	for (const question of ["I don't remember the garage", "I don’t remember the garage", "we're at the garage, isn't it"]) assert.equal(ask(question).length, 2, question);
});

test("a topic may be a single character", (t) => {
	const { add, ask } = lived(t);
	add("家里的猫叫豆豆，对鸡肉过敏", ["猫", "cat"]);
	for (const question of ["我的猫该打疫苗了", "我家的猫不能吃什么", "给猫买点零食", "what do my cats eat"]) assert.deepEqual(ask(question), ["家里的猫叫豆豆，对鸡肉过敏"], question);
	assert.deepEqual(ask("该走了"), []);
	// 路由器 comes out of the dictionary as three characters, one of them an everyday word.
	assert.deepEqual(ask("路由器密码忘了"), ["家里的路由器是 MikroTik，管理地址 192.168.88.1"]);
	add("报销单交给小王");
	assert.deepEqual(ask("报销单该咋办"), ["报销单交给小王"]);
});

test("a long request recalls every memory whose topic it names, however much else it says", (t) => {
	const { ask } = lived(t);
	const request = "帮我新建一个小工具，扫描 NAS 上按日期命名的文件夹，把重复的图片列成表格，界面简单一点就行。先装好依赖，跑一遍单元测试，再把代码推到远端，提交信息按老规矩写";
	assert.deepEqual(ask(request).sort(), ["NAS 上的照片备份在 /volume1/photo，每周日凌晨同步", "提交信息写英文，一句话说清为什么", "装依赖一律用 pnpm，不用 yarn"]);
	assert.deepEqual(ask(`${"at run (/srv/app/index.js:3:1)\n".repeat(5_000)}为什么博客打不开`), ["博客迁移到 Astro 做了一半，剩下评论功能"]);
});

test("recalls nothing when nothing on record is about it", (t) => {
	const { ask } = lived(t);
	for (const question of ["继续", "好的，谢谢", "?", "今天天气怎么样", "Write a haiku about autumn leaves", "帮我看看这段代码有什么问题", "what time is it in Tokyo", "把这首诗翻译成法语"])
		assert.deepEqual(ask(question), [], question);
	assert.deepEqual(empty(t).ask("路由器"), []);
});

test("a topic much is remembered about is still recalled, whatever else the request says", (t) => {
	const { add, ask } = lived(t);
	for (let i = 0; i < 40; i++) add(`Hermes module ${i} is done`, ["Hermes", "赫尔墨斯"]);
	for (const request of ["Hermes 最近有什么进展", "Hermes 首页打开很慢，帮我找一下原因", "赫尔墨斯的部署脚本要重写"]) assert.equal(ask(request).length, 5, request);
});

test("everyday words are no topic, however they are joined or shortened", (t) => {
	const { add, ask } = lived(t);
	add("不要自动提交代码，先给我看 diff");
	add("我的生日是 5 月 3 日");
	add("每次改完都要跑测试，不用问我");
	add("每天早上 8 点推送科技摘要", ["news"]);
	add("Always run the linter before pushing");
	add("打印机在二楼", ["打印机", "问题"]);
	for (const question of ["二楼灯坏了，这个问题怎么跟物业反映，帮我写一段话", "不要这样写", "先不要动", "我的天", "这是我的问题吗", "都要", "每次都这样", "用不用重启", "什么时候", "没了", "下午 3 点叫我", "write a new script to rename files", "run it", "before that, run it", "I'll do it later", "we've always done 5 of those"])
		assert.deepEqual(ask(question), [], question);
});

test("a word many memories merely mention does not make any of them relevant", (t) => {
	const { add, ask } = empty(t);
	for (let i = 0; i < 30; i++) add(`server ${i} runs service number ${i}`, [`service ${i}`]);
	add("the server room code is taped under the desk", ["room code"]);
	assert.deepEqual(ask("deploy the new landing page to a server with nginx and certificates"), []);
	assert.deepEqual(ask("what is the room code"), ["the server room code is taped under the desk"]);
});

test("a name leads to the memory that completes the answer, and only to that one", (t) => {
	const { store, add, ask } = empty(t);
	add("Hermes keeps its data in PostgreSQL", ["Hermes"]);
	const port = add("PostgreSQL listens on port 5433");
	add("Grafana listens on port 3000");
	add("PostgreSQL is backed up every night");
	const found = recall(store, "which port does the Hermes database cluster use", 5, NOW);
	assert.deepEqual(found.map(({ id, via }) => [id, via]), [[1, undefined], [port, "PostgreSQL"]]);
	assert.deepEqual(found[1]!.matched, ["port"]);
	assert.deepEqual(ask("which port does the Hermes database cluster use", 1), ["Hermes keeps its data in PostgreSQL"]);
	add("The wifi password is on the fridge");
	assert.deepEqual(ask("which port and password does the Hermes database cluster use"), ["Hermes keeps its data in PostgreSQL"]);
});

test("neither an ordinary word nor a name that is everywhere leads from one memory to another", (t) => {
	const { add, ask } = empty(t);
	for (let i = 0; i < 40; i++) add(`Book ${i} is on a shelf`);
	add("The blog is written in Astro", ["blog"]);
	add("The port of Grafana is 3000", ["Grafana"]);
	assert.deepEqual(ask("which port does the blog listen on"), ["The blog is written in Astro"]);
	add("Invoices are kept on the NAS", ["invoices"]);
	for (let i = 0; i < 6; i++) add(`The NAS has a share for project ${i}`);
	add("The NAS answers on port 5000");
	assert.deepEqual(ask("which port do the invoices listen on"), ["Invoices are kept on the NAS"]);
});

test("of two that match alike the one said more recently comes first, and a state ages faster than a preference", (t) => {
	const { add, ask } = empty(t);
	add("backup runs at 3", [], { age: 200 });
	add("backup runs at 4", [], { age: 2 });
	assert.deepEqual(ask("backup"), ["backup runs at 4", "backup runs at 3"]);
	add("invoices half sent", [], { kind: "state", age: 20 });
	add("invoices as PDF", [], { kind: "preference", age: 25 });
	assert.deepEqual(ask("invoice"), ["invoices as PDF", "invoices half sent"]);
});

test("explain leads back to what the user said, through everything it replaced", (t) => {
	const { store, add } = empty(t);
	const first = add("deploy with Docker", [], { age: 9 });
	const second = add("deploy with Podman", [], { age: 5 });
	store.retire(first, second, NOW - 5 * DAY);
	const third = add("deploy with Nix", [], { age: 1 });
	store.retire(second, third, NOW - DAY);
	const explained = explain(store, third)!;
	assert.deepEqual(explained.evidence.map(({ quote, session, entry }) => [quote, session, entry]), [["deploy with Nix", "s1", "3"]]);
	assert.deepEqual(explained.replaced.map((memory) => [memory.content, memory.evidence[0]!.at]), [["deploy with Podman", NOW - 5 * DAY]]);
	assert.deepEqual(explained.replaced[0]!.replaced.map((memory) => [memory.content, memory.evidence[0]!.at, memory.replaced]), [["deploy with Docker", NOW - 9 * DAY, []]]);
	assert.equal(explain(store, 99), undefined);
});
