/**
 * One-off / occasional backfill of older SMBC history from the Internet Archive.
 *
 * SMBC keeps only ~13 monthly PDFs online. The Wayback Machine has archived
 * many older ones (https://www.smbc.co.jp/market/backnumber/fixing/pdf/YYYYMM.pdf).
 * Each monthly PDF lists the daily 第一次公表仲値 (TTM) of USD / EUR / GBP / CHF.
 * This script downloads every archived monthly PDF in the supported (2021+)
 * layout, parses it, and merges the days into data/smbc-rates.json.
 * Days that already have a daily PDF entry are left untouched.
 *
 * Run locally, review the diff, commit. The next "Fetch SMBC rates" workflow
 * run merges the repo file into Vercel Blob.
 *
 *   node scripts/backfill-smbc-wayback.mjs [cacheDir]
 *
 * Downloads go through curl: archive.org answers Node's built-in fetch with
 * HTTP 429 regardless of headers, while curl is served normally. Requests are
 * spaced out, and the run stops at the first real 429. Downloaded PDFs (and the capture list) are cached in cacheDir
 * (default: .cache/smbc-wayback, git-ignored): rerun later to continue.
 */

import { writeFile, readFile, mkdir } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import {
  parseSmbcMonthlyPdf, addMonthly, readRepoStore, sortedStore, REPO_FILE, ImageOnlyPdfError,
} from './sync-smbc.mjs'

const CDX =
  'https://web.archive.org/cdx/search/cdx?url=smbc.co.jp/market/backnumber/fixing/pdf/*' +
  '&output=json&fl=timestamp,original,statuscode,mimetype&filter=statuscode:200&collapse=urlkey&limit=10000'
const FIRST_MONTH = '202102' // older PDFs use a rotated layout without a usable text layer
const UA = 'FXConverter-backfill/1.0'

const CACHE_DIR = path.resolve(process.argv[2] ?? '.cache/smbc-wayback')
const GAP_MS = 8000 // between archive.org requests

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

class RateLimited extends Error {}

const run = promisify(execFile)

/** GET url with curl; returns the body as a Buffer. */
async function get(url, tries = 4) {
  for (let i = 1; ; i++) {
    const { stdout } = await run(
      'curl',
      ['-s', '-L', '--max-time', '90', '-A', UA, '-w', '\n%{http_code}', url],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }
    ).catch(() => ({ stdout: Buffer.from('\n0') })) // curl failed (timeout, DNS, …)
    const cut = stdout.lastIndexOf(0x0a)
    const status = parseInt(stdout.subarray(cut + 1).toString(), 10) || 0
    const body = stdout.subarray(0, cut)
    if (status === 200) return body
    if (status === 429) throw new RateLimited('archive.org rate limit (HTTP 429)')
    if (i >= tries || (status >= 400 && status < 500)) throw new Error(`HTTP ${status || 'error'}`)
    console.log(`    HTTP ${status || 'error'}, retrying…`)
    await sleep(15000 * i)
  }
}

async function loadCaptureList() {
  const file = path.join(CACHE_DIR, 'cdx.json')
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {}
  const json = JSON.parse((await get(CDX)).toString('utf8'))
  await mkdir(CACHE_DIR, { recursive: true })
  await writeFile(file, JSON.stringify(json))
  await sleep(GAP_MS)
  return json
}

async function loadPdf(ym, ts, original) {
  const file = path.join(CACHE_DIR, `${ym}.pdf`)
  try {
    return await readFile(file)
  } catch {}
  const buf = await get(`https://web.archive.org/web/${ts}id_/${original}`)
  await mkdir(CACHE_DIR, { recursive: true })
  await writeFile(file, buf)
  await sleep(GAP_MS)
  return buf
}

const rows = (await loadCaptureList()).slice(1)
// Newest capture per month, PDFs only
const byMonth = new Map()
for (const [ts, original, , mime] of rows) {
  const m = original.match(/\/fixing\/pdf\/(\d{6})\.pdf$/)
  if (!m || mime !== 'application/pdf' || m[1] < FIRST_MONTH) continue
  const cur = byMonth.get(m[1])
  if (!cur || ts > cur.ts) byMonth.set(m[1], { ts, original })
}
const months = [...byMonth.keys()].sort()
console.log(`Wayback has ${months.length} monthly PDF(s) from ${FIRST_MONTH}: ${months.join(' ')}`)

const store = await readRepoStore()
const before = Object.keys(store.dates).length
let added = 0
const failed = []
let stoppedAt = null
for (const ym of months) {
  const { ts, original } = byMonth.get(ym)
  try {
    const parsed = await parseSmbcMonthlyPdf(await loadPdf(ym, ts, original))
    const expect = `${ym.slice(0, 4)}-${parseInt(ym.slice(4), 10)}`
    if (`${parsed.year}-${parsed.month}` !== expect) throw new Error(`PDF is for ${parsed.year}-${parsed.month}`)
    const n = addMonthly(store, parsed)
    added += n
    console.log(`  + ${ym}: ${Object.keys(parsed.days).length} day(s), ${n} new`)
  } catch (e) {
    if (e instanceof RateLimited) {
      stoppedAt = ym
      console.warn(`  ! ${ym}: ${e.message} — stopping; rerun in an hour or so to continue`)
      break
    }
    failed.push(ym)
    console.warn(`  ${e instanceof ImageOnlyPdfError ? '-' : '!'} ${ym}: ${e.message}`)
  }
}

const out = sortedStore(store)
out.updatedAt = new Date().toISOString()
await writeFile(REPO_FILE, JSON.stringify(out, null, 1) + '\n')
console.log(`Added ${added} day(s). History ${before} → ${Object.keys(out.dates).length} day(s).`)
if (failed.length) console.log(`Not usable: ${failed.join(' ')}`)
if (stoppedAt) {
  console.log(`Stopped at ${stoppedAt} because of rate limiting. Rerun later to fetch the remaining months.`)
  process.exitCode = 2
}
