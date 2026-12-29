const CJK = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)/u;

/**
 * The words full-text search indexes and looks up. FTS5 takes a whole run of Chinese for one token, so such a run
 * becomes its overlapping pairs: 数据库端口 is 数据 据库 库端 端口, and a question about 端口 finds it.
 */
export function words(text: string): string[] {
	const found: string[] = [];
	for (const [run] of text.normalize("NFKC").toLowerCase().matchAll(/[\p{L}\p{N}]+/gu))
		for (const part of run.split(CJK)) {
			const characters = [...part];
			if (!CJK.test(part) || characters.length === 1) found.push(part);
			else for (let i = 1; i < characters.length; i++) found.push(characters[i - 1]! + characters[i]!);
		}
	return found.filter(Boolean);
}

const SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });

/**
 * Without what English writes at the end of a word: the 's of "what's", the n't of "don't", the s of "PRs". "can't",
 * "ain't" and the "pm" of "5 pm" go whole, or they would say CA, a certificate authority, AI, and PM, a product manager.
 */
const bare = (text: string) =>
	text.normalize("NFKC").replaceAll("’", "'").replace(/\b(?:ai|ca|sha|wo)n't\b|n't\b|(?<=\d ?)[ap]m\b|'(?:s|m|d|ll|re|ve)\b/giu, " ").replace(/(?<=\b[A-Z]{2,})s\b/gu, "");

/** The words of a text as they stand, Chinese as the dictionary divides it. */
const tokens = (text: string) => [...SEGMENTER.segment(bare(text))].flatMap(({ segment }) => (CJK.test(segment) ? segment.toLowerCase() : words(segment)));

/** What a text may be about: its words and what full-text search has for them, less those any text may have. */
export const subjects = (text: string): string[] => [...new Set([...tokens(text), ...words(bare(text))])].filter((word) => !COMMON.has(word));

/** Whether a word is made of everyday characters only, as 不要 and 我的 are. So are names such as 可可, so it may not rule a topic out. */
export const everyday = (word: string): boolean => CJK.test(word) && [...word].every((character) => COMMON.has(character));

/**
 * Whether a term tells what a text is about. 有问题 hardly does, as each of its words may be in any text, nor does 不要,
 * made of everyday characters. So are names such as 可可, but those mostly have one of them twice. Not to drop a term by:
 * 开始时间 and 去哪儿 may be what it is about.
 */
export const telling = (term: string): boolean => tokens(term).some((word) => !COMMON.has(word)) && (!everyday(term) || /^(.)\1$/u.test(term));

/**
 * Whether a text says a term: every word of it, in any English form and wherever it stands. 数据库的端口 says 数据库端口,
 * and "deploying the invoices" says "deploy invoice", but 今天天气 does not say 天天. A Chinese term of three characters or
 * more is said wherever it is written: the dictionary finds no 路由器 in 路由器重启.
 */
export function sayer(text: string): (term: string) => boolean {
	const said = new Set(tokens(text));
	const stems = new Set([...said].filter((word) => !COMMON.has(word)).map(stem));
	return (term) => {
		if (/^\p{Script=Han}{3,}$/u.test(term) && text.includes(term)) return true;
		const wanted = tokens(term);
		return wanted.some((word) => !COMMON.has(word)) && wanted.every((word) => (COMMON.has(word) ? said.has(word) : stems.has(stem(word))));
	};
}

/** The same for the common forms of an English word, though not always a word itself; full-text search has its own. */
const stem = (word: string) =>
	word
		.replace(/(?<=[a-z]{2}[^s])s$/u, "")
		.replace(/(?<=[a-z]{2}[^aeiou])(?:ie|y)$|(?<=[a-z]{3})(?:ed|ing|e)$/u, "")
		.replace(/([a-z])\1$/u, "$1");

/** The beginning and the end of a text that is too long, such as a question with a whole log pasted into it. */
export function ends(text: string, most: number): string {
	return text.length <= most ? text : `${text.slice(0, most / 2)}\n[…]\n${text.slice(-most / 2)}`;
}

/** The day it was where this process runs, which is taken for where the user is: "tomorrow" is counted from it. */
export function day(at: number): string {
	return new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** Words that say nothing of what a text is about. From pi-memory-evolution, see LICENSE-pi-memory-evolution, with "new" added, and "go" left out, which is a language too. */
const COMMON = new Set(
	`的 了 是 在 有 没 没有 无 还 也 都 很 就 对 把 被 给 让 跟 和 与 或 及 从 到 用 要 会 能 可 可以 能够 能不能 不能 不会 不 别 吗 呢 吧 啊 呀 哦 嗯 我 你 您 他 她 它 我们 你们 他们 自己 这 那 这个 那个 这些 那些 这里 那里 这样 那样
	什么 哪 哪个 哪些 哪里 哪儿 谁 为什么 怎么 怎样 怎么样 如何 多少 几 是否 是不是 有没有 现在 目前 当前 今天 明天 昨天 最近 刚才 当时 之前 以前 以后 然后 上次 下次 时候 时间 但是 因为 所以 如果 以及 关于 相关 有关 其他 还有 还是 已经 应该 需要 想 知道 觉得
	请 先 再 帮 帮我 帮忙 麻烦 告诉 看 看看 看下 查 一 一下 一个 个 下 些 点 里 上 中 来 去 做 弄 搞 说 问 讲 找 写 改 加 继续 接着 开始 完成 处理 检查 修改 修复 问题 事情 东西 内容 信息 具体 详细 情况 记得 记住 回忆 好 好的 行 谢谢
	a an the and or but if of to in on at by for with from as into about over than then so not no nor without is are was were be been being am do does did done doing don't doesn't didn't can can't could should would will won't may might must have has had having
	i i'm i've i'd me my mine we our us you your he she his her it its they them their this that these those there here what which who whom whose how why when where now current currently today tomorrow yesterday recently still again also just only any some all every each other another one ones
	please help tell show give let know known remember remind recall look see check find get got new make made want need needs like going start continue resume work working use used using thing things something anything problem problems issue issues fix change changes write add ok okay yes thanks thank hi hello`.split(/\s+/u),
);
