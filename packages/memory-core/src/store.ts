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
	-- Set once learned from. Until then each reply that could not be read counts against it.
	learned_at INTEGER,
	bad_replies INTEGER NOT NULL DEFAULT 0,
	UNIQUE (session, entry)
) STRICT;
CREATE INDEX messages_to_learn ON messages (id) WHERE learned_at IS NULL;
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
CREATE VIRTUAL TABLE memory_words USING fts5 (words, content='', contentless_delete=1, tokenize='porter unicode61');
`;

/** How the user wants things done; how something is; where a piece of work stands. */
export type MemoryKind = "preference" | "fact" | "state";

/** After this many replies that could not be read, a message is passed over so the ones after it can be learned from. */
const MAX_BAD_REPLIES = 3;

/**
 * Something the user typed. Memories rest on nothing else: the host never hands over a tool's output, the assistant's
 * text, a summary, or what another person wrote. `session` and `entry` are its ids for where it stands in the transcript.
 */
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
	/** What it is about, in the words someone may look for it by, in more than one language. */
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

	/**
	 * The oldest messages not learned from yet, all of one session and no more than `most`, or `bytes` together, but at least one.
	 * One of a batch whose reply could not be read comes alone, so that it does not take the others along.
	 */
	toLearn(bytes: number, most: number): (Message & { id: number })[] {
		return this.db
			.prepare(
				`WITH waiting AS (SELECT * FROM messages WHERE learned_at IS NULL AND bad_replies < ${MAX_BAD_REPLIES}),
				batch AS (SELECT *, sum(octet_length(text)) OVER (ORDER BY id) AS bytes, max(bad_replies) OVER (ORDER BY id) AS bad FROM waiting WHERE session = (SELECT session FROM waiting ORDER BY id LIMIT 1))
				SELECT id, session, entry, at, text FROM batch WHERE (bytes <= ? AND bad = 0) OR id = (SELECT min(id) FROM batch) ORDER BY id LIMIT ?`,
			)
			.all(bytes, most) as unknown as (Message & { id: number })[];
	}

	/** What the user said in the same session right before a message and was learned from, oldest first. */
	before(message: number, limit: number): (Message & { id: number })[] {
		return this.db
			.prepare(
				`SELECT id, session, entry, at, text FROM messages
				WHERE session = (SELECT session FROM messages WHERE id = ?1) AND id < ?1 AND learned_at IS NOT NULL ORDER BY id DESC LIMIT ?2`,
			)
			.all(message, limit)
			.reverse() as unknown as (Message & { id: number })[];
	}

	learned(messages: readonly number[], now = Date.now()): void {
		for (const id of messages) this.db.prepare("UPDATE messages SET learned_at = ? WHERE id = ?").run(now, id);
	}

	badReply(messages: readonly number[]): void {
		for (const id of messages) this.db.prepare("UPDATE messages SET bad_replies = bad_replies + 1 WHERE id = ?").run(id);
	}

	add({ kind, content, terms, evidence }: NewMemory, now = Date.now()): number {
		if (!evidence.length) throw new Error("a memory needs evidence");
		return this.transaction(() => {
			const { lastInsertRowid: id } = this.db
				.prepare("INSERT INTO memories (kind, content, terms, created_at) VALUES (?, ?, ?, ?)")
				.run(kind, content, JSON.stringify(terms), now);
			for (const item of evidence) this.addEvidence(Number(id), item);
			this.db.prepare("INSERT INTO memory_words (rowid, words) VALUES (?, ?)").run(id, words([content, ...terms].join("\n")).join(" "));
			return Number(id);
		});
	}

	/** The user said it again. A message counts once for a memory. */
	addEvidence(memory: number, { message, quote }: Evidence): void {
		this.db.prepare("INSERT INTO evidence (memory, message, quote) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(memory, message, quote);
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

	/** Memories in use that rest on any of these messages. */
	restingOn(messages: readonly number[]): Memory[] {
		return this.db
			.prepare("SELECT * FROM memories WHERE retired_at IS NULL AND id IN (SELECT memory FROM evidence WHERE message IN (SELECT value FROM json_each(?))) ORDER BY id")
			.all(JSON.stringify(messages))
			.map(toMemory);
	}

	/** The ids of the memories in use that say this word or phrase. */
	saying(phrase: string): Set<number> {
		const query = words(phrase).join(" ");
		if (!query) return new Set();
		return new Set(this.db.prepare("SELECT rowid AS id FROM memory_words WHERE memory_words MATCH ?").all(`"${query}"`).map((row) => Number(row.id)));
	}

	/** How many memories are in use. */
	size(): number {
		return Number(this.db.prepare("SELECT count(*) AS n FROM memories WHERE retired_at IS NULL").get()!.n);
	}

	/** The memories this one took the place of. */
	replacedBy(id: number): Memory[] {
		return this.db.prepare("SELECT * FROM memories WHERE replaced_by = ? ORDER BY id").all(id).map(toMemory);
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
