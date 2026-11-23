/**
 * Output files: files the agent writes so the model can use output it was not shown in full, such as
 * the full text of truncated bash output. They go to the OS temp directory.
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Output can carry private data, so only the user may read the files. */
const OUTPUT_FILE_MODE = 0o600;

/** Where streamed output ended up: a complete file, or why it could not be saved. */
export type OutputFileResult = { kind: "saved"; path: string } | { kind: "failed"; error: string };

/**
 * An output file written while output streams in. Open and write failures (full disk, quota, unwritable
 * temp dir) never throw: they arrive later as stream events, and an unhandled one would crash the
 * process. The first failure drops the file instead, and `close()` reports why.
 */
export interface OutputFileStream {
	/** `saved` while writing has not failed; the file is complete only once `close()` resolves. */
	readonly result: OutputFileResult;
	write(data: string | Uint8Array): void;
	/** Flush and close the file. Never rejects. */
	close(): Promise<OutputFileResult>;
}

/** Open a new output file `<tmpdir>/<prefix>-<random hex><extension>` for streamed output. */
export function createOutputFileStream(prefix: string, extension: string): OutputFileStream {
	const path = join(tmpdir(), `${prefix}-${randomBytes(8).toString("hex")}${extension}`);
	// `wx` never follows a link someone else placed at the path.
	const stream: WriteStream = createWriteStream(path, { mode: OUTPUT_FILE_MODE, flags: "wx" });
	let result: OutputFileResult = { kind: "saved", path };
	let opened = false;
	let removed: Promise<void> | undefined;
	stream.once("open", () => {
		opened = true;
	});
	stream.on("error", (cause) => {
		if (result.kind === "saved") result = { kind: "failed", error: cause.message };
		// A partial file would pass for the full output. A failed open (`wx` found a file) leaves
		// the path alone: whatever is there is not ours.
		if (opened) removed ??= rm(path, { force: true }).catch(() => {});
	});
	// `close`, not `finish`: closing the descriptor can still fail (delayed ENOSPC or EDQUOT on quota,
	// NFS or FUSE file systems), and that error comes after `finish`. It always comes before `close`.
	const closed = new Promise<void>((resolve) => stream.once("close", resolve));
	return {
		get result() {
			return result;
		},
		write(data) {
			// Not after a failure, and not after `close()`: a write after `end()` would fail the file.
			if (result.kind === "saved" && stream.writable) stream.write(data);
		},
		async close() {
			// A stream destroyed by an error is already closing; `end()` would do nothing.
			if (!stream.destroyed) stream.end();
			await closed;
			await removed;
			return result;
		},
	};
}
