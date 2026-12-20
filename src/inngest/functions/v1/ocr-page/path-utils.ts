/**
 * Pure, dependency-free helpers for the V1 PATH-BASED entity identity.
 *
 * A path is the chain of verbatim printed labels from the top of the
 * document hierarchy down to an entity, e.g. ["4", "ii"] = parent question 4,
 * sub-question (ii). Labels are NEVER rewritten into numbers â€” but for
 * MATCHING across stages/pages they are canonicalized lightly:
 * surrounding parens/brackets, trailing dots/colons and padding are
 * stripped, case is folded. Roman "ii" and arabic "2" remain distinct
 * kinds (they usually denote different nesting levels).
 *
 * No imports: this module must stay safe for any tool to use.
 */

/** Strips decoration the printer put around a label: "(ii)", "[2]", "4.", "Q.7)"â€¦ */
export function canonicalizeSegment(raw: string): string {
  return raw
    .trim()
    .replace(/^[\(\[\{]+/, "")
    .replace(/[\)\]\}\.:,]+\s*$/, "")
    .trim()
    // Common question-marker prefixes printed before the number:
    // "Q.7", "Q7", "Question 4".
    .replace(/^(?:question|ques|q)\b[\.\:\s]*/i, "")
    .trim()
    .toLowerCase();
}

/**
 * A printed label at the very START of a text block: "(ii) The past tense",
 * "{iii} working", "iv) reason", "[2] find x", "12. Find x". Only roman and
 * arabic markers count, because a printed "(a)" can also be an answer key.
 *
 * Such a marker is IDENTITY, not continuation text: content that prints one
 * opens its own labelled entity.
 */
const LEADING_PRINTED_LABEL_RE =
  /^\s*(?:\(\s*((?:[ivx]{1,6})|\d{1,3})\s*\)|\[\s*((?:[ivx]{1,6})|\d{1,3})\s*\]|\{\s*((?:[ivx]{1,6})|\d{1,3})\s*\}|((?:[ivx]{1,6})|\d{1,3})\s*[).:])\s+/i;

/** Splits "(ii) The past tense" into its printed label and the rest. */
export function splitLeadingPrintedLabel(
  text: string | null | undefined,
): { label: string; rest: string } | null {
  if (typeof text !== "string") return null;
  const match = LEADING_PRINTED_LABEL_RE.exec(text);
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? match[3] ?? match[4];
  if (!raw) return null;
  return { label: raw.toLowerCase(), rest: text.slice(match[0].length).trim() };
}

/**
 * Canonical identity key of a path (stable join key across stages, pages,
 * figures and answer rows). Empty/missing paths share the "" key â€” that's
 * the "unlabeled continuation entity" slot, and callers MUST treat it as
 * at-most-one-entity-per-page (ambiguity is a hard error).
 */
export function pathKey(path: string[] | null | undefined): string {
  const segments = (path ?? []).map(canonicalizeSegment).filter(Boolean);
  return JSON.stringify(segments);
}

export type PathKey = string;

/**
 * Synthetic one-segment path addressing the page-TOP continuation FRAGMENT
 * (startState.obj), whose content carries no printed path. Stage 2 boxes
 * for such a fragment are keyed under this slot; the stitcher re-binds them
 * to the paired item's real path after the merge. The "@" prefix cannot
 * collide with a printed label (a printed segment is never "@"-prefixed
 * after canonicalization).
 */
export const START_FRAGMENT_SLOT = "@start";

/** Parses a pathKey back into its canonical segments. */
export function segmentsFromKey(key: PathKey): string[] {
  try {
    const parsed = JSON.parse(key);
    if (Array.isArray(parsed)) {
      return parsed.filter((s): s is string => typeof s === "string");
    }
  } catch {
    // fall through
  }
  return [];
}

export function samePath(
  a: string[] | null | undefined,
  b: string[] | null | undefined,
): boolean {
  return pathKey(a) === pathKey(b);
}

/** True when `prefix` is an ancestor chain of `full` (both canonical). */
export function isPrefixPath(
  prefix: string[] | null | undefined,
  full: string[] | null | undefined,
): boolean {
  const p = segmentsFromKey(pathKey(prefix));
  const f = segmentsFromKey(pathKey(full));
  if (p.length === 0) return false;
  if (p.length > f.length) return false;
  return p.every((segment, index) => segment === f[index]);
}

/** True when the canonical chain of `child` is exactly `parent` + one segment. */
export function isDirectChildPath(
  parent: string[] | null | undefined,
  child: string[] | null | undefined,
): boolean {
  const p = segmentsFromKey(pathKey(parent));
  const c = segmentsFromKey(pathKey(child));
  return c.length === p.length + 1 && isPrefixPath(p, c);
}

/**
 * Builds the ancestor-extended path for an entity whose page printed only a
 * visible suffix. The suffix's overlapping trailing
 * segments with `ancestorContext` are expected NOT to overlap â€” the context
 * provides the missing ancestors.
 *
 * Returns null when the two clearly conflict (first printed segment already
 * exists in the ancestor chain at a different depth) â€” caller then keeps the
 * printed path as-is and flags for review instead of fabricating a path.
 */
export function extendPath(
  ancestorContext: string[] | null | undefined,
  visibleSuffix: string[] | null | undefined,
): string[] | null {
  const base = segmentsFromKey(pathKey(ancestorContext));
  const suffixSegments = (visibleSuffix ?? [])
    .map(canonicalizeSegment)
    .filter(Boolean);
  if (suffixSegments.length === 0) return null;

  // A suffix that re-prints its full chain IS a complete path.
  if (suffixSegments.length > base.length) return suffixSegments;

  // The suffix must not duplicate a segment already at some level of base.
  if (suffixSegments.some((segment) => base.includes(segment))) return null;

  return [...base, ...suffixSegments];
}

/**
 * Strips the printer's decoration from a label while PRESERVING CASE. Case is
 * meaningful for nesting: papers commonly print an outer part in upper roman
 * ("VI") and its inner part in lower roman ("ii"), so folding case before
 * comparing kinds erases the only signal that says which level a label belongs
 * to. `pathKey` still folds case for identity.
 */
function normalizePrintedLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^[\(\[\{]+/, "")
    .replace(/[\)\]\}\.:,]+\s*$/, "")
    .trim()
    .replace(/^(?:question|ques|q)\b[\.\:\s]*/i, "")
    .trim();
}

/**
 * Nesting depth of a label kind. Arabic serials sit at the top; roman/alpha
 * parts nest below them, and a lower-case part nests below its upper-case
 * sibling ("VI" -> "ii"). Used only to decide whether a label printed without
 * its ancestors is a CHILD of the open chain (never to renumber anything).
 */
const LABEL_KIND_DEPTH: Record<LabelKind, number> = {
  arabic: 0,
  upperRoman: 1,
  lowerRoman: 2,
  upperAlpha: 3,
  lowerAlpha: 4,
  other: Number.POSITIVE_INFINITY,
};

function isSubLabelKind(kind: LabelKind): boolean {
  return (
    kind === "upperRoman" ||
    kind === "lowerRoman" ||
    kind === "upperAlpha" ||
    kind === "lowerAlpha"
  );
}

/**
 * Inherit resolution for a page that prints only the tail of a label chain
 * (visibleSuffix only printed on the page). Returns the fully-extended path, or null when no
 * confident interpretation exists.
 *
 * Hypotheses, in order:
 *  1. COMPLETE RE-PRINT â€” the suffix is itself a full path beginning a new
 *     top-level item ("5" printed after ["4","ii"]) â€” accepted only when
 *     the top-level label plainly advances (same raw kind, increasing value).
 *  2. SIBLING â€” the single printed segment advances a level of the base.
 *     The DEEPEST matching level is tried first ("(ii)" after ["4","i"] ->
 *     ["4","ii"]), then shallower ancestors ("(VII)" after ["28","VI","ii"]
 *     pops back to ["28","VII"]). Raw kinds are compared so upper/lower case
 *     encodes nesting.
 *  3. CHILD â€” a single roman/alpha label printed under a shallower kind is a
 *     sub-part of the open chain: ["28"] + "(II)" -> ["28","II"]. This is the
 *     common "serial printed with its first sub-part" page ("28. (I) ...").
 *  4. DEEPER SUFFIX â€” k>=2 printed segments are the deepest k levels under
 *     the base's trimmed ancestor chain.
 */
export function inheritPath(
  base: string[] | null | undefined,
  visibleSuffix: string[] | null | undefined,
): string[] | null {
  const baseSegments = (base ?? [])
    .map(normalizePrintedLabel)
    .filter(Boolean);
  const suffixSegments = (visibleSuffix ?? [])
    .map(normalizePrintedLabel)
    .filter(Boolean);
  if (suffixSegments.length === 0 || baseSegments.length === 0) return null;

  const suffixKind = labelKind(suffixSegments[0]);
  const suffixValue = labelValue(suffixSegments[0]);

  // Hypothesis 1: suffix is a complete path that starts a NEW item.
  if (suffixSegments.length <= baseSegments.length) {
    const topKind = labelKind(baseSegments[0]);
    const baseValue = labelValue(baseSegments[0]);
    if (
      topKind === suffixKind &&
      baseValue !== null &&
      suffixValue !== null &&
      suffixValue > baseValue
    ) {
      return suffixSegments;
    }
  }

  if (suffixSegments.length === 1) {
    // Hypothesis 2: single printed segment = sibling of an ancestor level.
    // Deepest first, then walk up: a paper that prints "(VII)" after
    // "(VI)(ii)" means VII is a sibling of VI, not of ii.
    for (let depth = baseSegments.length - 1; depth >= 0; depth--) {
      const baseKind = labelKind(baseSegments[depth]);
      if (baseKind !== suffixKind) continue;
      const baseValue = labelValue(baseSegments[depth]);
      if (baseValue === null || suffixValue === null) continue;
      if (suffixValue > baseValue) {
        return [...baseSegments.slice(0, depth), suffixSegments[0]];
      }
      // Same label re-printed at the deepest level: treat as continuation
      // WITH the base unchanged.
      if (suffixValue === baseValue && depth === baseSegments.length - 1) {
        return [...baseSegments];
      }
    }

    // Hypothesis 3: a deeper label kind under the open chain. Only roman/
    // alpha sub-labels qualify: an arabic serial is a top-level advance (or a
    // regression we must reject), never a child.
    const lastKind = labelKind(baseSegments[baseSegments.length - 1]);
    if (
      isSubLabelKind(suffixKind) &&
      LABEL_KIND_DEPTH[suffixKind] > LABEL_KIND_DEPTH[lastKind]
    ) {
      return [...baseSegments, suffixSegments[0]];
    }
    return null;
  }

  // Hypothesis 4: deeper suffix â€” trimmed ancestor chain + suffix.
  const ancestors = baseSegments.slice(
    0,
    baseSegments.length - suffixSegments.length + 1,
  );
  if (ancestors.length === 0) return null;
  const ancestorKeys = new Set(ancestors.map(canonicalizeSegment));
  if (suffixSegments.some((segment) => ancestorKeys.has(canonicalizeSegment(segment)))) {
    return null;
  }
  return [...ancestors, ...suffixSegments];
}

// ---------------------------------------------------------------------------
// Label kind detection & sequence reasoning (for continuation sanity checks)
// ---------------------------------------------------------------------------

export type LabelKind =
  | "arabic"
  | "lowerRoman"
  | "upperRoman"
  | "lowerAlpha"
  | "upperAlpha"
  | "other";

export function labelKind(segment: string): LabelKind {
  const raw = segment.trim();
  if (/^\d+$/.test(raw)) return "arabic";
  const folded = canonicalizeSegment(segment);
  if (!folded) return "other";
  if (/^[ivxlcdm]+$/i.test(folded)) {
    // Single letters that are far more likely alphabetic sub-question labels
    // (c, d, l, m) than roman numerals; i/v/x sequences are treated as roman.
    const isUpper =
      raw === raw.toUpperCase() && /[A-Z]/.test(raw) ? true : false;
    if (folded.length >= 2 || "ivx".includes(folded)) {
      return isUpper ? "upperRoman" : "lowerRoman";
    }
    return isUpper ? "upperAlpha" : "lowerAlpha";
  }
  if (/^[a-z]$/.test(folded)) {
    if (/^[A-Z]$/.test(raw)) return "upperAlpha";
    return "lowerAlpha";
  }
  if (/^[A-Z]$/.test(raw)) return "upperAlpha";
  return "other";
}

const ROMAN_VALUES: Record<string, number> = {
  i: 1,
  v: 5,
  x: 10,
  l: 50,
  c: 100,
  d: 500,
  m: 1000,
};

export function labelValue(segment: string): number | null {
  const s = canonicalizeSegment(segment);
  const kind = labelKind(s);
  if (kind === "arabic") {
    const value = parseInt(s, 10);
    return Number.isFinite(value) ? value : null;
  }
  if (kind === "lowerRoman" || kind === "upperRoman") {
    const lower = s.toLowerCase();
    let total = 0;
    for (let i = 0; i < lower.length; i++) {
      const current = ROMAN_VALUES[lower[i]];
      const next = ROMAN_VALUES[lower[i + 1]] ?? 0;
      total += current < next ? -current : current;
    }
    return total > 0 && total < 4000 ? total : null;
  }
  if (kind === "lowerAlpha" || kind === "upperAlpha") {
    return s.charCodeAt(0) - 96;
  }
  return null;
}

const ROMAN_NUMERALS: [number, string][] = [
  [1000, "m"],
  [900, "cm"],
  [500, "d"],
  [400, "cd"],
  [100, "c"],
  [90, "xc"],
  [50, "l"],
  [40, "xl"],
  [10, "x"],
  [9, "ix"],
  [5, "v"],
  [4, "iv"],
  [1, "i"],
];

export function romanLabel(value: number, upper = false): string | null {
  if (value <= 0 || value >= 4000) return null;
  let remaining = value;
  let out = "";
  for (const [numeralValue, numeral] of ROMAN_NUMERALS) {
    while (remaining >= numeralValue) {
      out += numeral;
      remaining -= numeralValue;
    }
  }
  return upper ? out.toUpperCase() : out;
}

/** Suggests the label for `value` in the same style as `referenceSegment`. */
export function labelInKind(referenceSegment: string, value: number): string | null {
  const kind = labelKind(referenceSegment);
  switch (kind) {
    case "arabic":
      return String(value);
    case "lowerRoman":
      return romanLabel(value, false);
    case "upperRoman":
      return romanLabel(value, true);
    case "lowerAlpha":
      return value >= 1 && value <= 26 ? String.fromCharCode(96 + value) : null;
    case "upperAlpha":
      return value >= 1 && value <= 26 ? String.fromCharCode(64 + value) : null;
    default:
      return null;
  }
}

export { canonicalizeSegment as canonicalLabel };

/**
 * Human-readable display of a path: "4", "4(ii)", "4(ii)b".
 */
export function formatPathDisplay(path: string[] | null | undefined): string {
  const segments = (path ?? []).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return "";
  const [first, ...rest] = segments;
  return `${first}${rest.map((s) => `(${s})`).join("")}`;
}

/**
 * Sanitizes path segments for use inside a storage filename.
 * Only [a-z0-9-] survive; empty/ambiguous segments become "x".
 */
export function segmentsForFilename(
  path: string[] | null | undefined,
): string {
  const cleaned = (path ?? [])
    .map((s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 12))
    .filter(Boolean);
  if (cleaned.length === 0) return "unlabeled";
  return cleaned.join("-").slice(0, 80) || "unlabeled";
}


