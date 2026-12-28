import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { createWebTools } from "./web.ts";

async function serve(t: TestContext, listener: RequestListener) {
	const server = createServer(listener).listen(0, "127.0.0.1");
	t.after(() => (server.close(), server.closeAllConnections())); // 测试失败时也不留着不结束的响应
	await once(server, "listening");
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function call(tools: ReturnType<typeof createWebTools>, name: string, args: object, context = BACKGROUND_CONTEXT) {
	const tool = tools.tools!.find((tool) => tool.name === name)!;
	const result = (await tool.execute(args as never, {} as never, context)) as ToolExecutionResult;
	const [block] = result.output!;
	assert.equal(block.type, "text");
	return { text: (block as { text: string }).text, isError: result.isError };
}

test("web_fetch returns a page as Markdown, with its links and without its scripts", async (t) => {
	const origin = await serve(t, (request, response) => {
		if (request.url === "/old") return void response.writeHead(302, { location: "/new" }).end();
		response.setHeader("content-type", "text/html; charset=utf-8");
		response.end(`<title>t</title><script>evil()</script><h1>标题</h1><p><img src="data:image/png;base64,AAAA">See <a href="https://example.com/a">this</a>.</p>`);
	});
	const { text } = await call(createWebTools(), "web_fetch", { url: `${origin}/old` });
	assert.match(text, new RegExp(`^200 ${origin}/new\n`));
	assert.match(text, /# 标题\n\nSee \[this\]\(https:\/\/example\.com\/a\)\./);
	assert.doesNotMatch(text, /evil/);
});

test("web_fetch decodes a GBK page that says so in its header or only in its meta tag, and leaves plain text alone", async (t) => {
	const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
	const pages: Record<string, [string, string | Buffer]> = {
		"/header": ["text/html; charset=gbk", gbk],
		"/meta": ["text/html", Buffer.concat([Buffer.from('<meta charset="gbk"><p>'), gbk])],
		"/txt": ["text/plain", "a <b> *c*"],
	};
	const origin = await serve(t, (request, response) => {
		const [type, body] = pages[request.url!];
		response.setHeader("content-type", type).end(body);
	});
	const read = async (path: string) => (await call(createWebTools(), "web_fetch", { url: origin + path })).text;
	assert.match(await read("/header"), /中文$/);
	assert.match(await read("/meta"), /中文$/);
	assert.match(await read("/txt"), /\na <b> \*c\*$/);
});

test("web_fetch still reads a page whose headers are wrong", async (t) => {
	const origin = await serve(t, (request, response) => void response.setHeader("content-type", request.url === "/charset" ? "text/plain; charset=none" : "").end("中文"));
	assert.match((await call(createWebTools(), "web_fetch", { url: `${origin}/charset` })).text, /中文$/);
	assert.match((await call(createWebTools(), "web_fetch", { url: `${origin}/empty` })).text, /中文$/);
});

test("web_fetch stops reading a response that is too large, and says so", { timeout: 10_000 }, async (t) => {
	const origin = await serve(t, async (_request, response) => {
		response.setHeader("content-type", "text/plain");
		while (!response.closed) if (!response.write("x".repeat(100_000))) await Promise.race([once(response, "drain"), once(response, "close")]);
	});
	const { text } = await call(createWebTools(), "web_fetch", { url: origin, offset: 4_999_990 });
	assert.match(text, /\n\nx{10}\n\n\[Only the first 5000000 bytes were read\]$/);
});

test("web_fetch reports an HTTP error with its body, and refuses what is not text", async (t) => {
	const origin = await serve(t, (request, response) => {
		if (request.url === "/image") return void response.setHeader("content-type", "image/png").end("x");
		response.writeHead(404, { "content-type": "application/json" }).end('{"message":"gone"}');
	});
	const missing = await call(createWebTools(), "web_fetch", { url: `${origin}/x` });
	assert.equal(missing.isError, true);
	assert.match(missing.text, /^404 .*\n\n\{"message":"gone"\}$/);
	await assert.rejects(call(createWebTools(), "web_fetch", { url: `${origin}/image` }), /image\/png, not text/);
});

test("a network failure says what went wrong", async (t) => {
	const cut = await serve(t, (_request, response) => void response.setHeader("content-type", "text/plain").write("half", () => response.destroy()));
	await assert.rejects(call(createWebTools(), "web_fetch", { url: cut }), /terminated: other side closed/);
	const closed = await serve(t, (request) => void request.socket.destroy());
	await assert.rejects(call(createWebTools(), "web_fetch", { url: closed }), /fetch failed: other side closed/);
	await assert.rejects(call(createWebTools("tvly-test", closed), "web_search", { query: "pi" }), /fetch failed: other side closed/);
});

for (const [name, args] of [["web_fetch", {}], ["web_search", { query: "pi" }]] as const)
	test(`stopping a ${name} ends a response that never finishes`, { timeout: 10_000 }, async (t) => {
		const controller = new AbortController();
		const origin = await serve(t, (_request, response) => {
			response.setHeader("content-type", "text/plain");
			response.write("still going");
			controller.abort();
		});
		const stopped = call(createWebTools("tvly-test", origin), name, { url: origin, ...args }, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
		await assert.rejects(stopped, { name: "AbortError" });
	});

test("web_search asks Tavily with the key and lists what it found; without a key there is no such tool", async (t) => {
	const seen: unknown[] = [];
	const origin = await serve(t, async (request, response) => {
		const body = JSON.parse(Buffer.concat(await request.toArray()).toString());
		seen.push([request.method, request.url, request.headers.authorization, body]);
		if (body.query === "too many") return void response.writeHead(429).end("slow down");
		response.end(JSON.stringify({ query: body.query, results: [{ title: "Pi", url: "https://example.com/pi", content: "About Pi", score: 0.9 }] }));
	});
	const tools = createWebTools("tvly-test", `${origin}/search`);
	assert.equal((await call(tools, "web_search", { query: "pi", max_results: 3 })).text, "Pi\nhttps://example.com/pi\nAbout Pi");
	assert.deepEqual(seen, [["POST", "/search", "Bearer tvly-test", { query: "pi", max_results: 3 }]]);
	await assert.rejects(call(tools, "web_search", { query: "too many" }), /429 slow down/);
	assert.deepEqual(createWebTools().tools!.map((tool) => tool.name), ["web_fetch"]);
});
