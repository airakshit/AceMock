# Extraction Pipeline (v3)

> Source of truth: `src/inngest/functions/v3/**`.
> This document describes the pipeline as implemented today, including the
> `process-document` stage, the two-stage page OCR, the `extraction_steps`
> cache, the pure stitcher, the LLM resolver, figure cropping/mapping, and
> persistence.
>
> v3 is **path-based**: entity identity is the chain of printed labels
> (`["4", "ii"]`), not a serial number. There is no `isStandalone` flag;
> a fragment's type is declared by which content fields it populates.

---

## 1. At a glance

Three Inngest functions form the chain:

| Function | Inngest id | Trigger | Purpose |
|---|---|---|---|
| `processDocument` | `process-document-v3` | event `v3/document/process` | Download originals, render/normalize pages to WEBP, upload pages, create `file_pages`, hand off to extraction. |
| `ocrPage` | `ocr-page-v3` | event `v3/page/ocr`, or direct `step.invoke` | Two-stage OCR for one page: text (stage 1) + figures/boxes (stage 2), merge, persist page, crop figures. |
| `extractQuestions` | `extract-questions-from-document-v3` | event `v3/documents/extract` | Fan out page OCR, probe stitch complexity, stitch entities into questions, resolve leftovers, map figures, persist. |

> `ocr-page-hints-v3` (file `ocr-page/hints.ts`) is an auxiliary fourth
> function: `extract-questions` invokes it only for pages whose boundary is
> uncertain (`top.cutoff` without `firstLabelPath`, or `lastPieceCutOff`
> without `lastLabelPath`). Hints are image-only and CORROBORATE the OCR
> boundary — a disagreement is recorded for review, never applied.

```
v3/document/process
  └─ process-document-v3
       download original
       → processFileBlob (PDFium / sharp)
       → upload WEBP pages
       → insert file_pages
       → send v3/documents/extract
            └─ extract-questions-from-document-v3
                 fetch document + pages
                 for each page that needs OCR:
                   step.invoke(ocr-page-v3)
                     ├─ stage 1  text/LaTeX + content issues (LLM)
                     ├─ gate     any content block on the page?
                     ├─ stage 2  page image only → figs + boxes  (LLM)
                     ├─ merge    stage 1 + stage 2 → super-schema
                     ├─ persist  file_pages + extraction_steps
                     └─ crop     figures → storage + extraction_steps
                 rebuild ALL page results from extraction_steps
                 completeness gate (all pages completed + text)
                 page hints (image-only) for uncertain page boundaries
                 stitch probe → complexity → stitch plan
                 mergeOcrResults → resolveEntities (pure stitcher)
                 resolver pass (LLM) for unresolved leftovers
                 context pass (LLM, text only): parent figure + incomplete text
                 map cropped figures onto questions
                 create passages + insert questions
                 document → completed
```

Core principles:

1. **Path identity** — every question/solution/option entity carries the
   verbatim printed label chain. Matching across stages/pages uses a lightly
   canonicalized key (`pathKey`), never rewritten numbers.
2. **Two-stage OCR** — stage 1 transcribes text and reports `issues`
   (`missing_figure`, `incomplete_text`) and a per-block `canNeedFigure`
   possibility flag; stage 2 receives the page
   image ONLY (no stage-1 output), re-reads the page and owns the figure
   decision and bounding boxes. The merge applies stage 2's verdict to
   stage 1's transcription.
3. **Never invent data** — missing text stays `null`, missing answers stay
   `null`, no default option/marks/subject is fabricated. Readiness records
   the gaps instead.
4. **Two cache layers** — Inngest step memoization within a run, plus the
   `extraction_steps` table so a fresh run can skip LLM calls.
5. **Pure stitching** — `resolveEntities` does no DB/LLM/network work; all
   ambiguity becomes `unresolved` entries + warnings for the resolver.
6. **Boundary is shape, not content** — `top.cutoff` /
   `top.firstLabelPath` / `bottom.lastLabelPath` / `bottom.lastPieceCutOff`.
   The page-top continuation is the page's FIRST entity; `startState` /
   `endState` no longer exist.
7. **Papers own identity, not files** — a question paper and its solutions
   paper pair deterministically (file-name similarity + printed-path
   coverage) and the printed path joins them. Cropped figures are attributed
   per PAPER: a paired questions/solutions pair is ONE scope.

---

## 2. Entry stage — `process-document-v3`

File: `src/inngest/functions/v3/process-document/func.ts`

- Event: `v3/document/process`
- Data: `{ userId, documentId }`
- Concurrency: limit `3`, keyed by `event.data.documentId`
- Steps:
  1. `mark-document-as-processing-files` → document status `processing_files`
  2. `mark-files-as-running` → `updateFileProcessingStatus` flips **all**
     files of the document to `running` and returns them
  3. If no files: `mark-document-as-failed-no-files` → `failed`, return
     `{ success: true, ... }` (note the status is failed but the function
     itself returns success)
  4. Per file, `step.run("preprocess-file-<fileId>")`:
     - `supabaseStorageClient.downloadSingle(file.storagePath)`
     - throw if the download is empty
     - `processFileBlob(blob, file.mimeType)` → normalized page(s)
     - upload every page to
       `PDFStoragePathsRetriever.getDocumentFilePageSourceUrl(userId,
       documentId, fileId, "webp", pageNo)` with `upsert: true`
     - return `{ id, filename, totalPages, pages[] }`
  5. `mark-files-as-completed` → all files `completed`
  6. `create-ready-pages` → insert one `file_pages` row per page
     (`generateUUIDv7()`, `fileId`, `pageNo`)
  7. If zero pages: `mark-document-as-failed-no-pages` → `failed`
  8. `step.sendEvent("trigger-extract-questions", { name:
     "v3/documents/extract", data: { userId, documentId } })`

### 2.1 Preprocessing

File: `src/inngest/functions/v3/process-document/preprocessing.ts`

`processFileBlob(blob, mimeType)`:

- `application/pdf` → `renderPdfToImages(buffer, scale = 2.5)`.
  - PDFium runs in WASM; the library promise is reused while the process is
    warm.
  - Each page is rendered to raw RGBA, converted to WEBP, then passed through
    `_normalizeImageBuffer` in the same pass.
- `image/*` → `normalizeStandaloneImage(buffer)` → one page, `pageNumber: 1`.
- Anything else throws `Unsupported file type for processing: <mime>`.

`_normalizeImageBuffer`:

- `sharp(buffer).rotate()` (honors EXIF orientation)
- `limitInputPixels = 100_000_000`; dimensions are required, never silently 0
- `trim({ threshold: 10 })` first
- if trimmed pixels > `10_000_000`, downscale by
  `sqrt(MAX_OCR_PIXELS / trimmedPixels)` with Lanczos3, no enlargement
- `sharpen()` then `webp({ quality: 85, lossless: true })`

> The coordinates stage 2 emits refer to the **uploaded, trimmed, normalized**
> page image, which is exactly the image both OCR stages see and the image
> figure crops are cut from. This is why trim is safe.

### 2.2 Page upload layout

- Original file: `user/{userId}/documents/{documentId}/files/{fileId}/{filename}`
- Page source: `user/{userId}/documents/{documentId}/files/{fileId}/pages/page-{n}.webp`

`process-document` always uses `PDFStoragePathsRetriever` for page uploads,
even for image files. `extract-questions` also always rebuilds page paths with
`PDFStoragePathsRetriever`, so the two agree.

### 2.3 Wiring note

The v3 functions are registered in `src/app/api/inngest/route.ts`. The current
`documentsService.processDocument` still sends `v2/document/process`; the v3
chain starts when a `v3/document/process` event is emitted. `PAGE_OCR_EVENT`
(`v3/page/ocr`) exists as the function trigger but the document function
invokes page OCR directly with `step.invoke`, not by sending that event.

---

## 3. Page OCR — `ocr-page-v3`

File: `src/inngest/functions/v3/ocr-page/func.ts`

- Event: `v3/page/ocr`
- Data: `{ userId, documentId, fileId, fileName, pageId, pageNo, storagePath }`
- Retries: `TOTAL_RETRIES = 2` → up to 3 attempts
- Concurrency: limit `3` **globally** (not keyed), so all documents share
  three page slots
- Model: Gemini `GEMINI_3_5_FLASH_LITE`
- Step ids:
  - `update-file-ocr-status`
  - `check-page-extraction-steps`
  - `get-page-access-url`
  - `llm-ocr-stage-1-text`
  - `llm-ocr-stage-2-bbox`
  - `update-page-ocr-result`
  - `extract-figures-from-page`
  - `cache-extracted-figures`

### 3.1 Page cache

`check-page-extraction-steps` calls `getPageExtractionSteps(pageId)` and keeps
only rows with `fnVersion === 3`, keyed by `stepName`:

| Step name | Cached output | Reused for |
|---|---|---|
| `ocr-stage-1` | `{ rawText, parsed }` | Skip stage-1 LLM |
| `ocr-stage-2` | `{ rawText, parsed }` | Skip stage-2 LLM |
| `ocr-merge` | `{ mergedData }` | Skip re-merge |
| `extract-figures` | `{ extractedFigures }` | Skip re-crop |

Stage 1 runs first and updates page status to `running`.

### 3.2 Stage 1 — text / LaTeX + issues

Prompt: `structuredTextExtractionPromptV3`
Schema: `pageSchema` / `partialOCRJsonSchema`

Stage 1 extracts:

- `pageNo`, `isRelevant`
- `hasAnyFigure` — always a real boolean (the page has some drawing)
- per question AND solution block `canNeedFigure` — always a real boolean
  (absent → `true`): a cheap POSSIBILITY screen, never a verdict. `true` when
  the block has any chance of needing a figure (figure reference, named drawn
  objects, a quantity printed nowhere, options differing only by drawing data,
  or no words at all because it is figure-only); `false` only when the block is
  certainly self-contained. It is stage 2's INPUT FILTER: only flagged blocks
  are analysed
- per entity/fragment `issues` — `missing_figure` and/or `incomplete_text`
  (`missing_figure` requires `canNeedFigure: true`; stage 1 makes no resolved
  figure verdict; stage 2 owns that decision)
- `pageKind` — page classification: `questions` | `solutions` |
  `answer_key` | `mixed` | `front_matter` | `other`
- `top` / `bottom` — the page-boundary SHAPE: `top.cutoff` (the page opens
  mid-content), `top.firstLabelPath` (the printed label available at the top,
  or null), `bottom.lastLabelPath` (printed path of the page's last entity)
  and `bottom.lastPieceCutOff` (the page stops mid-entity)
- `sections[]` — label, startPath, endPath, continuesPathFromPrevious,
  eachMarks
- `entities[]` — path + passage/question/solution/options/answerKey

Entity kinds are inferred from populated fields:

- **passage** entity: `passage` set, `path: null`
- **question** entity: `question` and/or `solution` / `options`
- **answer row**: `path` + `answerKey` and/or `solution.answerValue`, with no
  question/options/solution text/figures

Cache hit (`cachedStage1.rawText && cachedStage1.parsed`):

- `survivedValidation: true`
- `isRelevant: parsed.isRelevant ?? true`
- `boundary: boundaryFromPartial(parsed)` — the loose boundary carried at
  the top level of the page result (the authoritative one lives in
  `parsedData`)
- returns `data: parsed`

Cache miss:

1. `llmService.call(prompt, undefined, [signedUrl], partialOCRJsonSchema)`
2. `RateLimitError` → `RetryAfterError(error.retryAfterMs)`
3. Empty raw text and `attempt < TOTAL_RETRIES` → `OcrEmptyResponseError`
4. `parsePartialStructuredOCR(rawText)`:
   - try `JSON.parse`; on failure strip `<think>…</think>`, extract fenced or
     outermost `{…}`, retry; trailing commas are stripped on the retry
   - recursively convert `null` → `undefined`
   - `normalizePartialPage`:
     - section labels coerced to strings
     - the boundary is tolerant: a missing/invalid `top`/`bottom` behaves as
       `EMPTY_PAGE_BOUNDARY` (not cut, null printed paths), and a missing
       `pageKind` is inferred from the entities (`inferPageKind`)
     - entities with no usable content (passage/question/solution/options/
       answerKey all null/absent) are dropped and logged, not treated as a
       page failure
     - LaTeX repair (`sanitizeLatexString`) on question/solution/passage/
       option text
   - `pageSchema.safeParse` (strict root; tolerant preprocess/drop for
     entities and boundary fields)
   - `entities: null` collapses to `[]`
5. If no cleaned text and `attempt < TOTAL_RETRIES` → `OcrEmptyResponseError`
6. Validation failure:
   - log full context (`validationErrors`, `entityIndex`, raw output,
     attempt) as `OcrValidationError`
   - `attempt < TOTAL_RETRIES` → throw `OcrValidationError`
   - final attempt → warn and continue **best-effort**: `parsedStructuredData`
     is undefined, so there will be no stage 2 and no figures
7. On `survivedValidation && parsedStructuredData`, persist `ocr-stage-1`:
   - `stepInput: { model, pageNo }`
   - `stepOutput: { rawText: cleanedText ?? "", parsed }`
   - a cache write failure only logs a warning
8. Return `rawText`, `survivedValidation`, `isRelevant`, `boundary`, `data`

> Because stage 1 is cached before stage 2 runs, a retry after a stage-2
> failure reuses the stage-1 result and only retries the figure stage.

### 3.3 Stage-2 gate

Stage 2 is considered only when ALL hold:

```ts
stage1.survivedValidation && stage1.data
hasContentToAnalyse            // entities.length > 0 || continuationEntity
stage1Data.hasAnyFigure        // the page actually contains a drawing
stage2Entities.length > 0      // some block is flagged canNeedFigure
```

`stage2Entities` is `collectStage2Entities(stage1Data)`: the blocks stage 1
flagged `canNeedFigure` (on the question or the solution), carrying only the
flagged parts' text. A text-only page, or a page where no block was flagged,
therefore pays for exactly one LLM call — no stage-2 call is made and none of
its failures are possible. Skipping does NOT lose stage-1 signal — the empty
merge below keeps the entity `issues`, so a `missing_figure` or
`incomplete_text` reported by stage 1 still flows into the stitcher.

`hasAnyFigure` is deliberately the page-level gate (a cheap, dedicated
picture/no-picture decision), not a per-entity one. `canNeedFigure` is the
per-block gate, and it is a SCREEN, not a verdict: it only decides whether a
block is worth a closer look, so a block can be flagged and still turn out to
need no figure at all. When stage 2 does run, its reading remains
authoritative and may contradict stage 1's issues in both directions.
`collectStage2Entities` builds the block inventory handed to stage 2, and the
same list is the BINDING CONTRACT for the merge — the set of paths stage 2's
items may attach to, so a block stage 1 ruled out can never have figures
attached to it.

When stage 2 is skipped:

- `mergedData = mergeStage1AndStage2(stage1Data, { items: [] })`
- `ocr-merge` is cached if not already present
- no stage-2 cache row is written

### 3.4 Stage 2 — figure analysis + bounding boxes

Prompt: `buildStage2BoundingBoxPrompt(pageNo, stage2Entities)`
Schema: `stage2RootSchema` / `stage2BoundingBoxRootJsonSchema`

The prompt receives the page image AND the stage-1 blocks
(`collectStage2Entities`: path + question text, solution text, option texts).
Only blocks flagged `canNeedFigure` are supplied, and only their flagged parts
(an unflagged question text is sent as `null`). It carries no `issues` and no
stage-1 figure verdict. The model must:

- treat the supplied list as a SUSPICION LIST, not a verdict: a supplied block
  MAY OR MAY NOT actually have a figure — some are self-contained, some have a
  diagram elsewhere that belongs to another block, some have none on the page
- treat the supplied blocks as the ONLY content: it does NOT re-read the page
  to discover question/solution/option blocks and emits one item per supplied
  block, echoing the given path verbatim
- decide figure need from the supplied question/solution/option text ALONE —
  what is drawn on the page is not evidence about what a block needs
- consult the page only for blocks judged `needsFigure: true`: search for
  candidate diagrams (anywhere on the page) and VERIFY that a candidate
  matches the specified labels/vertices, shape or topology, printed values and
  axis/direction names
- refuse a mismatching figure: a diagram whose labels, shape or values
  contradict the text is not extracted (`needsFigure: true`,
  `noMatchingFigure: true`, no boxes, no description) — never substitute a
  similar-looking diagram
- assign each diagram to exactly one owner by content match, and box every
  scattered piece of a figure
- report `noMatchingFigure` when a required figure is not on this page
- describe a figure only after at least one box is found
- emit integer coordinates on a 0–1000 grid scaled to the full page

Call options: `{ reasoningEffort: "medium" }`.

Cached stage 2 (`cachedStage2.rawText && cachedStage2.parsed`):

- use `cachedMerge.mergedData` when present
- otherwise re-run `mergeStage1AndStage2(stage1Data, cachedStage2.parsed)`

Fresh stage 2:

1. `step.run("llm-ocr-stage-2-bbox", …)`
2. `parseStage2BoundingBoxes(rawText)`:
   - same JSON recovery as stage 1
   - `stage2RootSchema` parse; box coordinates are coerced to numbers and
     min/max are normalized (swapped coordinates are fixed)
   - **page-wide native rescale**: if every box coordinate is an integer in
     `[0, 1000]` and at least one value is `> 1`, divide every coordinate by
     `1000`
   - otherwise, if the response is not already unit-scale, repair per item:
     max coordinate `> 100` → divide by `1000`; max `> 1.5` → divide by `100`
   - after parsing, every box is a 0–1 fraction
3. Validation failure:
   - `attempt < TOTAL_RETRIES` → throw `OcrValidationError`
   - final attempt → `NonRetriableError`
4. Merge; `OcrMergeError` → `NonRetriableError`
5. Cache `ocr-stage-2` (`rawText`, `parsed`) and `ocr-merge`
   (`mergedData`) in one `try`; a cache failure only warns

> The stage-2 cache write is **after** a successful merge. A stage-2 response
> that parses but fails the merge is not cached, so the merge is not
> retried against a known-bad stage-2 result.

### 3.5 Merge rules (`mergeStage1AndStage2`)

File: `src/inngest/functions/v3/ocr-page/utils.ts`

The merge produces the super-schema shape (`super-schema.ts`):

- question/solution: `{ text?, figures: BoundingBox[], marks?, subject?,
  answerValue? }`
- options: `{ text?, figure?: BoundingBox }` per key
- entity-level `figureDescription?`, `figureNotFound?`

Rules:

1. `analyzedKeys` (`collectStage2Entities`, i.e. only the `canNeedFigure`
   blocks) is the binding contract: a stage-2 item for any other path is warned
   about and ignored whole. Blocks stage 1 ruled out keep their stage-1 issues
   and never receive figures.
2. Duplicate stage-2 path → WARN and keep the first item (one item per
   supplied block is the contract, so a repeat is model noise).
3. `needsFigure === false` → clear all boxes and description; the entity's
   `missing_figure` issue is removed.
4. `noMatchingFigure === true` → clear all boxes and description;
   `missing_figure` is recorded.
5. `needsFigure === true` with no boxes → `missing_figure` recorded.
6. Any accepted box for the path → `missing_figure` removed, even when stage 1
   reported it (a resolved figure satisfies the issue).
7. `incomplete_text` is untouched by stage 2 and survives to the context
   pass.
8. Final `issues` attach to every entity and continuation fragment;
   `figureNotFound` is DERIVED from `issues.includes("missing_figure")`, so the
   failure reason and the issue can never disagree.
9. `figureDescription` is kept only when a figure was actually found and kept.
10. Boxes are deduplicated by IoU ≥ `0.85` (`boxesOverlap`).
11. Stage-2 boxes for a question/solution block that stage 1 does not have
    are ignored with a warning; same for option figures for missing options.
12. Only the first pathless stage-1 entity may consume the single null
    stage-2 item.
13. The page-top continuation fragment is merged exactly like an entity,
    keyed by `refPath` or `["@start"]`, and carries its own issues.

**Issues → context pass.** After `mergeOcrResults` has stitched every page
(and the resolver pass has salvaged leftovers), `extract-questions` runs a
text-only context pass (`context-pass.ts`) over questions that still carry
`issues`:

- it passes the question, its issues, the nearest parent stem, stage-2
  figure DESCRIPTIONS (never an image) and the neighbouring questions;
- `requiresParentFigure: true` inherits the parent's resolved figure boxes,
  clears `missing_figure`, and reuses the parent's crops through
  `inheritedFigurePathKey`;
- `incomplete_text` is re-tried: `resolved` rewrites the stem and clears the
  issue, `unresolved` keeps the issue and flags the question for review.
  The model must state one of the two — silence is not acceptance.
- An unresolved `incomplete_text` is PERSISTED: `not_ready_reason` receives
  the `incomplete_text` code and `is_ready` is false (migration 0036 adds the
  enum value). It no longer exists only in logs.

A context-pass failure only logs: the stitched questions are still persisted.

`figureDescription` is stage 2's durable description of the diagram it saw.
The stitcher collects it into `Item.figureDescriptions`; `ResolvedQuestion`
carries them (`figureDescriptions`, plus the nearest parent's inside
`parentContext`) so the post-merge context pass can reason about figures
WITHOUT re-sending an image.

### 3.6 Page persistence

The function assembles:

```ts
{
  rawText,
  ocrStatus: rawText ? "completed" : "failed",
  survivedValidation: stage1.survivedValidation && !!mergedData,
  isRelevant,
  boundary: mergedData?.boundary ?? stage1.boundary,
  parsedData: mergedData,
}
```

`update-page-ocr-result` writes to `file_pages`:

- `ocrText`, `ocrStatus`
- `ocrModel`
- `survivedValidation`
- `isRelevant`
- `fnVersion: OCR_FN_VERSION` (currently `9`; a bump invalidates every
  cached page stage, because the page cache only reuses rows whose
  `fnVersion` equals the current one. Document-level rows use `fnVersion: 3`)

A page can therefore be `ocrStatus = "completed"` while
`survivedValidation = false` (best-effort text on the final stage-1 attempt).

### 3.7 Figure extraction

Gated on:

```ts
extraction.survivedValidation && mergedPage has ≥ 1 resolved box
```

The gate is the MERGED entity/fragment figure state (question, solution and
option boxes), not the stage-1 `hasAnyFigure` flag: stage 2 is the figure
authority.

Cached `extract-figures` output is reused when it is an array. Otherwise:

1. `step.run("extract-figures-from-page")` →
   `extractFiguresFromPage(parsedData, signedUrl, pageNo, fileId, userId,
   documentId, fileName)`
2. `step.run("cache-extracted-figures")` persists `{ extractedFigures }`

Cropping details (`extract-figures.ts`):

- Retriever chosen by file extension: `.pdf` → `PDFStoragePathsRetriever`,
  otherwise `ImageStoragePathsRetriever`.
- Figure storage paths:
  - PDF: `…/files/{fileId}/figures/p{pageNo}/{name}.png`
  - image: `…/files/{fileId}/figures/{name}.png`
- Figure name:
  `path-{segmentsForFilename(path)}-{q|s|opt-x}-{index}-{xMin-yMin-xMax-yMax}`
  with bbox coordinates rounded to thousandths. There is no random suffix
  when a bbox is available.
- For every box:
  - `cropAndUploadFigure` fetches the signed page URL again, reads dimensions
    with sharp, computes `computeCropRegion`, extracts, encodes PNG, uploads
    with `upsert: true`
  - `computeCropRegion` clamps box coordinates to `[0, 1]`, pads each edge by
    `1%` of the page dimension (`FIGURE_CROP_PADDING_FRACTION = 0.01`), rounds
    and clamps to image bounds
- Duplicate crops on the same page are skipped when the figure type, option
  key, and IoU ≥ `0.85` match.
- Entities are processed first, then the page-top continuation fragment (the
  page's first pathless entity when `top.cutoff` is true).
  `bottom.lastLabelPath` is a pure pointer and carries no figures.
- A pathless page-top fragment's crops are keyed under `["@start"]`; the
  stitcher later re-binds them to the paired item's real path.

> Each figure re-downloads the page image. This is simple and correct, but it
> is N fetches for N figures on a page.

### 3.8 Return shape

```ts
{
  pageNo, pageId, fileId,
  rawText,
  survivedValidation,
  status: "completed" | "failed",
  isRelevant,
  boundary,
  hints?,
  parsedData,
  extractedFigures,
}
```

### 3.9 Page kind and answer-key paths

File: `src/inngest/functions/v3/ocr-page/page-kind.ts`

Stage 1 classifies each PAGE (never an entity): `questions` | `solutions` |
`answer_key` | `mixed` | `front_matter` | `other`. When the model omits it,
`inferPageKind` derives it from the entities (question text/options vs solution
prose vs bare answer rows).

Solutions papers print `21(a)`: the trailing letter is the ANSWER KEY of
question 21, not a sub-question label. A model that reads it as a segment emits
path `["21","a"]` — a path no question paper prints — so the solution can
never bind and survives as a duplicated, solution-only row.

`planAnswerKeyPathRenames(pages)` plans the demotion at DOCUMENT scope (a
serial's sub-question letters can be split across pages). Every guard must
hold:

1. the page kind allows suffixes (`solutions` / `answer_key`, or `mixed` with
   at least two candidate serials);
2. the entity carries solution content and prints no options;
3. the path is exactly `[arabic serial, a-d letter]`;
4. the exact path is not printed by question content anywhere in the document
   (if the questions paper prints `21(a)`, it is a real sub-question);
5. within one file the serial does not print two or more distinct trailing
   letters (`1(a)` and `1(b)` are a sub-question series).

`renamePagePaths(page, plan)` applies the plan to entity paths, the
boundary's `firstLabelPath` / `lastLabelPath` and the section ranges together,
so stitching never sees a boundary pointing at a path the entities no longer
use. `merge-ocr-results` also re-keys the page's crops through the same plan,
so a demoted entry's figures follow it to the real path.

---

## 4. Document extraction — `extract-questions-from-document-v3`

File: `src/inngest/functions/v3/extract-questions/func.ts`

- Event: `v3/documents/extract`
- Data: `{ userId, documentId }`
- `onFailure`: reads the original event from
  `event.data.event.data` and marks the document `failed` when both
  `documentId` and `userId` are present.
- No function-level concurrency key; page OCR itself is globally limited to 3.

### 4.1 Resume and fan-out

1. `fetch-document-pages` → `getDocumentWithPages(userId, documentId)`.
   - No files → mark `failed`, return.
   - Files come back **newest-created first** (`ORDER BY
     document_files.createdAt DESC`); pages are ordered by `pageNo ASC`
     within each file.
2. Build `allDocPages`:
   - `storagePath` is always
     `PDFStoragePathsRetriever.getDocumentFilePageSourceUrl(..., "webp",
     pageNo)`
   - carries `ocrStatus`, `ocrText`, `survivedValidation`, `isRelevant`
3. A page is already complete when:
   ```ts
   ocrStatus === "completed" &&
   ocrText !== null &&
   ocrText.trim().length > 0 &&
   survivedValidation !== false
   ```
   `pagesToProcess` is everything else.
4. `isAlreadyInMerging = processingStatus === "merging_questions"`.
5. If `isAlreadyInMerging && pagesToProcess.length === 0` → skip OCR and go
   straight to merging.
6. Else if `pagesToProcess.length > 0`:
   - mark document `extracting_questions`
   - `Promise.all(pagesToProcess.map(step.invoke("ocr-page-<pageId>", {
     function: ocrPage, data: … })))`
   - collect results in `newResultsMap` by `pageId`
7. Else (all pages already complete, document not yet `merging_questions`) →
   log and continue; no status change here.

### 4.2 Rebuilding page results from `extraction_steps`

`fetch-document-extraction-steps` loads every `extraction_steps` row for the
document. Rows are split:

- `pageId != null` → `pageStepsByPageId[pageId][stepName]`
- `pageId == null` → `docStepsByName[stepName]`

Only `fnVersion === 3` rows are considered.

For every page in `allDocPages`, the result is:

- the fresh `step.invoke` result when present, otherwise
- reconstructed from cached page rows:
  - `rawText = page.ocrText ?? stage1Out.rawText ?? null`
  - `status = page.ocrStatus === "completed" ? "completed" : "failed"`
  - `survivedValidation = page.survivedValidation ?? (cachedMerged != null)`
    (an explicit `false` is preserved)
  - `boundary` from `cachedMerged`, else `EMPTY_PAGE_BOUNDARY`
  - `parsedData = cachedMerged`
  - `extractedFigures = cachedFigures`

Pages that are `completed && isRelevant && !parsedData` are re-invoked once
(“completed pages lack v3 structured parse data”). This recovers documents
processed by an older function version.

> The recovery invocation reuses the same step id
> `ocr-page-<pageId>`. Within one run, Inngest resolves that id to the earlier
> memoized invocation, so recovery genuinely re-runs only for pages that were
> not invoked earlier in this run (the cache-only case).

### 4.3 Completeness gate

A page is failed when:

```ts
status !== "completed" || !rawText || rawText.trim().length === 0
```

If any page fails:

1. mark the document `failed`
2. throw `OcrPageFailedError`

The gate does **not** check `survivedValidation` or `isRelevant`. A page with
best-effort text (`completed`, non-empty `ocrText`,
`survivedValidation = false`) passes the gate; the stitcher later skips it if
`parsedData` is absent. A completed but irrelevant page with empty text fails
the whole document.

If all pages pass:

1. mark `merging_questions`
2. collect all `extractedFigures` across page results
3. `step.run("merge-ocr-questions")` → `mergeOcrResults(allOcrResults,
   allExtractedFigures)`
4. cache document-level `merge-questions`:
   `stepInput: { pageCount }`,
   `stepOutput: { questionsCount, unresolvedCount, warnings }`
   (informational only; the stitcher is re-run, not restored from this row)

### 4.4 Resolver pass

Runs only when `stitchResult.unresolved.length > 0`.

Context built:

- `pageRawTexts: Map<pageNo, rawText>` for every page result
- `neighbors` per unresolved id: previous/next resolved question in the same
  file by first page number (`<=` / `>=` includes the same page), with label
  and question text

Caching:

- `docStepsByName["resolver-pass"]` is reused when
  `Array.isArray(cached.resolved)`
- otherwise `step.run("resolve-unresolved-entities")` calls
  `resolveUnresolvedEntities(...)` and persists the full outcome
  (`resolved`, `discarded`, `failed`) as the document-level step

If the resolver throws, the error is logged and extraction continues with the
stitched questions only.

`resolveUnresolvedEntities` (`resolver.ts`):

- one Gemini call for all leftovers, `resolverJsonSchema` (all fields
  required + nullable)
- prompt includes each entity's problem, raw entity, neighboring questions
  (300 chars), and the page's raw OCR text (1200 chars)
- model chooses `action: "resolve" | "discard"` per entity
- parse: JSON, strip think tags, extract payload, `nullsToUndefined`,
  `safeParse`
- a parsed response with no results marks every unresolved id as failed
- `resolve` with no question text and no options → discarded
- cross-check: if `answerValue` exactly matches an option's text, that option
  becomes `correctOption`
- resolver questions get:
  - `pathKey: "resolved:<id>"`
  - `needsReview: true`
  - `reviewReasons` from the unresolved reasons + resolver notes
  - `marks: result.marks ?? 1`
  - readiness and figure failure reasons computed normally
  - `figureNotFound` inherited from the unresolved entity
- unseen ids → `failed`

Resolver-recovered questions receive no cropped figures in practice: the
strict figure-mapping pass skips `resolved:` keys, and no page crop is ever
keyed to a resolver id.

### 4.5 Figure mapping

`mapExtractedFiguresToQuestions(resolvedQuestions, allExtractedFigures,
figureScopes)` is pure and always runs after the resolver.

Figures are attributed per PAPER, not per file. A printed path is unique only
inside one paper, and a document holds several (a questions paper, its
solutions paper, another year's paper), each numbering from 1. `figureScopes`
comes from the pairing: every solutions file resolves to the question paper it
annotates, and any other file is its own scope. Crops are grouped by
`figureKey(scope, pathKey)`, so one paper's "3" can never take another paper's
crops, while a solution crop legitimately reaches the question paper it
belongs to.

Each resolved question carries a `recordKey` — the stitcher's cluster key
`<fileId>#d<domain>::<sectionLabel>::<pathKey>` — so the same printed path in
two streams of one paper cannot share crops either.

Pass 1 — same scope, same `pathKey`:

- skips `pathKey.startsWith("resolved:")`
- a crop from the SAME file must be on a page the question spans and in the
  question's domain segment (`undefined` acts as a wildcard)
- a crop from the PAIRED solutions paper is accepted on any page and any
  domain: page numbers and domain segments restart per file, so the
  deterministic one-to-one pairing is the only valid guard

Pass 2 — same file, neighbouring page:

- same `pathKey`, same `fileId`, same domain
- the figure's page is within `ADJACENT_PAGE_WINDOW` (1) of the question's
  pages (split entity, or the diagram pushed onto the facing page)
- skipped when pass 1 already mapped the question

`takeFigures`:

- consumes every candidate (`consumed`), so one crop can never appear on two
  questions
- dedupes by identical `storagePath`, or same file+page with IoU ≥ `0.85`
- question diagrams: all kept paths joined with `,` into a TEXT value
- solution diagrams: same
- option diagrams: first figure per option key wins
- result map is keyed by `recordKey ?? figureKey(scope, pathKey)`; the same
  entry is also stored under the scope-qualified alias
  `figureKey(scope, pathKey)` when that key is free, which is how a child
  question reuses its parent STEM's crops without reaching into another paper

`save-questions` looks up the record key first, then the scope-qualified
`figureKey`, where the scope is `figureScopes[q.fileId] ?? q.fileId`.

`record-map-figures-step` caches only a summary
(`totalFigures`, `totalQuestions` → `questionsWithFigures`).

### 4.6 Passages and persistence

If `resolvedQuestions.length === 0`:

- mark document `completed`
- return `{ success: true, totalQuestionsSaved: 0, message: "No questions
  found in document." }`

Otherwise:

1. Collect distinct trimmed `passageContent` values.
2. `step.run("create-passages")` → `createManyPassages`; build a
   `content → id` map.
3. `step.run("save-questions")`:
   - `questionId = generateUUIDv7()`
   - `passageId` from the passage map
   - diagrams only for non-`resolved:` questions
   - `questionText = q.question.trim()`; empty → `null`
   - options: `{ key, text: opt.text ?? null, diagram:
     diagrams?.optionDiagrams[key] ?? null }`
   - payload:
     `{ id, chapterId: null, passageId, fileId, question, options,
     correctOption, marks, questionDiagram, hint, solution, solutionDiagram,
     failureReasons, isReady }`
   - `questionsRepository.createMany`
   - any DB error → `QuestionPersistError`
4. `mark-document-completed`.

Not persisted by this stage:

- `subject` — used for passage heuristics and returned in the step summary,
  but the questions table has no subject column
- `answerValue` — used for readiness and option cross-checking only
- `needsReview` / `reviewReasons` — logged, not persisted
- `figureDescription` — see §3.5
- difficulty — never extracted; DB default `medium` applies

`chapterId` is always `null`; chapter assignment is a later concern.

---

## 5. Stitcher — `resolveEntities`

File: `src/inngest/functions/v3/extract-questions/resolve-entities.ts`

Pure: no DB, no LLM, no network. Pipeline:
**COLLECT → CLUSTER → RECONCILE → EMIT**.

### 5.1 Page order and file boundaries

- Pages are grouped by `fileId` in first-appearance order, then sorted by
  `pageNo` within each file.
- File order is the order `func.ts` passes, which is the query order:
  **newest-created file first** (`createdAt DESC`). The code comment calls it
  “insertion order”; the actual order is the DTO order.
- Files are processed one whole file at a time because `pageNo` restarts per
  file; a global page sort would interleave a question paper with its
  solutions paper.
- A file boundary resets **all** walk state: active section, pending section,
  numbering context, open item, domain segment.

Pages are skipped when `status !== "completed"`, `isRelevant === false`, or
`parsedData` is absent. A completed page without parsed data produces a
warning.

### 5.2 Phase A — COLLECT

Walk state:

- `activeSection`
- `pendingSection` (a section that names its `startPath` but has not been
  reached yet)
- `numberingContext` (last resolved path)
- `openItem` (the item the previous page left open)
- `domain` (`{ seq, maxTopValue }`)
- `lastBlockClusterId` / `lastBlockPath` (per-page scratch)
- `freshSectionThisPage`

Section handling per page:

- `continuesPathFromPrevious: true` → keep the active section, update
  `eachMarks` / `endPath` when present. If no section is active, warn and
  treat it as new.
- A section with `startPath` → stored as `pendingSection`; it does not govern
  earlier questions on the page. `promoteSectionForPath` activates it when
  the walk reaches `startPath` (same label kind, `value >= start`), and marks
  the page as a fresh section so the restart is not read as a content rift.
- Any other section → becomes active immediately; if the page did not open
  mid-item (`startsOpen` false), `numberingContext` is cleared. A fresh
  section also legitimizes a numbering restart.
- `expireSectionForPath` clears the active section once a path advances past
  `endPath` (same label kind, greater value).

Page boundary contract:

```
top.cutoff             the page opens mid-content
top.firstLabelPath     printed label available at the top (or null)
bottom.lastLabelPath   printed path of the page's last entity (or null)
bottom.lastPieceCutOff the page stops mid-entity
```

The top continuation is the page's FIRST entity, and it is a continuation only
when it prints no path (`top.cutoff && !entities[0].path?.length`).

Page-top fragment:

- **passage fragment** → append to the most recent passage chain, or start
  one if none.
- **answer row** → `collectAnswerRow(fragment, top.firstLabelPath)`.
- **question/solution/options fragment**:
  - no `openItem` → unresolved `["unlabeled-fragment"]`
  - otherwise attach to `openItem`'s cluster/path as a continuation and
    record a `@start` → real-path figure rebind

A page whose first entity PRINTS its label is an ordinary entity with its
printed path; `top.firstLabelPath` then only describes the page's top edge.

Each visible entity:

- **passage** → push a fresh passage chain and return. Passage continuation
  travels only through the page-top continuation fragment.
- **answer row** (`isAnswerRowEntity`) → `collectAnswerRow`; an entity that
  also has solution text/figures is not an answer row, so its solution is
  not dropped.
- **no question/solution/options** → ignored.
- **pathless entity**:
  - attach to `openItem` if one exists (sanctioned degraded continuation)
  - otherwise unresolved `["unlabeled-fragment"]`
- **path inheritance**:
  - `resolveInheritance` tries `numberingContext` and `openItem.path` with
    `inheritPath`
  - only an extension that adds ancestor levels counts as `derived`
  - inheritance is the contract's designed stitch, so it is recorded as
    provenance (`Item.folds`), not as a review reason. Only a CONFLICT — two
    anchors reconstructing different paths — is an ambiguity
    (`path-inherited:…`)
  - a re-printed continuation whose path equals `openItem.path` is collected
    as a continuation of that item
- `collectContent` then:
  - expires/promotes sections
  - runs ordering-based domain-rift detection (skipped for fragments merged
    into an open item)
  - builds `clusterId = "<fileId>#d<domain.seq>::<sectionLabel>::<pathKey>"`
  - stores `scopedKey = "d<domain.seq>|<sectionLabel>|<pathKey>"`
  - updates `numberingContext`, `lastBlockClusterId`, `lastBlockPath`

Page-bottom bookkeeping:

- If the page collected at least one content block, `openItem` = last block's
  cluster/path.
- Else if `bottom.lastLabelPath` exists, `openItem` gets a synthetic cluster
  id derived from the file/domain/section/path.
- Else `openItem = null`.

`bottom.lastLabelPath` is a pure pointer: the bottom entity's content is
already in `entities` under its printed path, and `lastPieceCutOff` only says
whether the next page continues it.

### 5.3 Phase B — CLUSTER

Blocks group by `clusterId`. The first block creates an `Item`; later blocks
append in arrival order:

- question text appended
- question/solution figures appended with exact-box dedupe
- options text concatenated with a space; first figure per option wins
- first answer key / answer value / marks / subject wins
- `figureNotFound` is OR-ed (strongest true evidence wins)
- figure descriptions deduped
- `pageNos` unioned

If a block contributes genuinely new question text outside a continuation and
the item already has question text, the item gets a
`duplicate-path:<path> merged on page <n>` ambiguity flag. It is never
fabricated away.

### 5.4 RECONCILE

Decidable only after every page has been seen.

0. **Question paper ↔ solutions paper (DETERMINISTIC).**
   `pairQuestionAndSolutionFiles` decides which solutions file annotates
   which question paper: `0.6 * file-name similarity + 0.4 * printed-path
   coverage`, greedy best-first, one-to-one on both sides, ties broken on
   `fileId`; a pair below 0.25 path coverage is never made. Within a pair a
   solutions entry is folded into the question with the same `pathKey`
   unconditionally — text similarity is never used, because a solutions paper
   re-prints the stem in its own words.
   - exact path printed once in the question paper → fold
     (`paired-file-path`)
   - exact path absent, but it ends in `a`–`d` and stripping the letter
     leaves exactly one question → fold it and record the letter as the
     answer key (`paired-file-answer-suffix`)
   - several candidates → prefer the same section label; still several →
     unresolved `ambiguous-attachment:…`
   - no question with that path at all → the entry is DROPPED with a warning:
     a solutions paper annotates the paper, it never adds questions

   These folds are decidable, so they are recorded as provenance
   (`Item.folds`) and never set `needsReview`. Bare answer rows are pairing
   EVIDENCE as well: a solutions paper that prints only a key strip has no
   content items at all, and without them its file looks empty and is never
   paired.

1. **Content-less items** (no question text/figures/options) fold into the
   question item with the same `pathKey`:
   - preference: same file + same domain segment → same file → cross-file
   - exactly one candidate → fold
   - multiple candidates → warn + unresolved
     `ambiguous-attachment:<path> matches <n> question records`; the item is
     removed so its content is not silently dropped
   - zero candidates → item survives and reaches the resolver via the
     “usable” check
2. **Lone-child items** fold into a unique parent item when they look like a
   mangled re-print:
   - path length ≥ 2
   - no siblings at its own level
   - exactly one parent item with question content (same file+domain
     preferred, then same file, then cross-file)
   - fold only when it is a cross-file solution or its text re-prints the
     parent (`isReprintOf`, ≥ 70% shared words)
   - real sub-questions have siblings and survive
3. **Question items with the same `pathKey`** merge only when their stems
   re-print each other:
   - same file + same domain first, then cross-file
   - never cross-domain within the same file (the rift separates them)
   - the item with printed options wins as the merge target

`foldItem` transfers everything: question/solution text and figures, options,
answer key/value, marks, subject, `figureNotFound`, descriptions, pages; the
target's identity (path, file, section, stem) wins.

### 5.5 Phase C — EMIT

1. **Path tree** per `domainId + sectionLabel`:
   - every surviving item is attached under its canonical path chain
   - ancestors never printed as items become phantom nodes (`item: null`)
   - parent/child/sibling relations come from this tree
2. **Ancestor stems**:
   - `stemFor` walks ancestors top-down, joining their question text and
     taking the first defined subject/marks
3. **Stem-only items**:
   - `!hasOptions && answerKey === undefined && solutionAnswerValue ===
     undefined && children.size > 0`
   - not emitted as their own row; their text/subject/marks flow into the
     children
4. **Emission per item**:
   - `questionText = ancestor stems + own text`, joined/normalized
   - options in A/B/C/D order; text `null` when the option key exists but
     prints no text
   - `crossCheckOption`: if `solutionAnswerValue` exactly equals an option's
     trimmed text, that option is the correct one
   - `usable = questionText || questionFigures || options`; otherwise
     unresolved `no-usable-content:<ambiguity or "empty text">`
   - `correctOption = answerKey ?? crossCheckOption ?? null` (never
     defaulted to A)
   - marks priority:
     `solutionMarks ?? question marks ?? ancestor marks ?? sectionEachMarks
     ?? 1`
   - subject: item subject, else ancestor subject
   - `figureNotFound` maps to `figure_unresolved`
   - `needsReview = ambiguous.length > 0`; reasons become
     `reviewReasons`
   - readiness is computed now and stored for later answer-row amendment
5. **Answer-key rows**:
   - the OWNER file is the row's own file, or — for a paired solutions paper —
     the question paper that file annotates. Both papers print the same paths,
     so an unscoped document-wide lookup sees two questions per path and binds
     nothing (this is how a key printed for an unanswered-in-full question
     disappeared). A companion file never binds into a DIFFERENT paper.
   - match by `pathKey` inside the owner file; exactly one → match
   - no exact path but the path ends in `a`–`d` and the stem is the unique
     target → match it and record the letter as the answer key
   - multiple candidates in ONE file: narrow by domain, then by page; still
     ambiguous → warn and leave unresolved. A row from a paired file cannot use
     page/domain (both restart per file), so it is reported, never guessed.
   - unpaired row with no same-file candidate: match only when exactly one
     question in the document has that `pathKey`
   - unlabeled row: bind only when exactly one question of the OWNER file on
     that page still has `answerValue == null`
   - a matched row sets `correctOption` and/or `answerValue`, then removes
     `missing answer key` (and `missing solution` — the question is answered)
     from readiness
   - unmatched → unresolved `["unmatched-answer-row"]`, or a warning when the
     row belongs to a paired solutions paper (never a fabricated question)
6. **Passages**:
   - each passage entity starts a fresh chain (`startPageNo`, `fileId`)
   - a passage continuation fragment appends to the most recent chain
   - binding uses page ranges: candidates are questions in the same file whose
     first page is `>= chain.startPageNo` and `<` the next chain's start page
   - a candidate receives `passageContent` when it is likely comprehension:
     subject `comprehension`, or (not maths/physics/chemistry AND no STEM
     indicators AND has passage-question keywords)
   - `startQuestionPath` / `endQuestionPath` parsed by OCR are **not** used
     by the binder; `isOpen` is unused
7. **Figure rebinding** (after questions are emitted):
   - pathless page-top fragment crops (`@start`) are rewritten to the paired
     item's real path (`fileId`, `pageNo` must match)
   - every figure whose `fileId` + `pageNo` + `pathKey` matches a content
     block gets that block's `domainId`
   - figures whose key does not match a resolved block keep
     `domainId: undefined`, which figure mapping treats as a wildcard
   - crops were already re-keyed through the answer-key plan (§3.9), so a
     demoted entry's figures follow it to its real path

### 5.6 Content-rift / domain segmentation

A single file can contain multiple self-contained numbering streams (even
different subjects), each printing from 1. Identical printed paths would
otherwise cross-attach.

Detection is ordering-based in `maybeAdvanceDomain`:

- only a verbatim, non-continuation, non-derived path with an **arabic**
  top-level label is considered
- skipped entirely on a page where a fresh section just activated
- if the top-level value is **smaller** than the highest top-level value seen
  in the current segment → advance `domain.seq`, reset `maxTopValue`, warn
- otherwise raise `maxTopValue`

`domain.seq` is part of every cluster key and path-tree root, so each stream
stitches strictly within itself. A section restart legitimizes the reset and
is not treated as a rift.

---

## 6. Readiness and failure reasons

File: `src/inngest/functions/v3/extract-questions/readiness.ts`

A question is `is_ready` only when all its parts are present. A printed
ANSWER satisfies the solution requirement: exam solution papers routinely
print a compact answer strip (`48.(c) 49.(d) 50.(a) ...`) with no working, and
those questions are complete — the paper gives no working by design.

| Reason | Condition |
|---|---|
| `missing question` | no question text **and** zero question figures |
| `missing option` | `hasOptions` is true but zero option entries |
| `missing solution` | no solution text **and** no answer (a printed key or value satisfies it) |
| `missing answer key` | no printed key **and** no answer value |
| `figure_unresolved` | `figureNotFound === true` (separate axis) |

`hasOptions` at emission is `item.hasOptions || answerKey !== undefined`, so
an answer-key-only entity is treated as multiple-choice and gets
`missing option`.

`not_ready_reason` is the combined array:
`[...readinessReasons, ...(figure_unresolved ? ["figure_unresolved"] : [])]`.

Answer-key rows can amend readiness later: a matched key/value removes
`missing answer key`; if neither remains, it is re-added. The figure reason is
never changed by an answer row.

Canonical values live in `src/db/schemas/questions/questions.ts`
(`FAILURE_REASONS`); tests assert the pipeline lists stay in sync.

---

## 7. Identity: paths, keys, labels

File: `src/inngest/functions/v3/ocr-page/path-utils.ts`

- `canonicalizeSegment` strips surrounding parens/brackets, trailing
  dots/colons/commas, common prefixes (`Q.7`, `Question 4`) and folds case.
- `pathKey(path)` = `JSON.stringify(canonicalSegments)`; missing/empty path
  is `"[]"` (the unlabeled continuation slot).
- Roman and arabic labels remain distinct kinds (`ii` ≠ `2`).
- `labelKind` / `labelValue` drive sequence sanity (`ii > i`), roman
  conversion, and label-style suggestions.
- `inheritPath` hypotheses:
  1. sibling/continuation — advance the deepest visible level
  2. complete re-print — the suffix is a full path starting a new top-level
     item, accepted only when the top-level label advances
  3. deeper suffix — trim the ancestor chain and append the visible suffix
- `extendPath` is a simpler ancestor-extension helper used where a suffix
  must not duplicate an existing segment.
- `formatPathDisplay` renders `["4","ii"]` as `4(ii)`.
- `segmentsForFilename` keeps only `[a-z0-9-]` for storage names.
- `START_FRAGMENT_SLOT = "@start"` is the synthetic path for a pathless
  page-top fragment.

---

## 8. Storage layout

```
user/{userId}/documents/{documentId}/files/{fileId}/
  {original filename}
  pages/page-{n}.webp                    # normalized OCR page
  figures/p{n}/{figure-name}.png         # PDF documents
  figures/{figure-name}.png              # image documents
```

Figure names include the path, part type, index, and quantized bbox, e.g.
`path-4-ii-q-0-120-340-560-780.png`.

---

## 9. Step and cache matrix

### Page-level (`extraction_steps` with `pageId`)

| Step name | Written by | Contents | Read to skip |
|---|---|---|---|
| `ocr-stage-1` | `ocr-page-v3` | `{ rawText, parsed }` | stage-1 LLM |
| `ocr-stage-2` | `ocr-page-v3` | `{ rawText, parsed }` | stage-2 LLM |
| `ocr-merge` | `ocr-page-v3` | `{ mergedData }` | re-merge |
| `extract-figures` | `ocr-page-v3` | `{ extractedFigures }` | re-crop |

### Document-level (`extraction_steps` with `pageId = null`)

| Step name | Written by | Contents | Read to skip |
|---|---|---|---|
| `stitch-probe` | `extract-questions` | probe + plan + streams + hints | not read |
| `merge-questions` | `extract-questions` | counts + warnings | not read |
| `resolver-pass` | `extract-questions` | full resolver outcome | resolver LLM |
| `context-pass` | `extract-questions` | context-pass outcome | not read |
| `map-figures` | `extract-questions` | figure-count summary | not read |

### Process-document

`process-document` writes no `extraction_steps` rows. Its Inngest step ids are
`mark-document-as-processing-files`, `mark-files-as-running`,
`preprocess-file-<fileId>`, `mark-files-as-completed`,
`create-ready-pages`, `trigger-extract-questions`, etc.
`PROCESS_DOCUMENT_STEP_NAMES.PREPROCESS_FILE = "preprocess-file"` is metadata,
not the actual step id used for caching.

### Uniqueness

- Page rows: unique on
  `(documentId, fileId, pageId, stepName)` where `pageId IS NOT NULL`.
- Document rows: unique on `(documentId, stepName)` where `pageId IS NULL`.
- `upsertExtractionStep` generates a UUIDv7 per call and upserts on the
  appropriate conflict target.
- Every read filters to `fnVersion === 3`.

---

## 10. Nuances, invariants, and gotchas

1. **Two cache layers.** Inngest memoizes step results within a run;
   `extraction_steps` lets a fresh run skip LLM work. Stage 1 is cached before
   stage 2, so a stage-2 retry does not redo text extraction.
2. **Empty stage-1 cache is not a hit.** The hit check requires
   `cachedStage1.rawText` to be truthy, so a cached `rawText: ""` will not be
   reused.
3. **Stage-1 final validation is best-effort.** It logs and proceeds with no
   parsed data. The page can be persisted `completed` with
   `survivedValidation = false`; the stitcher skips it, and the document can
   still complete if the text is non-empty.
4. **The completeness gate ignores `survivedValidation` and `isRelevant`.** It
   only checks status + non-empty text. An irrelevant page with empty text
   fails the document.
5. **Stage 2 is analysis-driven and triple-gated.** It runs only when the
   page has a content block, stage 1 reports `hasAnyFigure`, AND at least one
   block is flagged `canNeedFigure`; text-only pages and pages whose blocks
   were all ruled out never pay for it. It receives the page image plus only
   the flagged blocks' transcribed text — the list is a suspicion list, and a
   supplied block may turn out to need no figure at all.
6. **Stage-2 path discipline.** Unknown paths are dropped with a warning;
   duplicate paths keep the first item with a warning. Paths must be exact
   after canonicalization or the boxes cannot bind to transcribed content.
7. **Coordinates are normalized before the merge.** Stage 2 asks for 0–1000
   integers; parsing converts to 0–1 fractions page-wide (or per item for
   stray scales). The merge never rescales; crops assume 0–1.
8. **Figure extraction needs resolved boxes.** No accepted box → no crops.
   The gate is the merged figure state; a `missing_figure` issue has no crop
   to fall back on inside its own page.
9. **Page image is fetched once per figure crop.** Correct but N fetches per
   page.
10. **`step.invoke` recovery reuses a step id.** The “missing parsed data”
    recovery invokes `ocr-page-<pageId>` again; within the same run Inngest
    returns the earlier memoized result, so it only truly re-runs for
    cache-only pages.
11. **`pageRawTexts` is keyed by `pageNo` only.** Page numbers restart per
    file, so with multiple files a later file's page text overwrites an
    earlier file's same-numbered page in the resolver context. The
    neighboring-question context is file-scoped, but raw page text is not.
12. **File order is newest-first.** `getDocumentWithPages` orders files by
    `createdAt DESC`; the stitcher preserves that order. This matters for
    cross-file merge target preference and passage binding.
13. **`merge-questions` / `map-figures` caches are summaries only.** They are
    written for observability and never read to skip work. A new run always
    re-stitches (pure and cheap) and re-maps figures.
14. **Resolver cache is document-level and not invalidated by content
    changes.** It is reused whenever `resolved` is an array, so a changed
    unresolved set can receive a stale outcome.
15. **Resolver failures are non-fatal.** They are logged; stitched questions
    are still persisted.
16. **`subject` is not persisted.** It is used for passage binding and
    returned in the save-step summary only.
17. **`answerValue` is not persisted.** It satisfies `missing answer key` and
    cross-checks options, but the questions table has no answer-value column.
18. **`figureDescription` feeds the context pass.** Stage 2 stores it, the
    stitcher collects it into `Item.figureDescriptions`, and
    `ResolvedQuestion.figureDescriptions` / `parentContext.figureDescriptions`
    hand it to the text-only context pass. Still no DB column.
19. **Passage binding ignores OCR's `startQuestionPath` /
    `endQuestionPath`.** It uses page ranges plus subject/STEM/keyword
    heuristics. `isOpen` is unused.
20. **Passage continuation has no file check.** A page-top passage fragment
    appends to the most recent passage chain, which could belong to the
    previous file.
21. **Stem-only items are dropped as rows.** A parent with children is not
    emitted itself; its text/subject/marks flow into children. The check does
    not consider solution text, so a parent solution would not be emitted.
22. **`correctOption` cross-check is exact.** It compares the trimmed solution
    answer value to the trimmed option text, case-sensitive.
23. **`hasOptions` includes a printed answer key.** An answer-key-only entity
    therefore gets `missing option`.
24. **No invented data.** Empty question text persists `null`; option text
    persists `null`; `correctOption` stays `null` when nothing evidences it;
    marks default to `1` only after all inheritance sources are exhausted.
25. **Resolver questions receive no figures in practice.** Their `pathKey` is
    `resolved:<id>`; the strict mapping pass skips that prefix, and no page
    crop is ever keyed to a resolver id.
26. **`create-ready-pages` is not idempotent against pre-existing rows.**
    `file_pages` has no unique `(fileId, pageNo)` constraint, so re-running
    process-document on the same document can duplicate page rows.
27. **`process-document` marks all files, not only uploaded ones.**
    `updateFileProcessingStatus` updates every file of the document.
28. **No-files path returns success.** It marks the document `failed` but
    returns `{ success: true, message: "No files found to process." }`.
29. **Figure domain stamping is key-based.** Figures whose `pathKey` does not
    match a resolved block keep `domainId: undefined`, which mapping treats
    as a wildcard rather than a mismatch.
30. **No difficulty extraction anywhere.** The prompt explicitly says so; the
    DB default `medium` applies.
31. **The unlabeled-answer-row filter checks only `answerValue`.** The code
    comment says a candidate must lack both a key and a value, but the actual
    filter is `q.answerValue == null`; a question that already has a printed
    key can still be chosen and overwritten by a pathless answer row.
32. **Answer rows amend readiness in place.** Matching runs before passage
    binding and figure rebinding. A matched row mutates `correctOption` /
    `answerValue`, re-derives readiness and `failureReasons`, but never touches
    figure state or `figureNotFound`.
33. **Figures are paper-scoped, one crop per question.** A solutions file
    shares its figure scope with the question paper it is paired with; every
    other file is its own scope. A crop is consumed by at most one question.
34. **Only guesses set `needsReview`.** Paired-file folds, answer-key
    demotions and ancestor inheritance are recorded as `Item.folds`
    provenance. `needsReview` stays `item.ambiguous.length > 0`, and it is
    logged, never persisted.
35. **The pairing is name-sensitive and one-to-one.** Two papers in one batch
    print identical paths; the file name is what separates them. A solutions
    file with no partner warns, and its entries can only match inside their
    own file.
36. **Page boundaries are shape only.** `top.cutoff` + `firstLabelPath` and
    `bottom.lastLabelPath` + `lastPieceCutOff`; the continuation's content is
    the page's first entity, so nothing is duplicated across the boundary.
37. **A key strip is a complete solution.** Solution papers print answers for
    every question but worked solutions for only some (`48.(c) 49.(d) ...`).
    A printed answer satisfies the readiness solution requirement, so those
    rows are ready with `solution: null`.

---

## 11. File map

| Path | Responsibility |
|---|---|
| `v3/index.ts` | Aggregates step names/meta for all three functions. |
| `v3/process-document/func.ts` | Entry function: status, download, upload, `file_pages`, hand-off. |
| `v3/process-document/preprocessing.ts` | PDFium render + sharp normalize/trim/resize to WEBP. |
| `v3/process-document/steps.ts` | Process-document step metadata. |
| `v3/ocr-page/func.ts` | Two-stage OCR orchestration, cache reads/writes, page persistence, figure extraction. |
| `v3/ocr-page/partial-schemas.ts` | Stage-1 `pageSchema` + stage-2 schemas + JSON schemas. |
| `v3/ocr-page/prompts.ts` | Figure-blind stage-1 prompt + stage-2 figure-analysis prompt. |
| `v3/ocr-page/utils.ts` | Parsers, normalization, `collectStage2Entities`, `mergeStage1AndStage2`, scale repair. |
| `v3/ocr-page/super-schema.ts` | Merged page shape (0–1 boxes, fragments, states). |
| `v3/ocr-page/path-utils.ts` | Path canonicalization, keys, label kinds/values, inheritance. |
| `v3/ocr-page/extract-figures.ts` | Crop/upload figures, names, storage paths. |
| `v3/ocr-page/page-kind.ts` | Page-kind inference + answer-key path demotion plan. |
| `v3/ocr-page/hints.ts` | Image-only page-hint function (`ocr-page-hints-v3`). |
| `v3/stitch/pairing.ts` | Deterministic question-paper ↔ solutions-paper pairing. |
| `v3/stitch/{probe,profile,config,from-ocr,types}.ts` | Page profiles, stitch complexity probe and tier plan. |
| `v3/extract-questions/context-pass.ts` | Text-only post-stitch pass for parent figures and incomplete text. |
| `v3/ocr-page/crop-region.ts` | Pure bbox → pixel geometry + IoU overlap. |
| `v3/ocr-page/errors.ts` | OCR error classes. |
| `v3/ocr-page/types.ts` | `OcrPageResult`, loose boundary state. |
| `v3/extract-questions/func.ts` | Document orchestration, fan-out, cache reconstruction, resolver, figure mapping, persistence. |
| `v3/extract-questions/merge-ocr-results.ts` | Defensive page normalization + `resolveEntities` entry point. |
| `v3/extract-questions/resolve-entities.ts` | Pure COLLECT → CLUSTER → RECONCILE → EMIT stitcher. |
| `v3/extract-questions/resolver.ts` | LLM resolver for unresolved leftovers. |
| `v3/extract-questions/readiness.ts` | `is_ready` / `not_ready_reason` derivation. |
| `v3/extract-questions/figures.ts` | Path-key figure mapping onto resolved questions. |
| `v3/extract-questions/types.ts` | `ResolvedQuestion`, `UnresolvedEntity`, `StitchResult`. |
| `v3/extract-questions/steps.ts` | Document-level step names/meta. |
| `db/schemas/documents/extraction-steps.ts` | `extraction_steps` table + unique indexes. |
| `db/schemas/questions/questions.ts` | Canonical `FAILURE_REASONS`, questions table. |
| `lib/supabase/storage-paths.ts` | Page/figure storage path conventions. |
