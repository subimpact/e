// Self-test for scripts/e-verify-lib.mjs. Hermetic: no network, no build, no test.sh.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	analyseUnit,
	budgetNotRunMessage,
	buildReport,
	buildTestSummary,
	capEffDacCleared,
	compareFailures,
	DEFAULT_BUDGET_SECONDS,
	discoverUnits,
	findGitOperation,
	findOnPath,
	KNOWN_CLASSES,
	KNOWN_SCHEMA,
	mergeRerun,
	parseBudgetSeconds,
	parseCliArgs,
	parseNodeDot,
	rerunAllowed,
	stripAnsi,
	unitTimeout,
	validateKnownFailures,
	wrapForCapDrop,
	writeReportAtomic,
} from "./e-verify-lib.mjs";

const ESC = "\u001b";
const ROOT = "/repo";

function makeUnit(name, kind) {
	return { name, dir: `${ROOT}/${name}`, kind };
}

const failHeader = (file, ...names) =>
	`${ESC}[41m${ESC}[1m FAIL ${ESC}[22m${ESC}[49m ${file}${names.map((n) => `${ESC}[2m > ${ESC}[22m${n}`).join("")}`;
const banner = (title) =>
	`${ESC}[31m⎯⎯⎯⎯⎯⎯⎯${ESC}[39m${ESC}[1m${ESC}[41m ${title} ${ESC}[49m${ESC}[22m${ESC}[31m⎯⎯⎯⎯⎯⎯⎯${ESC}[39m`;
const countLine = (label, body) => `${ESC}[2m ${label} ${ESC}[22m ${body}`;
const testsLine = (body) => countLine("     Tests", body);
const filesLine = (body) => countLine("Test Files", body);

const FAILED_TESTS_OUTPUT = [
	`${ESC}[1m${ESC}[30m${ESC}[46m RUN ${ESC}[49m${ESC}[39m${ESC}[22m v4.1.11 /repo/packages/coding-agent`,
	`${ESC}[32m·${ESC}[39m${ESC}[32m·${ESC}[39m${ESC}[31mx${ESC}[39m${ESC}[32m·${ESC}[39m`,
	"",
	banner("Failed Tests 2"),
	"",
	failHeader("test/tools.test.ts", "Coding Agent Tools", "edit tool", "should include EACCES for read-only files"),
	`${ESC}[31m${ESC}[1mAssertionError${ESC}[22m: expected 1 to be 2${ESC}[39m`,
	"",
	`${ESC}[31m${ESC}[2m⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯${ESC}[22m${ESC}[39m`,
	"",
	`${failHeader("test/tools.test.ts", "Coding Agent Tools", "write tool", "retries a flaky write")} (retry x2) 120ms`,
	`${ESC}[31m${ESC}[1mError${ESC}[22m: boom${ESC}[39m`,
	"",
	`${ESC}[31m${ESC}[2m⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯${ESC}[22m${ESC}[39m`,
	"",
	filesLine(
		`${ESC}[1m${ESC}[31m1 failed${ESC}[39m${ESC}[22m${ESC}[2m | ${ESC}[22m${ESC}[1m${ESC}[32m3 passed${ESC}[39m${ESC}[22m (4)`,
	),
	testsLine(
		`${ESC}[1m${ESC}[31m2 failed${ESC}[39m${ESC}[22m${ESC}[2m | ${ESC}[22m${ESC}[1m${ESC}[32m10 passed${ESC}[39m${ESC}[22m${ESC}[2m | ${ESC}[22m${ESC}[33m1 skipped${ESC}[39m (13)`,
	),
	`${ESC}[2m   Duration ${ESC}[22m 186.82s${ESC}[2m (transform 54.47s, setup 0ms)${ESC}[22m`,
	"",
].join("\n");

describe("stripAnsi", () => {
	it("removes colour codes and keeps text", () => {
		assert.equal(stripAnsi(`${ESC}[31mred${ESC}[39m plain`), "red plain");
	});
});

describe("vitest parsing", () => {
	it("turns FAIL lines with ANSI, retry suffix and durations into stable ids", () => {
		const result = analyseUnit(makeUnit("packages/coding-agent", "vitest"), {
			exit: 1,
			output: FAILED_TESTS_OUTPUT,
		});
		assert.deepEqual(
			[...result.failedIds].sort(),
			[
				"packages/coding-agent/test/tools.test.ts > Coding Agent Tools > edit tool > should include EACCES for read-only files",
				"packages/coding-agent/test/tools.test.ts > Coding Agent Tools > write tool > retries a flaky write",
			].sort(),
		);
		assert.equal(result.passed, 10);
		assert.equal(result.failed, 2);
		assert.equal(result.exit, 1);
	});

	it("reports a clean run with its counts", () => {
		const output = [
			filesLine("77 passed (77)"),
			testsLine(`${ESC}[1m${ESC}[32m877 passed${ESC}[39m${ESC}[22m | ${ESC}[33m1 skipped${ESC}[39m (878)`),
		].join("\n");
		const result = analyseUnit(makeUnit("packages/agent", "vitest"), { exit: 0, output });
		assert.deepEqual(result.failedIds, []);
		assert.equal(result.passed, 877);
		assert.equal(result.failed, 0);
	});

	it("counts a suite that failed to load as a new suite error", () => {
		const output = [
			banner("Failed Suites 1"),
			"",
			`${ESC}[41m${ESC}[1m FAIL ${ESC}[22m${ESC}[49m test/broken.test.ts${ESC}[2m [ test/broken.test.ts ]${ESC}[22m`,
			`${ESC}[31m${ESC}[1mError${ESC}[22m: Failed to resolve import "./nope.js" from "test/broken.test.ts".${ESC}[39m`,
			"",
			filesLine("1 failed | 2 passed (3)"),
			testsLine("5 passed (5)"),
		].join("\n");
		const result = analyseUnit(makeUnit("packages/server", "vitest"), { exit: 1, output });
		assert.equal(result.failedIds.length, 1);
		assert.match(
			result.failedIds[0],
			/^packages\/server\/test\/broken\.test\.ts > \(suite error: Error: Failed to resolve import/,
		);
		assert.equal(result.passed, 5);
		assert.equal(result.failed, 1);
	});

	it("fails closed when a workspace parses zero tests", () => {
		const noFiles = analyseUnit(makeUnit("packages/x", "vitest"), {
			exit: 1,
			output: "No test files found, exiting with code 1\n",
		});
		assert.equal(noFiles.failedIds.length, 1);
		assert.match(noFiles.failedIds[0], /^packages\/x > \(suite error: /);
		const silentPass = analyseUnit(makeUnit("packages/x", "vitest"), { exit: 0, output: "all good\n" });
		assert.equal(silentPass.failedIds.length, 1);
		assert.match(silentPass.failedIds[0], /^packages\/x > \(suite error: no tests parsed/);
	});

	it("fails closed when the exit is non-zero and no failed test was parsed", () => {
		const result = analyseUnit(makeUnit("packages/x", "vitest"), { exit: 1, output: testsLine("3 passed (3)") });
		assert.equal(result.failedIds.length, 1);
		assert.match(result.failedIds[0], /^packages\/x > \(suite error: exit 1 with no parsed failed test/);
		assert.equal(result.passed, 3);
	});

	it("fails closed when FAIL lines and the Tests count disagree", () => {
		const output = [
			banner("Failed Tests 1"),
			failHeader("test/a.test.ts", "suite", "one"),
			filesLine("1 failed (1)"),
			testsLine("2 failed | 3 passed (5)"),
		].join("\n");
		const result = analyseUnit(makeUnit("packages/x", "vitest"), { exit: 1, output });
		assert.ok(result.failedIds.includes("packages/x/test/a.test.ts > suite > one"));
		assert.ok(result.failedIds.some((id) => id.startsWith("packages/x > (suite error: parsed 1 of 2 failed")));
	});

	it("counts unhandled errors as a suite error even with a green Tests line", () => {
		const output = [
			banner("Unhandled Errors"),
			"Vitest caught 1 unhandled error during the test run.",
			testsLine("4 passed (4)"),
			"     Errors  1 error",
		].join("\n");
		const result = analyseUnit(makeUnit("packages/x", "vitest"), { exit: 1, output });
		assert.ok(result.failedIds.some((id) => id.startsWith("packages/x > (suite error: 1 unhandled error")));
	});

	it("reports a timeout and a spawn error as suite errors", () => {
		const timeout = analyseUnit(makeUnit("packages/x", "vitest"), { exit: null, timedOut: true, output: "" });
		assert.match(timeout.failedIds[0], /^packages\/x > \(suite error: timed out/);
		const spawn = analyseUnit(makeUnit("packages/x", "vitest"), {
			exit: null,
			spawnError: "spawn npm ENOENT",
			output: "",
		});
		assert.match(spawn.failedIds[0], /^packages\/x > \(suite error: spawn npm ENOENT/);
	});

	it("treats an unknown test runner as a suite error", () => {
		const result = analyseUnit(makeUnit("packages/j", "unknown"), { exit: 0, output: "ok\n" });
		assert.match(result.failedIds[0], /^packages\/j > \(suite error: unsupported test runner/);
	});
});

const DOT_FAILURE_OUTPUT = [
	"....................",
	".XXX.X",
	"",
	"Failed tests:",
	"",
	"✖ fails here (1.187736ms)",
	"  AssertionError [ERR_ASSERTION]: 1 == 2",
	"      at TestContext.<anonymous> (file:///repo/packages/tui/test/a.test.ts:5:37)",
	"✖ suite one (3.927838ms)",
	"  '1 subtest failed'",
	"✖ top level fail > with arrow (0.485284ms)",
	"  Error: boom",
	"✖ b.test.ts (66.561384ms)",
	"  'test failed'",
	"",
].join("\n");

const JUNIT_XML = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testsuite name="Widget" time="0.003" disabled="0" errors="0" tests="2" failures="1" skipped="0">
		<testcase name="renders" time="0.0008" classname="Widget" file="/repo/packages/tui/test/widget.test.ts"/>
		<testcase name="breaks &lt;tag&gt; &amp; more" time="0.001" classname="Widget" file="/repo/packages/tui/test/widget.test.ts" failure="x">
			<failure type="testCodeFailure" message="x">
Error [ERR_TEST_FAILURE]: x
    at TestContext.&lt;anonymous&gt; (file:///repo/packages/tui/test/widget.test.ts:5:37)
			</failure>
		</testcase>
	</testsuite>
	<testcase name="loose" time="0.0002" classname="test" file="/repo/packages/tui/test/loose.test.ts"/>
	<testcase name="keeps &quot;\u001bP>&quot; intact" time="0.0003" classname="test" file="/repo/packages/tui/test/loose.test.ts"/>
	<testcase name="napping" time="0.0002" classname="test" file="/repo/packages/tui/test/loose.test.ts">
		<skipped type="skipped" message="true"/>
	</testcase>
	<testcase name="broken.test.ts" time="0.07" classname="test" file="/repo/packages/tui/test/broken.test.ts" failure="test failed">
		<failure type="testCodeFailure" message="test failed">
[Error: test failed] { code: 'ERR_TEST_FAILURE' }
		</failure>
	</testcase>
	<!-- tests 6 -->
	<!-- suites 1 -->
	<!-- pass 3 -->
	<!-- fail 2 -->
	<!-- cancelled 0 -->
	<!-- skipped 1 -->
	<!-- todo 0 -->
</testsuites>
`;

describe("node:test parsing (tui)", () => {
	it("reads failures from the dot reporter when no junit report exists", () => {
		const parsed = parseNodeDot(DOT_FAILURE_OUTPUT);
		assert.equal(parsed.passed, 22);
		assert.equal(parsed.failedMarks, 4);
		assert.deepEqual(parsed.failedNames, ["fails here", "top level fail > with arrow", "b.test.ts"]);
		const result = analyseUnit(makeUnit("packages/tui", "node"), {
			exit: 1,
			output: DOT_FAILURE_OUTPUT,
			junitXml: null,
		});
		assert.deepEqual(
			[...result.failedIds].sort(),
			[
				"packages/tui/(file unknown) > b.test.ts",
				"packages/tui/(file unknown) > fails here",
				"packages/tui/(file unknown) > top level fail > with arrow",
			].sort(),
		);
		assert.equal(result.failed, 3);
	});

	it("reads ids, counts and file errors from the junit report", () => {
		const result = analyseUnit(makeUnit("packages/tui", "node"), {
			exit: 1,
			output: DOT_FAILURE_OUTPUT,
			junitXml: JUNIT_XML,
		});
		assert.deepEqual(
			[...result.failedIds].sort(),
			[
				"packages/tui/test/broken.test.ts > (suite error: test failed)",
				"packages/tui/test/widget.test.ts > Widget > breaks <tag> & more",
			].sort(),
		);
		assert.equal(result.passed, 3);
		assert.equal(result.failed, 2);
	});

	it("fails closed when the junit fail count differs from the parsed failures", () => {
		const xml = JUNIT_XML.replace("<!-- fail 2 -->", "<!-- fail 3 -->");
		const result = analyseUnit(makeUnit("packages/tui", "node"), { exit: 1, output: "", junitXml: xml });
		assert.ok(
			result.failedIds.some((id) => id.startsWith("packages/tui > (suite error: junit reports 3 failed, parsed 2")),
		);
	});

	it("passes a green dot run and fails closed on a silent one", () => {
		const green = analyseUnit(makeUnit("packages/tui", "node"), { exit: 0, output: "....\n..\n", junitXml: null });
		assert.deepEqual(green.failedIds, []);
		assert.equal(green.passed, 6);
		const silent = analyseUnit(makeUnit("packages/tui", "node"), { exit: 0, output: "", junitXml: null });
		assert.match(silent.failedIds[0], /^packages\/tui > \(suite error: no tests parsed/);
	});

	it("fails closed when a junit report has no test case", () => {
		const xml = "<?xml version='1.0'?><testsuites>\n<!-- tests 0 -->\n<!-- fail 0 -->\n</testsuites>";
		const result = analyseUnit(makeUnit("packages/tui", "node"), { exit: 0, output: "", junitXml: xml });
		assert.match(result.failedIds[0], /^packages\/tui > \(suite error: no tests parsed/);
	});
});

describe("known failures file", () => {
	const entry = (id, extra = {}) => ({
		id,
		class: "catalog-drift",
		reason: "model left the catalog",
		since: "2026-12-15",
		...extra,
	});
	const file = (entries, extra = {}) => ({ schema: KNOWN_SCHEMA, entries, ...extra });

	it("lists exactly the two classes", () => {
		assert.deepEqual([...KNOWN_CLASSES].sort(), ["catalog-drift", "env"]);
	});

	it("rejects the removed root-eacces class", () => {
		const result = validateKnownFailures(file([entry("a", { class: "root-eacces" })]));
		assert.equal(result.ok, false);
		assert.match(result.errors.join("\n"), /unknown class "root-eacces"/);
	});

	it("accepts a valid file", () => {
		const result = validateKnownFailures(file([entry("a > b"), entry("a > c", { class: "env" })]));
		assert.equal(result.ok, true);
		assert.deepEqual(result.errors, []);
		assert.equal(result.entries.length, 2);
	});

	it("rejects duplicate ids", () => {
		const result = validateKnownFailures(file([entry("a > b"), entry("a > b")]));
		assert.equal(result.ok, false);
		assert.match(result.errors.join("\n"), /duplicate id/);
	});

	it("rejects an unknown class, an empty reason, a wrong schema and bad shapes", () => {
		assert.match(validateKnownFailures(file([entry("a", { class: "flaky" })])).errors.join("\n"), /unknown class/);
		assert.match(validateKnownFailures(file([entry("a", { reason: "  " })])).errors.join("\n"), /reason/);
		assert.match(validateKnownFailures(file([entry("a", { since: "yesterday" })])).errors.join("\n"), /since/);
		assert.match(validateKnownFailures(file([], { schema: "v0" })).errors.join("\n"), /schema/);
		assert.equal(validateKnownFailures({ schema: KNOWN_SCHEMA, entries: "no" }).ok, false);
		assert.equal(validateKnownFailures(null).ok, false);
		assert.equal(validateKnownFailures(file([entry("")])).ok, false);
		assert.equal(validateKnownFailures(file(["text"])).ok, false);
	});
});

describe("compareFailures", () => {
	const entries = [
		{ id: "packages/a/t.ts > one" },
		{ id: "packages/a/t.ts > two" },
		{ id: "packages/b/t.ts > three" },
	];

	it("splits known, new and fixed ids", () => {
		const result = compareFailures({
			failedIds: ["packages/a/t.ts > one", "packages/a/t.ts > brand new"],
			entries,
			completedPrefixes: ["packages/a/", "packages/b/"],
		});
		assert.deepEqual(result.newIds, ["packages/a/t.ts > brand new"]);
		assert.deepEqual(result.knownFailedIds, ["packages/a/t.ts > one"]);
		assert.deepEqual(result.known, {
			listed: 3,
			failed: 1,
			fixed: ["packages/a/t.ts > two", "packages/b/t.ts > three"],
			new: ["packages/a/t.ts > brand new"],
		});
	});

	it("does not call an entry fixed when its workspace did not finish cleanly", () => {
		const result = compareFailures({
			failedIds: [],
			entries,
			completedPrefixes: ["packages/a/"],
		});
		assert.deepEqual(result.known.fixed, ["packages/a/t.ts > one", "packages/a/t.ts > two"]);
	});

	it("deduplicates failed ids", () => {
		const result = compareFailures({ failedIds: ["x", "x"], entries: [], completedPrefixes: [] });
		assert.deepEqual(result.newIds, ["x"]);
	});
});

describe("report", () => {
	it("keeps the exact test summary form without a flaky id", () => {
		assert.equal(
			buildTestSummary({ passed: 2512, failed: 14, known: 14, newCount: 0 }),
			"2512 passed, 14 failed (14 known, 0 new)",
		);
		assert.equal(
			buildTestSummary({ passed: 2512, failed: 14, known: 14, newCount: 0, flaky: 0 }),
			"2512 passed, 14 failed (14 known, 0 new)",
		);
	});

	it("adds the flaky count to the summary only when a flaky id exists", () => {
		assert.equal(
			buildTestSummary({ passed: 7454, failed: 4, known: 3, newCount: 1, flaky: 2 }),
			"7454 passed, 4 failed (3 known, 1 new, 2 flaky)",
		);
	});

	it("keeps the summary inside the hub limits (regex, 120 characters, allowed characters)", () => {
		const summary = buildTestSummary({ passed: 123456, failed: 120, known: 3, newCount: 117, flaky: 12 });
		assert.ok(summary.length <= 120);
		assert.match(summary, /^[A-Za-z0-9 ./:,()%=+-]+$/);
		assert.match(summary, /(\d+) passed,\s*(\d+) failed/);
	});

	it("caps known.new at 50 but keeps the full count in the summary", () => {
		const newIds = Array.from({ length: 60 }, (_, i) => `id ${i}`);
		const report = buildReport({
			commit: "a".repeat(40),
			startedAt: "2026-12-15T05:00:00.123Z",
			skipBuild: false,
			steps: [
				{
					name: "test",
					ok: false,
					seconds: 1,
					summary: buildTestSummary({ passed: 1, failed: 60, known: 0, newCount: 60 }),
				},
			],
			known: { listed: 2, failed: 0, fixed: [], new: newIds },
			workspaces: [{ name: "packages/ai", passed: 0, failed: 0, exit: 0 }],
		});
		assert.equal(report.known.new.length, 50);
		assert.equal(report.steps[0].summary, "1 passed, 60 failed (0 known, 60 new)");
		assert.equal(report.mode, "full");
		assert.equal(report.commit.length, 40);
		assert.equal("build" in report, false);
		assert.deepEqual(Object.keys(report), [
			"commit",
			"startedAt",
			"mode",
			"steps",
			"known",
			"workspaces",
			"capDrop",
			"reruns",
		]);
		assert.equal(report.capDrop, null);
		assert.deepEqual(report.reruns, []);
		assert.deepEqual(report.known.flaky, []);
		assert.equal("rerunSkipped" in report, false);
	});

	it("reports capDrop, flaky ids (capped at 50), reruns and a skipped rerun", () => {
		const flaky = Array.from({ length: 60 }, (_, i) => `flaky ${i}`);
		const report = buildReport({
			commit: "a".repeat(40),
			startedAt: "2026-12-16T05:00:00.123Z",
			skipBuild: false,
			steps: [],
			known: { listed: 3, failed: 3, fixed: [], new: [], flaky },
			workspaces: [],
			capDrop: ["cap_dac_override", "cap_dac_read_search"],
			reruns: [{ name: "packages/a", exit: 0, passed: 10, failed: 0, seconds: 1.234 }],
			rerunSkipped: "time budget",
		});
		assert.deepEqual(report.capDrop, ["cap_dac_override", "cap_dac_read_search"]);
		assert.equal(report.known.flaky.length, 50);
		assert.deepEqual(report.reruns, [{ name: "packages/a", exit: 0, passed: 10, failed: 0, seconds: 1.2 }]);
		assert.equal(report.rerunSkipped, "time budget");
	});

	it("marks a skipped build and truncates long summaries", () => {
		const report = buildReport({
			commit: "b".repeat(40),
			startedAt: "2026-12-15T05:00:00.123Z",
			skipBuild: true,
			steps: [{ name: "preflight", ok: false, seconds: 0, summary: "x".repeat(500) }],
			known: { listed: 0, failed: 0, fixed: [], new: [] },
			workspaces: [],
		});
		assert.equal(report.build, "skipped");
		assert.ok(report.steps[0].summary.length < 200);
	});

	it("writes the report atomically and leaves no temp file", () => {
		const dir = mkdtempSync(join(tmpdir(), "e-verify-report-"));
		try {
			const target = join(dir, ".artifacts", "verify-report.json");
			writeReportAtomic(target, { commit: "c" });
			assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { commit: "c" });
			writeReportAtomic(target, { commit: "d" });
			assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { commit: "d" });
			assert.deepEqual(readdirSync(join(dir, ".artifacts")), ["verify-report.json"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

function git(cwd, ...args) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			HOME: cwd,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@example.invalid",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@example.invalid",
		},
	});
}

describe("git preflight", () => {
	it("finds no operation in a quiet repo and names each fake operation marker", () => {
		const dir = mkdtempSync(join(tmpdir(), "e-verify-git-"));
		try {
			git(dir, "init", "-q");
			git(dir, "commit", "-q", "--allow-empty", "-m", "one");
			assert.equal(findGitOperation(dir), null);
			writeFileSync(join(dir, ".git", "CHERRY_PICK_HEAD"), "0".repeat(40));
			assert.equal(findGitOperation(dir), "CHERRY_PICK_HEAD");
			rmSync(join(dir, ".git", "CHERRY_PICK_HEAD"));
			mkdirSync(join(dir, ".git", "rebase-merge"));
			assert.equal(findGitOperation(dir), "rebase-merge");
			rmSync(join(dir, ".git", "rebase-merge"), { recursive: true });
			for (const name of ["MERGE_HEAD", "REVERT_HEAD"]) {
				writeFileSync(join(dir, ".git", name), "0".repeat(40));
				assert.equal(findGitOperation(dir), name);
				rmSync(join(dir, ".git", name));
			}
			mkdirSync(join(dir, ".git", "sequencer"));
			assert.equal(findGitOperation(dir), "sequencer");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("resolves the marker path inside a linked worktree", () => {
		const dir = mkdtempSync(join(tmpdir(), "e-verify-wt-"));
		try {
			const main = join(dir, "main");
			const linked = join(dir, "linked");
			mkdirSync(main);
			git(main, "init", "-q");
			git(main, "commit", "-q", "--allow-empty", "-m", "one");
			git(main, "worktree", "add", "-q", "-b", "side", linked);
			assert.equal(findGitOperation(linked), null);
			const gitDir = git(linked, "rev-parse", "--absolute-git-dir").trim();
			writeFileSync(join(gitDir, "CHERRY_PICK_HEAD"), "0".repeat(40));
			assert.equal(findGitOperation(linked), "CHERRY_PICK_HEAD");
			assert.equal(findGitOperation(main), null);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("throws outside a git repository", () => {
		const dir = mkdtempSync(join(tmpdir(), "e-verify-nogit-"));
		try {
			assert.throws(() => findGitOperation(dir, { GIT_CEILING_DIRECTORIES: dir }));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("tool lookup", () => {
	it("finds an executable on PATH and skips plain files", () => {
		const dir = mkdtempSync(join(tmpdir(), "e-verify-path-"));
		try {
			writeFileSync(join(dir, "fdfind"), "#!/bin/sh\n");
			assert.equal(findOnPath(["fd", "fdfind"], dir), null);
			chmodSync(join(dir, "fdfind"), 0o755);
			assert.equal(findOnPath(["fd", "fdfind"], dir), join(dir, "fdfind"));
			assert.equal(findOnPath(["rg"], dir), null);
			assert.equal(findOnPath(["rg"], ""), null);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("unit discovery", () => {
	it("returns the scripts unit plus every workspace with a test script", () => {
		const dir = mkdtempSync(join(tmpdir(), "e-verify-ws-"));
		try {
			const pkg = (path, data) => {
				mkdirSync(join(dir, path), { recursive: true });
				writeFileSync(join(dir, path, "package.json"), JSON.stringify(data));
			};
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({
					workspaces: ["packages/*", "packages/sb/*", "packages/ex/one"],
					scripts: { "test:scripts": "node --test scripts/*.test.mjs" },
				}),
			);
			pkg("packages/b", { scripts: { test: "vitest --run" } });
			pkg("packages/a", { scripts: { test: "vitest run --config x.ts" } });
			pkg("packages/none", { scripts: { build: "tsc" } });
			pkg("packages/t", { scripts: { test: "node --test --test-reporter=dot test/*.test.ts" } });
			pkg("packages/j", { scripts: { test: "jest" } });
			pkg("packages/sb/sq", { scripts: { test: "vitest --run" } });
			pkg("packages/ex/one", { scripts: { test: "vitest --run" } });
			mkdirSync(join(dir, "packages", "empty-dir"));
			const units = discoverUnits(dir);
			assert.deepEqual(
				units.map((u) => [u.name, u.kind]),
				[
					["scripts", "node"],
					["packages/a", "vitest"],
					["packages/b", "vitest"],
					["packages/ex/one", "vitest"],
					["packages/j", "unknown"],
					["packages/sb/sq", "vitest"],
					["packages/t", "node"],
				],
			);
			assert.equal(units[1].dir, join(dir, "packages", "a"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("root permission drop", () => {
	const DROP = "--drop=cap_dac_override,cap_dac_read_search";

	it("wraps a command for capsh and passes the argv without shell quoting", () => {
		assert.deepEqual(wrapForCapDrop(["npm", "run", "test", "--workspace=packages/ai"], "/usr/sbin/capsh"), [
			"/usr/sbin/capsh",
			DROP,
			"--",
			"-c",
			'exec "$0" "$@"',
			"npm",
			"run",
			"test",
			"--workspace=packages/ai",
		]);
	});

	it("keeps an argument with spaces and quotes as one element", () => {
		const wrapped = wrapForCapDrop(["node", "-e", "console.log('a b')"], "/sbin/capsh");
		assert.equal(wrapped.length, 8);
		assert.equal(wrapped.at(-1), "console.log('a b')");
		assert.equal(wrapped[0], "/sbin/capsh");
	});

	it("does not change the command it wraps", () => {
		const command = ["npm", "run", "test:scripts"];
		wrapForCapDrop(command, "/usr/sbin/capsh");
		assert.deepEqual(command, ["npm", "run", "test:scripts"]);
	});

	it("reads CapEff: both capabilities cleared gives true", () => {
		assert.equal(capEffDacCleared("Name:\tcat\nUid:\t0\t0\t0\t0\nCapEff:\t000001fffffffff9\nCapBnd:\t000001fffffffff9\n"), true);
	});

	it("reads CapEff: plain root gives false", () => {
		assert.equal(capEffDacCleared("Name:\tcat\nCapEff:\t000001ffffffffff\n"), false);
	});

	it("gives false when only one of the two capabilities is cleared", () => {
		assert.equal(capEffDacCleared("CapEff:\t000001fffffffffb\n"), false);
		assert.equal(capEffDacCleared("CapEff:\t000001fffffffffd\n"), false);
	});

	it("gives null when there is no usable CapEff line", () => {
		assert.equal(capEffDacCleared(""), null);
		assert.equal(capEffDacCleared("Name:\tcat\nCapBnd:\t000001fffffffff9\n"), null);
		assert.equal(capEffDacCleared("CapEff:\tnot-hex\n"), null);
		assert.equal(capEffDacCleared(undefined), null);
	});
});

const sampleUnit = makeUnit("packages/a", "vitest");
const suiteError = (message) => `packages/a > (suite error: ${message})`;
const fakeResult = ({ passed = 100, ids = [], clean = true, exit = ids.length ? 1 : 0 } = {}) => ({
	name: "packages/a",
	kind: "vitest",
	passed,
	failed: ids.length,
	skipped: 0,
	exit,
	failedIds: ids,
	clean,
});
const KNOWN_ID = "packages/a/t.ts > known one";
const NEW_ID = "packages/a/t.ts > new one";
const OTHER_ID = "packages/a/t.ts > new two";

describe("mergeRerun", () => {
	const knownIds = new Set([KNOWN_ID]);

	it("(a) a suite error in the first run: the rerun replaces the unit result completely", () => {
		const first = fakeResult({ passed: 5, ids: [suiteError("timed out"), NEW_ID], clean: false, exit: 1 });
		const rerun = fakeResult({ passed: 120, ids: [KNOWN_ID], exit: 1 });
		const merged = mergeRerun(first, rerun, knownIds);
		assert.deepEqual(merged.result, rerun);
		assert.deepEqual(merged.flakyIds, []);
		assert.equal(merged.result.clean, true);
	});

	it("(a) the replacement is kept even when the rerun fails again, with a new id or a suite error", () => {
		const first = fakeResult({ passed: 5, ids: [suiteError("timed out")], clean: false });
		const rerun = fakeResult({ passed: 7, ids: [OTHER_ID, suiteError("exit 1 with no parsed failed test")], clean: false });
		const merged = mergeRerun(first, rerun, knownIds);
		assert.deepEqual(merged.result.failedIds, [OTHER_ID, suiteError("exit 1 with no parsed failed test")]);
		assert.equal(merged.result.passed, 7);
		assert.equal(merged.result.clean, false);
		assert.deepEqual(merged.flakyIds, []);
	});

	it("(b) a suite error only in the rerun: keep the first counts and fail closed", () => {
		const first = fakeResult({ passed: 100, ids: [KNOWN_ID, NEW_ID] });
		const rerun = fakeResult({ passed: 3, ids: [OTHER_ID, suiteError("timed out")], clean: false });
		const merged = mergeRerun(first, rerun, knownIds);
		assert.equal(merged.result.passed, 100);
		assert.deepEqual(merged.result.failedIds, [KNOWN_ID, NEW_ID, suiteError("timed out")]);
		assert.equal(merged.result.failed, 3);
		assert.equal(merged.result.clean, false);
		assert.deepEqual(merged.flakyIds, []);
	});

	it("(c) a first-run new id that fails again stays NEW", () => {
		const first = fakeResult({ passed: 100, ids: [KNOWN_ID, NEW_ID] });
		const rerun = fakeResult({ passed: 101, ids: [NEW_ID] });
		const merged = mergeRerun(first, rerun, knownIds);
		assert.deepEqual(merged.result.failedIds, [KNOWN_ID, NEW_ID]);
		assert.equal(merged.result.failed, 2);
		assert.equal(merged.result.passed, 100);
		assert.equal(merged.result.clean, true);
		assert.deepEqual(merged.flakyIds, []);
	});

	it("(c) a first-run new id that passes in the rerun is FLAKY and adds one to passed", () => {
		const first = fakeResult({ passed: 100, ids: [KNOWN_ID, NEW_ID] });
		const rerun = fakeResult({ passed: 102, ids: [KNOWN_ID] });
		const merged = mergeRerun(first, rerun, knownIds);
		assert.deepEqual(merged.result.failedIds, [KNOWN_ID]);
		assert.equal(merged.result.failed, 1);
		assert.equal(merged.result.passed, 101);
		assert.deepEqual(merged.flakyIds, [NEW_ID]);
	});

	it("(c) an id that failed only in the rerun is FLAKY and does not change passed", () => {
		const first = fakeResult({ passed: 100, ids: [NEW_ID] });
		const rerun = fakeResult({ passed: 100, ids: [NEW_ID, OTHER_ID] });
		const merged = mergeRerun(first, rerun, knownIds);
		assert.deepEqual(merged.result.failedIds, [NEW_ID]);
		assert.equal(merged.result.passed, 100);
		assert.deepEqual(merged.flakyIds, [OTHER_ID]);
	});

	it("(c) mixed: one id stays new, one becomes flaky, one fails only in the rerun", () => {
		const first = fakeResult({ passed: 50, ids: [KNOWN_ID, NEW_ID, "x > stays"] });
		const rerun = fakeResult({ passed: 52, ids: ["x > stays", OTHER_ID] });
		const merged = mergeRerun(first, rerun, knownIds);
		assert.deepEqual(merged.result.failedIds, [KNOWN_ID, "x > stays"]);
		assert.equal(merged.result.passed, 51);
		assert.deepEqual(merged.flakyIds, [NEW_ID, OTHER_ID]);
	});

	it("(c) known ids come from the first run: a known id that fails only in the rerun is ignored", () => {
		const first = fakeResult({ passed: 100, ids: [NEW_ID] });
		const rerun = fakeResult({ passed: 100, ids: [KNOWN_ID] });
		const merged = mergeRerun(first, rerun, knownIds);
		assert.deepEqual(merged.result.failedIds, []);
		assert.deepEqual(merged.flakyIds, [NEW_ID]);
		assert.equal(merged.result.passed, 101);
	});

	it("(c) a known id that failed in the first run is still counted after the rerun", () => {
		const first = fakeResult({ passed: 100, ids: [KNOWN_ID, NEW_ID] });
		const rerun = fakeResult({ passed: 102, ids: [] });
		const merged = mergeRerun(first, rerun, new Set([KNOWN_ID]));
		assert.deepEqual(merged.result.failedIds, [KNOWN_ID]);
	});

	it("does not change its inputs", () => {
		const first = fakeResult({ passed: 100, ids: [KNOWN_ID, NEW_ID] });
		const rerun = fakeResult({ passed: 102, ids: [KNOWN_ID] });
		const before = JSON.stringify([first, rerun]);
		mergeRerun(first, rerun, knownIds);
		assert.equal(JSON.stringify([first, rerun]), before);
	});
});

describe("time budget", () => {
	it("defaults to 2700 seconds", () => {
		assert.equal(DEFAULT_BUDGET_SECONDS, 2700);
		assert.equal(parseCliArgs([], { defaultLogPath: "/x/log" }).budget, 2700);
	});

	it("accepts only a positive integer", () => {
		assert.equal(parseBudgetSeconds("60"), 60);
		assert.equal(parseBudgetSeconds("2700"), 2700);
		for (const bad of ["0", "-5", "1.5", "abc", "", " 60", "60s", "1e3", "0x10", undefined, null]) {
			assert.equal(parseBudgetSeconds(bad), null, `value ${JSON.stringify(bad)}`);
		}
	});

	it("parses --budget <n> and --budget=<n> next to the other options", () => {
		const base = { defaultLogPath: "/x/log" };
		assert.equal(parseCliArgs(["--budget", "60"], base).budget, 60);
		assert.equal(parseCliArgs(["--budget=90", "--skip-build"], base).budget, 90);
		const all = parseCliArgs(["--strict", "--skip-build", "--budget", "5", "--log", "/tmp/l.log"], base);
		assert.deepEqual(
			{ strict: all.strict, skipBuild: all.skipBuild, budget: all.budget, logPath: all.logPath },
			{ strict: true, skipBuild: true, budget: 5, logPath: "/tmp/l.log" },
		);
		assert.equal(parseCliArgs([], base).logPath, "/x/log");
		assert.equal(parseCliArgs(["--help"], base).help, true);
	});

	it("rejects a bad --budget as a usage error", () => {
		const base = { defaultLogPath: "/x/log" };
		assert.throws(() => parseCliArgs(["--budget"], base), /--budget needs a positive integer/);
		assert.throws(() => parseCliArgs(["--budget", "0"], base), /--budget needs a positive integer/);
		assert.throws(() => parseCliArgs(["--budget=-3"], base), /--budget needs a positive integer/);
		assert.throws(() => parseCliArgs(["--budget=1.5"], base), /--budget needs a positive integer/);
		assert.throws(() => parseCliArgs(["--budget", "abc"], base), /--budget needs a positive integer/);
		assert.throws(() => parseCliArgs(["--bogus"], base), /unknown option --bogus/);
	});

	it("limits a timeout to the remaining budget and the 20 minute cap", () => {
		const cap = 20 * 60 * 1000;
		assert.deepEqual(unitTimeout(3_000_000, cap), { canStart: true, timeoutMs: cap, budgetLimited: false });
		assert.deepEqual(unitTimeout(cap, cap), { canStart: true, timeoutMs: cap, budgetLimited: false });
		assert.deepEqual(unitTimeout(60_000, cap), { canStart: true, timeoutMs: 60_000, budgetLimited: true });
		assert.deepEqual(unitTimeout(1, cap), { canStart: true, timeoutMs: 1, budgetLimited: true });
	});

	it("does not start a unit when the remaining budget is 0 or less", () => {
		const cap = 20 * 60 * 1000;
		assert.equal(unitTimeout(0, cap).canStart, false);
		assert.equal(unitTimeout(-500, cap).canStart, false);
		assert.equal(unitTimeout(Number.NaN, cap).canStart, false);
	});

	it("starts a rerun only when remaining is more than 1.5 x the first run plus 30 seconds", () => {
		assert.equal(rerunAllowed({ remainingSeconds: 180, firstSeconds: 100 }), false);
		assert.equal(rerunAllowed({ remainingSeconds: 180.5, firstSeconds: 100 }), true);
		assert.equal(rerunAllowed({ remainingSeconds: 30, firstSeconds: 0 }), false);
		assert.equal(rerunAllowed({ remainingSeconds: 31, firstSeconds: 0 }), true);
		assert.equal(rerunAllowed({ remainingSeconds: 1000, firstSeconds: 300 }), true);
		assert.equal(rerunAllowed({ remainingSeconds: -5, firstSeconds: 1 }), false);
		assert.equal(rerunAllowed({ remainingSeconds: Number.NaN, firstSeconds: 1 }), false);
	});

	it("gives a unit that did not start the exact suite error id", () => {
		const result = analyseUnit(sampleUnit, { exit: null, spawnError: budgetNotRunMessage(60), output: "" });
		assert.deepEqual(result.failedIds, ["packages/a > (suite error: not run, time budget of 60s reached)"]);
		assert.equal(result.clean, false);
	});

	it("gives a unit killed by a budget-limited timeout a suite error that says time budget", () => {
		const result = analyseUnit(sampleUnit, {
			exit: null,
			timedOut: true,
			budgetLimited: true,
			output: "",
		});
		assert.equal(result.failedIds.length, 1);
		assert.match(result.failedIds[0], /^packages\/a > \(suite error: .*time budget/);
		const plain = analyseUnit(sampleUnit, { exit: null, timedOut: true, output: "" });
		assert.match(plain.failedIds[0], /\(suite error: timed out\)$/);
	});
});

describe("new files", () => {
	it("contain no em dash or en dash", () => {
		const here = fileURLToPath(new URL(".", import.meta.url));
		const names = ["e-verify.mjs", "e-verify-lib.mjs", "e-verify.test.mjs", "e-known-failures.json", "E-VERIFY.md"];
		for (const name of names) {
			if (!existsSync(join(here, name))) continue;
			const text = readFileSync(join(here, name), "utf8");
			assert.equal(/[\u2013\u2014]/.test(text), false, `${name} has a dash character`);
		}
	});
});
