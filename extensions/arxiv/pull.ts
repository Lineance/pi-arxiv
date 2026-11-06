/**
 * Download PDF / e-print source / metadata for one paper and record a manifest
 * that makes the whole directory reproducible and auditable.
 */

import { open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { ArxivMeta, ConvertStats, ConvertWarning } from "../types.ts";
import { ensureDir, exists, readText, sha256File, sha256Text, sizeOf, writeFileQueued } from "../util/fsx.ts";
import { fetchWithRetry, type HttpOptions } from "../util/http.ts";
import { extractTarGzToDir, extractTarToDir } from "../util/tar.ts";

export type PullPart = "pdf" | "source" | "abs";

export interface DownloadProgress {
	artifact: "pdf" | "source";
	receivedBytes: number;
	totalBytes?: number | undefined;
	bytesPerSecond?: number | undefined;
	etaMs?: number | undefined;
	percent?: number | undefined;
	resumed: boolean;
}

export interface PullOptions {
	destDir: string;
	parts?: PullPart[] | undefined;
	version?: string | undefined;
	force?: boolean | undefined;
	timeoutMs?: number | undefined;
	signal?: AbortSignal | undefined;
	/** Recorded in the manifest for provenance. */
	libVersion?: string | undefined;
	/** Injectable for tests; defaults to the global fetch. */
	fetchImpl?: typeof fetch | undefined;
	onRetry?: HttpOptions["onRetry"];
	onProgress?: ((progress: DownloadProgress) => void) | undefined;
	downloadConcurrency?: number | undefined;
}

/**
 * `manifest.json` is a documented contract rather than a string bag: every field
 * a reader may rely on is typed, so a typo or a missing write is a compile error.
 */
export interface Manifest {
	id: string;
	version: string;
	title: string;
	authors: string[];
	fetchedAt: string;
	urls: {
		abs: string;
		pdf: string;
		source: string;
	};
	sha256: {
		pdf?: string | undefined;
		source?: string | undefined;
		abs?: string | undefined;
	};
	toolchain: {
		"pi-arxiv"?: string | undefined;
		pandoc?: string | undefined;
		pdftoppm?: string | undefined;
	};
	outputs: {
		pdf?: string | undefined;
		source?: string | undefined;
		sourceFiles?: number | undefined;
		abs?: string | undefined;
		markdown?: string | undefined;
		conversion?: ConvertStats | undefined;
	};
	warnings: ConvertWarning[];
}

export interface PullResult {
	id: string;
	version: string;
	destDir: string;
	pdfPath?: string | undefined;
	sourceDir?: string | undefined;
	absPath?: string | undefined;
	extracted: string[];
	skippedTraversal: string[];
	warnings: ConvertWarning[];
	manifestPath: string;
	manifest: Manifest;
	reused: string[];
}

const DEFAULT_TIMEOUT_MS = 600_000;

/** Keep slow e-print transfers alive; the caller's timeout is an overall per-attempt budget. */
function attemptTimeoutMs(timeoutMs: number): number {
	return Math.max(15_000, Math.min(timeoutMs, 600_000));
}

interface DownloadState {
	url: string;
	etag?: string | undefined;
	lastModified?: string | undefined;
}

interface DownloadOptions extends HttpOptions {
	timeoutMs: number;
	artifact: DownloadProgress["artifact"];
	onProgress?: PullOptions["onProgress"];
}

function sidecarPath(path: string): string {
	return `${path}.part.json`;
}

async function readDownloadState(path: string): Promise<DownloadState | undefined> {
	try {
		const parsed = JSON.parse(await readFile(path, "utf8")) as DownloadState;
		return typeof parsed.url === "string" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function totalFromResponse(response: Response, received: number): number | undefined {
	const range = response.headers.get("content-range");
	const rangeMatch = range ? /\/(\d+)$/.exec(range) : undefined;
	if (rangeMatch?.[1]) return Number(rangeMatch[1]);
	const length = Number(response.headers.get("content-length"));
	return Number.isFinite(length) && length >= 0 ? received + length : undefined;
}

function emitProgress(
	options: DownloadOptions,
	received: number,
	total: number | undefined,
	resumed: boolean,
	sample: { time: number; bytes: number },
): void {
	const now = Date.now();
	if (now - sample.time < 250 && received !== total) return;
	const bytesPerSecond = ((received - sample.bytes) / Math.max(1, now - sample.time)) * 1000;
	sample.time = now;
	sample.bytes = received;
	const percent = total && total > 0 ? Math.min(100, (received / total) * 100) : undefined;
	const etaMs = total && bytesPerSecond > 0 ? Math.max(0, ((total - received) / bytesPerSecond) * 1000) : undefined;
	options.onProgress?.({
		artifact: options.artifact,
		receivedBytes: received,
		...(total !== undefined ? { totalBytes: total } : {}),
		bytesPerSecond,
		...(percent !== undefined ? { percent } : {}),
		...(etaMs !== undefined ? { etaMs } : {}),
		resumed,
	});
}

async function downloadToFile(url: string, target: string, options: DownloadOptions): Promise<void> {
	const partial = `${target}.part`;
	const stateFile = sidecarPath(target);
	let received = await sizeOf(partial);
	let state = await readDownloadState(stateFile);
	if (received <= 0 || !state || state.url !== url) {
		received = 0;
		state = undefined;
		await rm(partial, { force: true });
		await rm(stateFile, { force: true });
	}

	const headers: Record<string, string> = { accept: "*/*", "accept-encoding": "identity", ...options.headers };
	const resumed = received > 0;
	if (resumed) {
		// biome-ignore lint/complexity/useLiteralKeys: HTTP header names are represented as dynamic keys.
		headers["range"] = `bytes=${received}-`;
		const validator = state?.etag ?? state?.lastModified;
		if (validator) headers["if-range"] = validator;
	}

	let response: Response;
	try {
		response = await fetchWithRetry(url, { ...options, timeoutMs: attemptTimeoutMs(options.timeoutMs), headers });
	} catch (error) {
		if (resumed && error instanceof Error && /HTTP 416/.test(error.message)) {
			await rm(partial, { force: true });
			await rm(stateFile, { force: true });
			return await downloadToFile(url, target, { ...options, headers: { ...options.headers } });
		}
		throw error;
	}

	const rangeStart = /^bytes=(\d+)-/.exec(response.headers.get("content-range") ?? "")?.[1];
	const append = resumed && response.status === 206 && rangeStart === String(received);
	if (resumed && response.status === 206 && !append) {
		await rm(partial, { force: true });
		await rm(stateFile, { force: true });
		return await downloadToFile(url, target, { ...options, headers: { ...options.headers } });
	}
	if (resumed && !append) {
		received = 0;
		await rm(partial, { force: true });
	}
	const total = totalFromResponse(response, received);
	const nextState: DownloadState = {
		url,
		...(response.headers.get("etag") ? { etag: response.headers.get("etag") as string } : state?.etag ? { etag: state.etag } : {}),
		...(response.headers.get("last-modified")
			? { lastModified: response.headers.get("last-modified") as string }
			: state?.lastModified
				? { lastModified: state.lastModified }
				: {}),
	};
	await writeFile(stateFile, `${JSON.stringify(nextState, null, 2)}\n`);
	await ensureDir(target.substring(0, Math.max(target.lastIndexOf("/"), target.lastIndexOf("\\"))));
	const handle = await open(partial, append ? "a" : "w");
	const startedAt = Date.now();
	const sample = { time: startedAt, bytes: received };
	try {
		if (!response.body) {
			const buffer = Buffer.from(await response.arrayBuffer());
			if (buffer.length === 0) throw new Error(`empty response for ${url}`);
			await handle.write(buffer);
			received += buffer.length;
			emitProgress(options, received, total, append, sample);
		} else {
			const reader = response.body.getReader();
			try {
				while (true) {
					options.signal?.throwIfAborted();
					const part = await reader.read();
					if (part.done) break;
					if (part.value?.byteLength) {
						await handle.write(part.value);
						received += part.value.byteLength;
						emitProgress(options, received, total, append, sample);
					}
				}
			} finally {
				reader.releaseLock();
			}
		}
	} finally {
		await handle.close();
	}
	if (received === 0) throw new Error(`empty response for ${url}`);
	emitProgress(options, received, total, append, { time: 0, bytes: 0 });
	await rm(target, { force: true });
	await rename(partial, target);
	await rm(stateFile, { force: true });
}

/**
 * How arXiv serves an e-print: a `.tar.gz`, a bare gzipped `.tex`, or (rarely)
 * an uncompressed `.tex`. We normalise all three into `sourceDir` and report
 * which shape we saw instead of guessing.
 */
async function saveSource(buffer: Buffer, sourceDir: string): Promise<{ files: string[]; skipped: string[]; note?: string }> {
	await ensureDir(sourceDir);

	const looksGzipped = buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
	const looksTar = buffer.length > 262 && buffer.subarray(257, 262).toString("ascii") === "ustar";

	if (!looksGzipped && looksTar) {
		// Uncompressed tar
		const result = await extractTarToDir(buffer, sourceDir);
		return { files: result.files, skipped: result.skipped };
	}

	if (looksGzipped) {
		const tar = gunzipSync(buffer);
		const looksLikeTar = tar.length > 262 && tar.subarray(257, 262).toString("ascii") === "ustar";
		if (!looksLikeTar) {
			await writeFileQueued(join(sourceDir, "main.tex"), tar);
			return { files: ["main.tex"], skipped: [], note: "e-print was a single gzipped .tex; wrote source/main.tex" };
		}
		const result = await extractTarGzToDir(buffer, sourceDir);
		return { files: result.files, skipped: result.skipped };
	}

	if (/^\s*\\documentclass|^\s*%/.test(buffer.subarray(0, 200).toString("utf8"))) {
		await writeFileQueued(join(sourceDir, "main.tex"), buffer);
		return { files: ["main.tex"], skipped: [], note: "e-print was a single .tex; wrote source/main.tex" };
	}

	// Unknown container: keep the raw payload so nothing is silently lost.
	await writeFileQueued(join(sourceDir, "source.bin"), buffer);
	return { files: ["source.bin"], skipped: [], note: "unrecognised e-print container; kept as source/source.bin" };
}

function renderAbsMarkdown(meta: ArxivMeta): string {
	const parts = [
		`# ${meta.title}`,
		"",
		`**arXiv:** [${meta.id}${meta.version ?? ""}](${meta.absUrl}) · **PDF:** ${meta.pdfUrl} · **HTML:** ${meta.htmlUrl}`,
		"",
		`**Authors:** ${meta.authors.join(", ") || "n/a"}`,
		`**Categories:** ${meta.categories.join(", ") || "n/a"}`,
	];
	if (meta.published) parts.push(`**Published:** ${meta.published}`);
	if (meta.updated) parts.push(`**Updated:** ${meta.updated}`);
	if (meta.doi) parts.push(`**DOI:** ${meta.doi}`);
	if (meta.journalRef) parts.push(`**Journal ref:** ${meta.journalRef}`);
	if (meta.comment) parts.push(`**Comment:** ${meta.comment}`);
	parts.push("", "## Abstract", "", meta.abstract, "");
	return `${parts.join("\n")}`.replace(/\n{3,}/g, "\n\n");
}

export async function readPaperManifest(path: string): Promise<Manifest | undefined> {
	if (!(await exists(path))) return undefined;
	try {
		return JSON.parse(await readText(path)) as Manifest;
	} catch {
		return undefined;
	}
}

function sourceUrl(meta: ArxivMeta, version: string): string {
	return `https://arxiv.org/e-print/${meta.id}${version}`;
}

function alternateSourceUrl(meta: ArxivMeta, version: string): string {
	return `https://export.arxiv.org/e-print/${meta.id}${version}`;
}

async function matchesManifestArtifact(
	path: string,
	previousUrl: string | undefined,
	expectedUrl: string,
	previousHash: string | undefined,
	force: boolean,
): Promise<boolean> {
	if (force || previousUrl !== expectedUrl || !previousHash || !/^[a-f0-9]{64}$/i.test(previousHash)) return false;
	if ((await sizeOf(path)) <= 0) return false;
	return (await sha256File(path)) === previousHash.toLowerCase();
}

/** Fetch the requested parts into `destDir` and (re)write `manifest.json`. */
export async function pull(meta: ArxivMeta, options: PullOptions): Promise<PullResult> {
	options.signal?.throwIfAborted();
	const parts = options.parts ?? ["pdf", "source", "abs"];
	const version = options.version && options.version !== "latest" ? options.version : (meta.version ?? "");
	const { destDir } = options;
	const sourceDir = join(destDir, "source");
	const manifestPath = join(destDir, "manifest.json");
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const downloadOptions: Omit<DownloadOptions, "artifact"> = {
		timeoutMs,
		retries: 0,
		signal: options.signal,
		fetchImpl: options.fetchImpl,
		onRetry: options.onRetry,
		onProgress: options.onProgress,
	};

	const warnings: ConvertWarning[] = [];
	const reused: string[] = [];

	await ensureDir(destDir);
	options.signal?.throwIfAborted();
	const previousManifest = await readPaperManifest(manifestPath);
	options.signal?.throwIfAborted();
	const manifest: Manifest = previousManifest ?? {
		id: meta.id,
		version: version || "latest",
		title: meta.title,
		authors: meta.authors,
		fetchedAt: new Date().toISOString(),
		urls: { abs: meta.absUrl, pdf: meta.pdfUrl, source: sourceUrl(meta, version) },
		sha256: {},
		toolchain: {},
		outputs: {},
		warnings: [],
	};
	options.signal?.throwIfAborted();
	manifest.id = meta.id;
	manifest.version = version || "latest";
	manifest.title = meta.title;
	manifest.authors = meta.authors;
	manifest.fetchedAt = new Date().toISOString();
	manifest.urls = {
		abs: previousManifest?.urls?.abs ?? meta.absUrl,
		pdf: previousManifest?.urls?.pdf ?? meta.pdfUrl,
		source: previousManifest?.urls?.source ?? sourceUrl(meta, version),
	};
	manifest.sha256 = previousManifest?.sha256 ?? {};
	manifest.toolchain = previousManifest?.toolchain ?? {};
	manifest.outputs = previousManifest?.outputs ?? {};
	manifest.warnings = previousManifest?.warnings ?? [];
	if (options.libVersion) manifest.toolchain["pi-arxiv"] = options.libVersion;

	const result: PullResult = {
		id: meta.id,
		version: manifest.version,
		destDir,
		extracted: [],
		skippedTraversal: [],
		warnings,
		manifestPath,
		manifest,
		reused,
	};

	const pdfPath = join(destDir, `${meta.id}.pdf`);
	const pdfUrl = meta.pdfUrl;
	const pdfReusable = parts.includes("pdf")
		? await matchesManifestArtifact(pdfPath, previousManifest?.urls?.pdf, pdfUrl, previousManifest?.sha256?.pdf, options.force ?? false)
		: false;
	const pdfDownloadTask =
		parts.includes("pdf") && !pdfReusable && (options.downloadConcurrency ?? 2) > 1
			? (async (): Promise<Error | undefined> => {
					try {
						await downloadToFile(pdfUrl, pdfPath, { ...downloadOptions, artifact: "pdf" });
						return undefined;
					} catch (error) {
						return error instanceof Error ? error : new Error(String(error));
					}
				})()
			: undefined;

	const archive = join(destDir, `${meta.id}-src.tar.gz`);
	const archiveUrl = sourceUrl(meta, version);
	const sourceReusable = parts.includes("source")
		? await matchesManifestArtifact(
				archive,
				previousManifest?.urls?.source,
				archiveUrl,
				previousManifest?.sha256?.source,
				options.force ?? false,
			)
		: false;
	const sourceDownloadTask =
		parts.includes("source") && !sourceReusable && (options.downloadConcurrency ?? 2) > 1
			? (async (): Promise<Error | undefined> => {
					await Promise.resolve();
					try {
						await downloadToFile(archiveUrl, archive, { ...downloadOptions, artifact: "source" });
						return undefined;
					} catch (firstError) {
						const fallbackUrl = alternateSourceUrl(meta, version);
						if (fallbackUrl === archiveUrl) return firstError instanceof Error ? firstError : new Error(String(firstError));
						warnings.push({ rule: "pull", level: "info", message: `source endpoint failed; retrying via ${fallbackUrl}` });
						try {
							await downloadToFile(fallbackUrl, archive, { ...downloadOptions, artifact: "source" });
							return undefined;
						} catch (fallbackError) {
							return fallbackError instanceof Error ? fallbackError : new Error(String(fallbackError));
						}
					}
				})()
			: undefined;

	if (parts.includes("pdf")) {
		options.signal?.throwIfAborted();
		const reusable = pdfReusable;
		if (reusable) {
			reused.push(pdfPath);
		} else if (pdfDownloadTask) {
			const pdfError = await pdfDownloadTask;
			if (pdfError) throw pdfError;
		} else {
			await downloadToFile(pdfUrl, pdfPath, { ...downloadOptions, artifact: "pdf" });
		}
		options.signal?.throwIfAborted();
		result.pdfPath = pdfPath;
		manifest.sha256.pdf = await sha256File(pdfPath);
		manifest.urls.pdf = pdfUrl;
		manifest.outputs.pdf = `${meta.id}.pdf`;
		options.signal?.throwIfAborted();
	}

	if (parts.includes("source")) {
		try {
			if (sourceReusable) {
				reused.push(archive);
			} else if (sourceDownloadTask) {
				const sourceError = await sourceDownloadTask;
				if (sourceError) throw sourceError;
			} else {
				try {
					await downloadToFile(archiveUrl, archive, { ...downloadOptions, artifact: "source" });
				} catch (firstError) {
					const fallbackUrl = alternateSourceUrl(meta, version);
					if (fallbackUrl === archiveUrl) throw firstError;
					warnings.push({ rule: "pull", level: "info", message: `source endpoint failed; retrying via ${fallbackUrl}` });
					await downloadToFile(fallbackUrl, archive, { ...downloadOptions, artifact: "source" });
				}
			}
			options.signal?.throwIfAborted();
			const buffer = await readFile(archive);
			options.signal?.throwIfAborted();
			// A prior interrupted/invalid pull may have left source.bin or a partial
			// extraction behind. Rebuild the directory from the verified archive.
			await rm(sourceDir, { recursive: true, force: true });
			const saved = await saveSource(buffer, sourceDir);
			options.signal?.throwIfAborted();
			if (
				!saved.files.some((file) => file.toLowerCase().endsWith(".tex")) &&
				/^(?:<\?xml\b|<(?:feed|html|!doctype)\b)/i.test(buffer.subarray(0, 512).toString("utf8").trimStart())
			) {
				throw new Error("e-print response contained no LaTeX .tex file");
			}
			if (saved.note) warnings.push({ rule: "pull", level: "info", message: saved.note });
			if (saved.skipped.length > 0) {
				warnings.push({
					rule: "pull",
					level: "warn",
					message: `refused ${saved.skipped.length} unsafe archive entr${saved.skipped.length === 1 ? "y" : "ies"} (path traversal)`,
				});
			}
			result.extracted = saved.files;
			result.skippedTraversal = saved.skipped;
			result.sourceDir = sourceDir;
			manifest.sha256.source = await sha256File(archive);
			manifest.urls.source = archiveUrl;
			manifest.outputs.source = "source/";
			manifest.outputs.sourceFiles = saved.files.length;
		} catch (error) {
			options.signal?.throwIfAborted();
			warnings.push({ rule: "pull", level: "warn", message: `source download failed: ${(error as Error).message}` });
		}
	}

	if (parts.includes("abs")) {
		options.signal?.throwIfAborted();
		const absPath = join(destDir, "abs.md");
		const body = renderAbsMarkdown(meta);
		if (options.force || sha256Text(body) !== manifest.sha256.abs) {
			await writeFileQueued(absPath, body);
			manifest.sha256.abs = sha256Text(body);
		} else {
			reused.push(absPath);
		}
		result.absPath = absPath;
		manifest.outputs.abs = "abs.md";
	}

	manifest.warnings = warnings;
	options.signal?.throwIfAborted();
	await writeFileQueued(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	options.signal?.throwIfAborted();
	return result;
}
