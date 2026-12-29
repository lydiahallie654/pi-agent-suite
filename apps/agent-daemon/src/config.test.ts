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

test("suite.yaml can name a mailbox, whose password is a handle and never the password itself", () => {
	const config = (mail: string) => parseConfig(`model: { provider: anthropic, modelId: claude-opus-5-6 }\nmail: ${mail}\n`);
	const rest = "host: smtp.example.com, port: 465, from: me@example.com, user: me";
	assert.deepEqual(config(`{ ${rest}, security: tls, password: vault://smtp }`).mail, { host: "smtp.example.com", port: 465, from: "me@example.com", user: "me", security: "tls", password: "vault://smtp" });
	assert.throws(() => config(`{ ${rest}, security: ssl, password: vault://smtp }`), /suite\.yaml: \/mail\/security/);
	assert.throws(() => config(`{ ${rest}, password: vault://smtp }`), /suite\.yaml: \/mail\/security/);
	for (const password of ["hunter2", "vault://", "hunter2-vault://smtp", "vault://smtp hunter2"])
		assert.throws(() => config(`{ ${rest}, security: tls, password: "${password}" }`), (error: Error) => /suite\.yaml: \/mail\/password/.test(error.message) && !error.message.includes("hunter2"));
	assert.throws(() => config(""), /suite\.yaml: \/mail/); // 写了一半的配置不能当成没配
});

test("a typo in suite.yaml is named instead of ignored", () => {
	assert.throws(() => parseConfig("model: { provider: anthropic }\nserach: tavily"), /suite\.yaml: .*\/model\/modelId.*missing.*\/serach.*unknown field/s);
	assert.throws(() => parseConfig(""), /suite\.yaml: /);
});
