// K2: linking a KOOK account to a QQ number.
//   KOOK: 「绑定」 (private code), 「解绑」, 「状态」.   QQ: the sender of a whole-message code becomes the linked QQ.
// The QQ number always comes from the QQ message event (`session.userId`), never from what the user typed.
// Nothing here calls AA: after a link changes, `hooks.onLinkChange` lets guard judge the person again.

import { randomInt } from 'node:crypto'
import { h } from 'koishi'
import type { Session } from 'koishi'
import { escapeKmd } from './kook'
import { maskQq } from './notifier'
import { renderCode, reasonShort } from './texts'
import type { GroupResult, LinkChange, LinkDeps, LinkRecord, MemberRecord } from './types'
import { cleanName, errorText, formatBeijing, normalizeId, normalizeIdList, toHalfWidth } from './util'

export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

const CODE_BODY = /^KOOK-?([23456789A-HJKMNP-Z]{6})$/
const DASHES = /[‐-―−﹘﹣ー]/g

/** Whole message must be a code: full-width / dashes / case tolerated. Returns `KOOK-XXXXXX` or null. */
export function parseCode(text: string): string | null {
  const clean = toHalfWidth(cleanName(text ?? '')).replace(DASHES, '-').toUpperCase()
  const match = CODE_BODY.exec(clean)
  return match ? `KOOK-${match[1]}` : null
}

/** `确认 KOOK-ABC234` (private chat) -> `KOOK-ABC234`. */
export function parseConfirm(text: string): string | null {
  const clean = toHalfWidth(cleanName(text ?? ''))
  const match = /^确认[\s:]*(.+)$/.exec(clean)
  return match ? parseCode(match[1]) : null
}

export function generateCode(): string {
  let body = ''
  for (let i = 0; i < 6; i++) body += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)]
  return `KOOK-${body}`
}

function describeResult(result: GroupResult): string {
  if (result.decision === 'allow') return '合格'
  if (result.decision === 'deny') return `不合格（${reasonShort(result.reason)}）`
  return '暂时无法判断，稍后会自动重试'
}

/** Text of the 「状态」 reply. Pure; the caller escapes it for KMarkdown. QQ is masked. */
export function describeStatus(input: { link: LinkRecord | null; record: MemberRecord | null; roleNames: Record<string, string> }): string {
  const { link, record, roleNames } = input
  const lines: string[] = []
  lines.push(`关联的 QQ：${link ? maskQq(link.qq) : '还没有关联，发送「绑定」开始'}`)
  // a result judged for another QQ says nothing about the current link
  const result = link && record?.lastResult && record.lastResult.qq === link.qq ? record.lastResult : null
  if (!link) {
    lines.push(`成员判定：不合格（${reasonShort('NOT_LINKED')}）`)
  } else if (!result?.member) {
    lines.push('成员判定：还没有判定结果，稍后会自动判定')
  } else {
    lines.push(`成员判定：${describeResult(result.member)}`)
    const roles = Object.entries(result.roles)
    if (roles.length) {
      lines.push('身份组：')
      for (const [roleId, value] of roles) lines.push(`- ${roleNames[roleId] ?? roleId}：${describeResult(value)}`)
    }
    lines.push(`判定时间：${formatBeijing(result.at)}（北京时间）`)
  }
  if (record?.deadline) {
    const why = record.deadlineWhy === 'new' ? '还没有完成验证' : reasonShort(record.reason || 'NOT_LINKED')
    lines.push(`倒计时：${formatBeijing(record.deadline)}（北京时间）到期（${why}），到期未通过会被移出服务器`)
  } else {
    lines.push('倒计时：没有')
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------- small helpers

const TEN_MINUTES = 10 * 60_000
/** A reply that failed this long after the first try is not sent again (it may have gone out after a timeout). */
const FALLBACK_WINDOW_MS = 5_000
const FALLBACK_TEXT = '✅ 关联成功。如果不是你本人操作，请联系管理员'
/** Last three characters, for logs (never the whole group number or QQ). */
const tail3 = (value: string | undefined) => String(value ?? '').slice(-3)

/** "at most `limit` hits per window" per key, in memory. */
class RateLimiter {
  private hits = new Map<string, number[]>()
  constructor(private limit: number, private windowMs: number) {}

  /** Record one attempt; false when the key is over the limit (the attempt is not counted then). */
  hit(key: string, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((at) => at > now - this.windowMs)
    if (recent.length >= this.limit) {
      this.hits.set(key, recent)
      return false
    }
    recent.push(now)
    this.hits.set(key, recent)
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.some((at) => at > now - this.windowMs)) this.hits.delete(k)
    return true
  }
}

type Outcome =
  | { kind: 'invalid' }
  | { kind: 'need-confirm'; code: string; kookId: string; otherKookId: string; expiresAt: number }
  | { kind: 'same'; kookId: string }
  | { kind: 'linked'; kookId: string; qq: string; oldQq: string | null }
  | { kind: 'transferred'; kookId: string; qq: string; fromKookId: string; oldQq: string | null }

/** `value` of the buttons on the bind card (see card.ts). */
export const BUTTON_BIND = 'aakook:bind'
export const BUTTON_STATUS = 'aakook:status'

/** Who did something in KOOK and where, whether it was a typed command or a button click. */
interface KookActor {
  userId?: string
  isBot: boolean
  direct: boolean
  guildId?: string
  channelId?: string
}

interface KookGate {
  userId: string
  /** The channel the command came from; null in a private chat. */
  channelId: string | null
}

export class LinkService {
  private readonly logger
  private disposers: Array<() => void> = []
  private chain: Promise<unknown> = Promise.resolve()
  private readonly bindLimit = new RateLimiter(5, TEN_MINUTES)
  private readonly tryLimit = new RateLimiter(10, TEN_MINUTES)
  private readonly statusLimit = new RateLimiter(1, 60_000)

  constructor(private deps: LinkDeps) {
    this.logger = deps.ctx.logger('aakook')
  }

  // ---------------------------------------------------------------- lifecycle

  install() {
    const { ctx } = this.deps
    const kookCtx = ctx.platform('kook')
    const commands = [
      kookCtx.command('绑定').action(({ session }) => this.onBind(session!)),
      kookCtx.command('解绑').action(({ session }) => this.onUnbind(session!)),
      kookCtx.command('状态').action(({ session }) => this.onStatus(session!)),
    ]
    for (const command of commands) this.disposers.push(() => command.dispose())
    // a plain listener, not a middleware: it can never stop other plugins from seeing the message
    this.disposers.push(ctx.on('message', (session) => this.onQqMessage(session)))
    // clicks on the bind card's buttons: the same paths as the typed commands
    this.disposers.push(ctx.on('interaction/button', (session) => {
      this.onButton(session).catch((error) => this.logger.warn('处理按钮点击出错：%s', errorText(error)))
    }))
  }

  dispose() {
    for (const dispose of this.disposers.splice(0)) dispose()
  }

  /** Operator removes a link (kookaa.unlink). Returns the removed link, or null if there was none. */
  async forceUnlink(kookId: string, actor: string): Promise<LinkRecord | null> {
    const removed = await this.locked(async () => {
      const link = await this.deps.store.removeLink(kookId)
      if (!link) return null
      await this.deps.store.removeCodesOf(kookId)
      await this.markEverLinked(kookId)
      await this.deps.store.audit('unlink', kookId, link.qq, '运维强制解绑', actor)
      return link
    })
    if (removed) await this.notifyChange({ kind: 'removed', kookId, oldQq: removed.qq, newQq: null, actor })
    return removed
  }

  // ---------------------------------------------------------------- shared

  /** One-at-a-time section for everything that reads then writes links and codes. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn)
    this.chain = result.catch(() => undefined)
    return result
  }

  private get now() {
    return this.deps.now()
  }

  private async markEverLinked(kookId: string) {
    const { store, config } = this.deps
    const record = await store.ensureMember(config.guildId, kookId, this.now)
    if (!record.everLinked) await store.patchMember(config.guildId, kookId, { everLinked: true })
  }

  private async notifyChange(change: LinkChange) {
    try {
      await this.deps.hooks.onLinkChange(change)
    } catch (error) {
      this.logger.warn('关联变化后重新判定失败（%s）：%s', change.kookId, errorText(error))
    }
  }

  private async nameOf(kookId: string): Promise<string> {
    try {
      return (await this.deps.hooks.displayName(kookId)) || kookId
    } catch {
      return kookId
    }
  }

  /** Private message; falls back to a temp message when started in a channel. Returns how it went out. */
  private async deliverPrivate(gate: KookGate, text: string): Promise<'direct' | 'temp' | null> {
    const kook = this.deps.kook()
    if (!kook) {
      this.logger.warn('KOOK 机器人不在线，消息没有发出')
      return null
    }
    const content = escapeKmd(text)
    if (await kook.sendDirect(gate.userId, content)) return 'direct'
    if (gate.channelId && (await kook.sendTemp(gate.channelId, gate.userId, content))) return 'temp'
    this.logger.warn('给 KOOK 用户 %s 的消息没有发出去（私聊失败）', gate.userId)
    return null
  }

  /** A notice for someone outside any command (private only, failure is just logged). */
  private async notifyKook(userId: string, text: string) {
    const kook = this.deps.kook()
    if (!kook) return
    if (!(await kook.sendDirect(userId, escapeKmd(text)))) this.logger.warn('给 KOOK 用户 %s 的通知私聊失败', userId)
  }

  // ---------------------------------------------------------------- KOOK side

  /** Typed command: only our bot, our server (or a private chat with someone in it), and never bots. */
  private async gate(session: Session): Promise<KookGate | null> {
    return this.admit(session, {
      userId: session.userId,
      // whether the author is a bot is in the raw event (`extra.author.bot`); `isBot` of the Satori user is only a fallback
      isBot: (session as any).kook?.extra?.author?.bot === true || !!session.event.user?.isBot,
      direct: !!session.isDirect,
      guildId: session.guildId,
      channelId: session.channelId,
    })
  }

  private async admit(session: Session, actor: KookActor): Promise<KookGate | null> {
    const { config, hooks } = this.deps
    if (session.platform !== 'kook' || session.selfId !== config.kookBotId) return null
    const userId = actor.userId
    if (!userId || userId === session.selfId || actor.isBot) return null
    if (actor.direct) {
      try {
        if (!(await hooks.isInGuild(userId))) return null
      } catch (error) {
        this.logger.warn('无法确认 KOOK 用户 %s 是否在服务器里：%s', userId, errorText(error))
        return null
      }
      return { userId, channelId: null }
    }
    if (actor.guildId !== config.guildId || !actor.channelId) return null
    return { userId, channelId: actor.channelId }
  }

  /**
   * A click on a card button. Facts of @satorijs/adapter-kook 4.8.1: `session.userId` is undefined (a click has no
   * `author_id`), the clicker is `session.event.user` and `extra.body.user_id`, the server and channel are also in the body.
   */
  private async onButton(session: Session) {
    const value = (session as any).event?.button?.id
    if (value !== BUTTON_BIND && value !== BUTTON_STATUS) return
    const body = (session as any).kook?.extra?.body ?? {}
    const clicker = session.userId || session.event?.user?.id || body.user_id
    const gate = await this.admit(session, {
      userId: clicker ? String(clicker) : undefined,
      isBot: body.user_info?.bot === true || !!session.event?.user?.isBot,
      direct: false,
      guildId: session.guildId || body.guild_id,
      channelId: session.channelId || body.target_id,
    })
    if (!gate) return
    if (value === BUTTON_BIND) await this.bind(gate)
    else await this.status(gate)
  }

  private async onBind(session: Session) {
    const gate = await this.gate(session)
    if (gate) await this.bind(gate)
  }

  private async bind(gate: KookGate) {
    const { config, store } = this.deps
    const now = this.now
    if (!this.bindLimit.hit(gate.userId, now)) {
      await this.deliverPrivate(gate, '验证码要得太频繁了，请 10 分钟后再试。')
      return
    }
    const minutes = config.codeMinutes
    const code = await this.locked(async () => {
      await store.pruneCodes(now)
      await store.removeCodesOf(gate.userId) // the old code stops working
      let fresh = generateCode()
      for (let i = 0; i < 5 && (await store.codeOf(fresh)); i++) fresh = generateCode()
      await store.putCode({ code: fresh, kookId: gate.userId, expiresAt: now + minutes * 60_000 })
      return fresh
    })
    // the code only ever goes to the person: private message, or a temp message only they can see
    const via = await this.deliverPrivate(gate, renderCode(config.codeTemplate, code, minutes))
    if (!via) {
      await this.locked(() => store.removeCodesOf(gate.userId))
      return
    }
    if (via === 'direct' && gate.channelId) {
      const kook = this.deps.kook()
      await kook?.sendTemp(gate.channelId, gate.userId, escapeKmd('验证码已私聊发给你，请查收。'))
    }
  }

  private async onUnbind(session: Session) {
    const gate = await this.gate(session)
    if (!gate) return
    const { store } = this.deps
    const removed = await this.locked(async () => {
      const link = await store.removeLink(gate.userId)
      if (!link) return null
      await store.removeCodesOf(gate.userId)
      await this.markEverLinked(gate.userId)
      await store.audit('unlink', gate.userId, link.qq, '本人解绑', 'self')
      return link
    })
    if (!removed) {
      await this.deliverPrivate(gate, '你还没有关联 QQ。发送「绑定」可以开始关联。')
      return
    }
    await this.deliverPrivate(gate, `已解除和 QQ ${maskQq(removed.qq)} 的关联。身份组会被收回，请在限期内重新关联，否则会被移出服务器。`)
    await this.notifyChange({ kind: 'removed', kookId: gate.userId, oldQq: removed.qq, newQq: null, actor: 'self' })
  }

  private async onStatus(session: Session) {
    const gate = await this.gate(session)
    if (gate) await this.status(gate)
  }

  private async status(gate: KookGate) {
    const { store, config } = this.deps
    if (!this.statusLimit.hit(gate.userId, this.now)) {
      await this.deliverPrivate(gate, '请稍后再试。')
      return
    }
    const [link, record] = await Promise.all([store.linkByKook(gate.userId), store.member(config.guildId, gate.userId)])
    const roleNames: Record<string, string> = { [config.memberRoleId]: '成员' }
    for (const entry of config.roleMap ?? []) roleNames[String(entry.roleId)] = entry.note || String(entry.roleId)
    await this.deliverPrivate(gate, describeStatus({ link, record, roleNames }))
  }

  // ---------------------------------------------------------------- QQ side

  private async onQqMessage(session: Session) {
    const { config } = this.deps
    if (session.platform !== 'onebot' || session.selfId !== config.qqBotId) return
    if (!session.userId || session.userId === session.selfId) return
    const internal = (session as any).onebot
    if (internal?.anonymous || internal?.sub_type === 'anonymous') return
    const qq = normalizeId(session.userId)
    if (!qq || normalizeIdList(config.qqIgnoreUsers).includes(qq)) return
    if (!session.isDirect) {
      const accepted = normalizeIdList(config.qqAcceptGroups)
      const groupId = session.guildId ?? session.channelId
      if (accepted.length && !(groupId && accepted.includes(String(groupId)))) return
    }
    const text = session.content ?? ''
    const confirmed = session.isDirect ? parseConfirm(text) : null
    const code = confirmed ?? parseCode(text)
    if (!code) return // not for us: no reply, nothing touched
    if (!this.tryLimit.hit(qq, this.now)) return // over the limit: stay silent
    try {
      await this.handleCode(session, qq, code, confirmed !== null)
    } catch (error) {
      this.logger.warn('处理 QQ 验证码出错：%s', errorText(error))
    }
  }

  /**
   * Koishi's `session.send` swallows send errors and returns `[]` (or nothing), so a failure is read from the result.
   * With `fallback` (only for 关联成功 / 换绑成功) a failure within 5 seconds of the first try is answered once more with
   * a fixed short sentence; later failures may be timeouts where the message did go out.
   */
  private async qqReply(session: Session, text: string, fallback = false) {
    const started = this.now
    if (await this.trySend(session, h.text(text))) return
    const group = session.isDirect ? '私聊' : `群 …${tail3(session.guildId ?? session.channelId)}`
    this.logger.warn('QQ 回复没发出去（%s，QQ …%s）', group, tail3(session.userId))
    if (!fallback || this.now - started > FALLBACK_WINDOW_MS) return
    const content = session.isDirect ? [h.text(FALLBACK_TEXT)] : [h.at(session.userId!), h.text(` ${FALLBACK_TEXT}`)]
    if (!(await this.trySend(session, content))) this.logger.warn('QQ 补发也没发出去（%s，QQ …%s）', group, tail3(session.userId))
  }

  /** Sent = at least one message id came back. A throw counts as a failure too (the steps after the reply must still run). */
  private async trySend(session: Session, content: h.Fragment): Promise<boolean> {
    try {
      return !!(await session.send(content))?.length
    } catch {
      return false
    }
  }

  private async handleCode(session: Session, qq: string, code: string, confirmed: boolean) {
    const now = this.now
    const outcome = await this.locked(() => this.applyCode(code, qq, confirmed))
    switch (outcome.kind) {
      case 'invalid':
        await this.qqReply(session, confirmed
          ? '没有待确认的换绑。请先在 KOOK 里发送「绑定」拿新验证码，再把验证码发给我。'
          : '验证码无效或已过期，请在 KOOK 里重新发送「绑定」')
        return
      case 'need-confirm': {
        const [oldName, newName] = await Promise.all([this.nameOf(outcome.otherKookId), this.nameOf(outcome.kookId)])
        const minutes = Math.max(1, Math.ceil((outcome.expiresAt - now) / 60_000))
        await this.qqReply(session, `这个 QQ 已关联 KOOK 账号 ${oldName}。要改成 ${newName}，请在 ${minutes} 分钟内私聊 QQ 机器人发送：确认 ${code}`)
        return
      }
      case 'same': {
        await this.qqReply(session, `这个 QQ 已经关联了 KOOK 账号 ${await this.nameOf(outcome.kookId)}，不用重复关联。`)
        return
      }
      case 'linked': {
        const name = await this.nameOf(outcome.kookId)
        await this.qqReply(session, `✅ 已关联 KOOK 账号 ${name}。如果这不是你的 KOOK 账号，请联系管理员`, true)
        await this.notifyKook(outcome.kookId, `✅ 已关联 QQ ${maskQq(outcome.qq)}`)
        await this.notifyChange({ kind: outcome.oldQq ? 'qq-changed' : 'created', kookId: outcome.kookId, oldQq: outcome.oldQq, newQq: outcome.qq, actor: 'qq' })
        return
      }
      case 'transferred': {
        const [newName, oldName] = await Promise.all([this.nameOf(outcome.kookId), this.nameOf(outcome.fromKookId)])
        await this.qqReply(session, `✅ 已把这个 QQ 的关联从 KOOK 账号 ${oldName} 改到 ${newName}。如果这不是你的 KOOK 账号，请联系管理员`, true)
        await this.notifyKook(outcome.kookId, `✅ 已关联 QQ ${maskQq(outcome.qq)}`)
        await this.notifyKook(outcome.fromKookId, `你的 KOOK 账号和 QQ ${maskQq(outcome.qq)} 的关联已被转到别的 KOOK 账号；如果不是你本人操作，请联系管理员`)
        this.deps.hooks.alert(`⚠️ 换绑：QQ ${maskQq(outcome.qq)} 从 ${oldName} 转到了 ${newName}`)
        await this.notifyChange({ kind: 'transferred-away', kookId: outcome.fromKookId, oldQq: outcome.qq, newQq: null, actor: 'qq' })
        await this.notifyChange({ kind: outcome.oldQq ? 'qq-changed' : 'created', kookId: outcome.kookId, oldQq: outcome.oldQq, newQq: outcome.qq, actor: 'qq' })
        return
      }
    }
  }

  /** The database part, run under the lock: delete the code first, then change links. */
  private async applyCode(code: string, qq: string, confirmed: boolean): Promise<Outcome> {
    const { store } = this.deps
    const now = this.now
    let kookId: string
    let expiresAt: number
    if (confirmed) {
      // only the QQ that was asked may confirm; a wrong sender does not use the pending record up
      const pending = await store.pendingOf(code)
      if (!pending || pending.expiresAt <= now) {
        if (pending) await store.removePending(code)
        return { kind: 'invalid' }
      }
      if (pending.qq !== qq) return { kind: 'invalid' }
      await store.removePending(code)
      kookId = pending.kookId
      expiresAt = pending.expiresAt
    } else {
      const record = await store.takeCode(code, now)
      if (!record) return { kind: 'invalid' }
      kookId = record.kookId
      expiresAt = record.expiresAt
    }
    const existing = await store.linkByQq(qq)

    if (existing && existing.kookId === kookId) return { kind: 'same', kookId }

    if (existing && !confirmed) {
      // do not replace yet: the code is spent; only this QQ may confirm, in private (kept in the database)
      await store.putPending({ code, kookId, qq, expiresAt })
      return { kind: 'need-confirm', code, kookId, otherKookId: existing.kookId, expiresAt }
    }

    const { replacedKook } = await store.setLink(kookId, qq, now)
    const oldQq = replacedKook && replacedKook.qq !== qq ? replacedKook.qq : null
    await store.removeCodesOf(kookId)
    await this.markEverLinked(kookId)
    if (existing) {
      await this.markEverLinked(existing.kookId)
      await store.audit('transfer', kookId, qq, `QQ 从 KOOK ${existing.kookId} 转到 ${kookId}`, 'qq')
      return { kind: 'transferred', kookId, qq, fromKookId: existing.kookId, oldQq }
    }
    if (oldQq) {
      await store.audit('relink', kookId, qq, `换成新的 QQ（原来 ${maskQq(oldQq)}）`, 'qq')
    } else {
      await store.audit('link', kookId, qq, '用验证码关联', 'qq')
    }
    return { kind: 'linked', kookId, qq, oldQq }
  }
}
