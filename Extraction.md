# Document Extraction Architecture

---

## Schema Description

### Stage 1 — OCR page extraction (LLM output contract)
The JSON output by the model in first OCR stage.

#### Page root

- `pageNo`
  - type: `integer | null`
  - description: Page number printed on the page, or null when not present.
- `isRelevant`
  - type: `boolean`
  - description: False ONLY for blank / instruction-only / header-only pages (then `entities` null). Every content page is true.
- `startState`
  - type: `object` (ALWAYS emitted — never null, never omitted)
  - description: The page TOP state. Exactly one of `refPath` / `obj` is populated. See START STATE below.
- `endState`
  - type: `object` (ALWAYS emitted — never null, never omitted)
  - description: The page BOTTOM state — a pure REFERENCE, never content. See END STATE below.
- `sections`
  - type: `array<section> | null`
  - description: One object per section header / range annotation printed on THIS page, in printed order; null when the page declares none. See SECTIONS below.
- `entities`
  - type: `array<entity> | null`
  - description: Every question, solution, passage, and answer-row extracted from THIS page. Content-less entities (all fields null) must not be emitted at all. Content cut at the page BOTTOM is an entity here; content cut at the page TOP with no printed label is NOT — it lives in `startState.obj`. At most ONE entity is cut per boundary.

#### START STATE (`startState`)

- `refPath`
  - type: `array<string> | null`
  - description: The printed label chain of the page's FIRST entity, VERBATIM — echoed when the top entity's label is printed (even a lone suffix like "(v)"); that same entity also appears in `entities`. Null ONLY when the page opens with unlabelled continuation text.
  - constraint: Mutually exclusive with `obj` — NEVER populate both.
- `obj`
  - type: `fragment | null`
  - description: The page-top continuation fragment — content cut off mid-entity at the previous page's bottom, printed here with NO label of its own. Entity shape minus `path`. Must NOT also appear in `entities`.
  - constraint: Populated only when `refPath` is null. Degenerate page: `{ refPath: null, obj: null }`.

#### END STATE (`endState`)

- `refPath`
  - type: `array<string> | null`
  - description: The printed label chain of the page's LAST entity, VERBATIM — whether that entity is complete or cut mid-way. Null ONLY when the page's last entity has no printed path of its own (a passage) or the page prints no entities at all.
  - constraint: There is NO `obj` here — the bottom entity's content lives in `entities` under its printed path; this is a pointer the next page's `startState` may continue.

#### Entity

- `path`
  - type: `array<string> | null`
  - description: The verbatim printed label chain of the entity, top-down (["4","ii"] for sub-question (ii) of question 4). Copy labels EXACTLY as printed, including case ("(ii)" → "ii", "Q.7." → "7"). Partially visible chains emit only the visible suffix — never invent invisible ancestors. Null ONLY for passage entities (passages carry no printed label).
- `passage`
  - type: `passage | null`
  - description: Reading-passage content. Never duplicated inside a question entity; a passage covering several questions is emitted ONCE. See PASSAGE below.
- `question`
  - type: `question block | null`
  - description: The question/stem block. See QUESTION / SOLUTION BLOCK below.
- `solution`
  - type: `solution block | null`
  - description: The worked solution / hint block (same shape as question plus `answerValue`). Its `path` MUST be the QUESTION's own printed chain — never a decorated variant ("Sol.12" is not a path). See QUESTION / SOLUTION BLOCK below.
- `options`
  - type: `object | null`
  - description: The MCQ options exactly as printed. See OPTION below.
- `answerKey`
  - type: `"A" | "B" | "C" | "D" | null`
  - description: Printed MCQ answer key. Answer-ROW entities (key tables / standalone printed answers) carry only `path` + `answerKey` and/or `solution.answerValue` — never question/options content. Never set for a question entity unless the key is printed on it.

#### QUESTION / SOLUTION block

- `text`
  - type: `string`
  - description: Verbatim content including math/LaTeX, but WITHOUT the entity's own printed label — the label chain lives in `path` and is never repeated inside the text (strip "4.", "Q.7", "(ii)", "Sol. 12:", "H&W 4.b" decorations). Empty string "" ONLY when the block is purely a figure. No placeholder text — never write "[see figure]" unless those words are literally printed.
- `needsFigure`
  - type: `boolean`
  - description: REASONED judgment — does the content REQUIRE a figure to be understood/answered, or assume one exists? Never based on a diagram's position on the page. Evidence REQUIRING true: explicit figure references ("from the figure", "as shown"); named drawn objects ("triangle ABC", "the shaded region"); missing data only a drawing supplies (option-derivability test: the correct option cannot be determined from the printed text alone). Evidence REQUIRING false: fully self-contained text; options derivable by algebra over printed data; a nearby diagram whose labels do not appear in this text (adjacency is ZERO evidence — that figure belongs to a neighboring question). Judged per block: a question may be true while its algebraic solution is false.
- `marks`
  - type: `integer | null`
  - description: Marks printed on this individual question; null when not printed (section-level marks are assigned downstream).
- `subject`
  - type: `"maths" | "physics" | "chemistry" | "grammar" | "comprehension" | null`
  - description: Subject classification when determinable; null when not inferable. No difficulty is extracted anywhere.
- `isStandalone`
  - type: `boolean` (ALWAYS a real boolean — never null)
  - description: True when this question/subquestion can be represented standalone WITHOUT the parent directive/stem or content from other pages. False when the parent stem must be joined (typical subquestions) or for answer rows. Continuation/cut-off handling is NOT this flag's job — startState/endState report that.
- `answerValue`
  - type: `string | number | null` (solution block only)
  - description: The FINAL VALUE of the worked solution (subjective / numeric). Only when 100% confirmed correct from the printed derivation; never guessed; not for explanation-type answers. Used downstream to cross-check which option is correct.

#### OPTION (`options.A` … `options.D`)

- `text`
  - type: `string | null`
  - description: Printed option text including math/LaTeX, without the option label. Null when the option is purely a diagram.
- `needsFigure`
  - type: `boolean`
  - description: Same reasoned semantics as the block-level flag. A diagram-only option is `{ text: null, needsFigure: true }` — NEVER `{ text: null, needsFigure: false }`.

#### PASSAGE block

- `text`
  - type: `string`
  - description: The reading-passage content.
- `startQuestionPath`
  - type: `array<string> | null`
  - description: Printed label chain of the FIRST question the passage covers (["15"]); null when not determinable.
- `endQuestionPath`
  - type: `array<string> | null`
  - description: Printed label chain of the LAST question the passage covers (["16"]); null when not determinable.

#### SECTION object

- `label`
  - type: `string` (ALWAYS filled)
  - description: The section's printed heading text, VERBATIM ("Section B"). Should always be something like 'Group A', "Section C', 'A1' or whatever printed on the page that can identify section.
- `startPath`
  - type: `array<string> | null`
  - description: Printed label chain of the FIRST question the section covers — filled when the section states where it begins ("Q.4 to Q.20"), a numeric pattern fixes it ("1x60=60" → ["1"]), or the header is immediately followed by this page's first visible question. Same PATH rules as entities. Null otherwise.
- `endPath`
  - type: `array<string> | null`
  - description: Printed label chain of the LAST question the section covers. STRICT: only when the end is EXPLICITLY stated ("Q.4 to Q.20") or EXACTLY derivable from a printed numeric pattern ("5x8=40" → ["8"]). NEVER guessed from where this page's content stops, never extended across pages — a WRONG endPath corrupts per-question marks more than a missing one. Null means "until the next section or the end of the paper".
- `continuesPathFromPrevious`
  - type: `boolean`
  - description: True ONLY when this declaration continues a section from an earlier page (header repeats here, or prints "(contd.)"); then ONE object covers the whole continued range with the same label. false when the section starts fresh on this page.
- `eachMarks`
  - type: `integer | null`
  - description: Marks per question stated by the section ("2 marks each" → 2, "1x60=60" → 1). Null when not stated. Marks printed on an individual question always override the section value downstream.

---

### Stage 2 — figure localization (LLM output contract)

Source of truth: `partial-schemas.ts` (`stage2RootSchema`) + `prompts.ts` (`buildStage2BoundingBoxPrompt`). Receives ONLY the parts stage 1 flagged `needsFigure: true` (keyed by their paths, with the transcribed question/solution/option texts as matching context). Searches the ENTIRE page — the correct figure may be printed under another question's path, in the other column, or scattered as several pieces.

- `items`
  - type: `array<stage-2 item>`
  - description: Exactly one item per requested target. Items for paths that were NOT requested are hallucinations and are discarded by the merge.

#### Stage-2 item

- `path`
  - type: `array<string> | null`
  - description: The target's printed label chain echoed EXACTLY, character-for-character (same labels, form, order) — a mismatched echo loses the figure entirely. Null echoes the unlabeled continuation entity; ["@start"] echoes the page-top fragment slot.
- `questionFigures`
  - type: `array<bounding box>`
  - description: ONE box per separate diagram belonging to the target's question stem. Empty array when no matching diagram is on THIS page (e.g. the diagram sits on the other page of a split entity). Boxes every scattered piece that belongs to the target.
- `solutionFigures`
  - type: `array<bounding box>`
  - description: Same as `questionFigures` for the solution block.
- `optionFigures`
  - type: `object` — keys `"A" | "B" | "C" | "D"`, each `bounding box | null`
  - description: ONE box per requested option diagram; null for every option not requested.
- `needsFigure`
  - type: `boolean`
  - description: Stage 2's OWN verdict on whether the entity's content actually requires a figure — the correction path for stage-1 false positives. Re-judged from the supplied texts (explicit figure references, named drawn objects, option-derivability test). FALSE confirms the entity needs no figure: the merge then clears ALL figure issues for it (no failure reasons, any reported boxes ignored). When false, all figure arrays are empty/null and `noMatchingFigure`/`figureMismatch` are false.
- `noMatchingFigure`
  - type: `boolean`
  - description: When `needsFigure` is true — set true after reading the supplied texts and examining the whole page and finding NO diagram that genuinely corresponds. Never guess boxes. False whenever a genuine match exists (and when `needsFigure` is false).


#### Bounding box

- `xMin` / `yMin` / `xMax` / `yMax`
  - type: `integer` (each in [0, 1000], xMax > xMin, yMax > yMin)
  - description: Native Gemini grounding grid scaled to the FULL page (origin top-left). Two-column pages measure x across the whole width (left column ≈ 0..500). Tight boxes include captions/labels belonging to the figure, exclude neighboring text, option letters, serial numbers. Swapped min/max are auto-repaired by the parser.

---

### Merged ocr-page output (super-schema — after the stage-1/stage-2 merge)

Source of truth: `src/inngest/functions/v3/ocr-page/super-schema.ts` (`superPageSchema`). Same shape as stage 1, but every `needsFigure` boolean is replaced by ACTUAL figure data merged in from stage 2. Bounding boxes are NORMALIZED 0–1 fractions; the /1000 rescale happens exactly once, in this merge.

#### Page (`StructuredPageParseResult`)

- `pageNo`
  - type: `integer`
- `isRelevant`
  - type: `boolean`
- `startState`
  - type: `object` — `{ refPath: array<string> | null, obj: fragment | null }`
  - description: Same contract as stage 1, with the fragment's figure boxes merged in. A pathless fragment's crops are keyed under a synthetic slot ("@start") and re-bound to the paired item's path during stitching.
- `endState`
  - type: `object` — `{ refPath: array<string> | null }`
  - description: Pure reference to the page's last entity — never fragment content.
- `sections`
  - type: `array<section> | undefined`
  - description: Same fields as stage 1.
- `entities`
  - type: `array<SuperEntity>`
  - description: The page's entities with stage-2 boxes merged. See ENTITY (MERGED) below.

#### ENTITY (merged)

- `path`
  - type: `array<string> | undefined`
  - description: Printed label chain (may be a SUFFIX of the full chain — the stitcher reconstructs ancestors structurally; there is no explicit flag for this).
- `passage`
  - type: `passage | undefined`
  - description: Same fields as stage 1 (`text`, `startQuestionPath`, `endQuestionPath`).
- `question`
  - type: `rich content | undefined`
  - description: The question block with figures merged in. See RICH CONTENT below.
- `solution`
  - type: `rich content | undefined`
  - description: Same shape (plus `answerValue`). Validated by stage 2 against question + solution texts together.
- `options`
  - type: `object | undefined` — keys `"A"…"D"`, each `{ text, figure } | undefined`
  - description: Merged options; `figure` is the option's cropped bounding box (0–1) or absent.
- `answerKey`
  - type: `"A" | "B" | "C" | "D" | undefined`
  - description: Printed key for answer-row entities.

- `figureNotFound`
  - type: `boolean | undefined`
  - description: When no figure is found from the page. Just corresponds to figure_unresolved reason on the database. If needsFigure is false is is also false. Make sure it 
  
- I have removed the figureMismatch and figureResolved boolean values. So adjust the pipeline accordingly. I am also planning to remove the figureResolved boolean column from the db questions table. 


#### RICH CONTENT (merged question / solution block)

- `text`
  - type: `string`
  - description: Transcribed text (empty when the block is purely a figure).
- `figures`
  - type: `array<bounding box>`
  - description: The stage-2 localized boxes for this block, normalized to 0–1 fractions. Empty when none resolved / none needed.
- `marks`
  - type: `integer | undefined`
- `subject`
  - type: `"maths" | "physics" | "chemistry" | "grammar" | "comprehension" | undefined`
- `isStandalone`
  - type: `boolean | undefined`
  - description: Can this block stand alone without the parent stem or content from other pages — used by the stitcher to decide whether to join the parent stem into a subquestion's text.
- `answerValue`
  - type: `string | number | undefined`
  - description: Standalone printed answer value; lives on the solution block.

#### Bounding box (merged)

- `xMin` / `yMin` / `xMax` / `yMax`
  - type: `number` (0–1 fractions, origin top-left)
  - description: The stage-2 grid integers divided by 1000.

---

### Cropped figure record (`ExtractedFigure`)

Source of truth: `src/inngest/functions/v3/ocr-page/extract-figures.ts`. Produced by the ocr-page function after cropping + uploading each merged box.

- `pathKey`
  - type: `string`
  - description: Canonical join key of the entity this figure belongs to ("" = unlabeled).
- `path`
  - type: `array<string> | undefined`
  - description: The verbatim path, for debugging/visibility.
- `figureType`
  - type: `"question" | "solution" | "option"`
  - description: Which part of the entity the figure belongs to.
- `optionKey`
  - type: `"A" | "B" | "C" | "D" | undefined`
  - description: For option figures only.
- `storagePath`
  - type: `string`
  - description: Storage path where the cropped figure was saved.
- `bbox`
  - type: `bounding box` (0–1)
  - description: The original bounding box on the page.
- `pageNo`
  - type: `integer`
  - description: Page the figure was extracted from (page numbers restart per file).
- `fileId`
  - type: `string` (uuid)
  - description: Document file the figure was cropped from.
---


### Persisted question row (questions table)

Source of truth: `src/db/schemas/questions/questions.ts` + `src/features/questions/dto/commands.ts` (`CreateQuestionItemCommand`).

- `id`
  - type: `uuid` (v7)
- `chapterId`
  - type: `uuid | null`
- `passageId`
  - type: `uuid | null`
- `fileId`
  - type: `uuid | null`
- `question`
  - type: `text | null`
  - description: Null when the page carries no question text for this row — NEVER a placeholder or invented text.
- `options`
  - type: `jsonb` — `array<{ key: string, text: string | null, diagram: string | null }>`
  - description: `text` and `diagram` are null when absent — no invention. `diagram` holds the cropped option-figure storage path (or URL).
- `correctOption`
  - type: `char(1) | null`
  - description: "A"–"D" from the printed key or cross-checked answer value; null when unknown. No default.
- `marks`
  - type: `integer`, default 1
- `difficulty`
  - type: `enum ("easy" | "medium" | "hard")`, default "medium"
- `questionDiagrams`
  - type: `text | null`
  - description: COMMA-SEPARATED storage paths of the cropped question-stem diagrams (TEXT column — never an array). Null when none.
- `solutionDiagram`
  - type: `text | null`
  - description: Comma-separated storage paths of the cropped solution diagrams. Null when none.
- `isReady`
  - type: `boolean`, default false
  - description: True only when question text (or a question figure), options, solution, AND an answer are all present.
- `notReadyReason`
  - type: `text[]`
  - description: Machine-readable failure codes (see FAILURE REASONS below).
- `hint`
  - type: `text | null`
- `solution`
  - type: `text | null`

---

### FAILURE REASONS (canonical values for `not_ready_reason`)

Single source of truth: `FAILURE_REASONS` in `src/db/schemas/questions/questions.ts`; derivation lives in `src/inngest/functions/v3/extract-questions/readiness.ts`.

- `missing question`
  - type: `readiness gap`
  - description: No question text AND no question figure.
- `missing option`
  - type: `readiness gap`
  - description: Multiple-choice question with zero option entries.
- `missing solution`
  - type: `readiness gap`
  - description: No printed/derived solution text.
- `missing answer key`
  - type: `readiness gap`
  - description: Neither a printed key nor a cross-checked answer value.
- `figure_unresolved`
  - type: `figure resolution`
  - description: Stage 2 read the question/solution/option texts and found no matching diagram on the page.



## Major Changes to Make
You have to stay intact with the schema in the page. If new field is required you ask for permission.
For schemas, that are not here, you are free to change or modify them anyhow to fulfill below requirements.

### Prompt and Schema Collective change.
I want to remove the schema field description from the actual prompt and include it in the JSON schema's description field. In prompt, only keep the major business logic and critical rules so that LLM produces accurate output.


### Pipeline Changes
1. In the second stage, of OCR function, I want to call the LLM with reasoning = "medium". Figure out how to set this while sending request to Gemini's model using OpenAI api and make sure it works. Also, make sure while the model emits the path in the second stage, it should emit the path of the figure's question. Suppose the question 24 figure is adjacent to question 25, but question 25 does not require any figure. For that, make sure that the model does not emit the path 25, but the figure actually belongs to question 24. 

**2. Merging properly with questions and subquestions.**

#### Problems and Solutions
1. We assume no content drift. What I mean by this is, suppose the user uploaded 10 to 12 images, and our platform is supposed to extract all the questions and stitch them with the right solutions if they are scattered across the pages.

Now the problem is that those 12 images might have a set of questions, solutions, and answer keys belonging to two different domains. That is, there is a content rift. What I mean is, suppose 7 pages have one group of entities. Only those 7 pages are responsible for merging the 50 questions' solutions and answer keys available to them. The other remaining pages are responsible for the other questions and solutions.

The thing is, both domains might have the same path, right? In that case, I think we have no solution for it, so I want you to find a solution for it. 

2. The above problem(1) is somehow related to this one. Now, lets talk about subquestion merging. Suppose a page has [28, i] i.e one subquestion of question 28. Now, in another respective page, there is just [ii]. So we need to have a information that it belongs to 28. 
   
And, we have to make sure the merging happens in a way that correct page's (ii) is assigned.


**My Take**:
We will have the ocr text from different pages of the document. 

We can rely on ordering here. Because a document is mostly ordered. We can try things like:
1. pageNo ordering if available
2. Constructing a proper tree of question/subquestion and merging them.

This problem occurs when things are scattered accross pages.


You can try to solve this problem on you own.

#### Subquestion Standaloness
For this stage, it is very necessary to nail the above merging. Because, we will be requiring the data upto the top-most parent. We will pass the isStandalone: false to the LLM and ask it to construct a proper question from the subquestion. We will not pass the parent images. We simply pass a figure description we got from the stage 2 during figure extraction.
(So, we will have to change the schema above to have a new figureDescription field in case of question and solution only. Not for options.)

After individual questions has been extracted they will be saved to the db as well.



Make sure you make a separate readme file and document all the changes you made and your approach.