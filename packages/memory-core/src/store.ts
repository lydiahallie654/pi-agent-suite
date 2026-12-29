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
CREATE TABLE dreams (
	id INTEGER PRIMARY KEY,
	started_at INTEGER NOT NULL,
	finished_at INTEGER,
	undone_at INTEGER
) STRICT;
CREATE TABLE memories (
	-- An undone Dream deletes what it made; its ids are not given to anything else.
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	kind TEXT NOT NULL CHECK (kind IN ('preference', 'fact', 'state')),
	content TEXT NOT NULL,
	-- Those it was given, and what brings it back: with them, those of all that Dreams retired for it.
	own_terms TEXT NOT NULL,
	terms TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	retired_at INTEGER,
	replaced_by INTEGER REFERENCES memories (id),
	-- The Dreams that made it and that retired it; 1 once a Dream has looked at it, as it is now, beside its neighbours.
	made_in INTEGER REFERENCES dreams (id),
	retired_in INTEGER REFERENCES dreams (id),
	tidied INTEGER NOT NULL DEFAULT 0
) STRICT;
-- Memories that an undone Dream had put together, by what they went into. No Dream does so again unless one of those it
-- puts together rests on something said since.
CREATE TABLE apart (
	memory INTEGER NOT NULL REFERENCES memories (id),
	dream INTEGER NOT NULL REFERENCES dreams (id),
	heir INTEGER NOT NULL,
	PRIMARY KEY (memory, dream, heir)
) STRICT, WITHOUT ROWID;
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

/** What makes a preference a habit: said in this many sessions, the first and the last this far apart. */
const HABIT_SESSIONS = 3;
const HABIT_SPAN = 7 * 24 * 60 * 60 * 1000;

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

export interface DreamRun {
	id: number;
	startedAt: number;
	finishedAt?: number;
	undoneAt?: number;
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

	add({ kind, content, terms, evidence }: NewMemory, now = Date.now(), dream?: number): number {
		if (!evidence.length) throw new Error("a memory needs evidence");
		return this.transaction(() => {
			const { lastInsertRowid: id } = this.db
				.prepare("INSERT INTO memories (kind, content, own_terms, terms, created_at, made_in) VALUES (?1, ?2, ?3, ?3, ?4, ?5)")
				.run(kind, content, JSON.stringify(terms), now, dream ?? null);
			for (const item of evidence) this.addEvidence(Number(id), item);
			this.index(Number(id), content, terms);
			return Number(id);
		});
	}

	private index(id: number, content: string, terms: readonly string[]): void {
		this.db.prepare("INSERT OR REPLACE INTO memory_words (rowid, words) VALUES (?, ?)").run(id, words([content, ...terms].join("\n")).join(" "));
	}

	/** Lets a memory be recalled by all that recalled what Dreams have retired for it, however long the chain. */
	private inherit(id: number): void {
		const line = this.db
			.prepare(
				`WITH RECURSIVE line (id) AS (SELECT ?1 UNION SELECT memories.id FROM memories JOIN line ON replaced_by = line.id WHERE retired_in IS NOT NULL)
				SELECT content, own_terms FROM memories WHERE id IN line ORDER BY id = ?1 DESC, id`,
			)
			.all(id);
		const terms = [...new Set(line.flatMap((row) => JSON.parse(row.own_terms as string) as string[]))];
		this.db.prepare("UPDATE memories SET terms = ? WHERE id = ?").run(JSON.stringify(terms), id);
		this.index(id, line[0]!.content as string, terms);
	}

	/** The user said it again, so it is to be looked at again. A message counts once for a memory. */
	addEvidence(memory: number, { message, quote }: Evidence): void {
		this.db.prepare("INSERT INTO evidence (memory, message, quote) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(memory, message, quote);
		this.untidy([memory]);
	}

	/** Take a memory out of use, for the one that replaces it if there is one. */
	retire(id: number, replacedBy?: number, now = Date.now(), dream?: number): void {
		this.transaction(() => {
			const { changes } = this.db
				.prepare("UPDATE memories SET retired_at = ?, replaced_by = ?, retired_in = ? WHERE id = ? AND retired_at IS NULL")
				.run(now, replacedBy ?? null, dream ?? null, id);
			if (!changes) throw new Error(`memory ${id} is not in use`);
			this.db.prepare("DELETE FROM memory_words WHERE rowid = ?").run(id);
			if (dream && replacedBy) {
				this.inherit(replacedBy);
				this.untidy([replacedBy]);
			}
		});
	}

	memory(id: number): Memory | undefined {
		const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id);
		return row && toMemory(row);
	}

	/** Whether there is such a memory and nothing has taken its place. */
	inUse(id: number): boolean {
		return !!this.db.prepare("SELECT 1 FROM memories WHERE id = ? AND retired_at IS NULL").get(id);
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

	/**
	 * The preferences the user keeps coming back to, to follow in every session. Counted from the evidence and never asked
	 * of a model: a Dream that merges what was said in different words adds up its sessions, and undoing it, or correcting
	 * the preference, takes effect here at once.
	 */
	habits(): (Memory & { sessions: number })[] {
		return this.db
			.prepare(
				`SELECT memories.*, count(DISTINCT session) AS sessions FROM memories
				JOIN evidence ON evidence.memory = memories.id JOIN messages ON messages.id = evidence.message
				WHERE retired_at IS NULL AND kind = 'preference' GROUP BY memories.id
				HAVING count(DISTINCT session) >= ? AND max(at) - min(at) >= ? ORDER BY memories.id`,
			)
			.all(HABIT_SESSIONS, HABIT_SPAN)
			.map((row) => ({ ...toMemory(row), sessions: Number(row.sessions) }));
	}

	/** Memories in use that no Dream has looked at as they are now. */
	untidied(): Memory[] {
		return this.db.prepare("SELECT * FROM memories WHERE retired_at IS NULL AND NOT tidied ORDER BY id").all().map(toMemory);
	}

	tidied(ids: Iterable<number>): void {
		for (const id of ids) this.db.prepare("UPDATE memories SET tidied = 1 WHERE id = ?").run(id);
	}

	/** Gives memories another turn: each time there is more to them than when a Dream last looked. */
	private untidy(ids: Iterable<number>): void {
		for (const id of ids) this.db.prepare("UPDATE memories SET tidied = 0 WHERE id = ?").run(id);
	}

	/** Whether an undo took any two of these apart and the user has said none of them since. */
	apart(ids: readonly number[]): boolean {
		return !!this.db
			.prepare(
				`SELECT 1 FROM apart JOIN dreams ON dreams.id = dream WHERE memory IN (SELECT value FROM json_each(?1))
				AND undone_at >= (SELECT max(at) FROM evidence JOIN messages ON messages.id = message WHERE memory IN (SELECT value FROM json_each(?1)))
				GROUP BY dream, heir HAVING count(*) > 1`,
			)
			.get(JSON.stringify(ids));
	}

	/** What stands apart from any of `ids` stands apart from `made` too, which a Dream made of them. */
	keepApart(made: number, ids: readonly number[]): void {
		this.db.prepare("INSERT OR IGNORE INTO apart SELECT ?, dream, heir FROM apart WHERE memory IN (SELECT value FROM json_each(?))").run(made, JSON.stringify(ids));
	}

	/** Memories in use that say the same to the letter, one of them new since the last Dream, but for what an undo took apart. */
	repeated(): Memory[][] {
		return this.db
			.prepare("SELECT json_group_array(id) AS ids FROM memories WHERE retired_at IS NULL GROUP BY kind, content HAVING count(*) > 1 AND NOT min(tidied) ORDER BY min(id)")
			.all()
			.map(({ ids }) => (JSON.parse(ids as string) as number[]).sort((a, b) => a - b))
			.filter((ids) => !this.apart(ids))
			.map((ids) => ids.map((id) => this.memory(id)!));
	}

	/** The Dream that has not finished, or a new one. */
	startDream(now = Date.now()): number {
		const open = this.db.prepare("SELECT id FROM dreams WHERE finished_at IS NULL").get();
		return Number(open?.id ?? this.db.prepare("INSERT INTO dreams (started_at) VALUES (?)").run(now).lastInsertRowid);
	}

	finishDream(id: number, now = Date.now()): void {
		this.db.prepare("UPDATE dreams SET finished_at = ? WHERE id = ?").run(now, id);
	}

	/** Every Dream there was, oldest first. */
	dreams(): DreamRun[] {
		return this.db
			.prepare("SELECT * FROM dreams ORDER BY id")
			.all()
			.map((row) => ({
				id: row.id as number,
				startedAt: row.started_at as number,
				...(row.finished_at === null ? {} : { finishedAt: row.finished_at as number }),
				...(row.undone_at === null ? {} : { undoneAt: row.undone_at as number }),
			}));
	}

	/**
	 * Take back what a Dream did: what it retired is in use again, and what it made is gone. Where the user has corrected
	 * the result since, that part stays as it is and is counted in `kept`. Throws when a later Dream built on a result:
	 * that one is to be undone first. What is back is looked at again, but no Dream puts together again what this took
	 * apart until the user has said some of it again.
	 */
	undoDream(dream: number, now = Date.now()): { restored: number; kept: number } {
		return this.transaction(() => {
			const { changes } = this.db.prepare("UPDATE dreams SET undone_at = ?1, finished_at = ifnull(finished_at, ?1) WHERE id = ?2 AND undone_at IS NULL").run(now, dream);
			if (!changes) throw new Error(`there is no Dream ${dream} to undo`);
			const { later } = this.db
				.prepare(
					`WITH results AS (SELECT replaced_by FROM memories WHERE retired_in = ?1)
					SELECT max(retired_in) AS later FROM memories JOIN dreams ON dreams.id = retired_in AND undone_at IS NULL
					WHERE retired_in > ?1 AND (memories.id IN results OR replaced_by IN (SELECT id FROM memories WHERE made_in = ?1))`,
				)
				.get(dream)!;
			if (later) throw new Error(`Dream ${later} built on what Dream ${dream} did: undo Dream ${later} first`);

			// Back from the results still in use to all that went into them, through several batches of the same Dream.
			const undone = this.db
				.prepare(
					`WITH RECURSIVE undone (id) AS (
						SELECT id FROM memories WHERE retired_in = ?1 AND replaced_by IN (SELECT id FROM memories WHERE retired_at IS NULL)
						UNION SELECT memories.id FROM memories JOIN undone ON replaced_by = undone.id WHERE retired_in = ?1
					) SELECT * FROM memories WHERE id IN undone OR made_in = ?1 AND retired_at IS NULL`,
				)
				.all(dream);
			const restored = undone.filter((row) => row.made_in !== dream).map((row) => row.id as number);
			const went = new Map(undone.map((row) => [row.id, row.replaced_by]));
			const heir = (id: number): number => (went.get(id) ? heir(went.get(id) as number) : id);
			const groups = restored.map((id) => [id, heir(id)] as const);
			for (const id of restored) this.db.prepare("UPDATE memories SET retired_at = NULL, replaced_by = NULL, retired_in = NULL WHERE id = ?").run(id);
			this.forgetMade(undone.filter((row) => row.made_in === dream).map((row) => row.id as number), restored);
			// With all that earlier Dreams had put behind them, for when those are undone too.
			for (const [id, into] of groups)
				this.db
					.prepare(
						`WITH RECURSIVE line (id) AS (SELECT value FROM json_each(?1) UNION SELECT memories.id FROM memories JOIN line ON replaced_by = line.id)
						INSERT OR IGNORE INTO apart SELECT id, ?2, ?3 FROM line JOIN memories USING (id)`,
					)
					.run(JSON.stringify([id, into]), dream, into);
			for (const id of new Set(groups.flat())) if (this.inUse(id)) this.inherit(id);
			this.untidy(restored);
			const { kept } = this.db.prepare("SELECT count(*) AS kept FROM memories WHERE retired_in = ?1 AND made_in IS NOT ?1").get(dream)!;
			return { restored: restored.length, kept: Number(kept) };
		});
	}

	/** Delete what an undone Dream made. What the user has said of it since is learned again, for the memories back in use. */
	private forgetMade(made: number[], restored: number[]): void {
		this.db
			.prepare(
				`UPDATE messages SET learned_at = NULL
				WHERE id IN (SELECT message FROM evidence WHERE memory IN (SELECT value FROM json_each(?)))
				AND id NOT IN (SELECT message FROM evidence WHERE memory IN (SELECT value FROM json_each(?)))`,
			)
			.run(JSON.stringify(made), JSON.stringify(restored));
		for (const rows of ["evidence WHERE memory", "apart WHERE memory", "memory_words WHERE rowid", "memories WHERE id"])
			this.db.prepare(`DELETE FROM ${rows} IN (SELECT value FROM json_each(?))`).run(JSON.stringify(made));
	}

	/** A complete copy of the database in a new file, taken while this one stays in use. */
	backup(file: string): void {
		this.db.prepare("VACUUM INTO ?").run(file);
	}

	/** Everything on record, retired memories included, to read or to take elsewhere. */
	export(): { schema: number; messages: (Message & { id: number })[]; memories: (Memory & { evidence: Evidence[] })[]; dreams: DreamRun[] } {
		return this.transaction(() => ({
			schema: SCHEMA_VERSION,
			messages: this.db.prepare("SELECT id, session, entry, at, text FROM messages ORDER BY id").all() as unknown as (Message & { id: number })[],
			memories: this.db
				.prepare("SELECT * FROM memories ORDER BY id")
				.all()
				.map((row) => ({ ...toMemory(row), evidence: this.evidence(Number(row.id)).map(({ message, quote }) => ({ message, quote })) })),
			dreams: this.dreams(),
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
