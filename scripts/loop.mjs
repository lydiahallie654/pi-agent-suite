#!/usr/bin/env node
// The development loop's machine-checked half. The judgement half is in CLAUDE.md.
//   check          docs/plan.json is consistent
//   next           the three measures, what is in flight, and what can be started now
//   title <title>  a PR title claims a task
//   gate <pr>      may this PR be merged; last line is RESULT ok, RESULT fail, or RESULT review when only our own
//                  review of this head is missing or failed; a pass still counts after a mere merge of main
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("..", import.meta.url);

export function checkPlan(plan, exists) {
	const errors = [];
	if (!plan.externalReviewer) errors.push("externalReviewer is missing; every PR needs that seat");
	const tasks = new Map(plan.tasks.map((task) => [task.id, task]));
	const exits = new Map(plan.exits.map((exit) => [exit.id, exit]));
	if (tasks.size !== plan.tasks.length) errors.push("duplicate task id");
	if (exits.size !== plan.exits.length) errors.push("duplicate exit id");

	for (const task of plan.tasks) {
		if (!/^P\d+-\d+$/.test(task.id)) errors.push(`${task.id}: task id must look like P1-2`);
		if (!Number.isInteger(task.phase)) errors.push(`${task.id}: no phase, so next would never list it`);
		if (!task.exits?.length) errors.push(`${task.id}: serves no exit`);
		for (const id of task.exits ?? []) if (!exits.has(id)) errors.push(`${task.id}: unknown exit ${id}`);
		for (const id of task.needs ?? []) {
			if (!tasks.has(id)) errors.push(`${task.id}: needs unknown task ${id}`);
			else if (task.done && !tasks.get(id).done) errors.push(`${task.id}: done before ${id}, which it needs`);
		}
	}

	const settled = new Set();
	const visit = (id, path) => {
		if (settled.has(id) || !tasks.has(id)) return;
		if (path.includes(id)) return void errors.push(`needs form a cycle: ${[...path, id].join(" -> ")}`);
		for (const need of tasks.get(id).needs ?? []) visit(need, [...path, id]);
		settled.add(id);
	};
	for (const id of tasks.keys()) visit(id, []);

	for (const exit of plan.exits) {
		const serving = plan.tasks.filter((task) => task.exits?.includes(exit.id));
		if (exit.met) {
			if (!exit.met.length) errors.push(`${exit.id}: met without evidence`);
			for (const evidence of exit.met)
				if (!evidence.startsWith("https://") && !exists(evidence)) errors.push(`${exit.id}: evidence ${evidence} does not exist`);
		} else if (exit.phase < plan.phase) errors.push(`${exit.id}: phase ${exit.phase} is over but this is not met`);
		else if (exit.phase === plan.phase && !serving.length) errors.push(`${exit.id}: no task brings it about`);
		else if (serving.length && serving.every((task) => task.done))
			errors.push(`${exit.id}: every task is done but it is not met; add evidence or the missing task`);
	}
	const current = plan.exits.filter((exit) => exit.phase === plan.phase);
	if (current.every((exit) => exit.met) && plan.exits.some((exit) => exit.phase > plan.phase))
		errors.push(`every exit of phase ${plan.phase} is met; raise "phase" so next offers the following one`);
	return errors;
}

/** The task ids in the scope of a Conventional Commit title. */
export function claimed(title) {
	return /^\w+\(([^)]+)\)!?: /.exec(title)?.[1].match(/\bP\d+-\d+\b/g) ?? [];
}

export function checkTitle(title, plan) {
	const type = /^(feat|fix|docs|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?!?: \S/.exec(title)?.[1];
	if (!type) return ["title must be a Conventional Commit, e.g. feat(P1-2): ..."];
	const ids = claimed(title);
	if (!ids.length && ["feat", "fix", "refactor", "perf", "revert"].includes(type)) return [`${type} must claim a task: ${type}(P1-2): ...`];
	return ids.filter((id) => !plan.tasks.some((task) => task.id === id)).map((id) => `${id} is not in docs/plan.json`);
}

/** Tasks up to the current phase that are not done, split by what stands in their way. */
export function nextTasks(plan, openTitles) {
	const done = new Set(plan.tasks.filter((task) => task.done).map((task) => task.id));
	const inFlight = new Set(openTitles.flatMap(claimed));
	const open = plan.tasks.filter((task) => task.phase <= plan.phase && !task.done && !inFlight.has(task.id));
	const unblocked = open.filter((task) => (task.needs ?? []).every((id) => done.has(id)));
	return {
		ready: unblocked.filter((task) => !task.owner),
		human: unblocked.filter((task) => task.owner),
		blocked: open.filter((task) => !unblocked.includes(task)),
	};
}

/** Set by Victor, drafts included: PRs side by side collide in the plan, and each merge sends the others round again. */
const OPEN_PRS = 2;

export function describeSlots(open) {
	return `open PRs: ${open} of ${OPEN_PRS} at most${open < OPEN_PRS ? "" : "  << open no other before one merges"}`;
}

const HOUR = 60 * 60 * 1000;
/** Set by Victor. Completion needs no number: check holds a phase open until its exits are met. */
const TARGETS = { hours: 24, quality: 0.9 };

/**
 * Efficiency, quality and completion, from the plan and the merged PRs alone. A task's time is all the time its PRs
 * were open, so more PRs never lower it; splitting tasks meets no exit; rushing them shows up as rework.
 */
export function measures(plan, prs, now) {
	const tasks = new Map();
	for (const pr of prs.filter((pr) => pr.merged_at).sort((a, b) => Date.parse(a.merged_at) - Date.parse(b.merged_at)))
		for (const id of claimed(pr.title)) {
			if (!plan.tasks.some((task) => task.id === id && task.done)) continue;
			const task = tasks.get(id) ?? { id, hours: 0 };
			if (tasks.has(id) && /^(fix|revert)\(/.test(pr.title)) task.reworked = true;
			else task.finished = Date.parse(pr.merged_at);
			task.hours += (Date.parse(pr.merged_at) - Date.parse(pr.created_at)) / HOUR;
			tasks.set(id, task);
		}
	const done = [...tasks.values()].sort((a, b) => a.finished - b.finished);
	const hours = done.filter((task) => task.finished > now - 7 * 24 * HOUR).map((task) => task.hours).sort((a, b) => a - b);
	const middle = hours.length >> 1;
	const recent = done.slice(-20);
	const due = plan.exits.filter((exit) => exit.phase <= plan.phase);
	return {
		finished: hours.length,
		medianHours: hours.length % 2 ? hours[middle] : (hours[middle - 1] + hours[middle]) / 2,
		sample: recent.length,
		reworked: recent.filter((task) => task.reworked).map((task) => task.id),
		met: due.filter((exit) => exit.met).length,
		due: due.length,
		allMet: plan.exits.filter((exit) => exit.met).length,
		all: plan.exits.length,
		phase: plan.phase,
	};
}

export function describeMeasures(m) {
	const percent = (part, whole) => `${Math.round((100 * part) / whole)}% (${part}/${whole})`;
	const miss = (missed) => (missed ? "  << misses target" : "");
	const right = m.sample - m.reworked.length;
	return [
		m.finished
			? `  efficiency  median ${m.medianHours.toFixed(1)}h in PRs per task, ${m.finished} tasks finished in 7 days (target <= ${TARGETS.hours}h)${miss(m.medianHours > TARGETS.hours)}`
			: "  efficiency  no sample: no task finished in 7 days",
		m.sample
			? `  quality     ${percent(right, m.sample)} of the latest finished tasks needed no later fix (target >= ${100 * TARGETS.quality}%)${m.reworked.length ? ` reworked: ${m.reworked.join(", ")}` : ""}${miss(right / m.sample < TARGETS.quality)}`
			: "  quality     no sample: no task finished",
		`  completion  ${percent(m.met, m.due)} of exits due by phase ${m.phase} are met, ${m.allMet}/${m.all} overall (target 100% to leave the phase)`,
	];
}

/** An open PR is in no measure until it merges, so the slowest ones are flagged here. */
export function describeOpen(pr, now) {
	const hours = (now - Date.parse(pr.created_at)) / HOUR;
	return `  ${pr.title} ${pr.html_url} (open ${hours.toFixed(1)}h)${hours > TARGETS.hours ? "  << misses target" : ""}`;
}

/** Our own comments. The repository is public, so only its members' count, and the external seat cannot stand in for us. */
function ours(comments, externalReviewer) {
	return comments.filter(
		(comment) => comment.user.login !== externalReviewer && ["OWNER", "MEMBER", "COLLABORATOR"].includes(comment.author_association),
	);
}

/** Our own review: every verdict line, oldest first, for which head, and when it was given. */
function verdicts(comments) {
	return comments.flatMap((comment) =>
		[...comment.body.matchAll(/^`?REVIEW (pass|fail) ([0-9a-f]{40})`?\s*$/gm)].map(([, result, sha]) => ({ result, sha, at: Date.parse(comment.created_at) })),
	);
}

const PLAN = "docs/plan.json";

/**
 * Has nothing but `main` come into the PR since `reviewed`? What both sides changed together is for CI to judge. By
 * hand such a merge may settle a conflict in the plan alone, and only so that the PR changes there what it did before.
 */
export function onlyCaughtUp(reviewed, head, main, cwd) {
	const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] }).trim();
	const lines = (text) => text.split("\n").filter(Boolean);
	try {
		git("merge-base", "--is-ancestor", reviewed, head);
	} catch {
		return false;
	}
	const byHand = lines(git("rev-list", "--parents", `${reviewed}..${head}`, "--not", main)).flatMap((line) => {
		const [commit, ...parents] = line.split(" ");
		// Git compares only a merge of two with what it would have made of it. Not by --name-only: that leaves out a
		// conflict that was settled by keeping the file which git had left in place.
		return parents.length === 2 ? lines(git("show", "--remerge-diff", "--format=", commit)).filter((text) => text.startsWith("diff --git ")) : ["a commit of its own"];
	});
	const planned = (at) => lines(git("diff", "-U0", `${main}...${at}`, "--", PLAN)).filter((line) => /^[-+]/.test(line)).join("\n");
	return byHand.every((change) => change === `diff --git a/${PLAN} b/${PLAN}`) && planned(reviewed) === planned(head);
}

const EXTERNAL_WAIT = 2 * 60 * 60 * 1000;

/**
 * The external seat gives opinions and decides nothing: whether it approves is not asked. What must hold is that it had
 * time to speak, and that everything it said was answered.
 */
export function externalReasons({ reviews, comments, reviewedAt, now, externalReviewer }) {
	const opinions = reviews.filter((review) => review.user?.login === externalReviewer);
	if (!opinions.length && now < reviewedAt + EXTERNAL_WAIT)
		return [`waiting for ${externalReviewer} until ${new Date(reviewedAt + EXTERNAL_WAIT).toISOString()}`];
	const answered = new Set(comments.flatMap((comment) => [...comment.body.matchAll(/^`?EXTERNAL (\d+) answered`?\s*$/gm)].map((match) => match[1])));
	return opinions.filter((review) => !answered.has(String(review.id))).map((review) => `${externalReviewer}: review ${review.id} is not answered`);
}

export function gate({ pr, checks, behind, comments: all, reviews, externalReviewer, now, caughtUp }) {
	const comments = ours(all, externalReviewer);
	const reasons = [];
	if (pr.state !== "open") reasons.push(`PR is ${pr.state}`);
	if (pr.draft) reasons.push("PR is a draft");
	if (behind > 0) reasons.push(`${behind} commits behind ${pr.base.ref}`);
	if (!checks.length) reasons.push("no CI run on this head");
	// Editing a title reruns CI on the same head and leaves the superseded run behind: the newest run of a name counts.
	const latest = new Map([...checks].sort((a, b) => a.id - b.id).map((check) => [check.name, check]));
	for (const check of latest.values())
		if (!["success", "skipped", "neutral"].includes(check.conclusion)) reasons.push(`CI ${check.name}: ${check.conclusion ?? check.status}`);
	const given = verdicts(comments);
	const newest = given.at(-1);
	const review = given.findLast(({ sha }) => sha === pr.head.sha) ?? (newest?.result === "pass" && caughtUp(newest.sha) ? newest : undefined);
	if (review?.result !== "pass") reasons.push(review ? "review failed" : `no review verdict for ${pr.head.sha}`);
	reasons.push(...externalReasons({ reviews, comments, reviewedAt: review?.result === "pass" ? review.at : undefined, now, externalReviewer }));
	return reasons;
}

/** The gate's last line. Our own review starts at "review": nothing else is left to do on this head first. */
export function outcome(reasons) {
	if (!reasons.length) return "ok";
	return reasons.every((reason) => /^(no review verdict|review failed)/.test(reason)) ? "review" : "fail";
}

function api(path) {
	return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 1 << 26 }));
}

function pages(path, query = "") {
	const all = [];
	for (let page = 1; ; page++) {
		const items = api(`${path}?${query}per_page=100&page=${page}`);
		all.push(...items);
		if (items.length < 100) return all;
	}
}

function fail(errors) {
	for (const error of errors) console.error(error);
	if (errors.length) process.exitCode = 1;
	return errors.length > 0;
}

function main([command, ...args]) {
	const plan = JSON.parse(readFileSync(new URL("docs/plan.json", root), "utf8"));
	if (command === "check") {
		if (!fail(checkPlan(plan, (path) => existsSync(new URL(path, root))))) console.log("plan ok");
	} else if (command === "title") {
		if (!fail(checkTitle(args[0] ?? "", plan))) console.log("title ok");
	} else if (command === "next") {
		const all = pages(`repos/${plan.repo}/pulls`, "state=all&");
		const prs = all.filter((pr) => pr.state === "open" && claimed(pr.title).length);
		// Where the external seat puts what it found after a merge, or outside any PR.
		const opinions = api(`repos/${plan.repo}/issues?creator=${plan.externalReviewer}&per_page=100`).filter((issue) => !issue.pull_request);
		const { ready, human, blocked } = nextTasks(plan, prs.map((pr) => pr.title));
		const line = (task) => `  ${task.id} ${task.what}`;
		console.log([`phase ${plan.phase}`, ...describeMeasures(measures(plan, all, Date.now()))].join("\n"));
		console.log(describeSlots(all.filter((pr) => pr.state === "open").length));
		console.log(["in flight:", ...prs.map((pr) => describeOpen(pr, Date.now()))].join("\n"));
		console.log(["external opinions to answer first:", ...opinions.map((issue) => `  ${issue.title} ${issue.html_url}`)].join("\n"));
		console.log(["ready:", ...ready.map(line)].join("\n"));
		console.log(["waiting on a person:", ...human.map((task) => `${line(task)} (${task.owner})`)].join("\n"));
		console.log(["blocked:", ...blocked.map((task) => `${line(task)} (needs ${task.needs.join(", ")})`)].join("\n"));
	} else if (command === "gate" && /^\d+$/.test(args[0] ?? "")) {
		const repo = plan.repo;
		const pr = api(`repos/${repo}/pulls/${args[0]}`);
		const reasons = gate({
			pr,
			checks: api(`repos/${repo}/commits/${pr.head.sha}/check-runs?per_page=100`).check_runs,
			behind: api(`repos/${repo}/compare/${pr.base.ref}...${pr.head.sha}`).behind_by,
			comments: pages(`repos/${repo}/issues/${args[0]}/comments`),
			reviews: pages(`repos/${repo}/pulls/${args[0]}/reviews`),
			externalReviewer: plan.externalReviewer,
			now: Date.now(),
			caughtUp: (reviewed) => {
				execFileSync("git", ["fetch", "-q", "origin", pr.base.ref, pr.head.sha], { cwd: root });
				const still = onlyCaughtUp(reviewed, pr.head.sha, `origin/${pr.base.ref}`, root);
				if (still) console.log(`REVIEW pass ${reviewed} still counts: only ${pr.base.ref} was merged in since`);
				return still;
			},
		});
		for (const reason of reasons) console.log(reason);
		console.log(`RESULT ${outcome(reasons)}`);
		if (reasons.length) process.exitCode = 1;
	} else {
		console.error("usage: loop.mjs check | next | title <title> | gate <pr>");
		process.exitCode = 2;
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
