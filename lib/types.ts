export type Source = 'mizuho' | 'ecb' | 'murc' | 'smbc'
export type RateBasis = 'ttm' | 'tts' | 'ttb'
export type RoundingMode = 'half_up' | 'up' | 'down'
export type DateMode = 'day' | 'month'

export interface CurrenciesResponse {
  currencies: string[]
  minDate: string
  maxDate: string
  years: string[]
  /** SMBC: first date with full data (TTS / TTB, all currencies); earlier days are TTM for 4 majors only */
  fullFrom?: string
}

export interface ConvertRequest {
  source: Source
  from: string
  to: string
  dateMode: DateMode
  day: string
  year: string
  month: string
  basis: RateBasis
  amount: string
  rounding: RoundingMode
  decimals: string
}

export interface ConvertResponse {
  result: string
  usedDate: string
  selDate: string
  rateFrom: string
  rateTo: string
  rateCross: string
  auditSummary: string
  rateInfo: string
  fallback: string
  error?: string
}
