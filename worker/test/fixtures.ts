/** Realistic-sized fake feeds and pages for the brief's tests and CPU check. */

const TOPICS = [
  "Fed holds rates steady as inflation cools",
  "MAS keeps Singapore dollar policy unchanged",
  "Oil prices jump after supply cut in the Gulf",
  "Visa launches agent payments pilot in Asia",
  "Singapore GDP growth beats forecasts in fourth quarter",
  "China exports slow as tariffs bite",
  "Nvidia shares slide on export curbs",
  "DBS raises savings rates for young customers",
  "Polymarket volumes surge ahead of US vote",
  "Japan yen weakens past 160 to the dollar",
  "Celebrity couple announce engagement in Paris",
  "Premier League club sacks manager after losses",
  "Police warn of new phone scam targeting seniors",
  "Stablecoin rules take effect in Hong Kong",
  "JPMorgan expands Singapore tech hiring",
];

function cdata(s: string): string {
  return `<![CDATA[${s}]]>`;
}

export function fakeRss(source: string, items = 60, now = Date.now()): string {
  const out: string[] = [`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${source}</title>`];
  for (let i = 0; i < items; i++) {
    const topic = TOPICS[i % TOPICS.length] ?? "News";
    const title = i < TOPICS.length ? topic : `${topic} - update ${i}`;
    const desc = `<p>${topic}. ${"Analysts said the move could affect markets across Asia and beyond, with more details expected later this week. ".repeat(3)}</p><img src="x.jpg"/>`;
    out.push(
      `<item><title>${cdata(title)}</title><link>https://news.example/${source.replace(/\s/g, "").toLowerCase()}/${i}</link>` +
        `<description>${cdata(desc)}</description><pubDate>${new Date(now - i * 1800_000).toUTCString()}</pubDate>` +
        `<guid>https://news.example/${i}</guid><category>Business</category></item>`,
    );
  }
  out.push("</channel></rss>");
  return out.join("\n");
}

export function fakeAtom(source: string, items = 20, now = Date.now()): string {
  const out = [`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>${source}</title>`];
  for (let i = 0; i < items; i++) {
    out.push(
      `<entry><title>Federal Reserve press release ${i}: ${TOPICS[i % 3]}</title><link href="https://fed.example/${i}"/>` +
        `<updated>${new Date(now - i * 3600_000).toISOString()}</updated><summary>Statement on policy &amp; rates.</summary></entry>`,
    );
  }
  out.push("</feed>");
  return out.join("\n");
}

export function fakeNewsdata(n = 10, now = Date.now()) {
  return {
    status: "success",
    results: Array.from({ length: n }, (_, i) => ({
      title: `${TOPICS[(i * 3) % TOPICS.length]} (wire ${i})`,
      description: "A wire report with a few sentences of detail about the event and what officials said.",
      link: `https://wire.example/${i}`,
      source_name: `Wire ${i % 4}`,
      pubDate: new Date(now - i * 900_000).toISOString().slice(0, 19).replace("T", " "),
    })),
  };
}

/** An article page of about 200 KB: navigation, scripts, then real paragraphs. */
export function fakeArticle(): string {
  const nav = `<nav>${'<a href="/x">Section</a>'.repeat(400)}</nav>`;
  const script = `<script>${"var a=1;".repeat(8000)}</script>`;
  const paras = Array.from(
    { length: 40 },
    (_, i) =>
      `<p class="body">Paragraph ${i}: the central bank said on Tuesday that it would keep its policy unchanged, citing slower inflation and steady growth across the region.</p>`,
  ).join("\n");
  return `<!doctype html><html><head><title>Story</title>${script}</head><body>${nav}<article>${paras}</article>${"<div>footer</div>".repeat(2000)}</body></html>`;
}
