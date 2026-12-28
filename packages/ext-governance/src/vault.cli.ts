// Store a secret, read from stdin so that it stays out of the shell history:
//   node packages/ext-governance/src/vault.cli.ts ~/.pi-agent-suite smtp
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Vault } from "./vault.ts";

const [home, name] = process.argv.slice(2);
if (!home || !name) throw new Error("Usage: vault.cli.ts <suite directory> <name>, with the secret on stdin");
new Vault(join(home, "vault")).set(name, readFileSync(0, "utf8").replace(/\r?\n$/, ""));
console.log(`Stored vault://${name}`);
