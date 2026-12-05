/**
 * QUESTION PAPER ↔ SOLUTIONS PAPER pairing.
 *
 * Documents routinely arrive as several files: one file holds the questions,
 * another holds only their hints/solutions. The two files restart their own
 * page numbering and re-print the same printed paths ("1", "42", "70(ii)").
 *
 * Identity across that pair is the PRINTED PATH — never text similarity. A
 * solutions paper re-prints the stem in its own wording (abridged, reflowed,
 * translated into a different style), so a "do the two stems share 70% of
 * their words?" test rejects perfectly valid attachments and the solution
 * block survives as a second, duplicated question. This module decides WHICH
 * two files form a pair; `resolve-entities` then joins them by exact
 * `pathKey`.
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
}

export interface PairingResult {
  /** solutionFileId → questionFileId */
  bySolutionFile: Map<string, string>;
  /** questionFileId → solutionFileId */
  byQuestionFile: Map<string, string>;
  pairings: FilePairing[];
  warnings: string[];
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
 * Path key with a trailing answer-key letter removed, or null when the key
 * does not end in one. `pathKey` is the canonical JSON array form.
 *
 * Only a TWO-segment `<serial><letter>` path is eligible. A deeper path
 * ("28","vii","a") is a real sub-part chain whose last segment happens to be a
 * letter; stripping it would silently retarget the answer onto the wrong
 * question. This matches `toAnswerKeyCandidate` in ocr-page/page-kind.
 */
export function stripAnswerKeySuffix(pathKey: string): string | null {
  let segments: unknown;
  try {
    segments = JSON.parse(pathKey);
  } catch {
    return null;
  }
  if (!Array.isArray(segments) || segments.length !== 2) return null;
  const [serial, last] = segments;
  if (typeof serial !== "string" || !/^\d+$/.test(serial.trim())) return null;
  if (typeof last !== "string" || !ANSWER_KEY_SUFFIX.test(last)) return null;
  return JSON.stringify(segments.slice(0, -1));
}

/** The answer-key letter carried as a path suffix ("a" -> "A"), else null. */
export function answerKeyFromPathSuffix(pathKey: string): string | null {
  let segments: unknown;
  try {
    segments = JSON.parse(pathKey);
  } catch {
    return null;
  }
  if (!Array.isArray(segments) || segments.length !== 2) return null;
  const [serial, last] = segments;
  if (typeof serial !== "string" || !/^\d+$/.test(serial.trim())) return null;
  if (typeof last !== "string" || !ANSWER_KEY_SUFFIX.test(last)) return null;
  return last.toUpperCase();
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

interface FileStats {
  fileId: string;
  fileName?: string | null;
  /** Distinct printed paths the file holds. */
  pathKeys: Set<string>;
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
    if (item.hasQuestionText) stats.withQuestionText += 1;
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
 * target instead of silently consuming it as a solution file — which would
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
 * Pairs each solutions file with the question paper it belongs to.
 *
 * Score = 60% name similarity + 40% path coverage. Name similarity is what
 * separates two otherwise identical papers in one batch (both printing 1..100);
 * path coverage proves the pair actually talks about the same questions. One
 * file pairs at most once — a solution paper has exactly one question paper.
 */
export function pairQuestionAndSolutionFiles(
  files: PairingFileInput[],
  items: PairingItemInput[],
): PairingResult {
  const warnings: string[] = [];
  const stats = collectStats(files, items);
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
        // "21(a)" counts as covering question 21 — the suffix is the answer.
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
      const score = 0.6 * nameSimilarity + 0.4 * pathCoverage;
      candidates.push({
        questionFileId: question.fileId,
        solutionFileId: solution.fileId,
        pathCoverage,
        nameSimilarity,
        score,
        reason: `name=${nameSimilarity.toFixed(2)} paths=${pathCoverage.toFixed(2)}`,
      });
    }
  }

  // Greedy best-first, one-to-one on both sides. Ties break on fileId so the
  // result never depends on input order.
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.solutionFileId !== b.solutionFileId) {
      return a.solutionFileId < b.solutionFileId ? -1 : 1;
    }
    return a.questionFileId < b.questionFileId ? -1 : 1;
  });

  const bySolutionFile = new Map<string, string>();
  const byQuestionFile = new Map<string, string>();
  const pairings: FilePairing[] = [];

  for (const candidate of candidates) {
    if (bySolutionFile.has(candidate.solutionFileId)) continue;
    if (byQuestionFile.has(candidate.questionFileId)) continue;
    bySolutionFile.set(candidate.solutionFileId, candidate.questionFileId);
    byQuestionFile.set(candidate.questionFileId, candidate.solutionFileId);
    pairings.push({
      questionFileId: candidate.questionFileId,
      solutionFileId: candidate.solutionFileId,
      reason: candidate.reason,
      pathCoverage: candidate.pathCoverage,
      nameSimilarity: candidate.nameSimilarity,
    });
  }

  // Two question papers in one batch print the same labels, so path coverage
  // cannot separate them: a near-tie means the attachment is a guess made by
  // file order. Say so loudly — a wrong pair silently stamps one paper's
  // answers (and re-printed stems) onto the other one.
  const rankedBySolution = new Map<
    string,
    Array<FilePairing & { score: number }>
  >();
  for (const candidate of candidates) {
    const ranked = rankedBySolution.get(candidate.solutionFileId);
    if (ranked) ranked.push(candidate);
    else rankedBySolution.set(candidate.solutionFileId, [candidate]);
  }
  for (const [solutionFileId, ranked] of rankedBySolution) {
    if (ranked.length < 2) continue;
    const [best, second] = ranked;
    if (best.score - second.score >= AMBIGUOUS_PAIR_MARGIN) continue;
    warnings.push(
      `Solutions file ${solutionFileId} fits ${best.questionFileId} and ${second.questionFileId} equally well (${best.reason} vs ${second.reason}); paired with ${bySolutionFile.get(solutionFileId) ?? "none"} — verify the attachment.`,
    );
  }

  for (const solution of solutionFiles) {
    if (bySolutionFile.has(solution.fileId)) continue;
    warnings.push(
      `Solutions file ${solution.fileId} has no question paper to pair with; its entries can only be matched inside their own file.`,
    );
  }

  return { bySolutionFile, byQuestionFile, pairings, warnings };
}
