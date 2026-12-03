#!/usr/bin/env python3
"""Read-only SEO & Webmaster audit for CardapioFC (GSC + Bing Webmaster Tools)."""

import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

GSC_SITE = "sc-domain:cardapiofc.com"
GSC_QUOTA_PROJECT = "cardapiofutebol"
BING_API_BASE = "https://ssl.bing.com/webmaster/api.svc/json"
BING_KEY_PATH = Path.home() / ".config" / "bing-webmaster" / "api_key"
DEFAULT_SITEMAP_URL = "https://cardapiofc.com/sitemap.xml"

PRIORITY_ALWAYS_INSPECT = [
    "https://cardapiofc.com/",
    "https://cardapiofc.com/about/",
    "https://cardapiofc.com/pt-br/",
    "https://cardapiofc.com/en-gb/",
    "https://cardapiofc.com/en-ie/",
    "https://cardapiofc.com/pt-pt/",
    "https://cardapiofc.com/es-ar/",
    "https://cardapiofc.com/en-us/",
    "https://cardapiofc.com/zh-cn/",
    "https://cardapiofc.com/ja/",
]

GOOGLEBOT_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def check_live_redirects():
    opener = urllib.request.build_opener(_NoRedirectHandler())
    targets = [
        {"url": "http://cardapiofc.com/", "kind": "http_to_https", "expected_prefix": "https://cardapiofc.com/"},
        {"url": "https://cardapiofc.com/pt", "kind": "legacy_root", "expected_prefix": "/pt-br/"},
        {"url": "https://cardapiofc.com/es", "kind": "legacy_root", "expected_prefix": "/es-ar/"},
        {"url": "https://cardapiofc.com/zh", "kind": "legacy_root", "expected_prefix": "/zh-cn/"},
        {"url": "https://cardapiofc.com/fr", "kind": "legacy_root", "expected_prefix": "/"},
        {"url": "https://cardapiofc.com/ar", "kind": "legacy_root", "expected_prefix": "/"},
        {"url": "https://cardapiofc.com/hi", "kind": "legacy_root", "expected_prefix": "/"},
    ]
    results = []
    for t in targets:
        url = t["url"]
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": GOOGLEBOT_UA})
        status = None
        location = None
        err = None
        try:
            with opener.open(req, timeout=15) as resp:
                status = resp.status
                location = resp.headers.get("Location")
        except urllib.error.HTTPError as e:
            status = e.code
            location = e.headers.get("Location") if e.headers else None
        except Exception as exc:
            err = str(exc)

        ok = False
        if err is None and status == 301 and location:
            if t["kind"] == "http_to_https":
                ok = location.startswith(t["expected_prefix"])
            else:
                ok = location == t["expected_prefix"] or location.endswith(t["expected_prefix"])

        results.append({
            "url": url,
            "kind": t["kind"],
            "expected": f"301 -> {t['expected_prefix']}",
            "status": status,
            "location": location,
            "ok": ok,
            "error": err,
        })
    return results


def parse_bing_date(val):
    if not isinstance(val, str):
        return str(val)
    m = re.search(r"/Date\((-?\d+)", val)
    if not m:
        return val
    ms = int(m.group(1))
    dt = datetime.datetime.fromtimestamp(ms / 1000.0, tz=datetime.timezone.utc)
    return dt.strftime("%Y-%m-%d")


def parse_iso_date(val):
    if not val or not isinstance(val, str):
        return None
    try:
        return datetime.datetime.fromisoformat(val.replace("Z", "+00:00")).date()
    except ValueError:
        return None


def get_gsc_token():
    out = subprocess.check_output(
        ["gcloud", "auth", "application-default", "print-access-token"],
        stderr=subprocess.PIPE,
    )
    return out.decode().strip()


def get_bing_api_key():
    if not BING_KEY_PATH.exists():
        raise FileNotFoundError(f"Bing API key file not found at {BING_KEY_PATH}")
    key = BING_KEY_PATH.read_text(encoding="utf-8").strip()
    if not key:
        raise ValueError(f"Bing API key file is empty at {BING_KEY_PATH}")
    return key


def gsc_request(token, url, payload=None):
    headers = {
        "Authorization": f"Bearer {token}",
        "x-goog-user-project": GSC_QUOTA_PROJECT,
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    method = "POST" if payload is not None else "GET"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"GSC HTTP {e.code} on {url}: {body[:400]}")


def gsc_query(token, site, payload):
    site_enc = urllib.parse.quote(site, safe="")
    url = f"https://www.googleapis.com/webmasters/v3/sites/{site_enc}/searchAnalytics/query"
    return gsc_request(token, url, payload)


def gsc_inspect_url(token, site, inspection_url):
    url = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect"
    payload = {"inspectionUrl": inspection_url, "siteUrl": site}
    return gsc_request(token, url, payload)


def bing_call(api_key, method, params=None):
    q = {"apikey": api_key}
    if params:
        q.update(params)
    url = f"{BING_API_BASE}/{method}?" + urllib.parse.urlencode(q)
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = json.loads(resp.read().decode("utf-8"))
            if isinstance(raw, dict) and "ErrorCode" in raw:
                ec = raw.get("ErrorCode")
                msg = raw.get("Message")
                raise RuntimeError(f"Bing API {method} ErrorCode={ec} Message={msg}")
            return raw.get("d", raw) if isinstance(raw, dict) else raw
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Bing HTTP {e.code} on {method}: {body[:300]}")
    except urllib.error.URLError as e:
        raise RuntimeError(f"Bing network error on {method}: {e.reason}")


def fetch_xml(url):
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "CardapioFC-SEO-Audit/1.0", "Accept": "application/xml,text/xml"},
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.read()


def parse_sitemap_locs(xml_bytes):
    root = ET.fromstring(xml_bytes)
    tag = root.tag.lower()
    locs = []
    is_index = tag.endswith("sitemapindex")
    for elem in root.iter():
        if elem.tag.lower().endswith("loc") and elem.text:
            locs.append(elem.text.strip())
    return is_index, locs


def discover_sitemap_urls(sitemap_url=DEFAULT_SITEMAP_URL, max_child_sitemaps=4):
    discovered = {
        "locale_roots": [],
        "blog_urls": [],
        "content_urls": [],
        "errors": [],
        "child_sitemaps_checked": [],
    }
    all_urls = []
    try:
        root_bytes = fetch_xml(sitemap_url)
        is_index, locs = parse_sitemap_locs(root_bytes)
        if is_index:
            # Prefer a diverse slice: default/pt, en, es, fr or first 4 child sitemaps
            preferred = []
            for hint in ["/pt/", "/en/", "/es/", "/fr/", "/ar/"]:
                for sm in locs:
                    if hint in sm and sm not in preferred:
                        preferred.append(sm)
                        break
            for sm in locs:
                if len(preferred) >= max_child_sitemaps:
                    break
                if sm not in preferred:
                    preferred.append(sm)
            for child in preferred[:max_child_sitemaps]:
                discovered["child_sitemaps_checked"].append(child)
                try:
                    c_bytes = fetch_xml(child)
                    c_idx, c_locs = parse_sitemap_locs(c_bytes)
                    if not c_idx:
                        all_urls.extend(c_locs)
                except Exception as exc:
                    discovered["errors"].append(f"{child}: {exc}")
        else:
            all_urls.extend(locs)
    except Exception as exc:
        discovered["errors"].append(f"{sitemap_url}: {exc}")
        return discovered

    locale_pat = re.compile(r"^https://cardapiofc\.com/([a-z]{2}(?:-[a-z]{2})?)/?$")
    blog_pat = re.compile(r"^https://cardapiofc\.com/(?:[a-z]{2}(?:-[a-z]{2})?/)?blog/[^/]+/?$")
    data_pat = re.compile(
        r"^https://cardapiofc\.com/(?:[a-z]{2}(?:-[a-z]{2})?/)?"
        r"(?:leagues|ligas|teams|times|equipos|equipes|matches|jogos|partidos|matchs|match|team)/[^/]+/"
    )

    for u in all_urls:
        if locale_pat.match(u) and u not in discovered["locale_roots"]:
            discovered["locale_roots"].append(u)
        elif blog_pat.match(u) and u not in discovered["blog_urls"]:
            discovered["blog_urls"].append(u)
        elif data_pat.match(u) and u not in discovered["content_urls"]:
            discovered["content_urls"].append(u)

    return discovered


def build_inspection_list(limit, discovered):
    urls = []

    def add(u):
        if u and u not in urls and len(urls) < limit:
            urls.append(u)

    for u in PRIORITY_ALWAYS_INSPECT:
        add(u)

    for u in discovered.get("locale_roots", []):
        add(u)

    for u in discovered.get("blog_urls", [])[:4]:
        add(u)

    for u in discovered.get("content_urls", [])[:4]:
        add(u)

    return urls[:limit]


def summarize_gsc_totals(rows):
    if not rows:
        return {"clicks": 0, "impressions": 0, "ctr": 0.0, "position": 0.0}
    r = rows[0]
    return {
        "clicks": r.get("clicks", 0),
        "impressions": r.get("impressions", 0),
        "ctr": r.get("ctr", 0.0),
        "position": r.get("position", 0.0),
    }


def format_gsc_rows(rows):
    out = []
    for r in rows:
        out.append({
            "key": r["keys"][0] if r.get("keys") else "",
            "clicks": r.get("clicks", 0),
            "impressions": r.get("impressions", 0),
            "ctr": r.get("ctr", 0.0),
            "position": r.get("position", 0.0),
        })
    return out


def compute_movers(cur_rows, prev_rows, limit=10):
    cur_map = {r["key"]: r for r in cur_rows}
    prev_map = {r["key"]: r for r in prev_rows}
    all_keys = set(cur_map.keys()) | set(prev_map.keys())
    diffs = []
    for k in all_keys:
        c_imp = cur_map.get(k, {}).get("impressions", 0)
        p_imp = prev_map.get(k, {}).get("impressions", 0)
        c_clk = cur_map.get(k, {}).get("clicks", 0)
        p_clk = prev_map.get(k, {}).get("clicks", 0)
        diffs.append({
            "key": k,
            "cur_clicks": c_clk,
            "prev_clicks": p_clk,
            "delta_clicks": c_clk - p_clk,
            "cur_impressions": c_imp,
            "prev_impressions": p_imp,
            "delta_impressions": c_imp - p_imp,
        })
    gainers = sorted(
        [d for d in diffs if d["delta_impressions"] > 0 or d["delta_clicks"] > 0],
        key=lambda x: (x["delta_clicks"], x["delta_impressions"]),
        reverse=True,
    )[:limit]
    losers = sorted(
        [d for d in diffs if d["delta_impressions"] < 0 or d["delta_clicks"] < 0],
        key=lambda x: (x["delta_clicks"], x["delta_impressions"]),
    )[:limit]
    return {"gainers": gainers, "losers": losers}


def collect_gsc_data(token, days, inspect_limit, skip_inspect):
    today = datetime.date.today()
    end_date = today - datetime.timedelta(days=2)
    start_date = end_date - datetime.timedelta(days=days - 1)
    prev_end = start_date - datetime.timedelta(days=1)
    prev_start = prev_end - datetime.timedelta(days=days - 1)

    site_enc = urllib.parse.quote(GSC_SITE, safe="")
    sitemaps_resp = gsc_request(
        token, f"https://www.googleapis.com/webmasters/v3/sites/{site_enc}/sitemaps"
    )

    cur_totals = summarize_gsc_totals(
        gsc_query(token, GSC_SITE, {"startDate": str(start_date), "endDate": str(end_date)}).get("rows", [])
    )
    prev_totals = summarize_gsc_totals(
        gsc_query(token, GSC_SITE, {"startDate": str(prev_start), "endDate": str(prev_end)}).get("rows", [])
    )

    cur_queries = format_gsc_rows(
        gsc_query(
            token,
            GSC_SITE,
            {"startDate": str(start_date), "endDate": str(end_date), "dimensions": ["query"], "rowLimit": 25},
        ).get("rows", [])
    )
    prev_queries = format_gsc_rows(
        gsc_query(
            token,
            GSC_SITE,
            {"startDate": str(prev_start), "endDate": str(prev_end), "dimensions": ["query"], "rowLimit": 50},
        ).get("rows", [])
    )

    cur_pages = format_gsc_rows(
        gsc_query(
            token,
            GSC_SITE,
            {"startDate": str(start_date), "endDate": str(end_date), "dimensions": ["page"], "rowLimit": 25},
        ).get("rows", [])
    )
    prev_pages = format_gsc_rows(
        gsc_query(
            token,
            GSC_SITE,
            {"startDate": str(prev_start), "endDate": str(prev_end), "dimensions": ["page"], "rowLimit": 50},
        ).get("rows", [])
    )

    countries = format_gsc_rows(
        gsc_query(
            token,
            GSC_SITE,
            {"startDate": str(start_date), "endDate": str(end_date), "dimensions": ["country"], "rowLimit": 10},
        ).get("rows", [])
    )
    devices = format_gsc_rows(
        gsc_query(
            token,
            GSC_SITE,
            {"startDate": str(start_date), "endDate": str(end_date), "dimensions": ["device"], "rowLimit": 5},
        ).get("rows", [])
    )

    discovered = discover_sitemap_urls()
    inspections = []
    if not skip_inspect and inspect_limit > 0:
        targets = build_inspection_list(inspect_limit, discovered)
        for url in targets:
            try:
                res = gsc_inspect_url(token, GSC_SITE, url)
                idx = res.get("inspectionResult", {}).get("indexStatusResult", {})
                inspections.append({
                    "url": url,
                    "verdict": idx.get("verdict"),
                    "coverageState": idx.get("coverageState"),
                    "robotsTxtState": idx.get("robotsTxtState"),
                    "indexingState": idx.get("indexingState"),
                    "pageFetchState": idx.get("pageFetchState"),
                    "googleCanonical": idx.get("googleCanonical"),
                    "userCanonical": idx.get("userCanonical"),
                    "lastCrawlTime": idx.get("lastCrawlTime"),
                    "crawledAs": idx.get("crawledAs"),
                    "referringUrlsCount": len(idx.get("referringUrls", []) or []),
                    "error": None,
                })
            except Exception as exc:
                inspections.append({"url": url, "error": str(exc)})

    return {
        "site": GSC_SITE,
        "window": {
            "current": f"{start_date}..{end_date}",
            "previous": f"{prev_start}..{prev_end}",
            "days": days,
        },
        "totals": {"current": cur_totals, "previous": prev_totals},
        "sitemaps": sitemaps_resp.get("sitemap", []),
        "top_queries": cur_queries,
        "top_pages": cur_pages,
        "query_movers": compute_movers(cur_queries, prev_queries, limit=10),
        "page_movers": compute_movers(cur_pages, prev_pages, limit=10),
        "countries": countries,
        "devices": devices,
        "sitemap_discovery": {
            "child_sitemaps_checked": discovered["child_sitemaps_checked"],
            "errors": discovered["errors"],
        },
        "url_inspections": inspections,
    }


def aggregate_bing_stats(rows, key_fields, since_date=None, limit=15):
    agg = {}
    for r in rows or []:
        d_str = parse_bing_date(r.get("Date"))
        if since_date and d_str < since_date:
            continue
        key = ""
        for kf in key_fields:
            if r.get(kf):
                key = r.get(kf)
                break
        if not key:
            continue
        if key not in agg:
            agg[key] = {"key": key, "clicks": 0, "impressions": 0, "pos_sum": 0.0, "n": 0}
        agg[key]["clicks"] += r.get("Clicks", 0) or 0
        agg[key]["impressions"] += r.get("Impressions", 0) or 0
        ap = r.get("AvgImpressionPosition")
        if ap is not None:
            agg[key]["pos_sum"] += float(ap)
            agg[key]["n"] += 1

    out = []
    for st in agg.values():
        avg_pos = (st["pos_sum"] / st["n"]) if st["n"] else 0.0
        imp = st["impressions"]
        clk = st["clicks"]
        ctr = (clk / imp) if imp else 0.0
        out.append({
            "key": st["key"],
            "clicks": clk,
            "impressions": imp,
            "ctr": ctr,
            "avg_position": round(avg_pos, 2),
        })
    out.sort(key=lambda x: (x["clicks"], x["impressions"]), reverse=True)
    return out[:limit]


def collect_bing_data(api_key, days):
    sites = bing_call(api_key, "GetUserSites") or []
    target = None
    for s in sites:
        if "cardapiofc.com" in (s.get("Url") or ""):
            target = s.get("Url")
            break
    if not target:
        raise RuntimeError("No cardapiofc.com property found in Bing GetUserSites")

    feeds_raw = bing_call(api_key, "GetFeeds", {"siteUrl": target}) or []
    feeds = [
        {
            "Url": f.get("Url"),
            "Status": f.get("Status"),
            "Submitted": parse_bing_date(f.get("Submitted")),
            "LastCrawled": parse_bing_date(f.get("LastCrawled")),
            "UrlCount": f.get("UrlCount"),
            "Type": f.get("Type"),
        }
        for f in feeds_raw
    ]

    traffic_raw = bing_call(api_key, "GetRankAndTrafficStats", {"siteUrl": target}) or []
    traffic_sorted = sorted(traffic_raw, key=lambda x: parse_bing_date(x.get("Date", "")))
    cur_slice = traffic_sorted[-days:] if traffic_sorted else []
    prev_slice = traffic_sorted[-2 * days : -days] if len(traffic_sorted) > days else []

    def sum_traffic(sl):
        if not sl:
            return {"clicks": 0, "impressions": 0, "range": None}
        return {
            "clicks": sum(r.get("Clicks", 0) or 0 for r in sl),
            "impressions": sum(r.get("Impressions", 0) or 0 for r in sl),
            "range": f"{parse_bing_date(sl[0].get('Date'))}..{parse_bing_date(sl[-1].get('Date'))}",
        }

    crawl_raw = bing_call(api_key, "GetCrawlStats", {"siteUrl": target}) or []
    crawl_sorted = sorted(crawl_raw, key=lambda x: parse_bing_date(x.get("Date", "")))
    latest_crawl = None
    crawl_7d_ago = None
    if crawl_sorted:
        lc = dict(crawl_sorted[-1])
        lc["Date"] = parse_bing_date(lc.get("Date"))
        lc.pop("__type", None)
        latest_crawl = lc
        if len(crawl_sorted) >= 8:
            c7 = dict(crawl_sorted[-8])
            c7["Date"] = parse_bing_date(c7.get("Date"))
            c7.pop("__type", None)
            crawl_7d_ago = c7

    crawl_issues = bing_call(api_key, "GetCrawlIssues", {"siteUrl": target}) or []
    queries_raw = bing_call(api_key, "GetQueryStats", {"siteUrl": target}) or []
    pages_raw = bing_call(api_key, "GetPageStats", {"siteUrl": target}) or []

    since_30 = (datetime.date.today() - datetime.timedelta(days=30)).strftime("%Y-%m-%d")

    return {
        "site": target,
        "sites": [
            {"Url": s.get("Url"), "IsVerified": s.get("IsVerified")}
            for s in sites
        ],
        "sitemaps": feeds,
        "traffic": {
            "days": days,
            "current": sum_traffic(cur_slice),
            "previous": sum_traffic(prev_slice),
            "recent_10d": [
                {
                    "date": parse_bing_date(r.get("Date")),
                    "clicks": r.get("Clicks", 0),
                    "impressions": r.get("Impressions", 0),
                }
                for r in traffic_sorted[-10:]
            ],
        },
        "crawl_stats": {
            "latest": latest_crawl,
            "seven_days_earlier": crawl_7d_ago,
        },
        "crawl_issues": crawl_issues,
        "top_queries_30d": aggregate_bing_stats(queries_raw, ["Query"], since_date=since_30, limit=15),
        "top_queries_all": aggregate_bing_stats(queries_raw, ["Query"], since_date=None, limit=15),
        "top_pages_30d": aggregate_bing_stats(pages_raw, ["Query", "Url", "Page"], since_date=since_30, limit=15),
        "top_pages_all": aggregate_bing_stats(pages_raw, ["Query", "Url", "Page"], since_date=None, limit=15),
    }


def detect_issues(gsc, bing, live_checks=None):
    issues = []
    today = datetime.date.today()

    # 0. Live HTTP->HTTPS and legacy root redirect checks
    if live_checks:
        http_bad = [c for c in live_checks if c["kind"] == "http_to_https" and not c["ok"]]
        if http_bad:
            ev = ", ".join(f"{c['url']} -> {c['status']} ({c.get('location') or c.get('error')})" for c in http_bad)
            issues.append({
                "id": "live_http_not_redirecting",
                "severity": "CRITICAL",
                "bucket": "repo-fixable",
                "title": "Plain http:// does not 301-redirect to https://",
                "evidence": ev,
                "suggested_action": "Ensure Force HTTPS (301) rule is active in cloudflare/redirect-rules.json.",
            })
        legacy_bad = [c for c in live_checks if c["kind"] == "legacy_root" and not c["ok"]]
        if legacy_bad:
            ev = ", ".join(f"{c['url']} -> {c['status']} ({c.get('location') or c.get('error')})" for c in legacy_bad)
            issues.append({
                "id": "legacy_root_404",
                "severity": "HIGH",
                "bucket": "repo-fixable",
                "title": f"Bare legacy language roots failing 301 redirect ({len(legacy_bad)})",
                "evidence": ev,
                "suggested_action": "Add bare root redirects (/pt, /es, /zh, /fr, /ar, /hi) in layouts/home.redirects.",
            })

    # 1. URL Inspection verdicts & canonical mismatches
    inspections = gsc.get("url_inspections", []) if gsc else []
    non_pass_groups = {}
    canonical_mismatches = []
    inspection_errors = []

    for item in inspections:
        if item.get("error"):
            inspection_errors.append(f"{item['url']} ({item['error']})")
            continue
        verdict = item.get("verdict")
        cov = item.get("coverageState") or "Unknown"
        if verdict != "PASS":
            non_pass_groups.setdefault(cov, []).append(item)
        g_can = item.get("googleCanonical")
        u_can = item.get("userCanonical")
        if u_can and g_can and u_can.rstrip("/") != g_can.rstrip("/"):
            canonical_mismatches.append(f"{item['url']} (user: {u_can} vs google: {g_can})")
        elif item["url"].startswith("https://") and u_can and u_can != g_can:
            canonical_mismatches.append(f"{item['url']} (user: {u_can} vs google: {g_can})")

    for cov, items in non_pass_groups.items():
        # http:// redirecting is expected if Google canonical is https://
        only_http_redirect = all(
            it["url"].startswith("http://") and (it.get("googleCanonical") or "").startswith("https://")
            for it in items
        )
        if only_http_redirect:
            continue
        sev = "HIGH"
        if "robots" in cov.lower() or "404" in cov.lower() or "error" in cov.lower():
            sev = "CRITICAL"
        urls_preview = ", ".join(it["url"] for it in items[:5])
        issues.append({
            "id": f"gsc_non_pass_{re.sub(r'[^a-z0-9]+', '_', cov.lower()).strip('_')}",
            "severity": sev,
            "bucket": "repo-fixable",
            "title": f"GSC URL Inspection non-PASS: {cov} ({len(items)} sampled)",
            "evidence": f"Sampled URLs: {urls_preview}",
            "suggested_action": (
                "Inspect canonical tags, internal linking, content uniqueness, and Hugo template metadata "
                "for affected URLs; re-check sitemap/noindex directives."
            ),
        })

    if canonical_mismatches:
        issues.append({
            "id": "gsc_canonical_mismatch",
            "severity": "HIGH",
            "bucket": "repo-fixable",
            "title": f"Google canonical differs from user-declared canonical ({len(canonical_mismatches)} URLs)",
            "evidence": "; ".join(canonical_mismatches[:5]),
            "suggested_action": "Ensure rel=canonical, hreflang, and trailing-slash redirects align cleanly.",
        })

    if inspection_errors:
        issues.append({
            "id": "gsc_inspection_errors",
            "severity": "MEDIUM",
            "bucket": "external-manual",
            "title": f"GSC URL Inspection API failed on {len(inspection_errors)} URL(s)",
            "evidence": "; ".join(inspection_errors[:3]),
            "suggested_action": "Check GSC API quota/permissions or retry on next run.",
        })

    # 2. HTTP:// leaks in GSC pages or Bing sitemaps
    http_gsc_pages = [p["key"] for p in (gsc or {}).get("top_pages", []) if p["key"].startswith("http://")]
    http_bing_feeds = [f["Url"] for f in (bing or {}).get("sitemaps", []) if (f.get("Url") or "").startswith("http://")]
    if http_gsc_pages or http_bing_feeds:
        ev_parts = []
        if http_gsc_pages:
            ev_parts.append(f"GSC pages: {', '.join(http_gsc_pages)}")
        if http_bing_feeds:
            ev_parts.append(f"Bing sitemaps: {', '.join(http_bing_feeds)}")
        issues.append({
            "id": "http_protocol_leak",
            "severity": "HIGH",
            "bucket": "external-manual" if http_bing_feeds and not http_gsc_pages else "repo-fixable",
            "title": "Plain http:// URLs/sitemaps still appearing in search tools",
            "evidence": " | ".join(ev_parts),
            "suggested_action": (
                "Confirm Cloudflare Always Use HTTPS + HSTS are enabled, verify canonicals use https://, "
                "and delete the duplicate http:// sitemap in Bing Webmaster Tools."
            ),
        })

    # 3. Trailing-slash inconsistencies
    pages = (gsc or {}).get("top_pages", [])
    no_slash_pages = [
        p["key"]
        for p in pages
        if p["key"].startswith("https://cardapiofc.com/")
        and p["key"] != "https://cardapiofc.com/"
        and not p["key"].endswith("/")
        and not re.search(r"\.[a-z0-9]{2,5}$", p["key"].split("?")[0])
    ]
    if no_slash_pages:
        issues.append({
            "id": "trailing_slash_inconsistency",
            "severity": "MEDIUM",
            "bucket": "repo-fixable",
            "title": f"Non-trailing-slash URLs receiving impressions in GSC ({len(no_slash_pages)})",
            "evidence": ", ".join(no_slash_pages[:5]),
            "suggested_action": "Check Cloudflare redirect rules / canonicals to enforce consistent trailing slashes.",
        })

    # 4. Sitemaps health
    for sm in (gsc or {}).get("sitemaps", []):
        errs = int(sm.get("errors") or 0)
        warns = int(sm.get("warnings") or 0)
        if errs > 0 or warns > 0:
            issues.append({
                "id": "gsc_sitemap_errors",
                "severity": "CRITICAL" if errs > 0 else "MEDIUM",
                "bucket": "repo-fixable",
                "title": f"GSC sitemap has {errs} error(s) and {warns} warning(s)",
                "evidence": sm.get("path"),
                "suggested_action": "Inspect generated sitemap XML and fix malformed or blocked URLs.",
            })
        dl = parse_iso_date(sm.get("lastDownloaded"))
        if dl and (today - dl).days > 7:
            issues.append({
                "id": "gsc_sitemap_stale",
                "severity": "MEDIUM",
                "bucket": "external-manual",
                "title": f"GSC sitemap not re-downloaded in {(today - dl).days} days",
                "evidence": f"{sm.get('path')} (lastDownloaded: {sm.get('lastDownloaded')})",
                "suggested_action": "Verify sitemap freshness on deploy and resubmit in GSC if stale.",
            })

    # 5. Bing Crawl anomalies
    latest = ((bing or {}).get("crawl_stats") or {}).get("latest") or {}
    earlier = ((bing or {}).get("crawl_stats") or {}).get("seven_days_earlier") or {}
    if latest:
        if (latest.get("Code5xx") or 0) > 0:
            issues.append({
                "id": "bing_5xx_errors",
                "severity": "CRITICAL",
                "bucket": "repo-fixable",
                "title": f"Bing reports {latest['Code5xx']} HTTP 5xx server error(s)",
                "evidence": f"Date {latest.get('Date')}: Code5xx={latest.get('Code5xx')}",
                "suggested_action": "Check Cloudflare Worker/assets logs and origin error responses.",
            })
        if (latest.get("BlockedByRobotsTxt") or 0) > 0:
            issues.append({
                "id": "bing_robots_blocked",
                "severity": "HIGH",
                "bucket": "repo-fixable",
                "title": f"Bing reports {latest['BlockedByRobotsTxt']} URL(s) blocked by robots.txt",
                "evidence": f"Date {latest.get('Date')}",
                "suggested_action": "Review static/robots.txt or Hugo robots template.",
            })
        if (latest.get("Code4xx") or 0) > 50 or (latest.get("CrawlErrors") or 0) > 50:
            issues.append({
                "id": "bing_crawl_errors_elevated",
                "severity": "MEDIUM",
                "bucket": "repo-fixable",
                "title": f"Bing reports elevated 4xx ({latest.get('Code4xx')}) / CrawlErrors ({latest.get('CrawlErrors')})",
                "evidence": f"Date {latest.get('Date')}: Code301={latest.get('Code301')}, Code4xx={latest.get('Code4xx')}, CrawlErrors={latest.get('CrawlErrors')}",
                "suggested_action": "Audit legacy URL redirects in cloudflare/redirect-rules.json and internal links.",
            })
        in_now = latest.get("InIndex") or 0
        in_prev = earlier.get("InIndex") or 0
        if in_prev > 0 and (in_prev - in_now) / in_prev > 0.15:
            pct = ((in_prev - in_now) / in_prev) * 100
            issues.append({
                "id": "bing_index_drop",
                "severity": "HIGH",
                "bucket": "repo-fixable",
                "title": f"Bing InIndex dropped {pct:.1f}% over 7 days ({in_prev} -> {in_now})",
                "evidence": f"{earlier.get('Date')}={in_prev} vs {latest.get('Date')}={in_now}",
                "suggested_action": "Check recent redirects, pruning rules, or accidental noindex changes.",
            })

    if (bing or {}).get("crawl_issues"):
        issues.append({
            "id": "bing_active_crawl_issues",
            "severity": "HIGH",
            "bucket": "repo-fixable",
            "title": f"Bing GetCrawlIssues returned {len(bing['crawl_issues'])} active issue(s)",
            "evidence": json.dumps(bing["crawl_issues"][:3]),
            "suggested_action": "Inspect flagged URLs and resolve HTTP/canonical issues.",
        })

    # 6. Google vs Bing disparity
    g_imp = ((gsc or {}).get("totals") or {}).get("current", {}).get("impressions", 0)
    b_imp = ((bing or {}).get("traffic") or {}).get("current", {}).get("impressions", 0)
    if b_imp > 500 and g_imp < b_imp * 0.1:
        issues.append({
            "id": "gsc_bing_disparity",
            "severity": "HIGH",
            "bucket": "repo-fixable",
            "title": f"Severe Google vs. Bing visibility gap ({g_imp} GSC vs {b_imp} Bing impressions)",
            "evidence": f"28d GSC impressions={g_imp} vs {bing['traffic']['days']}d Bing impressions={b_imp}",
            "suggested_action": (
                "Prioritize fixing GSC URL Inspection non-indexed states, crawl budget (13k+ programmatic URLs), "
                "internal linking, and canonical/hreflang signals."
            ),
        })

    # 7. Striking distance & mobile opportunities
    striking = [
        q
        for q in (gsc or {}).get("top_queries", [])
        if 4.0 <= q.get("position", 99) <= 20.0 and q.get("impressions", 0) >= 3 and q.get("ctr", 0) < 0.05
    ]
    if striking:
        ev = ", ".join(f"'{q['key']}' (pos {q['position']:.1f}, {q['impressions']} imp)" for q in striking[:5])
        issues.append({
            "id": "gsc_striking_distance",
            "severity": "OPPORTUNITY",
            "bucket": "repo-fixable",
            "title": f"{len(striking)} striking-distance GSC queries (pos 4–20, low CTR)",
            "evidence": ev,
            "suggested_action": "Improve title tags, meta descriptions, and targeted page copy for these queries.",
        })

    devs = {d["key"]: d for d in (gsc or {}).get("devices", [])}
    mob = devs.get("MOBILE")
    dsk = devs.get("DESKTOP")
    if mob and dsk and mob.get("impressions", 0) >= 10 and mob.get("clicks", 0) == 0 and dsk.get("clicks", 0) > 0:
        issues.append({
            "id": "mobile_zero_clicks",
            "severity": "OPPORTUNITY",
            "bucket": "repo-fixable",
            "title": f"Mobile has 0 clicks across {mob['impressions']} impressions (avg pos {mob['position']:.1f})",
            "evidence": f"MOBILE: 0/{mob['impressions']} vs DESKTOP: {dsk['clicks']}/{dsk['impressions']}",
            "suggested_action": "Check mobile SERP snippets, above-the-fold title truncation, and mobile UX.",
        })

    sev_rank = {"CRITICAL": 0, "HIGH": 1, "MEDIUM": 2, "OPPORTUNITY": 3}
    issues.sort(key=lambda x: sev_rank.get(x["severity"], 9))
    return issues


def load_previous_snapshot(out_dir, today_str):
    candidates = []
    for p in Path(out_dir).glob("????-??-??.json"):
        if p.stem < today_str:
            candidates.append(p)
    if not candidates:
        return None
    latest_prev = sorted(candidates)[-1]
    try:
        return json.loads(latest_prev.read_text(encoding="utf-8"))
    except Exception:
        return None


def compute_run_diff(current_report, prev_report):
    if not prev_report:
        return None
    prev_date = prev_report.get("generated_date")

    g_cur = ((current_report.get("gsc") or {}).get("totals") or {}).get("current", {})
    g_prv = ((prev_report.get("gsc") or {}).get("totals") or {}).get("current", {})

    b_cur_t = ((current_report.get("bing") or {}).get("traffic") or {}).get("current", {})
    b_prv_t = ((prev_report.get("bing") or {}).get("traffic") or {}).get("current", {})

    b_cur_c = ((current_report.get("bing") or {}).get("crawl_stats") or {}).get("latest") or {}
    b_prv_c = ((prev_report.get("bing") or {}).get("crawl_stats") or {}).get("latest") or {}

    cur_ids = {i["id"] for i in current_report.get("issues", [])}
    prv_ids = {i["id"] for i in prev_report.get("issues", [])}

    return {
        "previous_date": prev_date,
        "gsc_clicks_delta": g_cur.get("clicks", 0) - g_prv.get("clicks", 0),
        "gsc_impressions_delta": g_cur.get("impressions", 0) - g_prv.get("impressions", 0),
        "bing_clicks_delta": b_cur_t.get("clicks", 0) - b_prv_t.get("clicks", 0),
        "bing_impressions_delta": b_cur_t.get("impressions", 0) - b_prv_t.get("impressions", 0),
        "bing_in_index_delta": (b_cur_c.get("InIndex") or 0) - (b_prv_c.get("InIndex") or 0),
        "bing_crawl_errors_delta": (b_cur_c.get("CrawlErrors") or 0) - (b_prv_c.get("CrawlErrors") or 0),
        "new_issues": sorted(cur_ids - prv_ids),
        "resolved_issues": sorted(prv_ids - cur_ids),
    }


def render_markdown(report):
    lines = []
    lines.append(f"# SEO & Webmaster Audit — {report['generated_date']}")
    lines.append("")
    lines.append(f"- **Generated (UTC):** {report['generated_at']}")
    if report.get("errors"):
        lines.append(f"- **Collection Errors:** {len(report['errors'])}")
        for err in report["errors"]:
            lines.append(f"  - `{err}`")
    lines.append("")

    diff = report.get("run_diff")
    if diff:
        lines.append(f"## Delta vs Previous Run ({diff['previous_date']})")
        lines.append(
            f"- **GSC (28d):** clicks `{diff['gsc_clicks_delta']:+d}`, "
            f"impressions `{diff['gsc_impressions_delta']:+d}`"
        )
        lines.append(
            f"- **Bing ({report['bing']['traffic']['days']}d):** clicks `{diff['bing_clicks_delta']:+d}`, "
            f"impressions `{diff['bing_impressions_delta']:+d}`, "
            f"InIndex `{diff['bing_in_index_delta']:+d}`, "
            f"CrawlErrors `{diff['bing_crawl_errors_delta']:+d}`"
        )
        if diff["new_issues"]:
            lines.append(f"- **New Issues:** {', '.join(diff['new_issues'])}")
        if diff["resolved_issues"]:
            lines.append(f"- **Resolved Issues:** {', '.join(diff['resolved_issues'])}")
        lines.append("")

    # Prioritized Findings
    lines.append("## Prioritized Issues & Recommendations")
    issues = report.get("issues", [])
    if not issues:
        lines.append("No issues detected.")
    else:
        for idx, iss in enumerate(issues, 1):
            lines.append(
                f"{idx}. **[{iss['severity']}] ({iss['bucket']}) {iss['title']}**  "
            )
            lines.append(f"   - *Evidence:* {iss['evidence']}")
            lines.append(f"   - *Suggested action:* {iss['suggested_action']}")
    lines.append("")

    live_checks = report.get("live_redirect_checks") or []
    if live_checks:
        lines.append("### Live Redirect & Protocol Checks")
        lines.append("| URL | Expected | Status | Location | Result |")
        lines.append("| --- | --- | ---: | --- | --- |")
        for chk in live_checks:
            res_label = "PASS" if chk.get("ok") else "FAIL"
            loc = chk.get("location") or chk.get("error") or "-"
            st = chk.get("status") if chk.get("status") is not None else "ERR"
            lines.append(f"| {chk['url']} | {chk['expected']} | {st} | {loc} | {res_label} |")
        lines.append("")

    # GSC Section
    gsc = report.get("gsc")
    if gsc:
        lines.append(f"## Google Search Console (`{gsc['site']}`)")
        cur = gsc["totals"]["current"]
        prv = gsc["totals"]["previous"]
        lines.append(
            f"- **Window:** `{gsc['window']['current']}` vs `{gsc['window']['previous']}`"
        )
        lines.append(
            f"- **Totals:** Clicks **{cur['clicks']}** (prev {prv['clicks']}) | "
            f"Impressions **{cur['impressions']}** (prev {prv['impressions']}) | "
            f"CTR **{cur['ctr']*100:.2f}%** (prev {prv['ctr']*100:.2f}%) | "
            f"Avg Pos **{cur['position']:.1f}** (prev {prv['position']:.1f})"
        )
        lines.append("")

        lines.append("### GSC Sitemaps")
        lines.append("| Path | Type | Submitted | Warnings | Errors | Last Downloaded |")
        lines.append("| --- | --- | ---: | ---: | ---: | --- |")
        for sm in gsc.get("sitemaps", []):
            sub = sum(int(c.get("submitted") or 0) for c in sm.get("contents", []))
            kind = "Index" if sm.get("isSitemapsIndex") else "Sitemap"
            lines.append(
                f"| {sm.get('path')} | {kind} | {sub} | {sm.get('warnings', 0)} | "
                f"{sm.get('errors', 0)} | {sm.get('lastDownloaded', '')} |"
            )
        lines.append("")

        if gsc.get("url_inspections"):
            lines.append("### GSC URL Inspection Sample")
            lines.append("| URL | Verdict | Coverage State | Fetch | Google Canonical | User Canonical |")
            lines.append("| --- | --- | --- | --- | --- | --- |")
            for it in gsc["url_inspections"]:
                if it.get("error"):
                    lines.append(f"| {it['url']} | ERROR | {it['error']} | - | - | - |")
                else:
                    lines.append(
                        f"| {it['url']} | {it.get('verdict')} | {it.get('coverageState')} | "
                        f"{it.get('pageFetchState')} | {it.get('googleCanonical') or '-'} | "
                        f"{it.get('userCanonical') or '-'} |"
                    )
            lines.append("")

        lines.append("### GSC Top Pages (28d)")
        lines.append("| Page | Clicks | Impressions | CTR | Avg Pos |")
        lines.append("| --- | ---: | ---: | ---: | ---: |")
        for p in gsc.get("top_pages", [])[:15]:
            lines.append(
                f"| {p['key']} | {p['clicks']} | {p['impressions']} | "
                f"{p['ctr']*100:.2f}% | {p['position']:.1f} |"
            )
        lines.append("")

        lines.append("### GSC Top Queries (28d)")
        lines.append("| Query | Clicks | Impressions | CTR | Avg Pos |")
        lines.append("| --- | ---: | ---: | ---: | ---: |")
        for q in gsc.get("top_queries", [])[:15]:
            lines.append(
                f"| {q['key']} | {q['clicks']} | {q['impressions']} | "
                f"{q['ctr']*100:.2f}% | {q['position']:.1f} |"
            )
        lines.append("")

    # Bing Section
    bing = report.get("bing")
    if bing:
        lines.append(f"## Bing Webmaster Tools (`{bing['site']}`)")
        bt_cur = bing["traffic"]["current"]
        bt_prv = bing["traffic"]["previous"]
        lines.append(
            f"- **Traffic ({bing['traffic']['days']}d `{bt_cur['range']}`):** "
            f"Clicks **{bt_cur['clicks']}** (prev {bt_prv['clicks']}) | "
            f"Impressions **{bt_cur['impressions']}** (prev {bt_prv['impressions']})"
        )
        lc = bing["crawl_stats"].get("latest") or {}
        if lc:
            lines.append(
                f"- **Crawl Stats ({lc.get('Date')}):** InIndex **{lc.get('InIndex')}** | "
                f"CrawledPages **{lc.get('CrawledPages')}** | CrawlErrors **{lc.get('CrawlErrors')}** | "
                f"2xx **{lc.get('Code2xx')}** | 301 **{lc.get('Code301')}** | "
                f"4xx **{lc.get('Code4xx')}** | 5xx **{lc.get('Code5xx')}** | "
                f"RobotsBlocked **{lc.get('BlockedByRobotsTxt')}**"
            )
        lines.append("")

        lines.append("### Bing Sitemaps")
        lines.append("| URL | Status | URLs | Last Crawled |")
        lines.append("| --- | --- | ---: | --- |")
        for f in bing.get("sitemaps", []):
            lines.append(f"| {f.get('Url')} | {f.get('Status')} | {f.get('UrlCount')} | {f.get('LastCrawled')} |")
        lines.append("")

        lines.append("### Bing Top Pages (Last 30d)")
        lines.append("| Page | Clicks | Impressions | Avg Pos |")
        lines.append("| --- | ---: | ---: | ---: |")
        for p in bing.get("top_pages_30d", [])[:15]:
            lines.append(f"| {p['key']} | {p['clicks']} | {p['impressions']} | {p['avg_position']:.1f} |")
        lines.append("")

        lines.append("### Bing Top Queries (Last 30d)")
        lines.append("| Query | Clicks | Impressions | Avg Pos |")
        lines.append("| --- | ---: | ---: | ---: |")
        for q in bing.get("top_queries_30d", [])[:15]:
            lines.append(f"| {q['key']} | {q['clicks']} | {q['impressions']} | {q['avg_position']:.1f} |")
        lines.append("")

    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description="Audit GSC and Bing Webmaster Tools for cardapiofc.com")
    parser.add_argument("--out-dir", default=".tmp/seo-reports", help="Directory for JSON/Markdown reports")
    parser.add_argument("--inspect-limit", type=int, default=18, help="Max URLs for GSC URL Inspection API")
    parser.add_argument("--skip-inspect", action="store_true", help="Skip GSC URL Inspection API calls")
    parser.add_argument("--days", type=int, default=28, help="Lookback window in days")
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    now_utc = datetime.datetime.now(datetime.timezone.utc)
    today_str = now_utc.strftime("%Y-%m-%d")

    errors = []
    gsc_data = None
    bing_data = None
    live_checks = []

    try:
        token = get_gsc_token()
        gsc_data = collect_gsc_data(token, args.days, args.inspect_limit, args.skip_inspect)
    except Exception as exc:
        errors.append(f"GSC collection failed: {exc}")

    try:
        api_key = get_bing_api_key()
        bing_data = collect_bing_data(api_key, args.days)
    except Exception as exc:
        errors.append(f"Bing collection failed: {exc}")

    try:
        live_checks = check_live_redirects()
    except Exception as exc:
        errors.append(f"Live redirect check failed: {exc}")

    if gsc_data is None and bing_data is None:
        print("FATAL: Both GSC and Bing collection failed:", file=sys.stderr)
        for e in errors:
            print(" -", e, file=sys.stderr)
        sys.exit(1)

    issues = detect_issues(gsc_data, bing_data, live_checks)
    prev_report = load_previous_snapshot(out_dir, today_str)

    report = {
        "generated_at": now_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "generated_date": today_str,
        "errors": errors,
        "live_redirect_checks": live_checks,
        "gsc": gsc_data,
        "bing": bing_data,
        "issues": issues,
    }
    report["run_diff"] = compute_run_diff(report, prev_report)

    md_text = render_markdown(report)
    json_text = json.dumps(report, indent=2, ensure_ascii=False)

    dated_json = out_dir / f"{today_str}.json"
    dated_md = out_dir / f"{today_str}.md"
    latest_json = out_dir / "latest.json"
    latest_md = out_dir / "latest.md"

    dated_json.write_text(json_text, encoding="utf-8")
    dated_md.write_text(md_text, encoding="utf-8")
    latest_json.write_text(json_text, encoding="utf-8")
    latest_md.write_text(md_text, encoding="utf-8")

    # Concise executive summary
    print(f"SEO & Webmaster Audit complete ({today_str})")
    if gsc_data:
        c = gsc_data["totals"]["current"]
        print(f"  GSC ({gsc_data['window']['current']}): clicks={c['clicks']} imp={c['impressions']} pos={c['position']:.1f} inspected={len(gsc_data['url_inspections'])}")
    if bing_data:
        bt = bing_data["traffic"]["current"]
        lc = bing_data["crawl_stats"].get("latest") or {}
        print(f"  Bing ({bt['range']}): clicks={bt['clicks']} imp={bt['impressions']} InIndex={lc.get('InIndex')} CrawlErrors={lc.get('CrawlErrors')}")
    print(f"  Issues flagged: {len(issues)}")
    for iss in issues[:5]:
        print(f"   - [{iss['severity']}] {iss['title']}")
    print(f"  Reports written: {dated_md}, {latest_md}")


if __name__ == "__main__":
    main()
