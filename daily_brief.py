"""
Curated daily brief for askGem.

Instead of listing every headline, the brief works like a small briefing staff:

1. Collect widely: free RSS feeds plus Newsdata.io headlines.
2. Group stories: reports of the same event from different outlets are merged.
   A story covered by several outlets, or by an official source, starts higher.
3. Score (one Gemini call): every story is rated 1-5 against YOUR profile
   (brief_profile.md), and only the stories that matter are kept.
4. Read: the full article is fetched for each kept story, so the details are
   real and not guessed from a headline.
5. Write (one Gemini call): each item says what happened, why it matters to
   you, and what to watch.

That is two Gemini calls a day, which fits in the free tier. If Gemini fails,
the bot still posts the top headlines, so a brief always arrives.

Run on its own for testing:
    python daily_brief.py --check-feeds   # how many stories each feed returns
    python daily_brief.py --dry-run       # print a full brief to the terminal
"""

from __future__ import annotations

import datetime
import difflib
import html
import json
import logging
import os
import re
import sys
from pathlib import Path
from xml.etree import ElementTree as ET

import requests

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

# Settings are read when used, not at import, because main.py imports this
# module before it loads .env.
def _setting(name: str, default: str = "") -> str:
    return os.getenv(name, default)


# Your profile lives in a file that is NOT committed (this repo is public),
# set by BRIEF_PROFILE_PATH (default brief_profile.md).
EXAMPLE_PROFILE_PATH = Path(__file__).with_name("brief_profile.example.md")

# Free RSS feeds. Run `python daily_brief.py --check-feeds` after editing:
# feed addresses change, and a dead feed just returns 0 stories.
FEEDS: list[tuple[str, str]] = [
    ("CNA", "https://www.channelnewsasia.com/api/v1/rss-outbound-feed?_format=xml"),
    ("Business Times", "https://www.businesstimes.com.sg/rss/top-stories"),
    ("BBC World", "https://feeds.bbci.co.uk/news/world/rss.xml"),
    ("BBC Business", "https://feeds.bbci.co.uk/news/business/rss.xml"),
    ("Federal Reserve", "https://www.federalreserve.gov/feeds/press_all.xml"),
]

# Newsdata.io categories to pull (free plan: 200 requests/day, 10 articles each).
NEWSDATA_QUERIES: list[dict] = [
    {"category": "business"},
    {"category": "world"},
    {"category": "technology"},
    {"country": "sg"},
]

# Sources whose stories start with a higher importance hint.
OFFICIAL_SOURCES = {"federal reserve", "mas", "monetary authority of singapore"}

DESKS = ["World", "Markets", "Singapore", "Your fields"]

MAX_STORY_AGE_HOURS = 36
TOP_N = 5          # items in "Top of the day"
PER_DESK = 3       # extra items per desk, after the top five
MIN_SCORE = 3      # stories scored below this are dropped
ARTICLE_CHARS = 3000  # how much of each article the writer sees

TELEGRAM_LIMIT = 4000  # Telegram allows 4096 characters per message

HTTP_HEADERS = {"User-Agent": "askGem-daily-brief/1.0"}

# ---------------------------------------------------------------------------
# Collecting
# ---------------------------------------------------------------------------


def _text(el: ET.Element | None) -> str:
    return (el.text or "").strip() if el is not None else ""


def _strip_tags(text: str) -> str:
    text = re.sub(r"<(script|style)\b.*?</\1>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def _parse_date(value: str) -> datetime.datetime | None:
    if not value:
        return None
    try:
        dt = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        try:
            from email.utils import parsedate_to_datetime

            dt = parsedate_to_datetime(value)
        except (TypeError, ValueError):
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return dt


def parse_feed(xml_text: str, source: str) -> list[dict]:
    """Parse an RSS 2.0 or Atom feed into story dicts. Pure, no network."""
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as e:
        logger.warning("Could not parse feed %s: %s", source, e)
        return []

    stories: list[dict] = []
    atom = "{http://www.w3.org/2005/Atom}"

    for item in root.iter("item"):  # RSS
        title = _strip_tags(_text(item.find("title")))
        if not title:
            continue
        stories.append({
            "title": title,
            "summary": _strip_tags(_text(item.find("description")))[:400],
            "link": _text(item.find("link")),
            "source": source,
            "published": _parse_date(_text(item.find("pubDate"))),
        })

    for entry in root.iter(f"{atom}entry"):  # Atom
        title = _strip_tags(_text(entry.find(f"{atom}title")))
        if not title:
            continue
        link_el = entry.find(f"{atom}link")
        stories.append({
            "title": title,
            "summary": _strip_tags(_text(entry.find(f"{atom}summary")))[:400],
            "link": link_el.get("href", "") if link_el is not None else "",
            "source": source,
            "published": _parse_date(
                _text(entry.find(f"{atom}updated")) or _text(entry.find(f"{atom}published"))
            ),
        })

    return stories


def fetch_feed(source: str, url: str) -> list[dict]:
    try:
        r = requests.get(url, headers=HTTP_HEADERS, timeout=15)
        r.raise_for_status()
        return parse_feed(r.text, source)
    except Exception as e:
        logger.warning("Feed %s failed: %s", source, e)
        return []


def fetch_newsdata(params: dict) -> list[dict]:
    api_key = _setting("NEWSDATA_API_KEY")
    if not api_key:
        return []
    try:
        r = requests.get(
            "https://newsdata.io/api/1/news",
            params={"apikey": api_key, "language": "en", "size": 10, **params},
            timeout=15,
        )
        r.raise_for_status()
        return [
            {
                "title": a.get("title", "").strip(),
                "summary": (a.get("description") or "")[:400],
                "link": a.get("link", ""),
                "source": a.get("source_name") or a.get("source_id", "newsdata"),
                "published": _parse_date(a.get("pubDate", "")),
            }
            for a in r.json().get("results", [])
            if a.get("title")
        ]
    except Exception as e:
        logger.warning("Newsdata %s failed: %s", params, e)
        return []


def collect_stories() -> list[dict]:
    stories: list[dict] = []
    for source, url in FEEDS:
        stories.extend(fetch_feed(source, url))
    for params in NEWSDATA_QUERIES:
        stories.extend(fetch_newsdata(params))
    return stories


# ---------------------------------------------------------------------------
# Grouping
# ---------------------------------------------------------------------------


def _norm(title: str) -> str:
    title = title.lower()
    title = re.sub(r"[^a-z0-9 ]+", " ", title)
    return re.sub(r"\s+", " ", title).strip()


def drop_old(stories: list[dict], now: datetime.datetime | None = None) -> list[dict]:
    """Keep stories from the last MAX_STORY_AGE_HOURS (undated ones are kept)."""
    now = now or datetime.datetime.now(datetime.timezone.utc)
    cutoff = now - datetime.timedelta(hours=MAX_STORY_AGE_HOURS)
    return [s for s in stories if s.get("published") is None or s["published"] >= cutoff]


def group_stories(stories: list[dict], threshold: float = 0.6) -> list[dict]:
    """Merge reports of the same event. Pure.

    Returns clusters: {"id", "title", "summary", "links": [(source, link)],
    "sources": set, "hint"}. "hint" counts outlets, with a bonus for official
    sources, and tells the scorer how widely a story is covered.
    """
    clusters: list[dict] = []
    for s in stories:
        key = _norm(s["title"])
        match = None
        for c in clusters:
            if difflib.SequenceMatcher(None, key, c["_key"]).ratio() >= threshold:
                match = c
                break
        if match is None:
            match = {
                "_key": key,
                "title": s["title"],
                "summary": s.get("summary", ""),
                "links": [],
                "sources": set(),
            }
            clusters.append(match)
        if s.get("link") and s["link"] not in [link for _, link in match["links"]]:
            match["links"].append((s["source"], s["link"]))
        match["sources"].add(s["source"])
        if not match["summary"] and s.get("summary"):
            match["summary"] = s["summary"]

    for i, c in enumerate(clusters):
        c["id"] = i
        official = any(src.lower() in OFFICIAL_SOURCES for src in c["sources"])
        c["hint"] = len(c["sources"]) + (2 if official else 0)
        del c["_key"]
    return clusters


# ---------------------------------------------------------------------------
# Scoring
# ---------------------------------------------------------------------------


def load_profile() -> str:
    for path in (Path(_setting("BRIEF_PROFILE_PATH", "brief_profile.md")), EXAMPLE_PROFILE_PATH):
        if path.exists():
            return path.read_text(encoding="utf-8")
    return "A general reader in Singapore."


def build_scoring_prompt(profile: str, clusters: list[dict]) -> str:
    lines = [
        f'{c["id"]}. {c["title"]} | {c["summary"][:200]} | '
        f'outlets: {len(c["sources"])}, hint: {c["hint"]}'
        for c in clusters
    ]
    return (
        "You are the chief of staff deciding what reaches one person's daily brief.\n"
        "Read their profile, then rate every story below from 1 to 5:\n"
        "5 = changes their money, career plans or daily life this week\n"
        "4 = clearly relevant to them or a major world event\n"
        "3 = worth one line\n"
        "1-2 = noise for this person (celebrity, sport, local crime abroad, minor updates)\n"
        "A higher hint means more outlets or an official source covered it.\n"
        "Never keep a topic the profile says to leave out.\n"
        f"Put each story on one desk: {', '.join(DESKS)}.\n\n"
        "Reply with JSON only: a list of objects with keys "
        '"id" (int), "score" (int), "desk" (string), "why" (under 15 words).\n\n'
        f"--- Profile ---\n{profile}\n\n--- Stories ---\n" + "\n".join(lines)
    )


def parse_scores(text: str) -> dict[int, dict]:
    """Read the scorer's JSON, tolerating code fences. Pure."""
    text = text.strip()
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text)
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        m = re.search(r"\[.*\]", text, flags=re.S)
        if not m:
            return {}
        try:
            data = json.loads(m.group(0))
        except json.JSONDecodeError:
            return {}
    scores: dict[int, dict] = {}
    for row in data if isinstance(data, list) else []:
        try:
            sid = int(row["id"])
            scores[sid] = {
                "score": int(row.get("score", 0)),
                "desk": row.get("desk") if row.get("desk") in DESKS else "World",
                "why": str(row.get("why", ""))[:120],
            }
        except (KeyError, TypeError, ValueError):
            continue
    return scores


def select_stories(clusters: list[dict], scores: dict[int, dict]) -> tuple[list[dict], dict[str, list[dict]]]:
    """Pick the top stories and up to PER_DESK more per desk. Pure."""
    ranked = []
    for c in clusters:
        s = scores.get(c["id"])
        if not s or s["score"] < MIN_SCORE:
            continue
        ranked.append({**c, **s})
    ranked.sort(key=lambda c: (c["score"], c["hint"]), reverse=True)

    top = ranked[:TOP_N]
    by_desk: dict[str, list[dict]] = {d: [] for d in DESKS}
    for c in ranked[TOP_N:]:
        if len(by_desk[c["desk"]]) < PER_DESK:
            by_desk[c["desk"]].append(c)
    return top, by_desk


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------


def fetch_article_text(url: str, max_chars: int = ARTICLE_CHARS) -> str:
    """Best-effort plain text of an article. Returns "" on any failure."""
    if not url.startswith(("http://", "https://")):
        return ""
    try:
        r = requests.get(url, headers=HTTP_HEADERS, timeout=15)
        r.raise_for_status()
        if "html" not in r.headers.get("content-type", ""):
            return ""
        paragraphs = re.findall(r"<p\b[^>]*>(.*?)</p>", r.text, flags=re.S | re.I)
        text = " ".join(_strip_tags(p) for p in paragraphs)
        return text[:max_chars]
    except Exception as e:
        logger.info("Could not read article %s: %s", url, e)
        return ""


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------


def _story_block(c: dict, article: str) -> str:
    links = "\n".join(f"  link ({src}): {link}" for src, link in c["links"][:3])
    return (
        f"[{c['desk']}] {c['title']}\n"
        f"  why it was kept: {c['why']}\n"
        f"  summary: {c['summary']}\n"
        f"  article text: {article or '(not available, use the summary only)'}\n"
        f"{links}"
    )


def build_writing_prompt(
    profile: str,
    top: list[dict],
    by_desk: dict[str, list[dict]],
    articles: dict[int, str],
    market_lines: list[str],
    today: str,
) -> str:
    top_blocks = "\n\n".join(_story_block(c, articles.get(c["id"], "")) for c in top)
    desk_blocks = "\n\n".join(
        f"== {desk} ==\n" + "\n\n".join(_story_block(c, articles.get(c["id"], "")) for c in items)
        for desk, items in by_desk.items()
        if items
    )
    return (
        f"Write today's personal brief ({today}) for the person in the profile.\n"
        "Format for Telegram HTML: use only <b>, <i> and <a href=\"URL\">text</a>. "
        "No other tags, no markdown, no tables.\n\n"
        "Layout:\n"
        "<b>Top of the day</b>: numbered items, one per top story. Each item: what happened "
        "with the key number or date, then why it matters to this person, then what to watch.\n"
        "Then one short section per desk that has stories, one or two sentences per item.\n"
        "<b>Markets</b>: two or three sentences on the market data below.\n\n"
        "Rules:\n"
        "- Use only facts in the article text or summary. Never invent numbers.\n"
        "- If a claim comes from one side (a government, a company), say who claims it.\n"
        "- Link each item to one of its given links, and use no other links.\n"
        "- Plain, clear sentences. No hype words. No emoji.\n"
        "- Keep the whole brief under 3,000 characters.\n\n"
        f"--- Profile ---\n{profile}\n\n"
        f"--- Market data ---\n" + "\n".join(market_lines) + "\n\n"
        f"--- Top stories ---\n{top_blocks}\n\n"
        f"--- More by desk ---\n{desk_blocks or '(none)'}"
    )


_ALLOWED_TAG_RE = re.compile(r'</?(?:b|i)>|<a\s+href="(https?://[^"]+)">|</a>')


def sanitize_telegram_html(text: str, allowed_links: set[str]) -> str:
    """Keep <b>, <i> and <a> tags whose URL came from our own sources. Pure.

    Everything else is escaped, so Telegram never rejects the message and
    the model cannot add links we did not give it. A refused link keeps its
    words and loses only the tag.
    """
    stash: list[str] = []
    link_stack: list[bool] = []  # True = this open <a> was kept

    def keep(m: re.Match) -> str:
        tag = m.group(0)
        if tag.startswith("<a"):
            ok = m.group(1) in allowed_links
            link_stack.append(ok)
            if not ok:
                return ""
        elif tag == "</a>":
            if not link_stack or not link_stack.pop():
                return ""
        stash.append(tag)
        return f"\x00T{len(stash) - 1}\x00"

    marked = _ALLOWED_TAG_RE.sub(keep, text.replace("\x00", ""))
    safe = html.escape(marked, quote=False)
    for i, tag in enumerate(stash):
        safe = safe.replace(f"\x00T{i}\x00", tag)
    # Close any kept link the model left open, then any open <b> or <i>,
    # because Telegram rejects a message with unclosed tags.
    safe += "</a>" * sum(link_stack)
    for tag in ("b", "i"):
        missing = safe.count(f"<{tag}>") - safe.count(f"</{tag}>")
        safe += f"</{tag}>" * max(missing, 0)
    return safe


def split_message(text: str, limit: int = TELEGRAM_LIMIT) -> list[str]:
    """Split on paragraph breaks so each part fits in one Telegram message. Pure."""
    parts: list[str] = []
    current = ""
    for para in text.split("\n\n"):
        candidate = f"{current}\n\n{para}" if current else para
        if len(candidate) <= limit:
            current = candidate
            continue
        if current:
            parts.append(current)
        while len(para) > limit:
            parts.append(para[:limit])
            para = para[limit:]
        current = para
    if current:
        parts.append(current)
    return parts


def fallback_brief(clusters: list[dict], today: str, n: int = 8) -> str:
    """Headlines only, ranked by coverage, for when Gemini is unavailable."""
    ranked = sorted(clusters, key=lambda c: c["hint"], reverse=True)[:n]
    lines = [f"<b>Daily brief, {html.escape(today)}</b>", "", "The AI summary is unavailable today. Most-covered headlines:"]
    for i, c in enumerate(ranked, 1):
        title = html.escape(c["title"])
        if c["links"]:
            lines.append(f'{i}. <a href="{html.escape(c["links"][0][1])}">{title}</a>')
        else:
            lines.append(f"{i}. {title}")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Putting it together (blocking: call through asyncio.to_thread)
# ---------------------------------------------------------------------------


def _gemini_text(client, model: str, prompt: str, json_mode: bool = False) -> str:
    from google.genai import types

    config = types.GenerateContentConfig(
        temperature=0.2 if json_mode else 0.4,
        max_output_tokens=8192,
        response_mime_type="application/json" if json_mode else None,
    )
    response = client.models.generate_content(model=model, contents=prompt, config=config)
    return (response.text or "").strip()


def generate_brief(client, market_lines: list[str] | None = None) -> list[str]:
    """Build the brief and return it as Telegram-ready message parts."""
    today = datetime.datetime.now(
        datetime.timezone(datetime.timedelta(hours=8))
    ).strftime("%A %d %B %Y")
    market_lines = market_lines or []

    clusters = group_stories(drop_old(collect_stories()))
    logger.info("Daily brief: %d stories after grouping", len(clusters))
    if not clusters:
        return [f"<b>Daily brief, {today}</b>\n\nNo news sources answered today."]

    profile = load_profile()
    try:
        scores = parse_scores(
            _gemini_text(client, _setting("BRIEF_SCORING_MODEL", "gemini-2.5-flash-lite"), build_scoring_prompt(profile, clusters), json_mode=True)
        )
        top, by_desk = select_stories(clusters, scores)
        if not top:
            raise ValueError("scorer kept no stories")

        kept = top + [c for items in by_desk.values() for c in items]
        articles = {c["id"]: fetch_article_text(c["links"][0][1]) for c in top if c["links"]}
        prompt = build_writing_prompt(profile, top, by_desk, articles, market_lines, today)
        body = _gemini_text(client, _setting("BRIEF_WRITING_MODEL", "gemini-2.5-flash"), prompt)
        allowed = {link for c in kept for _, link in c["links"]}
        text = f"<b>Daily brief, {html.escape(today)}</b>\n\n" + sanitize_telegram_html(body, allowed)
    except Exception as e:
        logger.warning("Daily brief AI step failed, sending headlines only: %s", e)
        text = fallback_brief(clusters, today)

    return split_message(text)


# ---------------------------------------------------------------------------
# Command line
# ---------------------------------------------------------------------------


def _cli() -> None:
    from dotenv import load_dotenv

    load_dotenv()
    logging.basicConfig(level=logging.INFO)

    if "--check-feeds" in sys.argv:
        for source, url in FEEDS:
            print(f"{len(fetch_feed(source, url)):>3} stories  {source}")
        for params in NEWSDATA_QUERIES:
            print(f"{len(fetch_newsdata(params)):>3} stories  Newsdata {params}")
        return

    if "--dry-run" in sys.argv:
        from google import genai

        client = genai.Client(api_key=os.environ["GEMINI_API_KEY"])
        for part in generate_brief(client):
            print(part)
            print("-" * 40)
        return

    print(__doc__)


if __name__ == "__main__":
    _cli()
