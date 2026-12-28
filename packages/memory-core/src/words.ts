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
 * What a question asks about: its words, less those any question may have. The dictionary does not know every name and
 * then takes it apart, 路由器 as 路由 and 器 or a nickname as single characters, so neighbouring characters left over are
 * asked for as a pair. A character that stays alone says too little and is left out.
 */
export function subjects(question: string): string[] {
	const found = new Set<string>();
	let alone = "";
	for (const { segment, isWordLike } of SEGMENTER.segment(question.normalize("NFKC").toLowerCase().replaceAll("’", "'").replace(/'s\b/gu, ""))) {
		const word = isWordLike && !COMMON.has(segment) ? segment : "";
		if (CJK.test(word) && [...word].length === 1) {
			if (alone) found.add(alone + word);
			alone = word;
		} else {
			alone = "";
			if (word) found.add(word);
		}
	}
	return [...found];
}

/** The beginning and the end of a text that is too long, such as a question with a whole log pasted into it. */
export function ends(text: string, most: number): string {
	return text.length <= most ? text : `${text.slice(0, most / 2)}\n[…]\n${text.slice(-most / 2)}`;
}

/** Words that say nothing of what a question is about. From pi-memory-evolution, see LICENSE-pi-memory-evolution. */
const COMMON = new Set(
	`的 了 是 在 有 没 没有 无 还 也 都 很 就 对 把 被 给 让 跟 和 与 或 及 从 到 用 要 会 能 可 可以 能够 能不能 不能 不会 不 别 吗 呢 吧 啊 呀 哦 嗯 我 你 您 他 她 它 我们 你们 他们 自己 这 那 这个 那个 这些 那些 这里 那里 这样 那样
	什么 哪 哪个 哪些 哪里 哪儿 谁 为什么 怎么 怎样 怎么样 如何 多少 几 是否 是不是 有没有 现在 目前 当前 今天 明天 昨天 最近 刚才 当时 之前 以前 以后 然后 上次 下次 时候 时间 但是 因为 所以 如果 以及 关于 相关 有关 其他 还有 还是 已经 应该 需要 想 知道 觉得
	请 先 再 帮 帮我 帮忙 麻烦 告诉 看 看看 看下 查 一 一下 一个 个 下 些 点 里 上 中 来 去 做 弄 搞 说 问 讲 找 写 改 加 继续 接着 开始 完成 处理 检查 修改 修复 问题 事情 东西 内容 信息 具体 详细 情况 记得 记住 回忆 好 好的 行 谢谢
	a an the and or but if of to in on at by for with from as into about over than then so not no nor without is are was were be been being am do does did done doing don't doesn't didn't can can't could should would will won't may might must have has had having
	i i'm i've i'd me my mine we our us you your he she his her it its they them their this that these those there here what which who whom whose how why when where now current currently today tomorrow yesterday recently still again also just only any some all every each other another one ones
	please help tell show give let know known remember remind recall look see check find get got make made want need needs like go going start continue resume work working use used using thing things something anything problem problems issue issues fix change changes write add ok okay yes thanks thank hi hello`.split(/\s+/u),
);
