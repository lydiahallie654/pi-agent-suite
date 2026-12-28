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
