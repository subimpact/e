#!/usr/bin/env node
// e-verify: build, run the full test suite, and compare failures with scripts/e-known-failures.json.
// Red only for a NEW failure. See scripts/E-VERIFY.md. Node built-ins only.
//
// Exit codes: 0 no new failure, 1 new failure or suite error, 2 invalid known file or bad usage,
// 3 preflight refusal, 4 build failed.
//
// As root, the test units run without cap_dac_override and cap_dac_read_search (through capsh), so root gets
// the permission errors that the tests expect. A unit with a new failure is rerun once. The whole run has
// a time budget, so the report is always written before an outer timeout kills the process.

import { spawn } from "node:child_process";
import {
	appendFileSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
	analyseUnit,
	budgetNotRunMessage,
	buildReport,
	buildTestSummary,
	CAP_DROP_CAPABILITIES,
	CAPSH_FALLBACKS,
	capEffDacCleared,
	compareFailures,
	discoverUnits,
	findGitOperation,
	findOnPath,
	mergeRerun,
	parseCliArgs,
	rerunAllowed,
	UNIT_TIMEOUT_MS,
	unitTimeout,
	validateKnownFailures,
	wrapForCapDrop,
	writeReportAtomic,
} from "./e-verify-lib.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACTS = join(ROOT, ".artifacts");
const REPORT_PATH = join(ARTIFACTS, "verify-report.json");
const BUILD_LOG_PATH = join(ARTIFACTS, "verify-build.log");
const KNOWN_PATH = join(ROOT, "scripts", "e-known-failures.json");
const PROBE_TIMEOUT_MS = 30 * 1000;
const PRINT_LIMIT = 50;

const EXIT = { ok: 0, failure: 1, usage: 2, preflight: 3, build: 4 };

const USAGE = "usage: node scripts/e-verify.mjs [--strict] [--skip-build] [--log <path>] [--budget <seconds>]";

// Run one command in its own process group. Output (stdout and stderr together) goes to the log and is returned.
function runCommand({ command, cwd, env, logPath, timeoutMs, budgetLimited = false, onChild }) {
	return new Promise((resolvePromise) => {
		const chunks = [];
		let timedOut = false;
		let settled = false;
		let timer = null;
		const settle = (result) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			onChild?.(null);
			resolvePromise({ output: Buffer.concat(chunks).toString("utf8"), budgetLimited, ...result });
		};
		let child;
		try {
			child = spawn(command[0], command.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
		} catch (error) {
			settle({ exit: null, signal: null, timedOut, spawnError: String(error?.message ?? error) });
			return;
		}
		onChild?.(child);
		const onData = (chunk) => {
			chunks.push(chunk);
			if (logPath) appendFileSync(logPath, chunk);
		};
		child.stdout.on("data", onData);
		child.stderr.on("data", onData);
		child.on("error", (error) => settle({ exit: null, signal: null, timedOut, spawnError: String(error.message) }));
		child.on("close", (code, signal) => settle({ exit: code, signal, timedOut, spawnError: null }));
		if (timeoutMs) {
			timer = setTimeout(() => {
				timedOut = true;
				killGroup(child, "SIGKILL");
			}, timeoutMs);
		}
	});
}

function killGroup(child, signal) {
	if (!child?.pid) return;
	try {
		process.kill(-child.pid, signal);
	} catch {
		// the group is already gone
	}
}

// Isolation copied from test.sh (the source of truth): own HOME, TMPDIR, XDG dirs, no API keys, fixed locale.
// Keep both in step when test.sh changes.
// TMPDIR, TMP and TEMP of the caller are ignored on purpose: the test root is always under /tmp. With a test
// root under /root (the Hermes shells set TMPDIR there) about 20 tests fail, because project trust and
// package path checks treat paths under HOME differently. This gives every caller the same result.
function createTestRoot() {
	const parent = process.platform === "win32" ? (process.env.TEMP ?? "C:\\Temp") : "/tmp";
	const testRoot = mkdtempSync(join(parent, "pi-test."));
	for (const directory of ["home/.config", "tmp", "cache/npm"])
		mkdirSync(join(testRoot, directory), { recursive: true });
	for (const file of [".pi-test-owned", "npm-userconfig", "npm-globalconfig"]) writeFileSync(join(testRoot, file), "");
	return testRoot;
}

function removeTestRoot(testRoot) {
	// Same guard as test.sh: only remove the marked directory created by createTestRoot.
	const parentOk = dirname(testRoot) === "/tmp" || process.platform === "win32";
	if (!parentOk || !/pi-test\.[^/\\]+$/.test(testRoot)) return;
	if (!lstatSync(testRoot).isDirectory() || !existsSync(join(testRoot, ".pi-test-owned"))) return;
	rmSync(testRoot, { recursive: true, force: true });
}

function buildTestEnv(testRoot) {
	const home = join(testRoot, "home");
	const temp = join(testRoot, "tmp");
	const env = {
		PATH: process.env.PATH ?? "",
		PWD: ROOT,
		HOME: home,
		USERPROFILE: home,
		TMPDIR: temp,
		TMP: temp,
		TEMP: temp,
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_CACHE_HOME: join(testRoot, "cache"),
		LANG: "C",
		LC_ALL: "C",
		TZ: "UTC",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ASKPASS: findOnPath(["false"], process.env.PATH) ?? "/bin/false",
		GIT_EDITOR: "true",
		GIT_SEQUENCE_EDITOR: "true",
		NPM_CONFIG_USERCONFIG: join(testRoot, "npm-userconfig"),
		NPM_CONFIG_GLOBALCONFIG: join(testRoot, "npm-globalconfig"),
		NPM_CONFIG_CACHE: join(testRoot, "cache", "npm"),
		PI_NO_LOCAL_LLM: "1",
		AWS_EC2_METADATA_DISABLED: "true",
	};
	for (const name of [
		"SystemRoot",
		"SYSTEMROOT",
		"WINDIR",
		"COMSPEC",
		"PATHEXT",
		"NODE_EXTRA_CA_CERTS",
		"CI",
		"GITHUB_ACTIONS",
	]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	return env;
}

function secondsSince(start) {
	return (performance.now() - start) / 1000;
}

function tailLines(path, count) {
	try {
		return readFileSync(path, "utf8").trimEnd().split(/\r?\n/).slice(-count);
	} catch {
		return [];
	}
}

async function main() {
	const startedAt = new Date().toISOString();
	const state = {
		steps: [],
		known: { listed: 0, failed: 0, fixed: [], new: [], flaky: [] },
		workspaces: [],
		capDrop: null,
		reruns: [],
		rerunSkipped: null,
		skipBuild: false,
		commit: "unknown",
		testSummary: null,
	};
	let exitCode = EXIT.failure;
	let headline = "";
	let extraLines = [];
	let phase = "preflight";
	let activeChild = null;
	let interrupted = null;
	let testRoot = null;

	const onSignal = (signal) => {
		interrupted = signal;
		killGroup(activeChild, "SIGKILL");
	};
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, onSignal);

	const finishStep = (name, start, ok, summary) =>
		state.steps.push({ name, ok, seconds: secondsSince(start), summary });

	try {
		try {
			state.commit = (await captureGit(["rev-parse", "HEAD"])).trim();
		} catch {
			state.commit = "unknown";
		}

		let options;
		const preflightStart = performance.now();
		try {
			options = parseCliArgs(process.argv.slice(2), { defaultLogPath: join(ARTIFACTS, "verify-test.log") });
		} catch (error) {
			finishStep("preflight", preflightStart, false, `bad usage: ${error.message}`);
			exitCode = EXIT.usage;
			headline = `REFUSED (exit 2): bad usage: ${error.message}. ${USAGE}`;
			return;
		}
		if (options.help) {
			console.log(USAGE);
			exitCode = EXIT.ok;
			headline = "";
			state.steps.push({ name: "preflight", ok: true, seconds: 0, summary: "help" });
			return;
		}
		state.skipBuild = options.skipBuild;

		// Preflight: git operation, tools, known failures file.
		let operation;
		try {
			operation = findGitOperation(ROOT);
		} catch (error) {
			const summary = `git check failed: ${firstLineOf(error)}`;
			finishStep("preflight", preflightStart, false, summary);
			exitCode = EXIT.preflight;
			headline = `REFUSED (exit 3): ${summary}`;
			return;
		}
		if (operation) {
			const summary = `git operation in progress (${operation})`;
			finishStep("preflight", preflightStart, false, summary);
			exitCode = EXIT.preflight;
			headline = `REFUSED (exit 3): ${summary}`;
			return;
		}
		const missing = !findOnPath(["fd", "fdfind"], process.env.PATH)
			? "fd/fdfind not on PATH"
			: !findOnPath(["rg"], process.env.PATH)
				? "rg not on PATH"
				: null;
		if (missing) {
			finishStep("preflight", preflightStart, false, missing);
			exitCode = EXIT.preflight;
			headline = `REFUSED (exit 3): ${missing}`;
			return;
		}
		// Root ignores file modes. As root, the test units run without two capabilities (see E-VERIFY.md).
		let capsh = null;
		if (process.getuid?.() === 0) {
			capsh =
				findOnPath(["capsh"], process.env.PATH) ?? CAPSH_FALLBACKS.find((candidate) => existsSync(candidate)) ?? null;
			let refusal = capsh ? null : "running as root needs capsh (libcap2-bin)";
			if (capsh) {
				const probe = await runCommand({
					command: [capsh, `--drop=${CAP_DROP_CAPABILITIES.join(",")}`, "--", "-c", "exec cat /proc/self/status"],
					cwd: ROOT,
					env: process.env,
					timeoutMs: PROBE_TIMEOUT_MS,
				});
				if (probe.exit !== 0 || capEffDacCleared(probe.output) !== true) refusal = "root permission drop did not work";
			}
			if (refusal) {
				finishStep("preflight", preflightStart, false, refusal);
				exitCode = EXIT.preflight;
				headline = `REFUSED (exit 3): ${refusal}`;
				return;
			}
			state.capDrop = [...CAP_DROP_CAPABILITIES];
		}
		let entries;
		try {
			const validation = validateKnownFailures(JSON.parse(readFileSync(KNOWN_PATH, "utf8")));
			if (!validation.ok) throw new Error(validation.errors.slice(0, 3).join("; "));
			entries = validation.entries;
		} catch (error) {
			const summary = `invalid known failures file: ${firstLineOf(error)}`;
			finishStep("preflight", preflightStart, false, summary);
			exitCode = EXIT.usage;
			headline = `REFUSED (exit 2): ${summary}`;
			return;
		}
		state.known.listed = entries.length;
		finishStep("preflight", preflightStart, true, "clean");
		const remainingMs = () => options.budget * 1000 - performance.now();

		// Build.
		if (!options.skipBuild) {
			phase = "build";
			const buildStart = performance.now();
			mkdirSync(ARTIFACTS, { recursive: true });
			closeSync(openSync(BUILD_LOG_PATH, "w"));
			console.log("e-verify: build:offline ...");
			const buildTimeout = unitTimeout(remainingMs(), UNIT_TIMEOUT_MS);
			const build = buildTimeout.canStart
				? await runCommand({
						command: ["npm", "run", "build:offline"],
						cwd: ROOT,
						env: process.env,
						logPath: BUILD_LOG_PATH,
						timeoutMs: buildTimeout.timeoutMs,
						budgetLimited: buildTimeout.budgetLimited,
						onChild: (child) => {
							activeChild = child;
						},
					})
				: { exit: null, signal: null, timedOut: false, spawnError: budgetNotRunMessage(options.budget) };
			if (build.exit !== 0) {
				const detail = build.timedOut
					? `timed out${build.budgetLimited ? " at the time budget" : ""}`
					: (build.spawnError ?? (build.exit === null ? `signal ${build.signal}` : `exit ${build.exit}`));
				const summary = `build:offline failed (${detail})`;
				finishStep("build", buildStart, false, summary);
				exitCode = EXIT.build;
				headline = `FAIL (exit 4): ${summary}; log ${BUILD_LOG_PATH}`;
				extraLines = tailLines(BUILD_LOG_PATH, 20);
				return;
			}
			finishStep("build", buildStart, true, "build:offline ok");
			console.log(`e-verify: build ok in ${state.steps.at(-1).seconds.toFixed(1)}s`);
		}

		// Tests: every unit runs every time, one npm call each, so one failure never hides a later unit.
		phase = "test";
		const testStart = performance.now();
		mkdirSync(dirname(options.logPath), { recursive: true });
		writeFileSync(options.logPath, "");
		testRoot = createTestRoot();
		const env = buildTestEnv(testRoot);
		appendFileSync(options.logPath, `Running tests without API keys in isolated home: ${join(testRoot, "home")}\n`);
		let units = discoverUnits(ROOT);
		const results = [];
		if (!units.some((unit) => unit.name !== "scripts")) {
			results.push({
				name: "e-verify",
				passed: 0,
				failed: 1,
				exit: 1,
				failedIds: ["e-verify > (suite error: no workspace with a test script found)"],
				clean: false,
			});
			units = [];
		}
		let counter = 0;
		// One run of one unit, first run or rerun. As root, the command goes through capsh.
		const executeUnit = async (unit, label) => {
			const unitStart = performance.now();
			if (interrupted) {
				return {
					result: analyseUnit(unit, { exit: null, spawnError: `not run, interrupted by ${interrupted}`, output: "" }),
					seconds: 0,
				};
			}
			const timeout = unitTimeout(remainingMs(), UNIT_TIMEOUT_MS);
			if (!timeout.canStart) {
				appendFileSync(options.logPath, `\n===== ${label}: not run, time budget of ${options.budget}s reached =====\n`);
				return {
					result: analyseUnit(unit, { exit: null, spawnError: budgetNotRunMessage(options.budget), output: "" }),
					seconds: 0,
				};
			}
			counter++;
			const junitPath = join(testRoot, `junit-${counter}.xml`);
			const unitEnv =
				unit.kind === "node"
					? { ...env, NODE_OPTIONS: `--test-reporter=junit --test-reporter-destination=${junitPath}` }
					: env;
			const command = capsh ? wrapForCapDrop(unit.command, capsh) : unit.command;
			appendFileSync(options.logPath, `\n===== ${label}: ${command.join(" ")} =====\n`);
			const run = await runCommand({
				command,
				cwd: ROOT,
				env: unitEnv,
				logPath: options.logPath,
				timeoutMs: timeout.timeoutMs,
				budgetLimited: timeout.budgetLimited,
				onChild: (child) => {
					activeChild = child;
				},
			});
			appendFileSync(options.logPath, `\n===== ${label}: exit ${run.exit ?? run.signal ?? "unknown"} =====\n`);
			let junitXml = null;
			if (unit.kind === "node" && existsSync(junitPath)) junitXml = readFileSync(junitPath, "utf8");
			const spawnError =
				interrupted && run.exit === null
					? `interrupted by ${interrupted}`
					: (run.spawnError ?? (run.exit === null && !run.timedOut ? `killed by ${run.signal}` : null));
			const result = analyseUnit(unit, { ...run, spawnError, junitXml });
			const seconds = secondsSince(unitStart);
			console.log(
				`e-verify: ${label}: ${result.passed} passed, ${result.failed} failed, exit ${result.exit} (${seconds.toFixed(1)}s)`,
			);
			return { result, seconds };
		};

		const firstSeconds = [];
		for (const unit of units) {
			const executed = await executeUnit(unit, unit.name);
			results.push(executed.result);
			firstSeconds.push(executed.seconds);
		}

		// Rerun once every unit that has a new failure (owner rule: a failure must happen twice to be red).
		const knownIds = new Set(entries.map((entry) => entry.id));
		const flakyIds = [];
		for (let index = 0; index < units.length; index++) {
			if (!results[index].failedIds.some((id) => !knownIds.has(id))) continue;
			if (interrupted) {
				state.rerunSkipped ??= "interrupted";
				break;
			}
			if (!rerunAllowed({ remainingSeconds: remainingMs() / 1000, firstSeconds: firstSeconds[index] })) {
				state.rerunSkipped ??= "time budget";
				console.log(`e-verify: rerun of ${units[index].name} skipped: time budget`);
				continue;
			}
			const rerun = await executeUnit(units[index], `${units[index].name} (rerun)`);
			state.reruns.push({
				name: units[index].name,
				exit: rerun.result.exit,
				passed: rerun.result.passed,
				failed: rerun.result.failed,
				seconds: rerun.seconds,
			});
			const merged = mergeRerun(results[index], rerun.result, knownIds);
			results[index] = merged.result;
			flakyIds.push(...merged.flakyIds);
		}

		const allFailed = results.flatMap((result) => result.failedIds);
		const completedPrefixes = results.filter((result) => result.clean).map((result) => `${result.name}/`);
		const comparison = compareFailures({ failedIds: allFailed, entries, completedPrefixes });
		const flaky = [...new Set(flakyIds)];
		state.known = { ...comparison.known, flaky };
		state.workspaces = results.map((result) => ({
			name: result.name,
			passed: result.passed,
			failed: result.failed,
			exit: result.exit,
		}));
		const passed = results.reduce((sum, result) => sum + result.passed, 0);
		const failedTotal = comparison.knownFailedIds.length + comparison.newIds.length;
		const summary = buildTestSummary({
			passed,
			failed: failedTotal,
			known: comparison.knownFailedIds.length,
			newCount: comparison.newIds.length,
			flaky: flaky.length,
		});
		state.testSummary = summary;
		const strictFixed = options.strict && comparison.known.fixed.length > 0;
		const ok = comparison.newIds.length === 0 && !strictFixed;
		finishStep("test", testStart, ok, summary);
		extraLines = [...comparison.newIds.slice(0, PRINT_LIMIT).map((id) => `NEW  ${id}`)];
		if (comparison.newIds.length > PRINT_LIMIT)
			extraLines.push(`NEW  (+${comparison.newIds.length - PRINT_LIMIT} more, see ${options.logPath})`);
		extraLines.push(...flaky.slice(0, PRINT_LIMIT).map((id) => `FLAKY  ${id} (passed on rerun)`));
		if (flaky.length > PRINT_LIMIT) extraLines.push(`FLAKY  (+${flaky.length - PRINT_LIMIT} more, see ${options.logPath})`);
		if (state.rerunSkipped && comparison.newIds.length > 0) {
			extraLines.push(`e-verify: rerun skipped (${state.rerunSkipped}), first-run new ids stay NEW`);
		}
		extraLines.push(
			...comparison.known.fixed.map(
				(id) => `FIXED  ${id}${options.strict ? " (strict: remove it from the known file)" : ""}`,
			),
		);
		exitCode = ok ? EXIT.ok : EXIT.failure;
		headline = `${ok ? "OK" : "FAIL"} (exit ${exitCode}) in ${secondsSince(testStart).toFixed(0)}s of tests: ${summary}`;
	} catch (error) {
		const summary = `internal error: ${firstLineOf(error)}`;
		const last = state.steps.at(-1);
		if (last && last.ok === false) last.summary = `${last.summary}; ${summary}`.slice(0, 190);
		else state.steps.push({ name: phase, ok: false, seconds: 0, summary });
		exitCode = phase === "preflight" ? EXIT.usage : phase === "build" ? EXIT.build : EXIT.failure;
		headline = `FAIL (exit ${exitCode}): ${summary}`;
		extraLines = [];
	} finally {
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(signal, onSignal);
		if (testRoot) {
			try {
				removeTestRoot(testRoot);
			} catch (error) {
				console.error(`e-verify: could not remove ${testRoot}: ${firstLineOf(error)}`);
			}
		}
		if (interrupted && exitCode === EXIT.ok) exitCode = EXIT.failure;
		const report = buildReport({
			commit: state.commit,
			startedAt,
			skipBuild: state.skipBuild,
			steps: state.steps,
			known: state.known,
			workspaces: state.workspaces,
			capDrop: state.capDrop,
			reruns: state.reruns,
			rerunSkipped: state.rerunSkipped,
		});
		try {
			writeReportAtomic(REPORT_PATH, report);
		} catch (error) {
			console.error(`e-verify: could not write ${REPORT_PATH}: ${firstLineOf(error)}`);
			if (exitCode === EXIT.ok) exitCode = EXIT.failure;
		}
		for (const line of extraLines) console.log(line);
		if (headline) console.log(`e-verify: ${headline}`);
		process.exitCode = exitCode;
	}
}

function firstLineOf(error) {
	return String(error?.message ?? error)
		.split(/\r?\n/)[0]
		.slice(0, 160);
}

async function captureGit(args) {
	const result = await runCommand({ command: ["git", ...args], cwd: ROOT, env: process.env });
	if (result.exit !== 0) throw new Error(`git ${args.join(" ")} failed`);
	return result.output;
}

await main();
