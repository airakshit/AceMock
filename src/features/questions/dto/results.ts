// Contains the payload for result of server action or service.

import { SignedUrlResponseObject } from "@/features/shared/storage-service";
import {
  BookmarkedQuestionProjection,
  CurriculumOptionsProjection,
  QuestionDetailsProjection,
  ReportedQuestionProjection,
} from "./projections";
import { DocumentWithQuestionCountProjection } from "@/features/documents/dto/projections";
import { QuestionOptionKey, QuestionReportType } from "../types";

/**
 * Service result for creating a question, returning the generated question ID
 * and signed URLs for any diagram uploads.
 */
export interface CreateQuestionResult {
  questionId: string;
  files: SignedUrlResponseObject[];
}

/**
 * Action / service envelope result for fetching recent questions.
 */
export interface GetRecentQuestionsResult {
  questions: QuestionDetailsProjection[]
}

/**
 * Action / service envelope result for fetching recent documents for filtering.
 */
export interface GetRecentDocumentsResult {
  documents: DocumentWithQuestionCountProjection[]
}

/**
 * Action / service envelope result for the curriculum used by cascading
 * subject → section → chapter selectors (mock test scope picker & filters).
 */
export interface GetCurriculumOptionsResult {
  curriculum: CurriculumOptionsProjection;
}

/**
 * Result of bookmarking a question. Idempotent: when the user already
 * had the question bookmarked, `alreadyBookmarked` is true and the
 * existing bookmark is returned.
 */
export interface CreateQuestionBookmarkResult {
  bookmarkId: string;
  questionId: string;
  alreadyBookmarked: boolean;
}

/**
 * Result of removing a bookmark. `removed` is false when the user had
 * no bookmark for the question (idempotent no-op).
 */
export interface RemoveQuestionBookmarkResult {
  questionId: string;
  removed: boolean;
}

/**
 * Result of reporting a question. Idempotent per report category:
 * reporting the same category twice returns the original report with
 * `alreadyReported` set to true.
 */
export interface CreateQuestionReportResult {
  reportId: string;
  questionId: string;
  reportType: QuestionReportType;
  alreadyReported: boolean;
}

/**
 * One cursor-paginated page of bookmarked questions.
 * `nextCursor` is null once the list is exhausted; it must be passed
 * back verbatim to fetch the following page.
 */
export interface GetBookmarkedQuestionsResult {
  questions: BookmarkedQuestionProjection[];
  nextCursor: string | null;
  hasMore: boolean;
}

/**
 * Revealed solution for a single bookmarked question — includes the
 * correct option and any written solution / solution diagram.
 */
export interface GetQuestionSolutionResult {
  questionId: string;
  /** Null when the question has no printed key / cross-checked answer. */
  correctOption: QuestionOptionKey | null;
  solution: string | null;
  /** Signed URL for the solution diagram, when one exists. */
  solutionDiagramUrl: string | null;
}

/**
 * One cursor-paginated admin page of reported questions, newest reported
 * question first. `nextCursor` is null once the list is exhausted; it must
 * be passed back verbatim to fetch the following page.
 *
 * Reports are already rolled up — `questions[i].reports` carries the
 * categories, counts, and latest detail for that question within the
 * active filter window.
 */
export interface SearchReportedQuestionsResult {
  questions: ReportedQuestionProjection[];
  nextCursor: string | null;
  hasMore: boolean;
}

/**
 * Rollup powering the reports page header: totals plus one entry per
 * report category.
 *
 * Both maps are keyed by *every* `question_report_type_enum` value and
 * zero-filled, so the UI can render all six categories without fallbacks
 * and a category with no reports still shows as 0 rather than vanishing.
 *
 * `questionCountByType` is distinct questions (the "how many questions are
 * affected" view the admin triages by); `reportCountByType` is raw report
 * rows, so a question reported six times counts once against its type and
 * six times in total.
 */
export interface QuestionReportsSummaryResult {
  totalReports: number;
  totalReportedQuestions: number;
  questionCountByType: Record<QuestionReportType, number>;
  reportCountByType: Record<QuestionReportType, number>;
}
