import { describe, expect, it } from "vitest";
import {
  normalizeMathAndChemistry,
  normalizeMatrixMath,
} from "../src/features/shared/components/question-card/rendering/latexNormalize";

const matrix =
  String.raw`\begin{bmatrix} 2x + 3y &= 7 \\ 4x - y &= 5 \end{bmatrix}`;

/** Inline math: a single `$` on each side. */
const inline = (body: string) => "$" + body + "$";
/** Display math: `$$` on each side. */
const display = (body: string) => "$$" + body + "$$";

describe("normalizeMatrixMath", () => {
  describe("delimiter preservation", () => {
    it("keeps a single-dollar (inline) matrix inline", () => {
      expect(normalizeMatrixMath(inline(matrix))).toBe(inline(matrix));
    });

    it("keeps a double-dollar (display) matrix in display", () => {
      expect(normalizeMatrixMath(display(matrix))).toBe(display(matrix));
    });

    it("keeps an inline expression containing a matrix inline", () => {
      const source = inline(`${matrix} + x`);
      expect(normalizeMatrixMath(source)).toBe(source);
    });

    it("keeps a display expression containing a matrix in display", () => {
      const source = display(`${matrix} + x`);
      expect(normalizeMatrixMath(source)).toBe(source);
    });

    it("adds display delimiters only when the matrix has none", () => {
      expect(normalizeMatrixMath(matrix)).toBe(display(matrix));
    });
  });

  describe("delimiter repair", () => {
    it("completes a lone opening single dollar as inline math", () => {
      expect(normalizeMatrixMath("$" + matrix)).toBe(inline(matrix));
    });

    it("completes a lone closing single dollar as inline math", () => {
      expect(normalizeMatrixMath(matrix + "$")).toBe(inline(matrix));
    });

    it("completes a lone opening double dollar as display math", () => {
      expect(normalizeMatrixMath("$$" + matrix)).toBe(display(matrix));
    });

    it("completes a lone closing double dollar as display math", () => {
      expect(normalizeMatrixMath(matrix + "$$")).toBe(display(matrix));
    });

    it("repairs a single-dollar open against a double-dollar close as display", () => {
      expect(normalizeMatrixMath("$" + matrix + "$$")).toBe(display(matrix));
    });

    it("repairs a double-dollar open against a single-dollar close as display", () => {
      expect(normalizeMatrixMath("$$" + matrix + "$")).toBe(display(matrix));
    });
  });

  describe("row and column repair", () => {
    it("repairs single-backslash row breaks only when enabled", () => {
      const corrupted = String.raw`\begin{bmatrix}2x + 3y = 7 \ 4x - y = 5\end{bmatrix}`;
      const repaired = String.raw`\begin{bmatrix}2x + 3y = 7 \\ 4x - y = 5\end{bmatrix}`;

      expect(normalizeMatrixMath(corrupted)).toBe(display(corrupted));
      expect(normalizeMatrixMath(corrupted, true)).toBe(display(repaired));
    });

    it("repairs single-backslash row breaks followed by a newline", () => {
      const corrupted =
        String.raw`\begin{matrix}a+b=c ` +
        "\\" +
        "\n" +
        String.raw`x+y=z\end{matrix}`;
      const repaired =
        String.raw`\begin{matrix}a+b=c ` +
        "\\\\" +
        "\n" +
        String.raw`x+y=z\end{matrix}`;

      expect(normalizeMatrixMath(corrupted, true)).toBe(display(repaired));
    });

    it("reduces repeated column separators only when enabled", () => {
      const corrupted = String.raw`\begin{bmatrix}a && b \\ c &&& d\end{bmatrix}`;
      const repaired = String.raw`\begin{bmatrix}a & b \\ c & d\end{bmatrix}`;

      expect(normalizeMatrixMath(corrupted)).toBe(display(corrupted));
      expect(normalizeMatrixMath(corrupted, true)).toBe(display(repaired));
    });

    it("repairs rows and columns inside inline math without promoting it", () => {
      const corrupted = inline(
        String.raw`\begin{bmatrix}a && b \ c &&& d\end{bmatrix}`,
      );
      const repaired = inline(
        String.raw`\begin{bmatrix}a & b \\ c & d\end{bmatrix}`,
      );

      expect(normalizeMatrixMath(corrupted, true)).toBe(repaired);
    });

    it("repairs rows and columns inside display math without demoting it", () => {
      const corrupted = display(
        String.raw`\begin{matrix}a && b \ c &&& d\end{matrix}`,
      );
      const repaired = display(
        String.raw`\begin{matrix}a & b \\ c & d\end{matrix}`,
      );

      expect(normalizeMatrixMath(corrupted, true)).toBe(repaired);
    });

    it("preserves existing row breaks, LaTeX commands, and escaped ampersands", () => {
      const content = String.raw`\begin{matrix}\alpha && \text{A \& B} \\ x &&& y\end{matrix}`;
      const repaired = String.raw`\begin{matrix}\alpha & \text{A \& B} \\ x & y\end{matrix}`;

      expect(normalizeMatrixMath(content, true)).toBe(display(repaired));
    });
  });

  describe("non-matrix content", () => {
    it("leaves non-matrix content unchanged", () => {
      const text = String.raw`$\frac{1}{2} + x$`;
      expect(normalizeMatrixMath(text)).toBe(text);
    });
  });
});

describe("normalizeMathAndChemistry matrix delimiters", () => {
  it("preserves an inline matrix through the shared pipeline", () => {
    const source = inline(matrix);
    expect(normalizeMathAndChemistry(source)).toContain(source);
  });

  it("preserves a display matrix through the shared pipeline", () => {
    const source = display(matrix);
    expect(normalizeMathAndChemistry(source)).toContain(source);
  });

  it("repairs an inline matrix through the pipeline without promoting it", () => {
    const corrupted = inline(
      String.raw`\begin{bmatrix}a && b \ c &&& d\end{bmatrix}`,
    );
    const repaired = inline(
      String.raw`\begin{bmatrix}a & b \\ c & d\end{bmatrix}`,
    );

    const normalized = normalizeMathAndChemistry(corrupted, {
      shouldRepairRowsAndColumns: true,
    });

    expect(normalized).toContain(repaired);
    expect(normalized).not.toContain(display(
      String.raw`\begin{bmatrix}a & b \\ c & d\end{bmatrix}`,
    ));
  });
});
