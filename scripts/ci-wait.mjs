// Waits for CI on a PR and prints one line saying how it ended, so the session that ran it in the background (ship)
// is told when CI passes or fails. It only reads GitHub: it never fixes, pushes or merges.
//
//   node ci-wait.mjs <pr>
//
// It first waits (up to 5 minutes) for the PR to show this checkout's HEAD as its head, so the checks it reads are
// those of the commit just pushed, then polls `gh pr checks` until they pass or fail, the PR is merged or closed, or
// 3 hours pass. Inside an epic-auto run (RUNWAY_EPIC_AUTO set) it returns at once: the runner watches CI itself.
// RUNWAY_GH_BIN replaces gh with `node <file>` and RUNWAY_CI_POLL_MS the poll interval (tests).
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { RUN_ENV, checksState, lastLines } from "./epic-auto-lib.mjs";

const POLL_MS = Number(process.env.RUNWAY_CI_POLL_MS) > 0 ? Number(process.env.RUNWAY_CI_POLL_MS) : 30_000;
const HEAD_WAIT_MS = 5 * 60_000;
const NONE_WAIT_MS = 5 * 60_000;
const MAX_WAIT_MS = 3 * 60 * 60_000;
const MAX_ERRORS = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(program, args) {
	const r = spawnSync(program, args, { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
	return { code: r.error ? -1 : r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.error?.message ?? "").trim() };
}

const ghCommand = process.env.RUNWAY_GH_BIN ? [process.execPath, process.env.RUNWAY_GH_BIN] : ["gh"];
const gh = (args) => run(ghCommand[0], [...ghCommand.slice(1), ...args]);

function prState(pr) {
	const r = gh(["pr", "view", String(pr), "--json", "state,headRefOid"]);
	try {
		return r.code === 0 ? JSON.parse(r.out) : undefined;
	} catch {
		return undefined;
	}
}

// The checks that failed, one per line, from `gh pr checks` output.
export const failedChecks = (out) =>
	String(out ?? "")
		.split(/\r?\n/)
		.filter((line) => /\tfail(ed|ure)?\t/i.test(line))
		.map((line) => line.split("\t")[0]);

async function main(pr) {
	if (!/^\d+$/.test(pr ?? "")) {
		console.error("Usage: node ci-wait.mjs <pr number>");
		process.exit(2);
	}
	if (process.env[RUN_ENV]) return `epic-auto run: its runner watches CI on PR #${pr}, so ci-wait did nothing.`;
	const local = run("git", ["rev-parse", "HEAD"]).out;
	const started = Date.now();
	let errors = 0;
	let noneSince;
	for (;;) {
		const elapsed = Date.now() - started;
		if (elapsed > MAX_WAIT_MS) return `CI on PR #${pr} is still pending after 3 hours (a check stuck in a queue?).`;
		const view = prState(pr);
		if (view?.state === "MERGED") return `PR #${pr} was merged.`;
		if (view?.state === "CLOSED") return `PR #${pr} was closed.`;
		// Until GitHub shows the pushed commit, the checks it reports are the previous commit's.
		if (view && local && view.headRefOid !== local && elapsed < HEAD_WAIT_MS) {
			await sleep(POLL_MS);
			continue;
		}
		const r = gh(["pr", "checks", String(pr)]);
		const state = checksState(r);
		if (state === "pass") return `CI passed on PR #${pr}.`;
		if (state === "fail") return `CI failed on PR #${pr}: ${failedChecks(r.out).join(", ") || "see gh pr checks"}.`;
		if (state === "none") {
			noneSince ??= Date.now();
			if (Date.now() - noneSince >= NONE_WAIT_MS) return `No CI checks reported on PR #${pr} after 5 minutes.`;
		} else noneSince = undefined;
		if (state === "error") {
			if (++errors >= MAX_ERRORS) return `Cannot read CI on PR #${pr}: ${lastLines(`${r.err}\n${r.out}`.trim(), 3)}`;
		} else errors = 0;
		await sleep(POLL_MS);
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) console.log(await main(process.argv[2]));
