import { describe, expect, it } from "vitest";
import { INDICES, formatMarketMessage, parseYahooChart, safeNarrative } from "../src/market";

const empty = () => Object.fromEntries(INDICES.map(([n]) => [n, null]));

describe("parseYahooChart", () => {
  it("uses the last two closes and skips gaps", () => {
    const q = parseYahooChart({ chart: { result: [{ indicators: { quote: [{ close: [100, null, 102, 101] }] } }] } });
    expect(q?.close).toBe(101);
    expect(q?.changePct).toBeCloseTo(-0.98, 2);
  });
  it("uses the latest price when the day's close is still empty", () => {
    const day = 86400;
    const chart = (at: number) => ({
      chart: {
        result: [
          {
            meta: { regularMarketPrice: 110, regularMarketTime: at, gmtoffset: 28800 },
            timestamp: [day, 2 * day, 3 * day],
            indicators: { quote: [{ close: [90, 100, null] }] },
          },
        ],
      },
    });
    expect(parseYahooChart(chart(3 * day + 3600))).toEqual({ close: 110, changePct: 10, at: (3 * day + 3600) * 1000 });
    // A price from the same day as the last close adds nothing.
    expect(parseYahooChart(chart(2 * day + 3600))?.close).toBe(100);
  });
  it("returns null with too little data", () => {
    expect(parseYahooChart({ chart: { result: [] } })).toBeNull();
  });
});

describe("formatMarketMessage", () => {
  it("formats like the Python version", () => {
    const indices = { ...empty(), "S&P 500": { close: 5000, changePct: 1.234 }, NASDAQ: { close: 16000, changePct: -0.5 } };
    const out = formatMarketMessage(
      indices,
      { Bitcoin: { price: 60000, changePct: 2 } },
      [{ title: "Big <deal> & co", link: "http://e.com/a" }],
      "",
      new Date("2026-12-28T05:00:00Z"),
    );
    expect(out).toContain("S&P 500: 5,000.00  ▲ +1.23%");
    expect(out).toContain("NASDAQ: 16,000.00  ▼ -0.50%");
    expect(out).toContain("  Dow Jones: N/A");
    expect(out).toContain("Bitcoin: $60,000.00");
    expect(out).toContain('<a href="http://e.com/a">Big &lt;deal&gt; &amp; co</a>');
    expect(out).not.toContain("Market Commentary");
  });
  it("keeps the model's links and escapes everything else", () => {
    expect(safeNarrative('Up <a href="https://x.com/y">on news</a> & hope <script>')).toBe(
      'Up <a href="https://x.com/y">on news</a> &amp; hope &lt;script&gt;',
    );
  });
});
