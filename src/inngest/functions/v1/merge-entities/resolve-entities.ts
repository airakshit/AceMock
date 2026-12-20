/**
 * V1 ENTITY RESOLUTION ("stitcher") Ã¢â‚¬â€ NEW ALGORITHM.
 *
 * Turns per-page super-schema parses into a flat list of resolved questions
 * plus leftovers for LLM resolution. Everything here is PURE: no DB, no LLM,
 * no network Ã¢â‚¬â€ fully unit-testable.
 *
 * The pipeline is COLLECT Ã¢â€ â€™ CLUSTER Ã¢â€ â€™ RECONCILE Ã¢â€ â€™ EMIT:
 *
 *   PHASE A Ã¢â‚¬â€ COLLECT. Walk pages one whole file at a time (file order =
 *   insertion order; pageNo restarts per file, so a global pageNo sort would
 *   interleave a question paper with its solutions paper). Each visible
 *   entity becomes a typed BLOCK with a resolved path Ã¢â‚¬â€ no merge decisions
 *   are made. Page-boundary FRAGMENTS (startState/endState) attach to the
 *   item they continue: the previous page's endState pairs positionally
 *   with the next page's startState, and a printed refPath anchors a
 *   fragment to its own path. Nothing else is committed.
 *
 *   PHASE B Ã¢â‚¬â€ CLUSTER. Blocks group into ITEMS by
 *   `fileId :: sectionLabel :: pathKey`. Within an item, content merges in
 *   arrival order; a re-used path carrying NEW question text outside a
 *   continuation is flagged `duplicate-path`, never fabricated away.
 *
 *   RECONCILE. With every page seen, items that refer to the same printed
 *   question are folded together Ã¢â‚¬â€ decidable only now:
 *     1. A content-less (solution/answer-only) item folds into the question
 *        item with the same pathKey (same file preferred, cross-file next).
 *        Several candidates Ã¢â€ â€™ LLM resolver, never a silent drop.
 *     2. A LONE CHILD item (no siblings at its parent level) whose unique
 *        parent item exists folds into it when it is a mangled re-print Ã¢â‚¬â€
 *        solutions papers annotate re-prints as "70(c)" (= question 70,
 *        answer c), which the model reads as a child path. Real
 *        sub-questions have siblings and survive.
 *     3. Two question items with the same pathKey merge  // ---- 3. Question items with the same pathKey merge only when their
 *        stems re-print each other (word overlap); dissimilar stems are
 *        genuinely different questions (multi-section / multi-set papers)
 *        and stay separate.
 *
 *   PHASE C Ã¢â‚¬â€ EMIT. The path tree (per section) supplies parent stems,
 *   marks/subject inheritance and sibling context. Answer-key rows amend
 *   their question's correct option; passages bind to following
 *   comprehension questions. Readiness (`is_ready` / `not_ready_reason`)
 *   comes from ./readiness.
 */
import type { QuestionOptionData } from "@/features/questions/types";
import type { BoundingBox, OcrPageResult } from "../ocr-page/types";
import type { ExtractedFigure } from "../ocr-page/extract-figures";
import {
  START_FRAGMENT_SLOT,
} from "../ocr-page/path-utils";
import type {
  EntityIssue,
  OptionContent,
  SuperContinuationKind,
  SuperEntity,
  SuperFragment,
  StructuredPageParseResult,
} from "../ocr-page/super-schema";
import {
  canonicalizeSegment,
  inheritPath,
  formatPathDisplay,
  labelKind,
  labelValue,
  pathKey,
  segmentsFromKey,
  splitLeadingPrintedLabel,
} from "../ocr-page/path-utils";
import {
  OPTION_SLOTS,
  canonicalizeOptions,
  optionSlotIndexes,
} from "../ocr-page/partial-schemas";
import type {
  ResolvedQuestion,
  StitchResult,
  UnresolvedEntity,
} from "./types";
import {
  answerKeyFromPathSuffix,
  pairQuestionAndSolutionFiles,
  stripAnswerKeySuffix,
  type PairingFileInput,
} from "../stitch/pairing";
import {
  buildReadiness,
  deriveFigureFailureReason,
  hasQuestionTextIssue,
  hasSolutionTextIssue,
} from "./readiness";

const OPTION_KEYS = ["A", "B", "C", "D"] as const;
type OptionKey = (typeof OPTION_KEYS)[number];

/** Reads a fragment's declared cut kinds. `continues` is always an array. */
function toContinuationKinds(
  value: SuperFragment["continues"],
): SuperContinuationKind[] {
  if (value == null) return [];
  return value.filter(
    (kind): kind is SuperContinuationKind => typeof kind === "string",
  );
}

/**
 * The band is the visible TAIL of the option printed last on the previous
 * page: "option-text" was declared and no further whole option was. Any other
 * combination (e.g. ["more-options", "solution-text"]) follows ordinary
 * content placement, so one band can deliver options and working together.
 */
function continuationHasOptionTail(block: ContentBlock): boolean {
  const kinds = block.continuationKinds ?? [];
  return kinds.includes("option-text") && !kinds.includes("more-options");
}

/**
 * Reads an entity's printed options as a list. Pages cached before options
 * were a list â€” and hand-built fixtures â€” still carry a letter-keyed object;
 * its key becomes the entry's printed marker, so the same rule applies.
 */
function optionListOf(rawOptions: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(rawOptions)) {
    return rawOptions.filter(
      (option): option is Record<string, unknown> =>
        !!option && typeof option === "object" && !Array.isArray(option),
    );
  }
  if (!rawOptions || typeof rawOptions !== "object") return [];
  return Object.entries(rawOptions as Record<string, unknown>)
    .filter(([, option]) => option != null)
    .map(([key, option]) => {
      if (!option || typeof option !== "object" || Array.isArray(option)) {
        return { label: key, text: typeof option === "string" ? option : undefined };
      }
      const record = option as Record<string, unknown>;
      return { ...record, label: record.label ?? key };
    });
}

/**
 * A page entity's printed options, keyed by the slot the shared positional
 * rule assigns (partial-schemas.optionSlotIndexes): a printed marker wins its
 * own slot, everything else fills the lowest free one in printed order. An
 * option beyond the fourth has no persisted slot, so it is not placed here â€”
 * flagOptionOverflow puts it in front of a reviewer instead.
 */
function optionEntriesBySlot(
  rawOptions: unknown,
): Array<{ key: OptionKey; option: OptionContent }> {
  const list = optionListOf(rawOptions);
  const slots = optionSlotIndexes(
    list.map((option) => ({
      label: typeof option.label === "string" ? option.label : null,
    })),
  );
  const placed: Array<{ key: OptionKey; option: OptionContent }> = [];
  list.forEach((option, index) => {
    const slot = slots[index];
    if (slot < 0 || slot >= OPTION_SLOTS.length) return;
    placed.push({ key: OPTION_SLOTS[slot], option: option as OptionContent });
  });
  return placed;
}

/** Fifth+ printed options have no slot; surface them for review. */
function flagOptionOverflow(item: Item, entity: SuperEntity): void {
  const total = optionListOf(entity.options).length;
  const overflow = total - optionEntriesBySlot(entity.options).length;
  if (overflow <= 0) return;
  const flag = `option-overflow:${overflow} unplaced option(s)`;
  if (!item.ambiguous.includes(flag)) item.ambiguous.push(flag);
}
/**
 * The page itself marked an option as the answer (a tick, a filled circle).
 * A printed answer key wins when both exist; a disagreement keeps the key and
 * is flagged, because then the page stated two different things.
 */
function noteMarkedCorrectOption(
  item: Item,
  key: OptionKey,
  pageNo: number,
): void {
  if (item.answerKey === undefined) {
    item.answerKey = key;
    item.answerKeySource = "marked";
    return;
  }
  if (item.answerKey === key) {
    if (item.answerKeySource === undefined) item.answerKeySource = "marked";
    return;
  }
  const flag = `answer-key-option-conflict: key ${item.answerKey}, marked option ${key} on page ${pageNo}`;
  if (!item.ambiguous.includes(flag)) item.ambiguous.push(flag);
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

/** Section metadata carried across pages while it stays active. */
interface ActiveSection {
  label: string;
  startPath?: string[];
  /** When set, the section's range ends after this question path. */
  endPath?: string[];
  eachMarks?: number;
}

/**
 * DOMAIN SEGMENT â€” one contiguous, self-contained numbering stream within a
 * file. A single document can hold a content RIFT: several question sets
 * (even from different subjects) printed one after another, each numbering
 * its questions from 1 again. Without a segment boundary, identical printed
 * paths ("1", "1(ii)") from the two sets would merge into one item and
 * cross-attach each other's solutions. Segments are detected ORDERING-BASED
 * during the page walk (see maybeAdvanceDomain) and are part of every
 * cluster key, so each stream stitches strictly within itself.
 */
interface DomainState {
  /** 0-based index of the current segment within the file. */
  seq: number;
  /** Highest arabic top-level value printed so far in the current segment. */
  maxTopValue: number | null;
}

/** Injectable passage-binding heuristics (tests). */
interface PassageHeuristics {
  containsSTEMIndicators(text: string): boolean;
  hasPassageQuestionKeywords(text: string): boolean;
}

export interface BuildInput {
  pages: Array<
    Omit<OcrPageResult, "extractedFigures" | "error"> & {
      parsedData?: StructuredPageParseResult;
    }
  >;
  heuristics?: PassageHeuristics;
  /**
   * File identities (id + printed name). Names let the stitcher recognise a
   * question paper and its solutions paper as one printed pair; without them
   * only content-based pairing is possible.
   */
  files?: PairingFileInput[];
  /**
   * Page crops keyed by pathKey (optional). The crops of PATHLESS boundary
   * fragments arrive keyed under the synthetic "@start"/"@end" slots; once
   * fragments are merged into items with real paths, those crops are
   * re-bound in place to the paired item's path.
   */
  figures?: ExtractedFigure[];
}

/**
 * One collected question-content entity with its resolved identity. Pure
 * data Ã¢â‚¬â€ no merge decisions have been made yet.
 */
interface ContentBlock {
  seq: number;
  fileId: string;
  pageNo: number;
  /** Cluster identity: fileId #domain :: sectionLabel :: canonical pathKey. */
  clusterId: string;
  /** Section-scoped record key (recordKey / rewrite-job id lineage). */
  scopedKey: string;
  /** Domain segment this block belongs to (see DomainState). */
  domainId: number;
  path: string[];
  pathKey: string;
  /** Some ancestor labels were inherited rather than printed. */
  derivedPath: boolean;
  /**
   * Two open anchors disagree about the inherited ancestors. Inheritance
   * itself is the contract's designed stitch; only a real conflict is an
   * ambiguity worth a review flag.
   */
  pathContested: boolean;
  /** Continuation of the previously open item (same cluster guaranteed). */
  isContinuation: boolean;
  /**
   * What the page break cut, IN PRINTED ORDER, for page-top fragments only.
   * `option-text` means the fragment is the tail of ONE already-printed
   * option's sentence (never a new slot); other kinds follow content-derived
   * placement, so one band can deliver options and working together.
   */
  continuationKinds?: SuperContinuationKind[];
  /** Binding suspicion recorded on the item the fragment was merged into. */
  continuationIssue?: string;
  sectionLabel: string;
  sectionEachMarks?: number;
  entity: SuperEntity;
}

/** A bare answer-key row: printed key/value with no solution narrative. */
interface AnswerKeyRow {
  seq: number;
  fileId: string;
  pageNo: number;
  /** Domain segment the row was printed in (see DomainState). */
  domainId: number;
  path?: string[];
  pathKey?: string;
  answerKey?: string;
  answerValue?: string | number;
}

interface PassageChain {
  contentChunks: string[];
  isOpen: boolean;
  startPageNo: number;
  fileId: string;
}

/**
 * One printed question Ã¢â‚¬â€ all blocks of a cluster merged. Identity decisions
 * (folds, dedup) happen on items, never on raw blocks.
 */
interface Item {
  /** Unique cluster key Ã¢â‚¬â€ also recordKey / rewrite-job id lineage. */
  key: string;
  seq: number;
  fileId: string;
  /** Domain segment this item belongs to (see DomainState). */
  domainId: number;
  pageNos: number[];
  path: string[];
  pathKey: string;
  sectionLabel: string;
  sectionEachMarks?: number;

  ownText: string[];
  /** Stage-2 descriptions of the figures localized for this item's blocks. */
  figureDescriptions: string[];
  questionFigures: BoundingBox[];
  options: Partial<Record<OptionKey, { text?: string }>>;
  optionFigures: Partial<Record<OptionKey, BoundingBox>>;
  hasOptions: boolean;

  solutionText: string[];
  solutionFigures: BoundingBox[];
  answerKey?: string;
  /** Which evidence supplied answerKey: a printed key or a marked option. */
  answerKeySource?: "printed" | "marked";
  /** Standalone printed answer value carried by the solution block. */
  solutionAnswerValue?: string | number;

  subject?: string;
  /** Marks printed on the QUESTION block (or inherited via subparts). */
  marks?: number;
  /** Marks printed on the SOLUTION block Ã¢â‚¬â€ top priority. */
  solutionMarks?: number;

  /** True when no figure was found for a requested part (figure_unresolved). */
  figureNotFound: boolean;
  /** Content issues from stage 1, reconciled with stage 2's figure verdict. */
  issues: Set<EntityIssue>;
  /** Sequence of reasons why resolution was not fully confident. */
  ambiguous: string[];
  /**
   * Provenance of DETERMINISTIC folds (printed-path joins). Recorded for
   * debugging only: a decidable fold is never a reason to review a question,
   * so this must never feed `needsReview`.
   */
  folds: string[];
}

/**
 * PATH TREE Ã¢â‚¬â€ every surviving item is attached under its section root by
 * its canonical path chain; parent/child/sibling relations come from this
 * single structure. Ancestor labels never printed as entities become
 * PHANTOM nodes (`item` null).
 */
interface PathNode {
  key: string;
  section: string;
  segments: string[];
  item: Item | null;
  parent: PathNode | null;
  children: Map<string, PathNode>;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function joinText(parts: string[]): string {
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * One `[[FIG:<path>]]` annotation token per figure Ã¢â‚¬â€ the placeholder the
 * standalone rewriter sees instead of actual image data. Multiple figures
 * get ordinal suffixes: `[[FIG:4(ii)]]`, `[[FIG:4(ii):2]]`.
 */
function figureTokens(display: string, count: number): string[] {
  return Array.from({ length: Math.max(0, count) }, (_, index) =>
    count > 1 ? `[[FIG:${display}:${index + 1}]]` : `[[FIG:${display}]]`,
  );
}

/**
 * A bare answer-key TABLE row: only a printed key/value with no solution
 * narrative. An entity that ALSO carries solution text or figures is a
 * solution block (typical "Solutions" section entries printed with their
 * answer key) Ã¢â‚¬â€ it must go through the content-block path. Routing it here
 * would DROP the solution text, because answer rows only carry key/value.
 */
function isAnswerRowEntity(entity: SuperEntity): boolean {
  return (
    !entity.passage &&
    !entity.question &&
    !entity.options?.length &&
    !entity.solution?.text?.trim() &&
    !(entity.solution?.figures && entity.solution.figures.length > 0) &&
    (entity.answerKey !== undefined ||
      entity.solution?.answerValue !== undefined)
  );
}

/** Appends a bounding box unless the exact same box is already listed. */
function pushUniqueBox(list: BoundingBox[], box: BoundingBox): void {
  if (
    list.some(
      (existing) =>
        existing.xMin === box.xMin &&
        existing.yMin === box.yMin &&
        existing.xMax === box.xMax &&
        existing.yMax === box.yMax,
    )
  ) {
    return;
  }
  list.push(box);
}

function isVisibleEntity(entity: SuperEntity): boolean {
  return !!(
    entity.passage ||
    entity.question ||
    entity.solution ||
    entity.options ||
    entity.answerKey !== undefined
  );
}

/** This entity starts NEW question content (vs only options/solution). */
function contributesNewQuestion(entity: SuperEntity): boolean {
  return !!entity.question?.text?.trim();
}

/** Solution-side content an item or block carries. */
function carriesSolution(item: {
  solutionText: string[];
  solutionFigures: BoundingBox[];
}): boolean {
  return item.solutionText.length > 0 || item.solutionFigures.length > 0;
}

function hasQuestionContent(item: Item): boolean {
  return (
    item.ownText.length > 0 ||
    item.questionFigures.length > 0 ||
    Object.keys(item.options).length > 0
  );
}

/**
 * Stage-2 figure description of an entity (the figure-localization stage is
 * the only stage that sees the figure, so its description is the figure's
 * durable record). It travels with the item so the standalone rewriter can
 * reason about the required figure WITHOUT any parent images.
 */
function collectFigureDescriptions(entity: SuperEntity): string[] {
  const out: string[] = [];
  const description = entity.figureDescription?.trim();
  if (description) out.push(description);
  return out;
}

/**
 * Rough re-print check: do the two texts cover (mostly) the same words? A
 * solutions-paper re-print restates the printed stem almost verbatim, while
 * a genuine sub-question's text ("(ii) The past tense of go isÃ¢â‚¬Â¦") shares
 * almost nothing with its instruction-style stem ("Answer any two").
 */
function isReprintOf(candidate: string, printed: string): boolean {
  const wordSetOf = (text: string) =>
    new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 1),
    );
  const candidateWords = wordSetOf(candidate);
  const printedWords = wordSetOf(printed);
  if (!candidateWords.size || !printedWords.size) return false;
  const [small, large] =
    candidateWords.size <= printedWords.size
      ? [candidateWords, printedWords]
      : [printedWords, candidateWords];
  let shared = 0;
  for (const word of small) if (large.has(word)) shared += 1;
  return shared / small.size >= 0.7;
}

function defaultContainsSTEMIndicators(text?: string | null): boolean {
  if (!text) return false;
  return /\$|\\frac|\\sqrt|\\int|\\sum|\\ce\{|\\times|\\approx|\\pm|\\alpha|\\beta|\\theta|\b(dx|dy|dt)\b/i.test(
    text,
  );
}

function defaultHasPassageQuestionKeywords(text?: string | null): boolean {
  if (!text) return false;
  return /\b(according to the passage|in the passage|author('s)? view|author implies|passage suggests|passage mentions|based on the passage|central theme of the passage|tone of the passage)\b/i.test(
    text,
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function resolveEntities(input: BuildInput): StitchResult {
  const heuristics: PassageHeuristics = input.heuristics ?? {
    containsSTEMIndicators: defaultContainsSTEMIndicators,
    hasPassageQuestionKeywords: defaultHasPassageQuestionKeywords,
  };

  const unresolved: UnresolvedEntity[] = [];
  const warnings: string[] = [];
  let unresolvedSeq = 0;

  const nextUnresolvedId = () => `unresolved-${++unresolvedSeq}`;

  // =========================================================================
  // PHASE A Ã¢â‚¬â€ COLLECT
  // =========================================================================

  // Page order: files are processed ONE WHOLE FILE AT A TIME, pages sorted
  // within each file. pageNo restarts per file (question paper pages 1..N,
  // solutions paper pages 1..M), so a global pageNo sort would interleave
  // the two streams and leak one file's active section label into the
  // other's pages. Insertion order of first appearance defines file order
  // (func passes files in document order).
  const fileOrder: string[] = [];
  const pagesByFile = new Map<string, BuildInput["pages"][number][]>();
  for (const page of input.pages) {
    let list = pagesByFile.get(page.fileId);
    if (!list) {
      list = [];
      pagesByFile.set(page.fileId, list);
      fileOrder.push(page.fileId);
    }
    list.push(page);
  }
  const pages = fileOrder.flatMap((fileId) =>
    (pagesByFile.get(fileId) ?? []).sort(
      (a, b) => (a.pageNo ?? Infinity) - (b.pageNo ?? Infinity),
    ),
  );

  const blocks: ContentBlock[] = [];
  const answerRows: AnswerKeyRow[] = [];
  const passages: PassageChain[] = [];
  /**
   * Crops of PATHLESS boundary fragments arrive keyed under the synthetic
   * "@start"/"@end" slots. When such a fragment binds to an item, its
   * page's slot-keyed crops are re-bound to the item's real path.
   */
  const figureRebinds: Array<{
    syntheticKey: string;
    fileId: string;
    pageNo: number;
    targetPathKey: string;
    domainId: number;
  }> = [];

  // Walk state carried across pages.
  let activeSection: ActiveSection | null = null;
  /**
   * A section that names its startPath but has not been reached by the walk
   * yet: questions printed before its start keep the previous section.
   */
  let pendingSection: ActiveSection | null = null;
  let numberingContext: string[] = [];
  /** The item the last processed page left open (its endState), if any. */
  let openItem: { clusterId: string; path: string[] } | null = null;
  /**
   * Did the PREVIOUS page (same file) report that it stopped mid-content?
   * A page-top continuation claims to continue that page, so a `false` here
   * contradicts the claim: the fragment is then bound only when its content
   * cannot belong to a new question, and the item is flagged for review.
   */
  let previousPageBottomCut = false;
  let seq = 0;
  /** Per-page scratch: cluster id / path of the last content block. */
  let lastBlockClusterId: string | null = null;
  let lastBlockPath: string[] | null = null;
  /** Page number of the page currently being walked (for helper warnings). */
  let walkPageNo: number | null = null;
  /**
   * Domain segmentation (content-rift handling): each file starts at
   * segment 0; the segment advances only on an ORDERING regression â€” a new
   * top-level arabic question number SMALLER than the highest one printed
   * so far in the current segment, outside any continuation and without a
   * fresh section activation to legitimize the restart. Identical printed
   * paths from two numbering streams therefore land in different clusters.
   */
  const domain: DomainState = { seq: 0, maxTopValue: null };
  /** The fileId of the previous page â€” files reset ALL walk state. */
  let lastFileId: string | null = null;
  /** True when a fresh (non-continuing) section activated on this page. */
  let freshSectionThisPage = false;

  for (const page of pages) {
    if (
      page.status !== "completed" ||
      page.isRelevant === false ||
      !page.parsedData
    ) {
      if (page.isRelevant !== false && page.status === "completed") {
        warnings.push(
          `Page ${page.pageNo}: completed but has no parsed data; skipped.`,
        );
      }
      continue;
    }

    const parsed = page.parsedData;
    // New page-boundary contract: the top continuation is the page's FIRST
    // entity â€” pathless when the printer did not repeat the label. A labelled
    // continuation is an ordinary entity with its printed path, so only the
    // pathless case is paired positionally with the open item.
    const pageEntities = parsed.entities ?? [];
    // Contract: unlabelled page-top continuation content is a FRAGMENT on the
    // boundary (`top.continuation`), never an entity â€” its path was printed on
    // the previous page.
    const topFragment = parsed.boundary.top.continuation ?? null;
    // Local view in the shape this walk already used; nothing downstream of
    // the boundary read changes.
    const startState = {
      refPath: topFragment
        ? null
        : (parsed.boundary.top.firstLabelPath ?? null),
      obj: topFragment as unknown as object | null,
    };
    const endState = { refPath: parsed.boundary.bottom.lastLabelPath ?? null };
    const startsOpen = topFragment != null;

    // File boundary: pageNo restarts per file and files are self-contained
    // papers â€” every piece of walk state (open continuation, active
    // section, numbering context, domain segments) resets here.
    if (page.fileId !== lastFileId) {
      if (lastFileId !== null) {
        activeSection = null;
        pendingSection = null;
        numberingContext = [];
        openItem = null;
        previousPageBottomCut = false;
        domain.seq = 0;
        domain.maxTopValue = null;
      }
      lastFileId = page.fileId;
    }
    freshSectionThisPage = false;
    walkPageNo = page.pageNo;
    // Alias that defeats TS narrowing: openItem is reassigned at the page
    // boundary below, and closures above read it across iterations.
    const openRecord = openItem as { clusterId: string; path: string[] } | null;

    // -- Section tracking ---------------------------------------------------
    // continuesPathFromPrevious declares "these questions continue the range
    // of the PREVIOUS section (across pages)" Ã¢â‚¬â€ the active section survives.
    // Any other section starts fresh: numbering restarts unless the page
    // itself opened mid-item.
    for (const section of parsed.sections ?? []) {
      if (section.continuesPathFromPrevious === true) {
        if (activeSection) {
          if (section.eachMarks !== undefined) {
            activeSection.eachMarks = section.eachMarks;
          }
          if (section.endPath !== undefined) {
            activeSection.endPath = section.endPath;
          }
        } else {
          warnings.push(
            `Page ${page.pageNo}: section ${section.label} declares continuesPathFromPrevious but no prior section is active; treating it as a new section.`,
          );
          activeSection = { ...section };
        }
        continue;
      }

      if (section.startPath?.length) {
        // The section NAMES the question it starts at. It governs only from
        // that question onward: questions printed earlier on this page (e.g.
        // 56-59 while the section begins at 60) keep the previous section's
        // label and marks. Activation is deferred until the walk reaches
        // startPath â€” see promoteSectionForPath.
        pendingSection = { ...section };
        continue;
      }

      if (activeSection && startsOpen && numberingContext.length > 0) {
        warnings.push(
          `Page ${page.pageNo}: section ${section.label} started while a continuation was open; path inheritance may be ambiguous.`,
        );
      }
      activeSection = { ...section };
      if (!startsOpen) {
        // A fresh section restarts printed numbering (1.a, 1.b from scratch).
        numberingContext = [];
      }
      // A fresh section legitimately restarts numbering â€” it must never be
      // read as a content rift.
      freshSectionThisPage = true;
    }

    const entities = parsed.entities ?? [];
    lastBlockClusterId = null;
    lastBlockPath = null;

    const collectContent = (
      entity: SuperEntity,
      resolvedPath: string[],
      derived: boolean,
      contestedInheritance: boolean,
      isContinuation: boolean,
      clusterIdOverride?: string,
      continuationKinds?: SuperContinuationKind[],
      continuationIssue?: string,
    ) => {
      // Close the active section once the walk advances past its end path
      // (same label kind, greater value) Ã¢â‚¬â€ later questions no longer inherit
      // the section's eachMarks.
      expireSectionForPath(resolvedPath);
      // Activate a deferred section once the walk reaches its startPath Ã¢â‚¬â€
      // questions printed before the section's start keep the previous
      // section's label and marks. Its activation also legitimizes a
      // numbering restart, so it must run BEFORE rift detection.
      promoteSectionForPath(resolvedPath);

      // Ordering-based rift detection, then the cluster key. Fragments
      // merged into an open item (clusterIdOverride) never advance the
      // domain â€” they belong to the stream their item was opened in.
      if (!clusterIdOverride) {
        maybeAdvanceDomain(resolvedPath, derived, isContinuation);
      }

      const pathKey_ = pathKey(resolvedPath);
      const sectionLabel = activeSection?.label ?? "";
      const clusterId =
        clusterIdOverride ??
        `${page.fileId}#d${domain.seq}::${sectionLabel}::${pathKey_}`;

      // A page prints only the visible tail of a chain; stage 2 keyed that
      // page's crops by the tail too. Record the tail -> full-path rebind so
      // the crops follow the question after inheritance (e.g. ["ii"] on a
      // page that prints "28(VI)(ii)" -> ["28","vi","ii"]).
      if (derived && entity.path?.length) {
        const printedKey = pathKey(entity.path);
        if (printedKey !== pathKey_) {
          figureRebinds.push({
            syntheticKey: printedKey,
            fileId: page.fileId,
            pageNo: page.pageNo,
            targetPathKey: pathKey_,
            domainId: domain.seq,
          });
        }
      }

      blocks.push({
        seq: seq++,
        fileId: page.fileId,
        pageNo: page.pageNo,
        clusterId,
        scopedKey: `d${domain.seq}|${sectionLabel}|${pathKey_}`,
        domainId: domain.seq,
        path: resolvedPath,
        pathKey: pathKey_,
        derivedPath: derived,
        pathContested: contestedInheritance,
        isContinuation,
        continuationKinds,
        continuationIssue,
        sectionLabel,
        sectionEachMarks: activeSection?.eachMarks,
        entity,
      });
      // Per-block numbering context: the NEXT suffix on this page (or a
      // later page) inherits from the most recently printed chain, not just
      // from the previous page's last block â€” "[28, i]" followed by "(ii)"
      // on the same page must resolve to ["28", "ii"].
      numberingContext = resolvedPath;
      lastBlockClusterId = clusterId;
      lastBlockPath = resolvedPath;
    };

    const collectAnswerRow = (
      entity: SuperEntity,
      printedPath: string[] | null | undefined,
    ) => {
      let rowPath: string[] | undefined = printedPath ?? undefined;
      if (rowPath) {
        const extended = resolveIncompletePath(rowPath);
        if (extended && extended.length > rowPath.length) {
          rowPath = extended;
        }
      }
      answerRows.push({
        seq: seq++,
        fileId: page.fileId,
        pageNo: page.pageNo,
        domainId: domain.seq,
        path: rowPath && rowPath.length ? rowPath : undefined,
        pathKey: rowPath && rowPath.length ? pathKey(rowPath) : undefined,
        answerKey: entity.answerKey,
        answerValue: entity.solution?.answerValue,
      });
    };

    // ---- 1. startState: page TOP ------------------------------------------
    // Either continuation text (refPath null + obj fragment) continuing the
    // item the previous page left open, or a path reference (refPath set +
    // obj null) to the first labelled entity printed on this page Ã¢â‚¬â€ which is
    // already present in `entities`, so nothing further to do here.
    const startFragment = startState.obj;
    if (startFragment) {
      const fragmentEntity = startFragment as SuperEntity;
      // What the break cut (stage 1's own statement â€” one or more kinds in
      // printed order), and whether the previous page agreed it was cut at all.
      const continuationKinds = toContinuationKinds(
        (fragmentEntity as SuperFragment).continues,
      );
      const cutBefore = previousPageBottomCut;
      /** The fragment starts this item's stem â€” it can add a stem nobody cut. */
      const addsStem = Boolean(fragmentEntity.question?.text?.trim());
      if (fragmentEntity.passage) {
        // Passage continuation across a page break: the fragment channel is
        // the only sanctioned way a passage continues, so append to the most
        // recent passage chain (or start one when the anchor is missing).
        const previous = passages[passages.length - 1];
        if (previous) {
          previous.contentChunks.push(fragmentEntity.passage.text);
        } else {
          passages.push({
            contentChunks: [fragmentEntity.passage.text],
            isOpen: false,
            startPageNo: page.pageNo,
            fileId: page.fileId,
          });
        }
      } else if (isAnswerRowEntity(fragmentEntity)) {
        collectAnswerRow(fragmentEntity, startState.refPath);
      } else if (
        fragmentEntity.question ||
        fragmentEntity.solution ||
        fragmentEntity.options
      ) {
        // A printed label is IDENTITY: content that prints "(ii)" opens its
        // own item, so it is never the tail of the previous one. This net
        // catches pages cached before the normalizer promoted such content.
        const leading = splitLeadingPrintedLabel(
          fragmentEntity.question?.text ?? fragmentEntity.solution?.text ?? "",
        );
        // Positional pairing with the item the previous page left open.
        // refPath is always null alongside obj (the fragment's label is not
        // re-printed at the top), so the open item is the only anchor.
        if (leading) {
          pushUnresolvedRawEntity(fragmentEntity, page, [
            "labelled-content-in-continuation",
          ]);
        } else if (!openRecord) {
          pushUnresolvedRawEntity(fragmentEntity, page, ["unlabeled-fragment"]);
        } else if (!cutBefore && addsStem) {
          // Nothing was cut on the previous page, yet this fragment starts a
          // QUESTION STEM: it cannot be the remainder of a complete question.
          // It is a new question whose label was lost, so gluing it onto the
          // previous item would invent a question AND corrupt a real one.
          // The resolver gets it with the surrounding context instead.
          pushUnresolvedRawEntity(fragmentEntity, page, [
            "continuation-without-cut",
          ]);
        } else {
          // Content that cannot open a new question (solution text, an option
          // tail, options, an answer key) still belongs to the open item; when
          // the previous page disagreed about the cut, the join is flagged so
          // a human sees it instead of trusting it silently.
          collectContent(
            fragmentEntity,
            openRecord.path,
            false,
            false,
            true,
            openRecord.clusterId,
            continuationKinds,
            cutBefore
              ? undefined
              : `continuation-without-cut:page ${page.pageNo}`,
          );
          // Pathless fragment: its crops sit under the "@start" slot.
          figureRebinds.push({
            syntheticKey: pathKey([START_FRAGMENT_SLOT]),
            fileId: page.fileId,
            pageNo: page.pageNo,
            targetPathKey: pathKey(openRecord.path),
            domainId: domain.seq,
          });
        }
      }
    }

    // ---- 2. Full entities printed on this page ----------------------------
    entities.forEach((entity) => {
      // Unlabelled continuation content is never in `entities` (it lives on
      // the boundary), so every entity here is printed on this page.
      if (!isVisibleEntity(entity)) return;

      // -- Passages ---------------------------------------------------------
      if (entity.passage) {
        // A passage entity always starts a fresh chain: passage continuation
        // across page breaks travels through startState fragments, not
        // entities.
        passages.push({
          contentChunks: [entity.passage.text],
          isOpen: false,
          startPageNo: page.pageNo,
          fileId: page.fileId,
        });
        return;
      }

      // -- Bare answer-key rows ---------------------------------------------
      if (isAnswerRowEntity(entity)) {
        collectAnswerRow(entity, entity.path);
        return;
      }

      // -- Question content ---------------------------------------------------
      if (!(entity.question || entity.solution || entity.options)) return;

      // Degraded: a PATHLESS entity. The sanctioned pathless channel is
      // startState/endState; when the model ignores it, a pathless entity
      // belongs to the item the previous page left open, otherwise it is
      // an orphan fragment.
      if (!entity.path || entity.path.length === 0) {
        if (openRecord) {
          collectContent(entity, openRecord.path, false, false, true, openRecord.clusterId);
          return;
        }
        pushUnresolvedRawEntity(entity, page, ["unlabeled-fragment"]);
        return;
      }

      // Inheritance is STRUCTURAL: when the printed chain is plausibly a
      // suffix of the in-progress hierarchy, the full chain is reconstructed.
      // Only extensions that genuinely ADD ancestor levels count as derived.
      let resolvedPath: string[] = entity.path;
      let derived = false;
      let contestedInheritance = false;
      const inherited = resolveInheritance(entity.path);
      if (inherited.path && inherited.path.length > resolvedPath.length) {
        resolvedPath = inherited.path;
        derived = true;
        contestedInheritance = inherited.contested;
      }

      // Re-printed continuation: an entity whose path matches the item the
      // previous page left open is that item's continuation (graceful
      // degradation when the model reports boundary content as an entity).
      if (openRecord && pathKey(resolvedPath) === pathKey(openRecord.path)) {
        collectContent(entity, resolvedPath, derived, contestedInheritance, true);
        return;
      }

      collectContent(entity, resolvedPath, derived, contestedInheritance, false);
    });

    // ---- 3. Page boundary bookkeeping -------------------------------------
    // endState is a pure pointer: the printed path of the page's last entity
    // (never null in the contract; null only on noise/empty pages). It carries
    // no content Ã¢â‚¬â€ the bottom entity's content, complete or cut mid-way, is
    // already in `entities` under its printed path. The next page's startState
    // decides whether that item is actually continued.
    if (lastBlockPath) {
      openItem = {
        clusterId: lastBlockClusterId!,
        path: lastBlockPath,
      };
      numberingContext = lastBlockPath;
    } else if (endState.refPath?.length) {
      openItem = {
        clusterId: `${page.fileId}#d${domain.seq}::${activeSection?.label ?? ""
          }::${pathKey(endState.refPath)}`,
        path: endState.refPath,
      };
    } else {
      openItem = null;
    }

    // Evidence for the NEXT page's continuation binding. Read from the past
    // page's own boundary (not from `openItem`, which also falls back to the
    // printed last label when no content block was seen).
    previousPageBottomCut = parsed.boundary.bottom.lastPieceCutOff === true;
  }

  if (pendingSection) {
    warnings.push(
      `Section ${pendingSection.label} declares startPath ${JSON.stringify(
        pendingSection.startPath,
      )} but no question reached it; its marks were not applied.`,
    );
  }

  // =========================================================================
  // PHASE B Ã¢â‚¬â€ CLUSTER blocks into items
  // =========================================================================

  const itemsByClusterId = new Map<string, Item>();
  const items: Item[] = [];

  function itemFromBlock(block: ContentBlock): Item {
    const entity = block.entity;
    const item: Item = {
      key: block.clusterId,
      seq: block.seq,
      fileId: block.fileId,
      domainId: block.domainId,
      pageNos: [block.pageNo],
      path: [...block.path],
      pathKey: block.pathKey,
      sectionLabel: block.sectionLabel,
      sectionEachMarks: block.sectionEachMarks,
      ownText: entity.question?.text ? [entity.question.text] : [],
      figureDescriptions: collectFigureDescriptions(entity),
      questionFigures: entity.question?.figures
        ? [...entity.question.figures]
        : [],
      options: {},
      optionFigures: {},
      hasOptions: !!entity.options,
      solutionText: entity.solution?.text ? [entity.solution.text] : [],
      solutionFigures: entity.solution?.figures
        ? [...entity.solution.figures]
        : [],
      answerKey: entity.answerKey,
      answerKeySource: entity.answerKey !== undefined ? "printed" : undefined,
      solutionAnswerValue: entity.solution?.answerValue,
      subject: entity.question?.subject,
      marks: entity.question?.marks,
      solutionMarks: entity.solution?.marks,
      figureNotFound: entity.figureNotFound === true,
      issues: new Set(entity.issues ?? []),
      // Inheriting printed ancestors from the open chain is the contract's
      // designed stitch, so it is recorded as provenance. Only an inheritance
      // that two open anchors reconstruct DIFFERENTLY is an ambiguity.
      ambiguous: [
        ...(block.derivedPath && block.pathContested
          ? [`path-inherited:ancestors from page ${block.pageNo}`]
          : []),
        ...(block.continuationIssue ? [block.continuationIssue] : []),
      ],
      folds: block.derivedPath
        ? [`path-inherited:ancestors from page ${block.pageNo}`]
        : [],
    };
    for (const { key, option } of optionEntriesBySlot(entity.options)) {
      item.options[key] = { text: option.text ?? undefined };
      if (option.figure) {
        item.optionFigures[key] = option.figure;
      }
      if (option.isCorrect === true) {
        noteMarkedCorrectOption(item, key, block.pageNo);
      }
    }
    flagOptionOverflow(item, entity);
    itemsByClusterId.set(item.key, item);
    items.push(item);
    return item;
  }

  /** Appends one block's content into its item (arrival order). */
  function appendBlock(item: Item, block: ContentBlock): void {
    const entity = block.entity;
    if (!item.pageNos.includes(block.pageNo)) item.pageNos.push(block.pageNo);

    if (entity.question?.text) item.ownText.push(entity.question.text);
    if (entity.question?.figures?.length) {
      for (const box of entity.question.figures) pushUniqueBox(item.questionFigures, box);
    }
    if (entity.solution?.text) item.solutionText.push(entity.solution.text);
    if (entity.solution?.figures?.length) {
      for (const box of entity.solution.figures) pushUniqueBox(item.solutionFigures, box);
    }
    if (entity.options) {
      flagOptionOverflow(item, entity);
      // A CONTINUATION block's options are printed AFTER the ones already
      // merged into the item, so its positional letters can collide with
      // occupied slots ("(a)" on this page while A..C are already there).
      // Those options move to the next free slot in printed order instead of
      // being appended to an existing option's text. A continuation that
      // prints its own letter ("(d)") lands in that slot when it is free.
      const taken = new Set<OptionKey>(
        OPTION_KEYS.filter((key) => item.options[key] !== undefined),
      );
      const lastOccupied = (): OptionKey | undefined =>
        [...OPTION_KEYS].reverse().find((key) => item.options[key] !== undefined);
      const appendText = (key: OptionKey, text: string | undefined): void => {
        if (!text) return;
        const existing = item.options[key];
        item.options[key] = {
          text: existing?.text ? `${existing.text} ${text}`.trim() : text,
        };
      };

      // The page broke INSIDE one option's sentence: the fragment is the tail
      // of the option printed last on the previous page, never a new slot.
      // Adding it as a slot would overwrite a printed option or invent one.
      if (block.isContinuation && continuationHasOptionTail(block)) {
        const tailKey = lastOccupied();
        if (tailKey) {
          appendText(
            tailKey,
            optionListOf(entity.options)
              .map((option) => option.text)
              .filter(Boolean)
              .join(" "),
          );
          const tailFigure = optionListOf(entity.options)
            .map((option) => option.figure)
            .find(Boolean) as OptionContent["figure"] | undefined;
          if (tailFigure && !item.optionFigures[tailKey]) {
            item.optionFigures[tailKey] = tailFigure;
          }
          item.hasOptions = true;
        }
      }

      const skipTailOnly =
        block.isContinuation &&
        continuationHasOptionTail(block) &&
        lastOccupied() !== undefined;

      const printedKeys = new Set(
        optionEntriesBySlot(entity.options).map((entry) => entry.key),
      );
      for (const { key: optionKey, option } of optionEntriesBySlot(
        entity.options,
      )) {
        if (skipTailOnly) break;
        let targetKey: OptionKey = optionKey;
        if (block.isContinuation && taken.has(optionKey)) {
          const free = OPTION_KEYS.find(
            (key) => !taken.has(key) && !printedKeys.has(key),
          );
          if (!free) {
            // All four slots are printed and this block still carries option
            // text. A fifth option does not exist, so the text can only be the
            // tail of the last one â€” appending it keeps the words that would
            // otherwise be silently dropped.
            const fallbackKey = lastOccupied();
            if (fallbackKey) {
              appendText(fallbackKey, option.text);
              warnings.push(
                `Page ${block.pageNo}: continuation option text overflowed four slots; appended to option ${fallbackKey}.`,
              );
            }
            taken.add(fallbackKey ?? optionKey);
            continue;
          }
          targetKey = free;
          // A continuation that re-prints an already-taken marker is the
          // signature of a DIFFERENT question glued to this one, not of a
          // further option. The content is kept, but the join is reviewable.
          if (item.options[optionKey] !== undefined) {
            const issue = `continuation-option-collision:${optionKey} from page ${block.pageNo}`;
            if (!item.ambiguous.includes(issue)) item.ambiguous.push(issue);
          }
        }
        taken.add(targetKey);
        const existing = item.options[targetKey];
        item.options[targetKey] = {
          text:
            option.text !== undefined
              ? existing?.text
                ? `${existing.text} ${option.text}`.trim()
                : option.text
              : existing?.text,
        };
        if (option.figure && !item.optionFigures[targetKey]) {
          item.optionFigures[targetKey] = option.figure;
        }
        if (option.isCorrect === true) {
          noteMarkedCorrectOption(item, targetKey, block.pageNo);
        }
      }
      item.hasOptions = true;
    }
    if (
      block.continuationIssue &&
      !item.ambiguous.includes(block.continuationIssue)
    ) {
      item.ambiguous.push(block.continuationIssue);
    }
    if (entity.answerKey !== undefined) {
      // A printed answer key is the strongest evidence: it overrides a mark
      // the page made on an option, because a tick can belong to another
      // question printed beside this one.
      if (item.answerKey === undefined) {
        item.answerKey = entity.answerKey;
        item.answerKeySource = "printed";
      } else if (item.answerKeySource !== "printed") {
        if (item.answerKey !== entity.answerKey) {
          const conflict =
            "answer-key-option-conflict: key " +
            entity.answerKey +
            ", marked option " +
            item.answerKey +
            " on page " +
            block.pageNo;
          if (!item.ambiguous.includes(conflict)) {
            item.ambiguous.push(conflict);
          }
        }
        item.answerKey = entity.answerKey;
        item.answerKeySource = "printed";
      }
    }
    if (
      entity.solution?.answerValue !== undefined &&
      item.solutionAnswerValue === undefined
    ) {
      item.solutionAnswerValue = entity.solution.answerValue;
    }
    if (entity.question?.marks !== undefined && item.marks === undefined) {
      item.marks = entity.question.marks;
    }
    if (
      entity.solution?.marks !== undefined &&
      item.solutionMarks === undefined
    ) {
      item.solutionMarks = entity.solution.marks;
    }
    if (entity.question?.subject && !item.subject) {
      item.subject = entity.question.subject;
    }
    // The strongest (true) evidence wins for figure resolution.
    if (entity.figureNotFound === true) item.figureNotFound = true;
    for (const issue of entity.issues ?? []) item.issues.add(issue);
    for (const description of collectFigureDescriptions(entity)) {
      if (!item.figureDescriptions.includes(description)) {
        item.figureDescriptions.push(description);
      }
    }
  }

  for (const block of blocks) {
    const existing = itemsByClusterId.get(block.clusterId);
    if (!existing) {
      itemFromBlock(block);
      continue;
    }
    // Re-used path with genuinely NEW question text outside a continuation
    // is suspicious Ã¢â‚¬â€ flag it, never fabricate. Solution/options-only
    // re-prints are legitimate attachments (Solutions section).
    if (
      contributesNewQuestion(block.entity) &&
      !block.isContinuation &&
      existing.ownText.length > 0
    ) {
      existing.ambiguous.push(
        `duplicate-path:${formatPathDisplay(block.path)} merged on page ${block.pageNo}`,
      );
    }
    appendBlock(existing, block);
  }

  // =========================================================================
  // RECONCILE Ã¢â‚¬â€ fold items that refer to the same printed question.
  // Decidable only now that every page has been seen.
  // =========================================================================

  // ---- 0. Question paper <-> solutions paper (DETERMINISTIC).
  //
  // A solutions paper re-prints each stem in its own wording, so identity
  // between the two files can NEVER depend on text similarity: the printed
  // path is the join. Once the files are paired, a solution entry with path
  // ["42"] belongs to question ["42"] of the paired paper -- unconditionally.
  // This runs BEFORE every heuristic below, so those heuristics only ever see
  // what is left over (same-file attachments and true orphans).
  const pairingFiles: PairingFileInput[] =
    input.files && input.files.length > 0
      ? input.files
      : [...new Set(items.map((item) => item.fileId))].map((fileId) => ({
        fileId,
      }));

  const pairing = pairQuestionAndSolutionFiles(pairingFiles, [
    ...items.map((item) => ({
      fileId: item.fileId,
      pathKey: item.pathKey,
      hasOptions: item.hasOptions,
      hasQuestionText: item.ownText.length > 0,
      // Evidence for breaking a pairing tie (never the join itself): a
      // solutions paper that re-prints a stem belongs to the paper whose stem
      // it re-prints.
      questionText: joinText(item.ownText),
      hasSolutionText: item.solutionText.length > 0,
    })),
    // Bare answer rows are pairing evidence too. A solutions paper that prints
    // ONLY a key strip ("48.(c) 49.(d) ...") has no content items at all, so
    // without them its file looks empty and is never paired â€” and every key it
    // prints is then discarded for lack of an owner.
    ...answerRows
      .filter((row): row is AnswerKeyRow & { pathKey: string } => !!row.pathKey)
      .map((row) => ({
        fileId: row.fileId,
        pathKey: row.pathKey,
        hasOptions: false,
        hasQuestionText: false,
        hasSolutionText: false,
      })),
  ]);
  for (const pairingWarning of pairing.warnings) warnings.push(pairingWarning);

  // Pairing is one-to-one, but a solutions paper is printed on its own page
  // grid and can legitimately span TWO question files (the question paper was
  // uploaded as several images and its worked solutions as another set). One
  // solutions page then covers the tail of one question file and the head of
  // the next, scores a tie against both and is paired with NEITHER â€” every
  // solution on it used to be dropped. The printed path is still the identity,
  // but ONE shared label is not proof: two unrelated papers can both print
  // "19". A page may reach another question file only when SEVERAL of its
  // entries land in that file â€” that is what makes it that paper's working.
  const solutionFileIds = new Set(pairing.solutionFileIds);
  /** Solutions files left unpaired on purpose (a tie no evidence could break). */
  const refusedSolutionFileIds = new Set(
    pairing.refused.map((entry) => entry.solutionFileId),
  );
  /**
   * Printed paths of the same solutions page, other than the entry being
   * attached, that the target question file also prints as questions. A single
   * shared label can be coincidence; this is the corroboration threshold.
   */
  const MIN_CROSS_FILE_SIBLING_PATHS = 2;
  /** Folds explicitly allowed to cross a file boundary: `<sourceKey>\0<fileId>`. */
  const crossFileFoldAllow = new Set<string>();
  /** Per-path figure scopes: `fileId::pathKey` â†’ owning question file. */
  const crossFilePathScopes: Record<string, string> = {};
  /**
   * IMMUTABLE evidence snapshot. Folding a solutions entry REMOVES it from
   * `items`, so counting corroboration on the live list would make the last
   * paths of a page look uncorroborated almost immediately.
   */
  const evidenceItems = items.map((item) => ({
    fileId: item.fileId,
    pathKey: item.pathKey,
    pageNos: [...item.pageNos],
    isQuestion: hasQuestionContent(item),
  }));

  /**
   * The one question a bare solutions entry can attach to, across files, or
   * null. Only a solutions-paper entry (no options, carries an answer or
   * working) may use this: a question paper's own rows are never moved by it.
   */
  function uniqueCrossFileOwner(item: Item): Item | null {
    if (item.hasOptions) return null;
    if (!solutionFileIds.has(item.fileId)) return null;
    const carriesSolutionBody =
      item.solutionText.length > 0 ||
      item.solutionAnswerValue !== undefined ||
      item.answerKey !== undefined;
    if (!carriesSolutionBody) return null;
    const matches = items.filter(
      (candidate) =>
        candidate !== item &&
        candidate.fileId !== item.fileId &&
        candidate.pathKey === item.pathKey &&
        hasQuestionContent(candidate),
    );
    if (matches.length === 0) return null;
    // Two question papers printing the same label are two different tests:
    // attaching across them would stamp one paper's working onto the other.
    if (new Set(matches.map((candidate) => candidate.fileId)).size !== 1) {
      return null;
    }
    const targetFileId = matches[0].fileId;
    const target =
      matches.length === 1
        ? matches[0]
        : (() => {
          const sameSection = matches.filter(
            (candidate) => candidate.sectionLabel === item.sectionLabel,
          );
          return sameSection.length === 1 ? sameSection[0] : null;
        })();
    if (!target) return null;
    if (
      siblingPathsInQuestionFile(item, targetFileId).size <
      MIN_CROSS_FILE_SIBLING_PATHS
    ) {
      return null;
    }
    return target;
  }

  /**
   * Printed paths on the SAME SOLUTIONS PAGE (same file, overlapping page) that
   * the question file prints as questions. This is the evidence that the page
   * is that paper's worked solutions rather than a look-alike numbering of a
   * different paper: one shared label proves nothing, a run of them does.
   */
  function siblingPathsInQuestionFile(
    item: Item,
    questionFileId: string,
  ): Set<string> {
    const questionKeys = new Set(
      evidenceItems
        .filter(
          (candidate) =>
            candidate.fileId === questionFileId && candidate.isQuestion,
        )
        .map((candidate) => candidate.pathKey),
    );
    const corroborating = new Set<string>();
    for (const other of evidenceItems) {
      if (other.fileId !== item.fileId) continue;
      if (other.pathKey === item.pathKey) continue;
      if (!other.pageNos.some((pageNo) => item.pageNos.includes(pageNo))) {
        continue;
      }
      if (questionKeys.has(other.pathKey)) corroborating.add(other.pathKey);
    }
    return corroborating;
  }

  /** Folds a solutions entry into a question printed in ANOTHER file. */
  function foldAcrossFiles(target: Item, source: Item): void {
    crossFileFoldAllow.add(`${source.key}\u0000${target.fileId}`);
    crossFilePathScopes[`${source.fileId}::${source.pathKey}`] = target.fileId;
    foldItem(target, source, "cross-file-unique-path");
  }

  for (const item of [...items]) {
    const questionFileId = pairing.bySolutionFile.get(item.fileId);
    if (!questionFileId) continue;

    const targets = items.filter(
      (candidate) =>
        candidate !== item &&
        candidate.fileId === questionFileId &&
        candidate.pathKey === item.pathKey &&
        hasQuestionContent(candidate),
    );

    if (targets.length === 0) {
      // Solutions papers print "21(a)": the trailing letter is the ANSWER KEY
      // read as a path segment. Only when the exact path is absent from the
      // paired paper (so no real sub-question can be meant) do we strip it and
      // attach to the stem, recording the letter as the correct option.
      const strippedKey = stripAnswerKeySuffix(item.pathKey);
      const answerKey = answerKeyFromPathSuffix(item.pathKey);
      if (strippedKey && answerKey) {
        const stemTargets = items.filter(
          (candidate) =>
            candidate !== item &&
            candidate.fileId === questionFileId &&
            candidate.pathKey === strippedKey &&
            hasQuestionContent(candidate),
        );
        if (stemTargets.length === 1) {
          const target = stemTargets[0];
          if (target.answerKey === undefined) target.answerKey = answerKey;
          foldItem(target, item, "paired-file-answer-suffix");
          continue;
        }
      }
      // A solutions page that spans two question files (one-to-one pairing
      // picked the wrong side, or its paths are split across the boundary):
      // the printed path still names exactly one question elsewhere.
      const elsewhere = uniqueCrossFileOwner(item);
      if (elsewhere) {
        foldAcrossFiles(elsewhere, item);
        continue;
      }
      // The paired paper never printed this path. A solutions paper is a
      // COMPANION file: its entries annotate questions, they are never new
      // questions of their own. Emitting one here is exactly how a 100-question
      // paper turns into 130 rows. Drop it and say so.
      warnings.push(
        `Solutions entry ${formatPathDisplay(item.path)} has no question in the paired paper; dropped.`,
      );
      removeItem(item);
      continue;
    }

    if (targets.length === 1) {
      foldItem(targets[0], item, "paired-file-path");
      continue;
    }

    // The same printed path exists twice in the question paper (multi-section
    // paper). Prefer the target printed under the same section label; if that
    // still leaves several, hand the block to the resolver rather than guess.
    const sameSection = targets.filter(
      (candidate) => candidate.sectionLabel === item.sectionLabel,
    );
    if (sameSection.length === 1) {
      foldItem(sameSection[0], item, "paired-file-path");
      continue;
    }
    warnings.push(
      `Record ${item.key}: solution ${formatPathDisplay(item.path)} matches ${targets.length} questions in the paired paper; left for the LLM resolver.`,
    );
    pushUnresolvedItem(item, [
      `ambiguous-attachment:${formatPathDisplay(item.path)} matches ${targets.length} questions in the paired paper`,
    ]);
    removeItem(item);
  }

  // ---- 0b. Solutions pages with NO partner at all (the one-to-one pairing
  //         found a tie or no candidate). Their entries are still annotations,
  //         never questions: attach each to the single question printing that
  //         path anywhere in the document, or leave it unresolved and visible.
  for (const item of [...items]) {
    if (!items.includes(item)) continue;
    if (pairing.bySolutionFile.has(item.fileId)) continue;
    const target = uniqueCrossFileOwner(item);
    if (!target) continue;
    foldAcrossFiles(target, item);
  }

  /**
   * Folds `source` into `target`. Everything `source` carried is
   * transferred; the target's identity (path, fileId, section, stem) wins.
   *
   * `trace` labels a deterministic fold for debugging. It is NOT an
   * ambiguity: folding the solutions paper's entry for path ["94"] into the
   * question printed under ["94"] is the normal, fully decidable outcome, so
   * it must not send the question to review. Ambiguity is recorded by the
   * callers that actually guess.
   */
  function foldItem(target: Item, source: Item, trace?: string): void {
    // INVARIANT: a fold never crosses a file boundary, except inside a PAIRED
    // solutions paper -> question paper. Files restart their numbering, so
    // "question 4" of two papers are unrelated: folding them would move one
    // paper's text, options or answer into the other. Refusing is always safer
    // than contaminating; it leaves the source as its own (flagged) row.
    if (
      target.fileId !== source.fileId &&
      pairing.bySolutionFile.get(source.fileId) !== target.fileId &&
      !crossFileFoldAllow.has(`${source.key}\u0000${target.fileId}`)
    ) {
      warnings.push(
        `Refused cross-file fold ${source.key} -> ${target.key}: the files are not a paired question/solutions paper.`,
      );
      return;
    }
    if (trace) target.folds.push(trace);
    if (!target.ownText.length && source.ownText.length) {
      target.ownText.push(...source.ownText);
    } else if (
      source.ownText.length > 0 &&
      source.solutionText.length === 0 &&
      pairing.bySolutionFile.get(source.fileId) === target.fileId
    ) {
      // A paired solutions-paper entry whose working was transcribed into
      // `question.text` (a model misfiling, not a re-print) still has to
      // deliver that working. The target already owns the stem, so the text is
      // appended as SOLUTION prose â€” dropping it would lose the answer
      // narrative entirely, which is the failure mode this fold exists for.
      target.solutionText.push(...source.ownText);
    }
    if (!target.questionFigures.length && source.questionFigures.length) {
      for (const box of source.questionFigures) {
        pushUniqueBox(target.questionFigures, box);
      }
    }
    if (source.solutionText.length) {
      target.solutionText.push(...source.solutionText);
    }
    if (source.solutionFigures.length) {
      for (const box of source.solutionFigures) {
        pushUniqueBox(target.solutionFigures, box);
      }
    }
    for (const optionKey of OPTION_KEYS) {
      const sourceOption = source.options[optionKey];
      if (!sourceOption) continue;
      const existing = target.options[optionKey];
      target.options[optionKey] = {
        text: existing?.text
          ? `${existing.text} ${sourceOption.text ?? ""}`.trim()
          : sourceOption.text,
      };
      if (!target.optionFigures[optionKey] && source.optionFigures[optionKey]) {
        target.optionFigures[optionKey] = source.optionFigures[optionKey]!;
      }
    }
    if (source.hasOptions) target.hasOptions = true;
    if (target.answerKey === undefined && source.answerKey !== undefined) {
      target.answerKey = source.answerKey;
    }
    if (
      target.solutionAnswerValue === undefined &&
      source.solutionAnswerValue !== undefined
    ) {
      target.solutionAnswerValue = source.solutionAnswerValue;
    }
    if (target.marks === undefined && source.marks !== undefined) {
      target.marks = source.marks;
    }
    if (target.solutionMarks === undefined && source.solutionMarks !== undefined) {
      target.solutionMarks = source.solutionMarks;
    }
    if (!target.subject && source.subject) {
      target.subject = source.subject;
    }
    // Strongest (true) evidence wins â€” same rule as block appends.
    if (source.figureNotFound === true) target.figureNotFound = true;
    for (const issue of source.issues) target.issues.add(issue);
    for (const description of source.figureDescriptions) {
      if (!target.figureDescriptions.includes(description)) {
        target.figureDescriptions.push(description);
      }
    }
    for (const pageNo of source.pageNos) {
      if (!target.pageNos.includes(pageNo)) target.pageNos.push(pageNo);
    }
    removeItem(source);
  }

  function removeItem(item: Item): void {
    itemsByClusterId.delete(item.key);
    const idx = items.indexOf(item);
    if (idx !== -1) items.splice(idx, 1);
  }

  // ---- 1. Content-less items fold into the question item with the same
  //         pathKey â€” preference tiers: same file AND same domain segment
  //         (identical printed paths from two numbering streams must never
  //         cross-attach), then same file, then cross-file.
  for (const item of [...items]) {
    if (!items.includes(item)) continue;
    if (hasQuestionContent(item) || !item.path.length) continue;
    // A content-less block may only complete a question printed in ITS OWN
    // file. Another file is a different paper: adopting its stem would
    // fabricate a question that paper never asked. Cross-file attachment is
    // the pairing pass's job, and that pass ran first.
    const sameFileInOwnFile = items.filter(
      (r) =>
        r !== item &&
        r.fileId === item.fileId &&
        hasQuestionContent(r) &&
        r.pathKey === item.pathKey,
    );
    const sameDomainInOwnFile = sameFileInOwnFile.filter(
      (r) => r.domainId === item.domainId,
    );
    const candidates =
      sameDomainInOwnFile.length > 0 ? sameDomainInOwnFile : sameFileInOwnFile;
    if (candidates.length === 1) {
      foldItem(candidates[0], item);
    } else if (candidates.length > 1) {
      // Multi-section paper: the printed path exists under several sections.
      // Hand the block to the LLM resolver with a visible reason instead of
      // silently dropping its content.
      warnings.push(
        `Record ${item.key}: ${formatPathDisplay(item.path)} matches ${candidates.length} question records; the solution/answer block is left for the LLM resolver.`,
      );
      pushUnresolvedItem(item, [
        `ambiguous-attachment:${formatPathDisplay(item.path)} matches ${candidates.length} question records`,
      ]);
      removeItem(item);
    }
    // Zero candidates Ã¢â‚¬â€ the question was never extracted; the item survives
    // and lands in the resolver via the usable check at emission.
  }

// ---- 2. Lone-child items fold into their unique parent item when they
  //         are mangled re-prints ("70(c)" read as ["70","c"]).
  const parentKeyOf = (item: Item) => pathKey(item.path.slice(0, -1));

  for (const item of [...items]) {
    if (!items.includes(item)) continue;
    if (item.path.length < 2) continue;
    const parentKey = parentKeyOf(item);
    if (!parentKey || parentKey === "[]") continue;
    // A real sub-question always has siblings at its own level. Siblinghood
    // is a property of ONE paper: another file's 4(ii) says nothing about
    // this file's 4(i), and counting it would keep a mangled re-print apart.
    const hasSiblings = items.some(
      (r) =>
        r !== item &&
        r.fileId === item.fileId &&
        parentKeyOf(r) === parentKey,
    );
    if (hasSiblings) continue;
    const parentCandidates = items.filter(
      (r) => r !== item && hasQuestionContent(r) && r.pathKey === parentKey,
    );
    // Prefer parents in the same file and domain segment: with content
    // rifts, the same parent path exists once per stream. A cross-file parent
    // is only ever valid inside a PAIRED solutions file -> question paper;
    // two unrelated papers re-printing the same labels are different tests.
    const pairedQuestionFile = pairing.bySolutionFile.get(item.fileId) ?? null;
    const sameFileParents = parentCandidates.filter(
      (r) => r.fileId === item.fileId,
    );
    const sameDomainParents = sameFileParents.filter(
      (r) => r.domainId === item.domainId,
    );
    const pairedParents = pairedQuestionFile
      ? parentCandidates.filter((r) => r.fileId === pairedQuestionFile)
      : [];
    const parents =
      sameDomainParents.length > 0
        ? sameDomainParents
        : sameFileParents.length > 0
          ? sameFileParents
          : pairedParents;
    if (parents.length !== 1) continue;
    const parent = parents[0];
    const crossFileSolution =
      parent.fileId !== item.fileId && carriesSolution(item);
    const textMatches =
      item.ownText.length > 0 &&
      parent.ownText.length > 0 &&
      isReprintOf(joinText(item.ownText), joinText(parent.ownText));
    // A multiple-choice parent cannot have a-d sub-questions: a lone lettered
    // child under an MCQ is that question's ANSWER KEY read as a label
    // ("19.c" -> question 19, key C). This is the stitcher's second net for
    // the page-level normalizer: the letter becomes the key instead of being
    // silently discarded with the folded path.
    const childLabel = canonicalizeSegment(
      item.path[item.path.length - 1] ?? "",
    );
    const answerKeyFromChild = /^[a-d]$/.test(childLabel) && parent.hasOptions
      ? (childLabel.toUpperCase() as "A" | "B" | "C" | "D")
      : null;
    if (!crossFileSolution && !textMatches && !answerKeyFromChild) continue;
    if (answerKeyFromChild && parent.answerKey === undefined) {
      parent.answerKey = answerKeyFromChild;
    }
    foldItem(parent, item);
  }

  // ---- 3. Question items with the same pathKey merge only when their
  //         stems re-print each other; dissimilar stems (multi-section /
  //         multi-set papers) are genuinely different questions. Candidates
  //         in the same file AND domain segment are tried first â€” with
  //         content rifts, a reprint merges into its own stream's twin,
  //         never across the rift.  Items in different domain segments of
  //         the same file are NEVER merged â€” they are, by definition,
  //         separate numbering streams.
  for (const item of [...items]) {
    if (!items.includes(item)) continue;
    if (!hasQuestionContent(item)) continue;
    const others = items.filter(
      (r) => r !== item && hasQuestionContent(r) && r.pathKey === item.pathKey,
    );
    if (others.length === 0) continue;
    // Same-domain candidates within the same file first; cross-file is a
    // legitimate solutions-paper reprint.  Cross-domain within the same
    // file is NEVER a valid merge target â€” the rift boundary separates them.
    const sameDomainOthers = others.filter(
      (r) => r.fileId === item.fileId && r.domainId === item.domainId,
    );
    // Cross-file twins are the pairing step's job (question paper <->
    // solutions paper). Two QUESTION papers that happen to print the same
    // paths are different tests: merging them would fabricate one paper.
    const orderedOthers = sameDomainOthers;
    const itemText = joinText(item.ownText);
    if (!itemText) continue;
    for (const other of orderedOthers) {
      if (other === item) continue;
      const otherText = joinText(other.ownText);
      if (!otherText || !isReprintOf(itemText, otherText)) continue;
      // The item with printed options is the question paper's â€” it wins.
      const [target, source] =
        other.hasOptions && !item.hasOptions ? [other, item] : [item, other];
      foldItem(target, source);
      break;
    }
  }

  // =========================================================================
  // PHASE C Ã¢â‚¬â€ EMIT: path tree, stems, readiness, answer rows, passages
  // =========================================================================


  const sectionRoots = new Map<string, PathNode>();
  const nodesByClusterKey = new Map<string, PathNode>();

  // Tree scope MUST include the FILE. Domain ids restart at 0 for every file,
  // and two papers routinely print the same labels ("1".."100"), so a tree
  // keyed by domain alone merges both papers into one hierarchy: a stem from
  // paper B becomes the parent context of a sub-question in paper A, and a
  // paper's own orphan sub-part can inherit an unrelated file's text.
  function rootForSection(
    fileId: string,
    domainId: number,
    section: string,
  ): PathNode {
    const rootKey = `${fileId}#d${domainId}:${section}`;
    let root = sectionRoots.get(rootKey);
    if (!root) {
      root = {
        key: `root:${rootKey}`,
        section,
        segments: [],
        item: null,
        parent: null,
        children: new Map(),
      };
      sectionRoots.set(rootKey, root);
    }
    return root;
  }

  function ensureNode(
    fileId: string,
    domainId: number,
    section: string,
    segments: string[],
  ): PathNode {
    let node = rootForSection(fileId, domainId, section);
    for (let depth = 1; depth <= segments.length; depth++) {
      const partial = segments.slice(0, depth);
      const nodeKey = `${fileId}|d${domainId}|${section}|${pathKey(partial)}`;
      let next = nodesByClusterKey.get(nodeKey);
      if (!next) {
        next = {
          key: nodeKey,
          section,
          segments: partial,
          item: null,
          parent: node,
          children: new Map(),
        };
        nodesByClusterKey.set(nodeKey, next);
        node.children.set(partial[partial.length - 1], next);
      }
      node = next;
    }
    return node;
  }

  for (const item of items) {
    ensureNode(
      item.fileId,
      item.domainId,
      item.sectionLabel,
      segmentsFromKey(item.pathKey),
    ).item = item;
  }

  // Document-ordered direct children per parent node.
  const orderedChildren = new Map<string, string[]>();
  for (const item of [...items].sort((a, b) => a.seq - b.seq)) {
    const parent = nodeForItem(item)?.parent;
    if (!parent) continue;
    const list = orderedChildren.get(parent.key);
    if (list) list.push(item.key);
    else orderedChildren.set(parent.key, [item.key]);
  }

  /** The path-tree node an item is attached under (domain- and section-scoped). */
  function nodeForItem(item: Item): PathNode | null {
    return (
      nodesByClusterKey.get(
        `${item.fileId}|d${item.domainId}|${item.sectionLabel}|${item.pathKey}`,
      ) ?? null
    );
  }

  /** Ancestor stem text/subject/marks (top-down). */
  function stemFor(item: Item): {
    textParts: string[];
    subject?: string;
    marks?: number;
  } {
    const textParts: string[] = [];
    let subject: string | undefined;
    let marks: number | undefined;

    const node = nodeForItem(item);
    const chain: Item[] = [];
    let cursor = node?.parent ?? null;
    while (cursor) {
      if (cursor.item) chain.push(cursor.item);
      cursor = cursor.parent;
    }
    chain.reverse();

    for (const ancestor of chain) {
      const text = joinText(ancestor.ownText);
      if (text) textParts.push(text);
      subject ??= ancestor.subject;
      marks ??= ancestor.marks;
    }
    return { textParts, subject, marks };
  }

  const questions: ResolvedQuestion[] = [];

  let iterateCount = 0;
  for (const item of [...items].sort((a, b) => a.seq - b.seq)) {
    iterateCount += 1;
    const node = nodeForItem(item);
    const stem = stemFor(item);

    // Nearest ancestor item â€” the parent stem a child may depend on. Only its
    // TEXT and figure DESCRIPTION travel to the context pass, never an image.
    let parentItem: Item | null = null;
    for (let cursor = node?.parent ?? null; cursor; cursor = cursor.parent) {
      if (cursor.item) {
        parentItem = cursor.item;
        break;
      }
    }

    const isStemOnly =
      !item.hasOptions &&
      item.answerKey === undefined &&
      item.solutionAnswerValue === undefined &&
      (node?.children.size ?? 0) > 0;

    const ownText = joinText(item.ownText);
    const questionParts = [...stem.textParts];
    if (ownText) questionParts.push(ownText);
    const questionText = joinText(questionParts);

    const printedOptions: QuestionOptionData[] = OPTION_KEYS.filter(
      (key) => item.options[key] !== undefined,
    ).map((key) => ({
      key,
      // Null when the option key is printed but carries no readable text â€”
      // never an invented "" placeholder.
      text: item.options[key]?.text ?? null,
      // Filled later from the cropped option figures (func.ts figure phase).
      diagram: null,
    }));
    // The database stores A-D only: renumber the surviving options in print
    // order, so a gap (A, C) is saved as (A, B). The correct option is
    // remapped with them and still names the same option.
    const canonical = canonicalizeOptions(printedOptions, item.answerKey);
    const options = canonical.options;
    const answerKey = canonical.correctOption;
    // A printed key that names no surviving option is a real data gap: the
    // letters were left alone, so the row goes to a reviewer instead of
    // silently pointing at a different option.
    if (canonical.unplacedKey) {
      const flag = `answer-key-not-among-options:${canonical.unplacedKey}`;
      if (!item.ambiguous.includes(flag)) item.ambiguous.push(flag);
    }

    // Cross-check: if the solution's final answer value matches an option
    // text, that option is the correct one (physics/math worked answers).
    const finalValue =
      item.solutionAnswerValue !== undefined
        ? String(item.solutionAnswerValue).trim()
        : null;
    const crossCheckOption =
      finalValue !== null
        ? options.find(
          (opt) => opt.text !== null && opt.text.trim() === finalValue,
        )?.key
        : undefined;

    const joinedSolution =
      item.solutionText.length > 0 ? joinText(item.solutionText) : null;

    // A solutions paper whose pairing was REFUSED (two papers fit equally
    // well and no evidence separated them) is a companion file we deliberately
    // did not bind: its entries annotate questions, they are never questions
    // of their own. An entry that could not be attached is kept as an
    // unresolved record for the resolver instead of being emitted as a
    // duplicate row of the answers file.
    if (
      !item.hasOptions &&
      carriesSolution(item) &&
      refusedSolutionFileIds.has(item.fileId)
    ) {
      pushUnresolvedItem(item, [
        `solutions-entry-without-question:${formatPathDisplay(item.path)}`,
      ]);
      continue;
    }

    const usable =
      questionText.trim().length > 0 ||
      item.questionFigures.length > 0 ||
      options.length > 0;
    if (!usable) {
      pushUnresolvedItem(item, [
        `no-usable-content:${item.ambiguous.join(";") || "empty text"}`,
      ]);
      continue;
    }

    let needsReview = item.ambiguous.length > 0;

    // Final content issues for the emitted question. A figure resolved for
    // ANY part of the question satisfies a stage-1 `missing_figure` report.
    const finalIssues = new Set<EntityIssue>(item.issues);
    // Text findings the context pass cannot repair (it rewrites the stem only)
    // still deserve a human look: record them as review flags.
    for (const issue of finalIssues) {
      if (hasQuestionTextIssue([issue])) continue;
      if (issue === "missing_figure") continue;
      const flag = `text-issue:${issue}`;
      if (!item.ambiguous.includes(flag)) { needsReview = true;
        item.ambiguous.push(flag);
        warnings.push(`${item.pathKey}: ${issue}`);
      }
    }
    const hasResolvedFigure =
      item.questionFigures.length > 0 ||
      item.solutionFigures.length > 0 ||
      Object.keys(item.optionFigures).length > 0;
    // Legacy/paginated input may carry `figureNotFound` without an issues
    // list (older cached merges) â€” keep the two representations consistent.
    // A hard "not found" verdict wins over a stray box (a contradictory merge
    // can only happen with stale cached output).
    if (item.figureNotFound) {
      finalIssues.add("missing_figure");
    } else if (hasResolvedFigure) {
      finalIssues.delete("missing_figure");
    }

    // Count options that actually carry content: readable text, or a
    // diagram bound to that slot. A printed marker with neither leaves the
    // option incomplete even though the slot exists.
    const optionsWithContent = new Set(
      options
        .filter((option) => option.text?.trim())
        .map((option) => option.key),
    );
    for (const printedOptionKey of Object.keys(item.optionFigures)) {
      optionsWithContent.add(
        canonical.keyMap[printedOptionKey] ?? (printedOptionKey as OptionKey),
      );
    }

    const initialReadiness = buildReadiness(
      {
        question: questionText,
        questionFigureCount: item.questionFigures.length,
        questionTextIncomplete: hasQuestionTextIssue(finalIssues),
        hasOptions: item.hasOptions || answerKey !== null,
        optionCount: options.length,
        completeOptionCount: optionsWithContent.size,
        solution: joinedSolution,
        solutionTextIncomplete: hasSolutionTextIssue(finalIssues),
        // The saved correct option is the answer evidence, including when a
        // worked value matched one option (crossCheckOption).
        answerKey: answerKey ?? crossCheckOption ?? null,
        answerValue:
          item.solutionAnswerValue != null
            ? String(item.solutionAnswerValue)
            : null,
      },
      deriveFigureFailureReason({
        figureNotFound: finalIssues.has("missing_figure"),
      }),
    );

    // One call explains BOTH columns: `is_ready` is false exactly when a
    // code is present, so `not_ready_reason` is never empty on an unready row.
    const failureReasons = initialReadiness.failureReasons;

    const resolved: ResolvedQuestion = {
      fileId: item.fileId,
      pageNos: [...item.pageNos],
      path: item.path,
      label: formatPathDisplay(item.path),
      pathKey: item.pathKey,
      recordKey: item.key,
      domainId: item.domainId,
      question: questionText,
      options,
      // Null when nothing evidences the answer â€” never defaulted to the
      // first option or "A".
      correctOption: answerKey ?? crossCheckOption ?? null,
      correctOptionSource:
        answerKey !== null
          ? (item.answerKeySource ?? "printed")
          : crossCheckOption
            ? "value"
            : undefined,
      marks:
        item.solutionMarks ?? item.marks ?? stem.marks ?? item.sectionEachMarks ?? 1,
      subject: item.subject ?? stem.subject,
      questionFigures: item.questionFigures.length
        ? item.questionFigures
        : undefined,
      solutionFigures: item.solutionFigures.length
        ? item.solutionFigures
        : undefined,
      optionFigures: Object.keys(item.optionFigures).length
        ? Object.entries(item.optionFigures).reduce(
            (acc, [key, box]) => {
              acc[canonical.keyMap[key] ?? (key as OptionKey)] = box;
              return acc;
            },
            {} as Partial<Record<OptionKey, BoundingBox>>,
          )
        : undefined,
      hint: null,
      solution: joinedSolution,
      issues: [...finalIssues],
      figureDescriptions:
        item.figureDescriptions.length > 0
          ? [...item.figureDescriptions]
          : undefined,
      parentContext: parentItem
        ? {
            label: formatPathDisplay(parentItem.path),
            question: joinText(parentItem.ownText),
            figureDescriptions: [...parentItem.figureDescriptions],
            questionFigures:
              parentItem.questionFigures.length > 0
                ? parentItem.questionFigures
                : undefined,
            pathKey: parentItem.pathKey,
          }
        : undefined,
      figureNotFound: finalIssues.has("missing_figure") || undefined,
      failureReasons,
      answerValue:
        item.solutionAnswerValue != null
          ? String(item.solutionAnswerValue)
          : null,
      needsReview,
      reviewReasons: needsReview ? [...item.ambiguous] : undefined,
      isReady: initialReadiness.isReady,
    };

    questions.push(resolved);
  }

  // ---- Answer-key rows Ã¢â€ â€™ match to questions. A matched key/value removes
  //      that question's "missing_answer_key" readiness reason.
  for (const row of answerRows) {
    const match = matchAnswerRow(row, questions);
    if (match) {
      if (row.answerKey !== undefined) {
        const nextKey = String(row.answerKey).trim().toUpperCase();
        const existingKey = match.correctOption?.trim().toUpperCase() ?? null;
        if (!existingKey) {
          match.correctOption = nextKey;
          match.correctOptionSource = "printed";
        } else if (existingKey !== nextKey) {
          if (match.correctOptionSource !== "printed") {
            // The key in hand came from a marked option (or an answer value),
            // not from a printed key: the printed key is stronger, so it
            // replaces it and the disagreement is recorded.
            const conflict = `answer-key-option-conflict: kept printed ${nextKey}, replaced marked ${match.correctOption}`;
            warnings.push(`${match.label}: ${conflict}`);
            match.needsReview = true;
            match.reviewReasons = [...(match.reviewReasons ?? []), conflict];
            match.correctOption = nextKey;
            match.correctOptionSource = "printed";
          } else {
            // Never let a later/ambiguous row silently overwrite a key that is
            // already known. Keep the first key and surface the conflict.
            const conflict = `answer-key-conflict: kept ${match.correctOption}, ignored ${nextKey}`;
            warnings.push(`${match.label}: ${conflict}`);
            match.needsReview = true;
            match.reviewReasons = [...(match.reviewReasons ?? []), conflict];
          }
        }
      }
      if (row.answerValue !== undefined) {
        const nextValue = String(row.answerValue);
        const existingValue = match.answerValue?.trim() ?? "";
        if (!existingValue) {
          match.answerValue = nextValue;
        } else if (existingValue !== nextValue.trim()) {
          const conflict = `answer-value-conflict: kept ${match.answerValue}, ignored ${nextValue}`;
          warnings.push(`${match.label}: ${conflict}`);
          match.needsReview = true;
          match.reviewReasons = [...(match.reviewReasons ?? []), conflict];
        }
      }
      // Re-derive readiness from the amended row. The answer row may have
      // supplied the key or value, so the answer gap must be recomputed; every
      // other gap is derived from the row's own content.
      const readiness = buildReadiness(
        {
          question: match.question,
          questionFigureCount: match.questionFigures?.length ?? 0,
          questionTextIncomplete: hasQuestionTextIssue(match.issues),
          hasOptions: match.options.length > 0 || match.correctOption != null,
          optionCount: match.options.length,
          completeOptionCount: match.options.filter(
            (option) =>
              Boolean(option.text?.trim()) ||
              Boolean(match.optionFigures?.[option.key as OptionKey]),
          ).length,
          solution: match.solution ?? null,
          solutionTextIncomplete: hasSolutionTextIssue(match.issues),
          answerKey: match.correctOption,
          answerValue: match.answerValue ?? null,
        },
        deriveFigureFailureReason({
          figureNotFound: match.figureNotFound,
        }),
      );

      // Keep the persisted not_ready_reason array in lock-step with the
      // amended readiness codes (the figure reason never changes here).
      match.failureReasons = readiness.failureReasons;
      match.isReady = readiness.isReady;
    } else if (pairing.bySolutionFile.has(row.fileId)) {
      // A solutions paper is a companion file, never a source of questions.
      // An answer row we cannot place is a warning, not a candidate for the
      // resolver to turn into a fabricated question.
      warnings.push(
        `Answer row ${row.path ? formatPathDisplay(row.path) : "(unlabeled)"} on page ${row.pageNo} of a paired solutions paper matched no question; skipped.`,
      );
    } else {
      pushUnresolvedAnswerRow(row);
    }
  }

  // ---- Passage binding.
  if (passages.length > 0) {
    bindPassages(questions, heuristics);
  }

  // ---- Re-bind the crops of PATHLESS boundary fragments: they arrived
  //      keyed under the synthetic "@start"/"@end" slots; now that their
  //      fragments are merged into items with real paths, rewrite the crop
  //      keys in place so figure mapping can attach them to the questions.
  if (input.figures) {
    if (figureRebinds.length > 0) {
      for (const rebind of figureRebinds) {
        // Never steal a crop that another surviving item still owns under the
        // raw printed key (e.g. a real top-level "ii" next to an inherited
        // "28(VI)(ii)"). Only re-key when the raw key is otherwise unused.
        const rawKeyOwnedByAnotherItem = items.some(
          (item) =>
            item.fileId === rebind.fileId &&
            item.pathKey === rebind.syntheticKey &&
            item.pathKey !== rebind.targetPathKey,
        );
        if (rawKeyOwnedByAnotherItem) continue;
        for (const fig of input.figures) {
          if (
            fig.pathKey === rebind.syntheticKey &&
            fig.fileId === rebind.fileId &&
            fig.pageNo === rebind.pageNo
          ) {
            fig.pathKey = rebind.targetPathKey;
            fig.path = segmentsFromKey(rebind.targetPathKey);
            fig.domainId = rebind.domainId;
          }
        }
      }
    }

    // Stamp domainId from matching content blocks onto extracted figures
    for (const block of blocks) {
      for (const fig of input.figures) {
        if (
          fig.fileId === block.fileId &&
          fig.pageNo === block.pageNo &&
          fig.pathKey === block.pathKey
        ) {
          fig.domainId = block.domainId;
        }
      }
    }
  }

  // Figure scopes: a solutions paper shares its figure identity with the
  // question paper it annotates, because the resolved question is emitted
  // under the QUESTION paper's file while its diagram is cropped from the
  // solutions paper. Any other file stays its own scope.
  // `fileId` keys cover whole paired files; `fileId::pathKey` keys cover the
  // paths of an unpaired solutions page that attached to different question
  // files, so each crop follows its own printed path.
  const figureScopes: Record<string, string> = { ...crossFilePathScopes };
  for (const [solutionFileId, questionFileId] of pairing.bySolutionFile) {
    figureScopes[solutionFileId] = questionFileId;
  }

  // Pairing diagnostics: which papers were joined, on what evidence, and which
  // solutions files were deliberately left unpaired. Persisted by the caller
  // with the merge step so a bad batch can be diagnosed without re-running.
  const pairingDiagnostics = {
    pairings: pairing.pairings,
    refused: pairing.refused,
    solutionFileIds: pairing.solutionFileIds,
    questionFileIds: pairing.questionFileIds,
  };

  return {
    questions,
    unresolved,
    warnings,
    figureScopes,
    pairing: pairingDiagnostics,
  };

  // =========================================================================
  // Walk-time helpers (closures over stitch state)
  // =========================================================================

  /**
   * ORDERING-BASED CONTENT-RIFT DETECTION. A document can interleave two
   * self-contained question sets (even different subjects) that both print
   * questions from 1 â€” the same printed path then exists twice with
   * UNRELATED content, and cluster scoping by section label alone cannot
   * separate them (the rift often carries no section header at all).
   *
   * Signal: a verbatim, non-continuation question whose top-level ARABIC
   * number is SMALLER than the highest top-level number printed so far in
   * the current segment. Documents read forward, so a number going
   * backwards is either a section restart (legitimate â€” a fresh section
   * activated on this page, or a deferred section just promoted here) or a
   * genuine rift. Only the rift case advances the segment: every later
   * block is scoped to the new segment id, so each numbering stream
   * stitches strictly within itself.
   *
   * Derived paths (ancestor labels reconstructed from context) and
   * continuations are exempt â€” a derived "[4, iii]" after question 5 is not
   * a regression to question 4.
   */
  function maybeAdvanceDomain(
    resolvedPath: string[],
    derived: boolean,
    isContinuation: boolean,
  ): void {
    if (derived || isContinuation || resolvedPath.length === 0) return;
    if (freshSectionThisPage) return;
    const top = canonicalizeSegment(resolvedPath[0] ?? "");
    if (labelKind(top) !== "arabic") return;
    const value = labelValue(top);
    if (value === null) return;

    if (domain.maxTopValue !== null && value < domain.maxTopValue) {
      warnings.push(
        `Page ${walkPageNo}: top-level question number ${value} follows ${domain.maxTopValue} with no section restart in between â€” starting domain segment ${domain.seq + 1} (content rift). Later questions with the same printed paths form their own stream.`,
      );
      domain.seq += 1;
      domain.maxTopValue = null;
    }
    domain.maxTopValue = Math.max(domain.maxTopValue ?? value, value);
  }

  /** Structural suffix resolution from the in-progress numbering context. */
  /**
   * Inherit resolution WITH its evidence. A tail-only printed path can be
   * extended from more than one open anchor (the numbering context and the
   * item the previous page left open). When the anchors agree â€” or only one of
   * them yields a sane extension â€” the reconstruction is DECIDABLE and must
   * not be reported as an ambiguity. Only two different reconstructions (an
   * `endRef` that disagrees with the last printed path) are a real conflict.
   */
  function resolveInheritance(visibleSuffix: string[]): {
    path: string[] | null;
    contested: boolean;
  } {
    const resolutions: string[][] = [];
    for (const base of [numberingContext, openItem?.path]) {
      if (!base || !base.length) continue;
      const extended = inheritPath(base, visibleSuffix);
      if (extended) resolutions.push(extended);
    }
    const distinct = new Set(resolutions.map((candidate) => pathKey(candidate)));
    return { path: resolutions[0] ?? null, contested: distinct.size > 1 };
  }

  function resolveIncompletePath(visibleSuffix: string[]): string[] | null {
    return resolveInheritance(visibleSuffix).path;
  }

  /**
   * Closes the active section once a question's path advances past the
   * section's printed endPath (same label kind, greater value).
   */
  function expireSectionForPath(path: string[]): void {
    const section = activeSection;
    if (!section?.startPath?.length || !section.endPath?.length) return;
    const top = canonicalizeSegment(path[0] ?? "");
    const endTop = canonicalizeSegment(section.endPath[0]);
    if (!top || top === endTop) return;
    if (labelKind(top) !== labelKind(endTop)) return;
    const valueA = labelValue(top);
    const valueB = labelValue(endTop);
    if (valueA !== null && valueB !== null && valueA > valueB) {
      activeSection = null;
    }
  }

  /**
   * Activates a deferred section once the walk reaches its printed startPath
   * (same label kind, greater-or-equal value). A section declared on a page
   * that still prints earlier questions (page starts at 56, section begins
   * at 60) therefore stamps its label and eachMarks only from question 60.
   */
  function promoteSectionForPath(path: string[]): void {
    const pending = pendingSection;
    if (!pending?.startPath?.length) return;
    const top = canonicalizeSegment(path[0] ?? "");
    const startTop = canonicalizeSegment(pending.startPath[0]);
    if (!top || !startTop) return;
    if (labelKind(top) !== labelKind(startTop)) return;
    const valueA = labelValue(top);
    const valueB = labelValue(startTop);
    if (valueA === null || valueB === null) return;
    if (valueA >= valueB) {
      activeSection = pending;
      pendingSection = null;
      // The deferred section legitimately restarts printed numbering at its
      // startPath â€” never read that restart as a content rift.
      freshSectionThisPage = true;
    }
  }

  // =========================================================================
  // Unresolved / diagnostics helpers
  // =========================================================================

  function pushUnresolvedRawEntity(
    entity: SuperEntity,
    page: BuildInput["pages"][number],
    reasons: string[],
  ) {
    unresolved.push({
      id: nextUnresolvedId(),
      fileId: page.fileId,
      pageNo: page.pageNo,
      entity,
      reasons,
    });
  }

  /** Reconstitutes the entity an item collected and hands it to the resolver. */
  function pushUnresolvedItem(item: Item, reasons: string[]) {
    warnings.push(`Unresolved record ${item.key}: ${reasons.join("; ")}`);
    unresolved.push({
      id: nextUnresolvedId(),
      fileId: item.fileId,
      pageNo: item.pageNos[0] ?? 0,
      entity: {
        path: item.path,
        question:
          item.ownText.length || item.questionFigures.length
            ? {
              text: joinText(item.ownText),
              figures: item.questionFigures,
            }
            : undefined,
        solution:
          item.solutionText.length || item.solutionFigures.length
            ? {
              text: joinText(item.solutionText),
              figures: item.solutionFigures,
              answerValue:
                item.solutionAnswerValue != null
                  ? String(item.solutionAnswerValue)
                  : undefined,
            }
            : undefined,
        options: item.hasOptions
          ? OPTION_KEYS.filter((key) => item.options[key] !== undefined).map(
              (key) => ({ label: null, text: item.options[key]?.text }),
            )
          : undefined,
        answerKey: item.answerKey as SuperEntity["answerKey"],
      },
      reasons,
    });
  }

  function pushUnresolvedAnswerRow(row: AnswerKeyRow) {
    unresolved.push({
      id: nextUnresolvedId(),
      fileId: row.fileId,
      pageNo: row.pageNo,
      entity: {
        path: row.path,
        answerKey: row.answerKey as SuperEntity["answerKey"],
        solution:
          row.answerValue !== undefined
            ? {
              text: undefined,
              figures: [],
              answerValue: row.answerValue,
            }
            : undefined,
      },
      reasons: ["unmatched-answer-row"],
    });
  }

  function matchAnswerRow(
    row: AnswerKeyRow,
    resolvedQuestions: ResolvedQuestion[],
  ): ResolvedQuestion | null {
    // WHO OWNS THIS ROW. A row printed in a PAIRED solutions paper belongs to
    // the question paper that file annotates: both papers print the same paths
    // ("1".."100"), so an unscoped lookup across the document sees two
    // questions per path and binds nothing â€” which is how a key printed for a
    // question that has no worked solution silently disappeared.
    const ownerFileId = pairing.bySolutionFile.get(row.fileId) ?? row.fileId;
    const pairedRow = ownerFileId !== row.fileId;
    const candidatesInOwner = (key: string) =>
      resolvedQuestions.filter(
        (q) => q.pathKey === key && q.fileId === ownerFileId,
      );

    if (row.path && row.path.length > 0) {
      const key = pathKey(row.path);
      let targets = candidatesInOwner(key);
      if (targets.length === 0) {
        // "21(a)" printed as a bare answer row: the letter is the ANSWER KEY,
        // not a path segment. Only when the stem is the unique target.
        const stripped = stripAnswerKeySuffix(key);
        const suffixKey = answerKeyFromPathSuffix(key);
        if (stripped && suffixKey) {
          const stems = candidatesInOwner(stripped);
          if (stems.length === 1) {
            row.answerKey = row.answerKey ?? suffixKey;
            targets = stems;
          }
        }
      }
      if (targets.length === 1) return targets[0];
      if (targets.length > 1) {
        // Same path printed twice inside ONE paper (multi-section paper):
        // narrow by domain segment, then by page. A row from a companion file
        // cannot use either â€” page numbers and domain segments restart per
        // file â€” so it is reported instead of guessed.
        if (!pairedRow) {
          const domainMatch = targets.filter((q) => q.domainId === row.domainId);
          if (domainMatch.length === 1) return domainMatch[0];
          const pageMatch = targets.filter((q) => q.pageNos.includes(row.pageNo));
          if (pageMatch.length === 1) return pageMatch[0];
        }
        warnings.push(
          `Answer row path ${formatPathDisplay(row.path)} matched ${targets.length} question records; left unresolved.`,
        );
        return null;
      }
      // No question IN THIS PAPER prints that path. Binding into another file
      // would stamp one paper's key onto a different test's question, so the
      // row stays unresolved (the resolver may still place it).
      return null;
    }

    // Unlabeled answer row: bind only when exactly one candidate question in
    // the owning paper on this page still lacks an answer value.
    const unlabeledCandidates = resolvedQuestions.filter(
      (q) =>
        q.fileId === ownerFileId &&
        q.pageNos.includes(row.pageNo) &&
        q.answerValue == null,
    );
    return unlabeledCandidates.length === 1 ? unlabeledCandidates[0] : null;
  }

  function bindPassages(
    resolvedQuestions: ResolvedQuestion[],
    h: PassageHeuristics,
  ): void {
    for (let i = 0; i < passages.length; i++) {
      const chain = passages[i];
      const content = joinText(chain.contentChunks);
      if (!content) continue;
      const nextStart =
        i + 1 < passages.length ? passages[i + 1].startPageNo : Infinity;

      const candidates = resolvedQuestions.filter((q) => {
        const firstPage = Math.min(...q.pageNos);
        return (
          q.fileId === chain.fileId &&
          firstPage >= chain.startPageNo &&
          firstPage < nextStart
        );
      });

      if (candidates.length === 0) {
        warnings.push(
          `Passage chain starting page ${chain.startPageNo} bound to no questions.`,
        );
        continue;
      }

      for (const q of candidates) {
        const subjectLower = (q.subject ?? "").toLowerCase();
        const isNonComprehensionSubject =
          subjectLower === "maths" ||
          subjectLower === "physics" ||
          subjectLower === "chemistry";
        const likelyComprehension =
          subjectLower === "comprehension" ||
          (!isNonComprehensionSubject &&
            !h.containsSTEMIndicators(q.question) &&
            h.hasPassageQuestionKeywords(q.question));

        if (likelyComprehension) {
          q.passageContent = content;
        }
      }
    }
  }
}



