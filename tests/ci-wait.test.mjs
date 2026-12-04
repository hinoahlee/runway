import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { failedChecks } from "../scripts/ci-wait.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/ci-wait.mjs", import.meta.url));
const HEAD = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

// Runs ci-wait against a fake gh. views: the `gh pr view` replies in turn (the last repeats); checks likewise, each
// { code, out, err }.
// staleViews: while fewer than this many views were read, checks report the old head's failure.
function ciWait({ views, checks, staleViews = 0, env = {} }) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ci-wait-"));
	try {
		const fake = path.join(dir, "gh.mjs");
		writeFileSync(
			fake,
			`import fs from "node:fs";
const data = ${JSON.stringify({ views, checks, staleViews })};
const kind = process.argv[3] === "view" ? "views" : "checks";
const read = (k) => { const f = ${JSON.stringify(path.join(dir, "n-"))} + k; return fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0; };
const counter = ${JSON.stringify(path.join(dir, "n-"))} + kind;
const n = read(kind);
if (kind === "checks" && read("views") < data.staleViews) { process.stdout.write("verify\tfail\t1m\tu"); process.exit(1); }
fs.writeFileSync(counter, String(n + 1));
const list = data[kind];
const r = list[Math.min(n, list.length - 1)];
if (kind === "views") process.stdout.write(JSON.stringify(r));
else { process.stdout.write(r.out ?? ""); process.stderr.write(r.err ?? ""); process.exit(r.code); }`,
		);
		const r = spawnSync(process.execPath, [SCRIPT, "12"], {
			encoding: "utf8",
			env: { ...process.env, RUNWAY_EPIC_AUTO: "", RUNWAY_GH_BIN: fake, RUNWAY_CI_POLL_MS: "5", ...env },
		});
		return r.stdout.trim();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const open = (sha = HEAD) => ({ state: "OPEN", headRefOid: sha });
const pending = { code: 8, out: "verify\tpending\t0\thttps://x" };

describe("ci-wait", () => {
	test("reports a pass once pending checks finish", () => {
		assert.equal(
			ciWait({ views: [open()], checks: [pending, pending, { code: 0, out: "verify\tpass\t2m\thttps://x" }] }),
			"CI passed on PR #12.",
		);
	});

	test("reports a failure with the failed checks' names", () => {
		const out = "verify\tfail\t2m\thttps://x\ne2e\tpass\t9m\thttps://x\nlint\tfail\t1m\thttps://x";
		assert.equal(ciWait({ views: [open()], checks: [pending, { code: 1, out }] }), "CI failed on PR #12: verify, lint.");
	});

	test("does not read checks until the PR shows the pushed commit", () => {
		// The old head's checks failed; once the pushed commit shows up, its checks pass.
		const r = ciWait({
			views: [open("0000000"), open("0000000"), open()],
			checks: [{ code: 0, out: "verify\tpass\t2m\thttps://x" }],
		});
		assert.equal(r, "CI passed on PR #12.");
	});

	test("stops when the PR is merged or closed", () => {
		assert.equal(ciWait({ views: [open(), { state: "MERGED", headRefOid: HEAD }], checks: [pending] }), "PR #12 was merged.");
		assert.equal(ciWait({ views: [{ state: "CLOSED", headRefOid: HEAD }], checks: [pending] }), "PR #12 was closed.");
	});

	test("gives up after repeated gh errors", () => {
		assert.match(ciWait({ views: [open()], checks: [{ code: 1, err: "HTTP 502" }] }), /^Cannot read CI on PR #12: HTTP 502/);
	});

	test("does nothing inside an epic-auto run, whose runner watches CI", () => {
		assert.match(ciWait({ views: [open()], checks: [pending], env: { RUNWAY_EPIC_AUTO: "x" } }), /^epic-auto run/);
	});

	test("failedChecks lists only failed checks", () => {
		assert.deepEqual(failedChecks("a\tpass\t1m\tu\nb\tfail\t1m\tu\nc\tpending\t0\tu"), ["b"]);
	});
});
