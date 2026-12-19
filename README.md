# Pacer

A Claude Code mod that helps you stay under your **5-hour** and **weekly** usage limits, in plain words, without ever blocking a prompt.

```
5-hour limit: 47% used  ·  resets in 4h26m  ·  going too fast
Weekly limit: 58% used  ·  resets in 1d 19h  ·  well within pace
Today: 5% used of 24% planned  ·  This chat: 21% full  ·  Cache warm for 49m
Heads up: At this pace you'll hit the 5-hour limit around 1:57pm.
[Prompt Master]  [What's using it]
```

It makes **no model calls** (it costs none of your usage), sends nothing over the network, and **never holds, drops or delays your prompts**.

## Install

Needs Claude Code with mods (tested on 2.1.353) and a Pro or Max login (API-key sessions report no limits).

```text
/plugin marketplace add MAcemek/claude-pacer
/plugin install pacer@pacer
/reload-plugins
```

The numbers appear after Claude's first reply of a session. Until then you see what the last session saw.

## What it does

- **Plain-word meters** for both limits, with the reset countdown and a pace word: *well within pace*, *on pace*, *going too fast*, *almost full*. The `+N%` shows what the last reply cost.
- **Pop-ups and a chime** at 50, 80, 90 and 100%, once per window, plus a reminder when a high limit resets.
- **What's using it**: a button that lists which of your prompts used the most, how the work split between you and helper agents, and a 7-day chart.
- **Daily budget** that starts from your last reading (so overnight use counts) and, after a week of history, follows the days you actually use more. `/pacer reserve 40` holds part of the week back for something big.
- **Hints, never blocks**: big or cold chats, a heavy task preview ("tasks like this used about 12%"), and a smaller-model suggestion for quick questions. Hints back off if they keep appearing.
- **Helper-agent guard**: asks before more helper agents when the plan is 80% used, when 4 are running, 12 started in 10 minutes, the limit is rising fast, or it would fill within the hour. You can answer *Start it on Haiku (cheaper)*. Refused at 95%. Helper agents may not start their own helpers past 60%.
- **Loop guards on tool calls**: stops an identical call that failed 3 times in a row, asks before a burst of 20+ calls on a chat over 400k tokens, and refuses self-scheduled wake-ups at 95%.
- **Near the limit** Claude is told once to keep replies short.
- **Fold it away**: a ^ button at the top right folds the box down to just the buttons (it becomes v); click v to bring it back. It remembers your choice.
- **Compact reminder and button**: a pop-up at 80% and 90% full, and a **Compact** button next to *What's using it* once the chat is 70% full. With [Prompt Master](https://github.com/MAcemek/claude-prompt-master) installed, Haiku writes the summary (cheap); without it, your main model does. Details from earlier may be thinner after a Haiku summary.
- **Combined row** with [Prompt Master](https://github.com/MAcemek/claude-prompt-master) when both are installed.

## Commands

`/pacer` status, `settings`, `top`, `stats`, `week`, `estimate`, `summary`, `reserve N`, `export`, `report [days]`, `allow [minutes]`, `pause [minutes]`, `resume`, `off`, `on`, `sound on|off`, `tips on|off`, `forget`.

## Privacy and safety

- No network, no processes. It reads the usage figures Claude Code already has.
- It keeps notes in the mod store on your machine: samples of your usage, a list of recent prompts (first sentence, up to 48 characters) with what each used, and a small journal. `/pacer forget` clears them. `/pacer export` writes `pacer-history.csv` to the current folder, only when you run it.
- Every gate fails open: if a hook errors, the action goes ahead. `/pacer off` stops all restrictions.

## Development

```text
claude plugin validate .
claude plugin test .
```

MIT licensed.
