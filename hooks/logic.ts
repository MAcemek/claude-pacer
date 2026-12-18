import type { View, Window } from '../types'

export const ASK_AT = 80
export const SAVE_AT = 90
export const HOLD_AT = 95
export const FULL_CHAT = 70
export const HEAVY_TOKENS = 300_000
export const BURST_TOKENS = 400_000
export const MAX_RUNNING = 4
export const MAX_STARTS = 12
export const RISE_POINTS = 20
export const NOTIFY_AT = [50, 80, 90, 100] as const
const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const WEEK = 7 * DAY
const FIVE_HOURS = 5 * HOUR
const LOOKBACK = 30 * MIN

export type Sample = { t: number; five: number; resetsAt: number }
export type Day = { date: string; startPct: number; startAt: number; resetsAt: number }
export type Seen = { pct: number; t: number; resetsAt: number }
export type Reading = { kind: string; percentUsed: number; resetsAt?: string }

export const windowOf = (readings: readonly Reading[], kind: string): Window | undefined => {
  const found = readings.find(one => one.kind === kind)
  if (!found) return undefined
  const resetsAt = found.resetsAt ? Date.parse(found.resetsAt) : NaN

  return { percent: found.percentUsed, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) }
}

/** A window whose reset time has passed is empty again, whatever was last read. */
export const live = (window: Window | undefined, now: number): Window | undefined =>
  window?.resetsAt !== undefined && window.resetsAt <= now ? { percent: 0 } : window

/** The fuller of the two plan windows. */
export const level = (view: View | null, now: number): number =>
  Math.max(live(view?.five, now)?.percent ?? 0, live(view?.week, now)?.percent ?? 0)

/** Names the windows that are over `at`, so an approval lasts only until they reset. */
export const windowId = (view: View | null, at: number, now: number): string =>
  [view?.five, view?.week]
    .filter(one => (live(one, now)?.percent ?? 0) >= at)
    .map(one => String(one?.resetsAt ?? 'unknown'))
    .join('+')

/** When the 5-hour window fills at the recent rate; absent when it resets first. */
export const projectHit = (samples: readonly Sample[], now: number, five: Window | undefined): number | undefined => {
  if (!five?.resetsAt || five.percent >= 100) return undefined
  const recent = samples.filter(one => one.resetsAt === five.resetsAt && now - one.t <= LOOKBACK)
  const first = recent[0]
  if (!first) return undefined
  const span = now - first.t
  const rise = five.percent - first.five
  // Too short or too small a rise is noise, not a pace.
  if (span < 5 * MIN || rise < 2) return undefined
  const hit = now + ((100 - five.percent) * span) / rise

  return hit < five.resetsAt ? hit : undefined
}

/** Points the 5-hour window gained over the last `span` ms (same window only). */
export const riseOver = (samples: readonly Sample[], now: number, five: Window | undefined, span: number): number => {
  if (!five?.resetsAt) return 0
  const recent = samples.filter(one => one.resetsAt === five.resetsAt && now - one.t <= span)
  const first = recent[0]

  return first ? Math.max(0, five.percent - first.five) : 0
}

/** Burn rate in points per hour over the last hour of the current 5-hour window. */
export const burnRate = (samples: readonly Sample[], now: number, five: Window | undefined): number | undefined => {
  if (!five?.resetsAt) return undefined
  const recent = samples.filter(one => one.resetsAt === five.resetsAt && now - one.t <= HOUR)
  const first = recent[0]
  if (!first || now - first.t < 5 * MIN) return undefined

  return Math.max(0, ((five.percent - first.five) * HOUR) / (now - first.t))
}

/** How much of a window has passed, 0 to 1: where an even pace would be. */
export const paceOf = (window: Window | undefined, length: 'five' | 'week', now: number): number | undefined => {
  if (window?.resetsAt === undefined || window.resetsAt <= now) return undefined
  const span = length === 'five' ? FIVE_HOURS : WEEK

  return Math.min(1, Math.max(0, 1 - (window.resetsAt - now) / span))
}

const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']
/** A bar of `width` cells, filled to `percent`, with a │ where an even pace would be. */
export const bar = (percent: number, pace: number | undefined, width = 10): string => {
  const eighths = Math.round((Math.min(100, Math.max(0, percent)) / 100) * width * 8)
  const whole = Math.floor(eighths / 8)
  const cells: string[] = []
  for (let i = 0; i < width; i += 1) {
    if (i < whole) cells.push('█')
    else if (i === whole && eighths % 8) cells.push(EIGHTHS[eighths % 8] ?? '')
    else cells.push('░')
  }
  if (pace !== undefined) cells[Math.min(width - 1, Math.floor(pace * width))] = '│'

  return cells.join('')
}

export type Tone = 'good' | 'close' | 'over'
/** Green while behind an even pace, yellow when close, red when ahead or nearly full. */
export const toneOf = (percent: number, pace: number | undefined): Tone => {
  if (percent >= 90) return 'over'
  if (pace === undefined) return percent >= 75 ? 'close' : 'good'
  const gap = percent - pace * 100
  if (gap > 10) return 'over'

  return gap > -5 ? 'close' : 'good'
}

export const faceOf = (percent: number, pace: number | undefined): string => {
  if (percent >= 100) return '💀'
  if (percent >= 90) return '🥵'
  if (pace === undefined) return '🙂'
  const gap = percent - pace * 100

  return gap > 10 ? '😬' : gap < -10 ? '😎' : '🙂'
}

/** "2h13m", "41m", "3d 4h": how long until `at`. */
export const until = (at: number, now: number): string => {
  const ms = Math.max(0, at - now)
  const days = Math.floor(ms / DAY)
  const hours = Math.floor((ms % DAY) / HOUR)
  const minutes = Math.floor((ms % HOUR) / MIN)
  if (days) return `${days}d ${hours}h`
  if (hours) return `${hours}h${String(minutes).padStart(2, '0')}m`

  return `${minutes}m`
}

const midnight = (at: number): number => new Date(at).setHours(0, 0, 0, 0)

/**
 * Starts a day record on a new date or a new weekly window. The day opens at
 * the last reading the machine saw before today (so use overnight and from an
 * earlier session counts), or at 0 when the weekly window began today.
 */
export const dayFor = (stored: Day | undefined, week: Window, now: number, seen?: Seen): Day | undefined => {
  if (!week.resetsAt) return undefined
  const date = new Date(now).toDateString()
  if (stored && stored.date === date && stored.resetsAt === week.resetsAt) return stored
  const windowStart = week.resetsAt - WEEK
  const dayStart = midnight(now)
  if (windowStart >= dayStart) return { date, startPct: 0, startAt: windowStart, resetsAt: week.resetsAt }
  const startPct = seen && seen.resetsAt === week.resetsAt ? Math.min(seen.pct, week.percent) : week.percent

  return { date, startPct, startAt: dayStart, resetsAt: week.resetsAt }
}

/** What you use on each weekday, on average, from the days Pacer has seen. */
const weekdayAverages = (hist: Readonly<Record<string, number>>): number[] | undefined => {
  const sums = [0, 0, 0, 0, 0, 0, 0]
  const counts = [0, 0, 0, 0, 0, 0, 0]
  for (const [date, value] of Object.entries(hist)) {
    const at = Date.parse(date)
    if (!Number.isFinite(at)) continue
    const weekday = new Date(at).getDay()
    sums[weekday] = (sums[weekday] ?? 0) + value
    counts[weekday] = (counts[weekday] ?? 0) + 1
  }
  if (counts.reduce((sum, one) => sum + one, 0) < 7) return undefined
  const mean = sums.reduce((sum, one) => sum + one, 0) / Math.max(1, counts.reduce((sum, one) => sum + one, 0))

  // A weekday you never use still gets a quarter of an average day, so the plan stays sane.
  return sums.map((sum, i) => Math.max((counts[i] ?? 0) ? sum / (counts[i] ?? 1) : mean, mean * 0.25))
}

export type BudgetExtra = { hist: Readonly<Record<string, number>>; reserve?: number }

/**
 * Today's share of what is left of the week. With a week or more of history the
 * days you usually use more get a bigger share; `reserve` points are held back.
 */
export const budgetOf = (day: Day, week: Window, extra?: BudgetExtra): { budget: number; usedToday: number } => {
  const daysLeft = Math.max(1, Math.ceil((day.resetsAt - day.startAt) / DAY))
  const left = Math.max(0, 100 - day.startPct - (extra?.reserve ?? 0))
  const averages = extra ? weekdayAverages(extra.hist) : undefined
  let share = 1 / daysLeft
  if (averages) {
    const weights = Array.from({ length: daysLeft }, (_, i) => averages[new Date(day.startAt + i * DAY).getDay()] ?? 1)
    const total = weights.reduce((sum, one) => sum + one, 0)
    if (total > 0) share = (weights[0] ?? 1) / total
  }

  return { budget: Math.round(left * share), usedToday: Math.round(Math.max(0, week.percent - day.startPct)) }
}

export const looksHeavy = (text: string): boolean =>
  text.length >= 500 || /\b(refactor|implement|build|migrate|rewrite|research|audit|across the|whole (repo|project|codebase))\b/i.test(text)

/** What tasks like this have cost in 5-hour points: typical, and heavy ones at the 75th percentile. */
export const estimate = (points: readonly number[], isHeavy: boolean): number | undefined => {
  const used = points.filter(one => one >= 1).sort((a, b) => a - b)
  if (used.length < 5) return undefined

  return used[Math.min(used.length - 1, Math.floor(used.length * (isHeavy ? 0.75 : 0.5)))]
}

export const clock = (at: number): string => {
  const date = new Date(at)
  const hours = date.getHours()

  return `${hours % 12 || 12}:${String(date.getMinutes()).padStart(2, '0')}${hours < 12 ? 'am' : 'pm'}`
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const dayName = (at: number): string => DAYS[new Date(at).getDay()] ?? ''

export const summary = (view: View): string => {
  const five = live(view.five, view.now)
  const week = live(view.week, view.now)
  const parts: string[] = []
  if (five) parts.push(`5-hour ${Math.round(five.percent)}%${five.resetsAt ? ` (resets ${clock(five.resetsAt)})` : ''}`)
  if (week) parts.push(`Week ${Math.round(week.percent)}%${week.resetsAt ? ` (resets ${dayName(week.resetsAt)})` : ''}`)
  if (view.budget !== undefined) parts.push(`Today ${view.usedToday}% of ${view.budget}%`)
  if (view.context !== undefined) parts.push(`Chat ${view.context}% full`)
  const cache = cacheLine(view)
  if (cache) parts.push(cache)

  return parts.join('  ·  ')
}

/** How long the prompt cache stays warm, or that it has gone cold. */
export const cacheLine = (view: View): string | undefined => {
  if (view.cacheExpiresAt === undefined) return undefined

  return view.cacheExpiresAt > view.now ? `Cache warm ${until(view.cacheExpiresAt, view.now)}` : 'Cache cold'
}

const k = (tokens: number): string => (tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens))

/** The one most important thing to say, or nothing. */
export const warning = (view: View): string | undefined => {
  const top = level(view, view.now)
  if (top >= HOLD_AT) return 'Nearly at your limit. Save it for what matters most.'
  if (top >= SAVE_AT) return 'Over 90% used. Switch to a cheaper model and finish only what matters.'
  if (view.hitAt) return `At this pace you'll hit the 5-hour limit around ${clock(view.hitAt)}.`
  if (view.budget !== undefined && (view.usedToday ?? 0) > view.budget) return "You're past today's share of the week."
  if ((view.context ?? 0) >= FULL_CHAT) return 'This chat is very full. Start a new one for a new task, or use /compact.'
  const isCold = view.cacheExpiresAt !== undefined && view.cacheExpiresAt <= view.now
  if (isCold && (view.recacheTokens ?? 0) >= 100_000) {
    return `You were away, so the next message re-reads about ${k(view.recacheTokens ?? 0)} tokens. /clear first if it is a new task.`
  }

  return undefined
}

/** Seven days of points used per day, as bars. `hist` maps a date string to points. */
export const weekChart = (hist: Readonly<Record<string, number>>, now: number): string[] => {
  const days: { name: string; value: number }[] = []
  for (let back = 6; back >= 0; back -= 1) {
    const at = now - back * DAY
    days.push({ name: dayName(at), value: Math.round(hist[new Date(at).toDateString()] ?? 0) })
  }
  const max = Math.max(1, ...days.map(one => one.value))

  return days.map(one => `${one.name}: ${one.value}%${one.value ? `  ${'█'.repeat(Math.max(1, Math.round((one.value / max) * 12)))}` : ''}`)
}

const SIMPLE_START = /^(what|what's|whats|why|how do|how does|how can|when|where|who|which|is|are|can|could|does|do|explain|define|translate|summari[sz]e|tell me)\b/i
const HARD_WORDS = /\b(refactor|implement|build|create|fix|debug|write|migrate|review|test|deploy|install|design|plan|analy[sz]e|research)\b/i
/** A short plain question that a cheaper model answers as well. */
export const looksSimple = (text: string): boolean =>
  text.length > 0 && text.length <= 140 && !text.includes('\n') && !text.includes('```') && SIMPLE_START.test(text.trim()) && !HARD_WORDS.test(text)

export const isExpensiveModel = (model: string): boolean => /opus|fable|mythos/i.test(model)

/** Short code for an identical tool call, so a failing retry can be recognised. */
export const fingerprint = (value: unknown): string => {
  const text = JSON.stringify(value) ?? ''
  let hash = 5381
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0

  return String(hash >>> 0)
}

export const minutes = (count: number): number => count * MIN
