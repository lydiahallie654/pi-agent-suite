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
 * then takes it apart into single characters, 路由器 or a nickname, so each of those and each neighbouring two is
 * `guessed` to be a word: 猫 may be the topic, or 该 say nothing.
 */
export function subjects(question: string): { word: string; guessed: boolean }[] {
	const found = new Map<string, boolean>();
	let before = "";
	for (const { segment, isWordLike } of SEGMENTER.segment(question.normalize("NFKC").toLowerCase().replaceAll("’", "'"))) {
		const word = isWordLike ? segment.replace(/(?:n't|'(?:s|m|d|ll|re|ve))$/u, "") : "";
		const single = CJK.test(word) && [...word].length === 1 ? word : "";
		if (word && !common(word)) found.set(word, !!single);
		if (before && single && !(common(before) && common(single))) found.set(before + single, common(before) || common(single));
		before = single;
	}
	return [...found].map(([word, guessed]) => ({ word, guessed }));
}

/** Whether a word says nothing of what a text is about. The dictionary joins such words, 不 and 要 as 不要, so a Chinese one made only of them is one too. */
export function common(word: string): boolean {
	if (COMMON.has(word) || /^\d{1,2}$/u.test(word)) return true;
	return CJK.test(word) && [...word].some((_, i, all) => i > 0 && COMMON.has(all.slice(0, i).join("")) && common(all.slice(i).join("")));
}

/** The beginning and the end of a text that is too long, such as a question with a whole log pasted into it. */
export function ends(text: string, most: number): string {
	return text.length <= most ? text : `${text.slice(0, most / 2)}\n[…]\n${text.slice(-most / 2)}`;
}

/** The day it was where this process runs, which is taken for where the user is: "tomorrow" is counted from it. */
export function day(at: number): string {
	return new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** Words that say nothing of what a question is about. Most are from pi-memory-evolution, see LICENSE-pi-memory-evolution. */
const COMMON = new Set(
	`的 了 是 在 有 没 没有 无 还 也 都 很 就 对 把 被 给 让 跟 和 与 或 及 从 到 用 要 会 能 可 可以 能够 能不能 不能 不会 不 别 吗 呢 吧 啊 呀 哦 嗯 我 你 您 他 她 它 我们 你们 他们 自己 这 那 这个 那个 这些 那些 这里 那里 这样 那样
	什么 哪 哪个 哪些 哪里 哪儿 谁 为什么 怎么 怎样 怎么样 如何 多少 几 是否 是不是 有没有 现在 目前 当前 今天 明天 昨天 早上 上午 中午 下午 晚上 最近 刚才 当时 之前 以前 以后 然后 上次 下次 时候 时间 但是 因为 所以 如果 以及 关于 相关 有关 其他 还有 还是 已经 应该 需要 想 知道 觉得
	请 先 再 帮 帮我 帮忙 麻烦 告诉 看 看看 看下 查 一 一下 一个 个 下 些 点 里 上 中 来 去 做 弄 搞 说 问 讲 找 写 改 加 继续 接着 开始 完成 处理 检查 修改 修复 问题 事情 东西 内容 信息 具体 详细 情况 记得 记住 回忆 好 好的 行 谢谢
	每 每次 每天 太 更 最 比较 非常 特别 真 真的 只 只要 才 又 而 而且 并 并且 或者 虽然 不过 过 着 得 地 那么 这么 多 其实 一直 一定 一般 一样 一起 一点 直接 马上 全部 所有 任何 随便 当然 可能 必须 天 次 种 条 段 这次 这段 那段 完 出 出来 起来 等 等等 比如 例如 啥 咋 嘛 哈 啦 哎 喂 您好 你好 早 早上好 晚安 辛苦 抱歉 对不起 没事 没关系 喜欢 希望 打算 准备 试 试试 换 换成 发 拿 放 叫 像 为 为了 由 于 之 其 此
	a an the and or but if of to in on at by for with from as into about over than then so not no nor without is are was were be been being am do does did done doing don't doesn't didn't can can't could should would will won't may might must has have had having
	i i'm i've i'd me my mine we our us you your he she his her it its they them their this that these those there here what which who whom whose how why when where now current currently today tomorrow yesterday tonight morning afternoon evening recently still again also just only any some all every each other another one ones
	please help tell show give let know known remember remind recall look see check find get got make made want need needs like go going start continue resume work working use used using thing things something anything problem problems issue issues fix change changes write add ok okay yes thanks thank hi hello
	wo ca new before after always never until while during because since very much many more most less few own same such first last next up down out off through between both once ever maybe perhaps really actually quite too well good great right sure yeah
	run try trying put set take come keep stop say said think mean seem ask call feel happen going gonna wanna best better able else instead already yet later soon back way lot bit everything nothing everyone someone myself yourself him hers ours yours theirs`.split(/\s+/u),
);
