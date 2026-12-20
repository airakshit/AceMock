# AGENTS.md — Ace Mock document pipeline

This file is the working guide for anyone (human or AI) changing the document
processing pipeline. Read it before editing `src/inngest/functions/`.

## Stack in one line

Next.js App Router · Drizzle/Postgres · Supabase Storage · Inngest · Sharp ·
PDFium WASM (`@hyzyla/pdfium`) · `file-type` · `heic-decode` · Gemini for OCR.

V1 lives alone under `src/inngest/functions/`. **New work goes
in `v1/` only.** V1/V2 remain registered for old runs; do not extend them.

## V1 pipeline

```mermaid
flowchart TD
  UI[processDocumentAction] -->|v1/document/extract| ED[extract-document]
  ED -->|inspect: file-type + PDFium page count| PC[v1/preprocess-page/preprocessing<br/>no page rendered]
  ED -->|reconcile file_pages pending| DB[(Postgres)]
  ED -->|one child per page| PP[process-page]
  PP --> PRE[preprocess-page<br/>prepare ONE page -> grayscale JPEG]
  PP --> OCR[ocr-page<br/>2-stage Gemini OCR + figures]
  ED -->|all pages done| EQ[merge-entities<br/>stitch + resolve + save]
  EQ --> DB
```

### Entry and exit

- **Entry event:** `v1/document/extract` (`extract-document/events.ts`).
- **Entry/exit function:** `extractDocument` (`extract-document/func.ts`),
  Inngest id `extract-functions`.
- The UI calls `documentsService.processDocument`, which sets the document to
  `queued` and emits the event above.
- `extractDocument` sets `processing_files`, fans out pages, then invokes
  `mergeEntities`, which owns the final `completed` / `failed` status.
- `v1/document/merge-entities` is the standalone trigger of the merge stage only. Do not
  send it to start a document; use `v1/document/extract`.

### Page-level work

- `v1/preprocess-page/preprocessing.ts` owns OCR input preparation: `inspectFile()` sniffs
  the real type and counts pages without rendering; `preparePage()` prepares
  **exactly one** page to a single grayscale JPEG.
- `preprocess-page/func.ts` (`preprocessPage`) downloads the source, calls
  `preparePage`, uploads the JPEG and caches metadata. It is the unit that
  replaced the old "render every page into memory" step.
- `process-page/func.ts` (`processPage`) is a compact per-page wrapper:
  `preprocessPage` → `ocrPage` → returns a small summary to the parent.
- Preprocessing and OCR overlap *across* pages: page B can render while page A
  is waiting on Gemini. Within a page they are sequential, because OCR needs the
  normalized image.

## Where things live

| Concern | Location |
| --- | --- |
| Entry event + orchestrator | `v1/extract-document/` |
| OCR input preparation (type sniff, grayscale JPEG) | `v1/preprocess-page/preprocessing.ts` |
| Single-page Inngest wrapper | `v1/preprocess-page/` |
| Per-page preprocess + OCR wrapper | `v1/process-page/` |
| Two-stage OCR, schemas, figures | `v1/ocr-page/` |
| Stitch, path identity, pairing | `v1/stitch/` |
| Merge / resolver / context / save | `v1/merge-entities/` |
| Document/code DB access | `src/features/documents/repositories/` |
| Storage paths | `src/lib/supabase/storage-paths.ts` |
| Storage client | `src/features/shared/storage-service.ts` |
| DB schema | `src/db/schemas/documents/` |

### Important repositories

Use the repository layer; do not query Drizzle tables from Inngest functions
unless a repository method is genuinely missing.

- `documentRepository.queries.getDocumentWithFiles(db, documentId, userId)`
  — ownership-checked document + files.
- `documentRepository.queries.findFilePagesByFileIds(db, fileIds)`
  — page rows for reconciliation.
- `documentRepository.commands.createManyFilePages(...)`
- `documentRepository.commands.deleteFilePagesByIds(...)`
- `documentRepository.commands.updateFileProcessingStatusByFileId(...)`
- `documentRepository.commands.updateFilePage(...)` / `updateFilePageStatusByPageId(...)`
- `documentRepository.commands.upsertExtractionStep(...)`
- `documentRepository.queries.getExtractionStep(...)` / `getPageExtractionSteps(...)`

## File inspection rule

`extract-document` downloads each uploaded file once and calls
`inspectFile(buffer)` from `v1/preprocess-page/preprocessing.ts`:

- **Real type, not the declared MIME.** `file-type` sniffs the magic bytes, so a
  renamed `.jpg` that is really a PDF is processed as a PDF.
- **PDF page count from metadata only.** PDFium opens the document and reads
  `getPageCount()`. No page is rendered and no bitmap is allocated.
- **Clear rejection.** An unopenable/password-protected/damaged PDF throws
  `UnsupportedFileError`; a PDF over `MAX_PDF_PAGES` (100) is rejected there too.
- **Images are always one page** and are not decoded during inspection.

A page count is required before `file_pages` rows exist. A rejected file is
marked `failed` individually; the other files still proceed. Do not replace the
real page count with a filename/declared-MIME heuristic.

## File-page invariants

- Only files with `upload_status = 'uploaded'` are counted and processed; rows
  from a failed/in-flight upload are left untouched.
- One `file_pages` row per `(fileId, pageNo)` in `1..pageCount`.
- New rows are created with the DB default `ocr_status = 'pending'`.
- **Existing rows are reused.** `planFilePages` keeps their ids, which keeps
  `extraction_steps` caches and completed OCR attached.
- Duplicate rows and rows above a shrunken page count are deleted via
  `deleteFilePagesByIds` (cascades page-scoped extraction steps).
- There is **no DB unique constraint on `(file_id, page_no)`**, so reconciliation
  must stay in `planFilePages`; do not "just insert" without checking.
- A failed/unsupported file is marked `failed` individually; other files still
  proceed.

## Preprocessing contract

`v1/preprocess-page/preprocessing.ts` has two public entry points:

- `inspectFile(buffer)` → `{ mime, pageCount }`, no rendering.
- `preparePage(buffer, pageIndex)` → one grayscale JPEG + metadata. `pageIndex`
  is 0-based; images accept only `0`, PDFs are range-checked.

What `preparePage` does:

- **PDF:** read the page size in points, render at **300 DPI** capped at 12 MP,
  flatten onto white and convert to grayscale. There is no further cleanup.
- **Image (JPEG/PNG/WebP/TIFF/AVIF/HEIC):** sniff/decode (HEIC via
  `heic-decode`), rotate using the PP-LCNet_x1_0_doc_ori model
  (`src/lib/page-orientation/`) — its highest-probability class always wins,
  no confidence threshold — flatten onto white, convert to grayscale and resize
  the long edge to 3000 px without enlarging. There is no further cleanup.
- **Encode once, at the end**, as grayscale JPEG (`quality: 90`, mozjpeg). No
  PNG, no WebP, no text-layer extraction, no display/thumbnail copies.
- **Return a JSON-safe trace.** Every `OcrPage` carries `preprocessing`:
  `pipelineVersion`, sniffed `sourceMime`, `pageIndex`/`pageNumber`,
  `orientation { applied, angle, source, confidence }`,
  `source { width, height, pdf | image }`, `output` and `encode`. It is
  persisted in `extraction_steps.step_output` and logged on the
  `Preprocess page completed` line. When adding a preprocessing decision, add
  it to this trace so the pipeline stays auditable.
- **Never trim.** Trimming shifts coordinates away from the original file the
  user sees and behaves unpredictably on photos.

`preprocessPage` must stay idempotent:

- Cache key: `extraction_steps` row with
  `stepName = "preprocess-page"`, `pageId`, `fileId`,
  `fnVersion = V1_FN_VERSION` (4), and `pipelineVersion = "v1"`.
- If the cache row exists, the versions match and the object still exists in
  storage, it returns the cached metadata without downloading or rendering.
- Otherwise it downloads the original, calls `preparePage(source, pageNo - 1)`,
  uploads to the deterministic path from
  `PDFStoragePathsRetriever.getDocumentFilePageSourceUrl(userId, documentId,
  fileId, "jpg", pageNo)` and writes the cache row.

**Never pass a page `Buffer` through an Inngest step boundary.** Download,
prepare and upload happen inside one `step.run`; only metadata/paths leave it.

## Version bumps

V1 has **one version identity**, in `v1/version.ts`:

| Constant | Value | Stored as |
| --- | --- | --- |
| `V1_PIPELINE_VERSION` | `"v1"` | `pipelineVersion` on every preprocess result / cache row |
| `V1_FN_VERSION` | `4` | `extraction_steps.fn_version` and `file_pages.fn_version` |

Every v1 step (preprocess-page, ocr-page, merge-entities) imports these; do not
reintroduce per-step counters. Bump `V1_FN_VERSION` to invalidate all v1 caches
at once. Keep `V1_PIPELINE_VERSION` as `"v1"` — it is the pipeline identity, not
a revision number.

Page-level caches are reusable only at the current version. Document-level
caches use the same version and are read from `extraction_steps`.

## Inngest conventions

- Function ids are stable. The parent entry is `extract-functions`; page/OCR
  functions end with `-v1`.
- `extractDocument` concurrency is keyed by document with `limit: 1`; a
  re-trigger queues instead of racing the active run.
- `preprocessPage` and `ocrPage` have their own concurrency limits. Tune those,
  not the parent, for provider rate limits.
- `step.invoke` is used for fan-out/fan-in. Each invoke id must be unique:
  `process-page-${pageId}`, `preprocess-page-${pageId}`, `ocr-page-${pageId}`.
- `processPage` returns a compact result on purpose. Do not return the full OCR
  payload (`parsedData`, figures) to `extractDocument`; it is already persisted
  in `extraction_steps` and rebuilt by the merge stage.
- Function failures mark the document `failed` via `onFailure`.

### Scaling note

The current design does one child run per page, which is fine for normal
documents. Two known limits to revisit for very large PDFs:

1. Every page worker downloads the original PDF. A future file-level batched
   worker (one download, bounded-memory page loop) would cut bandwidth.
2. A parent with thousands of `step.invoke` calls can hit per-run step limits.
   At that point move to event fan-out plus a completion counter/aggregator.

Neither change should compromise the invariant: **only one page is decoded at a
time**.

## OCR and merge (do not break these contracts)

- `ocr-page` writes cleaned `ocrText`, `ocrStatus`, `survivedValidation`,
  `isRelevant`, `fnVersion` to `file_pages`.
- Stage-1 `pageMeta { layout, columnCount, readingOrder }` is filled FIRST,
  before any transcription: the model commits to the page's layout and to the
  order its regions are read, and `entities` must follow that order (columns
  end-to-end, tables row by row). It is required in the JSON schema and carried
  through the merge into the page result; Zod stays tolerant (missing/garbage
  degrades to single-column / 1 / `[]`) so a non-compliant page still parses.
- Boundary contract: the model emits `top { firstLabelPath, continuation }`
  and `bottom { lastLabelPath, lastPieceCutOff }`. `top.cutoff` is DERIVED
  (`continuation != null`) and is never accepted from the model. Unlabelled page-top content is
  `top.continuation` — the entity shape MINUS `path` — and must never appear in
  `entities`; a labelled continuation is an ordinary entity. The bottom edge
  carries no content of its own.
- `top.continuation.continues` says WHAT the break cut (`question-text`,
  `solution-text`, `option-text`, `more-options`, `answer-row`, `passage`) and
  never appears on an entity. It is binding evidence, not decoration: with
  `option-text` the stitcher appends to the last printed option instead of
  opening a slot; a stem fragment whose previous page did NOT report a cut goes
  to the resolver instead of being glued onto a completed question; other
  content binds but is flagged `continuation-without-cut`. Option text that no
  free slot can hold is appended to the last option, never dropped.
- Stage-1 `options` is an ordered `[{ label, text }]` list: any subset, labels
  optional, page-split allowed (the tail arrives in the next page's
  `top.continuation.options`). It is normalized to the A–D slots once, by
  `optionLabelIndex` + positional fill; the stitcher places continuation
  options into the next free slot instead of overwriting one.
- **File identity is part of every stitching key.** Files restart their own
  page numbers, domain segments, sections and printed labels, so the path tree
  and every fold key must include `fileId` (or be reached through the pairing
  map). A cross-file attach is only legal inside a paired solutions paper →
  question paper. Two question papers that print the same labels are separate
  tests: never merge them, never inherit one's stem into the other, never bind
  one's answer row to the other's question. A file that prints options is a
  question paper whatever its name says.
- It caches stage outputs in `extraction_steps` under the page id.
- `merge-entities` rebuilds the full page set from `file_pages` +
  `extraction_steps`, retries pages that are not complete, then stitches,
  resolves, maps figures and inserts questions.
- Any page-scoped step name used with `merge-entities` caches must be part of
  `V1_STEP_NAMES` (`v1/index.ts`). Add it there first.

### Extraction-step unique-index gotcha

`extraction_steps` has:

- page-scoped unique: `(document_id, file_id, page_id, step_name) WHERE page_id IS NOT NULL`
- document-scoped unique: `(document_id, step_name) WHERE page_id IS NULL`

That means a document-level row with `fileId` set but `pageId = NULL` still
collides across files. Do not attempt per-file document-level cache rows; use a
page-scoped row or extend the schema/index deliberately.

## Status model

`documents.processing_status`:

`queued → processing_files → extracting_questions → merging_questions → completed | failed`

`document_files.processing_status`: `pending → running → completed | failed`

`file_pages.ocr_status`: `pending → running → completed | failed`

`extractDocument` marks files `completed` once preprocessing is done for every
usable file; OCR failures are retried by `mergeEntities`. The final document
status is set by `mergeEntities` (or by `extractDocument.onFailure`).

## Adding or changing work

### Change page normalization

1. Edit `v1/preprocess-page/preprocessing.ts`.
2. Bump `V1_FN_VERSION` in `v1/version.ts` (invalidates every v1 cache).
3. Add/adjust a test under `tests/` (generated buffers preferred; no env
   needed).
4. Mention the visual/OCR impact in the PR.

### Add a per-page extraction step

1. Add the step name to `V1_STEP_NAMES` (`v1/index.ts`).
2. Persist with `upsertExtractionStep` using `documentId`, `fileId`, `pageId`.
3. Read it back with `getExtractionStep`, checking `fnVersion`.
4. Keep the step output JSON-safe and small.

### Change OCR/stitching

Do not touch the preprocessing flow unless necessary. See
`DocExtraction.md` for the historical Q28 sub-part/figure-inheritance notes and
the V1 OCR/stitch test inventory.

## Testing

```powershell
npx tsc --noEmit
npx vitest run tests/v1
npx vitest run tests/v1-preprocess.test.ts tests/v1-page-plan.test.ts
```

Some pre-existing type errors exist outside V1 (`src/features/documents/service.ts`,
upload/V1 files). Filter `tsc` output to the files you changed.

Tests must not require live env vars. `v1/preprocess-page/preprocessing.ts` deliberately does
not import the server env or storage clients; keep it that way so image tests
can run with generated buffers.

## Local running

```powershell
npm run dev
npm run inngest:dev
```

Inngest app: `src/app/api/inngest/route.ts`. Register every new function there.

## Do not

- Do not reintroduce “download the PDF and render all pages in memory”.
- Do not render a page inside the DB/reconciliation steps.
- Do not insert duplicate `file_pages` rows on a re-trigger.
- Do not delete and recreate page rows casually — it discards OCR/figures.
- Do not put a `Buffer` in `step.run` output or event data.
- Do not let a single unsupported file take down every other file.
- Do not add a document-scoped cache keyed by `fileId`; the unique index ignores
  `fileId` when `pageId` is null.
- Do not add PNG/WebP output, `trim()`, text-layer extraction or display copies
  to `v1/preprocess-page/preprocessing.ts`. OCR input is one grayscale JPEG per
  page.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
