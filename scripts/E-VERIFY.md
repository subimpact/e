# e-verify

`node scripts/e-verify.mjs` builds the repository, runs the full test suite, and compares the failed tests with a list of known failures.
The command is red only for a NEW failure.

## What the command does

1. Preflight. The command refuses to run in these cases:
   - A git operation is in progress (`CHERRY_PICK_HEAD`, `MERGE_HEAD`, `REVERT_HEAD`, `rebase-merge`, `rebase-apply`, `sequencer`).
   - `fd` or `fdfind` is not on PATH. Without it, 24 find tests fail.
   - `rg` is not on PATH.
   - `scripts/e-known-failures.json` is not valid.
2. Build with `npm run build:offline`. Use `--skip-build` to skip this step.
3. Run every test unit one at a time: `npm run test:scripts` and `npm run test --workspace=<dir>` for each workspace that has a `test` script.
   A failure in one unit never stops the next unit.
   The plain `npm test` stops all workspaces when `test:scripts` fails, so e-verify does not use it.
4. Parse each failed test into an id: `<workspace dir>/<file relative to the workspace> > <full test name>`.
5. Compare the set of ids with the known failures. Write `.artifacts/verify-report.json` and `.artifacts/verify-test.log`.
   The build output goes to `.artifacts/verify-build.log`.

The test units run with the same isolation as `test.sh` (own HOME, XDG directories, no API keys).
`e-verify.mjs` holds a copy of the `test.sh` environment. Update both files together when `test.sh` changes.
`TMPDIR`, `TMP` and `TEMP` of the caller are removed. The test root is always under `/tmp`.
With a test root under `/root`, about 20 more tests fail, so this rule gives every caller the same result.

## Fail closed

These cases count as a NEW failure with an id like `packages/x > (suite error: <first line>)`:

- A suite that failed to load, an unhandled error, or a timeout (20 minutes for each unit).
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
| 3 | Preflight refusal (git operation, missing `fd`, `fdfind` or `rg`). |
| 4 | The build failed. |

## Options

- `--strict`: also exit 1 when a listed failure now passes (`known.fixed` is not empty).
- `--skip-build`: skip the build. The report has no build step and has `"build": "skipped"`.
- `--log <path>`: write the full test log to this path. The default is `.artifacts/verify-test.log`.

## Report

`.artifacts/verify-report.json` has the fields `commit`, `startedAt`, `mode`, `steps`, `known` and `workspaces`.
The command writes it on every exit path.
A step that did not run is not in `steps`. The last step in `steps` has `ok: false` when the run failed.
The test step summary has this exact form: `<P> passed, <F> failed (<K> known, <N> new)`.
F counts every failed test, known and new.
`known.fixed` lists the known ids that did not fail in a unit that ran to the end.
It also lists ids of tests that no longer exist, so remove those entries too.
`known.new` has a maximum of 50 ids. The summary line counts all of them.
The `workspaces` array also has an entry named `scripts` for the `test:scripts` step.

## Add a known failure

1. Run the command and find the new id in the output (`NEW  <id>`).
2. Find the cause. Add the id only when the cause is in the environment, not in the code.
3. Add an entry to `scripts/e-known-failures.json`.

```json
{ "id": "<exact id>", "class": "root-eacces", "reason": "<one line: why it fails here>", "since": "2026-12-15" }
```

The classes are:

- `root-eacces`: the test makes a file or directory read-only with chmod and expects a write error. Root ignores the file modes.
- `catalog-drift`: the test pins a model that left models.dev.
- `env`: any other environment cause. The reason must say what the cause is.

The file has the schema `e-known-failures/v1`. Ids must be unique and the reason must not be empty.
The command exits with code 2 when the file is not valid.

## Remove a known failure

Delete the entry when the test passes again (the command prints `FIXED  <id>`).
Use `--strict` to make this a failing check.

## Self-test

`node --test scripts/e-verify.test.mjs` runs the parser, compare and preflight tests.
It does not build, does not run `test.sh` and does not use the network.
It runs inside `npm run test:scripts`.
