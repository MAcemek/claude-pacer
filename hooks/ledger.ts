/** What used the plan: one entry per prompt you sent, kept on this machine only. */
export type Task = {
  t: number
  label: string
  /** Points the 5-hour and weekly windows gained while it ran. */
  five: number
  week: number
  /** Tokens the main chat and helper agents processed (cache reads left out). */
  main: number
  helpers: number
  /** Helper agents by task description, in tokens. */
  by: Record<string, number>
  models: Record<string, number>
}

export type Journal = { t: number; rule: string; note?: string }

const DAY = 86_400_000
const KEEP = 60

/** A short name for a task: the first sentence, without the politeness in front of it. */
export const tidy = (text: string): string => {
  const flat = text.replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim()
  const polite = /^(hey|hi|ok|okay|so|please|pls|can you|could you|would you|i want you to|i need you to|i want to|let's|lets)[,:]?\s+/i
  let stripped = flat
  while (polite.test(stripped)) stripped = stripped.replace(polite, '')
  const first = stripped.split(/(?<=[.!?])\s/)[0] ?? stripped
  const text1 = first.charAt(0).toUpperCase() + first.slice(1)

  return text1.length > 48 ? `${text1.slice(0, 47)}…` : text1
}

export const startTask = (label: string, now: number): Task => ({
  t: now, label: tidy(label), five: 0, week: 0, main: 0, helpers: 0, by: {}, models: {},
})

export const addPoints = (task: Task, five: number, week: number): Task => ({
  ...task, five: task.five + Math.max(0, five), week: task.week + Math.max(0, week),
})

export type Used = { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; model: string }
export const addTurn = (task: Task, used: Used, helper: string | undefined): Task => {
  const tokens = used.input_tokens + used.output_tokens + used.cache_creation_input_tokens
  const by = { ...task.by }
  if (helper !== undefined) by[helper] = (by[helper] ?? 0) + tokens

  return {
    ...task,
    main: task.main + (helper === undefined ? tokens : 0),
    helpers: task.helpers + (helper === undefined ? 0 : tokens),
    by,
    models: { ...task.models, [used.model]: (task.models[used.model] ?? 0) + tokens },
  }
}

/** Newest first, capped, replacing the entry that started at the same moment. */
export const keep = (tasks: readonly Task[], task: Task): Task[] =>
  [task, ...tasks.filter(one => one.t !== task.t)].slice(0, KEEP)

const k = (tokens: number): string => (tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens))

const short = (model: string): string => model.replace(/^claude-/, '').replace(/-\d{8}$/, '')

/** The tasks that took the most, with how the work split between you and helpers. */
export const topLines = (tasks: readonly Task[], now: number, count = 5): string[] => {
  const recent = tasks.filter(one => now - one.t <= DAY)
  if (!recent.length) return ['Nothing recorded yet. It fills in as you work.']
  const ranked = [...recent].sort((a, b) => b.five - a.five || b.main + b.helpers - (a.main + a.helpers)).slice(0, count)
  const lines = ranked.map(one => {
    const parts = [`${one.five >= 1 ? `+${Math.round(one.five)}%` : '<1%'}  ${one.label || '(no text)'}`]
    const top = Object.entries(one.by).sort((a, b) => b[1] - a[1])[0]
    if (top) parts.push(`helpers ${k(one.helpers)}, mostly "${top[0].slice(0, 28)}" ${k(top[1])}`)
    else parts.push(`${k(one.main)} tokens`)

    return parts.join('  ·  ')
  })
  const main = recent.reduce((sum, one) => sum + one.main, 0)
  const helpers = recent.reduce((sum, one) => sum + one.helpers, 0)
  const total = main + helpers
  const models: Record<string, number> = {}
  for (const one of recent) for (const [name, value] of Object.entries(one.models)) models[name] = (models[name] ?? 0) + value
  const split = Object.entries(models).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, value]) => `${short(name)} ${k(value)}`).join(', ')
  if (total > 0) lines.push(`Last 24h: you ${Math.round((main / total) * 100)}%, helper agents ${Math.round((helpers / total) * 100)}% of ${k(total)} tokens${split ? `  ·  ${split}` : ''}`)

  return lines
}

export const addJournal = (rows: readonly Journal[], row: Journal): Journal[] => [...rows, row].slice(-300)

/** Counts what Pacer did, by rule, over the last `days` days. */
export const reportLines = (rows: readonly Journal[], tasks: readonly Task[], now: number, days: number): string[] => {
  const from = now - days * DAY
  const mine = rows.filter(one => one.t >= from)
  const counts: Record<string, number> = {}
  for (const one of mine) counts[one.rule] = (counts[one.rule] ?? 0) + 1
  const lines = [`Pacer, last ${days} day${days === 1 ? '' : 's'}:`]
  const names = Object.entries(counts).sort((a, b) => b[1] - a[1])
  if (!names.length) lines.push('  nothing needed doing: no limits crossed, nothing asked or refused.')
  for (const [name, count] of names) lines.push(`  ${count} × ${name}`)
  const used = tasks.filter(one => one.t >= from)
  if (used.length) lines.push(`  ${used.length} tasks recorded, ${Math.round(used.reduce((sum, one) => sum + one.five, 0))} 5-hour points in total`)

  return lines
}
