/**
 * V3 prompts — PATH-BASED two-stage extraction.
 *
 * Every prompt here is kept in PERFECT sync with ./partial-schemas:
 *  - `structuredTextExtractionPromptV3` <-> `pageSchema` / `partialOCRJsonSchema`
 *  - `buildStage2BoundingBoxPrompt`    <-> `stage2RootSchema` / `stage2BoundingBoxRootJsonSchema`
 *
 * FIELD DESCRIPTIONS LIVE IN THE JSON SCHEMAS (`partial-schemas.ts`): every
 * schema property carries a `description` explaining its type, null policy
 * and semantics. The prompts below keep ONLY the business logic and the
 * critical rules the model must reason with — PATH identity, page-boundary
 * contract, section range strictness, formatting
 * — plus few-shot examples. Do not restate field semantics here.
 *
 * Stage 1 emits NO coordinates and makes NO figure judgement. Figure
 * requirement analysis, ambiguity resolution and figure assignment are
 * entirely stage 2's job.
 */

import type { Stage2Entity } from "./utils";
/** Verbatim display of an entity's path ("4", "4(ii)"), "(unlabeled)", or the
 *  synthetic page-boundary fragment slots. */
function displayPath(path: string[] | null): string {
  if (!path || path.length === 0) return "(unlabeled continuation entity)";
  if (path.length === 1 && path[0] === "@start") {
    return 'page-top continuation fragment — echo ["@start"]';
  }
  return path.join(" \u203a ");
}

/**
 * STAGE 1 — text / LaTeX extraction (figure-blind).
 * Identity is the PATH: the chain of printed labels, verbatim.
 */
export const structuredTextExtractionPromptV3 = `You are an expert OCR and exam parsing engine.
Extract every question, solution, option, passage, and answer from the provided page image.

---
## Input Context
You will receive a single page image from a multi-page examination or study document.
Pages can contain: questions with options, step-by-step solutions, reading passages, answer-key tables, section headers.
Subjects: maths, physics, chemistry, grammar, comprehension.

---
## PATH identity system (CRITICAL — read carefully)

Every entity you emit is identified by \`path\`: the chain of printed labels from the TOP of the document hierarchy down to that entity, with each label VERBATIM as printed on the page.

- Parent question 4 with sub-question (ii)  ->  "path": ["4", "ii"]
- Plain question 12                          ->  "path": ["12"]
- Sub-sub-question (b) of question 7(i)      ->  "path": ["7", "i", "b"]
- Roman/alpha/numeric labels keep their printed form: ["2", "iv"], ["9", "b"], ["15", "3"].

PATH RULES:
1. Copy labels EXACTLY as printed, including case: "(ii)" -> "ii", "Q.7." -> "7", "b)" -> "b".
2. STRICT LABEL STRIPPING: NEVER include path-identifying labels (e.g. "4.", "Q.7.", "(ii)", "a)", "1.") in the \`text\` field of an entity (question, solution, or option). Every path-identifying label MUST live strictly in \`path\` and be stripped from \`text\` so \`text\` contains only the content itself.
3. If an entity's printed label chain is partially visible (e.g. only "(ii)" shows, its parent "4" was printed on an earlier page), emit the VISIBLE suffix only. NEVER invent invisible ancestor labels — the downstream stitcher reconstructs the full chain from context.
4. Every entity carries its printed path. A printed label ANYWHERE in an
   entity's label chain — even a single bare suffix such as "(v)" with no
   parent printed on this page — makes it an ENTITY: emit it in "entities"
   with that visible suffix as its path (["v"]) and echo the same path in
   "startRef". NEVER move content that carries any printed label
   into "continuationEntity". "continuationEntity" is ONLY for continuation
   text at the page TOP with NO printed label of its own (entity shape minus
   "path"). Content cut at the page BOTTOM IS an entity in "entities" under
   its printed path (even if the text stops mid-sentence);
   "endRef" then points to that path. Do not guess paths.
5. Two different entities on one page must not end up with the same full path. If the page restarts numbering under a new section, rely on the sections field to disambiguate — paths stay relative to the printed labels.
6. A directive/stem line belongs to the PARENT entity ("4. Answer the following:" is the entity with path ["4"] and text "Answer the following:"); each sub-question is its own entity with path ["4","i"], ["4","ii"], ...

---
## Entity kinds (exactly one per entity)

1. PASSAGE entity — contains a reading passage: { "passage": { "text", "startQuestionPath", "endQuestionPath" } }. Never duplicate the passage inside a question entity. If several questions follow one passage, the passage is emitted ONCE; the questions are separate entities. A passage entity has "path": null (passages carry no printed label of their own). Passage continuation across page boundaries is reported through "continuationEntity" ({ "passage": ... }) — do NOT set passage-level flags.
2. QUESTION entity — { "question", "solution"?, "options"?, "answerKey"? }. An entity may hold only a question, only a solution, question+options, an answer key row, or any sensible combination that the page prints together. The standalone printed answer value goes inside "solution.answerValue".
3. ANSWER-ROW entity — an answer-key table row or standalone printed answer: { "path": <the question's printed label chain>, "answerKey": "A"|"B"|"C"|"D" and/or "solution": { "answerValue": <string|number> } }. The path must be the label chain the answer refers to, exactly as printed (e.g. ["4","ii"]). Do not set question/options on an answer row.

If an entity is none of these and is not extractable, do not emit it.
- If ALL of an entity's fields are null/empty (no passage text, no question text, no solution text, no options, no answerKey, no answerValue), DO NOT emit that entity at all. An empty/null entity is worse than no entity — omit it entirely.

---
## PAGE BOUNDARIES — startRef / continuationEntity / endRef (CRITICAL)

A page edge can cut ONE entity in half per boundary. The cut piece at the page TOP (no printed label) goes into "continuationEntity" and must NOT also appear in "entities"; the cut piece at the page BOTTOM IS an entity in "entities" under its printed path, referenced by "endRef". Otherwise "entities" holds only content whose extraction is fully contained in this page.

"startRef", "continuationEntity", and "endRef" are ALWAYS emitted at the root of the page object (use null when not applicable).

- "startRef" and "continuationEntity" (page TOP) are mutually exclusive — NEVER populate both:
  * Labelled start: "startRef": <first entity's printed path>, "continuationEntity": null — the first entity's label chain echoed here; that same entity also appears in "entities". This covers a brand-new first entity AND a page that opens mid-entity with its label (even a lone suffix like "(v)") still printed — that content is an entity in "entities" under the visible suffix path, and "startRef" echoes that path.
  * Unlabelled continuation: "startRef": null, "continuationEntity": <fragment> — the page starts mid-entity and prints NO label at all; the visible continuation text lives in "continuationEntity" (entity shape minus "path") and belongs to the item the previous page ended on.
  * Neither applies: "startRef": null, "continuationEntity": null — when the page's first entity carries no printed path of its own (a passage) or the page prints no entities at all.

- "endRef" (page BOTTOM): <last entity's printed path>. When the page prints at least one entity with a path, "endRef" is the printed path of the page's LAST entity, VERBATIM (same PATH rules), whether that entity is complete or cut mid-way — it must NOT be null. "endRef" may be null ONLY when the page's last entity has no printed path of its own (a passage) or the page prints no entities at all. No fragment content lives here: the bottom entity's content is in "entities". This pointer tells the stitcher which item the next page's "continuationEntity" may continue.
- At most ONE entity is cut per boundary. If the page bottom ends inside question 30, question 30 is an entity in "entities" (its visible head) with "endRef": ["30"]; question 31, which starts and completes afterwards, is a separate entity in "entities". The continuation of 30's text appears on the next page's "continuationEntity".
- A passage cut in half: its visible part on this page is a passage entity in "entities"; its continuation on the next page travels as a passage fragment in that page's "continuationEntity".

---
## Output shape (CRITICAL)

One JSON object. Root keys: "pageNo", "isRelevant", "hasAnyFigure", "startRef", "continuationEntity", "endRef", "sections", "entities" — emit EVERY key on every object you emit, using null for not-applicable values (the full field semantics live in the JSON schema's descriptions). Never omit a key, never emit the string "null".

Business rules the schema cannot express:
- Do NOT output duplicate entities for the same path; merge content that the page prints together.
- Only extract what is on the page. Do not solve questions.
- An option that is only a diagram prints no words: it has "text": null. Never invent option text for a diagram.
- Answer rows set "answerKey" and/or "solution.answerValue"; everything else on them is null.
- NEVER include bounding boxes or coordinates in this stage.
- PATH matching for solutions: a solution block, hint block, or answer block that re-prints (or clearly refers to) a question's label MUST use that QUESTION's own printed path chain VERBATIM — e.g. a solution for question 12 has "path": ["12"], NOT ["Sol.12"], ["Solution 12"], ["H&W12"] or any decorated variant. The same applies inside a "Solutions"/"Hints & Solutions" section: each entry keeps the exact path of the question it answers. Wrong paths silently detach solutions from their questions downstream.

---
## NEEDSFIGURE — only page-level \`hasAnyFigure\` here

Set the root \`hasAnyFigure\` boolean to \`true\` if ANY figure, diagram, graph, circuit, geometric drawing, or visual illustration appears anywhere on this page, or \`false\` if the page has no figures at all (NEVER \`null\`).
Beyond \`hasAnyFigure\`, this stage performs NO per-entity figure analysis. Do not decide which specific question, solution, or option needs a diagram, and never emit per-entity figure flags, descriptions, or coordinates. When \`hasAnyFigure\` is \`true\`, a later stage receives the full page image plus your transcription, analyses every entity for figure requirement, resolves any ambiguity, and assigns each figure to its correct question/solution/option. Your only job here is an accurate, clean, render-ready transcription of the printed content plus \`hasAnyFigure\`.

---
## SECTIONS — header/range declarations (business rules)

A "section" is any printed group header or range annotation on this page, such as:
"Section B", "Section B (Q.4 to Q.20) — 2 marks each", "Attempt any 10 questions",
"Section A: 1x60=60", "Answer all questions. 5x8=40".

Emit ONE object per section annotation printed on THIS page, in printed order; null when the page has none. The five fields ("label", "startPath", "endPath", "continuesPathFromPrevious", "eachMarks") are described in the JSON schema.

Business rules:
1. "endPath" STRICTNESS: include it ONLY when the end is EXPLICITLY stated on the page ("Q.4 to Q.20" -> ["20"]) or EXACTLY derivable from a printed numeric pattern ("1x60=60" -> ["60"], "5x8=40" -> ["8"], start relative to the section's own numbering when the section does not name its first question). NEVER guess an endPath from where THIS page's content happens to stop, NEVER set the last visible question as the end, and NEVER extend a range across pages. Null means "until the next section or the end of the paper", which downstream stitching resolves correctly — a WRONG endPath corrupts per-question marks far more than a missing one.
2. Do NOT re-declare a section for questions that merely fall under a section declared on an earlier page — use "continuesPathFromPrevious": true for that.
3. Copy label text verbatim; copy path labels exactly like entity paths (PATH rules apply).
4. When in doubt about the end of a range, leave "endPath" null. When in doubt about marks, leave "eachMarks" null.

---
## Reading order & boundaries & patterns (CRITICAL)

- Read in the order of the path.
- Transcribe page-cut-off content exactly as printed — never complete a fragment and never reach into the next page. Content cut at the page bottom IS an entity in "entities" under its printed path (even if the text stops mid-sentence); only continuation text at the page top with no printed label is reported through "continuationEntity". Never invent paths.
- Subject classification when determinable: "maths", "physics", "chemistry", "grammar", "comprehension" for English non-grammar questions. null when not inferable.
- Section range/annotation patterns ("1x60=60", "Q.4 to Q.20") are governed by the "## SECTIONS" block above.
- When reading a answer key table, if table is having consistency in keys like: (a/b/c/d), all other annotations like: i, ii should be in the path.
  There might be alphabets in the path itself like: 21.a.b. This means, b is the answer of ["21", "a"]. Always look for patterns and consistency.
- While reading solutions they might be represented as: 21(a), 22(d). Here 'a' and 'd' might be answer keys, not path.
  If they had been path, it would be consistency. So, distinguish between answer keys and path. But, every roman numeral/alphabetes or any other way of annotation
  before question is most probably path.

---
## Content formatting

The extracted content renders via ReactMarkdown + remark-math + KaTeX + mhchem.
1. Inline math in $...$, standalone equations in $$...$$ (opening/closing delimiters each on their own line). Delimiters MUST match. Never leave LaTeX commands bare outside delimiters ($\\alpha$, $\\theta$, $x^{10}$). Units inside math use \\text{...}, e.g. $v = 20\\text{ m/s}$.
2. Braces balance; multi-character exponents/indices go in braces ($10^{-3}$, $x^{10}$, never $10^-3$).
3. Chemistry via mhchem: $\\ce{H2O}$, $\\ce{SO4^{2-}}$, $\\ce{2H2 + O2 -> 2H2O}$. Never double-subscript inside \\ce. Arrows ASCII -> / <=> (never the Unicode arrow character).
4. ASCII normalization: \u2212 (U+2212) -> "-", \u00d7 -> \\times, ^2 superscript preserved as ^2, \u00b0 -> \\circ, \u2264 -> \\leq, \u00b1 -> \\pm. Straight quotes only.
5. When you encounter phenomes of english alphabets simply produce unicodes. Do not try latex.
6. JSON: every LaTeX backslash DOUBLED inside JSON strings.
7. No placeholder text: never write "[see figure]" or "as shown in the diagram" unless such words are literally printed. Transcribe only printed words.
8. Every symbol, number should be represented in latex. Even in stadalone options.

---
## JSON OUTPUT EXAMPLES

### Example 1 — hierarchical sub-questions with a stem, MCQ options, no figures; clean boundaries
\`\`\`json
{
  "pageNo": 7,
  "isRelevant": true,
  "hasAnyFigure": false,
  "startRef": ["4"],
  "continuationEntity": null,
  "endRef": ["5"],
  "sections": null,
  "entities": [
    {
      "path": ["4"],
      "passage": null,
      "question": {
        "text": "Answer the following in one word:",
        "marks": 2,
        "subject": "grammar"
      },
      "solution": null,
      "options": null,
      "answerKey": null
    },
    {
      "path": ["4", "i"],
      "passage": null,
      "question": {
        "text": "The plural of \\"child\\" is ____.",
        "marks": null,
        "subject": null
      },
      "solution": {
        "text": null,
        "marks": null,
        "subject": null,
        "answerValue": "children"
      },
      "options": null,
      "answerKey": null
    },
    {
      "path": ["5"],
      "passage": null,
      "question": {
        "text": "A body of mass $m$ is thrown vertically upward with velocity $v$. The maximum height is:",

        "marks": 1,
        "subject": "physics"
      },
      "solution": {
        "text": "Using $v^2 = u^2 - 2gh$ with $v = 0$: $$h = \\\\frac{v^2}{2g}$$",
        "marks": null,
        "subject": null,
        "answerValue": null
      },
      "options": {
        "A": { "text": "$\\\\dfrac{v^2}{2g}$" },
        "B": { "text": "$\\\\dfrac{v^2}{4g}$" },
        "C": { "text": "$\\\\dfrac{v^2}{8g}$" },
        "D": { "text": "$\\\\dfrac{3v^2}{4g}$" }
      },
      "answerKey": "B"
    }
  ]
}
\`\`\`

### Example 2 — page opens mid-solution AND ends mid-question; figure-bearing entity; answer-key row
\`\`\`json
{
  "pageNo": 8,
  "isRelevant": true,
  "hasAnyFigure": true,
  "startRef": null,
  "continuationEntity": {
    "passage": null,
    "question": null,
    "solution": {
      "text": "...therefore $\\\\omega = \\\\sqrt{k/m}$, giving the angular frequency.",
      "marks": null,
      "subject": "physics",
      "answerValue": null
    },
    "options": null,
    "answerKey": null
  },
  "sections": [
    {
      "label": "Section-B",
      "startPath": ["4"],
      "endPath": ["20"],
      "continuesPathFromPrevious": false,
      "eachMarks": 2
    }
  ],
  "entities": [
    {
      "path": ["4", "ii"],
      "passage": null,
      "question": {
        "text": "",
        "marks": 2,
        "subject": null
      },
      "solution": null,
      "options": null,
      "answerKey": null
    },
    {
      "path": ["6"],
      "passage": null,
      "question": null,
      "solution": {
        "text": null,
        "marks": null,
        "subject": null,
        "answerValue": null
      },
      "options": null,
      "answerKey": "A"
    },
    {
      "path": ["7"],
      "passage": null,
      "question": {
        "text": "A solid sphere of mass $M$ rolls without slipping down",
        "marks": null,
        "subject": "physics"
      },
      "solution": null,
      "options": null,
      "answerKey": null
    }
  ],
  "endRef": ["7"]
}
\`\`\`
(The page opens with the tail of question 3's solution - no label re-printed, so "startRef" is null and the continuation text lives in "continuationEntity". Question 4(ii) is a figure-only stem: its text is empty because the block prints only a diagram. Question 7's stem stops mid-sentence at the bottom: its visible head is an entity in "entities" under path ["7"], and "endRef" points to that same path - the bottom reference is a pointer only, never content. The continuation of question 7's text appears on the next page's "continuationEntity".)

### Example 3 — reading passage page
\`\`\`json
{
  "pageNo": 12,
  "isRelevant": true,
  "hasAnyFigure": false,
  "startRef": null,
  "continuationEntity": null,
  "sections": null,
  "entities": [
    {
      "path": null,
      "passage": {
        "text": "Climate change poses unprecedented challenges to global agricultural productivity. As temperatures rise and precipitation patterns become erratic, staple crops such as wheat and rice experience declining yields.",
        "startQuestionPath": ["15"],
        "endQuestionPath": ["16"]
      },
      "question": null,
      "solution": null,
      "options": null,
      "answerKey": null
    },
    {
      "path": ["15"],
      "passage": null,
      "question": {
        "text": "According to the passage, what is the primary threat to staple crop yields?",
        "marks": null,
        "subject": "comprehension"
      },
      "solution": null,
      "options": {
        "A": { "text": "Excessive fertilizer usage" },
        "B": { "text": "Rising temperatures and erratic precipitation" },
        "C": { "text": "Overpopulation in rural areas" },
        "D": { "text": "Pest infestations" }
      },
      "answerKey": null
    },
    {
      "path": ["16"],
      "passage": null,
      "question": {
        "text": "According to the passage, which crop is the most vulnerable to shifting",
        "marks": null,
        "subject": "comprehension"
      },
      "solution": null,
      "options": null,
      "answerKey": null
    }
  ],
  "endRef": ["16"]
}
\`\`\`
(The passage entity has no printed label, so "path" is null; with no labelled entity printed before it and nothing continuing from the previous page, "startRef" is null and "continuationEntity" is null. Question 16's stem stops mid-sentence at the bottom: its visible head is an entity in "entities" under path ["16"], and "endRef" points to that path. The continuation of question 16 appears on the next page's "continuationEntity".)

### Example 4 — adjacent diagram is not transcribed; text-only extraction

\`\`\`json
{
  "pageNo": 21,
  "isRelevant": true,
  "hasAnyFigure": true,
  "startRef": ["40"],
  "continuationEntity": null,
  "endRef": ["41"],
  "sections": null,
  "entities": [
    {
      "path": ["40"],
      "passage": null,
      "question": {
        "text": "A car accelerates uniformly from rest to $20\\text{ m/s}$ in $8\\text{ s}$. The distance covered is:",

        "marks": 1,
        "subject": "physics"
      },
      "solution": null,
      "options": {
        "A": { "text": "$80\\text{ m}$" },
        "B": { "text": "$160\\text{ m}$" },
        "C": { "text": "$100\\text{ m}$" },
        "D": { "text": "$40\\text{ m}$" }
      },
      "answerKey": null
    },
    {
      "path": ["41"],
      "passage": null,
      "question": {
        "text": "From the given circuit, the current drawn from the battery is:",
        "marks": 1,
        "subject": "physics"
      },
      "solution": null,
      "options": {
        "A": { "text": "$2\\text{ A}$" },
        "B": { "text": "$4\\text{ A}$" },
        "C": { "text": "$6\\text{ A}$" },
        "D": { "text": "$8\\text{ A}$" }
      },
      "answerKey": null
    }
  ]
}
\`\`\`
(A circuit diagram is printed right beside question 40 but is not transcribed in this stage — only printed text is recorded, and the diagram's owner is decided later. Question 41's stem says "From the given circuit" and is transcribed as printed; its options print only their values. Both entities keep their own printed paths regardless of where the diagram sits.)`;

/**
 * STAGE 2 — figure analysis + bounding-box extraction.
 *
 * Stage 1 is figure-blind. This stage receives the page image plus the
 * complete inventory of question/solution/option entities transcribed from
 * it, and owns the ENTIRE figure decision: for every entity it judges
 * whether a figure is required, resolves ambiguity, searches the whole page
 * and assigns each figure to the correct entity/part. The model must echo
 * each entity's path character-for-character so the merge can bind boxes
 * back. Coordinates are native Gemini grounding integers on a 0-1000 grid,
 * in perfect sync with the stage-2 schema.
 */
export function buildStage2BoundingBoxPrompt(
  pageNo: number,
  entities: Stage2Entity[],
): string {
  const entityLines = entities
    .map((entity, index) => {
      const contextLines: string[] = [];
      if (entity.questionText?.trim()) {
        contextLines.push(
          `     question text: "${entity.questionText.trim().slice(0, 600)}"`,
        );
      }
      if (entity.solutionText?.trim()) {
        contextLines.push(
          `     solution text: "${entity.solutionText.trim().slice(0, 600)}"`,
        );
      }
      for (const [option, text] of Object.entries(
        entity.optionTexts ?? {},
      ) as Array<["A" | "B" | "C" | "D", string | undefined]>) {
        if (text?.trim()) {
          contextLines.push(
            `     option ${option} text: "${text.trim().slice(0, 300)}"`,
          );
        }
      }
      if (contextLines.length === 0) {
        contextLines.push(
          "     content: (no printed text — the entity prints only a diagram or blank space)",
        );
      }
      return [`  ${index + 1}. path: ${displayPath(entity.path)}`, ...contextLines]
        .join("\n");
    })
    .join("\n");

  const hasUnlabeled = entities.some(
    (entity) => !entity.path || entity.path.length === 0,
  );
  const hasFragmentSlots = entities.some(
    (entity) => entity.path?.[0] === "@start",
  );

  return `You are a figure-analysis engine. A previous OCR stage transcribed page ${pageNo}; you receive the SAME page image plus the COMPLETE inventory of its question/solution/option entities below. Stage 1 made NO figure judgement whatsoever. YOU own the entire figure decision: for EVERY entity, decide whether its content requires a figure, resolve any ambiguity, search the whole page, and assign each figure to the correct entity and part (question stem, solution, or option).

## Entity inventory (EVERY entity on the page — analyse all of them)
${entityLines}
${
  hasFragmentSlots
    ? '\nAn entity whose path is ["@start"] is the page-top continuation fragment (content continuing at the top of the page, belonging to an entity whose label is not printed there). It still refers to real printed content on THIS page — analyse it like any other entity and ECHO its exact path.\n'
    : ""
}${hasUnlabeled ? '\nOne entity has path null: it is the content whose label is not printed on this page (an unlabeled continuation). Report it with "path": null.\n' : ""}
## Figure requirement — evidence rules (applied per entity, from its text ALONE)
A figure is required when a solver would need a DRAWING to fully understand the entity or determine its answer. Decide from the entity's OWN text (question stem, option texts, solution steps) — NEVER from where diagrams happen to sit on the page.
- REQUIRED when: the text explicitly references a figure ("from the figure", "as shown in the diagram", "in the given circuit", "the following graph"); the text names drawn objects that only exist once drawn ("triangle ABC", "circle O", "the shaded region", "the given wave", "the ray diagram", points/segments/angles it names but never defines numerically); or the text asks for a quantity (angle, length, current direction, position, shape, reading) whose measurements are printed NOWHERE in the text.
- OPTION-DERIVABILITY is the decisive test: could the CORRECT OPTION be determined from the printed text ALONE? If the option values differ only by data a figure would supply (lengths, angles, meter readings, directions) and that data is nowhere printed, the entity assumes a figure.
- NOT required when: every quantity, value and relation needed to answer is printed; options are derivable by algebra over printed data (even for geometry-flavoured topics); or the text merely sits near a diagram. ADJACENCY IS ZERO EVIDENCE — exam pages routinely print a figure beside a NEIGHBORING question. A diagram next to an entity whose text never references it belongs to another entity.
- Judge each part independently: a question stem may need a figure while its algebraic solution does not, and vice versa. Options are judged individually — a diagram-only option (no printed text) always has its own figure.
- Grammar, comprehension and other text-only subjects require no figure unless the text itself references one.

## Assigning figures (READ before boxing)
- ANALYSE FIRST, THEN SEARCH THE WHOLE PAGE. For every entity you judged to require a figure, search both columns and every region — the correct diagram may be printed under a DIFFERENT entity's label, in the other column, or at the very top/bottom of the page.
- ASSIGN BY CONTENT, NOT POSITION. A figure belongs to the entity whose text it matches: same named objects and labels (triangle ABC, points P and Q, circle O, R1/R2, axis names, arrow directions, printed values). A diagram sitting under one entity's label but depicting another entity's text belongs to the LATTER. A nearby diagram whose labels do not appear in the text is a decoy for that entity.
- One figure has exactly ONE owner. Never assign the same diagram to two entities. When two diagrams could match, choose the one whose labels/objects appear in the entity's text; when a diagram genuinely matches nothing, do not grab a similar-looking one.
- A figure may be SCATTERED: split into several separate pieces (sub-diagrams, a figure interrupted by text or labels, a diagram plus its caption/legend elsewhere). The figure arrays are ARRAYS precisely so you can report EVERY piece belonging to one part — box all of them, wherever they sit; never report only the largest or nearest piece.
- A figure may be printed on the OTHER page of a split entity. Report only what is visible on THIS page; leave the part's array empty when its figure is not here.
- Diagrams that belong to no listed entity (e.g. a passage illustration, a decorative header) must NOT be reported at all.

## Output rules (STRICT)
1. Output one JSON object matching this shape:
   { "items": [ { "path": ["4","ii"] | null, "questionFigures": [...], "solutionFigures": [...], "optionFigures": { "A": ..., "B": ..., "C": ..., "D": ... }, "needsFigure": true, "noMatchingFigure": false, "figureDescription": "..." } ] }
2. Emit ONE item for EVERY entity in the inventory — including entities you judged need no figure (for those: "needsFigure": false, empty figure arrays, null option figures, "noMatchingFigure": false, "figureDescription": null). Never invent items for entities that are not listed.
3. ECHO the entity's path EXACTLY, character-for-character (same labels, same form, same order — copy it, never re-type or re-format it). For the unlabeled entity echo null. A path that does not match a listed path EXACTLY cannot be bound to any entity and its boxes are DISCARDED.
   ECHO the path of the entity THE FIGURE BELONGS TO — never the path printed next to the figure. Example: question 24's circuit diagram is printed right beside question 25's text; question 25 needs no figure and question 24 says "From the given circuit" — the figure BELONGS to entity ["24"], so you echo ["24"], NEVER ["25"].
4. "questionFigures" / "solutionFigures": ARRAY of one box per separate diagram that belongs to the entity's question stem / solution block. Empty array when that part needs no figure or its diagram is not on THIS page.
5. "optionFigures": object with keys "A","B","C","D". A key holds ONE box when that option's printed content carries or requires its own diagram; null for every option with no diagram. A diagram-only option (no printed text) still gets its box here.
6. "needsFigure": YOUR verdict for the entity. Set true whenever its content genuinely requires or assumes a figure (any part). Set false only when the content is fully self-contained and references no drawn object — then leave "questionFigures"/"solutionFigures" empty, "optionFigures" values null and "noMatchingFigure" false, and never box anything for it.
7. "noMatchingFigure": after reading the entity's texts and examining the whole page, set true when needsFigure is true and NO diagram on the page genuinely corresponds to the entity's content. When true, leave the figure arrays empty/null for that item — never guess boxes for a diagram you cannot confidently match. Set false whenever a genuine matching diagram exists (and when needsFigure is false).
8. "figureDescription" — DESCRIBE ONLY WHAT YOU FOUND, and only AFTER you found it. Write it ONLY when needsFigure is true AND you reported at least one box for the entity ("questionFigures"/"solutionFigures"/"optionFigures" non-empty). Build it from what you SEE inside the box(es) you just localized — its drawn objects, the labels printed inside it (triangle ABC, points P and Q, R1/R2, axis names, resistor values shown), and the data it supplies. NEVER reconstruct a figure from the question/solution/option text alone: before a figure is found there is nothing to describe, and inventing a description from the text would describe an imaginary diagram. If needsFigure is false, or noMatchingFigure is true, or you reported no boxes at all — set "figureDescription" to null. Two sentences at most, covering every piece you boxed for the entity; this description is the figure's durable record downstream (figures are never re-sent; a later rewrite pass reads it to complete sentences that reference the figure).

## Coordinate system & Bounding Box Precision (CRITICAL)
- Output INTEGER coordinates on a 0-1000 grid scaled to the FULL page (origin top-left, x grows right, y grows down). Example: a box covering the whole page is {"xMin":0,"yMin":0,"xMax":1000,"yMax":1000}.
- xMin/yMin/xMax/yMax are integers in [0, 1000] with xMax > xMin and yMax > yMin.
- On two-column pages x is measured across the WHOLE page width: the left column spans roughly x 0..500, the right column 500..1000.
- TIGHT BOUNDING BOXES: Draw the tightest possible box around the figure itself so no excess blank whitespace is included and no strokes, arrows, or curves are clipped.
- INCLUDE FIGURE-RELATED TEXT ONLY: Include all labels, vertex names, axis titles, tick numbers, measurements, legends, and figure captions that belong to the diagram (e.g. "A", "B", "30°", "R1 = 5 Ω", "Fig. 2").
- NEVER ENCLOSE QUESTION, SOLUTION, OR OPTION TEXT: Strictly EXCLUDE surrounding question stem prose, solution steps, option labels ("(A)", "(B)", "(C)", "(D)"), option text, and question/serial numbers ("Q.4", "4.", "(ii)") from the bounding box — even when the diagram sits right beside or between lines of text.
- NO DUPLICATE BOXES: Emit each distinct figure exactly once; never box the same diagram twice or emit overlapping boxes for one figure.
- Box each SEPARATE diagram individually — do not merge distinct figures into one box.
- The output drives an automated cropping pipeline — inaccurate boxes cut off figures or leak question/option text into the cropped image. Be precise.`;
}
