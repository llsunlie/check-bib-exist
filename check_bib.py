#!/usr/bin/env python3
"""Batch check if references in a BibTeX file exist on Google Scholar."""

import argparse
import json
import os
import random
import time

import bibtexparser
from bibtexparser.bparser import BibTexParser
from scholarly import scholarly, ProxyGenerator


def extract_first_author_surname(author_str):
    """Extract surname of the first author from a BibTeX author string."""
    if not author_str:
        return None
    first_author = author_str.split(" and ")[0].strip()
    # Handle "Surname, Firstname" format
    if "," in first_author:
        return first_author.split(",")[0].strip()
    # Handle "Firstname Surname" format — take last word
    parts = first_author.split()
    # Filter out {...} wrapped parts from the name
    clean_parts = [p.replace("{", "").replace("}", "") for p in parts]
    return clean_parts[-1] if clean_parts else first_author


def clean_title(title):
    """Clean title string: strip braces, trim."""
    if not title:
        return ""
    return title.replace("{", "").replace("}", "").strip()


def build_query(entry):
    """Build a Google Scholar query string from author, title, year."""
    first_author = extract_first_author_surname(entry.get("author", ""))
    title = clean_title(entry.get("title", ""))
    year = entry.get("year", "")

    parts = []
    if first_author:
        parts.append(first_author)
    if title:
        parts.append(title)
    if year:
        parts.append(str(year))
    return " ".join(parts)


def match_result(bib_entry, scholar_pub):
    """Check if a Scholar result matches the bib entry. Returns True/False."""
    bib_title = clean_title(bib_entry.get("title", "")).lower()
    scholar_title = clean_title(scholar_pub.get("bib", {}).get("title", "")).lower()

    if not bib_title or not scholar_title:
        return False

    # Simple substring / token overlap check
    bib_tokens = set(bib_title.split())
    scholar_tokens = set(scholar_title.split())
    if not bib_tokens:
        return False
    overlap = len(bib_tokens & scholar_tokens) / len(bib_tokens)

    # Also check year
    bib_year = bib_entry.get("year", "")
    scholar_year = scholar_pub.get("bib", {}).get("pub_year", "")

    if bib_year and scholar_year and str(bib_year) != str(scholar_year):
        return False

    return overlap >= 0.5


def init_scholarly():
    """Initialize scholarly with a proxy."""
    pg = ProxyGenerator()
    try:
        pg.FreeProxies()
        scholarly.use_proxy(pg)
        return True
    except Exception:
        # Continue without proxy
        return False


def search_single(bib_key, query, bib_entry, max_retries=3):
    """Search for a single reference, return result dict."""
    for attempt in range(max_retries):
        try:
            # scholarly.search_pubs returns a generator
            results = list(scholarly.search_pubs(query))
            if not results:
                return {
                    "bib_key": bib_key,
                    "query": query,
                    "status": "not_found",
                    "reason": "no search results returned",
                }

            # Take top 3 results and try to match
            for pub in results[:3]:
                if match_result(bib_entry, pub):
                    bib = pub.get("bib", {})
                    return {
                        "bib_key": bib_key,
                        "query": query,
                        "status": "found",
                        "scholar_result": {
                            "title": bib.get("title", ""),
                            "author": bib.get("author", []),
                            "year": bib.get("pub_year", ""),
                            "url": pub.get("pub_url", ""),
                            "num_citations": pub.get("num_citations", 0),
                        },
                    }

            return {
                "bib_key": bib_key,
                "query": query,
                "status": "not_found",
                "reason": "no matching result in top 3",
            }

        except Exception as e:
            msg = str(e)
            if "CAPTCHA" in msg.upper():
                if attempt < max_retries - 1:
                    wait = 300 + random.uniform(0, 60)
                    print(f"  CAPTCHA detected, waiting {wait:.0f}s...")
                    time.sleep(wait)
                else:
                    return {
                        "bib_key": bib_key,
                        "query": query,
                        "status": "error",
                        "reason": "CAPTCHA required after max retries",
                    }
            else:
                if attempt < max_retries - 1:
                    wait = 30 + random.uniform(0, 15)
                    print(f"  Error: {msg[:80]}, retrying in {wait:.0f}s...")
                    time.sleep(wait)
                else:
                    return {
                        "bib_key": bib_key,
                        "query": query,
                        "status": "error",
                        "reason": f"error after max retries: {msg[:200]}",
                    }

    return {
        "bib_key": bib_key,
        "query": query,
        "status": "error",
        "reason": "unknown error",
    }


def load_existing_results(output_path):
    """Load existing results file for breakpoint resume."""
    if os.path.exists(output_path):
        try:
            with open(output_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            return data.get("results", [])
        except (json.JSONDecodeError, KeyError):
            pass
    return []


def save_results(results, output_path):
    """Save results to JSON file with summary."""
    found = sum(1 for r in results if r["status"] == "found")
    not_found = sum(1 for r in results if r["status"] == "not_found")
    error = sum(1 for r in results if r["status"] == "error")

    output = {
        "summary": {
            "total": len(results),
            "found": found,
            "not_found": not_found,
            "error": error,
            "query_time": time.strftime("%Y-%m-%dT%H:%M:%S"),
        },
        "results": results,
    }

    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(output, f, ensure_ascii=False, indent=2)


def main():
    parser = argparse.ArgumentParser(
        description="Batch check if BibTeX references exist on Google Scholar."
    )
    parser.add_argument("bib_file", help="Path to the .bib file")
    parser.add_argument("-o", "--output", default="results.json", help="Output JSON file path")
    args = parser.parse_args()

    # Parse BibTeX
    print(f"Parsing {args.bib_file}...")
    bib_parser = BibTexParser(common_strings=True)
    with open(args.bib_file, "r", encoding="utf-8") as f:
        bib_db = bibtexparser.load(f, parser=bib_parser)

    all_entries = bib_db.entries
    print(f"Found {len(all_entries)} references.")

    # Remove duplicates by key
    seen_keys = set()
    unique_entries = []
    for e in all_entries:
        key = e.get("ID", "")
        if key not in seen_keys:
            seen_keys.add(key)
            unique_entries.append(e)
    if len(unique_entries) < len(all_entries):
        print(f"Deduplicated to {len(unique_entries)} unique references.")

    # Load existing results for breakpoint resume
    existing_results = load_existing_results(args.output)
    completed_keys = {
        r["bib_key"]
        for r in existing_results
        if r["status"] in ("found", "not_found")
    }
    results = existing_results[:]

    if completed_keys:
        print(f"Resuming: {len(completed_keys)} already completed, "
              f"{len(unique_entries) - len(completed_keys)} remaining.")

    # Initialize scholarly
    print("Initializing Google Scholar proxy...")
    proxy_ok = init_scholarly()
    print(f"Proxy {'configured' if proxy_ok else 'not available, using direct connection'}.")

    # Process entries
    consecutive_captcha = 0
    skipped = 0

    for i, entry in enumerate(unique_entries):
        bib_key = entry.get("ID", "unknown")
        if bib_key in completed_keys:
            skipped += 1
            continue

        query = build_query(entry)
        status_line = f"[{len(completed_keys) + i + 1 - skipped - len(completed_keys)}/{len(unique_entries) - len(completed_keys)}]"
        print(f"{status_line} {bib_key}: {query[:100]}...", end=" ", flush=True)

        result = search_single(bib_key, query, entry)
        status = result["status"]

        if status == "found":
            consecutive_captcha = 0
            print("FOUND")
        elif status == "not_found":
            consecutive_captcha = 0
            print(f"NOT FOUND ({result.get('reason', '')})")
        elif status == "error":
            print(f"ERROR ({result.get('reason', '')})")
            if "CAPTCHA" in result.get("reason", "").upper():
                consecutive_captcha += 1

        results.append(result)

        # Save after each entry to allow breakpoint resume
        save_results(results, args.output)

        # Random delay
        delay = random.uniform(20, 40)
        print(f"  Waiting {delay:.0f}s...")
        time.sleep(delay)

    # Final summary
    summary = {
        "total": len(results),
        "found": sum(1 for r in results if r["status"] == "found"),
        "not_found": sum(1 for r in results if r["status"] == "not_found"),
        "error": sum(1 for r in results if r["status"] == "error"),
    }
    print(f"\nDone. Results saved to {args.output}")
    print(f"  Found: {summary['found']}, Not found: {summary['not_found']}, "
          f"Error: {summary['error']}")
    print(f"  Total: {summary['total']}")


if __name__ == "__main__":
    main()
