// Credentials, encrypted on disk. The model only ever sees their handles.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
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
		if (!/^[\w.-]+$/.test(name)) throw new Error("The name of a secret has only letters, digits, dots, _ and -");
		if (secret === "") throw new Error("A secret cannot be empty");
		const secrets = this.#read().set(name, secret);
		if (!this.#key()) writeFileSync(this.#keyFile, randomBytes(32).toString("base64"), { mode: 0o600, flush: true });
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", Buffer.from(this.#key(), "base64"), iv);
		const sealed = Buffer.concat([cipher.update(JSON.stringify([...secrets])), cipher.final()]);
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

	/** `value` with every secret in its strings replaced by its handle, and the vault's own key, which `env` prints, too. */
	redact<T>(value: T): T {
		const secrets = Array.from(this.#read(), ([name, secret]) => [HANDLE + name, secret] as const);
		const key = this.#key();
		if (key) secrets.push(["[vault key]", key]);
		// The longest first, as one secret can be part of another.
		secrets.sort(([, a], [, b]) => b.length - a.length);
		const clean = (item: unknown): unknown => {
			if (typeof item === "string") return secrets.reduce((text, [handle, secret]) => text.replaceAll(secret, handle), item);
			if (Array.isArray(item)) return item.map(clean);
			if (item === null || typeof item !== "object") return item;
			return Object.fromEntries(Object.entries(item).map(([key, part]) => [clean(key), clean(part)]));
		};
		return clean(value) as T;
	}

	/** Empty while there is none. */
	#key(): string {
		return process.env.SUITE_VAULT_KEY || (existsSync(this.#keyFile) ? readFileSync(this.#keyFile, "utf8").trim() : "");
	}

	#read(): Map<string, string> {
		if (!statSync(this.#file, { throwIfNoEntry: false })) return new Map();
		const bytes = readFileSync(this.#file);
		try {
			const decipher = createDecipheriv("aes-256-gcm", Buffer.from(this.#key(), "base64"), bytes.subarray(0, 12)).setAuthTag(bytes.subarray(12, 28));
			return new Map(JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString()));
		} catch (cause) {
			// Often the wrong key: a shell and the service can have different environments.
			throw new Error(`Cannot open ${this.#file} with the key in ${process.env.SUITE_VAULT_KEY ? "SUITE_VAULT_KEY" : this.#keyFile}`, { cause });
		}
	}
}
