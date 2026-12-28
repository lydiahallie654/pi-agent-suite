import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "./config.ts";

test("suite.yaml needs only a model", () => {
	const model = { provider: "anthropic", modelId: "claude-opus-5-6" };
	assert.deepEqual(parseConfig("model: { provider: anthropic, modelId: claude-opus-5-6 }"), { model });
	assert.deepEqual(parseConfig("model:\n  provider: anthropic\n  modelId: claude-opus-5-6\nsearch: tavily\n"), { model, search: "tavily" });
});

test("a typo in suite.yaml is named instead of ignored", () => {
	assert.throws(() => parseConfig("model: { provider: anthropic }\nserach: tavily"), /suite\.yaml: .*\/model\/modelId.*missing.*\/serach.*unknown field/s);
	assert.throws(() => parseConfig(""), /suite\.yaml: /);
});
