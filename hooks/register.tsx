import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Fold, Panel, View } from '../types'
import {
  ASK_AT, BURST_TOKENS, FULL_CHAT, HEAVY_TOKENS, HOLD_AT, MAX_RUNNING, MAX_STARTS, NOTIFY_AT, RISE_POINTS, SAVE_AT,
  budgetOf, burnRate, clock, dayFor, estimate, fingerprint, isExpensiveModel, level, live, looksHeavy, looksSimple, minutes, paceOf,
  projectHit, riseOver, summary, toneOf, until, warning, weekChart, windowId, windowOf,
} from './logic'
import type { Day, Reading, Sample, Seen } from './logic'
import { addJournal, addPoints, addTurn, keep, reportLines, startTask, topLines } from './ledger'
import type { Journal, Task } from './ledger'

const view = atom({ plugin: 'pacer', key: 'view' } as const, null as View | null)
const isNoted = atom({ plugin: 'pacer', key: 'isNoted' } as const, false)
const isHeavyNoted = atom({ plugin: 'pacer', key: 'isHeavyNoted' } as const, false)
const panel = atom({ plugin: 'pacer', key: 'panel' } as const, { isOpen: false, lines: [] } as Panel)
const running = atom({ plugin: 'pacer', key: 'running' } as const, 0)
/** Prompt Master has rewritten the draft in the box, so Undo and What changed make sense. */
const hasUndo = atom({ plugin: 'pacer', key: 'hasUndo' } as const, false)
const isCompacting = atom({ plugin: 'pacer', key: 'isCompacting' } as const, false)
const fold = atom({ plugin: 'pacer', key: 'fold' } as const, 'open' as Fold)
const hasPromptMaster = atom({ plugin: 'pacer', key: 'hasPromptMaster' } as const, false)

const TEN = minutes(10)
const HOUR = minutes(60)
type Agents = Record<string, { t: number; isHaiku: boolean }>

type Measure = {
  context: { percent?: number; tokens?: number }
  rateLimits: readonly Reading[]
  promptCache?: { expiresAt?: number; recacheTokens?: number }
}

const get = async <T,>($: EngineInterface, key: string, fallback: T): Promise<T> =>
  (((await $.store.get(key).catch(() => undefined)) as T | undefined) ?? fallback)

const log = async ($: EngineInterface, rule: string, note?: string) => {
  const now = await $.clock.now()
  const rows = await get<Journal[]>($, 'journal', [])
  await $.store.set('journal', addJournal(rows, { t: now, rule, ...(note ? { note } : {}) })).catch(() => undefined)
}

/** A toast, and the chime when it matters and sound is on. */
const tell = async ($: EngineInterface, text: string, isLoud = false) => {
  try {
    $.ui.toast(text, { timeoutMs: 9000 })
  } catch {
    // no surface to draw on
  }
  if (isLoud && (await get($, 'sound', true))) await $.audio.play({ asset: 'assets/chime.wav' }).catch(() => undefined)
}

/** Changes the task the current prompt started, and keeps the list in step. */
const bump = async ($: EngineInterface, change: (task: Task) => Task) => {
  const current = await get<Task | undefined>($, 'cur', undefined)
  if (!current) return
  const next = change(current)
  await $.store.set('cur', next)
  await $.store.set('tasks', keep(await get<Task[]>($, 'tasks', []), next))
}

/** A hint that backs off: after three showings it appears at most once a day. */
const canTip = async ($: EngineInterface, key: string, now: number, gap: number): Promise<boolean> => {
  const last = await get<number>($, `tipAt:${key}`, 0)
  const shown = await get<number>($, `tipN:${key}`, 0)
  if (now - last <= (shown >= 3 ? 24 * HOUR : gap)) return false
  await $.store.set(`tipAt:${key}`, now)
  await $.store.set(`tipN:${key}`, shown + 1)

  return true
}

/** Folds the box up to just the buttons, or back down, with a short animation of the arrow. */
const toggleFold = async ($: EngineInterface) => {
  const now = await read($, fold)
  if (now === 'closing' || now === 'opening') return
  const isClosing = now === 'open'
  await update($, fold, () => (isClosing ? 'closing' : 'opening'))
  await $.clock.sleep(60).catch(() => undefined)
  await update($, fold, () => (isClosing ? 'closed' : 'open'))
  await $.store.set('collapsed', isClosing).catch(() => undefined)
}

/** Prompt Master listens for this text in a compaction's instructions and writes the summary with Haiku. */
export const HAIKU_MARKER = '[pacer:haiku-compact]'

/** Compacts the chat. With Prompt Master installed a Haiku summary is used: far cheaper than the main model. */
const compactNow = async ($: EngineInterface) => {
  if (await read($, isCompacting)) return
  await update($, isCompacting, () => true)
  const commands = await $.command.list().catch(() => [])
  const hasHaiku = commands.some(one => one.name === 'prompt-master')
  try {
    const result = await $.session.compact({ instructions: `${hasHaiku ? `${HAIKU_MARKER} ` : ''}Keep the goal, decisions, files changed and what is left to do.` })
    if (result.skip !== undefined) $.ui.toast(`Compact skipped: ${result.skip}`)
    else {
      const before = result.tokensBefore ? `${Math.round(result.tokensBefore / 1000)}k` : 'the old size'
      const after = result.tokensAfter ? ` to ${Math.round(result.tokensAfter / 1000)}k` : ''
      $.ui.toast(hasHaiku ? `Compacted from ${before}${after} tokens with a Haiku summary. Details from earlier may be thinner.` : `Compacted from ${before}${after} tokens. (Install Prompt Master to have Haiku write the summary for less usage.)`)
    }
  } catch (error) {
    $.ui.toast(`Compact didn't work this time. Your chat is unchanged. (${String(error).slice(0, 120)})`)
  } finally {
    await update($, isCompacting, () => false)
  }
}

const refreshPanel = async ($: EngineInterface, isOpen?: boolean) => {
  const now = await $.clock.now()
  const tasks = await get<Task[]>($, 'tasks', [])
  const hist = await get<Record<string, number>>($, 'hist', {})
  const lines = ["What's using it (last 24 hours)", ...topLines(tasks, now), '', 'Share of your weekly limit used each day', ...weekChart(hist, now), '', 'How to read this: "5-hour limit" and "Weekly limit" show how much of each allowance is used. The pace word compares that with an even spread over the window.']
  await update($, panel, old => ({ isOpen: isOpen ?? old.isOpen, lines }))
}

const countRunning = async ($: EngineInterface) => {
  const now = await $.clock.now()
  const agents = await get<Agents>($, 'agents', {})
  const live1 = Object.fromEntries(Object.entries(agents).filter(([, one]) => now - one.t < 90 * 60_000))
  if (Object.keys(live1).length !== Object.keys(agents).length) await $.store.set('agents', live1)
  const count = Object.values(live1).filter(one => !one.isHaiku).length
  await update($, running, () => count)

  return count
}

/** Keeps the newest reading, the pace history, today's budget and the thresholds you crossed. */
const record = async ($: EngineInterface, measure: Measure, isQuiet = false) => {
  const now = await $.clock.now()
  const before = await read($, view)
  const freshFive = windowOf(measure.rateLimits, 'five_hour')
  const freshWeek = windowOf(measure.rateLimits, 'seven_day')
  const five = freshFive ?? before?.five
  const week = freshWeek ?? before?.week

  const samples = await get<Sample[]>($, 'samples', [])
  if (five?.resetsAt && freshFive) {
    samples.push({ t: now, five: five.percent, resetsAt: five.resetsAt })
    await $.store.set('samples', samples.slice(-200))
  }

  let fiveDelta = before?.fiveDelta
  let weekDelta = before?.weekDelta
  let deltaAt = before?.deltaAt
  const gainedFive = freshFive && before?.five?.resetsAt === freshFive.resetsAt ? freshFive.percent - (before?.five?.percent ?? freshFive.percent) : 0
  const gainedWeek = freshWeek && before?.week?.resetsAt === freshWeek.resetsAt ? freshWeek.percent - (before?.week?.percent ?? freshWeek.percent) : 0
  if (gainedFive >= 1 || gainedWeek >= 1) {
    fiveDelta = Math.round(gainedFive)
    weekDelta = Math.round(gainedWeek)
    deltaAt = now
  }
  if (gainedFive > 0 || gainedWeek > 0) await bump($, task => addPoints(task, gainedFive, gainedWeek))
  if (gainedWeek > 0) {
    const hist = await get<Record<string, number>>($, 'hist', {})
    const date = new Date(now).toDateString()
    hist[date] = (hist[date] ?? 0) + gainedWeek
    const newest = Object.keys(hist).slice(-14)
    await $.store.set('hist', Object.fromEntries(newest.map(key => [key, hist[key] ?? 0])))
  }

  let budget: { budget: number; usedToday: number } | undefined
  if (week) {
    const stored = (await $.store.get('day').catch(() => undefined)) as Day | undefined
    const seen = (await $.store.get('seen').catch(() => undefined)) as Seen | undefined
    const day = dayFor(stored, week, now, seen)
    if (day) {
      if (day !== stored) await $.store.set('day', day)
      budget = budgetOf(day, week, { hist: await get<Record<string, number>>($, 'hist', {}), reserve: await get<number>($, 'reserve', 0) })
    }
    if (week.resetsAt && freshWeek) await $.store.set('seen', { pct: week.percent, t: now, resetsAt: week.resetsAt })
  }

  const tokens = measure.context.tokens
  const next: View = {
    now,
    five,
    week,
    context: measure.context.percent,
    tokens,
    cacheExpiresAt: measure.promptCache?.expiresAt,
    recacheTokens: measure.promptCache?.recacheTokens,
    hitAt: projectHit(samples, now, five),
    fiveDelta,
    weekDelta,
    deltaAt,
    ...budget,
  }
  // Undefined fields are dropped: state holds plain JSON.
  const plain = JSON.parse(JSON.stringify(next)) as View
  await update($, view, () => plain)
  await $.store.set('lastView', plain).catch(() => undefined)
  if ((tokens ?? 0) < HEAVY_TOKENS) await update($, isHeavyNoted, () => false)

  // A reminder before the chat fills up: at 80% and again at 90%, once each until it shrinks.
  const percentFull = measure.context.percent ?? 0
  const sid = await $.session.id().catch(() => 'x')
  const told = await get<number>($, `ctxTold:${sid}`, 0)
  if (percentFull < 60 && told) await $.store.set(`ctxTold:${sid}`, 0)
  const step = percentFull >= 90 ? 90 : percentFull >= 80 ? 80 : 0
  if (step > told && !isQuiet) {
    await $.store.set(`ctxTold:${sid}`, step)
    await tell($, `This chat is ${Math.round(percentFull)}% full. Click Compact (next to What's using it) to shrink it, or /clear for a new task.`, step >= 90)
  }
  if (await read($, panel).then(one => one.isOpen)) await refreshPanel($)

  // Once per window and step: a pop-up, and a chime from 80%.
  for (const [kind, label, window] of [['five', '5-hour', five], ['week', 'Weekly', week]] as const) {
    if (!window || !freshFive && kind === 'five' || !freshWeek && kind === 'week') continue
    const step = [...NOTIFY_AT].reverse().find(at => window.percent >= at)
    if (step === undefined) continue
    const key = `told:${kind}:${window.resetsAt ?? 'x'}`
    const told = await get<number>($, key, 0)
    if (told >= step) continue
    await $.store.set(key, step)
    await log($, `reached ${step}% of the ${label.toLowerCase()} limit`)
    if (isQuiet) continue
    const left = window.resetsAt ? ` Resets in ${until(window.resetsAt, now)}.` : ''
    await tell($, step >= 100 ? `${label} limit reached.${left}` : `${label} limit ${step}% used.${left}`, step >= 80)
  }
}

const isOff = async ($: EngineInterface) => (await $.store.get('off').catch(() => undefined)) === true

/** The moment until which the person lifted every limit, if any. */
const liftedUntil = async ($: EngineInterface) => get<number>($, 'allowUntil', 0)

/** How full the plan is, and whether the person already said to carry on. */
const guard = async ($: EngineInterface, at: number) => {
  const current = await read($, view)
  const now = await $.clock.now()
  const id = windowId(current, at, now)
  // An approval given at one threshold does not carry to a higher one.
  const allowed = (await $.store.get(`allowed:${at}`).catch(() => undefined)) as string | undefined

  return { top: level(current, now), id, now, isAllowed: id !== '' && allowed === id }
}

const stats = async ($: EngineInterface): Promise<string> => {
  const now = await $.clock.now()
  const current = await read($, view)
  const samples = await get<Sample[]>($, 'samples', [])
  const hist = await get<Record<string, number>>($, 'hist', {})
  const rate = burnRate(samples, now, current?.five)
  const lines = [current ? summary(current) : 'No usage numbers yet.']
  if (rate !== undefined) lines.push(`Burn rate: ${rate.toFixed(1)} points of the 5-hour limit per hour.`)
  if (current?.hitAt) lines.push(`At this pace the 5-hour limit fills around ${clock(current.hitAt)}.`)
  if (current?.budget !== undefined) lines.push(`Today's share of the week: ${current.budget}% (used ${current.usedToday}%).`)
  lines.push('', 'Points of your week used each day:', ...weekChart(hist, now))

  return lines.join('\n')
}

export const register: Register = on => {
  const calls: number[] = []
  const fails = new Map<string, number>()
  const names = new Map<string, string>()
  let lastFingerprint = ''
  let burstOkUntil = 0
  let ignoreFillUntil = 0

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'pacer',
      description: 'Usage pace. Try: settings, top, stats, week, estimate, summary, reserve, export, report, allow, pause, resume',
      argumentHint: '[settings|top|stats|week|estimate|summary|reserve|export|report|allow|pause|resume|off|on|sound|tips|forget]',
    })
    // The box stays folded across sessions if you folded it.
    const wasFolded = await get($, 'collapsed', false)
    await update($, fold, () => (wasFolded ? 'closed' : 'open'))
    // Limits belong to the account, so what the last session saw is still right until it resets.
    const saved = await get<View | undefined>($, 'lastView', undefined)
    if (saved) await update($, view, () => ({ ...saved, now: Date.now() })).catch(() => undefined)
    const result = await next(e)
    await record($, await $.session.usage(), true).catch(() => undefined)
    const commands = await $.command.list().catch(() => [])
    await update($, hasPromptMaster, () => commands.some(one => one.name === 'prompt-master'))
    await countRunning($).catch(() => undefined)
    // One line about yesterday, once per day.
    const startNow = await $.clock.now()
    const today = new Date(startNow).toDateString()
    if ((await get($, 'summaryDay', '')) !== today) {
      await $.store.set('summaryDay', today)
      const dayStart = new Date(startNow).setHours(0, 0, 0, 0)
      const earlier = (await get<Task[]>($, 'tasks', [])).filter(one => one.t < dayStart && dayStart - one.t <= 86_400_000)
      if (earlier.length) await tell($, `Yesterday: ${earlier.length} tasks, ${Math.round(earlier.reduce((sum, one) => sum + one.five, 0))}% of the 5-hour limit used.`)
    }
    // Keeps reset times, the cold-cache warning and the helper count current while you are away.
    $.clock.every(60_000, async () => {
      const now = await $.clock.now()
      const current = await read($, view)
      for (const [kind, label] of [['five', '5-hour'], ['week', 'Weekly']] as const) {
        const window = current?.[kind]
        if (!window?.resetsAt || window.resetsAt > now) continue
        const key = `reset:${kind}:${window.resetsAt}`
        if (await get($, key, false)) continue
        await $.store.set(key, true)
        if (window.percent >= 50) await tell($, `${label} limit reset. You have a fresh allowance.`, window.percent >= 90)
      }
      await update($, view, old => (old ? { ...old, now } : old))
      await countRunning($).catch(() => undefined)
    })

    return result
  })

  // Notices when Prompt Master fills the box, so Undo can show. Reading its own state by running its
  // command would print a line in the chat each time, so this listens instead.
  on('prompt.fill', async ($, e, next) => {
    if (e.origin.kind === 'plugin' && e.origin.name.includes('prompt-master') && (await $.clock.now()) > ignoreFillUntil) {
      await update($, hasUndo, () => true)
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.measure', async ($, e, next) => {
    await record($, e).catch(() => undefined)

    return next(e)
  })

  on('command.run', { command: 'pacer' }, async ($, e) => {
    const [sub = '', arg = ''] = e.args.trim().toLowerCase().split(/\s+/)
    const now = await $.clock.now()
    if (sub === 'off' || sub === 'on') {
      await $.store.set('off', sub === 'off')

      return { text: sub === 'off' ? 'Pacer will only show numbers now; it will not restrict anything.' : 'Pacer is guarding again.' }
    }
    if (sub === 'sound' || sub === 'tips') {
      if (arg !== 'on' && arg !== 'off') return { text: `Use /pacer ${sub} on or /pacer ${sub} off.` }
      await $.store.set(sub, arg === 'on')

      return { text: `${sub === 'sound' ? 'The chime' : 'Tips (model and big-chat hints)'} is ${arg}.` }
    }
    if (sub === 'allow' || sub === 'pause') {
      const count = Number.parseInt(arg, 10)
      if (Number.isFinite(count) && count > 0) {
        await $.store.set('allowUntil', now + minutes(count))
        await log($, `you lifted the limits for ${count} min`)

        return { text: `Every Pacer limit is lifted for ${count} minutes.` }
      }
      if (sub === 'pause') {
        await $.store.set('allowUntil', now + TEN)

        return { text: 'Every Pacer limit is lifted for 10 minutes.' }
      }
      const ask = await guard($, ASK_AT)
      if (!ask.id) return { text: 'Nothing is restricted: you are under 80%.' }
      await $.store.set(`allowed:${ASK_AT}`, ask.id)
      const hold = await guard($, HOLD_AT)
      if (hold.id) await $.store.set(`allowed:${HOLD_AT}`, hold.id)

      return { text: 'Allowed until that limit resets.' }
    }
    if (sub === 'resume') {
      await $.store.set('allowUntil', 0)
      await $.store.set('pausedUntil', 0)
      await $.store.set('refusals', [])

      return { text: 'Pacer limits are back on, and any agent pause is cleared.' }
    }
    if (sub === 'top') {
      return { text: topLines(await get<Task[]>($, 'tasks', []), now, 8).join('\n') }
    }
    if (sub === 'reserve') {
      if (arg === 'off' || arg === '0') {
        await $.store.set('reserve', 0)

        return { text: 'Nothing is held back now.' }
      }
      const points = Number.parseInt(arg, 10)
      if (!Number.isFinite(points) || points < 1 || points > 90) {
        return { text: `Hold back part of the week for something big: /pacer reserve 40. Now: ${await get($, 'reserve', 0)}%. /pacer reserve off clears it.` }
      }
      await $.store.set('reserve', points)

      return { text: `Holding back ${points}% of the week. Daily shares are worked out from the rest.` }
    }
    if (sub === 'estimate') {
      const points = (await get<Task[]>($, 'tasks', [])).map(one => one.five)
      const normal = estimate(points, false)
      const heavy = estimate(points, true)

      return { text: normal === undefined ? 'Not enough history yet: it needs about 5 finished tasks.' : `A typical task has used about ${normal}% of your 5-hour limit; big ones about ${heavy}%.` }
    }
    if (sub === 'summary') {
      const start = new Date(now).setHours(0, 0, 0, 0)
      const today = (await get<Task[]>($, 'tasks', [])).filter(one => one.t >= start)
      const total = Math.round(today.reduce((sum, one) => sum + one.five, 0))

      return { text: today.length ? [`Today: ${today.length} tasks, ${total}% of the 5-hour limit used.`, ...topLines(today, now, 3)].join('\n') : 'Nothing recorded today yet.' }
    }
    if (sub === 'export') {
      const rows = await get<Task[]>($, 'tasks', [])
      const hist = await get<Record<string, number>>($, 'hist', {})
      const quote = (text: string) => `"${text.replace(/"/g, '""')}"`
      const csv = [
        'time,task,five_hour_points,week_points,main_tokens,helper_tokens',
        ...rows.map(one => [new Date(one.t).toISOString(), quote(one.label), Math.round(one.five), Math.round(one.week), one.main, one.helpers].join(',')),
        '',
        'day,week_points',
        ...Object.entries(hist).map(([day, value]) => `${quote(day)},${Math.round(value)}`),
      ].join('\n')
      await $.fs.write('pacer-history.csv', csv)

      return { text: 'Saved pacer-history.csv in the current folder.' }
    }
    if (sub === 'settings') {
      return {
        text: [
          `Restrictions: ${(await isOff($)) ? 'off (/pacer on)' : 'on (/pacer off)'}`,
          `Chime: ${(await get($, 'sound', true)) ? 'on' : 'off'} (/pacer sound on|off)`,
          `Hints: ${(await get($, 'tips', true)) ? 'on' : 'off'} (/pacer tips on|off)`,
          `Held back for something big: ${await get($, 'reserve', 0)}% (/pacer reserve 40)`,
          `Helper agents ask at ${ASK_AT}%, are refused at ${HOLD_AT}%; ${MAX_RUNNING} at once, ${MAX_STARTS} per 10 minutes.`,
          'More: top, stats, week, estimate, summary, report, export, allow, pause, resume, forget.',
        ].join('\n'),
      }
    }
    if (sub === 'stats') return { text: await stats($) }
    if (sub === 'week') return { text: weekChart(await get($, 'hist', {}), now).join('\n') }
    if (sub === 'report') {
      const days = Math.max(1, Number.parseInt(arg, 10) || 7)

      return { text: reportLines(await get<Journal[]>($, 'journal', []), await get<Task[]>($, 'tasks', []), now, days).join('\n') }
    }
    if (sub === 'forget') {
      for (const key of ['tasks', 'cur', 'journal', 'hist', 'samples']) await $.store.set(key, key === 'hist' ? {} : [])
      await refreshPanel($)

      return { text: 'Pacer forgot its task list, journal and history.' }
    }
    const current = await read($, view)
    if (!current?.five && !current?.week) return { text: 'No usage numbers yet. They appear after Claude replies once.' }
    const helpers = await countRunning($)

    return { text: [summary(current), warning(current), helpers ? `Helper agents running: ${helpers} of ${MAX_RUNNING}` : undefined].filter(Boolean).join('\n') }
  })

  // Never holds or drops a prompt. It adds a note for Claude near the limit, and shows hints.
  on('prompt.submit', async ($, e, next) => {
    await update($, hasUndo, () => false).catch(() => undefined)
    if (e.text.startsWith('/') || e.isMeta || (await isOff($))) return next(e)
    const now = await $.clock.now()
    const notes: string[] = []
    const { top } = await guard($, SAVE_AT)
    if (top >= SAVE_AT && !(await read($, isNoted))) {
      await update($, isNoted, () => true)
      notes.push(`The user's plan usage limit is ${Math.round(top)}% used. Keep replies short, avoid subagents, finish the current step, and say what is left.`)
      await log($, 'told Claude to keep replies short')
    }
    const current = await read($, view)
    if ((current?.tokens ?? 0) >= HEAVY_TOKENS && !(await read($, isHeavyNoted))) {
      await update($, isHeavyNoted, () => true)
      notes.push('This conversation is very large. Keep this turn bounded: avoid broad searches and re-reading files you already have.')
      await log($, 'told Claude the chat is large')
    }

    // Hints only: nothing here can stop the message.
    if (await get($, 'tips', true)) {
      const isCold = current?.cacheExpiresAt !== undefined && current.cacheExpiresAt <= now
      const left = 100 - Math.round(top)
      const tasks = await get<Task[]>($, 'tasks', [])
      const typical = estimate(tasks.slice(1).map(one => one.five), looksHeavy(e.text))
      if (typical !== undefined && typical >= Math.max(5, left * 0.4) && (await canTip($, 'heavy', now, minutes(20)))) {
        await tell($, `Tasks like this have used about ${typical}% of your 5-hour limit, and ${left}% is left. Worth starting only if it matters now.`)
      } else if ((current?.context ?? 0) >= FULL_CHAT && (await canTip($, 'big', now, minutes(30)))) {
        await tell($, `This chat is ${current?.context}% full. For a new task, start a fresh chat first (/clear): it costs far less.`)
      } else if (isCold && (current?.recacheTokens ?? 0) >= 100_000 && (await canTip($, 'cold', now, minutes(30)))) {
        await tell($, `You were away, so this message re-reads about ${Math.round((current?.recacheTokens ?? 0) / 1000)}k tokens. If it is a new task, /clear first.`)
      } else if (looksSimple(e.text) && isExpensiveModel(await $.session.model().catch(() => '')) && (await canTip($, 'model', now, minutes(15)))) {
        await tell($, 'Quick question? A smaller model (/model sonnet or haiku) answers this for much less of your limit.')
      }
    }

    // What this prompt goes on to use is recorded against it.
    const label = e.text.trim()
    const task = startTask(label, now)
    await $.store.set('cur', task)
    await $.store.set('tasks', keep(await get<Task[]>($, 'tasks', []), task))

    return notes.length ? next({ ...e, context: [...(e.context ?? []), ...notes] }) : next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (e.usage) {
      const used = e.usage
      const helper = e.agentId === undefined ? undefined : (names.get(e.agentId) ?? 'helper agent')
      await bump($, task => addTurn(task, used, helper)).catch(() => undefined)
      if (await read($, panel).then(one => one.isOpen)) await refreshPanel($).catch(() => undefined)
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  on('agent.report', async ($, e, next) => {
    const agents = await get<Agents>($, 'agents', {})
    if (agents[e.agentId]) {
      delete agents[e.agentId]
      await $.store.set('agents', agents)
    }
    names.delete(e.agentId)
    await countRunning($).catch(() => undefined)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    if (await isOff($)) return next(e)
    const now = await $.clock.now()
    const isLifted = (await liftedUntil($)) > now
    const hold = await guard($, HOLD_AT)
    const { top, id, isAllowed } = hold.top >= HOLD_AT ? hold : await guard($, ASK_AT)
    const percent = Math.round(top)
    const isHaiku = /haiku/i.test(e.model ?? '')
    const turnAway = async (why: string) => {
      const refusals = (await get<number[]>($, 'refusals', [])).filter(t => now - t < TEN)
      refusals.push(now)
      await $.store.set('refusals', refusals)
      // Five refusals in ten minutes: stop asking and pause new agents for a while.
      if (refusals.length >= 5) await $.store.set('pausedUntil', now + TEN)
      await log($, 'held back a helper agent', why)

      return { deny: `${why} Do this work yourself instead of starting a subagent.` }
    }

    if (!isLifted) {
      if (top >= HOLD_AT && !isAllowed) return turnAway(`The plan usage limit is ${percent}% used.`)
      if ((await get<number>($, 'pausedUntil', 0)) > now) return turnAway('Too many helper agents were refused just now, so new ones are paused for a few minutes.')
      if (e.parentAgentId !== undefined && top >= 60) return turnAway(`The plan usage limit is ${percent}% used, so helper agents may not start their own helpers.`)
    }

    const reasons: { key: string; text: string }[] = []
    if (!isLifted) {
      const samples = await get<Sample[]>($, 'samples', [])
      const current = await read($, view)
      const approved = async (key: string) => (await get<number>($, `ok:${key}`, 0)) > now
      if (top >= ASK_AT && !isAllowed) reasons.push({ key: 'plan', text: `${percent}% of your usage limit is used.` })
      if (riseOver(samples, now, current?.five, TEN) >= RISE_POINTS && !(await approved('rise'))) {
        reasons.push({ key: 'rise', text: 'Your 5-hour limit just rose fast.' })
      }
      if (current?.hitAt && current.hitAt - now < HOUR && !(await approved('pace'))) {
        reasons.push({ key: 'pace', text: `At this pace the 5-hour limit fills around ${clock(current.hitAt)}.` })
      }
      if (!isHaiku) {
        const count = await countRunning($)
        if (count >= MAX_RUNNING && !(await approved('running'))) reasons.push({ key: 'running', text: `${count} helper agents are already running.` })
        const starts = (await get<number[]>($, 'starts', [])).filter(t => now - t < TEN)
        if (starts.length >= MAX_STARTS && !(await approved('starts'))) reasons.push({ key: 'starts', text: `${starts.length} helper agents started in the last 10 minutes.` })
      }
    }

    if (reasons.length) {
      const question = `${reasons.map(one => one.text).join(' ')} Let Claude start a helper agent?`
      const choices = isHaiku ? ['Start it', "Don't"] : ['Start it', 'Start it on Haiku (cheaper)', "Don't"]
      const answer = await $.ui.ask(question, choices).catch(() => "Don't")
      if (answer === 'Start it on Haiku (cheaper)') {
        // Same helper, on the cheapest model: ask once, and it counts like any Haiku agent.
        for (const one of reasons) await $.store.set(one.key === 'plan' ? `allowed:${ASK_AT}` : `ok:${one.key}`, one.key === 'plan' ? id : now + TEN)
        await log($, 'you moved a helper agent to Haiku', reasons[0]?.key)

        return next({ ...e, model: 'haiku' })
      }
      if (answer !== 'Start it') {
        await log($, 'you declined a helper agent', reasons[0]?.key)

        return turnAway(reasons.map(one => one.text).join(' '))
      }
      for (const one of reasons) await $.store.set(one.key === 'plan' ? `allowed:${ASK_AT}` : `ok:${one.key}`, one.key === 'plan' ? id : now + TEN)
      await log($, 'you allowed a helper agent', reasons[0]?.key)
    }

    const started = await next(e)
    if (started && 'agentId' in started && started.agentId) {
      const agents = await get<Agents>($, 'agents', {})
      agents[started.agentId] = { t: now, isHaiku }
      await $.store.set('agents', agents)
      names.set(started.agentId, e.description)
      const starts = (await get<number[]>($, 'starts', [])).filter(t => now - t < TEN)
      starts.push(now)
      if (!isHaiku) await $.store.set('starts', starts)
      await countRunning($).catch(() => undefined)
    }

    return started
  }).catch(($, e, next) => next(e))

  // A wake-up Claude schedules for itself would spend the last of the limit unattended.
  on('tool.call', { tool: 'ScheduleWakeup' }, async ($, e, next) => {
    const { top, isAllowed } = await guard($, HOLD_AT)

    return top >= HOLD_AT && !isAllowed && !(await isOff($)) ? { deny: 'Usage limit is nearly reached: do not schedule more turns.' } : next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'CronCreate' }, async ($, e, next) => {
    const { top, isAllowed } = await guard($, HOLD_AT)

    return top >= HOLD_AT && !isAllowed && !(await isOff($)) ? { deny: 'Usage limit is nearly reached: do not schedule more turns.' } : next(e)
  }).catch(($, e, next) => next(e))

  // Two loop guards, both on tool calls (never on your prompts): an identical call that keeps
  // failing, and a burst of calls while the chat is huge.
  on('tool.call', async ($, e, next) => {
    if (e.tool === 'AskUserQuestion' || (await isOff($))) return next(e)
    const now = await $.clock.now()
    const isLifted = (await liftedUntil($)) > now
    const { tool_use_id: _id, consent: _consent, ...rest } = e as Record<string, unknown>
    const print = fingerprint(rest)
    if (print !== lastFingerprint) fails.clear()
    lastFingerprint = print
    if (!isLifted && (fails.get(print) ?? 0) >= 3) {
      await log($, 'stopped a retry that kept failing', e.tool)

      return { deny: 'This exact call has failed 3 times in a row. Change something (the input, the approach) before trying again.' }
    }

    calls.push(now)
    while (calls.length && now - (calls[0] ?? now) > TEN) calls.shift()
    const current = await read($, view)
    if (!isLifted && (current?.tokens ?? 0) >= BURST_TOKENS && calls.length >= 20 && burstOkUntil <= now) {
      const answer = await $.ui
        .ask(`${calls.length} tool calls in 10 minutes on a very large chat (${Math.round((current?.tokens ?? 0) / 1000)}k tokens) is costly. Keep going?`, ['Keep going', 'Stop'])
        .catch(() => 'Keep going')
      if (answer === 'Stop') {
        await log($, 'you stopped a burst of tool calls on a huge chat')

        return { deny: 'The user asked to stop: this chat is very large and many tool calls ran. Summarise where things stand and ask how to proceed.' }
      }
      burstOkUntil = now + HOUR
    }

    const result = await next(e)
    if (result && 'isError' in result && result.isError) fails.set(print, (fails.get(print) ?? 0) + 1)
    else fails.clear()

    return result
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const current = await read($, view)
    const { Box, Text, Button } = $.ui.resolve(e)
    const state = await read($, panel)
    const folded = await read($, fold)
    const isBusyCompact = await read($, isCompacting)
    const isShown = folded !== 'closed'
    const helpers = await read($, running)
    // Asked at draw time: Prompt Master may finish loading after this mod does.
    const commands = await $.command.list().catch(() => [])
    const hasPm = commands.some(one => one.name === 'prompt-master')
    const canUndo = hasPm && (await read($, hasUndo))
    const hasNumbers = current !== null && (live(current.five, current.now) !== undefined || live(current.week, current.now) !== undefined)
    const now = current?.now ?? 0
    const paint = { good: 'success', close: 'warning', over: 'error' } as const
    const words = { good: 'well within pace', close: 'on pace', over: 'going too fast' } as const
    const isFresh = current?.deltaAt !== undefined && now - current.deltaAt < minutes(5)

    const meters = !current || !hasNumbers
      ? [<Text key="wait" dimColor>Usage limits: shown after Claude's first reply.</Text>]
      : (['five', 'week'] as const).flatMap(kind => {
        const window = live(current[kind], now)
        if (!window) return []
        const pace = paceOf(window, kind, now)
        const delta = kind === 'five' ? current.fiveDelta : current.weekDelta
        const text = [
          `${kind === 'five' ? '5-hour limit' : 'Weekly limit'}: ${Math.round(window.percent)}% used${isFresh && delta ? ` (+${delta}% from the last reply)` : ''}`,
          window.resetsAt ? `resets in ${until(window.resetsAt, now)}` : '',
          window.percent >= 90 ? 'almost full' : words[toneOf(window.percent, pace)],
        ].filter(Boolean).join('  ·  ')

        return [<Text key={kind} color={paint[toneOf(window.percent, pace)]}>{text}</Text>]
      })

    const extras = current && hasNumbers
      ? [
        current.budget !== undefined ? `Today: ${current.usedToday}% used of ${current.budget}% planned` : '',
        current.context !== undefined ? `This chat: ${current.context}% full` : '',
        current.cacheExpiresAt !== undefined ? (current.cacheExpiresAt > now ? `Cache warm for ${until(current.cacheExpiresAt, now)}` : 'Cache cold') : '',
        helpers ? `Helper agents: ${helpers} of ${MAX_RUNNING}` : '',
      ].filter(Boolean).join('  ·  ')
      : ''
    const alert = current && hasNumbers ? warning(current) : undefined

    const arrow = folded === 'open' ? '^' : folded === 'closed' ? 'v' : '–'
    const toggle = <Button key="fold" label={arrow} onPress={() => toggleFold($)} />

    return (
      <Box flexDirection="column">
        {isShown && <Box flexDirection="row" justifyContent="flex-end">{toggle}</Box>}
        {isShown && meters}
        {isShown && extras && <Text dimColor>{extras}</Text>}
        {isShown && alert !== undefined && <Text color="warning">Heads up: {alert}</Text>}
        <Box flexDirection="row" gap={1}>
          {hasPm && <Button key="pm" label="Prompt Master" onPress={() => { void $.command.run({ command: 'prompt-master', args: '' }) }} />}
          {canUndo && <Button key="undo" label="Undo" onPress={async () => { await update($, hasUndo, () => false); ignoreFillUntil = (await $.clock.now()) + 3000; void $.command.run({ command: 'prompt-master', args: 'undo' }) }} />}
          {canUndo && <Button key="changes" label="What changed" onPress={() => { void $.command.run({ command: 'prompt-master', args: 'changes' }) }} />}
          <Button
            key="top"
            label={state.isOpen && isShown ? 'Hide details' : "What's using it"}
            onPress={async () => {
              // Folded: open the box and show the details in one click.
              if ((await read($, fold)) === 'closed') {
                await refreshPanel($, true)
                await toggleFold($)

                return
              }
              const open = (await read($, panel)).isOpen
              await refreshPanel($, !open)
              // "Hide details" also folds the box down to just the buttons.
              if (open) await toggleFold($)
            }}
          />
          {(((current?.context ?? 0) >= FULL_CHAT) || isBusyCompact) && (
            <Button key="compact" label={isBusyCompact ? 'Compacting…' : 'Compact'} onPress={() => compactNow($)} />
          )}
          {!isShown && <Box flexGrow={1} />}
          {!isShown && toggle}
        </Box>
        {isShown && state.isOpen && state.lines.map((line, index) => <Text key={String(index)} dimColor={line === ''}>{line || ' '}</Text>)}
      </Box>
    )
  })
}
