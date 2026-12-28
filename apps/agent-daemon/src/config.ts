import { compile, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { parse } from "yaml";

const schema = obj({
	/** 主会话的模型。API key 走 Provider 自己的环境变量，不写在这里 */
	model: obj({ provider: str(), modelId: str() }),
	/** 用哪家搜索；不写就没有搜索工具，只能读网页。key 走环境变量 TAVILY_API_KEY */
	search: opt(oneOf(["tavily"])),
});
const validator = compile(schema);

export type SuiteConfig = Static<typeof schema>;

export function parseConfig(yaml: string): SuiteConfig {
	const result = validator.validate(parse(yaml));
	if (result.ok) return result.value;
	throw new Error(`suite.yaml: ${result.errors.map((error) => `${error.path || "/"} ${error.message}`).join("; ")}`);
}
