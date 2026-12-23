/**
 * Runs in GitHub Actions: downloads SMBC (Sumitomo Mitsui Banking Corporation)
 * daily "Exchange Quotations" PDFs, parses TTS / TTB per currency, merges them
 * into the accumulated history, and uploads the result to Vercel Blob.
 *
 * Why accumulate: SMBC only publishes the daily PDFs for the current and the
 * previous month (https://www.smbc.co.jp/market/backnumber/fixing/). Anything
 * older disappears from their site, so every run merges new days into the
 * existing history instead of replacing it.
 *
 * History is kept in two places:
 *   - Vercel Blob  smbc-rates-<timestamp>.json  (read by the app)
 *   - data/smbc-rates.json in the repo           (durable backup, committed by the workflow)
 *
 * Env vars:
 *   BLOB_READ_WRITE_TOKEN  required unless SMBC_SKIP_BLOB=1
 *   SMBC_SKIP_BLOB=1       local testing: only read/write the repo file
 *   SMBC_LOCAL_DIR=<dir>   local testing: parse PDFs from this folder instead of downloading
 */

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'

const BASE_URL = 'https://www.smbc.co.jp'
const INDEX_URL = `${BASE_URL}/market/backnumber/fixing/`
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_FILE = path.join(ROOT, 'data', 'smbc-rates.json')
const BLOB_PREFIX = 'smbc-rates'

const SKIP_BLOB = process.env.SMBC_SKIP_BLOB === '1'
const LOCAL_DIR = process.env.SMBC_LOCAL_DIR

const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 }

// ─── PDF parsing ──────────────────────────────────────────────

export class ImageOnlyPdfError extends Error {
  constructor() {
    super('PDF has no text layer (scanned image) — skipped')
  }
}

function parseNum(s) {
  const t = s.replace(/,/g, '').trim()
  if (!/^\d+(\.\d+)?$/.test(t)) return null // "UNQUOTE" and anything else → null
  return parseFloat(t)
}

/**
 * Parse one daily PDF.
 * Returns { date: 'YYYY-MM-DD', pub: number, rates: { CODE: { unit, tts, ttb } } }
 *
 * The page is a table: one row per currency (country name, ISO code, unit,
 * cross rate, T.T.S, ACCEPT, T.T.B, D.D.B, CASH SELLING, CASH BUYING, D/P.D/A).
 * Numbers are right-aligned, so each value is assigned to the column whose
 * header ends closest to the value's right edge.
 */
export async function parseSmbcPdf(buffer) {
  const doc = await getDocument({ data: new Uint8Array(buffer), verbosity: 0 }).promise
  const page = await doc.getPage(1)
  const { items } = await page.getTextContent()
  const tokens = items
    .filter((i) => i.str.trim())
    .map((i) => ({ s: i.str.trim(), x: i.transform[4], y: i.transform[5], r: i.transform[4] + i.width }))
  await doc.destroy()

  // Some days are uploaded as a scanned image ("Microsoft: Print To PDF") with no text layer.
  if (tokens.length < 50) throw new ImageOnlyPdfError()

  // Date, e.g. "Dec.22, 2026"
  let date = null
  for (const t of tokens) {
    const m = t.s.match(/^([A-Z][a-z]{2})\.?\s*(\d{1,2}),\s*(\d{4})$/)
    if (m && MONTHS[m[1]]) {
      date = `${m[3]}-${String(MONTHS[m[1]]).padStart(2, '0')}-${m[2].padStart(2, '0')}`
      break
    }
  }
  if (!date) throw new Error('Could not find quotation date in PDF')

  // Publication number, e.g. "第 1 公表相場"
  const pubTok = tokens.find((t) => /第\s*\d+\s*公表/.test(t.s))
  const pub = pubTok ? parseInt(pubTok.s.match(/第\s*(\d+)/)[1], 10) : 1

  // Column anchors from the header row: right edges of T.T.S / ACCEPT / T.T.B / D.D.B.
  // The cash columns are labelled SELLING / BUYING on the same line as T.T.S.
  const ttsHead = tokens.find((t) => t.s === 'T.T.S')
  if (!ttsHead) throw new Error('Could not find T.T.S column header')
  const headerLine = tokens.filter((t) => Math.abs(t.y - ttsHead.y) < 2).sort((a, b) => a.x - b.x)
  const names = { 'T.T.S': 'tts', ACCEPT: 'accept', 'T.T.B': 'ttb', 'D.D.B': 'ddb' }
  const anchors = []
  let cashSeen = 0
  for (const t of headerLine) {
    if (names[t.s]) anchors.push({ col: names[t.s], r: t.r })
    else if (t.s === 'SELLING' || t.s === 'BUYING') anchors.push({ col: `cash${cashSeen++}`, r: t.r })
  }
  if (!anchors.some((a) => a.col === 'ttb')) throw new Error('Could not find T.T.B column header')
  // Anything left of the T.T.S column (unit, cross rate) is not a JPY rate.
  const ttsLeft = ttsHead.x - 15

  // Rows: an ISO code in the left part of the page, below the header and above
  // the "USANCE BILL BUYING RATES" table at the bottom (which repeats USD/EUR/GBP).
  const usance = tokens.find((t) => t.s.startsWith('USANCE'))
  const bottom = usance ? usance.y : -Infinity
  const codeToks = tokens
    .filter((t) => /^[A-Z]{3}$/.test(t.s) && t.x > 90 && t.x < 150 && t.y < ttsHead.y && t.y > bottom)
    .sort((a, b) => b.y - a.y)

  const rates = {}
  for (const c of codeToks) {
    if (rates[c.s]) continue
    const row = tokens.filter((t) => Math.abs(t.y - c.y) < 3 && t !== c)
    const unitTok = row.find((t) => t.x > c.r && t.x < ttsLeft && /^(1|100|1000|10000)$/.test(t.s))
    const unit = unitTok ? parseInt(unitTok.s, 10) : 1
    const vals = {}
    for (const t of row) {
      if (t.x < ttsLeft) continue
      let best = null
      for (const a of anchors) if (!best || Math.abs(a.r - t.r) < Math.abs(best.r - t.r)) best = a
      if (best && Math.abs(best.r - t.r) < 20 && !(best.col in vals)) vals[best.col] = parseNum(t.s)
    }
    const tts = vals.tts ?? null
    const ttb = vals.ttb ?? null
    if (tts === null && ttb === null) continue
    rates[c.s] = { unit, tts, ttb }
  }

  if (!rates.USD || rates.USD.tts === null || rates.USD.ttb === null) {
    throw new Error(`Parsed PDF for ${date} has no USD TTS/TTB — layout may have changed`)
  }
  // Sanity check: TTS must never be below TTB.
  for (const [code, v] of Object.entries(rates)) {
    if (v.tts !== null && v.ttb !== null && v.tts < v.ttb) {
      throw new Error(`Parsed PDF for ${date}: ${code} TTS ${v.tts} < TTB ${v.ttb} — column mapping is wrong`)
    }
  }
  return { date, pub, rates }
}

// ─── Sources ──────────────────────────────────────────────────

async function fetchBuffer(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ja,en;q=0.8' } })
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

async function listPdfUrls() {
  const html = (await fetchBuffer(INDEX_URL)).toString('latin1') // only ASCII hrefs are needed
  const hrefs = [...html.matchAll(/href="([^"]*pdf_daily\/[^"]+\.pdf)"/g)].map((m) => m[1])
  const urls = [...new Set(hrefs)].map((h) => new URL(h, INDEX_URL).toString())
  if (urls.length === 0) throw new Error('No daily PDF links found on SMBC index page — page layout may have changed')
  return urls
}

/** Date encoded in the file name, e.g. fixing2026122220261222.pdf → 2026-12-22 */
function dateFromName(name) {
  const m = name.match(/fixing(\d{4})(\d{2})(\d{2})/)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

// ─── History store ────────────────────────────────────────────

function emptyStore() {
  return { source: 'SMBC Exchange Quotations', note: 'JPY per `unit` of currency', updatedAt: null, dates: {} }
}

async function readRepoStore() {
  try {
    return JSON.parse(await readFile(REPO_FILE, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return emptyStore()
    throw e
  }
}

async function readBlobStore() {
  const { list } = await import('@vercel/blob')
  const { blobs } = await list({ prefix: BLOB_PREFIX })
  if (blobs.length === 0) return { store: emptyStore(), blobs }
  const latest = [...blobs].sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt))[0]
  const res = await fetch(latest.url, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Failed to read existing blob ${latest.pathname}: HTTP ${res.status}`)
  return { store: await res.json(), blobs }
}

/** Merge b into a. For the same date, keep the earlier publication (第1公表 over later ones). */
function mergeInto(a, b) {
  for (const [date, day] of Object.entries(b.dates ?? {})) {
    const cur = a.dates[date]
    if (!cur || (day.pub ?? 1) < (cur.pub ?? 1)) a.dates[date] = day
  }
}

function sortedStore(store) {
  const dates = {}
  for (const d of Object.keys(store.dates).sort()) dates[d] = store.dates[d]
  return { ...store, dates }
}

// ─── main ─────────────────────────────────────────────────────

async function main() {
  if (!SKIP_BLOB && !process.env.BLOB_READ_WRITE_TOKEN) {
    throw new Error('BLOB_READ_WRITE_TOKEN environment variable is not set.')
  }

  const store = emptyStore()
  const repoStore = await readRepoStore()
  mergeInto(store, repoStore)
  let oldBlobs = []
  let blobDays = 0
  if (!SKIP_BLOB) {
    const { store: blobStore, blobs } = await readBlobStore()
    oldBlobs = blobs
    blobDays = Object.keys(blobStore.dates ?? {}).length
    mergeInto(store, blobStore)
  }
  const before = Object.keys(store.dates).length
  console.log(`Existing history: ${before} day(s)`)

  // Collect PDFs to parse
  let sources
  if (LOCAL_DIR) {
    const files = (await readdir(LOCAL_DIR)).filter((f) => f.toLowerCase().endsWith('.pdf'))
    sources = files.map((f) => ({ name: f, load: () => readFile(path.join(LOCAL_DIR, f)) }))
  } else {
    const urls = await listPdfUrls()
    console.log(`SMBC lists ${urls.length} daily PDF(s)`)
    sources = urls.map((u) => ({ name: u.split('/').pop(), load: () => fetchBuffer(u) }))
  }

  let added = 0
  let failed = 0
  for (const src of sources) {
    const nameDate = dateFromName(src.name)
    if (nameDate && store.dates[nameDate]) continue // historical quotes never change
    try {
      const { date, pub, rates } = await parseSmbcPdf(await src.load())
      if (nameDate && nameDate !== date) console.warn(`  ${src.name}: file name date ${nameDate} ≠ PDF date ${date}, using PDF date`)
      const cur = store.dates[date]
      if (cur && (cur.pub ?? 1) <= pub) continue
      store.dates[date] = { pub, rates }
      added++
      console.log(`  + ${date} (第${pub}公表, ${Object.keys(rates).length} currencies, USD TTS ${rates.USD.tts} / TTB ${rates.USD.ttb})`)
    } catch (e) {
      if (e instanceof ImageOnlyPdfError) {
        // Not fixable by retrying; the app falls back to the previous business day for this date.
        console.warn(`  - ${src.name}: ${e.message}`)
        continue
      }
      failed++
      console.error(`  ! ${src.name}: ${e.message}`)
    }
  }

  if (failed > 0 && added === 0) {
    throw new Error(`All ${failed} PDF(s) failed to parse — not writing anything`)
  }

  const out = sortedStore(store)
  const total = Object.keys(out.dates).length
  if (total < before) throw new Error(`Refusing to write: history would shrink (${before} → ${total})`)
  console.log(`Added ${added} day(s), ${failed} failure(s). History now ${total} day(s).`)

  out.updatedAt = new Date().toISOString()
  const json = JSON.stringify(out, null, 1)

  // Repo file: rewrite only when its dates differ (e.g. new days, or Blob had days the file lacked)
  if (JSON.stringify(sortedStore({ dates: repoStore.dates ?? {} }).dates) !== JSON.stringify(out.dates)) {
    await mkdir(path.dirname(REPO_FILE), { recursive: true })
    await writeFile(REPO_FILE, json + '\n')
    console.log(`Wrote ${path.relative(ROOT, REPO_FILE)}`)
  }

  if (!SKIP_BLOB && added === 0 && oldBlobs.length > 0 && blobDays === total) {
    console.log('Nothing new — leaving Blob unchanged.')
  } else if (!SKIP_BLOB) {
    const { put, del } = await import('@vercel/blob')
    const blob = await put(`${BLOB_PREFIX}-${Date.now()}.json`, json, {
      access: 'public',
      contentType: 'application/json',
      addRandomSuffix: false,
    })
    console.log(`Uploaded: ${blob.url}`)
    // Delete old copies only after the new one is safely uploaded
    if (oldBlobs.length > 0) {
      await del(oldBlobs.map((b) => b.url))
      console.log(`Deleted ${oldBlobs.length} old blob(s)`)
    }
  }

  if (failed > 0) {
    // Partial failure: data that did parse is saved, but make the run red so someone looks.
    throw new Error(`${failed} PDF(s) failed to parse`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then(() => console.log('Done.'))
    .catch((err) => {
      console.error('Error:', err.message)
      process.exit(1)
    })
}
