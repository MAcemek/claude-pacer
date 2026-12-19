export type Window = { percent: number; resetsAt?: number }

export type View = {
  five?: Window
  week?: Window
  /** Chat fill, 0 to 100, and the tokens in it. */
  context?: number
  tokens?: number
  /** When the prompt cache expires, and how many tokens a cold send re-reads. */
  cacheExpiresAt?: number
  recacheTokens?: number
  /** Projected time the 5-hour window fills, if before it resets. */
  hitAt?: number
  /** Today's share of the week, and how much of it is used, in percent points. */
  budget?: number
  usedToday?: number
  /** What the last answer added to each window, and when. */
  fiveDelta?: number
  weekDelta?: number
  deltaAt?: number
  now: number
}

/** The box is open, folding up or down (a short animation), or folded to just the buttons. */
export type Fold = 'open' | 'closing' | 'closed' | 'opening'

export type Panel = { isOpen: boolean; lines: string[] }

declare module 'claude-code' {
  interface PluginState {
    pacer: { view: View | null; isNoted: boolean; isHeavyNoted: boolean; panel: Panel; running: number; hasPromptMaster: boolean; fold: Fold; hasUndo: boolean; isCompacting: boolean }
  }
}
