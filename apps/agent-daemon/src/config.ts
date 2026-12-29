import { arr, compile, int, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { parse } from "yaml";

export const GOVERNANCE = "ext-governance";

const schema = obj({
	/** 主会话的模型。API key 走 Provider 自己的环境变量，不写在这里 */
	model: obj({ provider: str(), modelId: str() }),
	/** 装哪些可裁剪的扩展；不写就全装，`[]` 就都不装 */
	extensions: opt(arr(oneOf([GOVERNANCE]))),
	/** 用哪家搜索；不写就没有搜索工具，只能读网页。key 走环境变量 TAVILY_API_KEY */
	search: opt(oneOf(["tavily"])),
	/** 发件邮箱；不写就没有 send_mail。它的每封信都要审批，所以要装着 ext-governance */
	mail: opt(
		obj({
			host: str(),
			port: int(),
			/** tls 是 465，starttls 是 587；none 不加密，只用于本机的中继 */
			security: oneOf(["tls", "starttls", "none"]),
			from: str(),
			user: str(),
			/** 凭据仓里的名字 */
			password: str({ pattern: "^vault://[\\w.-]+$" }),
		}),
	),
});
const validator = compile(schema);

export type SuiteConfig = Static<typeof schema>;

export function parseConfig(yaml: string): SuiteConfig {
	const result = validator.validate(parse(yaml));
	if (result.ok) return result.value;
	throw new Error(`suite.yaml: ${result.errors.map((error) => `${error.path || "/"} ${error.message}`).join("; ")}`);
}
