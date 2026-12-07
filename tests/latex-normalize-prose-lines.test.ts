import { describe, expect, it } from "vitest";
import {
  normalizeMathAndChemistry,
  normalizeProseLineBreaks,
} from "../src/features/shared/components/question-card/rendering/latexNormalize";

describe("normalizeProseLineBreaks", () => {
  it("turns a \\\\ separator between two inline math spans into a newline", () => {
    expect(normalizeProseLineBreaks(String.raw`$a = 3$ \\ $b = 4$`)).toBe(
      "$a = 3$\n$b = 4$",
    );
  });

  it("turns a lone \\ separator between two spans into a newline", () => {
    expect(normalizeProseLineBreaks(String.raw`$a = 3$ \ $b = 4$`)).toBe(
      "$a = 3$\n$b = 4$",
    );
  });

  it("unwraps several separators on one line", () => {
    expect(
      normalizeProseLineBreaks(String.raw`$a$ \\ $b$ \\ $c$ \\ foci $= x$`),
    ).toBe("$a$\n$b$\n$c$\nfoci $= x$");
  });

  it("turns a separator with no spaces between two spans into a newline", () => {
    expect(normalizeMathAndChemistry(String.raw`$a = 3$\\$b = 4$`)).toBe(
      "$a = 3$\n$b = 4$",
    );
  });

  it("turns a separator glued to a capitalised word into a newline", () => {
    expect(
      normalizeProseLineBreaks(String.raw`total 7 members\\These are arranged`),
    ).toBe("total 7 members\nThese are arranged");
  });

  it("turns a separator glued to a protected math placeholder into a newline", () => {
    const ph = "\u0000abc123\u0000MATH_0\u0000abc123\u0000";
    expect(normalizeProseLineBreaks(String.raw`**Hints:**\\${ph}`)).toBe(
      `**Hints:**\n${ph}`,
    );
  });

  it("leaves a doubled lowercase command alone", () => {
    const text = String.raw`\\frac{1}{2}`;
    expect(normalizeProseLineBreaks(text)).toBe(text);
  });

  it("drops slashes that sit before a real newline", () => {
    const input = "$a = 3$ \\\\\n$b = 4$";
    expect(normalizeProseLineBreaks(input)).toBe("$a = 3$\n$b = 4$");
  });

  it("drops a trailing separator at the end of the text", () => {
    expect(normalizeProseLineBreaks(String.raw`$a = 3$ \\`)).toBe("$a = 3$");
  });

  it("leaves protected math placeholders alone", () => {
    // Contract: this stage runs on PROSE ONLY, after protectMathBlocks().
    // Math is already a placeholder here, so its "\\" can never be touched.
    const placeholder = "\u0000abc123\u0000MATH_0\u0000abc123\u0000";
    const text = `${placeholder} \\\\ ${placeholder}`;
    expect(normalizeProseLineBreaks(text)).toBe(
      `${placeholder}\n${placeholder}`,
    );
  });

  it("leaves LaTeX commands untouched", () => {
    const text = String.raw`\alpha + \ce{H2O} + \textbf{Hints:}`;
    expect(normalizeProseLineBreaks(text)).toBe(text);
  });

  it("leaves Markdown escapes untouched", () => {
    const text = String.raw`a \_ b \* c \$ d \{ e`;
    expect(normalizeProseLineBreaks(text)).toBe(text);
  });

  it("does not treat a Windows path as a separator", () => {
    const text = String.raw`C:\Users\name`;
    expect(normalizeProseLineBreaks(text)).toBe(text);
  });
});

describe("normalizeMathAndChemistry prose line breaks", () => {
  it("repairs the multi-step solution that used \\\\ as a line break", () => {
    const input = String.raw`**Hints:** This is hyperbola: $\frac{x^2}{\frac{144}{16}} - \frac{y^2}{\frac{144}{9}} = 1$ \\ $a = 3$ and $b = 4$ \\ foci $= (\pm ae, 0)$`;

    const out = normalizeMathAndChemistry(input);

    expect(out.split("\n")).toHaveLength(3);
    expect(out).not.toContain(String.raw`\\`);
    expect(out).toContain(String.raw`$\dfrac{x^2}{\dfrac{144}{16}}`);
    expect(out.endsWith("foci $= (\\pm ae, 0)$")).toBe(true);
  });

  it("does not turn a closed display block + \\\\ prose break into a broken display", () => {
    const input = String.raw`**Hints:** $$\int x dx$$\\Put $y = x$`;

    const out = normalizeMathAndChemistry(input);

    expect(out).toContain(String.raw`$$\int x dx$$`);
    expect(out).toContain("Put $y = x$");
    expect(out).not.toContain("$$y");
  });

  it("does not corrupt a display block that follows a prose break", () => {
    const input = String.raw`$a$\\Put $$x = 1$$`;

    const out = normalizeMathAndChemistry(input);

    expect(out).toContain("$a$\nPut");
    expect(out).toContain(String.raw`$$x = 1$$`);
    expect(out).not.toContain("$$Put");
  });

  it("still repairs a display block that lost a closing dollar", () => {
    const out = normalizeMathAndChemistry(String.raw`$$\frac{1}{2}$`);

    expect(out).toContain(String.raw`$$\dfrac{1}{2}$$`);
  });

  it("still repairs an inline span that gained an extra dollar", () => {
    const out = normalizeMathAndChemistry(String.raw`$\frac{1}{2}$$`);

    expect(out).toContain(String.raw`$$\dfrac{1}{2}$$`);
  });

  it("keeps alignment rows working after the prose repair", () => {
    const input = String.raw`$a = 3$ \\ $b = 4$
$$\begin{aligned} x &= 1 \\ y &= 2 \end{aligned}$$`;

    const out = normalizeMathAndChemistry(input);

    expect(out).toContain(String.raw`$a = 3$` + "\n" + String.raw`$b = 4$`);
    expect(out).toContain(String.raw`x &= 1 \\ y &= 2`);
  });
});
