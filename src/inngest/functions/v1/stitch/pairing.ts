/**
 * QUESTION PAPER â†” SOLUTIONS PAPER pairing.
 *
 * Documents routinely arrive as several files: one file holds the questions,
 * another holds only their hints/solutions. The two files restart their own
 * page numbering and re-print the same printed paths ("1", "42", "70(ii)").
 *
 * Identity across that pair is the PRINTED PATH â€” never text similarity. A
 * solutions paper re-prints the stem in its own wording (abridged, reflowed,
 * translated into a different style), so a "do the two stems share 70% of
 * their words?" test rejects perfectly valid attachments and the solution
 * block survives as a second, duplicated question. This module decides WHICH
 * two files form a pair; `resolve-entities` then joins them by exact
 * `pathKey`.
 *
 * Text similarity is used ONLY to break a tie between candidate pairs that
 * already print the same paths: when a batch contains two papers numbered
 * 1..N (two sets, two subjects, two sittings), path coverage is identical for
 * both and the file names are often indistinguishable scans. Choosing by
 * candidate order there would stamp one paper's working onto the other. So a
 * tie is resolved by evidence â€” which paper's stems the solutions file
 * actually re-prints, or whether the two papers print the SAME questions (in
 * which case either attachment carries the same content) â€” and otherwise the
 * solutions file is left UNPAIRED and reported, never guessed.
 *
 * Everything here is pure and deterministic: same input, same pairing.
 */

export interface PairingFileInput {
  fileId: string;
  fileName?: string | null;
}

export interface PairingItemInput {
  fileId: string;
  pathKey: string;
  hasOptions: boolean;
  hasQuestionText: boolean;
  hasSolutionText: boolean;
  /**
   * The question text printed for this path, when there is any. Used ONLY to
   * break a tie between equally plausible pairs (re-printed stems, and
   * whether two question papers print the same questions).
   */
  questionText?: string | null;
}

export interface FilePairing {
  questionFileId: string;
  solutionFileId: string;
  /** Human-readable justification, persisted for debugging. */
  reason: string;
  /** Share of the solution file's paths that the question paper also prints. */
  pathCoverage: number;
  /** Jaccard similarity of the two file names' discriminative tokens. */
  nameSimilarity: number;
  /** Share of compared paths whose re-printed stem matches the question's. */
  stemAgreement: number;
}

/**
 * A solutions file that fits two question papers equally well and cannot be
 * told apart by evidence. Its entries stay unpaired; `resolve-entities` may
 * still attach the ones whose path exactly ONE question paper prints.
 */
export interface RefusedPairing {
  solutionFileId: string;
  /** The equally plausible candidates, best first. */
  candidates: Array<{
    questionFileId: string;
    pathCoverage: number;
    nameSimilarity: number;
    stemAgreement: number;
  }>;
  /** Why no candidate was chosen (stable, log-friendly summary). */
  reason: string;
}

export interface PairingResult {
  /** solutionFileId â†’ questionFileId */
  bySolutionFile: Map<string, string>;
  /** questionFileId â†’ solutionFileId */
  byQuestionFile: Map<string, string>;
  pairings: FilePairing[];
  warnings: string[];
  /**
   * Solutions files left unpaired on purpose (a tie no evidence could break).
   * Kept separate from `pairings` so the decision is visible in diagnostics.
   */
  refused: RefusedPairing[];
  /**
   * Files classified as solutions papers (content-first, name second), whether
   * or not they found a partner. Consumers use this to let an UNPAIRED
   * solutions page attach its entries by printed path when the document holds
   * exactly one question paper printing them â€” a solutions page can span two
   * question files, and one-to-one pairing then has no single partner.
   */
  solutionFileIds: string[];
  /** Files classified as question papers. */
  questionFileIds: string[];
}

/**
 * Name tokens that carry no identity: file-format noise and the words every
 * exam paper in a batch shares. Everything else ("9th", "jestha", "physics")
 * is discriminative and is kept.
 */
const NAME_STOP_WORDS = new Set([
  "pdf",
  "doc",
  "docx",
  "the",
  "of",
  "and",
  "a",
  "an",
  "for",
  "with",
  "exam",
  "test",
  "tests",
  "mock",
  "paper",
  "papers",
  "week",
  "weekly",
  "series",
]);

const SOLUTIONISH_NAME = /(solution|hint|answer|ans|key)/i;

/** Two pairing scores closer than this are a coin flip, not a decision. */
const AMBIGUOUS_PAIR_MARGIN = 0.05;

/**
 * How much better one candidate's re-printed stems must fit before that
 * evidence overrides a tied name/path score. A solutions paper that simply
 * restates the printed stem shares most of its words with it (and almost none
 * with another paper's stem), so one clear winner is decisive.
 */
const STEM_DECISIVE_MARGIN = 0.2;

/** One stem counts as re-printed when this share of its words is shared. */
const STEM_MATCH = 0.5;

/** Two question papers count as the same test only with this much agreement. */
const EQUIVALENT_PAPER_MATCH = 0.8;

/** â€¦over at least this many commonly printed paths to be meaningful. */
const MIN_EQUIVALENCE_PATHS = 3;

/**
 * A solutions paper often prints "21(a)": the trailing letter is the ANSWER
 * KEY, not a sub-question label. The model reads it as a path segment, so the
 * solution file's paths sit one level deeper than the question paper's.
 *
 * This is only ever a FALLBACK: an exact path match always wins, so a real
 * sub-question ["4","b"] that the question paper also prints is never
 * collapsed into question ["4"].
 */
const ANSWER_KEY_SUFFIX = /^[a-d]$/i;

/**
 * Splits a canonical path key shaped `<â€¦><serial><letter>` into the stem key
 * and the letter, or null when the key does not end in an answer-key suffix.
 * `pathKey` is the canonical JSON array form, so printer decoration is already
 * gone by the time this runs.
 *
 * The letter must directly follow an ARABIC serial. A deeper path
 * ("28","vii","a") is a real sub-part chain whose last segment happens to be a
 * letter; stripping it would silently retarget the answer onto the wrong
 * question. A section prefix is fine ("Section A","19","c" -> "Section A","19"),
 * because the segment before the letter is what must be the serial.
 * This matches `toAnswerKeyCandidate` in ocr-page/page-kind.
 */
function splitAnswerKeySuffix(
  pathKey: string,
): { stem: string[]; letter: string } | null {
  let segments: unknown;
  try {
    segments = JSON.parse(pathKey);
  } catch {
    return null;
  }
  if (!Array.isArray(segments) || segments.length < 1) return null;
  const cleaned = segments.filter(
    (segment): segment is string =>
      typeof segment === "string" && segment.trim() !== "",
  );
  if (cleaned.length !== segments.length || cleaned.length < 1) return null;
  const last = cleaned[cleaned.length - 1];
  const serial = cleaned[cleaned.length - 2];
  if (serial && /^\d+$/.test(serial.trim()) && ANSWER_KEY_SUFFIX.test(last)) {
    return { stem: cleaned.slice(0, -1), letter: last.toUpperCase() };
  }
  // The model sometimes keeps the printed token whole: ["19.c"]. A separator
  // is required, because a bare "19c" can also be a sub-part label.
  const fused = /^(\d+)\s*[.\-:)]+\s*([a-d])$/i.exec(last.trim());
  if (fused) {
    return {
      stem: [...cleaned.slice(0, -1), fused[1]],
      letter: fused[2].toUpperCase(),
    };
  }
  return null;
}

/** Path key with a trailing answer-key letter removed, or null. */
export function stripAnswerKeySuffix(pathKey: string): string | null {
  const split = splitAnswerKeySuffix(pathKey);
  return split ? JSON.stringify(split.stem) : null;
}

/** The answer-key letter carried as a path suffix ("a" -> "A"), else null. */
export function answerKeyFromPathSuffix(pathKey: string): string | null {
  return splitAnswerKeySuffix(pathKey)?.letter ?? null;
}

function nameTokens(fileName?: string | null): Set<string> {
  if (!fileName) return new Set();
  return new Set(
    fileName
      .toLowerCase()
      .replace(/\.[a-z0-9]+$/, " ")
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 1 && !NAME_STOP_WORDS.has(token)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** Content words of a stem: one letter is not evidence, numbers are. */
function stemWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((word) => word.length > 1),
  );
}

/**
 * Share of the SMALLER stem's words that the other stem also prints. A
 * solutions paper abridges the stem, so containment â€” not symmetric Jaccard â€”
 * is the right measure: "A block slides down a 30Â° inclineâ€¦" restated as
 * "Block on 30Â° incline: find a" must score high.
 */
function stemOverlap(a: string, b: string): number {
  const left = stemWords(a);
  const right = stemWords(b);
  if (left.size === 0 || right.size === 0) return 0;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let shared = 0;
  for (const word of small) if (large.has(word)) shared += 1;
  return shared / small.size;
}

interface FileStats {
  fileId: string;
  fileName?: string | null;
  /** Distinct printed paths the file holds. */
  pathKeys: Set<string>;
  /** pathKey â†’ question text printed for it (stems only). */
  textByPath: Map<string, string>;
  items: number;
  withOptions: number;
  withQuestionText: number;
  withSolutionText: number;
  isSolutionishName: boolean;
}

function collectStats(
  files: PairingFileInput[],
  items: PairingItemInput[],
): FileStats[] {
  const byId = new Map<string, FileStats>();
  const ensure = (fileId: string, fileName?: string | null): FileStats => {
    let stats = byId.get(fileId);
    if (!stats) {
      stats = {
        fileId,
        fileName,
        pathKeys: new Set(),
        textByPath: new Map(),
        items: 0,
        withOptions: 0,
        withQuestionText: 0,
        withSolutionText: 0,
        isSolutionishName: SOLUTIONISH_NAME.test(fileName ?? ""),
      };
      byId.set(fileId, stats);
    }
    return stats;
  };

  for (const file of files) ensure(file.fileId, file.fileName);
  for (const item of items) {
    const stats = ensure(item.fileId);
    stats.items += 1;
    stats.pathKeys.add(item.pathKey);
    if (item.hasOptions) stats.withOptions += 1;
    if (item.hasQuestionText) {
      stats.withQuestionText += 1;
      const text = (item.questionText ?? "").trim();
      if (text) stats.textByPath.set(item.pathKey, text);
    }
    if (item.hasSolutionText) stats.withSolutionText += 1;
  }
  return [...byId.values()];
}

/**
 * A file is a SOLUTIONS paper when it prints NO answer options and is either
 * named like one or mostly carries solution prose.
 *
 * Printing options is decisive: a paper that prints "(a) 5  (b) 7 ..." is a
 * question paper whatever its file name says, and names are frequently wrong
 * in the worst possible way ("Mock_Solutions_and_Questions.pdf" is a question
 * paper). A content-first rule keeps such a paper available as a pairing
 * target instead of silently consuming it as a solution file â€” which would
 * strip every solution from the real question paper.
 */
function isSolutionFile(stats: FileStats): boolean {
  if (stats.items === 0) return false;
  if (stats.withOptions > 0) return false;
  if (stats.isSolutionishName) return true;
  const pathCount = Math.max(1, stats.pathKeys.size);
  return stats.withSolutionText / pathCount >= 0.5;
}

function isQuestionFile(stats: FileStats): boolean {
  if (stats.items === 0) return false;
  if (isSolutionFile(stats)) return false;
  return stats.withOptions > 0 || stats.withQuestionText > 0;
}

/**
 * Do two question papers print the SAME questions? Only then is it irrelevant
 * which one a likewise identical solutions file is attached to: either pair
 * carries the same stems, the same working and the same keys, so the tie is
 * about provenance, not content. Different questions under the same numbering
 * (two subjects, two sets) is exactly the case where a guessed attachment
 * corrupts one paper â€” and stays refused.
 */
function equivalentQuestionPapers(a: FileStats, b: FileStats): boolean {
  let compared = 0;
  let agreed = 0;
  for (const [key, text] of a.textByPath) {
    const other = b.textByPath.get(key);
    if (!other) continue;
    compared += 1;
    if (stemOverlap(text, other) >= STEM_MATCH) agreed += 1;
  }
  return (
    compared >= MIN_EQUIVALENCE_PATHS &&
    agreed / compared >= EQUIVALENT_PAPER_MATCH
  );
}

/**
 * Pairs each solutions file with the question paper it belongs to.
 *
 * Score = 60% name similarity + 40% path coverage. Name similarity is what
 * separates two otherwise identical papers in one batch (both printing 1..100);
 * path coverage proves the pair actually talks about the same questions. One
 * file pairs at most once â€” a solution paper has exactly one question paper.
 *
 * A near-tie is NOT resolved by candidate order. It is resolved by evidence
 * (re-printed stems, or the two papers printing the same questions); with no
 * such evidence the solutions file is left unpaired and reported, so its
 * working can never be stamped onto another paper's questions.
 */
export function pairQuestionAndSolutionFiles(
  files: PairingFileInput[],
  items: PairingItemInput[],
): PairingResult {
  const warnings: string[] = [];
  const stats = collectStats(files, items);
  const statsByFile = new Map(stats.map((entry) => [entry.fileId, entry]));
  const solutionFiles = stats.filter(isSolutionFile);
  const questionFiles = stats.filter(isQuestionFile);

  const candidates: Array<FilePairing & { score: number }> = [];

  for (const solution of solutionFiles) {
    for (const question of questionFiles) {
      if (solution.fileId === question.fileId) continue;
      let covered = 0;
      for (const key of solution.pathKeys) {
        if (question.pathKeys.has(key)) {
          covered += 1;
          continue;
        }
        // "21(a)" counts as covering question 21 â€” the suffix is the answer.
        const stripped = stripAnswerKeySuffix(key);
        if (stripped && question.pathKeys.has(stripped)) covered += 1;
      }
      const pathCoverage =
        solution.pathKeys.size === 0 ? 0 : covered / solution.pathKeys.size;
      // Below this the files are simply about different content; pairing them
      // would attach unrelated solutions and is worse than leaving them apart.
      if (pathCoverage < 0.25) continue;
      const nameSimilarity = jaccard(
        nameTokens(solution.fileName),
        nameTokens(question.fileName),
      );
      // Evidence, not identity: does the solutions file re-print THIS paper's
      // stems? Counted only over paths BOTH files print question text for.
      let compared = 0;
      let agreed = 0;
      for (const [key, text] of solution.textByPath) {
        const other = question.textByPath.get(key);
        if (!other) continue;
        compared += 1;
        if (stemOverlap(text, other) >= STEM_MATCH) agreed += 1;
      }
      const stemAgreement = compared === 0 ? 0 : agreed / compared;
      const score = 0.6 * nameSimilarity + 0.4 * pathCoverage;
      candidates.push({
        questionFileId: question.fileId,
        solutionFileId: solution.fileId,
        pathCoverage,
        nameSimilarity,
        stemAgreement,
        score,
        reason: `name=${nameSimilarity.toFixed(2)} paths=${pathCoverage.toFixed(2)} stems=${stemAgreement.toFixed(2)}`,
      });
    }
  }

  // Ranked per solutions file: score, then stem evidence, then fileId â€” the
  // result never depends on input order.
  const rankedBySolution = new Map<
    string,
    Array<FilePairing & { score: number }>
  >();
  for (const candidate of candidates) {
    const ranked = rankedBySolution.get(candidate.solutionFileId);
    if (ranked) ranked.push(candidate);
    else rankedBySolution.set(candidate.solutionFileId, [candidate]);
  }
  for (const ranked of rankedBySolution.values()) {
    ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.stemAgreement !== a.stemAgreement) {
        return b.stemAgreement - a.stemAgreement;
      }
      return a.questionFileId < b.questionFileId ? -1 : 1;
    });
  }

  const bySolutionFile = new Map<string, string>();
  const byQuestionFile = new Map<string, string>();
  const pairings: FilePairing[] = [];
  const refused: RefusedPairing[] = [];

  // Best-scoring solutions file first, so when two of them want one question
  // paper the stronger fit wins deterministically.
  const solutionsInOrder = [...rankedBySolution.entries()].sort(([, a], [, b]) => {
    const bestA = a[0];
    const bestB = b[0];
    if (bestB.score !== bestA.score) return bestB.score - bestA.score;
    // A file with no candidate left still has to be visited (for its warning).
    return bestA.solutionFileId < bestB.solutionFileId ? -1 : 1;
  });

  for (const [solutionFileId, ranked] of solutionsInOrder) {
    // A question paper can only take one solutions file; a candidate whose
    // partner is already claimed is not a real alternative.
    const available = ranked.filter(
      (candidate) => !byQuestionFile.has(candidate.questionFileId),
    );
    const best = available[0];
    if (!best) continue;
    const second = available[1];

    // With a single candidate left (the other paper was already claimed by a
    // stronger fit) there is no tie to break â€” the fit score stands alone.
    let decidedBy = available.length === 1 ? "sole-candidate" : "score";
    if (second && best.score - second.score < AMBIGUOUS_PAIR_MARGIN) {
      if (best.stemAgreement - second.stemAgreement >= STEM_DECISIVE_MARGIN) {
        // The re-printed stems belong to one paper and not the other.
        decidedBy = "reprinted-stems";
      } else {
        const bestPaper = statsByFile.get(best.questionFileId);
        const secondPaper = statsByFile.get(second.questionFileId);
        if (
          bestPaper &&
          secondPaper &&
          equivalentQuestionPapers(bestPaper, secondPaper)
        ) {
          // The two papers print the same questions, so the attachment is
          // content-equivalent either way â€” pick one and say so.
          decidedBy = "equivalent-papers";
          warnings.push(
            `Solutions file ${solutionFileId} fits ${best.questionFileId} and ${second.questionFileId} equally well (${best.reason} vs ${second.reason}), but both question papers print the same questions; attached to ${best.questionFileId} â€” either attachment yields the same content.`,
          );
        } else {
          // No evidence separates the candidates. Pairing by file order would
          // stamp one paper's working, keys and re-printed stems onto the
          // other test's questions. Leave it unpaired instead: the per-path
          // pass may still attach the entries exactly one paper prints.
          refused.push({
            solutionFileId,
            candidates: available.map((candidate) => ({
              questionFileId: candidate.questionFileId,
              pathCoverage: candidate.pathCoverage,
              nameSimilarity: candidate.nameSimilarity,
              stemAgreement: candidate.stemAgreement,
            })),
            reason: `scores within ${AMBIGUOUS_PAIR_MARGIN} and no stem evidence distinguishes them`,
          });
          warnings.push(
            `Solutions file ${solutionFileId} fits ${best.questionFileId} and ${second.questionFileId} equally well (${best.reason} vs ${second.reason}) and the two papers print different questions; left unpaired so no working is stamped onto the wrong paper. Its entries attach only where exactly one question prints their path.`,
          );
          continue;
        }
      }
    }

    bySolutionFile.set(solutionFileId, best.questionFileId);
    byQuestionFile.set(best.questionFileId, solutionFileId);
    pairings.push({
      questionFileId: best.questionFileId,
      solutionFileId,
      reason: `${best.reason} (score=${best.score.toFixed(2)}, decided-by=${decidedBy})`,
      pathCoverage: best.pathCoverage,
      nameSimilarity: best.nameSimilarity,
      stemAgreement: best.stemAgreement,
    });
  }

  const refusedIds = new Set(refused.map((entry) => entry.solutionFileId));
  for (const solution of solutionFiles) {
    if (bySolutionFile.has(solution.fileId)) continue;
    if (refusedIds.has(solution.fileId)) continue;
    warnings.push(
      `Solutions file ${solution.fileId} has no single question paper to pair with; its entries are matched by printed path where exactly one question prints them.`,
    );
  }

  return {
    bySolutionFile,
    byQuestionFile,
    pairings,
    warnings,
    refused,
    solutionFileIds: solutionFiles.map((file) => file.fileId),
    questionFileIds: questionFiles.map((file) => file.fileId),
  };
}



