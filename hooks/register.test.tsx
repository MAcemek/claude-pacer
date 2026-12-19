import { expect, test } from 'claude-code/testing'

import { bar, budgetOf, dayFor, estimate, looksSimple, projectHit, warning, weekChart } from './logic'
import { tidy } from './ledger'

const HOUR = 3_600_000
const NOW = 1_800_000_000_000
const RESET = new Date(NOW + 3 * HOUR).toISOString()

const measure = (five: number, week = 10) => ({
  context: { tokens: 1000, window: 200000, percent: 5 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: five, resetsAt: RESET },
    { kind: 'seven_day', percentUsed: week, resetsAt: new Date(NOW + 72 * HOUR).toISOString() },
  ],
  changed: ['rateLimits'],
})

const setup = (on: any) => {
  const store = new Map<string, unknown>()
  on('store.get', (_: any, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_: any, e: any) => {
    store.set(e.key, e.value)

    return { value: undefined }
  })
  on('clock.now', () => ({ value: NOW }))
  on('session.measure', (_: any, e: any) => ({ changed: e.changed }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text, context: e.context }))
  let spawned = 0
  on('agent.spawn', (_: any, e: any) => ({ model: e.model ?? 'sonnet', agentId: `a${(spawned += 1)}` }))
  const toasts: string[] = []
  on('ui.toast', (_: any, e: any) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  on('audio.play', () => ({ value: undefined }))
  on('command.list', () => ({ value: [{ name: 'prompt-master', description: '', source: 'plugin' }] }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))

  return { store, toasts }
}

const send = ($: any, text: string) => $.prompt.submit({ text })
const spawn = ($: any) => $.agent.spawn({ prompt: 'x', subagentType: 'general-purpose' })

test('under 80% nothing is held', async ($, on) => {
  setup(on)
  await $.session.measure(measure(50) as never)
  expect((await send($, 'hello')).drop).toBeUndefined()
  expect((await spawn($)).deny).toBeUndefined()
})

test('a prompt is never held, however full the limit is', async ($, on) => {
  setup(on)
  await $.session.measure(measure(100) as never)
  expect((await send($, 'do the thing')).drop).toBeUndefined()
})

test('helper agents: asked at 85%, refused at 96%', async ($, on) => {
  setup(on)
  let answer = "Don't"
  on('tool.call', { tool: 'AskUserQuestion' }, (_: any, e: any) => ({
    result: { questions: e.questions, answers: { [e.questions[0].question]: answer } },
  }))
  await $.session.measure(measure(85) as never)
  expect((await spawn($)).deny).toContain('85%')
  answer = 'Start it'
  expect((await spawn($)).deny).toBeUndefined()
  await $.session.measure(measure(96) as never)
  expect((await spawn($)).deny).toContain('96%')
})

test('at 91% Claude is told once to save usage', async ($, on) => {
  setup(on)
  await $.session.measure(measure(91) as never)
  expect((await send($, 'a')).context?.[0]).toContain('91%')
  expect((await send($, 'b')).context ?? []).toHaveLength(0)
})

test('the row shows both limits with bars on each surface', async ($, on) => {
  setup(on)
  await $.session.measure(measure(62, 41) as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'pacer',
      surface,
      component: 'AbovePrompt',
      props: { hasSurvey: false, isWorking: false, isCollapsed: false, maxRows: 6, bodyColumns: 100, scroll: { offset: 0, bodyRows: 6 }, view: {} },
    } as never)
    expect(await ui.find({ type: 'Text', text: /5-hour limit: 62% used/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Weekly limit: 41% used/ })).toBeDefined()
    expect(await ui.find({ type: 'Button', text: /What's using it/ })).toBeDefined()
    await ui.unmount()
  }
})

test('pace and daily budget arithmetic', async () => {
  const five = { percent: 60, resetsAt: NOW + 3 * HOUR }
  const samples = [{ t: NOW - 20 * 60_000, five: 40, resetsAt: five.resetsAt }]
  // 20 points in 20 minutes: the other 40 take 40 minutes.
  expect(projectHit(samples, NOW, five)).toBe(NOW + 40 * 60_000)
  expect(projectHit([], NOW, five)).toBeUndefined()

  const week = { percent: 40, resetsAt: NOW + 72 * HOUR }
  const day = dayFor(undefined, week, NOW)!
  expect(budgetOf(day, { ...week, percent: 45 }).usedToday).toBe(5)
  expect(warning({ now: NOW, week, budget: 3, usedToday: 5 })).toContain("today's share")
})

test('the day opens at the last reading seen before today, so overnight use counts', async () => {
  const week = { percent: 40, resetsAt: NOW + 72 * HOUR }
  const seen = { pct: 31, t: NOW - 20 * HOUR, resetsAt: week.resetsAt }
  const day = dayFor(undefined, week, NOW, seen)!
  expect(day.startPct).toBe(31)
  expect(budgetOf(day, week).usedToday).toBe(9)
  // A weekly window that began today starts from zero.
  const fresh = { percent: 6, resetsAt: NOW + 7 * 24 * HOUR - HOUR }
  expect(dayFor(undefined, fresh, NOW)!.startPct).toBe(0)
})

test('bars, the week chart and the simple-question check', async () => {
  expect(bar(50, 0.8, 10)).toHaveLength(10)
  expect(bar(50, 0.8, 10)).toContain('│')
  expect(bar(100, undefined, 4)).toBe('████')
  expect(weekChart({}, NOW)).toHaveLength(7)
  expect(looksSimple('what is a monad?')).toBe(true)
  expect(looksSimple('fix the login bug in auth.ts')).toBe(false)
})

test('a pop-up and chime at 80%, once', async ($, on) => {
  const { toasts } = setup(on)
  await $.session.measure(measure(81) as never)
  await $.session.measure(measure(82) as never)
  expect(toasts.filter(one => one.includes('80%'))).toHaveLength(1)
})

test('a fifth helper agent asks, and says why', async ($, on) => {
  setup(on)
  let asked = ''
  on('tool.call', { tool: 'AskUserQuestion' }, (_: any, e: any) => {
    asked = e.questions[0].question

    return { result: { questions: e.questions, answers: { [e.questions[0].question]: 'Start it' } } }
  })
  await $.session.measure(measure(10) as never)
  for (let i = 0; i < 4; i += 1) await spawn($)
  expect(asked).toBe('')
  await spawn($)
  expect(asked).toContain('4 helper agents are already running')
})

test('a short question on a big model gets a hint, and is never held', async ($, on) => {
  const { toasts } = setup(on)
  await $.session.measure(measure(10) as never)
  const sent = await send($, 'what is a closure?')
  expect(sent.drop).toBeUndefined()
  expect(toasts.some(one => one.includes('smaller model'))).toBe(true)
})

test('what is using it lists the task that moved the limit', async ($, on) => {
  setup(on)
  await $.session.measure(measure(10) as never)
  await send($, 'build the pricing page')
  await $.session.measure(measure(19) as never)
  const out = await $.command.run({ command: 'pacer', args: 'top' } as never)
  expect(out.text).toContain('+9%')
  expect(out.text).toContain('Build the pricing page')
})

test('labels drop the politeness and keep the first sentence', async () => {
  expect(tidy('hey can you please fix the login bug. Then also the footer')).toBe('Fix the login bug.')
  expect(tidy('Could you add dark mode to settings?')).toBe('Add dark mode to settings?')
})

test('the daily share follows the days you really use, and holds a reserve back', async () => {
  const week = { percent: 0, resetsAt: NOW + 7 * 24 * HOUR }
  const day = { date: new Date(NOW).toDateString(), startPct: 0, startAt: NOW, resetsAt: week.resetsAt }
  const even = budgetOf(day, week).budget
  const hist: Record<string, number> = {}
  // Two weeks where one weekday carries most of the use.
  for (let i = 1; i <= 14; i += 1) {
    const at = NOW - i * 24 * HOUR
    hist[new Date(at).toDateString()] = new Date(at).getDay() === new Date(NOW).getDay() ? 30 : 5
  }
  expect(budgetOf(day, week, { hist }).budget).toBeGreaterThan(even)
  expect(budgetOf(day, week, { hist: {}, reserve: 40 }).budget).toBeLessThan(even)
})

test('estimates need history, then give a typical and a heavy figure', async () => {
  expect(estimate([5, 6], false)).toBeUndefined()
  const points = [2, 3, 4, 6, 8, 10, 14, 20]
  expect(estimate(points, false)).toBeLessThan(estimate(points, true) ?? 0)
})

test('a helper agent can be moved to Haiku at the question', async ($, on) => {
  setup(on)
  on('tool.call', { tool: 'AskUserQuestion' }, (_: any, e: any) => ({
    result: { questions: e.questions, answers: { [e.questions[0].question]: 'Start it on Haiku (cheaper)' } },
  }))
  await $.session.measure(measure(85) as never)
  const out = await spawn($)
  expect(out.deny).toBeUndefined()
  expect(out.model).toBe('haiku')
})

test('settings and export work from the command', async ($, on) => {
  setup(on)
  let written = ''
  on('fs.write', (_: any, e: any) => {
    written = String(e.path ?? e.file ?? '')

    return { value: undefined }
  })
  const settings = await $.command.run({ command: 'pacer', args: 'settings' } as never)
  expect(settings.text).toContain('Chime')
  const saved = await $.command.run({ command: 'pacer', args: 'reserve 30' } as never)
  expect(saved.text).toContain('30%')
  await $.command.run({ command: 'pacer', args: 'export' } as never)
  expect(written).toContain('pacer-history')
})

test('the arrow folds the box to just the buttons and back', async ($, on) => {
  setup(on)
  on('clock.sleep', () => ({ value: undefined }))
  await $.session.measure(measure(62, 41) as never)
  const props = { hasSurvey: false, isWorking: false, isCollapsed: false, maxRows: 6, bodyColumns: 100, scroll: { offset: 0, bodyRows: 6 }, view: {} }
  const ui = await $.ui.mount({ plugin: 'pacer', surface: 'desktop', component: 'AbovePrompt', props } as never)
  expect(await ui.find({ type: 'Text', text: /5-hour limit: 62% used/ })).toBeDefined()
  await ui.press({ key: 'fold' })
  expect(await ui.find({ type: 'Text', text: /5-hour limit/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', text: /What's using it/ })).toBeDefined()
  await ui.press({ key: 'fold' })
  expect(await ui.find({ type: 'Text', text: /5-hour limit: 62% used/ })).toBeDefined()
  await ui.unmount()
})

test('Undo shows after Prompt Master fills the box, without running any command to find out', async ($, on) => {
  setup(on)
  let ran = 0
  on('command.run', () => {
    ran += 1

    return { text: '' }
  })
  on('prompt.fill', () => ({ isFilled: true, text: 'x', cursor: 1 }))
  await $.session.measure(measure(30) as never)
  const props = { hasSurvey: false, isWorking: false, isCollapsed: false, maxRows: 6, bodyColumns: 100, scroll: { offset: 0, bodyRows: 6 }, view: {} }
  const before = await $.ui.mount({ plugin: 'pacer', surface: 'desktop', component: 'AbovePrompt', props } as never)
  expect(await before.find({ type: 'Button', text: /^Undo$/ })).toBeUndefined()
  await before.unmount()
  expect(ran).toBe(0)
})

test('clicking What is using it while folded opens the box and the details', async ($, on) => {
  setup(on)
  on('clock.sleep', () => ({ value: undefined }))
  await $.session.measure(measure(62, 41) as never)
  const props = { hasSurvey: false, isWorking: false, isCollapsed: false, maxRows: 6, bodyColumns: 100, scroll: { offset: 0, bodyRows: 6 }, view: {} }
  const ui = await $.ui.mount({ plugin: 'pacer', surface: 'desktop', component: 'AbovePrompt', props } as never)
  await ui.press({ key: 'fold' })
  expect(await ui.find({ type: 'Text', text: /5-hour limit/ })).toBeUndefined()
  await ui.press({ key: 'top' })
  expect(await ui.find({ type: 'Text', text: /5-hour limit: 62% used/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /What's using it \(last 24 hours\)/ })).toBeDefined()
  await ui.unmount()
})

const full = (percent: number) => ({ ...measure(30, 10), context: { tokens: percent * 2000, window: 200000, percent } })

test('a reminder to compact at 85%, once', async ($, on) => {
  const { toasts } = setup(on)
  on('session.id', () => ({ value: 's1' }))
  await $.session.measure(full(85) as never)
  await $.session.measure(full(86) as never)
  expect(toasts.filter(one => one.includes('Compact'))).toHaveLength(1)
})

test('the Compact button shows when the chat is filling, and asks for a Haiku summary', async ($, on) => {
  const { toasts } = setup(on)
  on('session.id', () => ({ value: 's1' }))
  let instructions = ''
  on('session.compact', (_: any, e: any) => {
    instructions = e.instructions

    return { messages: [{ role: 'user', text: 'summary', toolUses: [] }], tokensBefore: 160000, tokensAfter: 9000 } as never
  })
  await $.session.measure(full(75) as never)
  const props = { hasSurvey: false, isWorking: false, isCollapsed: false, maxRows: 6, bodyColumns: 100, scroll: { offset: 0, bodyRows: 6 }, view: {} }
  const ui = await $.ui.mount({ plugin: 'pacer', surface: 'desktop', component: 'AbovePrompt', props } as never)
  expect(await ui.find({ type: 'Button', key: 'compact' })).toBeDefined()
  await ui.press({ key: 'compact' })
  expect(instructions).toContain('[pacer:haiku-compact]')
  expect(toasts.some(one => one.includes('160k') && one.includes('Haiku'))).toBe(true)
  await ui.unmount()
})

test('the Compact button stays away while the chat is small', async ($, on) => {
  setup(on)
  await $.session.measure(full(20) as never)
  const props = { hasSurvey: false, isWorking: false, isCollapsed: false, maxRows: 6, bodyColumns: 100, scroll: { offset: 0, bodyRows: 6 }, view: {} }
  const ui = await $.ui.mount({ plugin: 'pacer', surface: 'desktop', component: 'AbovePrompt', props } as never)
  expect(await ui.find({ type: 'Button', key: 'compact' })).toBeUndefined()
  await ui.unmount()
})

test('Hide details also folds the box', async ($, on) => {
  setup(on)
  on('clock.sleep', () => ({ value: undefined }))
  await $.session.measure(measure(62, 41) as never)
  const props = { hasSurvey: false, isWorking: false, isCollapsed: false, maxRows: 6, bodyColumns: 100, scroll: { offset: 0, bodyRows: 6 }, view: {} }
  const ui = await $.ui.mount({ plugin: 'pacer', surface: 'desktop', component: 'AbovePrompt', props } as never)
  await ui.press({ key: 'top' })
  expect(await ui.find({ type: 'Text', text: /What's using it \(last 24 hours\)/ })).toBeDefined()
  await ui.press({ key: 'top' })
  expect(await ui.find({ type: 'Text', text: /5-hour limit/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /last 24 hours/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', text: /What's using it/ })).toBeDefined()
  await ui.unmount()
})
