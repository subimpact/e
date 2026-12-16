// Pure parse, compare and report functions for scripts/e-verify.mjs.
// Node built-ins only. The self-test is scripts/e-verify.test.mjs.
//
// Rule for every parser here: fail CLOSED. If part of a suite did not run, or the output cannot be
// understood, return a "(suite error: ...)" failure id. Never return a green result on doubt.

import { execFileSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const KNOWN_SCHEMA = "e-known-failures/v1";
export const KNOWN_CLASSES = ["catalog-drift", "env"];
export const GIT_OPERATION_MARKERS = [
	"CHERRY_PICK_HEAD",
	"MERGE_HEAD",
	"REVERT_HEAD",
	"rebase-merge",
	"rebase-apply",
	"sequencer",
];
export const MAX_REPORTED_NEW = 50;
export const CAP_DROP_CAPABILITIES = ["cap_dac_override", "cap_dac_read_search"];
export const CAPSH_FALLBACKS = ["/usr/sbin/capsh", "/sbin/capsh"];
export const DEFAULT_BUDGET_SECONDS = 2700;
export const UNIT_TIMEOUT_MS = 20 * 60 * 1000;
const RERUN_FACTOR = 1.5;
const RERUN_MARGIN_SECONDS = 30;
const SUITE_ERROR_MARKER = "(suite error:";
const MAX_SUMMARY_LENGTH = 199;
const MAX_REASON_LENGTH = 160;

export function stripAnsi(text) {
	return text.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g, "");
}

function firstLine(text) {
	const line = String(text)
		.split(/\r?\n/)
		.map((part) => part.trim())
		.find((part) => part.length > 0);
	const clean = (line ?? "no message").replace(/\s+/g, " ");
	return clean.length > MAX_REASON_LENGTH ? `${clean.slice(0, MAX_REASON_LENGTH - 3)}...` : clean;
}

function toPosix(path) {
	return path.split(sep).join("/");
}

// ---------------------------------------------------------------------------
// vitest (default reporter, non-TTY output)
// ---------------------------------------------------------------------------

function parseCountParts(body) {
	const counts = {};
	for (const part of body.split("|")) {
		const match = part.trim().match(/^(\d+)\s+([a-z]+)/i);
		if (match) counts[match[2].toLowerCase()] = Number(match[1]);
	}
	return counts;
}

// Strip only suffixes that vitest or a reporter may add after the test name. A duration is removed only
// when it follows a retry or repeat suffix, so a test named "waits 100ms" keeps its name.
function cleanTestTitle(title) {
	return title.replace(/\s*\((?:retry|repeat) x\d+\)(?:\s+\d+(?:\.\d+)?m?s)?\s*$/, "").trim();
}

export function parseVitestOutput(text) {
	const lines = stripAnsi(text).split(/\r?\n/);
	const testFailures = [];
	const suiteFailures = [];
	let section = null;
	let countsLine = null;
	let unhandledBanner = false;
	let unhandledCount = null;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		const banner = line.match(/^\s*⎯{3,}\s+([A-Z][^⎯]*?)\s+⎯{3,}\s*$/);
		if (banner) {
			const title = banner[1];
			if (/^Failed Tests \d+$/.test(title)) section = "tests";
			else if (/^Failed Suites \d+$/.test(title)) section = "suites";
			else if (/^Unhandled /.test(title)) {
				section = "unhandled";
				unhandledBanner = true;
			}
			continue;
		}
		const counts = line.match(/^\s*Tests\s{2,}(.+?)\s*\((\d+)\)\s*$/);
		if (counts) {
			countsLine = parseCountParts(counts[1]);
			section = null;
			continue;
		}
		if (/^\s*Test Files\s{2,}/.test(line)) {
			section = null;
			continue;
		}
		const errors = line.match(/^\s*Errors\s{2,}(\d+)\s+errors?\b/);
		if (errors) {
			unhandledCount = Number(errors[1]);
			continue;
		}
		const fail = section === "tests" || section === "suites" ? line.match(/^\s*FAIL\s+(\S.*?)\s*$/) : null;
		if (!fail) continue;
		let title = cleanTestTitle(fail[1]);
		const fileMarker = title.match(/\s+\[\s+(.+?)\s+\]$/);
		if (fileMarker) title = title.slice(0, fileMarker.index).trim();
		const segments = title.split(" > ");
		if (section === "tests" && !fileMarker && segments.length >= 2) {
			testFailures.push({ file: segments[0], name: segments.slice(1).join(" > ") });
			continue;
		}
		let message = "no error message";
		for (let ahead = index + 1; ahead < Math.min(lines.length, index + 12); ahead++) {
			const candidate = lines[ahead].trim();
			if (candidate && !/^⎯/.test(candidate) && !/^FAIL\s/.test(candidate)) {
				message = candidate;
				break;
			}
		}
		suiteFailures.push({ file: fileMarker ? fileMarker[1] : segments[0], title, message });
	}
	return { testFailures, suiteFailures, counts: countsLine, unhandledBanner, unhandledCount };
}

// ---------------------------------------------------------------------------
// node --test (junit report, with the dot reporter as a fallback)
// ---------------------------------------------------------------------------

function unescapeXml(value) {
	return value.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (_whole, entity) => {
		switch (entity.toLowerCase()) {
			case "lt":
				return "<";
			case "gt":
				return ">";
			case "amp":
				return "&";
			case "quot":
				return '"';
			case "apos":
				return "'";
			default:
				return String.fromCodePoint(
					entity[1].toLowerCase() === "x" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1)),
				);
		}
	});
}

export function parseJunit(xml) {
	const testcases = [];
	const pattern = /<testcase\b((?:\s+[\w:.-]+="[^"]*")*)\s*(?:\/>|>([\s\S]*?)<\/testcase>)/g;
	for (let match = pattern.exec(xml); match; match = pattern.exec(xml)) {
		const attrs = {};
		for (const attr of match[1].matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[attr[1]] = unescapeXml(attr[2]);
		const body = match[2] ?? "";
		const failed = "failure" in attrs || /<(?:failure|error)\b/.test(body);
		const skipped = !failed && /<skipped\b/.test(body);
		const message = attrs.failure ?? body.match(/<(?:failure|error)\b[^>]*\bmessage="([^"]*)"/)?.[1] ?? "test failed";
		testcases.push({
			name: attrs.name ?? "",
			classname: attrs.classname ?? "",
			file: attrs.file ?? "",
			failed,
			skipped,
			message: unescapeXml(message),
		});
	}
	const comments = {};
	for (const comment of xml.matchAll(/<!--\s*([a-z_]+)\s+(\d+)\s*-->/g)) comments[comment[1]] = Number(comment[2]);
	return { testcases, comments };
}

export function parseNodeDot(text) {
	const lines = stripAnsi(text).split(/\r?\n/);
	let passed = 0;
	let failedMarks = 0;
	const failedNames = [];
	let parentFailures = 0;
	let inFailures = false;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		if (/^[.X]+$/.test(line.trim()) && !inFailures) {
			for (const mark of line.trim()) {
				if (mark === ".") passed++;
				else failedMarks++;
			}
			continue;
		}
		if (/^Failed tests:\s*$/.test(line)) {
			inFailures = true;
			continue;
		}
		const entry = inFailures ? line.match(/^✖ (.+?) \(\d+(?:\.\d+)?m?s\)\s*$/) : null;
		if (!entry) continue;
		const detail = (lines[index + 1] ?? "").trim();
		if (/^'\d+ subtests? failed'$/.test(detail)) parentFailures++;
		else failedNames.push(cleanTestTitle(entry[1]));
	}
	let summary = null;
	const tests = stripAnsi(text).match(/^ℹ tests (\d+)$/m);
	const pass = stripAnsi(text).match(/^ℹ pass (\d+)$/m);
	const fail = stripAnsi(text).match(/^ℹ fail (\d+)$/m);
	if (tests && pass && fail) summary = { tests: Number(tests[1]), pass: Number(pass[1]), fail: Number(fail[1]) };
	return { passed, failedMarks, failedNames, parentFailures, summary };
}

// ---------------------------------------------------------------------------
// One unit = one workspace (or the root test:scripts step)
// ---------------------------------------------------------------------------

function suiteErrorId(unit, message, file) {
	const owner = file ? `${unit.name}/${file}` : unit.name;
	return `${owner} > (suite error: ${firstLine(message)})`;
}

function relativeFile(unit, file) {
	if (!file) return "(file unknown)";
	if (!isAbsolute(file)) return toPosix(file);
	const rel = relative(unit.dir, file);
	return rel.startsWith("..") ? toPosix(file) : toPosix(rel);
}

function collectVitest(unit, run) {
	const parsed = parseVitestOutput(run.output ?? "");
	const ids = [];
	const errors = [];
	for (const failure of parsed.testFailures) ids.push(`${unit.name}/${failure.file} > ${failure.name}`);
	for (const failure of parsed.suiteFailures) ids.push(suiteErrorId(unit, failure.message, failure.file));
	const counts = parsed.counts;
	const expectedFailed = counts ? (counts.failed ?? 0) : 0;
	if (counts && parsed.testFailures.length !== expectedFailed) {
		errors.push(`parsed ${parsed.testFailures.length} of ${expectedFailed} failed tests`);
	}
	if (parsed.unhandledBanner || (parsed.unhandledCount ?? 0) > 0) {
		errors.push(parsed.unhandledCount ? `${parsed.unhandledCount} unhandled error(s)` : "unhandled errors reported");
	}
	const passed = counts?.passed ?? 0;
	const skipped = (counts?.skipped ?? 0) + (counts?.todo ?? 0);
	const total = passed + (counts?.failed ?? 0) + skipped;
	return { ids, errors, passed, skipped, total: counts ? total : 0 };
}

function collectNode(unit, run) {
	const ids = [];
	const errors = [];
	if (run.junitXml) {
		const { testcases, comments } = parseJunit(run.junitXml);
		let failedCount = 0;
		let skipped = 0;
		for (const testcase of testcases) {
			if (testcase.skipped) skipped++;
			if (!testcase.failed) continue;
			failedCount++;
			const file = relativeFile(unit, testcase.file);
			if (testcase.name === basename(testcase.file) || testcase.name === file) {
				ids.push(suiteErrorId(unit, testcase.message, file));
				continue;
			}
			const suite = testcase.classname && testcase.classname !== "test" ? `${testcase.classname} > ` : "";
			ids.push(`${unit.name}/${file} > ${suite}${testcase.name}`);
		}
		// Only the "fail" comment is a safe cross-check. The "tests" comment of node differs from the number
		// of testcase elements (skipped suites), so it would give false suite errors.
		if ("fail" in comments && comments.fail !== failedCount) {
			errors.push(`junit reports ${comments.fail} failed, parsed ${failedCount}`);
		}
		const passed = testcases.length - failedCount - skipped;
		return { ids, errors, passed, skipped, total: testcases.length };
	}
	const dot = parseNodeDot(run.output ?? "");
	for (const name of dot.failedNames) ids.push(`${unit.name}/(file unknown) > ${name}`);
	if (dot.failedMarks > 0 && dot.failedMarks !== dot.failedNames.length + dot.parentFailures) {
		errors.push(`dot reporter shows ${dot.failedMarks} failures, parsed ${dot.failedNames.length}`);
	}
	if (dot.passed + dot.failedMarks === 0 && dot.summary) {
		return { ids, errors, passed: dot.summary.pass, skipped: 0, total: dot.summary.tests };
	}
	return { ids, errors, passed: dot.passed, skipped: 0, total: dot.passed + dot.failedMarks };
}

// run = { exit, timedOut, spawnError, output, junitXml }
export function analyseUnit(unit, run) {
	let collected = { ids: [], errors: [], passed: 0, skipped: 0, total: 0 };
	let runnable = true;
	if (unit.kind === "vitest") collected = collectVitest(unit, run);
	else if (unit.kind === "node") collected = collectNode(unit, run);
	else {
		runnable = false;
		collected.errors.push("unsupported test runner (extend scripts/e-verify-lib.mjs)");
	}
	const ids = [...collected.ids];
	const errors = [...collected.errors];
	if (run.timedOut) {
		runnable = false;
		errors.push(run.budgetLimited ? "timed out at the time budget" : "timed out");
	}
	if (run.spawnError) {
		runnable = false;
		errors.push(String(run.spawnError));
	}
	if (runnable && collected.total === 0) errors.push("no tests parsed");
	if (runnable && run.exit !== 0 && ids.length === 0 && errors.length === 0) {
		errors.push(`exit ${run.exit} with no parsed failed test`);
	}
	for (const message of errors) ids.push(suiteErrorId(unit, message));
	const failedIds = [...new Set(ids)];
	return {
		name: unit.name,
		kind: unit.kind,
		passed: collected.passed,
		failed: failedIds.length,
		skipped: collected.skipped,
		exit: typeof run.exit === "number" ? run.exit : -1,
		failedIds,
		clean: runnable && errors.length === 0,
	};
}

// ---------------------------------------------------------------------------
// Known failures file and comparison
// ---------------------------------------------------------------------------

export function validateKnownFailures(data) {
	const errors = [];
	const entries = [];
	if (data === null || typeof data !== "object" || Array.isArray(data)) {
		return { ok: false, errors: ["file must contain a JSON object"], entries };
	}
	if (data.schema !== KNOWN_SCHEMA) errors.push(`schema must be "${KNOWN_SCHEMA}"`);
	if (!Array.isArray(data.entries)) {
		errors.push("entries must be an array");
		return { ok: false, errors, entries };
	}
	const seen = new Set();
	data.entries.forEach((entry, index) => {
		const where = `entries[${index}]`;
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
			errors.push(`${where}: must be an object`);
			return;
		}
		if (typeof entry.id !== "string" || entry.id.trim() === "")
			errors.push(`${where}: id must be a non-empty string`);
		else if (seen.has(entry.id)) errors.push(`${where}: duplicate id "${entry.id}"`);
		else seen.add(entry.id);
		if (!KNOWN_CLASSES.includes(entry.class)) errors.push(`${where}: unknown class "${entry.class}"`);
		if (typeof entry.reason !== "string" || entry.reason.trim() === "")
			errors.push(`${where}: reason must be non-empty`);
		if (typeof entry.since !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.since)) {
			errors.push(`${where}: since must be a YYYY-MM-DD date`);
		}
		entries.push(entry);
	});
	return { ok: errors.length === 0, errors, entries };
}

// completedPrefixes: id prefixes ("packages/ai/") of units that ran to a clean end. A listed id is only
// "fixed" when its unit completed, so a crashed unit never reports its known failures as fixed.
export function compareFailures({ failedIds, entries, completedPrefixes }) {
	const failed = [...new Set(failedIds)];
	const listed = new Set(entries.map((entry) => entry.id));
	const failedSet = new Set(failed);
	const knownFailedIds = failed.filter((id) => listed.has(id));
	const newIds = failed.filter((id) => !listed.has(id));
	const fixed = entries
		.map((entry) => entry.id)
		.filter((id) => !failedSet.has(id) && completedPrefixes.some((prefix) => id.startsWith(prefix)));
	return {
		known: { listed: entries.length, failed: knownFailedIds.length, fixed, new: newIds },
		knownFailedIds,
		newIds,
	};
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export function buildTestSummary({ passed, failed, known, newCount, flaky = 0 }) {
	const flakyPart = flaky > 0 ? `, ${flaky} flaky` : "";
	return `${passed} passed, ${failed} failed (${known} known, ${newCount} new${flakyPart})`;
}

function clipSummary(summary) {
	return summary.length > MAX_SUMMARY_LENGTH ? `${summary.slice(0, MAX_SUMMARY_LENGTH - 3)}...` : summary;
}

export function buildReport({
	commit,
	startedAt,
	skipBuild,
	steps,
	known,
	workspaces,
	capDrop = null,
	reruns = [],
	rerunSkipped = null,
}) {
	const report = { commit, startedAt, mode: "full" };
	if (skipBuild) report.build = "skipped";
	report.steps = steps.map((step) => ({
		name: step.name,
		ok: step.ok,
		seconds: Math.round(step.seconds * 10) / 10,
		summary: clipSummary(step.summary),
	}));
	report.known = {
		...known,
		new: known.new.slice(0, MAX_REPORTED_NEW),
		flaky: (known.flaky ?? []).slice(0, MAX_REPORTED_NEW),
	};
	report.workspaces = workspaces;
	report.capDrop = capDrop;
	report.reruns = reruns.map((rerun) => ({ ...rerun, seconds: Math.round(rerun.seconds * 10) / 10 }));
	if (rerunSkipped) report.rerunSkipped = rerunSkipped;
	return report;
}

export function writeReportAtomic(path, report) {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`);
	renameSync(temp, path);
}

// ---------------------------------------------------------------------------
// Root permission drop (test units only)
// ---------------------------------------------------------------------------

// Root ignores file modes. Without cap_dac_override and cap_dac_read_search, root gets the permission
// errors that the tests expect. "exec "$0" "$@"" passes the argv through bash without shell quoting.
export function wrapForCapDrop(command, capshPath) {
	return [capshPath, `--drop=${CAP_DROP_CAPABILITIES.join(",")}`, "--", "-c", 'exec "$0" "$@"', ...command];
}

// Reads the CapEff line of /proc/self/status. Bit 1 is cap_dac_override, bit 2 is cap_dac_read_search,
// so the mask 0x6 must be 0. Returns null when there is no usable CapEff line.
export function capEffDacCleared(statusText) {
	const match = String(statusText ?? "").match(/^CapEff:\s*([0-9a-fA-F]+)\s*$/m);
	if (!match) return null;
	return (BigInt(`0x${match[1]}`) & 0x6n) === 0n;
}

// ---------------------------------------------------------------------------
// Rerun of a unit with a new failure
// ---------------------------------------------------------------------------

const hasSuiteError = (result) => result.failedIds.some((id) => id.includes(SUITE_ERROR_MARKER));

// first and rerun are analyseUnit results of the same unit. knownIds is a Set of listed ids.
// Returns { result, flakyIds }. See scripts/E-VERIFY.md for the rule.
export function mergeRerun(first, rerun, knownIds) {
	// (a) The first run had a suite error: the rerun replaces the unit result completely.
	if (hasSuiteError(first)) return { result: { ...rerun, failedIds: [...rerun.failedIds] }, flakyIds: [] };
	// (b) Only the rerun has a suite error: keep the first counts and fail closed.
	if (hasSuiteError(rerun)) {
		const failedIds = [...first.failedIds, ...rerun.failedIds.filter((id) => id.includes(SUITE_ERROR_MARKER))];
		return { result: { ...first, failedIds, failed: failedIds.length, clean: false }, flakyIds: [] };
	}
	// (c) Both runs are clean. A first-run new id stays new only if it fails again. Known ids come from the first run.
	const firstNew = first.failedIds.filter((id) => !knownIds.has(id));
	const rerunFailed = new Set(rerun.failedIds);
	const firstFailed = new Set(first.failedIds);
	const flakyFromFirst = firstNew.filter((id) => !rerunFailed.has(id));
	const flakyOnlyRerun = rerun.failedIds.filter((id) => !firstFailed.has(id) && !knownIds.has(id));
	const flakySet = new Set(flakyFromFirst);
	const failedIds = first.failedIds.filter((id) => !flakySet.has(id));
	return {
		result: { ...first, passed: first.passed + flakyFromFirst.length, failed: failedIds.length, failedIds },
		flakyIds: [...flakyFromFirst, ...flakyOnlyRerun],
	};
}

// ---------------------------------------------------------------------------
// Total time budget
// ---------------------------------------------------------------------------

// Positive integer of seconds, or null. Only plain digits count.
export function parseBudgetSeconds(text) {
	if (typeof text !== "string" || !/^[1-9]\d*$/.test(text)) return null;
	const value = Number(text);
	return Number.isSafeInteger(value) ? value : null;
}

export function budgetNotRunMessage(budgetSeconds) {
	return `not run, time budget of ${budgetSeconds}s reached`;
}

// Timeout of one command: the smaller of the cap and the remaining budget. No start when nothing remains.
export function unitTimeout(remainingMs, capMs) {
	if (!(remainingMs > 0)) return { canStart: false, timeoutMs: 0, budgetLimited: true };
	if (remainingMs < capMs) return { canStart: true, timeoutMs: remainingMs, budgetLimited: true };
	return { canStart: true, timeoutMs: capMs, budgetLimited: false };
}

// A rerun starts only when more than 1.5 x the first run plus 30 seconds remain.
export function rerunAllowed({ remainingSeconds, firstSeconds }) {
	return remainingSeconds > firstSeconds * RERUN_FACTOR + RERUN_MARGIN_SECONDS;
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

export function parseCliArgs(argv, { defaultLogPath }) {
	const options = {
		strict: false,
		skipBuild: false,
		logPath: defaultLogPath,
		budget: DEFAULT_BUDGET_SECONDS,
		help: false,
	};
	const budgetFrom = (value) => {
		const seconds = parseBudgetSeconds(value);
		if (seconds === null) throw new Error("--budget needs a positive integer of seconds");
		return seconds;
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--strict") options.strict = true;
		else if (arg === "--skip-build") options.skipBuild = true;
		else if (arg === "--help" || arg === "-h") options.help = true;
		else if (arg === "--log") {
			const value = argv[++index];
			if (!value) throw new Error("--log needs a path");
			options.logPath = resolve(value);
		} else if (arg.startsWith("--log=")) options.logPath = resolve(arg.slice("--log=".length));
		else if (arg === "--budget") options.budget = budgetFrom(argv[++index]);
		else if (arg.startsWith("--budget=")) options.budget = budgetFrom(arg.slice("--budget=".length));
		else throw new Error(`unknown option ${arg}`);
	}
	return options;
}

// ---------------------------------------------------------------------------
// Preflight helpers and unit discovery
// ---------------------------------------------------------------------------

// Returns the name of the git operation in progress, or null. Throws when cwd is not in a git repository.
// "git rev-parse --git-path" also works in a linked worktree, where ".git" is a file.
export function findGitOperation(cwd, extraEnv = {}) {
	for (const name of GIT_OPERATION_MARKERS) {
		const output = execFileSync("git", ["rev-parse", "--git-path", name], {
			cwd,
			encoding: "utf8",
			env: { ...process.env, ...extraEnv },
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
		if (existsSync(resolve(cwd, output))) return name;
	}
	return null;
}

export function findOnPath(names, pathVariable) {
	for (const directory of (pathVariable ?? "").split(delimiter)) {
		if (!directory) continue;
		for (const name of names) {
			const candidate = join(directory, name);
			try {
				if (!statSync(candidate).isFile()) continue;
				accessSync(candidate, constants.X_OK);
				return candidate;
			} catch {
				// not found or not executable: try the next one
			}
		}
	}
	return null;
}

function classifyRunner(script) {
	if (/\bvitest\b/.test(script)) return "vitest";
	if (/\bnode\b.*--test\b/.test(script)) return "node";
	return "unknown";
}

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

function expandWorkspacePattern(root, pattern) {
	if (!pattern.endsWith("/*")) return [pattern];
	const base = pattern.slice(0, -2);
	const absolute = join(root, base);
	if (!existsSync(absolute)) return [];
	return readdirSync(absolute, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
		.map((entry) => `${base}/${entry.name}`);
}

// Every workspace with a "test" script, plus the root "test:scripts" step, in a stable order.
export function discoverUnits(root) {
	const rootPackage = readJson(join(root, "package.json"));
	const units = [];
	const scriptsCommand = rootPackage.scripts?.["test:scripts"];
	if (scriptsCommand) {
		units.push({
			name: "scripts",
			dir: join(root, "scripts"),
			kind: classifyRunner(scriptsCommand),
			script: scriptsCommand,
			command: ["npm", "run", "test:scripts"],
		});
	}
	const names = new Set();
	for (const pattern of rootPackage.workspaces ?? []) {
		for (const name of expandWorkspacePattern(root, pattern)) names.add(name);
	}
	const workspaces = [];
	for (const name of names) {
		const manifest = join(root, name, "package.json");
		if (!existsSync(manifest)) continue;
		const script = readJson(manifest).scripts?.test;
		if (!script) continue;
		workspaces.push({
			name,
			dir: join(root, name),
			kind: classifyRunner(script),
			script,
			command: ["npm", "run", "test", `--workspace=${name}`],
		});
	}
	workspaces.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return [...units, ...workspaces];
}
