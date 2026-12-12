# ExtractionSteps.md — Inngest v3 Functions: End-to-End Step Reference

**Repository:** `D:\Projects\ace-mock`  
**Purpose:** Document every step of the v3 Inngest extraction pipeline, what each step does, its inputs/outputs, every nuance, and how to debug/point at errors.  
**Status:** Reference only — do not treat as implementation spec unless cross-checked against source.

---

## 0. Architecture Overview

### 0.1 The three (four) v3 functions

All v3 functions are registered in `src/app/api/inngest/route.ts` and built on the shared client in `src/inngest/client.ts` (`new Inngest({ id: "ace-mock-app-id" })`).

| Function | File | Event trigger | Inngest id | Role |
|---|---|---|---|---|
| `extractDocument` | `src/inngest/functions/v3/extract-document/func.ts` | `v3/document/extract` | `extract-functions` | **Parent / entry point.** Loads the document, inspects each file (`file-type` + PDFium page count, no render), reconciles `file_pages`, fans out `processPage` per page, then invokes question extraction. |
| `preprocessPageV3` | `src/inngest/functions/v3/preprocess-page/func.ts` | `v3/page/preprocess` | `preprocess-page-v3` | Prepares **one** page into a grayscale JPEG (300 DPI PDF render or 3000 px image), uploads it, caches metadata. |
| `processPageV3` | `src/inngest/functions/v3/process-page/func.ts` | `v3/page/process` | `process-page-v3` | Per-page wrapper: `step.invoke(preprocessPage)` → `step.invoke(ocrPage)` and returns a compact summary. |
| `ocrPageV3` | `src/inngest/functions/v3/ocr-page/func.ts` | `v3/page/ocr` | `ocr-page-v3` | Two-stage OCR of a single page image: Stage 1 text/LaTeX + one page boundary (`top`/`bottom`; the edge check is derived from it), Stage 2 figure bounding boxes + merge. |
| `mergeEntitiesV3` | `src/inngest/functions/v3/merge-entities/func.ts` | `v3/document/merge-entities` | `merge-entities-from-document-v3` | Reads all pages, fetches cached OCR results, merges/stitches across pages, resolves entities via LLM, context-pass review, figure mapping, persists questions. |

### 0.2 Event chain (happy path)

```
UI: DocumentCard → processDocumentAction
    │
    ▼
features/documents/service.ts  --inngest.send(v3/document/extract)-->  extractDocument
    │  (per file: download → file-type sniff + PDFium page count, NO render)
    │  (reconcile file_pages: create missing, delete stale; keep existing ids)
    ▼
step.invoke(process-page-${pageId})  -- one child run per page (fan-out/fan-in)
    │
    ├─ step.invoke(preprocess-page-${pageId}) → v3/preprocess-page/preprocessing.ts
    │     (one page → 300 DPI grayscale JPEG / 3000 px image → upload → cache metadata)
    │
    └─ step.invoke(ocr-page-${pageId})
          (two-stage Gemini OCR; stage 1 reports the page boundary)
    ▼
step.invoke("merge-entities")  -->  mergeEntitiesV3
    │  (reuses completed pages; retries failed ones)
    ▼
merge → stitch → resolver → context-pass → figures → save questions → mark completed
```

**Entry point rule:** the UI must emit `v3/document/extract` (`extractDocument`,
id `extract-functions`). That is the only event that starts the whole pipeline.
`v3/document/merge` is the standalone trigger of the merge stage
(`mergeEntitiesV3`) and must not be used to start a fresh document — it does
no file inspection, page preparation, or OCR fan-out.

### 0.3 Concurrency & retries (v3)

| Function | Concurrency | Retries | Notes |
|---|---|---|---|
| `extractDocument` | limit 1, key `event.data.documentId` | default (inngest) | One run per document. A re-trigger **queues** behind the active run instead of racing it and double-creating pages. |
| `preprocessPageV3` | limit 4 | 2 | One page per run. Tune this (not the parent) for render CPU/memory. |
| `processPageV3` | limit 6 | 1 | Per-page preprocess + OCR wrapper; parents never hold page bytes. |
| `ocrPageV3` | limit 3 | `TOTAL_RETRIES = 2` | `attempt` param exposed; retries on `OcrEmptyResponseError`, `OcrValidationError` (when `attempt < TOTAL_RETRIES`), `RateLimitError` → `RetryAfterError`. `NonRetriableError` kills the page immediately. |
| `mergeEntitiesV3` | default | default | Invoked by `extractDocument` via `step.invoke`. Also has a standalone `v3/document/merge-entities` trigger for manual merge-stage runs. `onFailure` marks document `failed`. LLM sub-passes (resolver, context-pass) catch their own errors and continue. |

### 0.4 Step caching / `extraction_steps` table

`preprocessPageV3`, `ocrPageV3` and `mergeEntitiesV3` write to `documentRepository.commands.upsertExtractionStep` (the `extraction_steps` table). Key fields: `documentId`, `fileId`, `pageId`, `stepName`, `fnVersion`, `stepInput`, `stepOutput`.

**Version gating is critical:**
- V3 has one version identity in `v3/version.ts`: `V3_FN_VERSION = 4` (stored as `fn_version`) and `V3_PIPELINE_VERSION = "v3"` (stored as `stepOutput.pipelineVersion`). Every v3 step uses these; there are no per-step counters.
- Preprocess page-level rows are reusable only when `fnVersion === 4` **and** `stepOutput.pipelineVersion === "v3"`. To invalidate v3 caches, bump `V3_FN_VERSION`.
- OCR page-level steps are reusable only at `OCR_FN_VERSION` (alias of `V3_FN_VERSION`, currently `4`).
- Document-level steps (stitch-probe, merge-questions, resolver-pass, context-pass, map-figures) are reusable only at `fnVersion === 3`.

**What is cached where:**
- Prepared page JPEG + metadata → `PREPROCESS_PAGE_STEP_NAMES.PREPROCESS_PAGE` (`preprocess-page`)
- OCR page stage-1 → `OCR_PAGE_STEP_NAMES.OCR_STAGE_1` (`ocr-stage-1`)
- OCR page stage-2 → `OCR_PAGE_STEP_NAMES.OCR_STAGE_2` (`ocr-stage-2`)
- OCR page merge → `OCR_PAGE_STEP_NAMES.OCR_MERGE` (`ocr-merge`)
- OCR page figures → `OCR_PAGE_STEP_NAMES.EXTRACT_FIGURES` (`extract-figures`)
- Document stitch probe → `MERGE_ENTITIES_STEP_NAMES.STITCH_PROBE` (`stitch-probe`)
- Document merge → `MERGE_ENTITIES_STEP_NAMES.MERGE_QUESTIONS` (`merge-questions`)
- Document resolver pass → `MERGE_ENTITIES_STEP_NAMES.RESOLVER_PASS` (`resolver-pass`)
- Document context pass → `MERGE_ENTITIES_STEP_NAMES.CONTEXT_PASS` (`context-pass`)
- Document map figures → `MERGE_ENTITIES_STEP_NAMES.MAP_FIGURES` (`map-figures`)

**Debugging nuance:** If you change a prompt/schema but forget to bump `V3_FN_VERSION` in `v3/version.ts`, stale cached stage outputs will be reused and the new behavior will silently not take effect. Always check `fnVersion` on the cached rows when debugging "my change had no effect".

---

## 1. Function: extractDocument (parent / entry point)

**File:** `src/inngest/functions/v3/extract-document/func.ts`  
**Event:** `v3/document/extract` (`EXTRACT_DOCUMENT_EVENT`)  
**Event data:** `{ userId, documentId }`  
**Concurrency:** limit 1, key `event.data.documentId` — a re-trigger queues behind the active run.  
**Steps (in order):**

### Step 1 — `fetch-document-with-files`
**What it does:** `documentRepository.queries.getDocumentWithFiles(db, documentId, userId)` (ownership-checked).
**Nuances:**
- Only files with `upload_status = "uploaded"` are used. Rows from a failed/in-flight upload are never downloaded, counted or marked failed by this run.
- If the document is missing or has no uploaded files → `mark-document-failed-no-files`, status `failed`, return `{ success: false }`.

### Step 2 — `mark-document-processing-files` + `mark-file-running-${fileId}`
**What it does:** Sets `documents.status = "processing_files"`, then sets each uploaded file to `running` individually.

### Step 3 — `inspect-file-${fileId}` (one per file)
**What it does:**
1. `supabaseStorageClient.downloadSingle(file.storagePath)`.
2. `inspectFile(buffer)` from `v3/preprocess-page/preprocessing.ts`:
   - `file-type` sniffs the **real** type from magic bytes (a renamed `.jpg` that is really a PDF is processed as a PDF).
   - PDF: PDFium opens the document and reads `getPageCount()` only. **No page is rendered and no bitmap is allocated.**
   - Images: always one page; not decoded during inspection.
3. Returns `{ mime, pageCount }`.

**Nuances / error sources:**
- **Deterministic rejections are returned, not thrown**, so Inngest does not retry the same bytes: unsupported type, unopenable/password-protected/damaged PDF, PDF with no pages, or a PDF over `MAX_PDF_PAGES` (100). The file is marked `failed` and the other files continue.
- A transient download/inspection error is retried by Inngest; if it still fails, that file is marked `failed` and other files continue.
- The declared upload MIME is never trusted for processing. The sniffed `mime` is what downstream sees.

### Step 4 — `fetch-existing-file-pages` + `reconcile-file-pages`
**What it does:** Reads all `file_pages` rows for the usable files, then `planFilePages(...)`:
- Creates missing rows for `1..pageCount`.
- **Reuses existing rows and their ids**, preserving cached `extraction_steps` and completed OCR.
- Deletes duplicate rows and rows above a shrunken page count via `deleteFilePagesByIds` (cascades page-scoped extraction steps).
- New rows use the DB default `ocr_status = "pending"`.
**Nuances:** There is no DB unique constraint on `(file_id, page_no)`, so reconciliation must stay in `planFilePages`; do not "just insert" on a re-trigger.

### Step 5 — fan-out `process-page-${page.id}` (`step.invoke`, one per page)
**What it does:** Invokes `processPageV3` once per page with `{ userId, documentId, fileId, fileName, pageId, pageNo, storagePath, mimeType }`.
**Nuances:**
- Preprocessing and OCR overlap *across* pages (page B renders while page A waits on Gemini); within a page they are sequential.
- The parent only stores the compact `ProcessPageResult` (ids, path, dimensions, status flags) — never OCR text or image bytes.
- If no pages are planned → `mark-document-failed-no-pages`, status `failed`, return.

### Step 6 — `mark-file-completed-${fileId}` (one per usable file)
**What it does:** Sets each usable file to `completed` once all of its page children returned.
**Nuances:** OCR failures do **not** prevent this; `mergeEntitiesV3` retries failed pages.

### Step 7 — `mark-document-extracting-questions`
**What it does:** Sets `documents.status = "extracting_questions"`.

### Step 8 — `merge-entities` (`step.invoke`)
**What it does:** Invokes `mergeEntitiesV3` with `{ userId, documentId }` and waits for it.
**Nuances:**
- This is `step.invoke`, not `step.sendEvent`: the parent barrier waits for the merge stage, and the merge stage owns the final `completed` / `failed` status.
- `mergeEntitiesV3` rebuilds the full page set from `file_pages` + `extraction_steps`, so it does not re-OCR pages that completed above.
- Any unhandled parent failure runs `onFailure`, which marks the document `failed`.

---

## 1a. Function: preprocessPageV3

**File:** `src/inngest/functions/v3/preprocess-page/func.ts`  
**Event:** `v3/page/preprocess` (`PREPROCESS_PAGE_EVENT`) — normally reached via `step.invoke` from `processPageV3`  
**Event data:** `{ userId, documentId, fileId, fileName, pageId, pageNo, storagePath, mimeType }`  
**Concurrency:** 4 | **Retries:** 2

### Cache check — `check-preprocess-cache`
Looks up `extraction_steps` with `stepName = "preprocess-page"`, the page/file/document ids, `fnVersion === 3` and `stepOutput.pipelineVersion === "v3"`. It also verifies the JPEG still exists in storage. A hit skips download/render entirely.

### `render-and-upload-page` (one step)
1. Downloads the **original** upload (never modified).
2. `preparePage(source, pageNo - 1)` → exactly one grayscale JPEG + metadata.
3. Uploads to the deterministic path from `PDFStoragePathsRetriever.getDocumentFilePageSourceUrl(userId, documentId, fileId, "jpg", pageNo)` with `upsert: true`, `contentType: "image/jpeg"`.
**Nuance:** the page `Buffer` never crosses the step boundary — only paths and metadata leave this step.

### `cache-preprocess-result`
Upserts `{ width, height, storagePath, contentType, pipelineVersion, preprocessing }` into `extraction_steps`. Cache-write failure is warn-only.

---

## 1b. Function: processPageV3

**File:** `src/inngest/functions/v3/process-page/func.ts`  
**Event:** `v3/page/process` (`PROCESS_PAGE_EVENT`) — normally reached via `step.invoke` from `extractDocument`  
**Concurrency:** 6 | **Retries:** 1

1. `step.invoke(preprocess-page-${pageId})` → prepared JPEG path.
2. `step.invoke(ocr-page-${pageId})` with that JPEG path.
3. Returns the compact `ProcessPageResult` (`pageId`, `fileId`, `pageNo`, `storagePath`, `width`, `height`, `status`, `survivedValidation`, `isRelevant`).

---

### Preprocessing module — `v3/preprocess-page/preprocessing.ts`

Not an Inngest step itself; called by `inspectFile` (step 3 above) and `preparePage` (inside `preprocessPageV3`).

- `inspectFile(buffer)` → `{ mime, pageCount }`. Real type + PDF page count only; renders nothing.
- `preparePage(buffer, pageIndex)` → one grayscale JPEG + metadata. `pageIndex` is 0-based; images accept only `0`, PDFs are range-checked (`RangeError` otherwise).
- **PDF:** page size in points → render at **300 DPI** capped at **12 MP** → flatten onto white → grayscale. No further cleanup.
- **Image:** sniff/decode (HEIC via `heic-decode`), rotate by the PP-LCNet_x1_0_doc_ori model — its highest-probability class always wins, no confidence threshold — flatten white, grayscale, long edge to **3000 px** without enlarging. No further cleanup.
- **One grayscale JPEG encode at the end** (`quality: 90`, mozjpeg). No PNG/WebP, never extract the PDF text layer, never create display/thumbnail copies.
- `PIPELINE_VERSION = "v3"`. PDFium documents are destroyed in a `finally`; a failed PDFium init is not cached forever.
- **`preprocessing` trace:** every result carries a JSON-safe `preprocessing` object with `pipelineVersion`, `sourceMime`, `pageIndex`/`pageNumber`, `orientation { applied, angle, source, confidence }`, `source { width, height, pdf | image }`, `output` and `encode`. It is persisted in `step_output` and logged with the `Preprocess page completed` line, so you can see exactly which path (model vs fallback, resize, encode) was used.

**Debugging:** cached `preprocess-page` rows are invalidated by the version bump. If a prepared image looks stale, check `fnVersion`, `pipelineVersion` and `preprocessing.orientation` on the row.

---

## 2. Function: ocrPageV3

**File:** `src/inngest/functions/v3/ocr-page/func.ts`  
**Event:** `v3/page/ocr` (`PAGE_OCR_EVENT`)  
**Event data:** `{ userId, documentId, fileId, fileName, pageId, pageNo, storagePath }`  
**Returns:** `OcrPageResult & { extractedFigures?: ExtractedFigure[] }`  
**Concurrency:** 3 | **Retries:** `TOTAL_RETRIES = 2` (so up to 3 attempts total)

**OCR_FN_VERSION = 4** (alias of `V3_FN_VERSION`) — bumping it invalidates every v3 cache, including cached stage outputs.

### Step 0 — `update-file-ocr-status`
**What it does:** `documentRepository.commands.updateFilePageStatusByPageId(db, pageId, "running")`.  
**Nuances:** Sets `file_pages.ocr_status = "running"`. If this fails, the page stays in whatever prior status was.

### Step 0.5 — `check-page-extraction-steps`
**What it does:** `documentRepository.queries.getPageExtractionSteps(db, pageId)`, filters rows where `fnVersion === OCR_FN_VERSION`, returns a map `stepName → { stepOutput, fnVersion }`.  
**Nuances:**
- This is the **cache lookup** for stage-1, stage-2, merge, and figures outputs.
- Only same-`OCR_FN_VERSION` rows are honored; older rows are ignored (so a version bump forces re-OCR).
- Returned map drives all subsequent "found in extraction_steps; skipping LLM call" shortcuts.

### Step 1 — `get-page-access-url`
**What it does:** `supabaseStorageClient.getPageAccessUrl(storagePath)` → signed URL for the page image.  
**Nuances:** This URL is passed to Gemini as the image input in stages 1 & 2. If storage path is wrong or object missing, the signed URL may still be generated (Supabase signs lazily) but the LLM fetch/download later fails.

### Stage 1 — `llm-ocr-stage-1-text`
**What it does:** Text/LaTeX extraction + boundary detection for the page. The prompt makes the model commit to `pageMeta { layout, columnCount, readingOrder }` FIRST and then extract in that order, so a two-column or tabular page is never read by guessing (see `## PAGE META` in the prompt).  
**Flow:**
1. Check `cachedStepsByName[OCR_STAGE_1]`. If `cachedStage1?.rawText && cachedStage1?.parsed` exist → **skip LLM**, return cached `rawText`, `survivedValidation: true`, `isRelevant`, `boundary`, `data`. Log "Stage 1 found in extraction_steps; skipping LLM call".
2. Else call `llmService.call(structuredTextExtractionPromptV3, undefined, [signedUrl], partialOCRJsonSchema)` → `rawText`.
3. **RateLimitError** → `throw new RetryAfterError(...)` (Inngest-backed retry).
4. Other LLM error → rethrow (will retry per `TOTAL_RETRIES`).
5. If `!rawText && attempt < TOTAL_RETRIES` → `throw new OcrEmptyResponseError(...)` (retriable).
6. `parsePartialStructuredOCR(rawText)` → `{ cleanedText, survivedValidation, validationErrors, parsedStructuredData, entityIndex }`.
   - Parses JSON (with think-tag stripping, code-fence extraction, trailing-comma repair).
   - `nullsToUndefined` → `normalizePartialPage` (drops null/all-null content entities, fills boundary defaults) → `pageSchema.safeParse`.
   - On schema failure: `survivedValidation: false`, `validationErrors`, `entityIndex` (from Zod path `["entities", N, ...]`).
7. If `!cleanedText && attempt < TOTAL_RETRIES` → `throw new OcrEmptyResponseError` (retriable).
8. If `!survivedValidation`:
   - Log full context (validationErrors, entityIndex, rawOutput preview, attempt).
   - If `attempt < TOTAL_RETRIES` → `throw new OcrValidationError(...)` (retriable).
   - Else (final attempt) → **proceed with best-effort text** (non-blocking, warn log).
9. If `survivedValidation && parsedStructuredData` → `upsertExtractionStep(OCR_STAGE_1, ...)` (cache write; failure is warn-only, non-fatal).
10. Return `{ rawText: cleanedText, survivedValidation, isRelevant: parsed?.isRelevant ?? true, boundary: boundaryFromPartial(parsed), data: parsed }`.

**Nuances / error sources — Stage 1:**
- **`attempt` semantics:** Inngest passes `attempt` (0-indexed current attempt). `TOTAL_RETRIES=2` means attempts 0,1,2 (3 total). The condition `attempt < TOTAL_RETRIES` throws on attempts 0 and 1; attempt 2 proceeds best-effort.
- **Empty response vs validation failure:** `OcrEmptyResponseError` is retriable; `OcrValidationError` is retriable only while attempts remain; on the final attempt stage-1 validation failure degrades to best-effort rather than failing the page.
- **Best-effort degradation:** `rawText` may be null on final attempt → downstream `ocrStatus = "failed"`.
- **Cache write is best-effort:** `upsertExtractionStep` failure is caught and logged; it does not fail the page. So a page can re-run stage 1 on every retry if the cache write keeps failing (e.g. DB issue).
- **`sanitizeLatexString`** repairs single-backslash JSON escapes (`\t`, `\f`, `\b`, `\r`, `\n` + LaTeX commands) and `\text{` — if this mishandles your LaTeX, stage-1 JSON may be corrupted before schema parse.

### Stage 2 — `llm-ocr-stage-2-bbox` (conditional)
**Runs only when:** `stage1.survivedValidation && stage1.data` AND `shouldRunStage2` where:
```
shouldRunStage2 = hasContentToAnalyse (entities.length > 0)
               && stage1Data.hasAnyFigure
               && stage2Entities.length > 0
```
`stage2Entities = collectStage2Entities(stage1Data)` — only blocks stage 1 flagged `canNeedFigure !== false`.

**If `!shouldRunStage2`:**
- `mergedData = mergeStage1AndStage2(stage1Data, { items: [] })` (empty stage-2 input).
- Persists `OCR_MERGE` step (unless cached). Skips the Stage 2 LLM call entirely.
- **Nuance:** Stage-1 TEXT issues (`missing_question_text`, `incomplete_question_text`, `missing/incomplete_solution_text`, `missing/incomplete_option_text`) are preserved by the empty merge; a cached `missing_figure` survives too. A page with no figures pays no second LLM cost.

**If stage 2 runs:**
1. Check `cachedStepsByName[OCR_STAGE_2]`. If `cachedStage2?.rawText && cachedStage2?.parsed` → skip LLM, `mergedData = cachedMerge?.mergedData ?? mergeStage1AndStage2(stage1Data, cachedStage2.parsed)`.
2. Else build `stage2Prompt = buildStage2BoundingBoxPrompt(pageNo, stage2Entities)`.
3. `step.run("llm-ocr-stage-2-bbox", ...)` → `llmService.call(stage2Prompt, undefined, [signedUrl], stage2BoundingBoxRootJsonSchema, { reasoningEffort: "medium" })`.
   - **`reasoningEffort: "medium"`** — Gemini OpenAI-compat reasoning level. Valid values: none | low | medium | high. This is deliberate for grounding/label-matching reasoning.
4. `parseStage2BoundingBoxes(stage2Raw)` → JSON parse → `stage2RootSchema.safeParse` → `rescaleNativeGroundingBoxes(items)` (page-wide 0-1000 → 0-1 rescale) → per-item `repairStage2ItemScale` fallback (0-1000 or 0-100 heuristics).
5. If `!stage2Parsed.survivedValidation`:
   - Log + `OcrValidationError`. If `attempt < TOTAL_RETRIES` → throw (retriable). Else → `throw new NonRetriableError(...)` — **page dies here**, no merged output.
6. `mergeStage1AndStage2(stage1Data, stage2Parsed.parsedStructuredData)` → `mergedData`. If `OcrMergeError` → `throw new NonRetriableError(error.message)` (path mismatch = non-retriable).
7. Persist `OCR_STAGE_2` and `OCR_MERGE` steps (cache write; warn-only on failure).

**Nuances / error sources — Stage 2:**
- Stage 2 is **analysis-driven**: it receives only the blocks stage 1 flagged `canNeedFigure` plus their text, and the page image only to localize diagrams. Stage-1 issues are deliberately NOT passed, so the figure verdict is independent.
- `needsFigure=false` clears any boxes stage 2 reported (contradictory output dropped). `noMatchingFigure=true` drops boxes and records `missing_figure`. `needsFigure=true` with no boxes records `missing_figure`.
- **Scale handling:** Native Gemini grounding emits integers 0-1000. `rescaleNativeGroundingBoxes` detects page-wide (ALL boxes integer in [0,1000] with ≥1 value > 1) and rescales to 0-1 fractions once. If not native-scale, `repairStage2ItemScale` divides by 1000 (maxCoord > 100) or 100 (maxCoord > 1.5). Mixed-scale boxes within one response can produce wrong boxes — check `console.warn` messages "[v3-ocr] Native 0-1000 grounding detected" / "Stage-2 boxes look like a 0-1000/0-100 scale".
- **Duplicate stage-2 items (same path):** first kept, rest warned.
- **Stage-2 item for a path stage 1 never transcribed:** ignored whole (no text to attach boxes to).

### Step 3 — `update-page-ocr-result`
**What it does:** `documentRepository.commands.updateFilePage(db, { pageId, fileId, pageNo, ocrText, ocrStatus, ocrModel, survivedValidation, isRelevant, fnVersion: OCR_FN_VERSION })`.  
**Nuances:**
- `ocrStatus = "completed"` if `stage1.rawText` truthy else `"failed"`.
- `survivedValidation = stage1.survivedValidation && !!mergedData` — **both** stage-1 validation AND a successful merge are required. A page with good text but failed stage-2 merge has `survivedValidation = false`.
- `ocrModel = llmService.model` (Gemini 3.5 Flash Lite).
- This is the DB record that `mergeEntitiesV3` reads via `page.ocrText` / `page.ocrStatus` / `page.survivedValidation`.

### Step 4 — `extract-figures-from-page` (conditional)
**Runs only when:** `extraction.survivedValidation && mergedPage && hasResolvedFigures` where `hasResolvedFigures` = any entity block has question/solution/option figures.
1. Check `cachedStepsByName[EXTRACT_FIGURES]`. If cached `extractedFigures` array → skip crop, reuse.
2. Else `step.run("extract-figures-from-page", ...)` → `extractFiguresFromPage(parsedData, signedUrl, pageNo, fileId, userId, documentId, fileName)`.
   - Downloads image from `signedUrl`, crops each bounding box via `computeCropRegion`, uploads PNG to Supabase (`upsert: true`).
   - Figure storage path keyed by entity `pathKey`; pathless page-top fragments keyed under `@start` slot for later stitcher re-binding.
   - Duplicate crops (same figureType + optionKey + overlapping bbox) skipped.
3. Persist `EXTRACT_FIGURES` step (cache write; warn-only on failure).

**Nuances / error sources — figures:**
- `cropAndUploadFigure` does a raw `fetch(signedUrl)` — network failure here throws (not caught inside the step; propagates and fails `ocrPage`).
- `computeCropRegion` can throw "Invalid crop dimensions" if bbox maps to zero-size crop.
- Figures are extracted **after** the page OCR result is persisted; if figure extraction fails, the page OCR text is already saved but figures are missing → `missing_figure` issues downstream.

### Return value
```
{
  pageNo, pageId, fileId,
  rawText, survivedValidation, status ("completed"|"failed"),
  isRelevant, boundary (LoosePageBoundary), parsedData (StructuredPageParseResult|undefined),
  extractedFigures: ExtractedFigure[],
}
```

---

## 3. Page boundary (one report, no edge-check artifact)

There is no hints function, `v3/page/hints` event, `edgeCheck` field, `PageHints` type or second edge answer. Stage 1 reports the page boundary ONCE, in the root `top`/`bottom` objects of `partialOCRJsonSchema`:

- `top.firstLabelPath` / `top.continuation` - the label printed at the top, and the unlabelled content that continues the previous page.
- `bottom.lastLabelPath` / `bottom.lastPieceCutOff` - the last entity's printed path and whether the page stops mid-entity.

`top.cutoff` is DERIVED, never emitted by the model and never accepted from it: the page opens mid-content exactly when `top.continuation` is not null. `pageTopSchema` (`partial-schemas.ts`) builds it in a transform on a `.strict()` top object, so a response that still sends `cutoff` FAILS validation instead of being half-trusted. The derived value travels on the parsed page, on the merged boundary and on `OcrPageResult.boundary`; `stitch/profile.ts` computes `opensCut` from that same single boundary, so two edge readings can never disagree.

---

## 4. Function: mergeEntitiesV3

**File:** `src/inngest/functions/v3/merge-entities/func.ts`  
**Event:** `v3/document/merge-entities` (`MERGE_ENTITIES_EVENT`) — **standalone merge-stage trigger only**. On the normal path `extractDocument` calls this function with `step.invoke`.  
**Event data:** `{ userId, documentId }`  
**Has `onFailure`:** marks document `failed` via `step.run("mark-document-failed-on-error")`.

> Do not send `v3/document/merge` to start a document. It skips inspection, page preparation and OCR fan-out. Send `v3/document/extract` to start the parent pipeline (`extractDocument`, id `extract-functions`).

**Pipeline phases (steps in order):**

### Phase A — Fetch document + pages

#### Step `fetch-document-pages`
**What it does:** `documentQueries.getDocumentWithPages(db, userId, documentId)` → `DocumentWithPagesDTO | null`.  
**Nuances:**
- Returns files each with `pages` array (pageId, pageNo, ocrStatus, ocrText, survivedValidation, isRelevant, storagePath).
- If null / no files → `mark-document-failed-no-files`, status `failed`, return `{ success: false, message: "No files found for document." }`.
- Builds `allDocPages[]` with fields: fileId, fileName, pageId, pageNo, ocrStatus, ocrText, survivedValidation, isRelevant, storagePath.
- If `allDocPages.length === 0` → `mark-document-failed-no-pages`, status `failed`, return.

### Phase B — Retry detection & page filtering (idempotent re-runs)

**Logic (not a named step, inline):**
- `isAlreadyInMerging = docData.processingStatus === "merging_questions"`.
- `pagesToProcess = allDocPages.filter(page => NOT (ocrStatus === "completed" && ocrText non-null && non-empty && survivedValidation !== false))`.
- If `isAlreadyInMerging && pagesToProcess.length === 0` → skip OCR entirely, log "Skipping OCR and resuming directly from merging step." (idempotent resume).
- Else if `pagesToProcess.length > 0`:
  - Step `mark-documents-as-extracting-questions` → status `extracting_questions`.
  - **Fan-out:** `Promise.all(pagesToProcess.map(item => step.invoke('ocr-page-${pageId}', { function: ocrPage, data: {...} })))` — invokes `ocrPageV3` per pending page in parallel (bounded by ocrPage concurrency 3).
  - Results collected into `newResultsMap` keyed by `pageId`.
- Else → log "All pages already completed OCR. Proceeding directly to merge."

**Nuances:**
- `step.invoke` (not `step.sendEvent`) — waits for the invoked function to complete and returns its result (fan-in). This is the synchronization barrier: mergeEntitiesV3 does not proceed until all OCR pages finish.
- A page is considered "already completed" only if ALL four conditions hold. If `survivedValidation === false` but ocrStatus completed, it gets re-OCR'd.
- On re-run after partial failure, only the incomplete pages are re-invoked; completed pages reuse their DB `ocrText`.

### Phase C — Assemble full OCR results + cache reuse

#### Step `fetch-document-extraction-steps`
**What it does:** `documentQueries.getDocumentExtractionSteps(db, documentId)` → all extraction step rows for the document.  
**Nuances:**
- Builds `pageStepsByPageId` (pageId → stepName → stepOutput) and `docStepsByName` (stepName → stepOutput).
- **Version gating:**
  - Page-level rows (`row.pageId` set): reused only if `row.fnVersion !== OCR_FN_VERSION` → `continue` (skip).
  - Document-level rows (`row.pageId` null): reused only if `row.fnVersion !== 3` → `continue`.
- Then builds `allOcrResults[]` for **all** pages (not just newly processed):
  - Newly processed → `newResultsMap.get(page.pageId)`.
  - Cached → reconstruct from DB `ocrText` + page-level step outputs:
    - `rawText = page.ocrText ?? stage1Out?.rawText ?? null`
    - `status = completed/failed` from `page.ocrStatus`
    - `survivedValidation = page.survivedValidation ?? (cachedMerged != null)`
    - `boundary = cachedMerged?.boundary ?? EMPTY_PAGE_BOUNDARY`
    - `parsedData = cachedMerged`
    - `extractedFigures = cachedFigures`

**Nuances / debugging:**
- **Cache-versus-live mismatch:** If a page was OCR'd in a previous run but its `extraction_steps` rows are missing or wrong `fnVersion`, `allOcrResults` falls back to raw DB `ocrText` with no `parsedData` → that page will be flagged as "missing parsed data" (next step) and re-invoked.
- `pagesMissingParsedData` = completed + relevant + `!parsedData`. If any → **re-invoke OCR** for those pages (second fan-out) and `Object.assign(target, res)` to merge recovered fields.

### Phase D — Fail-fast: all pages must succeed

**Inline validation (not a named step):**
- `failedPages = allOcrResults.filter(r => r.status !== "completed" || !r.rawText || r.rawText.trim().length === 0)`.
- If any → `mark-document-failed-incomplete-pages`, status `failed`, **throw `OcrPageFailedError`** (first failed page). This aborts before merging.

**Nuances:**
- `OcrPageFailedError` is thrown (not caught) → triggers `mergeEntitiesV3.onFailure` → document marked `failed`.
- One bad page fails the whole document: no partial question extraction.

### Phase E — Stitch complexity probe

#### Step `build-stitch-probe`
**What it does:**
1. `buildPageProfiles({ files, pages: allOcrResults.map(toPageProfileInput) })` → per-file page profiles (`toPageProfileInput` projects the page boundary and content parts).
2. `buildStreamInputs(profiles)` → streams.
3. `probeComplexity({ files, pages: profiles.map(toProbePage) })` → `ComplexityProbe` (files, streams, cutBoundaries, reprintCollisions, labelRegressions, answerSources, unresolvedPairEdges).
4. `issueCandidates` = sum of `profile.issues.length`.
5. `plan = buildStitchPlan(probe, { issueCandidates })` → `StitchPlan` (tier 0-3, stages, conditionalStages, reasons).
6. `upsertExtractionStep(STITCH_PROBE, fnVersion: MERGE_ENTITIES_FN_VERSION, stepInput: {pageCount, files}, stepOutput: {probe, plan, streams})`. Persist failure is warn-only.
7. Returns `{ probe, plan }`.

**Nuances / debugging:**
- The tier determines how deep the stitching goes (see stitch/probe.ts). Tier 0 = trivial linear; tier 3 = ambiguity → separate-and-flag.
- `plan.reasons` and `probe` are logged: `"Stitch complexity measured." { tier, reasons }`. This is your first signal when stitching behaves unexpectedly — e.g. `reprint-collisions:2` or `label-regressions:1` means tier ≥ 2.

### Phase F — Mark merging + merge OCR questions

#### Step `mark-document-merging-questions`
**What it does:** status `merging_questions`.  
**Nuances:** Status transition before the expensive merge; visible in the documents table.

#### Collect figures
- `allExtractedFigures[]` = concat of `result.extractedFigures` across all pages (from OCR stage outputs).

#### Step `merge-ocr-questions`
**What it does:** `mergeOcrResults(allOcrResults, allExtractedFigures, files)` → `StitchResult { questions, unresolved, warnings, figureScopes, pairing }`.  
**Flow inside `merge-ocr-results.ts`:**
1. Normalize pages; run `planAnswerKeyPathRenames` + `renamePagePaths` → answer-key suffixes demoted from `path` to `answerKey` (e.g. solutions "21(a)" → path ["21"], key A). **This is document-wide and depends on numbering patterns across pages/files.**
2. Re-key `figures` whose `pathKey` was renamed (so solution figures printed next to "21(a)" move to path ["21"]).
3. `resolveEntities({ pages, figures, files })` in `resolve-entities.ts` (pure) → questions + unresolved + warnings.
4. Prepends `plan.warnings` to result warnings.

**Nuances / debugging — the merge/stitcher:**
- This is where cross-page question assembly happens. Ambiguity is surfaced as `unresolved` entries + warnings, **not** thrown — the LLM resolver salvages them.
- Structural failures (schema mismatches) are already non-retriable errors raised upstream in ocrPage.
- `StitchResult.figureScopes` maps fileId → scope id for files that share a printed paper (question paper + its solutions paper = one scope). Critical for figure binding: a question is stored under the question paper's file but its diagram may be cropped from the solutions file. A key may also be `fileId::pathKey`, used when an UNPAIRED solutions page attaches its entries to more than one question file (a solutions page whose numbering spans two uploaded question images).
- **Spanning solutions pages:** pairing is one-to-one, so a solutions page covering the tail of one question file and the head of the next can lose both contests and stay unpaired. Leftover solutions entries (and those of an unpaired solutions page) then attach by printed path (`cross-file-unique-path`) under two conditions: exactly **one** question file prints that path, and **at least two other entries from the same solutions page also land in that question file** (`MIN_CROSS_FILE_SIBLING_PATHS`). A single shared label is not proof — an unrelated paper can number its questions identically — so one-path evidence stays unresolved. This is what binds a solutions page printed 19–24 across question files ending at 21 and starting at 22 (three paths land on each side).
- **Two papers with the same labels (two sets / two subjects in one batch):** `pairQuestionAndSolutionFiles` scores every solutions × question combination (60% file-name similarity + 40% path coverage, coverage < 0.25 dropped). When the best two candidates are within `AMBIGUOUS_PAIR_MARGIN` (0.05) the score cannot decide, and the tie is resolved by EVIDENCE, never by candidate/file order:
  1. **Re-printed stems** (`stems=` in `reason`): over the paths where both files print question text, the solutions file's stem must share ≥50% of its words with that paper's stem. A gain of ≥0.2 (`STEM_DECISIVE_MARGIN`) over the runner-up is decisive (`decided-by=reprinted-stems`).
  2. **Content-identical papers:** if ≥3 shared paths agree at ≥80%, the two papers print the same questions, so either attachment carries the same content (`decided-by=equivalent-papers`) — paired with a warning, because only provenance differs.
  3. Otherwise the solutions file is **left unpaired and reported** (`pairing.refused`, warning "left unpaired so no working is stamped onto the wrong paper"). Its entries then attach only where exactly one question paper prints their path (the cross-file rule above); annotations that still cannot bind become unresolved records (`solutions-entry-without-question`) instead of duplicate question rows. Stems and equivalence are used ONLY to break a tie, never to make a join.
- `result.pairing` (`{ pairings, refused, solutionFileIds, questionFileIds }`) is persisted in the `merge-questions` extraction step and logged, so a mis-attached or refused batch is diagnosable from the step row alone (which files were joined, on what evidence, and why a refusal happened).
- `result.warnings` are non-fatal diagnostics (logged).
- Persist failure of `MERGE_QUESTIONS` step is warn-only.

### Phase G — Resolver pass (unresolved entities → LLM)

**Inline (conditional):** only if `stitchResult.unresolved.length > 0`.  
1. Build `GeminiLLMService(GEMINI_API_KEY, GEMINI_3_5_FLASH_LITE)`.
2. `pageRawTexts` map (pageNo → rawText).
3. `neighbors` map: for each unresolved entity, previous/next resolved question in read order (same file, by pageNo).
4. Check `docStepsByName[RESOLVER_PASS]` cache → if valid `cachedResolverOut` reuse; else:
   - Step `resolve-unresolved-entities` → `resolveUnresolvedEntities(llmService, unresolved, { pageRawTexts, neighbors })`.
   - Persist `RESOLVER_PASS` step (warn-only on failure).
5. `resolvedQuestions = [...resolvedQuestions, ...outcome.resolved]`.

**Nuances / error handling — resolver:**
- Wrapped in try/catch: **resolver failure must not kill the whole extraction** — on error, log and continue with stitched questions only.
- Resolver output schema: each entity gets `action: "resolve"|"discard"`, questionText, options, correctOption, solutionText, answerValue, subject, marks, notes.
- Resolver-recovered questions get `pathKey: "resolved:${result.id}"`, `needsReview: true`, `figureNotFound` inherited from source entity, `isReady` from `deriveReadiness` (questionFigureCount=0 so likely not ready unless text+options+answer present).
- Cross-check: if `answerValue` matches an option text, that option becomes `correctOption`.
- `failed` entities (not echoed in results) are logged as failed but not fatal.

### Phase H — Context pass (post-stitch review)

**Inline (conditional):** only if `contextEntries.length > 0` (questions with `issues?.length > 0`).  
1. For each question with issues, build `ContextPassEntry`:
   - id = `recordKey ?? pathKey`
   - label, question, options (formatted `"A. text"` or `"(diagram only)"`)
   - issues
   - parent: `parentContext` (label, question, figureDescriptions)
   - neighbors: previous/next resolved question in same file (by array index, not pageNo).
2. Build `GeminiLLMService(GEMINI_API_KEY, GEMINI_3_5_FLASH_LITE)`.
3. Check `docStepsByName[CONTEXT_PASS]` cache → reuse if valid; else:
   - Step `review-question-context` → `reviewQuestionContext(contextLlm, contextEntries)`.
   - Persist `CONTEXT_PASS` step (warn-only on failure).
4. `applyContextPass(resolvedQuestions, outcome.verdicts)`:
   - **Parent-figure inheritance:** if `verdict.requiresParentFigure && parentContext.questionFigures.length > 0` → merge parent's figure boxes into question, add parent's figureDescriptions, set `inheritedFigurePathKey = parentContext.pathKey` (only if question had no own figure), remove `missing_figure` from issues. `parentFiguresInherited++`.
   - **Question text:** if `verdict.textStatus === "resolved" && resolvedText` → rewrite `question.question`, remove the question-text issues (`missing_question_text` / `incomplete_question_text` / legacy `incomplete_text`), `textsResolved++`. Solution/option text issues are review flags only — the context pass rewrites the stem. If `unresolved` → `needsReview: true`, `reviewReasons` push `incomplete_text_unresolved`, `textsUnresolved++`.
   - `refreshReadiness(question)`: recompute `isReady`, `figureNotFound`, `failureReasons` (readiness gaps + figure_unresolved; an unresolved stem is `incomplete_question`).
5. Wrapped in try/catch: **context pass is a refinement; must never kill a document** — on error continue with stitched questions as-is.

**Nuances / debugging — context pass:**
- Sends **text only** (no images): question, issues, parent stem, stage-2 figure descriptions, neighboring questions.
- The model must state `resolved`/`unresolved`/`not_applicable` for incomplete_text; a silent "keep as is" is not accepted.
- `applyContextPass` mutates `resolvedQuestions` in place and returns `ContextPassApplication { entriesReviewed, parentFiguresInherited, textsResolved, textsUnresolved }` — logged.

### Phase I — Figure mapping to questions

**Inline (not a named step, then `record-map-figures-step`):**
1. `figureScopes = stitchResult.figureScopes`; `scopeOf(fileId) = figureScope(fileId, figureScopes)`; crops also consult the `fileId::pathKey` scope first, so an unpaired solutions page's crops each follow the question file their own path attached to.
2. `figurePaths = mapExtractedFiguresToQuestions(resolvedQuestions, allExtractedFigures, figureScopes)` → `Map<figureMapKey, QuestionDiagramPaths>`.
   - Two-pass matching:
     - Pass 1: same scope + same pathKey; same-file crops must land on a page the question spans (`q.pageNos.includes(fig.pageNo)`); paired-file crops (solutions paper) bypass page comparison.
     - Pass 2: same file + same pathKey + figure page within `ADJACENT_PAGE_WINDOW = 1` of question's pages (split entity / diagram on facing page).
   - `takeFigures`: consumes each figure at most once (`consumed` set). Option figures keyed by option letter; question/solution figures joined with commas into TEXT (never array). Duplicate detection by storagePath or (fileId+pageNo+bbox overlap).
3. **Inheritance fallback:** for questions with `inheritedFigurePathKey` (from context pass), if no own figure path, reuse parent's crops (within same file scope); if parent is stem-only (no entry in figure map), fall back to `allExtractedFigures` filtered by `pathKey === inheritedFigurePathKey && figureType === "question" && same scope`.
4. Step `record-map-figures-step` → `upsertExtractionStep(MAP_FIGURES, fnVersion: 3, stepInput: {totalFigures, totalQuestions}, stepOutput: {questionsWithFigures: figurePaths.size})` (warn-only on failure).

**Nuances / debugging — figure mapping:**
- Scope-qualified key: `figureKey(scopeId, pathKey) = `${scopeId}::${pathKey}``. A printed path is only unique inside one printed paper; without scoping, "3" of paper A and "3" of paper B collide.
- Alias: `figureKey(scopeOf(fileId), pathKey)` also set so child questions can reuse parent's crops.
- `resolved:` pathKey questions skip figure matching (`q.pathKey.startsWith("resolved:") continue`) — resolver-recovered questions never get figures.
- Figures of unmatched pathKeys are ignored (logged upstream).

### Phase J — Zero-questions guard

**Inline:** if `resolvedQuestions.length === 0`:
- `mark-document-completed-zero-questions` → status `completed`.
- Return `{ success: true, totalQuestionsSaved: 0, message: "No questions found in document." }`.
- **Nuance:** A document with no questions is still `completed`, not `failed`. This is intentional (blank/cover documents).

### Phase K — Persist passages + questions

#### Step `create-passages` (conditional)
**What it does:** `distinctPassages` = unique non-empty trimmed `passageContent` across resolvedQuestions. `questionsRepository.createManyPassages(db, distinctPassages)` → `passageMap { normalizedContent → passageId }`.  
**Nuances:** Dedup by normalized text; only runs when there are passages.

#### Step `save-questions`
**What it does:** Builds `CreateQuestionItem[]` payload and `questionsRepository.createMany(db, payload)`.  
**Per question:**
- `questionId = generateUUIDv7()`.
- `passageId` from `passageMap[passageContent]`.
- **Diagrams:** only when `!q.pathKey.startsWith("resolved:")` → `figurePaths.get(q.recordKey ?? figureKey(scopeOf(fileId), pathKey))` with fallback to `figureKey(scopeOf(fileId), pathKey)`.
- `questionText = q.question.trim()`; empty → `null` ("No invented text: an empty question stem is persisted as NULL").
- `options`: `{ key, text: opt.text ?? null, diagram: diagrams?.optionDiagrams[opt.key] ?? null }` — option text null when absent (never "").
- `correctOption`, `marks`, `questionDiagram`, `hint`, `solution`, `solutionDiagram`, `failureReasons`, `isReady`.
- **`needsReview` questions** logged with label + reviewReasons.
- Returns `{ savedCount, insertedQuestions[] }`.

**Nuances / error sources — save:**
- Wrapped in try/catch: on DB failure → `throw new QuestionPersistError(...)` → this **fails the function** (no onFailure catch here specifically, but the function-level `onFailure` catches it and marks document failed).
- `saveResult.savedCount` used in final return.

#### Step `mark-document-completed`
**What it does:** status `completed`.  
**Nuances:** Final status transition. Only reached if save-questions succeeded.

### Return value
```
{
  success: true,
  documentId,
  totalPages: allDocPages.length,
  totalQuestionsSaved: saveResult.savedCount,
  message: "${savedCount} questions saved successfully."
}
```

---

## 5. Supporting subsystems (pure, no Inngest)

### 5.1 Path identity — `src/inngest/functions/v3/ocr-page/path-utils.ts`
- **`pathKey(path)`** = `JSON.stringify(segments.map(canonicalizeSegment).filter(Boolean))`. The canonical join key across stages/pages/figures. Empty path → `""` key = "unlabeled continuation entity" slot (at most one per page).
- **`canonicalizeSegment(raw)`** — strips `([{`, `)]}.:,`, trims, strips `Question/Q./Q` prefixes, lowercases. Roman `ii` and arabic `2` remain distinct kinds.
- **`samePath(a,b)`, `isPrefixPath(prefix,full)`, `isDirectChildPath(parent,child)`** — structural path relations.
- **`extendPath(ancestorContext, visibleSuffix)`** / **`inheritPath(base, visibleSuffix)`** — reconstruct full chains from printed suffixes (sibling continuation, complete re-print, deeper suffix). Returns null on conflict → caller keeps printed path and flags for review.
- **`labelKind` / `labelValue` / `labelInKind` / `romanLabel`** — arabic / lower/upperRoman / lower/upperAlpha / other detection and sequencing (for continuation sanity: `ii > i`, etc.).
- **`formatPathDisplay(path)`** — `"4"`, `"4(ii)"`, `"4(ii)b"` for logs/debug.

### 5.2 Page kind + answer-key normalization — `src/inngest/functions/v3/ocr-page/page-kind.ts`
- **`inferPageKind(entities)`** — questions / solutions / answer_key / mixed / front_matter / other from entity content.
- **`planAnswerKeyPathRenames(pages, options?)`** — document-wide plan to demote trailing answer-key letters from path to `answerKey`.
  - Shape: last segment a single a-d letter directly after an arabic serial (`<…><serial><letter>`, section prefix preserved) and the entity prints no options. Labels are canonicalized, so "(19)." / "(c)." count. A serial+key kept as ONE token ("19.c", "19)c") is split too; a bare "19c" without a separator is left alone (it can be a sub-part label). Candidates include the shape where the working was transcribed into `question.text` instead of `solution.text` — that misfiling used to hide the entry from every guard.
  - KEEP rules (each protects a real sub-question): **K1 series** — the same parent prints ≥2 distinct letters (`1(a)`, `1(b)`); **K2 printed as a question** — some *other* entity prints a stem or options at the exact lettered path (candidates are excluded from that set, so an entry cannot satisfy it for itself).
  - DEMOTE rules (independent positive evidence, first match wins): **D1 MCQ parent** — the parent path prints A-D options anywhere in the document (an MCQ has no a-d sub-questions); **D2 solutions page** — the page kind says solutions/answer_key (a mixed page needs ≥2 annotated serials); **D3 answer-suffix file** — ≥2 entries of the file carry a trailing letter and lettered entries outnumber bare serials (`17.a 18.b 19.c 20.a`); **D4 numbering stream** — ≥2 neighbouring parent-level serials within ±3, compared on the STRIPPED stream so lettered neighbours still count (17, 18, 20 around 19).
  - Anything undecided is returned in `ambiguous` (`key`, printed path, letter, page kind, entry preview, page neighbours, parent evidence) — never guessed. Verdicts passed in `options.verdicts` are honoured for those keys only; deterministic decisions are never overridden, and an ambiguous case without a verdict keeps its printed path.
  - The plan reports `demoted`, `demotedByNeighbours`, `adjudicated`, `kept` and warnings naming the mismatch (e.g. `"19.c" read as ["19","c"] -> ["19"] with key C`). `stripAnswerKeySuffix` / `answerKeyFromPathSuffix` in `stitch/pairing.ts` accept the same `<…><serial><letter>` shape.
- **Ambiguous cases are adjudicated by one small model call** — `merge-entities/answer-key-adjudicator.ts` (`adjudicateAnswerKeyLabels`, step `answer-key-adjudication`). It receives only the ambiguous cases (≤25) with their context and answers `answer-key` / `sub-question` per key; unknown keys, unknown verdicts and unparsable output are discarded, and any failure keeps the deterministic default. It never chooses a letter or a path.
- **`renamePagePaths(page, plan)`** — renames entity paths, boundary `firstLabelPath`/`lastLabelPath`, and section `startPath`/`endPath` together so stitching never sees a boundary pointing at a path entities no longer use.

### 5.3 Stitch probe + tier — `src/inngest/functions/v3/stitch/probe.ts`, `config.ts`, `types.ts`
- **`probeComplexity(input)`** — orders pages (file order, then pageNo, then streamKey), groups by stream, counts:
  - `cutBoundaries` — adjacent pairs where left closes cut or right opens cut.
  - `reprintCollisions` — same canonical path on non-adjacent pages in one stream (answer pages excluded; adjacent re-prints ignored).
  - `labelRegressions` — top-level arabic moving backwards in a stream.
  - `answerSources` — distinct answer sources when ≥ `minAnswerSourcePages` (2) answer pages.
- **`selectTier(probe)`** — 3 if unresolvedPairEdges>0; 2 if reprintCollisions>0 or labelRegressions>0 or (streams≥2 and streams>files); 1 if cutBoundaries≥1; else 0.
- **`buildStitchPlan(probe, options)`** — stages: base [profile, streams, order] + tier-gated [boundary-pairs (≥1), pair-graph+assignment (≥2), ambiguity-flag (3)] + assembly [assemble, paths, entities, readiness, figures] + conditional [resolver, context, persist].
  - Tier 3 = pure separate-and-flag, no LLM adjudicator (`usesAdjudicator: false`).
  - `usesLlm` true only when resolver or context conditional stages exist.

### 5.4 Merge/stitch core — `src/inngest/functions/v3/merge-entities/resolve-entities.ts`
Pure pipeline: **COLLECT → CLUSTER → RECONCILE → EMIT**.
- **Domain segments:** contiguous numbering streams within a file; detected ordering-based (`maybeAdvanceDomain`). Content rift = multiple question sets numbered from 1 again; segments prevent cross-attachment.
- **Cluster key:** `fileId :: domain :: sectionLabel :: pathKey`.
- **File isolation (never break):** page numbers, domain segments, section labels and printed paths all restart per file, so the path tree is keyed `${fileId}|d${domainId}|${section}|${pathKey}`. A cross-file attach is legal ONLY through `pairing.ts` (solutions paper → its question paper). Two question papers that print the same labels are separate tests: no stem inheritance, no sibling counting, no answer-row binding across files. A file that prints options is a question paper whatever its filename says.
- **Reconciliation:** (1) content-less/solution item folds into a question item with the same pathKey IN THE SAME FILE; several candidates → LLM resolver (never silent drop). (2) lone child item folds into parent when mangled re-print (solutions "70(c)" → question 70 answer c), when it carries solution content for a paired solution file, or when the parent prints options and the child label is a lone a-d letter (that letter becomes the parent's `answerKey` — the stitcher's second net behind the page-level normalizer); real sub-questions with siblings survive. (3) same-pathKey question items merge only when stems re-print (word overlap); dissimilar stems stay separate (multi-section/multi-set).
- A paired solutions entry whose working was transcribed into `question.text` (no `solution` block) has that text appended as the question's SOLUTION on fold instead of being dropped.
- **Path tree:** per-section parent/child/sibling via path chain; phantom nodes for unprinted ancestors.
- **Pairing evidence (tie-break only):** `pairQuestionAndSolutionFiles` compares re-printed stems and checks whether two candidate question papers print the same questions. Both only separate candidates that already print the same paths; neither can create a join. No evidence → the solutions file stays unpaired (`pairing.refused`) rather than being guessed by file order.
- Output: `StitchResult { questions[], unresolved[], warnings[], figureScopes?, pairing? }`.

### 5.5 Resolver — `src/inngest/functions/v3/merge-entities/resolver.ts`
LLM call over `UnresolvedEntity[]` with neighboring context + raw page OCR text, keyed `rawTextKey(fileId, pageNo)` — page numbers restart per file, so the page text must be looked up per file or the resolver transcribes another paper's page. Output: `resolve`/`discard` per entity with full question content. Resolver never edits successfully stitched questions — only leftovers. Resolver-recovered questions: `pathKey: "resolved:${id}"`, `needsReview: true`, no figure data.

### 5.6 Context pass — `src/inngest/functions/v3/merge-entities/context-pass.ts`
Post-stitch review of questions with issues (stage-1 text codes, and `missing_figure` added by stage 2). Sends text only: question, issues, parent stem, stage-2 figure descriptions, neighbors. Model outputs `requiresParentFigure`, `textStatus` (resolved/unresolved/not_applicable), `resolvedText`, `notes`. `applyContextPass` mutates questions: inherits parent figures, rewrites resolved text, marks unresolved as needsReview, refreshes readiness.

### 5.7 Readiness — `src/inngest/functions/v3/merge-entities/readiness.ts`
Single source of truth for `is_ready` / `not_ready_reason`. Each code names
the part that must be fixed, so the later per-question review stage can act on
it.
- **READINESS_REASONS:** `incomplete_question`, `incomplete_option`, `incomplete_solution`, `missing_answer_key`.
- **FIGURE_FAILURE_REASONS:** `figure_unresolved` (from `figureNotFound === true`).
- `deriveReadiness`: `incomplete_question` if no question text AND no question figures, or the stem still carries a stage-1 question-text issue; `incomplete_option` if the question is multiple-choice and fewer than four options carry text or a diagram (`MIN_OPTION_COUNT`); `incomplete_solution` if the solution text is missing or stage 1 reported it as missing/cut off; `missing_answer_key` if neither a printed key nor a printed answer value exists.
- Note: a solution paper's compact answer strip (key only, no working) still has no worked solution, so it is `incomplete_solution`; it does not add `missing_answer_key`.
- `buildFailureReasons` combines readiness gaps and the figure code, removes duplicates, and `is_ready` is false exactly when the persisted array is non-empty. An unready row therefore always says why.
- `refreshReadiness` in the context pass re-derives the same codes after a stem rewrite or a figure inheritance.

### 5.8 Figure mapping — `src/inngest/functions/v3/merge-entities/figures.ts`
- `figureKey(scopeId, pathKey) = "${scopeId}::${pathKey}"` — scope-scoped so "3" of different papers don't collide.
- `figureScope(fileId, scopes)` — returns paired scope or the fileId itself.
- `mapExtractedFiguresToQuestions(...)` — two-pass matching (see Phase I), consume-each-figure-once, option diagrams keyed by letter, question/solution joined with commas.

### 5.9 Super schema — `src/inngest/functions/v3/ocr-page/super-schema.ts`
Merged two-stage output. Entities: `path`, `passage`, `question` (text/figures/marks/subject/answerValue), `solution`, `options` (an ORDERED list, each entry `{ label, text, isCorrect, correctReason?, figure? }`; a fifth+ printed option stays in the list and is flagged for review), `answerKey`, `issues` (stage-1 text codes; `missing_figure` from stage 2), `figureDescription`, `figureNotFound`. Boundary: `top {cutoff, firstLabelPath, continuation}` (`cutoff` is derived from a non-null `continuation`), `bottom {lastLabelPath, lastPieceCutOff}`. `top.continuation` is the pathless fragment holding unlabelled page-top content (it is NOT an entity); the bottom edge carries flags only. Boxes normalized 0-1 fractions. `top.continuation.continues` names WHAT the break cut (`question-text` | `solution-text` | `option-text` | `more-options` | `answer-row` | `passage`); it is fragment-only and is stripped from entities. `option-text` is a mid-sentence tail only: a fragment printing 2+ options, or one option followed by working, is re-read as `more-options` in the stage-1 normalizer, which also moves any `**Hints:**` line glued onto an option's text into that holder's `solution` (option text is rendered verbatim and page-top options are copied into the previous option).

### 5.10 Stage schemas — `src/inngest/functions/v3/ocr-page/partial-schemas.ts`
- `pageMeta` is the FIRST field stage 1 fills (`layout` single/two/multi-column/table/mixed, `columnCount` 1-4, `readingOrder` regions in read order). It is required in the JSON schema, tolerated (defaults to single-column) by Zod, and carried through the merge into the page result.
- Stage 1 `pageSchema`: `pageMeta`, `isRelevant`, `pageKind`, `hasAnyFigure`, `top {firstLabelPath, continuation}` (`cutoff` is derived, never input), `bottom`, `sections`, `entities[]` (each: path, passage/question/solution/options/answerKey, `canNeedFigure`, `issues`). `.strict()`. The printed page number is NOT extracted: the page identity comes from `file_pages`, so an echoed `pageNo` had no consumer and was removed.
- `options` is an ordered `[{ label, text, isCorrect }]` list (labels optional, any subset, page-split allowed). The shared `optionSlotIndexes` rule maps each entry to its A-D slot where a slot is needed (page merge, stage-2 option figures, stitching): a printed label wins its slot, unlabelled entries fill from the front. `isCorrect` is true only when the page marks that option as the answer; a printed answer key wins over it and a disagreement is flagged. On that one option the model also states `correctReason`, one fixed code: `printed-answer-key`, `printed-tick`, `printed-filled-circle`, `printed-answer-mark`, `answer-value-match`, `solution-statement` or `inferred`; it is absent on other options, and an unknown wording is dropped rather than failing the page. The reason is a diagnostic read from the model output (stage 1, the merged page and the resolver); no database column stores it. Labels are cleaned to their bare marker ("(b)." → "B"; a bullet/box → null) and keys are matched case-insensitively, then rows are persisted on A–D (print order decides the letter); renumbering is refused, and the row is flagged `answer-key-not-among-options`, when the printed key names no surviving option. Every pathless non-passage entity is moved into `top.continuation` by `normalizePartialPage` (fragments are appended in print order, pathless passages stay entities), so `entities` only ever holds labelled content — EXCEPT that a pathless fragment whose question/solution text starts with a printed label (`(ii)`, `{iii}`, `iv)`, `12.`, `[2]`) is promoted back to an entity at that path, with the marker removed from the text; the stitcher applies the same rule as a second net for cached pages (`labelled-content-in-continuation`). A band that drifts from one item into another (e.g. two solutions) stays ONE fragment in print order — the prompt forbids splitting it or inventing a label for its later lines, and `continues` is an ORDERED ARRAY of what the break cut — `["more-options","solution-text"]` for a band that prints further options and then the working. Options may be marked by letter, number, roman numeral, bullet or box; the printed marker is cleaned to its bare label in `label` ("(b)." → "B", a bullet/box → null), unlabelled/bulleted options fill from the front, and a fifth+ option stays in the list and is flagged `option-overflow` for review. Option markers may be bullets/check boxes/bare numbers (cleaned to a bare label, null when only a bullet/box). Stage-2 `optionFigures` keys are kept as printed ("(iii)", "3") and matched to the option that printed that marker, with the A–D slot as fallback; a key that names no printed option is dropped with a warning., and four wordless options are legitimate (`text: null`); a filled/shaded one sets that option's `isCorrect` — never option text.
- Stage 2 `stage2RootSchema`: `items[]` each: `path`, `figures[]` (`{ kind: "question" | "solution", boundingBox {xMin,yMin,xMax,yMax} }` — one entry per diagram, tagged with the part it belongs to), `optionFigures {A-D}`, `needsFigure`, `noMatchingFigure`, `figureDescription`. The merge binds each box to the question or solution its own `kind` names, so a solution diagram can never land on the stem.
- JSON schemas (`partialOCRJsonSchema`, `stage2BoundingBoxRootJsonSchema`) for structured output with detailed descriptions driving LLM behavior.

---

## 6. Error taxonomy (what to look for when debugging)

| Error class | File | Thrown when | Retriable? | Effect |
|---|---|---|---|---|
| `OcrEmptyResponseError` | ocr-page/errors.ts | LLM returned empty rawText / no cleanedText (stage 1 or 2) | Yes (`attempt < TOTAL_RETRIES`); on final attempt stage-1 degrades best-effort, stage-2 throws `NonRetriableError` | Page retried; stage-2 final failure kills page |
| `OcrValidationError` | ocr-page/errors.ts | Stage-1 or stage-2 schema validation failed; carries validationErrors, entityIndex, rawOutput, stage | Yes while attempts remain; stage-1 final attempt degrades best-effort; stage-2 final attempt → `NonRetriableError` | Page retried or degrades / dies |
| `OcrMergeError` | ocr-page/errors.ts | Stage-1/stage-2 merge path mismatch | **No** → wrapped in `NonRetriableError` | Page dies immediately |
| `NonRetriableError` | inngest | Merge failure, stage-2 final validation failure | No | Fails page/ocrPage invocation |
| `OcrPageFailedError` | ocr-page/errors.ts | (constructed in mergeEntitiesV3) one or more pages failed OCR | No | Fails mergeEntitiesV3 → document marked failed |
| `QuestionPersistError` | merge-entities/errors.ts | DB save of questions failed | No | Fails mergeEntitiesV3 → document marked failed |
| `QuestionMergeError` | merge-entities/errors.ts | Exported; merge-level errors | — | Caller-defined |
| `RetryAfterError` | inngest | Gemini `RateLimitError` | Yes (Inngest schedules retry) | Page retried after delay |
| `ChapterResolutionError` | merge-entities/errors.ts | Chapter resolve/create failure | No | — |

**Retry accounting:** `ocrPageV3` declares `retries: TOTAL_RETRIES` (2). Inngest `attempt` is 0-indexed. So attempt 0 and 1 throw retriable errors; attempt 2 (final) either degrades (stage-1) or throws `NonRetriableError` (stage-2) / `OcrPageFailedError`-adjacent. If all retries exhausted, Inngest marks the invocation failed and `mergeEntitiesV3` sees that page as `status !== "completed"` → `failedPages` → document failed.

---

## 7. Data persistence reference

### `extraction_steps` rows written (v3)

| stepName | fnVersion | scope | written by | cached/reused by |
|---|---|---|---|---|
| `preprocess-page` | `PREPROCESS_FN_VERSION` (2) + `pipelineVersion` | page | preprocessPage | preprocessPage cache check |
| `ocr-stage-1` | `OCR_FN_VERSION` (9) | page | ocrPage stage-1 | ocrPage stage-1 cache lookup |
| `ocr-stage-2` | `OCR_FN_VERSION` | page | ocrPage stage-2 | ocrPage stage-2 cache lookup |
| `ocr-merge` | `OCR_FN_VERSION` | page | ocrPage merge | ocrPage merge cache lookup |
| `extract-figures` | `OCR_FN_VERSION` | page | ocrPage figures | ocrPage figures cache lookup |
| `stitch-probe` | `3` | document | mergeEntitiesV3 probe | mergeEntitiesV3 docStepsByName |
| `merge-questions` | `3` | document | mergeEntitiesV3 merge | mergeEntitiesV3 docStepsByName |
| `resolver-pass` | `3` | document | mergeEntitiesV3 resolver | mergeEntitiesV3 docStepsByName |
| `context-pass` | `3` | document | mergeEntitiesV3 context-pass | mergeEntitiesV3 docStepsByName |
| `map-figures` | `3` | document | mergeEntitiesV3 figure map | (not re-read) |

All cache reads are **warn-only on write failure** — a failed `upsertExtractionStep` never fails a page/document; it just forces recomputation next run.

### `file_pages` columns relevant to OCR
`ocr_status` (running/completed/failed), `ocr_text`, `ocr_model`, `survived_validation`, `is_relevant`, `fn_version`.

### `documents.status` lifecycle
`queued` (set by `documentsService.processDocument`) → `processing_files` → `extracting_questions` → `merging_questions` → `completed` (or `failed` at any branch). `extractDocument` sets the first four; `mergeEntitiesV3` sets the last two.

---

## 8. Concurrency & idempotency cheat sheet

- **extractDocument:** concurrency keyed by `documentId`, **limit 1** — one run per document; a re-trigger queues behind the active run instead of double-creating pages. Different documents still run in parallel.
- **preprocessPageV3:** concurrency limit 4; one page per run. Version-gated cache skips download/render when `fnVersion` + `pipelineVersion` match and the JPEG still exists.
- **processPageV3:** concurrency limit 6; wraps preprocess + OCR per page.
- **ocrPageV3:** concurrency limit 3 (global). `step.invoke` from mergeEntitiesV3 waits for completion — fan-out bounded by 3, fan-in barrier.
- **Page edge check:** derived from the stage-1 `top`/`bottom` boundary, so it needs no extra answer, run or image upload.
- **Idempotency:** `file_pages` rows are reconciled (existing ids reused; duplicates/stale rows deleted), not recreated. `preprocess-page` skips when cached at the current versions. mergeEntitiesV3 skips already-completed pages (`ocrStatus=completed`, non-empty ocrText, survivedValidation !== false) and resumes from `merging_questions` when appropriate. Re-running after partial failure only re-OCRs incomplete pages. `upsertExtractionStep` is keyed by (document/file/page, stepName) — re-runs overwrite.

---

## 9. Debugging checklist — "point at the error"

When a document extraction fails or produces wrong questions, check in this order:

1. **`documents.status`** — `failed` means an exception propagated (check `onFailure` log: `mark-document-failed-on-error`). `merging_questions` / `extracting_questions` stuck means an earlier step threw before the next transition.
2. **`file_pages.ocr_status` / `survived_validation`** per page — a page with `failed` or `survived_validation = false` is likely why `failedPages` fired.
3. **Inngest execution log / function logs** — look for:
   - `[v3-ocr] Stage-1 structured OCR validation failed` + `entityIndex` → which entity block failed schema.
   - `[v3-ocr] Stage-2 bounding box extraction failed` → stage-2 JSON/scale issue.
   - `[v3-ocr] Native 0-1000 grounding detected` / `0-1000 / 0-100 scale` → box scale misread.
   - `Stage-2 reported figures for path X which stage 1 never transcribed` → stage-2 hallucinated path.
   - `Stitch complexity measured. { tier, reasons }` → tier explains why stitching took a complex path.
   - `Stitching left unresolved entities for the LLM resolver` → how many went to resolver.
   - `LLM resolution pass failed; continuing` → resolver died (non-fatal).
   - `Question context pass failed; keeping stitched questions as-is` → context pass died (non-fatal).
4. **`extraction_steps` table** — check `fn_version` matches expected (`4` for every v3 step). A prompt/schema change without bumping `V3_FN_VERSION` means stale cache is reused.
5. **Figure issues:** `figure_unresolved` in `not_ready_reason` means stage 2 found no matching diagram. This code now also makes `is_ready` false. Check `extractedFigures` count and `mapExtractedFiguresToQuestions` scoping (`figureKey(scopeId, pathKey)`) — a solutions-paper figure must share scope with the question paper.
6. **No questions saved but document completed:** either zero questions found (legitimate) or `save-questions` threw `QuestionPersistError` (then document should be `failed`, check DB constraints).
7. **`success: true` with `processedFiles: []`** in processDocument = no files uploaded — not a processing error.
8. **Path collisions:** two questions with same printed path but different stems → stay separate (multi-set papers); check `reprint-collisions` in probe reasons.

---

**End of document.** This covers every Inngest step, every pure helper stage, every error class, the persistence model, and a debugging checklist for the v3 extraction pipeline.