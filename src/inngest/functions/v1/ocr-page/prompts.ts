/**
 * V1 prompts â€” PATH-BASED two-stage extraction.
 *
 * Every prompt here is kept in PERFECT sync with ./partial-schemas:
 *  - `structuredTextExtractionPromptV1` <-> `pageSchema` / `partialOCRJsonSchema`
 *  - `buildStage2BoundingBoxPrompt`    <-> `stage2RootSchema` / `stage2BoundingBoxRootJsonSchema`
 *
 * FIELD DESCRIPTIONS LIVE IN THE JSON SCHEMAS (`partial-schemas.ts`): every
 * schema property carries a `description` explaining its type, null policy
 * and semantics. The prompts below keep ONLY the business logic and the
 * critical rules the model must reason with â€” PATH identity, page-boundary
 * contract, section range strictness, formatting
 * â€” plus few-shot examples. Do not restate field semantics here.
 *
 * Stage 1 emits NO coordinates and makes NO RESOLVED figure verdict â€” only a
 * cheap possibility screen on each question/solution block (`canNeedFigure`)
 * and the content issues it can see (`issues`). Stage 2 receives the page image
 * and ONLY the blocks stage 1 flagged, decides figure need from that supplied
 * text alone and assigns coordinates by path. The merge applies stage 2's
 * verdict to stage 1's transcription (see utils.mergeStage1AndStage2).
 */

import type { Stage2Entity } from "./utils";

/**
 * STAGE 1 â€” text / LaTeX extraction + content issues.
 * Identity is the PATH: the chain of printed labels, verbatim.
 */
export const structuredTextExtractionPromptV1 = `You are an expert OCR and exam parsing engine.
Extract every question, solution, option, passage, and answer from the provided page image.

---
## Input Context
You will receive a single page image from a multi-page examination or study document.
Pages can contain: questions with options, step-by-step solutions, reading passages, answer-key tables, section headers.
Subjects: maths, physics, chemistry, grammar, comprehension.

This image is ONE page of a sequence. The page before it and the page after it are NOT visible to you, so the top edge and the bottom edge carry information only you can report (see PAGE BOUNDARIES). The document may hold several files (for example a question paper and its solutions paper), and every file restarts its own page numbers, sections and labels.

---
## PATH identity system (CRITICAL â€” read carefully)

Every entity you emit is identified by \`path\`: the chain of printed labels from the TOP of the document hierarchy down to that entity, with each label VERBATIM as printed on the page.

- Parent question 4 with sub-question (ii)  ->  "path": ["4", "ii"]
- Plain question 12                          ->  "path": ["12"]
- Sub-sub-question (b) of question 7(i)      ->  "path": ["7", "i", "b"]
- Roman/alpha/numeric labels keep their printed form: ["2", "iv"], ["9", "b"], ["15", "3"].

The path is the entity's IDENTITY KEY. It is how this page is joined to the page before it, to the figure stage, to answer-key rows and to the solutions paper. Two entities with the same path are the same question; a different path is a different question, even when the only difference is one suffix label such as "(ii)".

PATH RULES:
1. Copy labels EXACTLY as printed, including case: "(ii)" -> "ii", "Q.7." -> "7", "b)" -> "b".
2. STRICT LABEL STRIPPING: NEVER include path-identifying labels (e.g. "4.", "Q.7.", "(ii)", "a)", "1.") in the \`text\` field of an entity (question, solution, or option). Every path-identifying label MUST live strictly in \`path\` and be stripped from \`text\` so \`text\` contains only the content itself.
3. If an entity's printed label chain is partially visible (e.g. only "(ii)" shows, its parent "4" was printed on an earlier page), emit the VISIBLE suffix only. NEVER invent invisible ancestor labels â€” the downstream stitcher reconstructs the full chain from context.
4. Every entity carries its printed path. A printed label ANYWHERE in an entity's label chain â€” even a single bare suffix such as "(v)" with no parent printed on this page â€” makes it an ENTITY: emit it in "entities" with that visible suffix as its path (["v"]). Unlabelled content at the page TOP is NOT an entity: STEP 0 decides it. Content cut at the page BOTTOM IS an entity in "entities" under its printed path (even if the text stops mid-sentence); "bottom.lastLabelPath" then points to that path and "bottom.lastPieceCutOff" is true. Do not guess paths.
5. Two different entities on one page must not end up with the same full path. If the page restarts numbering under a new section, rely on the sections field to disambiguate â€” paths stay relative to the printed labels.
6. A directive/stem line belongs to the PARENT entity ("4. Answer the following:" is the entity with path ["4"] and text "Answer the following:"); each sub-question is its own entity with path ["4","i"], ["4","ii"], ...
7. A serial and a sub-part marker printed on the SAME line are BOTH path labels, even when the sub-part is the only one on the page and no separate parent stem is printed:
   - "28. (I) The equivalent resistance from fig." -> path ["28","I"], text "The equivalent resistance from fig."
   NEVER collapse "28. (I)" to ["28"], and never leave "(I)" inside the text.
8. Copy every printed sub-part marker, including one whose siblings are on other pages: "(II)" printed under question 28 is path ["II"] (the visible suffix). Never invent an ancestor label that is not printed; the stitcher reconstructs it.

---
## SCAN THE WHOLE PAGE FIRST

Before you extract anything, scan the ENTIRE page from the top edge to the bottom edge: margins, running headers and footers, the space above the first printed label, and the space below the last line. Then give the page boundary, once, in exactly these two objects:

- "top": { "firstLabelPath": string[] | null, "continuation": object | null } â€” what is printed ABOVE the first printed label. The page is cut at the top exactly when "continuation" is not null: never report a separate cutoff flag, the boundary is derived from that object.
- "bottom": { "lastLabelPath": string[] | null, "lastPieceCutOff": boolean } â€” the printed path of the page's LAST entity, and whether the page stops mid-entity.

Both objects are REQUIRED on every page, including a blank or "other" page (use null where nothing applies).

- EVERY printed label makes an entity. Even one lone label such as "(i)", "{ii}", "iv." or "12." is enough identity: emit it in "entities" with that visible suffix as its path, exactly like a full question number.
- NEVER put a path-labelled entity in a continuation object. "top.continuation" has NO path field: if the content prints a label, it is an entity, not continuation content.
- A cut entity still appears in "entities": its visible head is the LAST entity, and "bottom.lastPieceCutOff" is true.
- These two objects are the ONLY boundary report. Do not answer the same edge question anywhere else.

---

## PAGE META â€” fix the reading order BEFORE you read (do this FIRST)

Before you transcribe a single word, look at the page as a LAYOUT. Fill "pageMeta" first, then extract in exactly the order you declared there. Deciding the order is a separate step on purpose: a page read column by column and a page read line by line produce different entities, and only you can see which one this page is.

- "layout": "single-column" | "two-column" | "multi-column" | "table" | "mixed" â€” judge the printed PAGE, not a fragment of it. An answer-key grid or a marks table is "table"; a page with columns PLUS a full-width band or an embedded table is "mixed".
- "columnCount": how many text columns the page body is divided into (1 for a single continuous column and for a pure table).
- "readingOrder": the regions/bands of the page in the EXACT order you will read them, e.g. ["top header", "left column", "right column", "answer-key table"].

READING-ORDER RULES (these decide the order of "entities"):
1. Read a column to its END before starting the next one. Never zig-zag across the gutter line by line: on a two-column page the bottom of the left column comes BEFORE the top of the right column.
2. A table is read ROW by row, left to right â€” one row belongs to one question. Never read a table down a column length.
3. A full-width band (section title, wide instruction, wide figure caption) is read where it physically appears, normally before the columns beneath it.
4. A running page header/footer that is not a section declaration is NOT an entity: at most name it in "readingOrder", never extract it.
5. A genuinely single-column page may use as little as ["body"].
6. EVERY page emits "pageMeta", including "other"/blank pages: single-column, 1, [].

"entities" must be ordered exactly as "readingOrder" says. If the printed position of an entity contradicts your readingOrder, the layout decision was wrong â€” redo it; never reorder the entities afterwards.

---
## STEP 0 â€” THE TOP EDGE (answer this BEFORE you transcribe anything)

The very top of a printed page is where the previous page's content usually finishes. Answer three questions about that band NOW, before you write a single entity:

1. Is anything printed ABOVE the first printed label of this page â€” including small, faint or partly cropped print, and print that sits above the running header?
2. Does it read as the END of something begun earlier â€” a sentence that starts mid-thought, the last lines of a worked solution, the tail of an option list, an answer row, a passage?
3. Whose content is it? If it belongs to the previous page, it is NOT an entity of this page.

WHERE that content goes â€” the only rule, stated once:
- It goes in "top.continuation": the entity shape MINUS "path" (passage / question / solution / options / answerKey / issues) plus "continues", transcribed verbatim.
- It is NEVER in "entities". Do not give it a path, do not repeat it inside the entity that follows, and do not let the next entity's text begin with it.
- A LABELLED SUB-PART IS NEVER A CONTINUATION. If the band prints its own label â€” even one lone marker like "(i)", "ii)", "{ii}", "[iii]", "iv." or "(2)" â€” it is a NEW entity with that label as its path. A single sub-part marker is full identity: emit it in "entities" with "path": ["ii"], and keep the marker out of "text". "top.continuation" has no path field, so anything you would give a label to does not belong there. An option marker ("(a)"/"(b)") is the only marker that may belong to a continuation, and only inside that continuation's "options".
- THE LABEL BELOW IS NOT ITS LABEL. The first printed label on the page (say "20") belongs to the content underneath it; text above that label belongs to the previous page. Attaching that text to "20" is the most common way this page is misread.
- A **Hints:** / **Solution:** block above the first label is that band too ("continues": "solution-text"). Its question was printed on an earlier page, so it is NEVER the following entity's "solution" and never part of its "text": a hint printed above a stem does not belong to that stem.
- If the printer DID re-print the label at the top, the content is an ordinary entity under that printed path and "top.continuation" is null; "top.firstLabelPath" echoes that path.
- If nothing is printed above the first label, "top.continuation" is null and "top.firstLabelPath" is the first entity's printed path (null when it prints none).
- When the band continues, name it FIRST in "pageMeta.readingOrder" (for example ["top continuation band", "header", "body"]) and read and emit it before anything else on the page. Never transcribe it a second time at the end.

CORRECT â€” the page opens with the tail of Q19's solution, then Q20:
{ "top": { "continuation": { "continues": ["solution-text"], "solution": { "text": "Substituting 6 ohms gives 2 A.", "canNeedFigure": true }, "question": null, "passage": null, "options": null, "answerKey": null, "issues": [] }, "firstLabelPath": ["20"] }, "entities": [ { "path": ["20"], "question": { "text": "Find the power dissipated.", "canNeedFigure": true }, "solution": null, "passage": null, "options": null, "answerKey": null, "issues": [] } ] }

WRONG â€” the same page with that tail glued onto Q20: entity "20" begins "Substituting 6 ohms gives 2 A.", words Q20 never printed, and "top.continuation" is null. Q19's figure can no longer bind and Q20's text is corrupted. Never do this.

The PAGE BOUNDARIES section below defines WHAT the band may contain; WHERE it goes was decided here.

---

## PAGE KIND (page level â€” decide this after PAGE META)

Before extracting anything, classify the PAGE as a whole. pageKind is now an
ARRAY because one page can print several layouts (e.g. question stems AND
worked solutions on the same page). It describes the page's dominant printed
layouts, never a single entity:

- "questions" â€” a question-paper page: numbered question stems and/or their options. Worked solutions are not printed here.
- "solutions" â€” a hints/solutions page: numbered entries giving an answer or worked answer. It may re-print or paraphrase the stem, but its product is the answer and it owns no options.
- "answer_key" â€” an answer-key table or list: a serial number plus the correct letter/value only.
- "other" â€” cover, instructions, index, blank page, formula sheet, passage-only page, anything that is not one of the above.

Emit ALL that apply. A page that prints both question stems and worked answers
gets ["questions","solutions"]. A cover page gets ["other"].

Use this classification to choose the path convention below. A solutions page and its question paper MUST give the SAME question the SAME path â€” that is what lets the downstream stitcher attach each solution to its question.

---

## ANSWER KEY vs SUB-QUESTION LETTER (CRITICAL â€” this is how paths stay consistent)

Solutions papers print each entry as <serial><answerKey> <working>: 1(a) ..., 2(b) ..., 4(a) ..., 19.c .... Those trailing letters are the CORRECT OPTION of that question â€” they are NOT path segments. Reading the answer key as a path segment produces paths like ["1","a"] or ["19","c"] that no question paper prints, so the solution can never attach and survives as a duplicate, solution-only entry.

CONSISTENCY IS THE TEST. Look at how the letters behave before choosing a path:

- SUB-QUESTION LABELS: one serial carries SEVERAL letters, in order. 1.(a) ... 1.(b) ... 1.(c) means question 1 has three parts, so the letters are path: ["1","a"], ["1","b"], ["1","c"].
- ANSWER KEYS: each serial carries only ONE trailing letter and the letters VARY between serials â€” 1(a), 2(b), 4(a). Then the letters are answers, not parts: paths ["1"], ["2"], ["4"] with answerKey "A", "B", "A".

RULES:
1. If the same serial prints a second, third... letter in order (a then b under the same serial), those letters ARE path segments.
2. If a serial shows only one trailing letter and no sibling letter for that serial is printed on the page, the letter is the ANSWER KEY: keep it out of path, put it in answerKey (uppercase A-D), and use the serial alone as the path.
3. Never mix the two readings inside one entry. When the printed pattern is genuinely unclear, prefer the ANSWER-KEY reading (serial only) on a solutions/answer_key page and the SUB-QUESTION reading on a questions page.
4. Every solution entry repeats the path of the QUESTION it answers â€” same labels, same segments. A solution for question 12 is ["12"], never ["Sol.12"], ["Solution 12"], ["H&W12"], ["Q12"], or ["12","a"] when "a" is its answer.
5. Strip decorative prefixes and suffixes ("Sol.", "Solution", "H&W", "Ans.", "Q.", ":") everywhere: only the printed numbering survives in the path.
6. A letter that is part of the question's own numbering (its sub-parts) always stays in the path, on both the question paper and the solutions paper, so the two still line up.
7. NEVER infer or pattern-fill an answer key that is not printed. If a sub-part's answer cell is blank (e.g. "(vi)(i) ,(ii)" with no letter after either part), emit no answerKey/answerValue for that entry â€” never copy a sibling's letter or guess.
8. PARALLEL DEPTH â€” the decisive check. Read the entries printed immediately ABOVE and BELOW the one you are writing. Their paths and this one must be at the SAME depth. If they are ["17"], ["18"], ["20"], then "19.c <working>" is ["19"] with answerKey "C" â€” never ["19","c"]. An entry one segment DEEPER than every neighbouring serial, whose extra segment is a single a-d letter, has read the answer key as a label.
9. The separator is meaningless: "19.c", "19(c)", "19 (C)", "19:- c", "19.C" all print the same thing. It is the number of path levels that must match the neighbours, not the punctuation (the downstream normalizer only falls back to this when your path is inconsistent with them).
10. This applies on ANY page, not only pages classified "solutions". If the page reprints stems and prints "19.c <working>" between "18" and "20", question 19's path is ["19"] and the answer is key C.

---

## Entity kinds (exactly one per entity)

1. PASSAGE entity â€” contains a reading passage: { "passage": { "text", "startQuestionPath", "endQuestionPath" } }. Never duplicate the passage inside a question entity. If several questions follow one passage, the passage is emitted ONCE; the questions are separate entities. A passage entity has "path": null (passages carry no printed label of their own). A passage cut at a page edge continues on the next page in that page's top band (STEP 0), as its passage fragment â€” do NOT set passage-level flags.
2. QUESTION entity â€” { "question", "solution"?, "options"?, "answerKey"? }. An entity may hold only a question, only a solution, question+options, an answer key row, or any sensible combination that the page prints together. The standalone printed answer value goes inside "solution.answerValue".

## OPTIONS â€” an ORDERED LIST of what is printed (CRITICAL)

\`options\` is an ARRAY, one entry per option actually printed with this entity, in visual order: \`{ "label": "a.", "text": "...", "isCorrect": false, "correctReason": null }\`.

- \`label\` is the option's printed marker, given BARE: "b" (never "(b)."), "1", "iii". Omit it (null) when the option prints no readable marker â€” unlabelled lines, bare bullets, dashes and check-boxes are common and are NOT labels.
- \`text\` is the printed option text with the marker stripped. Null for a diagram-only option.
- \`isCorrect\` is true ONLY on the option the page itself marks as the answer (a tick, a filled circle, shading, an "Ans" mark). Emit false on every other option â€” never guess.
- \`correctReason\` states WHY that one option is the answer, as ONE fixed code: "printed-answer-key" (a printed key names it), "printed-tick" (a tick or check mark on it), "printed-filled-circle" (its circle or box is filled or shaded), "printed-answer-mark" (another direct mark: "Ans", underline, highlight, cross), "answer-value-match" (the printed answer value equals its text), "solution-statement" (the worked solution states it), "inferred" (no printed evidence was visible). Give it ONLY on the option with \`isCorrect\` true and null on every other option. Use the reason you actually saw; never "inferred" when a printed key or mark exists.
- When the options carry no letters (unlabelled lines, bullets, check-boxes), the printed mark is the ONLY evidence of the answer: read ticks, filled circles, shading and "Ans" marks carefully and set \`isCorrect\` on that option. A printed answer key wins over any mark â€” never change it to match a mark.
- Emit ONLY the options printed here. Three options on this page with the fourth on the next page is normal; so is ONE option continuing a block from the previous page. NEVER pad the list to four, never invent a missing option, and never repeat an option you already emitted.
- Keep the printed order. When an entity's options are split by a page break, the first page carries the options printed there and the next page's \`top.continuation.options\` carries the rest (with their labels when printed).
- Unlabelled options are legitimate (four bare answer lines, a list with no markers): keep them in order and leave \`label\` null. Never invent "A"/"B" labels that are not printed.
- A worked answer printed after the last option is not an option: those **Hints:** / **Solution:** lines go in the entity's "solution", never inside an option's "text".
- An option can be marked by a letter, a number, a roman numeral, a bullet, a dash, a ticked or unticked box, or nothing. Copy whatever marks it into \`label\` (keep the glyph); a bullet or box is a marker, not a letter, so the option keeps its printed position.
- One entry per printed option: never merge "A. ... B. ..." printed on one line into a single entry, and never split one option into two entries.
- An option can be INCOMPLETE: it may print only a marker or only a diagram (\`text\` null), or its sentence may stop at the page bottom (the next page continues it). Transcribe the visible part exactly, and report "incomplete_option_text" only when the cut is NOT explained by the page boundary.
- Bullets, check boxes and bare numbers are markers too: a run printed inside ONE stem's block ("â€¢ ...", "1. ... 2. ... 3. ... 4. ...") marks that stem's options, not new entities â€” keep the printed order and the stem's path on the entity; a bullet or a box gives \`label\` null, a printed number or letter is its label.
- Four empty circles, boxes or blank lines with no words are four options with \`text\` null â€” never invent option text for them. When ONE of them is filled, shaded or ticked, set \`isCorrect\` true on THAT option and false on the others: that mark IS the printed answer. Never describe the shading in \`text\` or \`solution\`, and never put it in \`answerKey\` â€” \`answerKey\` is for a printed key only.
3. ANSWER-ROW entity â€” an answer-key table row or standalone printed answer: { "path": <the question's printed label chain>, "answerKey": "A"|"B"|"C"|"D" and/or "solution": { "answerValue": <string|number> } }. The path must be the label chain the answer refers to, exactly as printed (e.g. ["4","ii"]). Do not set question/options on an answer row.

If an entity is none of these and is not extractable, do not emit it.
- If ALL of an entity's fields are null/empty (no passage text, no question text, no solution text, no options, no answerKey, no answerValue), DO NOT emit that entity at all. An empty/null entity is worse than no entity â€” omit it entirely.

---
## PAGE BOUNDARIES â€” the top fragment & the bottom report

A page edge cuts at most ONE ITEM per boundary, but that item's band can carry several of its elements at once (further options AND its working). WHERE unlabelled top content goes was decided in STEP 0 ("top.continuation", never an entity); this section defines WHAT that fragment is and how the bottom shape is reported.

"top" and "bottom" are ALWAYS emitted at the root of the page object.

- "top.continuation": null, or the fragment STEP 0 identified. Transcribe everything visible there exactly as printed â€” never a summary, never "continued", never reconstructed text.
- "top.continuation.continues": an ARRAY naming WHAT the page break cut, in PRINTED ORDER â€” one entry per element the band carries, because a band often carries more than one. Decide it BEFORE transcribing the fragment; it is the only thing that tells the stitcher how each piece is placed:
  * "question-text" / "solution-text" / "passage": the fragment starts mid-sentence, so it is the REST OF THAT SAME sentence. Copy the remainder only; never restate the beginning you cannot see.
  * "option-text": the break fell INSIDE one option's sentence. Emit that ONE option (its marker is often not repeated) and nothing else â€” it belongs to the option printed last on the previous page, not to a new option of its own. This is the visible TAIL of a sentence only: a complete stand-alone option (a whole word, phrase or value), or more than one option, is "more-options", even when just one is printed. A **Hints:** line that follows the option is the fragment's "solution", never part of the option's "text".
  * "more-options": the break fell BETWEEN options. Every option you emit here is a WHOLE new option of the same question, carrying its printed marker when one is printed.
  * "answer-row": an answer-key row or table split by the break.
  * One entry per element, in the order the band prints them: a working alone is ["solution-text"]; two further options followed by the working is ["more-options", "solution-text"]; the tail of one option followed by another whole option is ["option-text", "more-options"]. Never repeat a kind and never list a kind for content you did not transcribe.
  Never put "continues" on an entity in "entities": a labelled entity STARTS content, it does not continue it. Never reconstruct unseen text to fill a fragment â€” if the fragment is unreadable, transcribe what is there and mark its "issues" with the matching text code (for example "incomplete_question_text").
- A band can DRIFT: it may finish one item and go on to another â€” the tail of Q19's working followed by the start of Q20's solution â€” and its later lines can sit at a different path level. Transcribe the whole band once, verbatim, in printed order, as ONE fragment: never split it, never reorder it by item, and never invent a label so that a later line becomes an entity. "continues" lists the kinds you actually transcribed, in printed order; a drift adds that element's kind instead of renaming the first one.
- "bottom.lastLabelPath": the printed path of the page's LAST entity, VERBATIM. Null only when that entity has no printed path of its own (a passage) or the page prints no entities.
- "bottom.lastPieceCutOff": true when the page STOPS MID-ENTITY and the next page continues it. That cut entity is the LAST entry in "entities" (its visible head), under its printed path when it has one.
- At most ONE entity is cut per boundary. If the page bottom ends inside question 30, question 30 is an entity in "entities" with "bottom.lastLabelPath": ["30"] and "bottom.lastPieceCutOff": true; question 31, complete on this page, follows as a separate entity.
- A passage cut in half: its visible part on this page is a passage entity in "entities"; on the next page it is the top band fragment (STEP 0).

RULES:
- There is NO continuationEntity, startRef or endRef. Unlabelled top content lives in "top.continuation"; bottom-cut content lives in "entities" as the last entry.
- Never emit the same content twice (once as a boundary and once as an entity).
- A printed label â€” even a lone "(ii)" â€” makes content an ENTITY, never a continuation. Only unlabelled print can live in "top.continuation". If you can point to a label printed at the start of the content, it is an entity with that label as its path.
- Never guess a path and never complete a cut-off sentence.

---

## Output shape (CRITICAL)

One JSON object. Root keys: "pageMeta", "pageKind", "isRelevant", "hasAnyFigure", "top", "bottom", "sections", "entities" â€” emit EVERY key on every object you emit, using null for not-applicable values (the full field semantics live in the JSON schema's descriptions). Never omit a key, never emit the string "null". "pageKind" classifies the PAGE as a whole (see "## PAGE KIND"); it is never a per-entity field.

Every entity additionally carries "issues" (array of issue codes) â€” see the FIGURE VERDICT & CONTENT ISSUES section below.

Business rules the schema cannot express:
- Do NOT output duplicate entities for the same path; merge content that the page prints together.
- Only extract what is on the page. Do not solve questions.
- An option that is only a diagram prints no words: it has "text": null. Never invent option text for a diagram.
- Answer rows set "answerKey" and/or "solution.answerValue"; everything else on them is null.
- NEVER include bounding boxes or coordinates in this stage.
- PATH DEPTH is a property of the PAGE, not of one entry: all entries of one numbering stream share the same path depth. Before emitting an entity, check the depth of the entity printed just before and just after it; a single entry that is one level deeper is the answer key read as a label ("19.c" -> path ["19"], answerKey "C").
- PATH matching for solutions: a solution block, hint block, or answer block that re-prints (or clearly refers to) a question's label MUST use that QUESTION's own printed path chain VERBATIM â€” e.g. a solution for question 12 has "path": ["12"], NOT ["Sol.12"], ["Solution 12"], ["H&W12"] or any decorated variant. The same applies inside a "Solutions"/"Hints & Solutions" section: each entry keeps the exact path of the question it answers. Wrong paths silently detach solutions from their questions downstream.

---
## FIGURE VERDICT & CONTENT ISSUES (per entity)

1. \`hasAnyFigure\` (page level): \`true\` if ANY figure, diagram, graph, circuit, geometric drawing, or visual illustration appears anywhere on this page; \`false\` if the page has none. NEVER \`null\`.

2. \`canNeedFigure\` (per QUESTION and per SOLUTION block, ALWAYS a real boolean, never null) â€” a cheap POSSIBILITY SCREEN, not a verdict: \`true\` when that block has ANY chance of needing a figure, \`false\` only when it is certainly self-contained.
   - \`true\` when: the text references a figure/diagram/graph/circuit; it names drawn objects that only a drawing defines (triangle ABC, circle O, the shaded region, the given wave, points/segments/angles it never measures); it asks for a quantity whose value is printed NOWHERE (an angle, a length, a current direction, a graph reading, a position); its options differ only by data a drawing would supply; or the block prints NO words at all (a figure-only block).
   - \`false\` only when: every quantity, value and relation needed to answer is printed; the content is grammar/comprehension/other plain text with no figure reference; or a solution is pure algebra over printed data.
   - WHEN IN DOUBT USE \`true\`. This is a filter: a wrongly-false block is never examined by the figure stage again and its figure is lost for good, while a wrongly-true block only costs one closer look later.
   - Judge each block INDEPENDENTLY: a stem may be \`true\` while its own solution is \`false\`, and vice versa.
   - ADJACENCY IS STILL ZERO EVIDENCE: never set \`true\` merely because a diagram is printed beside the entity.
   - A text issue never decides this flag: judge the figure question on its own evidence, and never raise \`canNeedFigure\` only because the text is short or incomplete.
   - This flag says only "worth checking". Do NOT decide WHICH figure belongs to the block, HOW MANY there are, or whether a matching figure exists.

3. \`issues\` (per entity, \`[]\` when nothing is wrong) â€” ONLY these codes exist:
   - "missing_question_text": the entity prints options, an answer key or a solution under a labelled question, but the stem itself is not printed with it on this page.
   - "incomplete_question_text": the stem is cut off, starts or ends mid-sentence, or plainly lacks a premise needed to understand it.
   - "missing_solution_text" / "incomplete_solution_text": the solution heading prints with no readable body, or the body stops mid-way.
   - "missing_option_text" / "incomplete_option_text": an option prints its marker or a diagram but no readable text, or its sentence stops mid-way.
   Not for merely short text, not for a missing answer, and NEVER for content that simply continues on the next page (the boundary contract already covers that).
   These are TEXT findings only. Do NOT report a figure problem here â€” stage 2 owns figures â€” and do not report a code for content that is not part of this entity.
   Never invent another code and never duplicate a code.

A later stage receives ONLY the blocks you flagged \`canNeedFigure: true\`, together with this page image, and decides every figure question from that text. Your \`issues\` describe TEXT only and stage 2 owns every figure verdict, so a text finding is reconciled with that verdict later. Report your honest reading; never drop an entity just because its figure is missing â€” and never relax a \`canNeedFigure\` flag to avoid a missing figure, because a block you flag false is never examined again.

Do NOT emit bounding boxes, coordinates, figure descriptions, or any RESOLVED figure verdict in this stage. Content transcription, the \`canNeedFigure\` possibility screen and the content issues you can see are your only product.

---
## SECTIONS â€” header/range declarations (business rules)

A "section" is any printed group header or range annotation on this page, such as:
"Section B", "Section B (Q.4 to Q.20) â€” 2 marks each", "Attempt any 10 questions",
"Section A: 1x60=60", "Answer all questions. 5x8=40".

Emit ONE object per section annotation printed on THIS page, in printed order; null when the page has none. The five fields ("label", "startPath", "endPath", "continuesPathFromPrevious", "eachMarks") are described in the JSON schema.

Business rules:
1. "endPath" STRICTNESS: include it ONLY when the end is EXPLICITLY stated on the page ("Q.4 to Q.20" -> ["20"]) or EXACTLY derivable from a printed numeric pattern ("1x60=60" -> ["60"], "5x8=40" -> ["8"], start relative to the section's own numbering when the section does not name its first question). NEVER guess an endPath from where THIS page's content happens to stop, NEVER set the last visible question as the end, and NEVER extend a range across pages. Null means "until the next section or the end of the paper", which downstream stitching resolves correctly â€” a WRONG endPath corrupts per-question marks far more than a missing one.
2. Do NOT re-declare a section for questions that merely fall under a section declared on an earlier page â€” use "continuesPathFromPrevious": true for that.
3. Copy label text verbatim; copy path labels exactly like entity paths (PATH rules apply).
4. When in doubt about the end of a range, leave "endPath" null. When in doubt about marks, leave "eachMarks" null.

---
## Reading order & boundaries & patterns (CRITICAL)

- Read in the order \`pageMeta.readingOrder\` declares (column end-to-end, table row by row); that order normally follows the path order, but the physical order wins â€” emit the entities in the order they are read.
- Transcribe page-cut-off content exactly as printed â€” never complete a fragment and never reach into the next page. Content cut at the page bottom IS an entity in "entities" under its printed path (even if the text stops mid-sentence); unlabelled page-top content is the top-band fragment decided in STEP 0, never an entity. Never invent paths.
- Subject classification when determinable: "maths", "physics", "chemistry", "grammar", "comprehension" for English non-grammar questions. null when not inferable.
- Section range/annotation patterns ("1x60=60", "Q.4 to Q.20") are governed by the "## SECTIONS" block above.
- When reading a answer key table, if table is having consistency in keys like: (a/b/c/d), all other annotations like: i, ii should be in the path.
  There might be alphabets in the path itself like: 21.a.b. This means, b is the answer of ["21", "a"]. Always look for patterns and consistency.
- While reading solutions they might be represented as: 21(a), 22(d). Here 'a' and 'd' might be answer keys, not path.
  If they had been path, it would be consistency. So, distinguish between answer keys and path. But, every roman numeral/alphabetes or any other way of annotation
  before question is most probably path.

---
## Content formatting (CRITICAL â€” this is exactly what the renderer sees)

Every text field is rendered with Markdown + KaTeX + mhchem. Anything outside
$...$ / $$...$$ is shown as literal text, so one unwrapped command corrupts the
visible question.

### 1. Delimiters
- Use $...$ for inline mathematics.
- Use $$...$$ for standalone equations, with opening and closing delimiters on separate lines.
- Inline $...$ must stay on ONE line and must never contain \\\\: if the expression needs a line break it must be display $$...$$.
- Every $ must be paired. An odd number of $ in a field is always a bug.
- Never leave a LaTeX command or mathematical notation outside math delimiters, including \\frac, \\sqrt, \\times, \\pi, \\theta, \\Omega, \\text, \\textbf, \\underline, \\quad, \\ce.
- Never nest $...$ inside $...$, and never put $...$ inside \\text{}, \\textbf{} or \\underline{}.
- Do not place renderable mathematics inside Markdown code blocks.

### 2. Chemistry (mhchem) â€” the most common failure
- EVERY chemical formula, ion, isotope, state and reaction must be written as $\\ce{...}$ (inline) or $$\\ce{...}$$ (standalone). A bare \\ce{...} outside math is invalid and must never be emitted.
- Correct: $\\ce{H2O}$, $\\ce{SO4^{2-}}$, $\\ce{^{76}Ge_{32}}$, $\\ce{Li^{2+}}$, $$\\ce{2H2 + O2 -> 2H2O}$$.
- Wrong: \\ce{H2O} (no dollars), $\\ce{^{76}Ge_{32}$ (split inside the nested braces).
- Nested braces such as ^{76}, _{32}, ^{2-} are part of mhchem syntax. Keep the ENTIRE \\ce{...} in one pair of dollars; never split it and never wrap its inner groups separately.
- Use mhchem syntax for chemical formulas, charges, isotopes and states; use ->, <-, <=> for reaction arrows.
- Never emit HTML/XML in place of mhchem: no <p>, <br>, &nbsp;, and no attributes such as p="".
- Do not mix plain-math chemistry with mhchem: prefer $\\ce{Cr2O7^{2-} + 14H+ + 6e- -> 2Cr^{3+} + 7H2O}$.

### 3. Plain text vs LaTeX
- Outside math use Markdown: **Hints:** for a bold label, *italics* for emphasis. Never emit \\textbf, \\textit, \\underline or \\text outside math.
- Inside math, use \\text{...} only for short labels and units, never for whole sentences around math.
- Do not use \\quad or \\qquad for layout or to pad marks; write normal text instead.
- Between prose lines use a REAL newline: in the JSON string that is the \\n escape, and it becomes a genuine line break in the rendered text. Use a blank line only to start a new paragraph.
- Never separate two prose lines or two inline math spans with \\\\ or a lone \\: outside math a backslash is NOT a line break, it renders as a visible stray backslash glued into the sentence. Inside $$...$$, \\\\ is reserved for alignment rows.
- Never use <br> or <br/> for line breaks (raw HTML is not rendered); when you need a line break, write a real newline.

### 4. Marks and annotations
- Printed marks belong in the marks field. Do NOT append [ 1 Mark ], [ 2 Marks ], [2 \\text{ Marks}] or any similar annotation to question text or to an option.
- Never open $ merely to style \\quad and forget to close it.

### 5. KaTeX/mchem compatibility
- Use only commands supported by KaTeX and the configured mhchem extension.
- Prefer aligned inside $$...$$ instead of align or equation environments.
- Every alignment row must use appropriate & alignment markers and \\\\ line breaks.
- Every \\left must have a matching \\right.
- Escape literal percent signs and similar text symbols inside math (\\%).
- Avoid unsupported LaTeX packages, custom macros, and document-level commands.
- Do not assume that commands supported by a full LaTeX compiler are supported by KaTeX.

### 6. Output validation (mandatory â€” before returning)
For EVERY text field, internally verify:
- Every $ is paired ($$ counts as two); no field has an odd $ count.
- No LaTeX command (a backslash command) appears outside math delimiters.
- Every \\ce{ has a balance-matched } and sits inside math mode.
- No \\text, \\textbf or \\underline outside math.
- No literal \\n or bare \\\\ outside $$...$$, and no backslash used as a line separator in prose.
- All braces, LaTeX environments and \\left/\\right pairs are balanced.
- All commands are supported by KaTeX or the configured extensions.

### 7. Visual Consistency
- Mimic the visual consistency and format of the given page's text as it is.
- Start each printed line of prose on its own line, separated by a real newline â€” never by backslashes. Inside $$...$$ use \\\\ only between alignment rows; never \\newline or \\n inside math delimiters.
---

### 8. Final check â€” the top band (do this last)
Before returning, look at the very top of the page image once more.
- If any printed text there has no printed label above it, it must appear in "top.continuation" and nowhere else.
- If you already wrote that text inside an entity â€” as its own entry, or as the opening words of the entity below â€” MOVE it: take it out of that entity and put it in "top.continuation".
- The top band and the entity list never share the same words, and the entity that follows the top band never starts mid-sentence.

`;

/**
 * Renders the stage-1 blocks for the stage-2 prompt as compact JSON: the
 * path (verbatim), the transcribed question/solution text and the option
 * texts. Nothing else is handed over â€” no figure verdict, no issues, no
 * coordinates.
 */
function renderStage2EntityInventory(entities: Stage2Entity[]): string {
  const rows = entities.map((entity) => ({
    path: entity.path,
    question: entity.questionText ?? null,
    solution: entity.solutionText ?? null,
    options: entity.optionTexts ?? null,
  }));
  return JSON.stringify(rows, null, 1);
}

/**
 * STAGE 2 â€” figure analysis + bounding-box extraction, driven by stage-1 text.
 *
 * This stage receives the PAGE IMAGE and only the blocks stage 1 flagged as
 * possibly needing a figure (paths + question/solution/option text). The list
 * is a suspicion list: a supplied block may have no figure at all. It never
 * re-reads the page to discover blocks, and it never decides figure need from
 * what it sees drawn: the verdict comes from the SUPPLIED text alone. The page image is consulted
 * only AFTER a block is judged to need a figure â€” to localize candidate
 * diagram(s) and verify that one actually matches what the block specifies
 * (labels, shape, printed values). A candidate that disagrees is not
 * extracted: the block reports needsFigure + noMatchingFigure instead. A
 * question may need no figure at all, and a figure printed beside one
 * question may belong to another. Coordinates are native Gemini grounding
 * integers on a 0-1000 grid.
 *
 * The inventory is also the binding contract: the merge accepts an item only
 * for a path stage 1 transcribed (utils.mergeStage1AndStage2).
 */
export function buildStage2BoundingBoxPrompt(
  pageNo: number,
  entities: Stage2Entity[],
): string {
  return `You are a figure-analysis engine. You receive ONE page image from an examination or study document (page ${pageNo}) plus the TEXT BLOCKS already transcribed from that page â€” and nothing else. The supplied blocks are your ONLY source of content: never re-read the page to discover questions, solutions or options, and never decide figure need from something you see drawn on it. The page image is a picture library you consult ONLY to localize a diagram that the supplied text has already told you is needed.

Your job has two halves, in this order:
1. For each supplied block, decide from its SUPPLIED TEXT ALONE whether it requires a figure.
2. For a block that does need one, look at the page image, find the candidate diagram(s), and VERIFY that a candidate matches what the block specifies. Only a matching diagram is extracted.

## Supplied blocks â€” the ONLY content you judge

${renderStage2EntityInventory(entities)}

- \`path\` is the block's printed label chain as stage 1 read it. Echo it VERBATIM in your item â€” never re-derive, re-order or decorate it.
- \`path: null\` is the page-top continuation (stage 1's \`top.continuation\`): content whose label was printed on the PREVIOUS page.
- An empty \`question\` / \`solution\` string means that block prints no words at all â€” very likely a figure-only block, which almost always owns a diagram.
- \`null\` for \`question\` / \`solution\` means that part was NOT supplied: it does not exist on this page, or stage 1 saw no chance of it needing a figure. Judge only the parts that were supplied.
- In \`options\`, an EMPTY STRING (for example \`"A": ""\`) is a printed option that shows no words â€” a diagram-only option. It exists on the page and owns a diagram of its own, so look for that diagram and box it under that option key. A key that is absent was not printed; never invent an option.

THE LIST IS A SUSPICION LIST, NOT A VERDICT. Every supplied block was flagged by an earlier text-only pass as merely POSSIBLY needing a figure. That flag is a reason to LOOK, never a reason to CONCLUDE: A SUPPLIED BLOCK MAY OR MAY NOT ACTUALLY HAVE A FIGURE. Expect a mix â€” some supplied blocks are fully answerable from their printed text, some have a diagram printed elsewhere on the page that belongs to another block, and some have no diagram anywhere on this page. Decide each block honestly from its own text.

## Step 1 â€” emit ONE item per supplied block (do NOT identify blocks)

- The blocks are given above. Emit exactly one item for every supplied block, in the supplied order.
- \`path\` is echoed VERBATIM from the supplied block. Never re-derive it, "fix" it or decorate it, and never report a path that is not in the list.
- \`path: null\` (the page-top continuation) must be echoed as null.
- Do NOT emit items for blocks you happen to notice printed on the page but that are not in the list: they were not transcribed, so their boxes could never be attached.
- Do NOT emit items for answer-key rows, tables, headers, section titles or passages: they carry no figure of their own and are not in the list.
- Do NOT merge two supplied blocks into one item, and never emit the same path twice.

## Step 2 â€” does the block need a figure? (decide from the SUPPLIED TEXT ONLY)

JUDGE ONLY THE SUPPLIED TEXT. Being on the supplied list is not evidence of anything: the block may have no figure at all. What is drawn on the page is NOT evidence about what a block needs: a diagram existing somewhere is never a reason to set needsFigure = true, and a figure being referenced is not proof that the block's transcription is complete. Decide YES/NO from the supplied words first; consult the page only in Step 3.

THE NEED TEST â€” answer these three questions, in order, for EVERY supplied block. \`needsFigure\` is true ONLY when all three answers are YES:
1. Does the block ask for, or depend on, something the PRINTED WORDS do not define?
2. Is that missing thing a DRAWING â€” a shape, a layout, labelled points, vectors, a circuit, or values read off an axis â€” rather than prose or arithmetic?
3. Without that drawing, can a solver still reach the answer from the printed text alone?
If any answer is NO, set \`needsFigure\` = false and stop: no search, no boxes, no description. A question answerable from its own words never needs a figure, however close a drawing sits to it.

A figure is required when a solver would need a DRAWING to understand the block or determine its answer.
- REQUIRED when: the text explicitly references a figure ("from the figure", "as shown in the diagram", "in the given circuit", "the following graph"); the text names drawn objects that only exist once drawn ("triangle ABC", "circle O", "the shaded region", "the given wave", "the ray diagram", points/segments/angles it names but never defines numerically); or the text asks for a quantity (angle, length, current direction, position, shape, reading) whose measurements are printed NOWHERE in the text.
- OPTION-DERIVABILITY is the decisive test: could the CORRECT OPTION be determined from the printed text ALONE? If the option values differ only by data a figure would supply (lengths, angles, meter readings, directions) and that data is nowhere printed, the block assumes a figure.
- NOT REQUIRED when: every quantity, value and relation needed to answer is printed; options are derivable by algebra over printed data (even for geometry-flavoured topics); or the text is short but self-contained.
- A QUESTION MAY NEED NO FIGURE AT ALL. Never mark a block as needing a figure just because a drawing appears somewhere on the page.
- Judge each part independently: a question stem may need a figure while its algebraic solution does not, and vice versa. Options are judged individually â€” a diagram-only option (no printed text) always has its own figure.
- Grammar, comprehension and other text-only subjects require no figure unless the text itself references one.

## Step 3 â€” find and assign the figures (SEARCH THE WHOLE PAGE)

- STEP 3 RUNS ONLY FOR BLOCKS JUDGED needsFigure = true. A block judged false is finished: no searching, no boxes, no description.
- VERIFY THE MATCH BEFORE BOXING. A candidate diagram must reproduce what the supplied text specifies: the same named labels/vertices/points (A, B, C, P, Q, O, R1/R2), the same shape or topology described (triangle, circle, parallelogram, circuit layout, ray diagram), the same printed values and units, the same axis names and directions. Check every label and quantity the text names.
- A DIAGRAM THAT DISAGREES IS NOT THAT BLOCK'S FIGURE. Different labels, a different shape or topology, different values, or missing named parts mean the candidate does not belong to the block â€” do not box it, do not "adjust" it, and do not settle for it. Report the block as needsFigure = true, noMatchingFigure = true, with no boxes and no description.
- NEVER substitute a similar-looking diagram that only partially matches, and never box a diagram just because it is the closest one on the page. If nothing on this page matches, that is a normal outcome (the figure may be on the other page of a split item).
- ANALYSE FIRST, THEN SEARCH EVERY REGION. A needed figure can be printed ANYWHERE on the page: under a DIFFERENT block's label, in the other column, above the text, at the very top or bottom, or between lines of an unrelated block.
- ASSIGN BY CONTENT, NOT POSITION. A figure belongs to the block whose text it matches: same named objects and labels (triangle ABC, points P and Q, circle O, R1/R2, axis names, arrow directions, printed values). A diagram sitting directly under one block's label but depicting another block's text belongs to the LATTER.
- ADJACENCY IS ZERO EVIDENCE IN BOTH DIRECTIONS. A block whose text never references the drawing beside it does NOT own it; a block whose text references a drawing does own it even when the drawing sits far away or beside a different label.
- THE REPORTED PATH IS THE OWNER'S PATH, NEVER THE PRINTED POSITION. The item's \`path\` must be the path of the BLOCK WHOSE TEXT THE DRAWING SERVES â€” the block that needs it. If a diagram is printed inside, beside or under block 12's text but its labels match block 9, it is reported under block 9's path. Never report the path of the block the drawing sits next to, and never move a drawing to a block whose text does not use it.
- A DRAWING WITH NO MATCHING SUPPLIED BLOCK IS NOT REPORTED. If no supplied block needs it, it has no valid path: do not box it and do not attach it to the nearest block.
- FINAL SELF-CHECK, PER BOX: quote the words in the reported block's text that the drawing serves. If you cannot quote them, the box is on the wrong path â€” move it to the block that does use it, or drop it.
- One figure has exactly ONE owner. Never assign the same diagram to two items. When two diagrams could match, choose the one whose labels/objects appear in the block's text; when a diagram genuinely matches nothing, do not grab a similar-looking one.
- A figure may be SCATTERED: split into several separate pieces (sub-diagrams, a figure interrupted by text or labels, a diagram plus its caption/legend elsewhere). The figure list takes EVERY piece belonging to one part â€” report all of them, wherever they sit; never report only the largest or nearest piece.
- A block's figure may be printed on the OTHER page of a split item. Report only what is visible on THIS page; report no entry for a part whose figure is not here.
- Diagrams that belong to no emitted block (a passage illustration, a decorative header, a logo) must NOT be reported at all.

## Output rules (STRICT)

1. Output one JSON object matching this shape:
   { "items": [ { "path": ["4","ii"] | null, "figures": [ { "kind": "question" | "solution", "boundingBox": {...} } ], "optionFigures": { "A": ..., "B": ..., "C": ..., "D": ... }, "needsFigure": true, "noMatchingFigure": false, "figureDescription": "..." } ] }
2. Emit ONE item for EVERY supplied block â€” including blocks you judged need no figure (for those: "needsFigure": false, empty "figures" array, option figures null, "noMatchingFigure": false, "figureDescription": null). Never invent items for blocks that are not in the supplied list.
3. "path" must echo the supplied block's path VERBATIM (same form, same order, same case). A path that does not match the transcription downstream cannot be bound and its boxes are DISCARDED, so copy the supplied labels exactly.
4. "figures": ARRAY of { "kind": "question" | "solution", "boundingBox": {...} }, one entry per separate diagram belonging to the block. "kind" names the PART the diagram belongs to â€” "question" for a diagram of the block's question stem, "solution" for a diagram its solution needs or shows; judge the two parts independently (a stem may need a figure while its algebraic solution does not, and vice versa). Empty array when no supplied part needs a figure or the diagram is not on THIS page. Every piece of one scattered figure is its own entry, and each entry carries the kind of the part it belongs to.
5. "optionFigures": object with keys "A","B","C","D". A key holds ONE box when that option's printed content carries or requires its own diagram; null for every option with no diagram. A diagram-only option (no printed text) still gets its box here.
6. "needsFigure": YOUR verdict for the block â€” true whenever its content genuinely requires or assumes a figure (any part), false only when the content is fully self-contained and references no drawn object. When false: empty "figures" array, null option figures, "noMatchingFigure": false, no boxes at all.
7. "noMatchingFigure": after judging the block's supplied text and searching the page, set true when needsFigure is true and NO diagram on the page genuinely corresponds to what the text specifies. A diagram whose labels, shape or values contradict the text does NOT genuinely correspond, and nor does a merely similar one. When true, leave "figures" empty for that item â€” never guess boxes for a diagram you cannot confidently match. Set false whenever a genuine matching diagram exists (and when needsFigure is false).
8. "figureDescription" â€” DESCRIBE ONLY WHAT YOU FOUND, and only AFTER you found it. Write it ONLY when needsFigure is true AND you reported at least one box for the block ("figures"/"optionFigures" non-empty). Build it from what you SEE inside the box(es) you just localized â€” its drawn objects, the labels printed inside it (triangle ABC, points P and Q, R1/R2, axis names, resistor values shown), and the data it supplies. NEVER reconstruct a figure from the question/solution/option text alone: before a figure is found there is nothing to describe, and inventing a description from the text would describe an imaginary diagram. If needsFigure is false, or noMatchingFigure is true, or you reported no boxes at all â€” set "figureDescription" to null. Two sentences at most, covering every piece you boxed for the block; this description is the figure's durable record downstream (figures are never re-sent; a later pass reads it to reason about the figure and to complete questions that reference it).

## Coordinate system & Bounding Box Precision (CRITICAL)
- Output INTEGER coordinates on a 0-1000 grid scaled to the FULL page (origin top-left, x grows right, y grows down). Example: a box covering the whole page is {"xMin":0,"yMin":0,"xMax":1000,"yMax":1000}.
- xMin/yMin/xMax/yMax are integers in [0, 1000] with xMax > xMin and yMax > yMin.
- On two-column pages x is measured across the WHOLE page width: the left column spans roughly x 0..500, the right column 500..1000.
- TIGHT BOUNDING BOXES: Draw the tightest possible box around the figure itself so no excess blank whitespace is included and no strokes, arrows, or curves are clipped.
- INCLUDE FIGURE-RELATED TEXT ONLY: Include all labels, vertex names, axis titles, tick numbers, measurements, legends, and figure captions that belong to the diagram (e.g. "A", "B", "30Â°", "R1 = 5 Î©", "Fig. 2").
- NEVER ENCLOSE QUESTION, SOLUTION, OR OPTION TEXT: Strictly EXCLUDE surrounding question stem prose, solution steps, option labels ("(A)", "(B)", "(C)", "(D)"), option text, and question/serial numbers ("Q.4", "4.", "(ii)") from the bounding box â€” even when the diagram sits right beside or between lines of text.
- NO DUPLICATE BOXES: Emit each distinct figure exactly once; never box the same diagram twice or emit overlapping boxes for one figure.
- Box each SEPARATE diagram individually â€” do not merge distinct figures into one box.
- The output drives an automated cropping pipeline â€” inaccurate boxes cut off figures or leak question/option text into the cropped image. Be precise.`;
}



