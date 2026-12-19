import { describe, expect, it } from "vitest";
import {
  normalizeMathAndChemistry,
  wrapCeChains,
} from "../src/features/shared/components/question-card/rendering/latexNormalize";

describe("wrapCeChains", () => {
  it("wraps a simple formula", () => {
    expect(wrapCeChains(String.raw`\ce{NH3}`)).toBe(
      String.raw`$\ce{NH3}$`,
    );
  });

  it("wraps an isotope formula with nested braces as one command", () => {
    expect(wrapCeChains(String.raw`\ce{^{76}Ge_{32}}`)).toBe(
      String.raw`$\ce{^{76}Ge_{32}}$`,
    );
  });

  it("wraps a charged ion with nested braces as one command", () => {
    expect(wrapCeChains(String.raw`\ce{Li^{2+}}`)).toBe(
      String.raw`$\ce{Li^{2+}}$`,
    );
  });

  it("wraps a polyatomic ion with nested charge braces", () => {
    expect(wrapCeChains(String.raw`\ce{SO4^{2-}}`)).toBe(
      String.raw`$\ce{SO4^{2-}}$`,
    );
  });

  it("keeps a comparison chain in a single span", () => {
    expect(wrapCeChains(String.raw`\ce{A} < \ce{B} < \ce{C}`)).toBe(
      String.raw`$\ce{A} < \ce{B} < \ce{C}$`,
    );
  });

  it("keeps a reaction-arrow chain in a single span", () => {
    expect(wrapCeChains(String.raw`\ce{A} -> \ce{B}`)).toBe(
      String.raw`$\ce{A} -> \ce{B}$`,
    );
  });

  it("does not treat an escaped \\ce as a command", () => {
    const escaped = "\\\\ce{X}";
    expect(wrapCeChains(escaped)).toBe(escaped);
  });
});

describe("normalizeMathAndChemistry chemistry delimiters", () => {
  it("keeps a bare simple formula inline instead of promoting it to display", () => {
    expect(
      normalizeMathAndChemistry(String.raw`\ce{P2O5} is an anhydride of`),
    ).toBe(String.raw`$\ce{P2O5}$ is an anhydride of`);
  });

  it("preserves nested isotope braces end to end", () => {
    expect(
      normalizeMathAndChemistry(String.raw`An isotone of \ce{^{76}Ge_{32}} is`),
    ).toBe(String.raw`An isotone of $\ce{^{76}Ge_{32}}$ is`);
  });

  it("preserves nested charge braces end to end", () => {
    expect(
      normalizeMathAndChemistry(String.raw`For \ce{Li^{2+}}, $Z = 3$`),
    ).toBe(String.raw`For $\ce{Li^{2+}}$, $Z = 3$`);
  });

  it("does not double-wrap an already delimited formula", () => {
    expect(normalizeMathAndChemistry(String.raw`$\ce{Li^{2+}}$`)).toBe(
      String.raw`$\ce{Li^{2+}}$`,
    );
  });

  it("does not promote a bare chem formula to display", () => {
    expect(
      normalizeMathAndChemistry(String.raw`C_6H_{14} is an alkane`),
    ).toBe(String.raw`$\ce{C6H14}$ is an alkane`);
  });

  it("keeps a comparison chain as one inline span", () => {
    expect(
      normalizeMathAndChemistry(String.raw`\ce{A} < \ce{B} < \ce{C}`),
    ).toBe(String.raw`$\ce{A} < \ce{B} < \ce{C}$`);
  });

  it("does not create nested dollars when a bare command wraps protected math", () => {
    expect(
      normalizeMathAndChemistry(
        String.raw`\underline{Atomic weight $= E \times 2$}`,
      ),
    ).toBe(String.raw`\underline{Atomic weight $= E \times 2$}`);
  });
});
