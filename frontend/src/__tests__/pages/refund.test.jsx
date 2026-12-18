import { formatCurrency } from "../../utils/formatCurrency";

describe("formatCurrency", () => {
  test("formats XLM with stroop precision and locale", () => {
    expect(formatCurrency(150.1234567, "XLM", "en-US")).toBe("150.1234567 XLM");
    expect(formatCurrency(150.5, "XLM", "fr-FR")).toBe("150,5 XLM");
  });

  test("formats USDC with asset code", () => {
    expect(formatCurrency(150.25, "USDC", "en-US")).toBe("150.25 USDC");
  });

  test("handles missing currency fallback", () => {
    expect(formatCurrency(150.5, null, "en-US")).toBe("150.5");
  });
});
