// Operator reports, sent to `reportTo` (`onebot:<QQ group>` or `kook:<channel id>`).
// Same ideas as aaqqbot's notifier (merge notices that arrive close together, at most 30 messages an hour,
// plain text only), but one small class for both platforms. Failures only go to the log, never retried.

import { Context, h, Logger, Universal } from 'koishi'
import { parseReportTo } from './config'
import { escapeKmd } from './kook'
import type { KookApi } from './types'
import { maskId, splitMessage } from './util'

export const MAX_MESSAGES_PER_HOUR = 30
const FLUSH_DELAY_MS = 3000
const MAX_CHARS = 1500

/** QQ numbers are masked in every report and user-visible text: `12345678` -> `12****78`. */
export function maskQq(qq: string): string {
  return maskId(qq)
}

export interface ReportTarget {
  platform: 'onebot' | 'kook'
  channelId: string
}

/** Sends one plain-text message to a target; returns false when it did not go out. */
export type Deliver = (target: ReportTarget, text: string) => Promise<boolean>

/**
 * The real delivery: OneBot group messages go through the QQ bot (`h.text` keeps `<at>` etc. as plain text),
 * KOOK channel messages through KookApi with the whole text escaped as KMarkdown.
 */
export function makeDeliver(ctx: Context, qqBotId: string, kook: () => KookApi | null, logger: Logger): Deliver {
  return async (target, text) => {
    try {
      if (target.platform === 'onebot') {
        const bot = ctx.bots.find((b) => b.platform === 'onebot' && b.selfId === qqBotId)
        if (!bot || bot.status !== Universal.Status.ONLINE) {
          logger.warn('运维报告没有发出：QQ 机器人不在线')
          return false
        }
        await bot.sendMessage(target.channelId, h.text(text))
        return true
      }
      const api = kook()
      if (!api) {
        logger.warn('运维报告没有发出：KOOK 机器人不在线')
        return false
      }
      return await api.sendChannel(target.channelId, escapeKmd(text))
    } catch (error) {
      logger.warn('运维报告发送失败：%s', error instanceof Error ? error.message : String(error))
      return false
    }
  }
}

export class Notifier {
  private queue: string[] = []
  private timer: NodeJS.Timeout | null = null
  private sentAt: number[] = []
  private dropped = 0
  private flushing: Promise<void> = Promise.resolve()
  /** For tests: every message that was handed to `deliver`. */
  history: string[] = []

  constructor(
    private deliver: Deliver,
    private logger: Logger,
    /** The current `reportTo` string (read each time so config changes apply). */
    private getReportTo: () => string,
    private now: () => number = Date.now,
  ) {}

  /** Queue a report; reports arriving within a few seconds are merged into one message. Always logged. */
  push(text: string) {
    this.logger.info('%s', text.replace(/\n+/g, ' | '))
    if (!parseReportTo(this.getReportTo())) return
    if (!this.queue.includes(text)) this.queue.push(text)
    if (!this.timer) this.timer = setTimeout(() => void this.flush(), FLUSH_DELAY_MS)
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.queue = []
  }

  /** Send what is queued now (after any send still running). */
  flush(): Promise<void> {
    const run = this.flushing.then(() => this.flushNow())
    this.flushing = run.catch(() => {})
    return run
  }

  private async flushNow() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const items = this.queue.splice(0)
    if (!items.length) return
    const target = parseReportTo(this.getReportTo())
    if (!target) return
    for (const message of pack(items)) await this.sendOne(target, message)
  }

  private async sendOne(target: ReportTarget, text: string) {
    const now = this.now()
    this.sentAt = this.sentAt.filter((t) => now - t < 3600_000)
    if (this.sentAt.length >= MAX_MESSAGES_PER_HOUR) {
      this.dropped++
      this.logger.warn('运维报告超过每小时 %d 条的上限，这条只写日志', MAX_MESSAGES_PER_HOUR)
      return
    }
    const dropped = this.dropped
    this.dropped = 0
    if (dropped) text = `（之前有 ${dropped} 条报告因为限速没有发出，请看 Koishi 日志）\n${text}`
    this.sentAt.push(now)
    this.history.push(text)
    if (this.history.length > 50) this.history.shift()
    const ok = await this.deliver(target, text)
    if (!ok) this.dropped += dropped + 1 // a message that did not go out counts as missed
  }
}

/** Merge short reports into messages of at most `limit` characters; one too-long report is split on its own. */
export function pack(items: string[], limit = MAX_CHARS): string[] {
  const messages: string[] = []
  let current = ''
  const flushCurrent = () => {
    if (current) messages.push(current)
    current = ''
  }
  for (const item of items) {
    const parts = splitMessage(item, limit)
    if (parts.length > 1) {
      flushCurrent()
      messages.push(...parts.map((part, index) => `（${index + 1}/${parts.length}）${part}`))
      continue
    }
    const merged = current ? `${current}\n\n${parts[0]}` : parts[0]
    if (current && Array.from(merged).length > limit) {
      flushCurrent()
      current = parts[0]
    } else {
      current = merged
    }
  }
  flushCurrent()
  return messages
}
