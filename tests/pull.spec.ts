/**
 * The download path end to end, with `fetch` stubbed: no network, but the real
 * write → extract → manifest flow runs against a temp directory.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Manifest, pull } from "../extensions/arxiv/pull.ts";
import type { ArxivMeta } from "../extensions/types.ts";
import { makeTar } from "./helpers/fixtures.ts";

const META: ArxivMeta = {
	id: "9999.99999",
	version: "v1",
	title: "Teacher–Student Gaps Are Not Enough",
	authors: ["Tong Zhang", "Zhou Liu"],
	abstract: "On-policy distillation …",
	categories: ["cs.LG", "cs.AI"],
	published: "2026-09-28T14:49:13Z",
	absUrl: "https://arxiv.org/abs/9999.99999v1",
	pdfUrl: "https://arxiv.org/pdf/9999.99999v1",
	htmlUrl: "https://arxiv.org/html/9999.99999v1",
};

const PDF_BYTES = Buffer.from("%PDF-1.7 fake pdf body");
const SOURCE_ARCHIVE = gzipSync(
	makeTar([
		{ name: "main.tex", content: "\\documentclass{article}\\begin{document}hi\\end{document}" },
		{ name: "figures/plot.pdf", content: "pdf" },
		{ name: "cgd_references.bib", content: "@article{x}" },
		{ name: "../escape.tex", content: "evil" },
	]),
);

/** Records every requested URL so reuse and force can be asserted. */
function stubFetch(payloads: Record<string, Buffer>): { fetch: typeof fetch; calls: string[] } {
	const calls: string[] = [];
	const impl: typeof fetch = async (input) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		calls.push(url);
		const match = Object.entries(payloads).find(([key]) => url.includes(key));
		if (!match) return new Response("not found", { status: 404, statusText: "Not Found" });
		return new Response(new Uint8Array(match[1]), { status: 200 });
	};
	return { fetch: impl, calls };
}

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "pi-arxiv-pull-"));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("first pull", () => {
	it("writes the pdf, extracts the source and records a manifest", async () => {
		const stub = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });

		const result = await pull(META, { destDir: dir, version: "v1", fetchImpl: stub.fetch, libVersion: "test" });

		expect(result.pdfPath && existsSync(result.pdfPath)).toBe(true);
		expect(result.extracted).toEqual(expect.arrayContaining(["main.tex", "cgd_references.bib"]));
		expect(result.absPath && existsSync(result.absPath)).toBe(true);
		expect(existsSync(result.manifestPath)).toBe(true);
		expect(result.reused).toEqual([]);
	});

	it("refuses a traversal entry and says so", async () => {
		const stub = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });

		const result = await pull(META, { destDir: dir, version: "v1", fetchImpl: stub.fetch });

		expect(result.skippedTraversal).toEqual(["../escape.tex"]);
		expect(result.warnings.some((warning) => /unsafe archive entry/.test(warning.message))).toBe(true);
		expect(existsSync(join(dir, "..", "escape.tex"))).toBe(false);
	});

	it("records hashes, outputs and the library version", async () => {
		const stub = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });
		const result = await pull(META, { destDir: dir, version: "v1", fetchImpl: stub.fetch, libVersion: "test" });

		// Read it back so the assertion covers what was actually written.
		const manifest = JSON.parse(await readFile(result.manifestPath, "utf8")) as Manifest;

		expect(manifest.id).toBe("9999.99999");
		expect(manifest.version).toBe("v1");
		expect(manifest.sha256.pdf).toHaveLength(64);
		expect(manifest.sha256.source).toHaveLength(64);
		expect(manifest.toolchain["pi-arxiv"]).toBe("test");
		expect(manifest.outputs.pdf).toBe("9999.99999.pdf");
	});
});

describe("resume downloads", () => {
	it("resumes a partial artifact with Range and reports progress", async () => {
		const firstHalf = PDF_BYTES.subarray(0, 8);
		const secondHalf = PDF_BYTES.subarray(8);
		const pdfPath = join(dir, "9999.99999.pdf");
		await writeFile(`${pdfPath}.part`, firstHalf);
		await writeFile(`${pdfPath}.part.json`, JSON.stringify({ url: META.pdfUrl, etag: '"v1"' }));
		const ranges: string[] = [];
		const progress: Array<{ receivedBytes: number; resumed: boolean; percent?: number | undefined }> = [];
		const fetchImpl: typeof fetch = async (_input, init) => {
			const headers = new Headers(init?.headers);
			if (headers.get("range")) ranges.push(headers.get("range") as string);
			return new Response(new Uint8Array(secondHalf), {
				status: 206,
				headers: { "content-range": `bytes=${firstHalf.length}-${PDF_BYTES.length - 1}/${PDF_BYTES.length}`, etag: '"v1"' },
			});
		};

		const result = await pull(META, {
			destDir: dir,
			parts: ["pdf"],
			fetchImpl,
			onProgress: (item) => progress.push(item),
		});

		expect(ranges).toEqual([`bytes=${firstHalf.length}-`]);
		expect(await readFile(pdfPath)).toEqual(PDF_BYTES);
		expect(existsSync(`${pdfPath}.part`)).toBe(false);
		expect(existsSync(`${pdfPath}.part.json`)).toBe(false);
		expect(progress.at(-1)).toMatchObject({ receivedBytes: PDF_BYTES.length, resumed: true, percent: 100 });
		expect(result.pdfPath).toBe(pdfPath);
	});

	it("restarts when a server returns an invalid Content-Range", async () => {
		const partial = Buffer.from("partial");
		const complete = PDF_BYTES;
		const pdfPath = join(dir, "9999.99999.pdf");
		await writeFile(`${pdfPath}.part`, partial);
		await writeFile(`${pdfPath}.part.json`, JSON.stringify({ url: META.pdfUrl }));
		let calls = 0;
		const fetchImpl: typeof fetch = async () => {
			calls++;
			if (calls === 1)
				return new Response(new Uint8Array(Buffer.from("wrong")), { status: 206, headers: { "content-range": "bytes=0-4/5" } });
			return new Response(new Uint8Array(complete), { status: 200 });
		};

		await pull(META, { destDir: dir, parts: ["pdf"], fetchImpl });
		expect(calls).toBe(2);
		expect(await readFile(pdfPath)).toEqual(complete);
	});

	it("restarts after an unsatisfiable range response", async () => {
		const partial = Buffer.from("partial");
		const pdfPath = join(dir, "9999.99999.pdf");
		await writeFile(`${pdfPath}.part`, partial);
		await writeFile(`${pdfPath}.part.json`, JSON.stringify({ url: META.pdfUrl }));
		let calls = 0;
		const fetchImpl: typeof fetch = async (_input, init) => {
			calls++;
			if (new Headers(init?.headers).has("range")) return new Response(null, { status: 416, statusText: "Range Not Satisfiable" });
			return new Response(new Uint8Array(PDF_BYTES), { status: 200 });
		};

		await pull(META, { destDir: dir, parts: ["pdf"], fetchImpl });
		expect(calls).toBe(2);
		expect(await readFile(pdfPath)).toEqual(PDF_BYTES);
	});
	it("keeps a partial file when the response stream is interrupted", async () => {
		const partial = Buffer.from("partial");
		const fetchImpl: typeof fetch = async () => {
			let chunks = 0;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (chunks++ === 0) controller.enqueue(new Uint8Array(partial));
					else controller.error(new Error("connection dropped"));
				},
			});
			return new Response(stream, { status: 200 });
		};

		await expect(pull(META, { destDir: dir, parts: ["pdf"], fetchImpl })).rejects.toThrow("connection dropped");
		expect(await readFile(join(dir, "9999.99999.pdf.part"))).toEqual(partial);
		expect(existsSync(join(dir, "9999.99999.pdf.part.json"))).toBe(true);
	});
});

describe("repeat pull", () => {
	it("makes no requests and reports what it reused", async () => {
		const first = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });
		const initial = await pull(META, { destDir: dir, version: "v1", fetchImpl: first.fetch });

		const second = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });
		const again = await pull(META, { destDir: dir, version: "v1", fetchImpl: second.fetch });

		expect(second.calls).toEqual([]);
		expect(again.reused.some((path) => path.endsWith(".pdf"))).toBe(true);
		expect(again.reused.some((path) => path.endsWith(".tar.gz"))).toBe(true);
		expect(again.manifest.sha256.pdf).toBe(initial.manifest.sha256.pdf);
	});

	it("re-downloads files whose contents no longer match their manifest hashes", async () => {
		const first = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });
		const initial = await pull(META, { destDir: dir, version: "v1", fetchImpl: first.fetch });
		const pdfPath = join(dir, "9999.99999.pdf");
		const archivePath = join(dir, "9999.99999-src.tar.gz");
		await writeFile(pdfPath, "corrupt pdf");
		await writeFile(archivePath, "corrupt source");

		const repair = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });
		const result = await pull(META, { destDir: dir, version: "v1", fetchImpl: repair.fetch });

		expect(repair.calls).toHaveLength(2);
		expect(await readFile(pdfPath)).toEqual(PDF_BYTES);
		expect(await readFile(archivePath)).toEqual(SOURCE_ARCHIVE);
		expect(result.manifest.sha256.pdf).toBe(initial.manifest.sha256.pdf);
		expect(result.manifest.sha256.source).toBe(initial.manifest.sha256.source);
	});

	it("does not reuse artifacts whose recorded URLs belong to another version", async () => {
		const first = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });
		await pull(META, { destDir: dir, version: "v1", fetchImpl: first.fetch });
		const nextMeta = { ...META, version: "v2", pdfUrl: META.pdfUrl.replace("v1", "v2") };
		const second = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });

		const result = await pull(nextMeta, { destDir: dir, version: "v2", fetchImpl: second.fetch });

		expect(second.calls).toHaveLength(2);
		expect(result.manifest.urls.pdf).toBe(nextMeta.pdfUrl);
		expect(result.manifest.urls.source).toContain("v2");
	});

	it("re-downloads when forced", async () => {
		const first = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });
		await pull(META, { destDir: dir, version: "v1", fetchImpl: first.fetch });

		const forced = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });
		await pull(META, { destDir: dir, version: "v1", force: true, fetchImpl: forced.fetch });

		expect(forced.calls).toHaveLength(2);
	});
});

describe("part selection", () => {
	it("downloads PDF and source concurrently when enabled", async () => {
		let active = 0;
		let maximum = 0;
		const fetchImpl: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			active++;
			maximum = Math.max(maximum, active);
			await new Promise((resolve) => setTimeout(resolve, 25));
			active--;
			return new Response(new Uint8Array(url.includes("/pdf/") ? PDF_BYTES : SOURCE_ARCHIVE), { status: 200 });
		};

		await pull(META, { destDir: dir, fetchImpl, downloadConcurrency: 2 });
		expect(maximum).toBe(2);
	});

	it("fetches only what was asked for", async () => {
		const stub = stubFetch({ "/pdf/": PDF_BYTES, "/e-print/": SOURCE_ARCHIVE });

		const result = await pull(META, { destDir: dir, parts: ["pdf"], fetchImpl: stub.fetch });

		expect(result.pdfPath).toBeDefined();
		expect(result.sourceDir).toBeUndefined();
		expect(stub.calls).toHaveLength(1);
	});
});

describe("failure handling", () => {
	it("propagates cancellation instead of writing a success manifest", async () => {
		const controller = new AbortController();
		const fetchImpl: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/e-print/")) {
				controller.abort();
				throw new Error("request aborted");
			}
			return new Response(new Uint8Array(PDF_BYTES), { status: 200 });
		};

		await expect(pull(META, { destDir: dir, signal: controller.signal, fetchImpl, downloadConcurrency: 1 })).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(existsSync(join(dir, "9999.99999.pdf"))).toBe(true);
		expect(existsSync(join(dir, "abs.md"))).toBe(false);
		expect(existsSync(join(dir, "manifest.json"))).toBe(false);
	});

	it("does not create the destination when already aborted", async () => {
		const controller = new AbortController();
		controller.abort();

		await expect(pull(META, { destDir: join(dir, "cancelled"), signal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(existsSync(join(dir, "cancelled"))).toBe(false);
	});

	it("falls back to the alternate source endpoint", async () => {
		const fetchImpl: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("export.arxiv.org")) return new Response(new Uint8Array(SOURCE_ARCHIVE), { status: 200 });
			return new Response("temporary source failure", { status: 503, statusText: "Unavailable" });
		};

		const result = await pull(META, { destDir: dir, parts: ["source"], fetchImpl });
		expect(result.sourceDir).toBe(join(dir, "source"));
		expect(result.warnings.some((warning) => /retrying via/.test(warning.message))).toBe(true);
	});
	it("reports an HTTP failure as a warning instead of throwing", async () => {
		const stub = stubFetch({});

		const result = await pull(META, { destDir: dir, parts: ["source"], fetchImpl: stub.fetch });

		expect(result.warnings.some((warning) => warning.level === "warn" && /source download failed/.test(warning.message))).toBe(true);
		expect(result.sourceDir).toBeUndefined();
	});
});

describe("e-print shapes", () => {
	it("renders optional metadata fields in abs.md", async () => {
		const meta = {
			...META,
			updated: "2026-10-01T00:00:00Z",
			doi: "10.1234/example",
			journalRef: "Example Journal",
			comment: "Camera-ready",
		};
		const result = await pull(meta, { destDir: dir, parts: ["abs"], fetchImpl: stubFetch({}).fetch });
		const abs = await readFile(result.absPath as string, "utf8");
		expect(abs).toContain("**DOI:** 10.1234/example");
		expect(abs).toContain("**Journal ref:** Example Journal");
		expect(abs).toContain("**Comment:** Camera-ready");
	});
	it("normalises a single gzipped .tex into source/main.tex", async () => {
		const stub = stubFetch({ "/e-print/": gzipSync(Buffer.from("\\documentclass{article}")) });

		const result = await pull(META, { destDir: dir, parts: ["source"], fetchImpl: stub.fetch });

		expect(result.extracted).toEqual(["main.tex"]);
		expect(result.warnings.some((warning) => /single gzipped \.tex/.test(warning.message))).toBe(true);
		expect(await readFile(join(dir, "source", "main.tex"), "utf8")).toBe("\\documentclass{article}");
	});

	it("normalises a plain .tex e-print into source/main.tex", async () => {
		const stub = stubFetch({ "/e-print/": Buffer.from("\\documentclass{article}") });

		const result = await pull(META, { destDir: dir, parts: ["source"], fetchImpl: stub.fetch });

		expect(result.extracted).toEqual(["main.tex"]);
		expect(await readFile(join(dir, "source", "main.tex"), "utf8")).toBe("\\documentclass{article}");
	});
	it("keeps an unrecognised container instead of guessing", async () => {
		const stub = stubFetch({ "/e-print/": Buffer.from("not an archive at all") });

		const result = await pull(META, { destDir: dir, parts: ["source"], fetchImpl: stub.fetch });

		expect(result.extracted).toEqual(["source.bin"]);
		expect(result.warnings.some((warning) => /unrecognised e-print container/.test(warning.message))).toBe(true);
	});
});
