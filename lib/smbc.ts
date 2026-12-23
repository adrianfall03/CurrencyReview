import { unstable_cache } from 'next/cache'
import { list } from '@vercel/blob'
import { RateBasis } from './types'
import { RateMap, parseScale } from './rates'
// Snapshot committed by the sync workflow; used when Blob is unavailable (e.g. local dev).
import repoSnapshot from '@/data/smbc-rates.json'

// SMBC (三井住友銀行) daily "Exchange Quotations" (公示相場, 第1公表).
// scripts/sync-smbc.mjs (GitHub Actions) parses the daily PDFs and accumulates
// them in Vercel Blob as smbc-rates-<timestamp>.json:
//   { dates: { "YYYY-MM-DD": { pub, rates: { USD: { unit: 1, tts, ttb }, THB: { unit: 100, ... } } } } }
// Rates are JPY per `unit` of the currency. TTM is (TTS + TTB) / 2, which is how
// SMBC derives its published 仲値. Older days known only from SMBC's monthly PDFs
// (src: 'monthly') carry just `ttm` for USD / EUR / GBP / CHF.

interface SmbcQuote { unit: number; tts: number | null; ttb: number | null; ttm?: number | null }
interface SmbcDay { pub?: number; src?: 'monthly'; rates: { [code: string]: SmbcQuote } }
interface SmbcStore {
  updatedAt: string | null
  dates: { [date: string]: SmbcDay }
}

/** Search at most this many days back for a rate (covers Golden Week / New Year). */
export const SMBC_MAX_LOOKBACK_DAYS = 7

export interface SmbcData {
  store: SmbcStore
  currencies: string[]
  sortedDates: string[]
  minDate: string
  maxDate: string
  fullFrom: string
}

function toData(store: SmbcStore): SmbcData {
  const sortedDates = Object.keys(store.dates ?? {}).sort()
  const codes = new Set<string>()
  for (const d of sortedDates) {
    for (const [code, q] of Object.entries(store.dates[d].rates)) {
      if (q.tts !== null || q.ttb !== null || (q.ttm ?? null) !== null) codes.add(code)
    }
  }
  return {
    store,
    currencies: ['JPY', ...Array.from(codes).sort()],
    sortedDates,
    minDate: sortedDates[0] ?? '',
    maxDate: sortedDates[sortedDates.length - 1] ?? '',
    fullFrom: sortedDates.find((d) => store.dates[d].src !== 'monthly') ?? '',
  }
}

const snapshot = repoSnapshot as unknown as SmbcStore
const hasSnapshot = Object.keys(snapshot.dates ?? {}).length > 0

async function _fetchSmbc(): Promise<SmbcData> {
  let blobs: Awaited<ReturnType<typeof list>>['blobs']
  try {
    ;({ blobs } = await list({ prefix: 'smbc-rates' }))
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (msg.includes('No token found') || msg.includes('BLOB_READ_WRITE_TOKEN')) {
      if (hasSnapshot) return toData(snapshot)
      throw new Error(
        'Vercel Blob is not configured. ' +
        'Go to your Vercel project → Storage → Create Blob store, ' +
        'then add BLOB_READ_WRITE_TOKEN to your environment variables and redeploy.'
      )
    }
    throw e
  }

  if (blobs.length === 0) {
    if (hasSnapshot) return toData(snapshot)
    throw new Error(
      'SMBC rates not found in Blob storage. ' +
      'Please trigger the GitHub Actions workflow "Fetch SMBC rates" manually from the Actions tab.'
    )
  }

  const latest = blobs.sort(
    (a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime()
  )[0]

  const res = await fetch(latest.url, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Blob fetch failed: HTTP ${res.status}`)
  const store: SmbcStore = await res.json()

  // Union of Blob and the committed snapshot: the snapshot may hold days the Blob
  // lacks (e.g. a backfill committed before the next sync run, or a recreated Blob).
  return toData(mergeStores(store, snapshot))
}

function mergeStores(primary: SmbcStore, extra: SmbcStore): SmbcStore {
  const dates: { [date: string]: SmbcDay } = { ...(primary.dates ?? {}) }
  for (const [d, day] of Object.entries(extra.dates ?? {})) {
    const cur = dates[d]
    // A daily-PDF entry beats a monthly-only one
    if (!cur || (cur.src === 'monthly' && day.src !== 'monthly')) dates[d] = day
  }
  return { ...primary, dates }
}

export const getSmbcData = unstable_cache(_fetchSmbc, ['smbc-blob-rates'], {
  revalidate: 3600, // re-check Blob every hour; GitHub Actions uploads daily
  tags: ['smbc-rates'],
})

function pick(q: SmbcQuote, basis: RateBasis): number | null {
  if (basis === 'tts') return q.tts
  if (basis === 'ttb') return q.ttb
  if (q.ttm !== undefined && q.ttm !== null) return q.ttm
  return q.tts !== null && q.ttb !== null ? (q.tts + q.ttb) / 2 : null
}

/** Flatten the store into the conversion engine's RateMap for one rate basis. */
export async function getSmbcRates(
  basis: RateBasis
): Promise<{ rateMap: RateMap; sortedDates: string[]; fullFrom: string }> {
  const { store, sortedDates, fullFrom } = await getSmbcData()
  const rateMap: RateMap = {}
  for (const d of sortedDates) {
    const row: { [code: string]: number | null } = {}
    for (const [code, q] of Object.entries(store.dates[d].rates)) {
      const v = pick(q, basis)
      // The engine divides by parseScale(code) (e.g. KRW / IDR quoted per 100),
      // so normalise SMBC's own unit to "JPY per 1" and then apply that scale.
      row[code] = v === null ? null : (v / (q.unit || 1)) * parseScale(code)
    }
    rateMap[d] = row
  }
  return { rateMap, sortedDates, fullFrom }
}
