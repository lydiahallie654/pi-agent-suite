import { DatabaseSync } from "node:sqlite";
import { words } from "./words.ts";

/** Raise it, and migrate, for every schema change after the first deployment. */
export const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE messages (
	id INTEGER PRIMARY KEY,
	session TEXT NOT NULL,
	entry TEXT NOT NULL,
	at INTEGER NOT NULL,
	text TEXT NOT NULL,
	UNIQUE (session, entry)
) STRICT;
CREATE TABLE memories (
	id INTEGER PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('preference', 'fact', 'state')),
	content TEXT NOT NULL,
	terms TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	retired_at INTEGER,
	replaced_by INTEGER REFERENCES memories (id)
) STRICT;
CREATE TABLE evidence (
	memory INTEGER NOT NULL REFERENCES memories (id),
	message INTEGER NOT NULL REFERENCES messages (id),
	quote TEXT NOT NULL,
	PRIMARY KEY (memory, message)
) STRICT, WITHOUT ROWID;
CREATE VIRTUAL TABLE memory_words USING fts5 (words, content='', contentless_delete=1);
`;

/** How the user wants things done; how something is; where a piece of work stands. */
export type MemoryKind = "preference" | "fact" | "state";

/** Something the user said. `session` and `entry` are the host's ids for where it stands in the transcript. */
export interface Message {
	session: string;
	entry: string;
	at: number;
	text: string;
}

/** The user's own words, in the message with this id, that a memory rests on. */
export interface Evidence {
	message: number;
	quote: string;
}

export interface NewMemory {
	kind: MemoryKind;
	content: string;
	/** Other words someone may look for it by, such as the same terms in another language. */
	terms: readonly string[];
	evidence: readonly Evidence[];
}

export interface Memory {
	id: number;
	kind: MemoryKind;
	content: string;
	terms: string[];
	createdAt: number;
	/** Set once it no longer holds. It stays on record, out of search. */
	retiredAt?: number;
	replacedBy?: number;
}

export class MemoryStore {
	private readonly db: DatabaseSync;

	constructor(file: string) {
		this.db = new DatabaseSync(file);
		try {
			const version = Number(this.db.prepare("PRAGMA user_version").get()!.user_version);
			if (version > SCHEMA_VERSION)
				throw new Error(`memory store ${file} has schema ${version}, newer than ${SCHEMA_VERSION}, the newest this build can open`);
			this.db.exec("PRAGMA journal_mode = WAL");
			if (!version) this.transaction(() => this.db.exec(`${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}`));
		} catch (error) {
			this.db.close();
			throw error;
		}
	}

	close(): void {
		this.db.close();
	}

	/** All of it or, when it throws or the process dies, none. Inside another transaction it is part of that one. */
	transaction<T>(run: () => T): T {
		if (this.db.isTransaction) return run();
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = run();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			// SQLite has already rolled back by itself when, say, the disk is full.
			if (this.db.isTransaction) this.db.exec("ROLLBACK");
			throw error;
		}
	}

	/** The message's id; the one it already has when the host hands it over again. */
	addMessage({ session, entry, at, text }: Message): number {
		this.db.prepare("INSERT INTO messages (session, entry, at, text) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").run(session, entry, at, text);
		return Number(this.db.prepare("SELECT id FROM messages WHERE session = ? AND entry = ?").get(session, entry)!.id);
	}

	add({ kind, content, terms, evidence }: NewMemory, now = Date.now()): number {
		if (!evidence.length) throw new Error("a memory needs evidence");
		return this.transaction(() => {
			const { lastInsertRowid: id } = this.db
				.prepare("INSERT INTO memories (kind, content, terms, created_at) VALUES (?, ?, ?, ?)")
				.run(kind, content, JSON.stringify(terms), now);
			for (const { message, quote } of evidence) this.db.prepare("INSERT INTO evidence (memory, message, quote) VALUES (?, ?, ?)").run(id, message, quote);
			this.db.prepare("INSERT INTO memory_words (rowid, words) VALUES (?, ?)").run(id, words([content, ...terms].join("\n")).join(" "));
			return Number(id);
		});
	}

	/** Take a memory out of use, for the one that replaces it if there is one. */
	retire(id: number, replacedBy?: number, now = Date.now()): void {
		this.transaction(() => {
			const { changes } = this.db.prepare("UPDATE memories SET retired_at = ?, replaced_by = ? WHERE id = ? AND retired_at IS NULL").run(now, replacedBy ?? null, id);
			if (!changes) throw new Error(`memory ${id} is not in use`);
			this.db.prepare("DELETE FROM memory_words WHERE rowid = ?").run(id);
		});
	}

	memory(id: number): Memory | undefined {
		const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id);
		return row && toMemory(row);
	}

	/** The messages a memory rests on, oldest first, each with the words quoted from it. */
	evidence(id: number): (Message & Evidence)[] {
		return this.db
			.prepare("SELECT message, quote, session, entry, at, text FROM evidence JOIN messages ON messages.id = message WHERE memory = ? ORDER BY at, message")
			.all(id) as unknown as (Message & Evidence)[];
	}

	/** Memories in use that share a word with `text`, best match first. */
	search(text: string, limit: number): Memory[] {
		const query = [...new Set(words(text))].map((word) => `"${word}"`).join(" OR ");
		if (!query) return [];
		return this.db
			.prepare("SELECT memories.* FROM memory_words JOIN memories ON memories.id = memory_words.rowid WHERE memory_words MATCH ? ORDER BY bm25(memory_words), memories.id LIMIT ?")
			.all(query, limit)
			.map(toMemory);
	}

	/** A complete copy of the database in a new file, taken while this one stays in use. */
	backup(file: string): void {
		this.db.prepare("VACUUM INTO ?").run(file);
	}

	/** Everything on record, retired memories included, to read or to take elsewhere. */
	export(): { schema: number; messages: (Message & { id: number })[]; memories: (Memory & { evidence: Evidence[] })[] } {
		return this.transaction(() => ({
			schema: SCHEMA_VERSION,
			messages: this.db.prepare("SELECT id, session, entry, at, text FROM messages ORDER BY id").all() as unknown as (Message & { id: number })[],
			memories: this.db
				.prepare("SELECT * FROM memories ORDER BY id")
				.all()
				.map((row) => ({ ...toMemory(row), evidence: this.evidence(Number(row.id)).map(({ message, quote }) => ({ message, quote })) })),
		}));
	}
}

function toMemory(row: Record<string, unknown>): Memory {
	return {
		id: row.id as number,
		kind: row.kind as MemoryKind,
		content: row.content as string,
		terms: JSON.parse(row.terms as string),
		createdAt: row.created_at as number,
		...(row.retired_at === null ? {} : { retiredAt: row.retired_at as number }),
		...(row.replaced_by === null ? {} : { replacedBy: row.replaced_by as number }),
	};
}
