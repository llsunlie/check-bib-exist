#!/usr/bin/env node
/**
 * Batch check BibTeX references on Google Scholar using Puppeteer (CDP).
 * Uses the same Chrome DevTools Protocol as chrome-devtools-mcp.
 *
 * Usage:
 *   node check_bib_mcp.js ref.bib -o results.json
 *
 * Options:
 *   --headless        Run Chrome in headless mode (not recommended)
 *   --start-from N    Start from reference N (for resuming)
 *   --delay-min N     Min delay between searches in seconds (default: 60)
 *   --delay-max N     Max delay between searches in seconds (default: 90)
 *   --max N           Only process N entries (for testing)
 *
 * Resume: just re-run the same command. Already-completed entries are skipped.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');

// ---- Parse CLI args ----
const args = process.argv.slice(2);
const options = {
  bibFile: null,
  output: 'results.json',
  headless: false,
  startFrom: 0,
  maxEntries: 0,
  delayMin: 60,
  delayMax: 90,
  retryStatus: 'all', // 'all' or comma-separated: 'not_found,error,blocked'
};

for (let i = 0; i < args.length; i++) {
  switch (args[i]) {
    case '-o': case '--output':   options.output = args[++i]; break;
    case '--headless':            options.headless = true; break;
    case '--start-from':          options.startFrom = parseInt(args[++i], 10); break;
    case '--delay-min':           options.delayMin = parseInt(args[++i], 10); break;
    case '--delay-max':           options.delayMax = parseInt(args[++i], 10); break;
    case '--max':                 options.maxEntries = parseInt(args[++i], 10); break;
    case '--retry-status':        options.retryStatus = args[++i]; break;
    default:
      if (!options.bibFile && !args[i].startsWith('-')) options.bibFile = args[i];
  }
}

if (!options.bibFile) {
  console.error('Usage: node check_bib_mcp.js <bib_file> [-o output.json] [--headless] [--start-from N]');
  console.error('  Default: non-headless, 60-90s delay, resume-safe');
  process.exit(1);
}

// ---- BibTeX Parser ----
function parseBibTeX(content) {
  const entries = [];
  const entryRegex = /@(\w+)\{([^,]+),([\s\S]*?)\n\}/g;
  let match;
  while ((match = entryRegex.exec(content)) !== null) {
    const entry = { type: match[1], ID: match[2].trim() };
    const fieldRegex = /(\w+)\s*=\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g;
    let fMatch;
    while ((fMatch = fieldRegex.exec(match[3])) !== null) {
      entry[fMatch[1].toLowerCase()] = fMatch[2].trim();
    }
    const quotedRegex = /(\w+)\s*=\s*"([^"]*)"/g;
    while ((fMatch = quotedRegex.exec(match[3])) !== null) {
      if (!entry[fMatch[1].toLowerCase()]) entry[fMatch[1].toLowerCase()] = fMatch[2].trim();
    }
    entries.push(entry);
  }
  return entries;
}

function cleanBibText(text) {
  if (!text) return '';
  return text.replace(/\{/g, '').replace(/\}/g, '').replace(/\\/g, '').trim();
}

function extractFirstAuthorSurname(authorStr) {
  if (!authorStr) return '';
  const firstAuthor = cleanBibText(authorStr.split(' and ')[0].trim());
  if (firstAuthor.includes(',')) return firstAuthor.split(',')[0].trim();
  const parts = firstAuthor.split(/\s+/);
  return parts[parts.length - 1] || '';
}

function buildQueries(entry) {
  const surname = extractFirstAuthorSurname(entry.author);
  const title = cleanBibText(entry.title || '');
  const year = entry.year || '';
  const title12 = title.split(/\s+/).slice(0, 12).join(' ');
  const title8 = title.split(/\s+/).slice(0, 8).join(' ');

  // Narrow → broad: most specific first
  const queries = [];

  if (surname && year) {
    queries.push({ label: 'author+title+year', query: [surname, title8, year].filter(Boolean).join(' ') });
  }
  if (surname) {
    queries.push({ label: 'author+title', query: [surname, title8].filter(Boolean).join(' ') });
  }
  if (year) {
    queries.push({ label: 'title+year', query: [title12, year].filter(Boolean).join(' ') });
  }
  // Broadest fallback: title only
  queries.push({ label: 'title', query: title12 });

  // Deduplicate queries with same string
  const seen = new Set();
  return queries.filter(q => {
    if (seen.has(q.query)) return false;
    seen.add(q.query);
    return true;
  });
}

// ---- Google Scholar Search & Parse ----
async function searchScholar(page, query) {
  const searchUrl = 'https://scholar.google.com/scholar?hl=en&q=' + encodeURIComponent(query);
  await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

  // Check for Google block / CAPTCHA
  const pageInfo = await page.evaluate(() => {
    const bodyText = document.body ? document.body.innerText : '';
    const url = window.location.href;
    return { bodyText: bodyText.substring(0, 500), url };
  });

  // Google "sorry" page
  if (pageInfo.url.includes('google.com/sorry')) {
    return { status: 'blocked', reason: 'Google rate-limit block (google.com/sorry)' };
  }

  // reCAPTCHA
  if (pageInfo.bodyText.includes('not a robot') ||
      pageInfo.bodyText.includes('unusual traffic') ||
      pageInfo.bodyText.includes('Please show you')) {
    return { status: 'captcha', reason: 'CAPTCHA detected' };
  }

  // Empty page (likely blocked)
  if (pageInfo.bodyText.length < 100 && !pageInfo.bodyText.includes('Scholar')) {
    return { status: 'empty', reason: 'Page appears empty or blocked' };
  }

  // Extract search results
  const results = await page.evaluate(() => {
    const items = document.querySelectorAll('.gs_r');
    const output = [];
    items.forEach((item) => {
      const titleEl = item.querySelector('.gs_rt');
      const authorEl = item.querySelector('.gs_a');
      const citedEl = item.querySelector('.gs_fl a[href*="cites="]');

      const title = titleEl
        ? titleEl.textContent.replace(/\[(HTML|PDF|BOOK)\]\s*/gi, '').trim()
        : '';
      const authorsInfo = authorEl ? authorEl.textContent.trim() : '';
      const citedBy = citedEl
        ? parseInt((citedEl.textContent.match(/Cited by (\d+)/i) || ['', '0'])[1], 10)
        : 0;

      if (title) output.push({ title, authorsInfo, citedBy });
    });
    return output;
  });

  return { status: 'ok', results };
}

function matchResult(bibEntry, scholarResult) {
  const bibTitle = cleanBibText(bibEntry.title || '').toLowerCase();
  const schTitle = cleanBibText(scholarResult.title || '').toLowerCase();
  if (!bibTitle || !schTitle) return false;

  const bibTokens = new Set(bibTitle.split(/\s+/));
  const schTokens = new Set(schTitle.split(/\s+/));
  if (bibTokens.size === 0) return false;
  const overlap = [...bibTokens].filter((t) => schTokens.has(t)).length / bibTokens.size;

  // Year check
  if (bibEntry.year && scholarResult.authorsInfo) {
    const schYear = scholarResult.authorsInfo.match(/\b(19|20)\d{2}\b/);
    if (schYear && schYear[0] !== String(bibEntry.year)) return false;
  }

  return overlap >= 0.6;
}

// ---- Save Results ----
// results is a Map<bib_key, resultObject> — each key has exactly one entry, updated in place
function saveResults(resultsMap, outputPath) {
  const resultsArr = [...resultsMap.values()];
  const found = resultsArr.filter((r) => r.status === 'found').length;
  const notFound = resultsArr.filter((r) => r.status === 'not_found').length;
  const error = resultsArr.filter((r) => r.status === 'error').length;
  const blocked = resultsArr.filter((r) => r.status === 'blocked' || r.status === 'captcha').length;

  const output = {
    summary: {
      total: resultsArr.length,
      found,
      notFound,
      error,
      blocked,
      queryTime: new Date().toISOString(),
    },
    results: resultsArr,
  };
  fs.writeFileSync(outputPath, JSON.stringify(output, null, 2), 'utf-8');
  return output.summary;
}

function isCompleted(status, retrySet) {
  return !retrySet.has(status);
}
function needsRetry(status, retrySet) {
  return retrySet.has(status);
}

// ---- User prompt helper ----
function askUser(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase());
    });
  });
}

// ---- Main ----
async function main() {
  console.log('╔══════════════════════════════════════════════╗');
  console.log('║  BibTeX → Google Scholar Batch Checker (MCP) ║');
  console.log('╚══════════════════════════════════════════════╝');
  console.log(`  Mode: ${options.headless ? 'headless' : 'headed (visible Chrome)'}`);
  console.log(`  Delay: ${options.delayMin}-${options.delayMax}s between searches`);
  console.log(`  Resume: auto-skip completed entries`);
  console.log('');

  // Parse bib
  console.log(`Parsing ${options.bibFile}...`);
  const bibContent = fs.readFileSync(options.bibFile, 'utf-8');
  const entries = parseBibTeX(bibContent);
  console.log(`Found ${entries.length} references.\n`);

  // Parse --retry-status into a Set
  const ALL_RETRY = new Set(['not_found', 'blocked', 'captcha', 'error']);
  let retrySet;
  if (options.retryStatus === 'all') {
    retrySet = ALL_RETRY;
  } else {
    retrySet = new Set(options.retryStatus.split(',').map(s => s.trim()).filter(Boolean));
  }
  console.log(`  Retry statuses: [${[...retrySet].join(', ')}]`);
  console.log('');

  // Load existing results for resuming — Map<bib_key, result>
  let resultsMap = new Map();
  let completedKeys = new Set();
  if (fs.existsSync(options.output)) {
    try {
      const existing = JSON.parse(fs.readFileSync(options.output, 'utf-8'));
      for (const r of (existing.results || [])) {
        r._retries = 0;  // reset retry counter on each fresh run
        resultsMap.set(r.bib_key, r);
        if (isCompleted(r.status, retrySet)) {
          completedKeys.add(r.bib_key);
        }
      }
      if (completedKeys.size > 0) {
        console.log(`📋 Resume: ${completedKeys.size} already completed, skipping.`);
      }
      // Count pending retries
      const pending = [...resultsMap.values()].filter(r => needsRetry(r.status, retrySet));
      if (pending.length > 0) {
        const byStatus = {};
        pending.forEach(r => { byStatus[r.status] = (byStatus[r.status] || 0) + 1; });
        console.log(`   ${pending.length} pending retry: ${Object.entries(byStatus).map(([k,v]) => `${k}×${v}`).join(', ')}`);
      }
      console.log('');
    } catch (e) { /* start fresh */ }
  }

  // Launch browser
  const puppeteer = require('puppeteer');
  console.log('🚀 Launching Chrome...');
  const browser = await puppeteer.launch({
    headless: options.headless,
    executablePath: '/usr/bin/google-chrome',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,800',
    ],
    defaultViewport: { width: 1280, height: 800 },
  });

  const page = await browser.newPage();
  await page.setUserAgent(
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  );

  // First, do a warm-up visit to Google Scholar homepage (human-like behavior)
  console.log('🔍 Visiting Google Scholar homepage first...');
  try {
    await page.goto('https://scholar.google.com', { waitUntil: 'domcontentloaded', timeout: 30000 });
    const homeOk = await page.evaluate(() => {
      return document.title.includes('Google Scholar') ||
             document.body.innerText.includes('stand on the shoulders');
    });
    if (!homeOk) {
      console.log('⚠️  Google Scholar homepage not accessible. You may be rate-limited.');
      console.log('   Please wait 1-2 hours or change your IP, then try again.');
      const ans = await askUser('   Continue anyway? [y/N] ');
      if (ans !== 'y') { await browser.close(); process.exit(0); }
    } else {
      console.log('   ✅ Homepage accessible.\n');
    }
  } catch (e) {
    console.log(`   ⚠️  Could not load homepage: ${e.message}\n`);
  }

  // Process entries — use a queue so blocked items go to the back
  const MAX_RETRIES = 2; // a paper retried twice and still failing → error

  // Track retry count per bib_key
  const retryCount = new Map();

  // Initialize retryCount from previous results
  for (const [key, r] of resultsMap) {
    if (needsRetry(r.status, retrySet) && !completedKeys.has(key)) {
      retryCount.set(key, r._retries || 0);
    }
  }

  // Build the queue: items that are not yet completed
  let queue = [];
  const queuedKeys = new Set();
  for (let i = options.startFrom; i < entries.length; i++) {
    const key = entries[i].ID || `entry_${i}`;
    if (!completedKeys.has(key) && !queuedKeys.has(key)) {
      queue.push({ entry: entries[i], index: i });
      queuedKeys.add(key);
    }
  }
  // Add previously pending items not in the main entries list
  for (const [key, r] of resultsMap) {
    if (needsRetry(r.status, retrySet) && !completedKeys.has(key) && !queuedKeys.has(key)) {
      const origEntry = entries.find(e => (e.ID || '') === key);
      if (origEntry) {
        queue.push({ entry: origEntry, index: entries.indexOf(origEntry) });
        queuedKeys.add(key);
      }
    }
  }

  console.log(`📋 ${queue.length} entries to process, ${completedKeys.size} already done.\n`);

  let totalProcessed = completedKeys.size;
  let effectiveCount = completedKeys.size; // for --max based on non-pending results
  let consecutiveBlocks = 0;
  let queueIndex = 0;

  while (queueIndex < queue.length) {
    const { entry, index: origIndex } = queue[queueIndex];
    const bibKey = entry.ID || `entry_${origIndex}`;
    const retries = retryCount.get(bibKey) || 0;

    // --max limit (count only fresh results, not retries)
    if (options.maxEntries > 0 && effectiveCount >= options.maxEntries) {
      console.log(`\n  Reached --max=${options.maxEntries}. Stopping.`);
      break;
    }

    const queries = buildQueries(entry);
    totalProcessed++;
    const retryTag = retries > 0 ? ` [retry ${retries}/${MAX_RETRIES}]` : '';
    const progress = `[${totalProcessed}]`;
    const primaryQ = queries[0].query;
    process.stdout.write(`${progress}${retryTag} ${bibKey}: "${primaryQ.substring(0, 60)}..." ... `);

    let finalResult = null;

    try {
      // Try queries in order: primary first, then alternatives if not_found
      for (let qi = 0; qi < queries.length; qi++) {
        const { label, query } = queries[qi];
        const tag = qi === 0 ? '' : `  ↪ alt [${label}] `;
        if (qi > 0) process.stdout.write(`\n${tag}"${query.substring(0, 60)}..." ... `);

        const searchResult = await searchScholar(page, query);

        if (searchResult.status === 'blocked' || searchResult.status === 'captcha') {
          console.log(`⛔ ${searchResult.status.toUpperCase()}!`);
          finalResult = {
            bib_key: bibKey, query,
            status: searchResult.status,
            reason: searchResult.reason,
            _retries: retries + 1, _queryLabel: label,
          };
          break; // don't try more queries, exit to handle block
        }

        if (searchResult.status === 'ok' && searchResult.results.length > 0) {
          let matched = false;
          for (const schResult of searchResult.results.slice(0, 3)) {
            if (matchResult(entry, schResult)) {
              console.log(`✅ FOUND (via ${label}, cited by ${schResult.citedBy})`);
              finalResult = {
                bib_key: bibKey, query,
                status: 'found', _retries: retries,
                _queryLabel: label,
                scholar_result: {
                  title: schResult.title,
                  authorsInfo: schResult.authorsInfo,
                  citedBy: schResult.citedBy,
                },
              };
              matched = true;
              break;
            }
          }
          if (matched) break;
          // not matched with this query, try next
        }
        // empty or no results — try next query

        // Short delay before next query to avoid rate-limiting
        if (qi < queries.length - 1) {
          const altDelay = (8 + Math.random() * 7) * 1000;
          await new Promise((r) => setTimeout(r, altDelay));
        }
      }

      // If no query succeeded
      if (!finalResult) {
        console.log('❌ NOT FOUND');
        finalResult = {
          bib_key: bibKey, query: primaryQ,
          status: 'not_found', _retries: retries,
          reason: `no matching result (tried ${queries.length} quer${queries.length > 1 ? 'ies' : 'y'})`,
        };
      }

      // Handle blocked/captcha result from query loop
      if (finalResult.status === 'blocked' || finalResult.status === 'captcha') {
        const newRetries = retries + 1;
        retryCount.set(bibKey, newRetries);

        if (newRetries >= MAX_RETRIES) {
          resultsMap.set(bibKey, {
            ...finalResult,
            status: 'error', _retries: newRetries,
            reason: `failed after ${newRetries} retries: ${finalResult.reason}`,
          });
          console.log(`  ❌ Marked ERROR after ${newRetries} retries.`);
          queueIndex++;
          continue;
        }

        queue.push({ entry, index: origIndex });
        console.log(`  ↪ Queued to end (retry ${newRetries}/${MAX_RETRIES})`);
        queueIndex++;
        consecutiveBlocks++;

        if (consecutiveBlocks >= 3) {
          console.log('\n┌─────────────────────────────────────────┐');
          console.log('│ ⛔ 3 consecutive blocks! Google may be   │');
          console.log('│     rate-limiting us.                    │');
          console.log('│                                          │');
          console.log('│ Please solve the CAPTCHA in the Chrome   │');
          console.log('│ window, then press ENTER to continue.    │');
          console.log('│ Or type "save" to save & exit,           │');
          console.log('│      "wait" to wait 10min and retry.     │');
          console.log('└─────────────────────────────────────────┘');
          const ans = await askUser('  > ');
          if (ans === 'save') {
            saveResults(resultsMap, options.output);
            console.log(`  Saved. Resume later with same command.`);
            break;
          }
          if (ans === 'wait') {
            console.log('  Waiting 10 minutes...');
            await new Promise((r) => setTimeout(r, 600000));
          }
          consecutiveBlocks = 0;
        } else {
          const waitSec = 90 + Math.random() * 30;
          console.log(`  ⏳ Waiting ${Math.floor(waitSec)}s before next...`);
          await new Promise((r) => setTimeout(r, waitSec * 1000));
        }
        continue;
      }

      // Save final result (found or not_found)
      resultsMap.set(bibKey, finalResult);
      consecutiveBlocks = 0;
      effectiveCount++;
      queueIndex++;
    } catch (e) {
      console.log(`💥 ERROR: ${e.message.substring(0, 80)}`);
      const newRetries = retries + 1;
      retryCount.set(bibKey, newRetries);

      if (newRetries >= MAX_RETRIES) {
        resultsMap.set(bibKey, {
          bib_key: bibKey, query: primaryQ, status: 'error', _retries: newRetries,
          reason: `failed after ${newRetries} retries: ${e.message.substring(0, 150)}`,
        });
        console.log(`  ❌ Marked ERROR after ${newRetries} retries.`);
        queueIndex++;
      } else {
        queue.push({ entry, index: origIndex });
        console.log(`  ↪ Queued to end (retry ${newRetries}/${MAX_RETRIES})`);
        queueIndex++;
      }
    }

    // Save incrementally
    saveResults(resultsMap, options.output);

    // Delay
    const lastResult = resultsMap.get(bibKey);
    const lastStatus = lastResult ? lastResult.status : null;
    let delay;
    if (lastStatus === 'found') {
      delay = (25 + Math.random() * 15) * 1000;
    } else if (consecutiveBlocks > 0) {
      delay = (90 + Math.random() * 30) * 1000;
    } else {
      delay = (options.delayMin + Math.random() * (options.delayMax - options.delayMin)) * 1000;
    }
    console.log(`  ⏳ ${Math.round(delay / 1000)}s...`);
    await new Promise((r) => setTimeout(r, delay));
  }

  await browser.close();

  // Final summary
  const summary = saveResults(resultsMap, options.output);
  console.log(`\n╔══════════════════════════════════════╗`);
  console.log(`║  ✅ Done. Results → ${options.output}`);
  console.log(`╠══════════════════════════════════════╣`);
  console.log(`║  Found:     ${String(summary.found).padStart(5)}                    ║`);
  console.log(`║  Not found: ${String(summary.notFound).padStart(5)}                    ║`);
  console.log(`║  Error:     ${String(summary.error).padStart(5)}                    ║`);
  console.log(`║  Blocked:   ${String(summary.blocked).padStart(5)}                    ║`);
  console.log(`║  ─────────────────────                ║`);
  console.log(`║  Total:     ${String(summary.total).padStart(5)}                    ║`);
  console.log(`╚══════════════════════════════════════╝`);
}

main().catch((e) => {
  console.error('Fatal error:', e.message);
  process.exit(1);
});
