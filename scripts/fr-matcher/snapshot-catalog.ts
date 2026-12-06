/**
 * Snapshots the product lists (names only) of Crinacle's graph tool, the FR
 * source Joe approved on 2026-12-04. Deterministic; no agent.
 *
 *   npm run fr:snapshot   → data/fr-matcher/catalog-YYYY-MM-DD.json
 *
 * One headless browser, pages loaded one at a time with a pause between them.
 * Selectors are from the archived scraper
 * (scripts/archive/unreferenced-2026-11/crinacle-squig-scraper.js, Phase 1).
 */
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { FR_SOURCES, type FrSource } from '../../src/lib/fr/curve'
import { parseToolEntry, type ToolEntry } from '../../src/lib/fr/catalog'

const OUT_DIR = join(__dirname, '..', '..', 'data', 'fr-matcher')
const MATCH_REPORT = join(__dirname, '..', '..', 'data', 'crinacle-match-report.json')
const PAUSE_MS = 2000
/** Counts in the 2026-03-06 scrape, for the "does the source still grow?" check. */
const MARCH_KEY: Record<FrSource, 'iem' | 'headphones'> = { 'hangout-iem-5128': 'iem', 'hangout-cans': 'headphones' }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const march = JSON.parse(readFileSync(MATCH_REPORT, 'utf8')) as Record<string, { catalog_total?: number }>
  const previous = readdirSync(OUT_DIR, { withFileTypes: true })
    .map((d) => d.name)
    .filter((n) => /^catalog-\d{4}-\d{2}-\d{2}\.json$/.test(n))
    .sort()
    .pop()

  const browser = await chromium.launch()
  const page = await browser.newPage()
  const sources: Record<string, { url: string; count: number; brands: number; entries: ToolEntry[] }> = {}

  try {
    for (const source of Object.keys(FR_SOURCES) as FrSource[]) {
      const url = FR_SOURCES[source]
      await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 })
      await page.waitForSelector('#phones > div.phone-item', { timeout: 30000 })
      const { brands, phones } = await page.evaluate(() => ({
        brands: Array.from(document.querySelectorAll('#brands > div'))
          .map((el) => el.textContent?.trim() ?? '')
          .filter(Boolean),
        phones: Array.from(document.querySelectorAll('#phones > div.phone-item'))
          .map((el) => (el.querySelector('span') ?? el).textContent?.trim() ?? '')
          .filter(Boolean),
      }))
      const entries = [...new Set(phones)].sort().map((full) => parseToolEntry(full, brands, source))
      sources[source] = { url, count: entries.length, brands: brands.length, entries }
      await sleep(PAUSE_MS)
    }
  } finally {
    await browser.close()
  }

  const date = new Date().toISOString().slice(0, 10)
  const file = join(OUT_DIR, `catalog-${date}.json`)
  mkdirSync(OUT_DIR, { recursive: true })
  writeFileSync(file, JSON.stringify({ scraped_at: new Date().toISOString(), sources }, null, 2) + '\n')

  console.log(`Catalog snapshot → ${file}\n`)
  console.log('source            | entries | brands | 2026-03-06')
  for (const [source, s] of Object.entries(sources)) {
    const then = march[MARCH_KEY[source as FrSource]]?.catalog_total ?? '?'
    console.log(`${source.padEnd(17)} | ${String(s.count).padStart(7)} | ${String(s.brands).padStart(6)} | ${then}`)
  }
  if (previous) console.log(`\nPrevious snapshot: ${previous}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
