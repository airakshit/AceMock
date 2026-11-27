// Read models returned by repositories for queries
// Accessed by: repositories and services

/**
 * What a mock test is scoped to. Mirrors the `mock_test_scope` PG enum and
 * the hierarchy rules enforced by `mock_test_scope_reference_check`:
 * `ioe_model` / `miscellaneous` carry no curriculum ids, `subject` adds the
 * subject, `section` adds subject + section, `chapter` adds all three.
 */
export type MockTestScope =
  | "ioe_model"
  | "subject"
  | "section"
  | "chapter"
  | "miscellaneous";

export interface MockTestListItemProjection {
  id: string;
  name: string;
  totalMarks: number;
  negativePercentagePerQuestion: number;
  durationSeconds: number;
  /** Attempts a student may take; 0 = unlimited. */
  maxAttempts: number;
  /** True when the attempt runs without a countdown or auto-submit. */
  allowUntimed: boolean;
  instructions: string | null;
  questionCount: number;
  /** True when the test was assembled through the admin panel. */
  byAdmin: boolean;
  scope: MockTestScope;
  subjectId: string | null;
  sectionId: string | null;
  chapterId: string | null;
  createdAt: Date;
  updatedAt: Date;
  creatorName?: string | null;
  creatorEmail?: string | null;
}

export interface MockTestQuestionItemProjection {
  id: string;
  questionId: string;
  position: number;
  /** Null when the page carried no question text — never a placeholder. */
  question: string | null;
  marks: number;
  difficulty: "easy" | "medium" | "hard";
  options: Array<{
    key: string;
    text: string | null;
    /** Storage path of the cropped option diagram; null when none. */
    diagram: string | null;
  }>;
  /** Null when the question has no printed key / cross-checked answer. */
  correctOption: string | null;
  hint?: string | null;
  solution?: string | null;
  /** Comma-separated storage paths (TEXT column). */
  questionDiagram?: string | null;
  solutionDiagram?: string | null;
  documentTitle?: string | null;
}

export interface MockTestDetailsProjection extends MockTestListItemProjection {
  questions: MockTestQuestionItemProjection[];
}


/**
 * Read model for mock test attempt questions with passages.
 * Questions are grouped by passage for efficient UI rendering.
 */
export interface MockTestAttemptQuestionsProjection {
  questions: MockAttemptQuestionProjection[];
  passages: MockAttemptPassageProjection[];
}

export interface MockAttemptQuestionProjection {
  id: string; // mock_tests_questions.id (the link record)
  questionId: string; // questions.id
  position: number;
  /** Null when the page carried no question text — never a placeholder. */
  question: string | null;
  marks: number;
  difficulty: "easy" | "medium" | "hard";
  options: Array<{
    key: string;
    text: string | null;
    /** Storage path of the cropped option diagram; null when none. */
    diagram: string | null;
  }>;
  /** Comma-separated storage paths (TEXT column). */
  questionDiagram?: string | null;
  passageId?: string | null;
  passagePosition?: number | null; // Position within the passage group
  /** Solution/explanation text. */
  solution?: string | null;
  /** Solution diagram storage path or URL. */
  solutionDiagram?: string | null;
}

export interface MockAttemptPassageProjection {
  id: string;
  content: string;
  questionIds: string[]; // questions.id that belong to this passage
}

/**
 * Read model for a mock test attempt with its metadata
 */
export interface MockTestAttemptProjection {
  id: string;
  mockTestId: string;
  userId: string;
  status: "in_progress" | "completed";
  submittedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Read model for a single attempt answer
 */
export interface MockAttemptAnswerProjection {
  id: string;
  attemptId: string;
  questionId: string;
  selectedOption: "A" | "B" | "C" | "D";
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Attempt history (My History feature)
// ---------------------------------------------------------------------------

/** Raw attempt row joined with its mock test configuration. */
export interface AttemptMetaProjection {
  id: string;
  mockTestId: string;
  mockTestName: string;
  status: "in_progress" | "completed";
  startedAt: Date;
  submittedAt: Date | null;
  durationSeconds: number;
  totalMarks: number;
  negativePercentagePerQuestion: number;
}

/** Answer row used while scoring an attempt. */
export interface AttemptAnswerRowProjection {
  attemptId: string;
  questionId: string;
  selectedOption: string;
}

/** Question row used while scoring/reviewing an attempt. */
export interface AttemptQuestionRowProjection {
  mockTestId: string;
  questionId: string;
  position: number;
  /** Null when the page carried no question text — never a placeholder. */
  question: string | null;
  options: Array<{
    key: string;
    text: string | null;
    /** Storage path of the cropped option diagram; null when none. */
    diagram: string | null;
  }>;
  marks: number;
  /** Null when the question has no printed key / cross-checked answer. */
  correctOption: string | null;
}

/** Aggregated, scored summary of one attempt. */
export interface AttemptHistoryItemProjection {
  id: string;
  mockTestId: string;
  mockTestName: string;
  status: "in_progress" | "completed";
  startedAt: Date;
  submittedAt: Date | null;
  durationSeconds: number;
  totalMarks: number;
  negativePercentagePerQuestion: number;
  totalQuestions: number;
  attemptedCount: number;
  unattemptedCount: number;
  correctCount: number;
  incorrectCount: number;
  /** Earned marks: +marks per correct, −marks×penalty% per wrong. */
  scoreMarks: number;
  /** correct ÷ attempted, in percent (0 when nothing was attempted). */
  accuracyPercent: number;
}

/** Per-question review of a completed attempt. */
export interface AttemptDetailQuestionProjection {
  position: number;
  questionId: string;
  /** Null when the page carried no question text — never a placeholder. */
  question: string | null;
  options: Array<{
    key: string;
    text: string | null;
    /** Storage path of the cropped option diagram; null when none. */
    diagram: string | null;
  }>;
  selectedOption: string | null;
  /** Null when the question has no printed key / cross-checked answer. */
  correctOption: string | null;
  isCorrect: boolean;
  marks: number;
  marksAwarded: number;
}

/**
 * Single question with full review data (correct answer, user answer, marks).
 * Maps to the prebuilt QuestionCard's expected interface.
 */
export interface ReviewQuestionResult extends MockAttemptQuestionProjection {
  /** Passage this question belongs to, with sibling question IDs. */
  passage: MockAttemptPassageProjection | null;
  /** Option the user selected (or null if skipped). */
  selectedOption: string | null;
  /** The correct option key — null when the question has no answer key. */
  correctOption: string | null;
  /** Whether the user's answer was correct. */
  isCorrect: boolean;
  /** Marks awarded (positive for correct, negative for wrong, 0 for unattempted). */
  marksAwarded: number;
  /** Subject for the question (defaults to "General"). */
  subject?: string;
  /** Negative marks for wrong answer (from test config). */
  negativeMarks?: number;
}

/** Index item in the review summary: minimal question status. */
export interface AttemptReviewIndexItem {
  questionId: string;
  position: number;
  status: "correct" | "incorrect" | "unattempted";
}

/** Full breakdown of a single completed attempt. */
export interface AttemptDetailsProjection {
  attempt: AttemptHistoryItemProjection;
  questions: AttemptDetailQuestionProjection[];
}
