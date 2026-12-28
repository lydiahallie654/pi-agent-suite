// Credentials, encrypted on disk. The model only ever sees their handles.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HANDLE = "vault://";

/**
 * The secrets of one directory, in one AES-256-GCM file. The key is 32 bytes in base64: `SUITE_VAULT_KEY` or, without
 * it, `master.key`, made when the first secret is stored. Reads the file at each use, so a secret stored while the
 * suite runs is there at once.
 */
export class Vault {
	readonly #file: string;
	readonly #keyFile: string;

	constructor(directory: string) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		this.#file = join(directory, "secrets.enc");
		this.#keyFile = join(directory, "master.key");
		this.#read(); // a wrong key should stop the start, not the first use
	}

	set(name: string, secret: string): void {
		if (secret === "") throw new Error("A secret cannot be empty");
		if (!process.env.SUITE_VAULT_KEY && !existsSync(this.#keyFile)) writeFileSync(this.#keyFile, randomBytes(32).toString("base64"), { mode: 0o600, flush: true });
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.#key(), iv);
		const sealed = Buffer.concat([cipher.update(JSON.stringify([...this.#read().set(name, secret)])), cipher.final()]);
		writeFileSync(`${this.#file}.new`, Buffer.concat([iv, cipher.getAuthTag(), sealed]), { mode: 0o600, flush: true });
		renameSync(`${this.#file}.new`, this.#file);
	}

	/** The secret behind `vault://name`. Call it where the secret is used, and keep it out of results and errors. */
	reveal(handle: string): string {
		// It may be the secret itself, where its handle belongs: not a thing to repeat.
		if (!handle.startsWith(HANDLE)) throw new Error(`Expected a handle, ${HANDLE}name`);
		const secret = this.#read().get(handle.slice(HANDLE.length));
		if (secret === undefined) throw new Error(`No secret ${handle}`);
		return secret;
	}

	/** `value` with every secret in its strings replaced by its handle. */
	redact<T>(value: T): T {
		// The longest first, as one secret can be part of another.
		const secrets = [...this.#read()].sort(([, a], [, b]) => b.length - a.length);
		const clean = (item: unknown): unknown => {
			if (typeof item === "string") return secrets.reduce((text, [name, secret]) => text.replaceAll(secret, HANDLE + name), item);
			if (Array.isArray(item)) return item.map(clean);
			if (item === null || typeof item !== "object") return item;
			return Object.fromEntries(Object.entries(item).map(([key, part]) => [clean(key), clean(part)]));
		};
		return clean(value) as T;
	}

	#key(): Buffer {
		return Buffer.from(process.env.SUITE_VAULT_KEY || readFileSync(this.#keyFile, "utf8"), "base64");
	}

	#read(): Map<string, string> {
		if (!existsSync(this.#file)) return new Map();
		const bytes = readFileSync(this.#file);
		const decipher = createDecipheriv("aes-256-gcm", this.#key(), bytes.subarray(0, 12)).setAuthTag(bytes.subarray(12, 28));
		return new Map(JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString()));
	}
}
