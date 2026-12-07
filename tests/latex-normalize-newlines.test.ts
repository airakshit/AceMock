import { describe, expect, it } from "vitest";
import {
  normalizeMathAndChemistry,
  restoreLiteralNewlines,
} from "../src/features/shared/components/question-card/rendering/latexNormalize";

describe("restoreLiteralNewlines", () => {
  it("converts a literal \\n followed by a word", () => {
    expect(restoreLiteralNewlines(String.raw`a\nNow`, "N")).toBe("a\nNow");
  });

  it("converts a literal \\n followed by a non-word character", () => {
    // Regression: the exception list used to start with "|", so an empty
    // alternative + \b "matched" \n before any non-word char and left it
    // as literal text (notably before a display-math $$ opener).
    expect(restoreLiteralNewlines(String.raw`a\n$$x$$`, "N")).toBe("a\n$$x$$");
  });

  it("converts every separator in a multi-line solution", () => {
    expect(
      restoreLiteralNewlines(
        String.raw`one\n$20\,\Omega$ and $5\,\Omega$\n$$R = 4\,\Omega$$`,
        "N",
      ),
    ).toBe("one\n$20\\,\\Omega$ and $5\\,\\Omega$\n$$R = 4\\,\\Omega$$");
  });

  it("keeps \\n-prefixed macros intact", () => {
    const s = String.raw`$x \neq y$, $\nabla f$, $\nu$, $\notin$`;
    expect(restoreLiteralNewlines(s, "N")).toBe(s);
  });
});

describe("normalizeMathAndChemistry literal newlines", () => {
  it("does not let a literal \\n before $$ break the display block", () => {
    const input = String.raw`Hints: $a$ and $b$ are in parallel\n$$R = \frac{a \times b}{a + b}$$`;
    const out = normalizeMathAndChemistry(input);

    expect(out).not.toContain(String.raw`\n`);
    expect(out).toContain(
      String.raw`$$R = \dfrac{a \times b}{a + b}$$`,
    );
  });
});
