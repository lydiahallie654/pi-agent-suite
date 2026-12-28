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

/** What a user may have said in a few weeks, each with the terms a model would give it. */
const LIVED: Record<string, [content: string, ...terms: string[]]> = {
	pnpm: ["装依赖一律用 pnpm，不用 yarn", "依赖", "dependencies", "包管理器", "package manager", "pnpm"],
	commit: ["提交信息写英文，一句话说清为什么", "提交信息", "commit message", "git"],
	diff: ["不要自动提交代码，先给我看 diff", "提交", "commit", "diff"],
	friday: ["不要在周五下午部署", "部署", "deploy", "周五", "Friday"],
	router: ["家里的路由器是 MikroTik，管理地址 192.168.88.1", "路由器", "router", "MikroTik", "RouterOS"],
	nas: ["NAS 上的照片备份在 /volume1/photo，每周日凌晨同步", "NAS", "照片", "photos", "备份", "backup"],
	hermes: ["Hermes keeps its data in PostgreSQL", "Hermes", "database", "数据库", "PostgreSQL"],
	postgres: ["PostgreSQL listens on port 5433", "PostgreSQL", "端口", "port"],
	piano: ["女儿每周三下午四点上钢琴课", "女儿", "daughter", "钢琴课", "piano lesson"],
	blog: ["博客迁移到 Astro 做了一半，剩下评论功能", "博客", "blog", "Astro", "迁移", "migration"],
	weekly: ["周报每周五下班前发给团队", "周报", "weekly report"],
	chinese: ["回答用中文，术语保留英文", "语言", "language", "中文", "Chinese"],
	cat: ["家里的猫叫豆豆，对鸡肉过敏", "猫", "cat", "宠物", "pet", "豆豆"],
	dog: ["狗叫多多，三岁的柯基", "狗", "dog", "多多"],
	coco: ["鹦鹉叫可可，怕冷", "鹦鹉", "可可"],
	fish: ["金鱼叫点点", "金鱼", "点点"],
	pm: ["我们的 PM 是小李", "PM", "产品经理", "product manager"],
	ca: ["内网 CA 的根证书在保险柜", "CA", "根证书", "root certificate"],
	ai: ["AI 助手的预算每月 50 美元", "AI", "预算", "budget"],
	sha: ["发布包都要核对 SHA", "SHA", "校验", "checksum"],
	stripe: ["计费走 Stripe API", "计费", "billing", "Stripe"],
	pill: ["每天早上八点要吃降压药", "药", "medicine", "降压药"],
	news: ["每天早上 8 点推送科技新闻摘要", "新闻", "news", "摘要"],
	birthday: ["我的生日是 5 月 3 日", "生日", "birthday"],
	son: ["儿子叫天天，7 岁，上小学二年级", "儿子", "son", "天天", "小学"],
	car: ["车是 Model Y", "车", "car"],
	port: ["生产库监听 5433", "数据库端口", "database port"],
	sync: ["Weekly sync is Tuesday 3 PM", "weekly sync"],
	lint: ["Always run the linter before pushing", "linter", "lint"],
	test: ["每次改完代码都要跑测试", "测试", "test", "代码"],
	travel: ["出行优先坐高铁，不坐飞机", "出行", "travel", "高铁"],
	go: ["后端服务用 Go 写", "Go", "golang", "后端", "backend"],
	home: ["Lives in Berlin and works from home", "Berlin", "柏林", "work from home"],
	printer: ["打印机在二楼", "打印机", "printer", "问题"],
};

function lived(t: TestContext) {
	const all = empty(t);
	for (const [content, ...terms] of Object.values(LIVED)) all.add(content, terms);
	const names = new Map(Object.entries(LIVED).map(([name, [content]]) => [content, name]));
	return { ...all, names: (question: string) => all.ask(question, 9).map((content) => names.get(content)).sort().join(" ") };
}

// Both directions side by side, so that a change made for one of them shows what it does to the other.
test("a request recalls what it names, in either language", (t) => {
	const { names } = lived(t);
	for (const [request, found] of Object.entries({
		"路由器的管理地址是多少？": "router",
		"路由器密码忘了": "router",
		"what's my router's address again?": "router",
		"I don’t remember the router’s address": "router",
		"我女儿的钢琴课是几点": "piano",
		"When are the piano lessons?": "piano",
		"我的猫该打疫苗了": "cat",
		"给猫买点零食": "cat",
		"what do my cats eat": "cat",
		"豆豆今天没精神": "cat",
		"带多多去洗澡": "dog",
		"药吃完了，提醒我去买": "pill",
		"天天几点放学": "son",
		"可可该打疫苗了": "coco",
		"点点几岁了": "fish",
		"ask the PM about this": "pm",
		"CA 什么时候过期": "ca",
		"AI 还剩多少预算": "ai",
		"核对一下 SHA": "sha",
		"写个 API 测试": "test",
		"路由器重启了还是上不了网": "router",
		"出行怎么安排": "travel",
		"数据库的端口是多少": "hermes port postgres",
		"what's the port of the database": "hermes port postgres",
		"有什么科技新闻": "news",
		"Go 项目的目录怎么组织": "go",
		"which Go version do we use": "go",
		"Hermes 最近有什么进展": "hermes",
		"deploying the site tonight": "friday",
		"can I work from home tomorrow": "home",
		"把周报发了": "weekly",
		"写个提交信息": "commit diff",
		"帮我新建一个小工具，扫描 NAS 上按日期命名的文件夹，把重复的图片列成表格，界面简单一点就行。先装好依赖，跑一遍单元测试，再推到远端": "nas pnpm test",
		[`${"at run (/srv/app/index.js:3:1)\n".repeat(5_000)}为什么博客打不开`]: "blog",
	}))
		assert.equal(names(request), found, request.slice(-60));
});

test("a request that names nothing on record recalls nothing, whatever everyday words it shares", (t) => {
	const { names } = lived(t);
	const requests = `继续|好的，谢谢|?|不要这样写|先不要动|不要紧|我的天|这是我的问题吗|都要|每次都这样|用不用重启|没了|什么时候|该走了|换个说法|再短一点|那就算了|你能做什么
		今天天气怎么样|帮我看看这个有什么问题|把这首诗翻译成法语|12 月 28 日提醒我开会|6月1日有空吗|60 岁能买什么保险|下午三点半叫我|明天天气如何|上周报销到账了吗|今晚吃什么|1+1 等于几|二楼的灯坏了，这个问题怎么反映
		run it|running it again|is it still running?|it keeps failing|makes sense|it works now|who called?|before that, run it|write a new script to rename files|create a new project for the landing page
		what time is it in Tokyo|Write a haiku about autumn leaves|I'll do it later|we've always done 5 of those|that's not what I meant|make it shorter|looks good, thanks!|set up a home assistant|remind me to call mom at 5 pm|take care of it|I can't, he won't|that ain't right, we shan't|推送 new 分支`;
	for (const request of requests.split(/\||\n\t*/u)) assert.equal(names(request), "", request);
	assert.equal(names(`${"x ".repeat(5_000)}NAS${" x".repeat(5_000)}`), "", "the middle of a long paste");
	assert.deepEqual(empty(t).ask("路由器"), []);
});

test("a term is named by its other English forms", (t) => {
	for (const forms of ["invoice invoices invoicing", "deploy deploys deployed", "company companies", "cookie cookies", "address addresses", "shop shopping", "meeting meetings", "note notes", "case cases", "box boxes", "PR PRs"])
		for (const term of forms.split(" ")) {
			const { add, ask } = empty(t);
			add("on record", [term]);
			for (const form of forms.split(" ")) assert.equal(ask(`about the ${form}`).length, 1, `${term} by ${form}`);
		}
});

test("a topic much is remembered about is still recalled, whatever else the request says", (t) => {
	const { add, ask } = lived(t);
	for (let i = 0; i < 60; i++) add(`Hermes module ${i} is done`, ["Hermes", "赫尔墨斯"]);
	for (const request of ["Hermes 最近有什么进展", "Hermes 首页打开很慢，帮我找一下原因", "赫尔墨斯的部署脚本要重写"]) assert.equal(ask(request).length, 5, request);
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
	const port = add("PostgreSQL listens on port 5433，端口不能改");
	add("Grafana listens on port 3000");
	add("PostgreSQL is backed up every night");
	const found = recall(store, "which port does the Hermes database cluster use", 5, NOW);
	assert.deepEqual(found.map(({ id, via }) => [id, via]), [[1, undefined], [port, "PostgreSQL"]]);
	assert.deepEqual(found[1]!.matched, ["port"]);
	assert.deepEqual(ask("which port does the Hermes database cluster use", 1), ["Hermes keeps its data in PostgreSQL"]);
	// What else is said of the name, or in the request, does not stand in the way.
	add("PostgreSQL 我的密码不要写在这里，don't, it's mine");
	for (const request of ["what's the port of Hermes", "我的 Hermes 端口是多少来着", "Hermes 的端口不要写死", "don't guess the port of Hermes"])
		assert.deepEqual(ask(request), ["Hermes keeps its data in PostgreSQL", "PostgreSQL listens on port 5433，端口不能改"], request);
	assert.deepEqual(ask("我的 Hermes 不要动"), ["Hermes keeps its data in PostgreSQL"]);
	add("钢琴课是王老师教", ["钢琴课", "王老师"]);
	add("王老师的电话是 555-0100");
	assert.deepEqual(ask("钢琴课老师的电话"), ["钢琴课是王老师教", "王老师的电话是 555-0100"]);
});

test("of several that share the name the one that says most of the request completes it", (t) => {
	const { add, ask } = empty(t);
	add("Hermes keeps its data in PostgreSQL", ["Hermes"]);
	add("The PostgreSQL port is not open to the internet");
	add("PostgreSQL uses port 5434 for replication");
	add("The PostgreSQL port was changed last week");
	assert.deepEqual(ask("which port does Hermes use for replication"), ["Hermes keeps its data in PostgreSQL", "PostgreSQL uses port 5434 for replication"]);
});

test("neither an ordinary word nor a name that is everywhere leads from one memory to another", (t) => {
	const { add, ask } = empty(t);
	for (let i = 0; i < 40; i++) add(`Book ${i} is on a shelf`);
	add("The blog is written in Astro", ["blog", "website"]);
	add("The website of Grafana is on port 3000", ["Grafana"]);
	assert.deepEqual(ask("which port does the blog listen on"), ["The blog is written in Astro"]);
	add("Invoices are kept on the NAS", ["invoices"]);
	for (let i = 0; i < 6; i++) add(`The NAS has a share for project ${i}`);
	add("The NAS answers on port 5000");
	assert.deepEqual(ask("which port do the invoices listen on"), ["Invoices are kept on the NAS"]);
});

test("of two that match alike the one said more recently comes first, and a state ages faster than a preference", (t) => {
	const { add, ask } = empty(t);
	add("backup runs at 3", ["backup"], { age: 200 });
	add("backup runs at 4", ["backup"], { age: 2 });
	assert.deepEqual(ask("backup"), ["backup runs at 4", "backup runs at 3"]);
	add("invoices half sent", ["invoice"], { kind: "state", age: 20 });
	add("invoices as PDF", ["invoice"], { kind: "preference", age: 25 });
	assert.deepEqual(ask("invoice"), ["invoices as PDF", "invoices half sent"]);
});

test("saying it again makes it recent", (t) => {
	const { store, add, ask } = empty(t);
	const old = add("backup runs at 3", ["backup"], { age: 200 });
	add("backup runs at 4", ["backup"], { age: 100 });
	store.addEvidence(old, { message: store.addMessage({ session: "s2", entry: "again", at: NOW, text: "still at 3" }), quote: "still at 3" });
	assert.deepEqual(ask("backup"), ["backup runs at 3", "backup runs at 4"]);
});

test("the memory that says the rarer words of a request comes first", (t) => {
	const { add, ask } = empty(t);
	add("deploy with podman", ["deploy"], { age: 3 });
	for (let i = 0; i < 6; i++) add(`deploy service ${i} at night`, ["deploy"], { age: 1 });
	assert.equal(ask("how do I deploy a service with podman")[0], "deploy with podman");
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
