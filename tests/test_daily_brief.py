"""Unit tests for the pure helpers in daily_brief.py (no network, no API keys)."""

import datetime

import daily_brief as db

RSS = """<?xml version="1.0"?>
<rss version="2.0"><channel>
  <item>
    <title>Fed raises rates by a quarter point</title>
    <link>https://example.com/fed</link>
    <description>&lt;p&gt;The Fed raised rates to 4%.&lt;/p&gt;</description>
    <pubDate>Mon, 28 Dec 2026 01:00:00 GMT</pubDate>
  </item>
  <item><title></title><link>https://example.com/empty</link></item>
</channel></rss>"""

ATOM = """<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>MAS sets out AI plans</title>
    <link href="https://example.com/mas"/>
    <summary>New sandbox.</summary>
    <updated>2026-12-28T02:00:00Z</updated>
  </entry>
</feed>"""


def test_parse_feed_rss_strips_html_and_skips_empty_titles():
    stories = db.parse_feed(RSS, "Test")
    assert len(stories) == 1
    s = stories[0]
    assert s["title"] == "Fed raises rates by a quarter point"
    assert s["summary"] == "The Fed raised rates to 4%."
    assert s["link"] == "https://example.com/fed"
    assert s["published"].year == 2026


def test_parse_feed_atom():
    stories = db.parse_feed(ATOM, "Atom")
    assert stories[0]["title"] == "MAS sets out AI plans"
    assert stories[0]["link"] == "https://example.com/mas"


def test_parse_feed_bad_xml_returns_empty():
    assert db.parse_feed("<rss><broken>", "Bad") == []


def test_drop_old_keeps_recent_and_undated():
    now = datetime.datetime(2026, 12, 28, 12, tzinfo=datetime.timezone.utc)
    stories = [
        {"title": "new", "published": now - datetime.timedelta(hours=2)},
        {"title": "old", "published": now - datetime.timedelta(days=3)},
        {"title": "undated", "published": None},
    ]
    kept = [s["title"] for s in db.drop_old(stories, now)]
    assert kept == ["new", "undated"]


def test_group_stories_merges_same_event_and_boosts_official():
    stories = [
        {"title": "Fed raises interest rates by a quarter point", "link": "https://a.com/1", "source": "BBC Business"},
        {"title": "Fed raises interest rates by quarter point", "link": "https://b.com/2", "source": "Federal Reserve"},
        {"title": "Singapore factory output jumps 10.8%", "link": "https://c.com/3", "source": "CNA"},
    ]
    clusters = db.group_stories(stories)
    assert len(clusters) == 2
    fed = clusters[0]
    assert len(fed["links"]) == 2
    assert fed["hint"] == 2 + 2  # two outlets + official bonus
    assert clusters[1]["hint"] == 1


def test_parse_scores_handles_code_fences_and_bad_rows():
    text = '```json\n[{"id": 0, "score": 5, "desk": "Markets", "why": "rates"}, {"id": "x"}, {"id": 1, "score": 2, "desk": "Nope"}]\n```'
    scores = db.parse_scores(text)
    assert scores[0] == {"score": 5, "desk": "Markets", "why": "rates"}
    assert scores[1]["desk"] == "World"  # unknown desk falls back
    assert "x" not in scores


def test_parse_scores_garbage_returns_empty():
    assert db.parse_scores("not json at all") == {}


def _cluster(i, hint=1):
    return {"id": i, "title": f"t{i}", "summary": "", "links": [], "sources": {"s"}, "hint": hint}


def test_select_stories_drops_low_scores_and_caps_desks():
    clusters = [_cluster(i) for i in range(12)]
    scores = {i: {"score": 5 if i < 5 else 4, "desk": "World", "why": ""} for i in range(10)}
    scores[10] = {"score": 2, "desk": "World", "why": ""}  # below MIN_SCORE
    top, by_desk = db.select_stories(clusters, scores)
    assert [c["id"] for c in top] == [0, 1, 2, 3, 4]
    assert len(by_desk["World"]) == db.PER_DESK
    kept = {c["id"] for c in top} | {c["id"] for c in by_desk["World"]}
    assert 10 not in kept and 11 not in kept


def test_sanitize_keeps_known_links_and_basic_tags():
    out = db.sanitize_telegram_html(
        '<b>Top</b> rates <a href="https://a.com/1">rose</a> & <script>x</script>',
        {"https://a.com/1"},
    )
    assert out == '<b>Top</b> rates <a href="https://a.com/1">rose</a> &amp; &lt;script&gt;x&lt;/script&gt;'


def test_sanitize_drops_unknown_link_but_keeps_words():
    out = db.sanitize_telegram_html('see <a href="https://evil.com">this</a> now', {"https://a.com/1"})
    assert out == "see this now"


def test_sanitize_closes_unclosed_tags():
    out = db.sanitize_telegram_html('<b>bold <a href="https://a.com/1">link', {"https://a.com/1"})
    assert out.endswith("</a></b>")


def test_split_message_respects_limit():
    text = "\n\n".join(["x" * 30] * 10)
    parts = db.split_message(text, limit=100)
    assert all(len(p) <= 100 for p in parts)
    assert "".join(p.replace("\n", "") for p in parts) == "x" * 300


def test_fallback_brief_ranks_by_coverage():
    clusters = [_cluster(0, hint=1), _cluster(1, hint=3)]
    clusters[1]["links"] = [("BBC", "https://a.com/1")]
    out = db.fallback_brief(clusters, "Monday")
    assert out.index("t1") < out.index("t0")
    assert '<a href="https://a.com/1">t1</a>' in out
