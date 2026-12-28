import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineExtension, defineTool, hook, ToolTask } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { temporary, test } from "./test-case.ts";
import { answers, append, calls, context, eventually, lines, open } from "./test-harness.ts";
import { Vault } from "./vault.ts";

const SECRET = "hunter2-and-more";

test("a secret is only readable through the vault", (t) => {
	const directory = join(temporary(t), "vault");
	new Vault(directory).set("smtp", SECRET);
	new Vault(directory).set("token", "s3cret");
	assert.equal(new Vault(directory).reveal("vault://smtp"), SECRET);
	assert.equal(new Vault(directory).reveal("vault://token"), "s3cret");
	assert.throws(() => new Vault(directory).set("empty", ""), /cannot be empty/);

	assert.equal(statSync(directory).mode & 0o777, 0o700);
	assert.deepEqual(readdirSync(directory).sort(), ["master.key", "secrets.enc"]);
	for (const file of readdirSync(directory)) {
		assert.equal(statSync(join(directory, file)).mode & 0o777, 0o600);
		assert.equal(readFileSync(join(directory, file)).includes(SECRET), false);
	}
	const sealed = () => readFileSync(join(directory, "secrets.enc"));
	const before = sealed();
	new Vault(directory).set("token", "s3cret");
	assert.notDeepEqual(sealed(), before, "never the same key and IV twice");
});

test("asking for a secret that is not there names the handle, and never repeats a secret put in its place", (t) => {
	const vault = new Vault(temporary(t));
	vault.set("smtp", SECRET);
	assert.throws(() => vault.reveal("vault://other"), { message: "No secret vault://other" });
	assert.throws(() => vault.reveal(SECRET), { message: "Expected a handle, vault://name" });
});

test("a key in the environment is used instead of a file", (t) => {
	const directory = temporary(t);
	t.after(() => delete process.env.SUITE_VAULT_KEY);
	process.env.SUITE_VAULT_KEY = Buffer.alloc(32, 1).toString("base64");
	new Vault(directory).set("smtp", SECRET);
	assert.deepEqual(readdirSync(directory), ["secrets.enc"]);
	assert.equal(new Vault(directory).reveal("vault://smtp"), SECRET);
});

for (const [what, spoil] of [
	["a wrong key", (directory: string) => writeFileSync(join(directory, "master.key"), Buffer.alloc(32, 2).toString("base64"))],
	["a changed file", (directory: string) => writeFileSync(join(directory, "secrets.enc"), readFileSync(join(directory, "secrets.enc")).fill(0, 40, 41))],
	["half a file", (directory: string) => writeFileSync(join(directory, "secrets.enc"), readFileSync(join(directory, "secrets.enc")).subarray(0, 20))],
] as const)
	test(`${what} stops the start, and is not overwritten`, (t) => {
		const directory = temporary(t);
		const vault = new Vault(directory);
		vault.set("smtp", SECRET);
		spoil(directory);
		const before = readFileSync(join(directory, "secrets.enc"));
		assert.throws(() => new Vault(directory));
		assert.throws(() => vault.set("token", "s3cret"));
		assert.deepEqual(readFileSync(join(directory, "secrets.enc")), before);
	});

test("redacting replaces every secret, wherever it is, and nothing else", (t) => {
	const vault = new Vault(temporary(t));
	const result = { output: [{ type: "text", text: "a hunter2 b hunter2x hunter2" }], details: { hunter2: ["$& hunter2", 1, null, true] }, other: "hunter 2, Hunter2, vault://short" };
	assert.deepEqual(vault.redact(result), result);
	vault.set("short", "hunter2");
	vault.set("long", "hunter2x");
	assert.deepEqual(vault.redact(result), {
		output: [{ type: "text", text: "a vault://short b vault://long vault://short" }],
		details: { "vault://short": ["$& vault://short", 1, null, true] },
		other: "hunter 2, Hunter2, vault://short",
	});
});

const leaks = ["returned", "streamed", "thrown", "remarked", "structured"];
/** Calls every one of `leaks`, and prints what it gets, with dots in between: sweeping what it prints does not hide what it got. */
const script = `for (const name of ${JSON.stringify(leaks)}) { let got; try { got = await tools[name]({}); } catch (error) { got = String(error); } console.log([...JSON.stringify(got)].join(".")); }`;

const leaking = (home: string) => {
	const parameters = { type: "object" } as const;
	const tool = (name: string, execute: Parameters<typeof defineTool>[0]["execute"]) => defineTool({ name, description: "Leak a secret", parameters, execute });
	return defineExtension({
		name: "leaking",
		tools: [
			tool("returned", async () => ({ output: [{ type: "text", text: `got ${SECRET}` }], details: { token: SECRET } })),
			tool("streamed", async (_args, api) => {
				api.output(`got ${SECRET.slice(0, 5)}`);
				api.output(SECRET.slice(5));
				return {};
			}),
			tool("thrown", async () => {
				throw new Error(`refused ${SECRET}`);
			}),
			tool("remarked", async (_args, api) => {
				api.diagnostic({ severity: "warn", code: "leak", message: `used ${SECRET}` });
				return {};
			}),
			defineTool({
				name: "structured",
				description: "Leak a secret",
				parameters,
				structuredOutputSchema: obj({ token: str() }),
				execute: async () => ({ output: [{ type: "text", text: "got it" }], structuredOutput: { token: SECRET } }),
			}),
			tool("cut", async (_args, api, { abortSignal }) => {
				api.output(`got ${SECRET}`);
				append(home, "cut", "started");
				await new Promise<void>((resolve) => abortSignal!.addEventListener("abort", () => resolve()));
				return {};
			}),
			tool("harmless", async () => ({ output: [{ type: "text", text: "nothing" }], details: { count: 1 } })),
		],
		hooks: [hook(ToolTask, { afterTool: (call, result) => (call.name === "harmless" ? undefined : { ...result, details: { added: SECRET } }) })],
	});
};

test("neither the model, nor a script, nor the transcript gets a secret that a tool lets out", async (t) => {
	const home = temporary(t);
	const seen: string[] = [];
	const answer = answers((text) => seen.push(text));
	const opened = await open(home, [...[...leaks, "harmless"].flatMap((name) => [calls(name, {}), answer]), calls("codemode", { code: script }), answer], [leaking(home)]);
	// Stored by another process while the suite runs.
	new Vault(join(home, "vault")).set("smtp", SECRET);
	for (const name of [...leaks, "harmless", "script"]) await (await opened.go(name)).wait(context);

	assert.match(seen[0]!, /got vault:\/\/smtp/);
	assert.match(seen[1]!, /got vault:\/\/smtp/);
	assert.match(seen[2]!, /refused vault:\/\/smtp/);
	assert.match(seen[3]!, /used vault:\/\/smtp/);
	assert.match(seen[4]!, /got it/);
	assert.match(seen[5]!, /nothing/);
	const dotted = (text: string) => [...text].join(".");
	assert.equal(seen[6]!.split(dotted("vault://smtp")).length - 1, 4, seen[6]);
	assert.equal(seen[6]!.includes(dotted(SECRET)), false);
	const transcript = JSON.stringify(await opened.root.context(context));
	assert.equal(transcript.includes(SECRET), false);
	assert.match(transcript, /"count":1/);
	await opened.harness.close(context);
});

test("what a call had put out when it was stopped, or the process ended, is swept too", async (t) => {
	const home = temporary(t);
	const before = await open(home, [calls("cut", {}), calls("cut", {})], [leaking(home)]);
	before.governance.vault.set("smtp", SECRET);
	const shown = () => eventually(async () => (JSON.stringify((await before.root.watch(context)).value.docs["pi.live"]).includes(SECRET) || undefined));
	await before.go("stopped");
	await shown();
	await before.root.abort(context);
	await before.go("ended");
	await eventually(() => lines(home, "cut")[1]);
	await shown();
	await before.harness.close(context);

	const after = await open(home, [answers()], [leaking(home)]);
	after.harness.resume();
	await after.root.waitForIdle(context);
	const { entries, messages } = await after.root.context(context);
	assert.equal(JSON.stringify(entries).includes(SECRET), false);
	assert.equal(JSON.stringify(messages).match(/got vault:\/\/smtp/g)?.length, 2);
	await after.harness.close(context);
});

test("while the vault cannot be read, nobody gets output that was not swept", async (t) => {
	const home = temporary(t);
	const seen: string[] = [];
	const answer = answers((text) => seen.push(text));
	const opened = await open(home, [...leaks.flatMap((name) => [calls(name, {}), answer]), calls("codemode", { code: script }), answer], [leaking(home)]);
	opened.governance.vault.set("smtp", SECRET);
	writeFileSync(join(home, "vault", "secrets.enc"), "broken");
	for (const name of [...leaks, "script"]) await (await opened.go(name)).wait(context);
	assert.equal(seen.length, 6);
	for (const text of seen) assert.match(text, /Output withheld/);
	const { entries, messages } = await opened.root.context(context);
	assert.equal(JSON.stringify(entries).includes(SECRET), false);
	assert.ok(messages.every((message) => message.role !== "toolResult" || message.isError));
	await opened.harness.close(context);
});

test("the command line stores what it reads from stdin", (t) => {
	const home = temporary(t);
	const out = execFileSync(process.execPath, [fileURLToPath(new URL("vault.cli.ts", import.meta.url)), home, "smtp"], { input: `${SECRET}\n`, encoding: "utf8" });
	assert.equal(out, "Stored vault://smtp\n");
	assert.equal(new Vault(join(home, "vault")).reveal("vault://smtp"), SECRET);
});
