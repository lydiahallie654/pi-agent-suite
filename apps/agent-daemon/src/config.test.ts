import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "./config.ts";

test("suite.yaml needs only a model", () => {
	const model = { provider: "anthropic", modelId: "claude-opus-5-6" };
	assert.deepEqual(parseConfig("model: { provider: anthropic, modelId: claude-opus-5-6 }"), { model });
	assert.deepEqual(parseConfig("model:\n  provider: anthropic\n  modelId: claude-opus-5-6\nsearch: tavily\n"), { model, search: "tavily" });
});

test("suite.yaml can name the extensions to install, or none", () => {
	const model = "model: { provider: anthropic, modelId: claude-opus-5-6 }\n";
	assert.deepEqual(parseConfig(`${model}extensions: [ext-governance]`).extensions, ["ext-governance"]);
	assert.deepEqual(parseConfig(`${model}extensions: []`).extensions, []);
	// 写错的名字和漏写的值不能当成“不装”，那会悄悄关掉审批
	for (const wrong of ["[ext-governace]", "ext-governance", ""]) assert.throws(() => parseConfig(`${model}extensions: ${wrong}`), /suite\.yaml: .*\/extensions/s);
});

test("a typo in suite.yaml is named instead of ignored", () => {
	assert.throws(() => parseConfig("model: { provider: anthropic }\nserach: tavily"), /suite\.yaml: .*\/model\/modelId.*missing.*\/serach.*unknown field/s);
	assert.throws(() => parseConfig(""), /suite\.yaml: /);
});
