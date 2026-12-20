## V1 Q28 sub-part stitching + parent-figure inheritance — implementation status

### Current pipeline flow (per-page architecture)

The work described below is split across three stages; the old monolithic
`v1/extract-questions` function no longer exists. `extractDocument` is the only
entry point, and question extraction is now the document-level `mergeEntities`
stage, fed by the per-page `processPage` workers.

```mermaid
flowchart TD
  UI[documentsService.processDocument] -->|v1/document/extract| ED[extract-document]
  ED --> INSPECT[inspectFile<br/>sniff MIME + count PDF pages, no render]
  ED -->|reconcile file_pages| DB[(Postgres)]
  ED -->|one child run per page| PP[process-page]
  PP --> PRE[preprocess-page<br/>prepare ONE page -> grayscale JPEG]
  PP --> OCR[ocr-page<br/>stage 1 text + edge check, stage 2 figures]
  OCR --> DB
  ED -->|all pages settled| ME[merge-entities]
  ME --> STITCH[merge-ocr-results + stitch<br/>path identity, answer rows, figures]
  ME --> RES[resolver + context pass]
  ME --> SAVE[figure mapping + persist questions]
  STITCH --> SAVE
  RES --> SAVE
  SAVE --> DB
```

Where the modules in this document live now:

- `v1/merge-entities/resolve-entities.ts`, `context-pass.ts`, `readiness.ts`,
  `figures.ts` — plain modules executed inside the `mergeEntities` Inngest
  function (`v1/merge-entities/func.ts`); they are not separate functions.
- `v1/ocr-page/path-utils.ts`, `prompts.ts`, `page-kind.ts` — unchanged
  locations, still part of per-page OCR.
- `v1/stitch/pairing.ts` — unchanged location, consumed by the merge stage.
- Document-level cache invalidation now uses `MERGE_ENTITIES_FN_VERSION`
  (currently `5`) instead of the retired `EXTRACT_QUESTIONS_FN_VERSION`.

### Scope (Phases 0–4 complete)

Q28 sub-parts now stitch correctly, answer keys bind, figures follow inherited paths, and sub-questions that depend on a parent/sibling figure get that figure linked via the context pass.

### What was implemented

**Path reconstruction — `src/inngest/functions/v1/ocr-page/path-utils.ts`**
- `inheritPath` preserves printed case; roman/alpha sub-parts attach under arabic serials (`["28"] + ["II"] → ["28","II"]`).
- Sibling pops back to shallower levels (`["28","VI","ii"] + ["VII"] → ["28","VII"]`).
- Added `normalizePrintedLabel`, `LABEL_KIND_DEPTH`, `isSubLabelKind`.

**OCR prompt + cache invalidation — `prompts.ts`, `func.ts`**
- New PATH rules: keep same-line serial + sub-part labels, copy visible suffixes, never invent ancestors.
- New answer-key rule: never infer/pattern-fill an unprinted answer key.
- `OCR_FN_VERSION` 9 → 10 (invalidates old page caches; page 2 `["28"]` must become `["28","I"]` on re-OCR).
- `MERGE_ENTITIES_FN_VERSION` 3 → 4 → 5 (invalidates stale resolver/context verdicts; the constant replaced `EXTRACT_QUESTIONS_FN_VERSION` when extraction moved into `merge-entities`).

**Strict answer-row matching — `pairing.ts`**
- `stripAnswerKeySuffix` / `answerKeyFromPathSuffix` accept exactly `<arabic serial><letter>` only. `["28","vii","a"]` can no longer strip to `["28","vii"]`.

**Readiness / failure-reason consistency — `merge-entities/readiness.ts`, `merge-entities/resolve-entities.ts`**
- Fixed `solutionAnswerValue: null` being converted to the string `"null"` (suppressed both `missing solution` and `missing answer key`). Now `null`/`undefined` stays `null` everywhere it's read.
- `missing solution` is now pushed whenever solution text is missing, regardless of whether an answer key was printed. Previously it was suppressed when a key existed, so answer-key-only questions with no worked solution were incorrectly marked ready.
- Answer-row amendment now recalculates BOTH `missing solution` and `missing answer key` from the current (possibly amended) state instead of blindly stripping both and only re-adding `missing answer key`. Missing question / missing option are carried forward unchanged.
- Exported `isMissingText` for reuse.

**Figure rebinding + conflict guards — `merge-entities/resolve-entities.ts`**
- Tail → full-path crop rebind for derived/inherited paths (guard: never steal a raw key owned by another surviving item).
- Answer-key/value conflict guards: first key/value wins; adds `answer-key-conflict` / `answer-value-conflict` review reasons.

**Parent/sibling figure inheritance — `merge-entities/context-pass.ts`, `merge-entities/func.ts`**
- `collectParentFigureCandidates()`: deterministic candidate list — nearest ancestor item first, then higher ancestors, then sibling providers (first sub-part, previous sibling, next sibling) only when no ancestor holds the figure.
- Context-pass verdict now includes `figurePathKey`; the LLM picks among candidates only when >1 exist. One candidate → resolved without an LLM call (never trusts a pathKey that isn't a candidate).
- `applyContextPass` rebinds `questionFigures` + `inheritedFigurePathKey`, clears `missing_figure`, refreshes readiness.
- `mapExtractedFiguresToQuestions` reuses inherited crops at figure-mapping time (stays inside the question's own paper scope).

**Map-figures metric — `merge-entities/func.ts`**
- `questionsWithFigures` now counts unique questions with figures, not map entries. Each question can occupy up to two map slots (recordKey + pathKey alias), so `figurePaths.size` overcounted (6 questions → 12 entries). Now each question counts once; a shared/inherited figure counts once per receiving question.

**Stage 1 pageKind — array type (`partial-schemas.ts`, `super-schema.ts`, `page-kind.ts`, `prompts.ts`, `utils.ts`)**
- `pageKind` is now `PageKind[]` (array) instead of a single string, because one page can print several layouts (e.g. `["questions","solutions"]` for a page with both stems and worked answers).
- Removed `"mixed"` and `"front_matter"` values. Kept `"questions"`, `"solutions"`, `"answer_key"`, `"other"`.
- `inferPageKind()` now returns `PageKind[]`: questions+solutions → `["questions","solutions"]`, empty → `["other"]`, etc.
- `isSolutionsPageKind()` / `pageKindAllowsAnswerKeySuffixes()` check array membership.
- The old `"mixed"` guard in `planAnswerKeyPathRenames` is now `kind.includes("questions") && kind.includes("solutions")`.
- Prompt PAGE KIND section updated: array semantics, removed "mixed"/"front_matter", all examples updated to array form.

### Tests

- `tests/v1-subpart-stitching.test.ts`: full Q28 regression fixture (reconstruction, answer rows, malformed `(vii)a` protection, figure re-keying/mapping, answer-key conflicts).
- `tests/v3-path-utils.test.ts`: inheritance + case-preservation tests.
- `tests/v3-answer-key-paths.test.ts`: two-segment suffix guard tests.
- `tests/v3-context-pass.test.ts`: single-candidate deterministic inheritance, model-choice among multiple candidates, pathKey-not-a-candidate guard, prompt emits no image.

All v3 tests pass: **152 passed across 13 files**. Full suite: **215 passed / 4 failed**, all 4 failures are pre-existing and unrelated (`tests/resumable-uploads.test.ts`, UPLOAD_MAX_CONCURRENCY recovery decisions). `tsc --noEmit` reports no type errors in changed v3 files (only pre-existing errors in upload/v1 files).

### Real-document replay (`01a23ab7`, page 2 `["28"]` → `["28","I"]` correction applied)

| Metric | After |
|---:|---|
| Questions | 59 |
| Ready | 56 |
| Not-ready | 3 |
| Unresolved answer rows | 1 |

Remaining not-ready:
- `13` — `['incomplete_solution', 'missing_answer_key']` (source answer cell genuinely blank)
- `28(VI)(ii)` — `['incomplete_solution', 'missing_answer_key', 'figure_unresolved']` (figure now linked to `28(VI)(i)`; answer remains missing)
- `28(VIII)` — `['incomplete_solution', 'missing_answer_key']` (source prints `(vii)a` again instead of `(viii)a`)

Ready questions (e.g. `28(I)` with answer key `C`) correctly have empty reasons.

### Not implemented (deliberate omissions)

- Auto-repair `(vii)a` → `(viii)a` (would require guessing).
- Phase 5 `28(VI)(ii)` figure recovery via sibling context (figure now linked; answer still missing — that's a source defect).
- Skipping pure answer rows in the LLM resolver (cost optimization only).

### Prerequisite for production

A real re-OCR is still required for page 2: the `(I)` label was lost in cached stage-1 output and cannot be reconstructed from answer rows alone. The `OCR_FN_VERSION` bump invalidates old page caches on the next run.

### Changed files

- `src/inngest/functions/v1/ocr-page/path-utils.ts`
- `src/inngest/functions/v1/ocr-page/prompts.ts`
- `src/inngest/functions/v1/ocr-page/func.ts`
- `src/inngest/functions/v1/ocr-page/partial-schemas.ts`
- `src/inngest/functions/v1/ocr-page/super-schema.ts`
- `src/inngest/functions/v1/ocr-page/page-kind.ts`
- `src/inngest/functions/v1/ocr-page/utils.ts`
- `src/inngest/functions/v1/stitch/pairing.ts`
- `src/inngest/functions/v1/merge-entities/resolve-entities.ts`
- `src/inngest/functions/v1/merge-entities/context-pass.ts`
- `src/inngest/functions/v1/merge-entities/func.ts`
- `src/inngest/functions/v1/merge-entities/readiness.ts`
- `tests/v1-subpart-stitching.test.ts`
- `tests/v3-path-utils.test.ts`
- `tests/v3-answer-key-paths.test.ts`
- `tests/v3-context-pass.test.ts`
- `tests/v3-readiness.test.ts`
