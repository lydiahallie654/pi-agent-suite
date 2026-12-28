// 网页工具：读网页，和可选的搜索。pi-durable 自带的工具只碰本机文件和 bash。
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import TurndownService from "turndown";

export const WEB_TOOLS = "web-tools";

const markdown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" }).remove(["script", "style", "noscript"]);

/** 一次请求连同读完正文最多一分钟，免得不会结束的响应一直占着工具 */
const deadline = (context: Context) => AbortSignal.any([AbortSignal.timeout(60_000), ...(context.abortSignal ? [context.abortSignal] : [])]);

/** 一次返回多少字符。pi-durable 按整行截断，压缩成一行的长页面会一个字都不剩，所以自己分段，并把它的上限放宽到碰不到 */
const PAGE = 30_000;

const webFetch = defineTool({
	name: "web_fetch",
	description: `Read a web page or a text resource at a URL. HTML is returned as Markdown. Returns ${PAGE} characters at a time; use offset to read on.`,
	parameters: obj({ url: str({ description: "Absolute http(s) URL" }), offset: opt(int({ minimum: 0, description: "Characters to skip" })) }),
	replay: "safe",
	outputLimits: { maxBytes: PAGE * 4, maxLines: PAGE * 2 },
	execute: async ({ url, offset = 0 }, _api, context) => {
		const response = await fetch(url, { signal: deadline(context) });
		const type = response.headers.get("content-type") ?? "text/html";
		if (!/^text\/|[/+](json|xml|javascript)\b/i.test(type)) {
			await response.body?.cancel();
			throw new Error(`${response.url} is ${type}, not text`);
		}
		const text = decode(await response.arrayBuffer(), type);
		const body = /html/i.test(type) ? markdown.turndown(text) : text;
		const end = offset + PAGE;
		const more = body.length > end ? `\n\n[${body.length - end} more characters; read on with offset ${end}]` : "";
		return { output: [{ type: "text", text: `${response.status} ${response.url}\n\n${body.slice(offset, end)}${more}` }], isError: !response.ok };
	},
});

/** 不少中文网站仍用 GBK，编码只写在响应头或页面开头的 meta 里 */
function decode(bytes: ArrayBuffer, type: string) {
	const charset = /charset=["']?([\w-]+)/i;
	const head = /html/i.test(type) ? new TextDecoder("latin1").decode(bytes.slice(0, 1024)) : "";
	return new TextDecoder((charset.exec(type) ?? charset.exec(head))?.[1] ?? "utf-8").decode(bytes);
}

/** Tavily：返回的摘要直接给模型用，免费额度不需要信用卡 */
const tavilySearch = (key: string, endpoint: string) =>
	defineTool({
		name: "web_search",
		description: "Search the web. Returns titles, URLs and excerpts; read a result in full with web_fetch.",
		parameters: obj({ query: str(), max_results: opt(int({ minimum: 1, maximum: 20 })) }),
		replay: "safe",
		execute: async (args, _api, context) => {
			const response = await fetch(endpoint, {
				method: "POST",
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				body: JSON.stringify(args),
				signal: deadline(context),
			});
			if (!response.ok) throw new Error(`Search failed: ${response.status} ${await response.text()}`);
			const { results } = (await response.json()) as { results: { title: string; url: string; content: string }[] };
			const text = results.map((result) => `${result.title}\n${result.url}\n${result.content}`).join("\n\n");
			return { output: [{ type: "text", text: text || "No results" }] };
		},
	});

/** 没有 key 就没有搜索工具 */
export function createWebTools(tavilyKey?: string, endpoint = "https://api.tavily.com/search"): Extension {
	return defineExtension({ name: WEB_TOOLS, tools: [webFetch, ...(tavilyKey ? [tavilySearch(tavilyKey, endpoint)] : [])] });
}
