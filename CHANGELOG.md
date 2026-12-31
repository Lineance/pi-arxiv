# Changelog

## 0.1.7

- Stop registering per-tool `promptGuidelines`: tools remain self-describing, but no arXiv rules are injected into the system prompt.

## Unreleased

## 0.1.4

- Add the repository metadata required by npm Trusted Publishing.

## 0.1.3

- Fix the release workflow's setup-node inputs so the npm publish job can start.

## 0.1.2

- Align the coverage floor with the lowest supported Node 22 CI lane so release verification uses the actual cross-version baseline.

## 0.1.1

- Serialize background Markdown conversions so pandoc jobs do not compete for resources.
- Extend download timeouts, stream large responses, retry alternate arXiv source endpoints, and remove stale partial source extractions.
- Retry LaTeX conversion without citeproc when bibliography processing fails.

- Split `/arxiv` into `search`, `pull`, `read`, `markdown`, `status`, and `diff` actions; retain bare-id shorthand as a pull alias.
- Make `arxiv_pull` download-only. Add session-scoped background Markdown conversion and job status tools.
- Add `arxiv_read` for HTML-first section reading and PDF page text/image output, defaulting to text.
- Write generated Markdown beside the PDF at `<papersDir>/<id>/<id>.md`; keep legacy source-directory Markdown discoverable.
- Add `parse5` for HTML section parsing, use `sax` for namespace-aware Atom feeds, and update the paper-pipeline skill for the explicit workflow.

## 0.1.0

Initial release.

- `arxiv_lookup` — id / URL / title → metadata via the Atom API (serialized, ≥3 s apart).
- `arxiv_pull` — PDF + LaTeX e-print + `abs.md` + `manifest.json`, then optional conversion.
- `paper_markdown` — convert any local LaTeX source directory to clean Markdown.
- `paper_toolchain` — report pandoc / pdftoppm / pdftotext availability.
- `/arxiv` command with `--force`, `--no-convert`, `--no-figures`, `--dir=`, `--version=`.
- Rule pipeline that repairs what pandoc gets wrong:
  - LaTeX counter replay → correct `\ref` numbers (`Equation 13`, `Appendix D.2`).
  - Rebuilds `\multirow`/`\multicolumn` tables from the `tabular` source.
  - Merges two-level table headers into GFM-compatible headers.
  - Restores captions pandoc dropped (`wrapfigure`) and classifies
    `\captionsetup{type=table}` inside figure floats as tables.
  - Restores abstracts dropped by custom document classes.
  - Numbers headings from the LaTeX section outline.
  - Rewrites `equation`/`align`/`gather` into KaTeX-compatible `$$` blocks.
  - Expands project macros (`\metricpm`, `\metricbest`, …) inside table cells.
- In-tree tar/gzip extraction with path-traversal refusal; no runtime npm dependencies.
- Shared HTTP layer: per-attempt timeout, bounded retry with backoff for transient
  failures (connect timeouts, resets, DNS, 408/429/5xx); fast-fail on other 4xx.
- `papers_index` — corpus inventory and health report (missing artifacts, stale
  Markdown, corrupt manifest, pre-`<id>/` layout). Read-only.

- Conversion cache: a second conversion of unchanged source is skipped. The cache
  records the source digest, the pandoc version, and the options that affect the
  output, so it is invalidated by a source edit (or rename), a toolchain upgrade,
  or a changed table mode / figure setting — and not by a checkout or by the
  converter's own output. `paper_markdown` and `arxiv_pull` accept `force`.

### Tooling

- Tests run on vitest, with coverage thresholds pinned to the floor CI reaches.
- `knip` gates dead exports and unused dependencies.
- `.githooks/pre-commit` runs `verify`; `.githooks/commit-msg` enforces
  Conventional Commits.
- `.github/workflows/ci.yml` verifies on Node 22 and 24, plus Windows, and tries
  to fetch a full-size fixture through this package's own pipeline.
- Deployment notes: the command flag is `--papers-dir` (corpus root) and the
  `arxiv_pull` parameter is `destDir` (one paper's directory); these were
  previously both called `dir` with different meanings.
