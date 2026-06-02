# check-bib-exist

Batch check if BibTeX references exist on Google Scholar, using Puppeteer (Chrome DevTools Protocol).

## Install

```bash
PUPPETEER_SKIP_DOWNLOAD=true npm install
```

Requires Google Chrome installed at `/usr/bin/google-chrome`.

## Usage

```bash
node check_bib_mcp.js ref.bib -o results.json
```

### Options

| Option | Default | Description |
|--------|---------|-------------|
| `-o`, `--output` | `results.json` | Output file |
| `--headless` | `false` | Headless mode (not recommended) |
| `--delay-min` | `60` | Min delay between searches (seconds) |
| `--delay-max` | `90` | Max delay between searches (seconds) |
| `--max N` | `0` (all) | Limit to N entries |
| `--retry-status` | `all` | Which statuses to retry: `not_found`, `error`, `blocked`, or `all` |
| `--start-from N` | `0` | Start from entry N |

### Resume

Interrupted? Just re-run the same command. Completed entries (`found`) are auto-skipped.

### Output

```json
{
  "summary": { "total": 131, "found": 120, "notFound": 8, "error": 3, "blocked": 0 },
  "results": [
    {
      "bib_key": "10.1371/journal.pone.0281282",
      "query": "The future of unpaid work...",
      "status": "found",
      "_queryLabel": "title",
      "scholar_result": { "title": "...", "authorsInfo": "...", "citedBy": 28 }
    }
  ]
}
```

## How it works

1. Parses BibTeX file → extracts title, author, year
2. Launches Chrome via Puppeteer (CDP, same protocol as chrome-devtools-mcp)
3. Searches Google Scholar with multi-level queries (narrow → broad):
   - `author + title + year` → `author + title` → `title + year` → `title`
4. Validates results: title token overlap ≥ 60% + year match
5. Saves incrementally, supports resume, handles CAPTCHA
