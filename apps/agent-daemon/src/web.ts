// 网页工具：读网页，和可选的搜索。pi-durable 自带的工具只碰本机文件和 bash。
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import TurndownService from "turndown";

export const WEB_TOOLS = "web-tools";

const markdown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" })
	.remove(["script", "style", "noscript"])
	// 内联图片的 base64 会把正文挤到很后面
	.addRule("inline image", { filter: (node) => node.nodeName === "IMG" && /^data:/i.test(node.getAttribute("src") ?? ""), replacement: () => "" });

/** 一次请求连同读完正文最多一分钟，免得不会结束的响应一直占着工具 */
const deadline = (context: Context) => AbortSignal.any([AbortSignal.timeout(60_000), ...(context.abortSignal ? [context.abortSignal] : [])]);

/** Node 的 fetch 只说 "fetch failed"，原因在 cause 里，而模型只看得到 message */
function explain(error: Error & { cause?: NodeJS.ErrnoException }): never {
	throw error.cause ? new Error(`${error.message}: ${error.cause.message || error.cause.code}`) : error;
}

/** 一次返回多少字符。pi-durable 按整行截断，压缩成一行的长页面会一个字都不剩，所以自己分段，并把它的上限放宽到碰不到 */
const PAGE = 30_000;

/** 最多读多少字节（解压后）。整个读进内存的话，一个大文件就能撑爆常驻进程，重启后又会重跑这次调用 */
const MAX_BYTES = 5_000_000;

const webFetch = defineTool({
	name: "web_fetch",
	description: `Read a web page or a text resource at a URL. HTML is returned as Markdown. Returns ${PAGE} characters at a time; use offset to read on.`,
	parameters: obj({ url: str({ description: "Absolute http(s) URL" }), offset: opt(int({ minimum: 0, description: "Characters to skip" })) }),
	replay: "safe",
	outputLimits: { maxBytes: PAGE * 4, maxLines: PAGE * 2 },
	execute: async ({ url, offset = 0 }, _api, context) => {
		const response = await fetch(url, { signal: deadline(context) }).catch(explain);
		const type = response.headers.get("content-type") || "text/html";
		if (!/^text\/|[/+](json|xml|javascript)\b/i.test(type)) {
			await response.body?.cancel();
			throw new Error(`${response.url} is ${type}, not text`);
		}
		const { bytes, cut } = await read(response).catch(explain);
		const text = decode(bytes, type);
		const body = /html/i.test(type) ? markdown.turndown(text) : text;
		const end = offset + PAGE;
		const more = (body.length > end ? `\n\n[${body.length - end} more characters; read on with offset ${end}]` : "") + (cut ? `\n\n[Only the first ${MAX_BYTES} bytes were read]` : "");
		return { output: [{ type: "text", text: `${response.status} ${response.url}\n\n${body.slice(offset, end)}${more}` }], isError: !response.ok };
	},
});

async function read(response: Response) {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of response.body ?? []) {
		chunks.push(chunk);
		size += chunk.length;
		if (size > MAX_BYTES) break; // 跳出循环就会断开连接
	}
	return { bytes: Buffer.concat(chunks, Math.min(size, MAX_BYTES)), cut: size > MAX_BYTES };
}

/** 不少中文网站仍用 GBK，编码只写在响应头或页面开头的 meta 里；写错的按 UTF-8 读 */
function decode(bytes: Buffer, type: string) {
	const charset = /charset=["']?([\w-]+)/i;
	const head = /html/i.test(type) ? bytes.toString("latin1", 0, 1024) : "";
	const label = (charset.exec(type) ?? charset.exec(head))?.[1] ?? "utf-8";
	try {
		return new TextDecoder(label).decode(bytes);
	} catch {
		return new TextDecoder().decode(bytes);
	}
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
			}).catch(explain);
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
