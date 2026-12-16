# e-verify

`node scripts/e-verify.mjs` builds the repository, runs the full test suite, and compares the failed tests with a list of known failures.
The command is red only for a NEW failure.

## What the command does

1. Preflight. The command refuses to run in these cases:
   - A git operation is in progress (`CHERRY_PICK_HEAD`, `MERGE_HEAD`, `REVERT_HEAD`, `rebase-merge`, `rebase-apply`, `sequencer`).
   - `fd` or `fdfind` is not on PATH. Without it, 24 find tests fail.
   - `rg` is not on PATH.
   - The user is root and `capsh` is missing, or the root permission drop does not work (see the next section).
   - `scripts/e-known-failures.json` is not valid.
2. Build with `npm run build:offline`. Use `--skip-build` to skip this step.
3. Run every test unit one at a time: `npm run test:scripts` and `npm run test --workspace=<dir>` for each workspace that has a `test` script.
   A failure in one unit never stops the next unit.
   The plain `npm test` stops all workspaces when `test:scripts` fails, so e-verify does not use it.
4. Parse each failed test into an id: `<workspace dir>/<file relative to the workspace> > <full test name>`.
5. Rerun once each unit that has a new failure (see "Rerun rule").
6. Compare the set of ids with the known failures. Write `.artifacts/verify-report.json` and `.artifacts/verify-test.log`.
   The build output goes to `.artifacts/verify-build.log`.

The test units run with the same isolation as `test.sh` (own HOME, XDG directories, no API keys).
`e-verify.mjs` holds a copy of the `test.sh` environment. Update both files together when `test.sh` changes.
`TMPDIR`, `TMP` and `TEMP` of the caller are removed. The test root is always under `/tmp`.
With a test root under `/root`, about 20 more tests fail, so this rule gives every caller the same result.

## Root permission drop

Root ignores file modes. A test that does `chmod 0o444` and expects a write error gets no error when root runs it.
So, when the user is root, e-verify runs every test unit without two Linux capabilities: `cap_dac_override` and `cap_dac_read_search`.
Root then gets the permission errors that these tests expect.

- The drop applies to the test units only (first runs and reruns). The build keeps full root.
- The command of each unit is `capsh --drop=cap_dac_override,cap_dac_read_search -- -c 'exec "$0" "$@"' <command>`.
- e-verify finds `capsh` on PATH. If it is not there, it tries `/usr/sbin/capsh` and `/sbin/capsh`.
  The package is `libcap2-bin`.
- When the user is not root, there is no wrapper and no probe.

The preflight fails closed with exit 3 in two cases:

- `running as root needs capsh (libcap2-bin)`: `capsh` was not found.
- `root permission drop did not work`: a probe run (`capsh ... -- -c 'exec cat /proc/self/status'`, 30 s limit) failed, or its `CapEff` value still has bit 1 or bit 2 set.

The report field `capDrop` shows the dropped capabilities.

## Rerun rule

A failure must happen twice to make the run red.
After the first pass over all units, e-verify reruns each unit that has at least one failed id that is not on the known list (a suite error counts).
It reruns the whole unit once, with the same command and a fresh junit file. It never reruns a unit twice.
There is no rerun after an interrupt (signal).

The result of the unit after the rerun:

- The first run had a suite error: the rerun replaces the first result completely. No third run.
- Only the rerun has a suite error: keep the first counts. The failed ids are the first failed ids plus the rerun suite errors.
- Both runs are clean: a new id from the first run stays NEW only if it fails again.
  A new id that passes on the rerun is FLAKY.
  An id that fails only on the rerun is FLAKY too, because it passed once. A flaky id does not make the run red.
  Known ids come from the first run. The final passed count is the first count plus the number of first-run new ids that became flaky.

The console prints `FLAKY  <id> (passed on rerun)` after the `NEW` lines.
If a rerun is skipped because of the time budget, the first-run new ids stay NEW.

## Time budget

The whole run has a time budget. The default is 2700 seconds. Use `--budget <seconds>` to change it.
The budget counts from the start of the process. This way e-verify writes its report before an outer runner kills it.

- The build and each unit get a timeout of the smaller of 20 minutes and the remaining budget.
- A unit that cannot start because no budget remains gets the suite error id `<unit> > (suite error: not run, time budget of <N>s reached)`.
- A unit that a budget timeout kills gets a suite error that says `time budget`.
- A rerun starts only when the remaining budget is more than 1.5 times the first run time plus 30 seconds. Otherwise the rerun is skipped.

## Fail closed

These cases count as a NEW failure with an id like `packages/x > (suite error: <first line>)`:

- A suite that failed to load, an unhandled error, or a timeout (20 minutes for each unit, or less when the time budget is shorter).
- A unit that did not run because the time budget was reached.
- A unit that exits non-zero with no parsed failed test.
- A unit with zero parsed tests.
- A FAIL count that differs from the count line of the runner.
- A unit with a test runner that the parser does not know.

Vitest units are read from the default reporter output.
`node --test` units (`scripts` and `packages/tui`) also write a junit report through `NODE_OPTIONS`, because the dot reporter has no file names.

## Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | The build passed and there is no new failure. |
| 1 | A new test failure or a suite error. Also a fixed known failure with `--strict`. |
| 2 | The known failures file is not valid, or the usage is wrong. |
| 3 | Preflight refusal (git operation, missing `fd`, `fdfind`, `rg` or `capsh`, or a root permission drop that does not work). |
| 4 | The build failed. |

## Options

- `--strict`: also exit 1 when a listed failure now passes (`known.fixed` is not empty).
- `--skip-build`: skip the build. The report has no build step and has `"build": "skipped"`.
- `--log <path>`: write the full test log to this path. The default is `.artifacts/verify-test.log`.
- `--budget <seconds>` or `--budget=<seconds>`: the total time budget. The value must be a positive integer. The default is 2700.
  A bad value gives exit 2.

## Report

`.artifacts/verify-report.json` has the fields `commit`, `startedAt`, `mode`, `steps`, `known`, `workspaces`, `capDrop` and `reruns`.
It has `rerunSkipped` only when a rerun was skipped.
The command writes it on every exit path.
A step that did not run is not in `steps`. The last step in `steps` has `ok: false` when the run failed.
The test step summary has this exact form: `<P> passed, <F> failed (<K> known, <N> new)`.
When a flaky id exists, it has this form: `<P> passed, <F> failed (<K> known, <N> new, <X> flaky)`.
F counts every failed test, known and new. It is K plus N after the reruns.
`known.fixed` lists the known ids that did not fail in a unit that ran to the end.
It also lists ids of tests that no longer exist, so remove those entries too.
`known.new` has a maximum of 50 ids. The summary line counts all of them.
`known.flaky` lists the flaky ids (maximum 50).
`capDrop` is `["cap_dac_override", "cap_dac_read_search"]` when the root permission drop is active, and `null` otherwise.
`reruns` is an array of `{ name, exit, passed, failed, seconds }`, one for each rerun. It is empty when nothing was rerun.
`rerunSkipped` is a short reason, for example `"time budget"`.
The `workspaces` array also has an entry named `scripts` for the `test:scripts` step.

## Add a known failure

1. Run the command and find the new id in the output (`NEW  <id>`).
2. Find the cause. Add the id only when the cause is in the environment, not in the code.
3. Add an entry to `scripts/e-known-failures.json`.

```json
{ "id": "<exact id>", "class": "catalog-drift", "reason": "<one line: why it fails here>", "since": "2026-12-16" }
```

The classes are:

- `catalog-drift`: the test pins a model that left models.dev.
- `env`: any other environment cause. The reason must say what the cause is.

The class `root-eacces` no longer exists. The root permission drop makes it obsolete.
A test that passes on the rerun is flaky. Do not list it.

The file has the schema `e-known-failures/v1`. Ids must be unique and the reason must not be empty.
The command exits with code 2 when the file is not valid.

## Remove a known failure

Delete the entry when the test passes again (the command prints `FIXED  <id>`).
Use `--strict` to make this a failing check.

## Self-test

`node --test scripts/e-verify.test.mjs` runs the parser, compare and preflight tests.
It does not build, does not run `test.sh` and does not use the network.
It runs inside `npm run test:scripts`.
