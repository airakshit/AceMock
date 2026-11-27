# V3 Extraction Pipeline — Change Set (implemented per `Extraction.md`)

This document records every change made to the v3 path-based extraction
pipeline to match the schema annotated in [`Extraction.md`](./Extraction.md),
plus the approach taken for the stitching problems (content drift / domain
segmentation and subquestion parent inference). It also records the later
architectural revision: **stage 1 is now completely figure-blind and stage 2
owns all figure requirement analysis, ambiguity resolution and assignment.**
**No database migration was run** — the operations you must execute are
listed at the bottom.

Everything below is covered by `npx vitest run "tests/v3-"` (101 tests, 5
files — all passing) and `npx tsc --noEmit -p tsconfig.json` (zero v3
errors; only the pre-existing baseline errors in `scripts/`,
`src/features/documents`, the v1 `extract-questions` projection imports and
`tests/resumable-uploads.test.ts` remain).

---

## 1. Figure analysis moved entirely to stage 2 (stage 1 is figure-blind)

**Before:** stage 1 made a per-block figure judgement (`needsFigure` on the
question, solution and every option) and stage 2 was *target-driven* — it
only localized the parts stage 1 had flagged.

**Now:** stage 1 performs **no figure analysis at all**. It extracts
questions, options and solutions with clean, render-ready LaTeX and nothing
else — no figure booleans, no descriptions, no coordinates. Stage 2 owns the
entire figure decision:

1. It receives the page image plus the **complete entity inventory** derived
   from stage 1 (`collectStage2Entities` in `ocr-page/utils.ts`): every
   entity that carries transcribable content, with its printed `path`, its
   question stem text, solution text and option texts.
   - Answer rows (answerKey/answerValue only) are excluded — they can never
     need a figure.
   - A **figure-only block** (present question/options block with empty
     text) IS included: it prints no words precisely because it is a
     diagram, so stage 2 must know it exists to find its figure.
   - Entities sharing one printed path are merged into one inventory entry.
   - Only the FIRST pathless (continuation) entity is sent — the single
     `path: null` stage-2 slot can bind to exactly one entity. Extras are
     dropped with a warning; stage-2 ambiguity never fails the page.
2. For **every** entity it re-derives whether a figure is required (explicit
   figure references, named drawn objects, option-derivability, adjacency is
   zero evidence), searches the whole page, resolves ambiguity, and assigns
   each diagram to the correct entity/part (question stem / solution /
   option) by content match — never by the label the diagram happens to sit
   under.
3. It emits **one item per inventory entity** with its verdict
   (`needsFigure`), the boxes it found, `noMatchingFigure` and
   `figureDescription`. Entities judged figure-free are emitted explicitly
   with `needsFigure: false` and empty figures.

Stage 2 now runs on **every relevant page with at least one analyzable
entity** — not only pages that contain figures — because only stage 2 can
decide whether a page's diagrams are required by its questions.

Derivation (in the merge, `ocr-page/utils.ts`):

| Stage-2 verdict | `figureNotFound` |
|---|---|
| `needsFigure=false` | `false` — the entity needs no figure; any boxes it still reported are contradictory and dropped |
| `noMatchingFigure=true` | `true` — a figure was required but none on the page matches; boxes (if any) are dropped |
| `needsFigure=true`, no boxes | `true` |
| `needsFigure=true`, boxes reported | `false` |
| `needsFigure` absent, boxes reported | `false` (tolerant parsing) |
| `needsFigure` absent, no boxes | absent — no verdict to record |
| Path not in the inventory | item dropped whole (hallucination) |

**Single failure axis.** `figureResolved` and `figureMismatch` were removed
pipeline-wide; `figureNotFound` is the only figure flag and maps to the only
figure failure reason, `figure_unresolved`. Removal sites: stage-2 Zod +
JSON schema, merged-entity super schema, merge logic, `ResolvedQuestion`,
readiness derivation, resolver fallback, the stitcher's items/folds, the
persistence command/repository, the `updateFigureResolved` repository method
(it had no callers), and the DB schema (`figure_resolved` column + the two
enum values).

## 2. `figureDescription` — new stage-2 field (figure localization)

- The figure-localization stage is the only stage that actually SEES the
  diagram, so it is the one that describes it: the stage-2 item schema
  gained `figureDescription` (string | null). The contract is strict about
  WHEN it may be written — **only after a figure is actually found**: it
  must describe what the model SEES inside the box(es) it just localized
  (drawn objects, labels printed inside the diagram, the data it supplies),
  and it must NEVER be reconstructed from the question/solution text alone —
  before a figure is found there is nothing to describe, and a text-invented
  description would describe an imaginary diagram. It is `null` when
  `needsFigure` is false, `noMatchingFigure` is true, or no boxes were
  reported. That rule lives in the stage-2 prompt (rule 8), the stage-2 JSON
  schema description, and is additionally enforced deterministically in the
  merge: a description is only carried through when the item reported at
  least one kept box (a `needsFigure=false` override drops both boxes and
  description).
- Threaded end-to-end: stage-2 item → merged super entity (entity-level
  field, not a block field) → standalone rewrite jobs.
- **Two consumers:**
  1. **The merged entity** carries it as the figure's durable record.
  2. **Standalone rewrite pass.** Subquestion fragments previously reasoned
     about their parent's figures only through `[[FIG:<path>]]` annotation
     tokens. Now the rewrite job carries `figureDescriptions: string[]`
     (the fragment's own plus every ancestor's stage-2 descriptions) and the
     prompt explains that figures are invisible but described, so the model
     can complete sentences like "From the given circuit…" without any
     parent images. Annotation tokens are still kept verbatim for
     positioning.

Stage 1 never judges or describes figures; it only transcribes text.

## 3. Prompt/schema restructure — descriptions live in the JSON schema

Per the "collective change": every field-level explanation moved out of the
prompts and into the JSON schema's `description` fields
(`ocr-page/partial-schemas.ts`). Both strict schemas now carry rich
descriptions — type, null policy, semantics, traps — for: `pageNo`,
`isRelevant`, `startState`/`endState`, `sections` (including the new label
wording "…'Group A', 'Section C', 'A1' or whatever is printed on the page
that can identify the section"), `entities`, entity `path`, all
question/solution block fields (`text`, `marks`, `subject`, `isStandalone`,
`answerValue`), option blocks, `answerKey`, and every stage-2 field including
the bbox grid semantics and the `needsFigure`/`noMatchingFigure`/
`figureDescription` contract.

The prompts (`ocr-page/prompts.ts`) now keep only **business logic and
critical rules**. The stage-1 prompt states explicitly that figure analysis
is NOT its job; the stage-2 prompt is a full figure-analysis engine (evidence
rules, ambiguity resolution, assignment, path echo, description rule). Both
keep PATH identity, entity kinds, the page-boundary contract, section range
strictness, reading-order patterns, content formatting, and schema-faithful
few-shot examples (stage-1 examples no longer contain any figure fields).

Also tightened: `continuesPathFromPrevious` is a real `boolean` in the JSON
schema (`["boolean","null"]` → `"boolean"`); `pageNo` description is now
"Page number printed on the page, or null when not present."

## 4. Stage 2 — `reasoning="medium"` + hardened path echo

- The LLM service layer (`services/llm/base.ts`) gained a per-call
  `CallRequestOptions` argument with `reasoningEffort`, forwarded as
  `reasoning_effort` on the request body. Gemini's OpenAI-compatible
  endpoint accepts `reasoning_effort` with values `none | low | medium |
  high` (it must not be combined with `thinking_level`/`thinking_budget` —
  we never send those). The ocr-page function now calls stage 2 with
  `{ reasoningEffort: "medium" }`.
- **Path-echo hardening.** The stage-2 prompt's echo rule now states
  explicitly: echo the path of the ENTITY THE FIGURE BELONGS TO — never the
  path printed next to the figure — with a worked example ("question 24's
  circuit diagram is printed right beside question 25's text… you echo
  `["24"]`, NEVER `["25"]`"). The same sentence is baked into the stage-2
  JSON schema's `path` description, and the search rules explain that a
  diagram printed under a neighbor's label whose labels don't appear in the
  entity's text belongs to the neighbor.

## 5. Stitching — content drift (domain segmentation) + subquestion parents

### 5a. Subquestion parent inference via per-block ordering context

The stitcher already reconstructs full paths from printed suffixes
(`resolveIncompletePath` + `inheritPath`), but the numbering context was
only refreshed at page boundaries — a page printing `[28, i]` followed by a
bare `(ii)` would have resolved the suffix against the PREVIOUS page's
context. Now `collectContent` updates the numbering context after every
collected block, so:

- `[28, i]` then `(ii)` on the SAME page → `["28", "ii"]` (sibling, own
  item — never merged into 28(i)'s record);
- `[28, i]` at the bottom of one page, `(ii)` at the top of the next →
  `["28", "ii"]` via the page-boundary context;
- each subsequent `(ii)` inherits from the NEAREST PRECEDING printed chain,
  which is exactly the "correct page's (ii)" requirement: document order is
  the tiebreaker, and a fragment is never attached to a parent printed
  after it.

### 5b. Domain segmentation (content rift)

**Problem.** One document can hold a *content rift*: several
self-contained question sets — even from different subjects — printed one
after another, each numbering its questions from 1 again. The same printed
path (`"1"`, `"1(ii)"`) then exists twice with UNRELATED content, and
section-label scoping alone cannot separate the streams (a rift often
carries no section header at all). Without a boundary, identical paths
merge into one item and cross-attach each other's solutions and answer
rows.

**Approach — ordering-based segment detection during the page walk.**

Each file maintains a `DomainState { seq, maxTopValue }`. During the walk,
`maybeAdvanceDomain` runs before every cluster key is built:

- A block participates only when its path was printed VERBATIM (not derived
  from context) and it is not a continuation of the open item — a derived
  `[4, iii]` following question 5 is not a regression to question 4.
- Only top-level ARABIC numbers are compared (section headers legitimately
  restart numbering with any label kind).
- **Rift signal:** a top-level number SMALLER than the highest top-level
  number printed so far in the current segment. Documents read forward, so
  a number going backwards is either a legitimate section restart or a
  genuine rift.
- **Guards against false positives:** a fresh section activated on this
  page (in the section loop, or a deferred section promoted right here by
  `promoteSectionForPath`) suppresses the bump for the whole page —
  sections restart numbering legitimately. Anything else bumps the segment
  and emits a warning (`…starting domain segment N (content rift)`).
- Segment detection happens *before* `promoteSectionForPath` can mask it,
  and the promotion itself runs first within `collectContent`, so the two
  never fight.

**Scoping.** Every cluster key now embeds the segment:
`fileId#d<seq>::sectionLabel::pathKey` (and the scoped record key
`d<seq>|<label>|<pathKey>`). Content blocks, answer-key rows, and items all
carry `domainId`. All cross-cluster decisions became domain-aware with a
preference ladder:

| Decision | Candidate preference |
|---|---|
| Fold 1: content-less item → question item | same file **and** same domain → same file → cross-file |
| Fold 2: lone child → parent | same file **and** same domain → same file → cross-file |
| Fold 3: same-path reprint merge | same file **and** same domain first, then the rest (the `isReprintOf` stem check still gates every fold) |
| Answer-row matching | exact same-file match → same-domain subset → page-proximity subset → ambiguous |

`ResolvedQuestion` gained an internal (non-persisted) `domainId` so answer
rows can disambiguate same-file same-path questions across a rift.

**Also fixed while here:** every piece of walk state (open continuation
item, active/pending section, numbering context, domain segments) now
resets at FILE boundaries — files are self-contained papers, and the
previous leakage of `activeSection`/`openItem` across papers could attach
the first fragment of a solutions paper to the last open item of the
question paper.

### 5c. Known limitation (documented, not fixed)

Figure crops are still bound by `pathKey + fileId (+ page-span overlap)`.
If two domains in one file print the same path AND both request figures on
overlapping pages, the crop matcher's pass-1 page-overlap rule is the only
separator. This is rare and is surfaced by the existing ambiguity handling;
a follow-up can thread `domainId` through the figure-binding keys.

## 6. Files touched

- `src/services/llm/base.ts` — `ReasoningEffort`, `CallRequestOptions`,
  `reasoning_effort` in the request body.
- `src/inngest/functions/v3/ocr-page/func.ts` — stage 2 runs for every page
  with an analyzable entity (full inventory, not stage-1 figure targets);
  called with `reasoningEffort: "medium"`.
- `src/inngest/functions/v3/ocr-page/partial-schemas.ts` — stage-1
  `needsFigure` removed from the Zod + strict JSON schemas (question,
  solution, options); `figureMismatch` removed; `continuesPathFromPrevious`
  → `boolean`; all schema `description`s; stage-2
  `figureDescription`/`needsFigure`/`noMatchingFigure` contract rewritten.
- `src/inngest/functions/v3/ocr-page/super-schema.ts` — merged entity:
  `figureResolved`/`figureMismatch` removed, `figureNotFound` kept (single
  axis), stage-2 `figureDescription` added at entity level.
- `src/inngest/functions/v3/ocr-page/utils.ts` — `collectFigureTargets`
  replaced by `collectStage2Entities` (full entity inventory, first pathless
  only); merge derivation table above; figure-description gating.
- `src/inngest/functions/v3/ocr-page/prompts.ts` — stage 1 is figure-blind
  (NEEDSFIGURE section replaced with "NOT your job", all figure fields
  removed from examples); stage-2 prompt rewritten as the figure-analysis
  engine; stage-2 path-echo hardening (§5); stage-2 figureDescription rule
  (§3: describe only what was found, never the text-expected figure).
- `src/inngest/functions/v3/extract-questions/readiness.ts` —
  `FIGURE_FAILURE_REASONS = ["figure_unresolved"]`,
  `deriveFigureFailureReason({ figureNotFound })`.
- `src/inngest/functions/v3/extract-questions/resolve-entities.ts` —
  domain segmentation, per-block numbering context, file-boundary reset,
  figure-flag simplification, figure-description collection into rewrite
  jobs, domain-aware folds/answer-row matching.
- `src/inngest/functions/v3/extract-questions/resolver.ts`,
  `types.ts`, `standalone.ts` — flag cleanup, `figureDescriptions` on
  `StandaloneRewriteJob` + rewrite prompt.
- `src/inngest/functions/v3/extract-questions/func.ts` —
  `figureResolved` removed from the persistence payload.
- `src/features/questions/dto/commands.ts`,
  `src/features/questions/repositories/questions.repository.ts` —
  `figureResolved` removed (insert, multi-insert, and the unused
  `updateFigureResolved` method deleted).
- `src/db/schemas/questions/questions.ts` — `figure_resolved` column
  dropped from the Drizzle schema; `FAILURE_REASONS` shrunk to the 5
  canonical values.
- `tests/v3-two-stage-ocr.test.ts`, `tests/v3-stitching.test.ts`,
  `tests/v3-figure-failure-reasons.test.ts` — updated to the new
  figure-flag semantics; new sync tests for the shrunk enum; new tests for
  the stage-2 `figureDescription` (carried only when a figure was found;
  dropped under the `needsFigure=false` override; propagated into rewrite
  jobs).

## 7. Database operations you must run (nothing was executed)

**New, caused by this change set:**

```sql
-- 1. Drop the figure-resolved column (added in 0028).
ALTER TABLE "questions" DROP COLUMN IF EXISTS "figure_resolved";

-- 2. Shrink failure_reason_enum to the 5 canonical values.
--    PostgreSQL cannot drop enum values in place: remap old rows, swap
--    the type, then drop the old one.
BEGIN;
-- 2a. Remap removed reasons to the single surviving figure code.
UPDATE "questions"
SET "not_ready_reason" = array_replace("not_ready_reason", 'figure_not_found'::failure_reason_enum, 'figure_unresolved'::failure_reason_enum);
UPDATE "questions"
SET "not_ready_reason" = array_replace("not_ready_reason", 'figure_do_not_match'::failure_reason_enum, 'figure_unresolved'::failure_reason_enum);

-- 2b. Build the new enum and swap the column's type.
CREATE TYPE "public"."failure_reason_enum_new" AS ENUM(
  'missing question',
  'missing option',
  'missing solution',
  'missing answer key',
  'figure_unresolved'
);
ALTER TABLE "questions"
  ALTER COLUMN "not_ready_reason" TYPE "failure_reason_enum_new"[]
  USING "not_ready_reason"::text[]::"failure_reason_enum_new"[];
DROP TYPE "public"."failure_reason_enum";
ALTER TYPE "public"."failure_reason_enum_new" RENAME TO "failure_reason_enum";
COMMIT;
```

**If not yet applied from earlier sessions** (they exist as files but only
you know what your DB has run):

- `0030`/`0031`/`0032` — `failure_reason_enum` creation + array column
  swap (`not_ready_reason` text → enum array) + `figure_do_not_match`
  value. *(Superseded by step 2 above if you apply them together: run
  0030–0033 first, then the enum-shrink block.)*
- `0033` — `question`/`options`/`correct_option` made nullable.
- Nothing is needed for `question_diagrams` / `solution_diagram` — those
  columns exist since migrations 0011/0029 (renames).

After applying, regenerate the drizzle journal as usual
(`npx drizzle-kit generate` should report the dropped column only — the
enum shrink is manual SQL and must be added to the generated file or run
directly).

## 8. Test status

- `npx vitest run "tests/v3-"` → 5 files, 101 tests, all passing.
- `npx tsc --noEmit -p tsconfig.json` → zero errors in v3 sources/tests;
  only the documented pre-existing baseline errors remain.
