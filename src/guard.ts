// K6: the scheduler. Patrol, AA event polling, the 10-minute check, join / leave events, executing policy plans,
// ops reports and alerts. Rules live in policy.ts (pure); this file gathers the facts, calls policy.planBatch and
// carries out the plan. Everything that must survive a reload is in the database (see store.ts).

import { Context, Logger, Session, Universal } from 'koishi'
import { AaClient, ApiFailure, describeFailure, ManagedGroup, Verdict } from './aa'
import {
  checkAaGroups, Config, ConfigProblem, corpChannelsOn, GroupCheck, normalizedCorpTemplate, normalizedRoleMap, toPolicyConfig, validateConfig,
} from './config'
import {
  escapeKmd, FailureLog, isExplicitRejection, KookClient, KookOfflineError, KookRunner, markAdmins, mentionKmd, sanitizeJoinedAt,
} from './kook'
import { buildCard } from './card'
import { CorpAction, CorpChannelEntry, parseTicker, planCorp, planCorpChannels, renderCorpRoleName, tickerKey } from './corp'
import { LinkService } from './link'
import { makeDeliver, maskQq, Notifier } from './notifier'
import { breakerThreshold, planBatch, whitelistHit } from './policy'
import { kvKeys, newMemberRecord, Store } from './store'
import { reasonShort, renderReminder } from './texts'
import type {
  GroupResult, GuardControl, HoldState, KookApi, KookChannel, KookMember, KookRole, LinkChange, LinkRecord, MemberRecord,
  PersonInput, PersonPlan, PlanResult, PlanSource, StoredResult,
} from './types'
import { chunk, errorText, formatBeijing, kookTag, normalizeKookId } from './util'

const HOUR = 3_600_000
const MIN = 60_000
const TEN_MINUTES = 10 * MIN
const DAY = 86_400_000
/** Up to this many people are looked up one by one (`getUserView`); more than that reads the member list. */
const SMALL_LOOKUP = 20
const PING_BATCH = 20
const LEFT_KEEP_MS = 30 * DAY
const GROUPS_FRESH_MS = HOUR
const ROLES_FRESH_MS = 5 * MIN
const NAME_FRESH_MS = 10 * MIN
const REPORT_PROBLEM_LINES = 15
const SAVE_EVERY = 10
const NOTE_KEEP_MS = 30 * DAY
/** Corp roles: at most this many new roles per run; the rest wait for the next one. */
const CORP_CREATES_PER_RUN = 10
/** KOOK allows 100 roles per server: from this many on no corp role is made any more. */
const CORP_ROLE_STOP_AT = 95
/** The "name card format changed?" check needs at least this many qualified people in one patrol, else it is just noise. */
const CORP_FORMAT_MIN_ALLOW = 10
/** Corp roles made by events / ticks (not a patrol): at most this many in 24 hours; the rest wait for a patrol. */
const CORP_EVENT_CREATES_PER_DAY = 10
/** Corp channel groups (军团分组): at most this many new groups per patrol; the rest wait for the next one. */
const CORP_GROUPS_PER_RUN = 3
/** A half-made group is finished over at most this many later patrols, then it is left alone and ops are told. */
const CORP_GROUP_REPAIRS = 3
/** KOOK permission bit 11: see the text / voice channels. */
const CHANNEL_VIEW = 2048
/**
 * KOOK permission bits that manage something (admin, server, roles, channels, invite, kick, ban, messages, nicknames, ...).
 * A corp role holding any of them is never given out or taken back by the plugin.
 */
const CORP_MANAGE_BITS = [1, 2, 4, 16, 32, 64, 128, 256, 1024, 8192, 65536, 16777216, 33554432, 67108864]
const corpRolePrivileged = (role: KookRole) => role.isAdmin || CORP_MANAGE_BITS.some((bit) => Math.floor(role.permissions / bit) % 2 === 1)

const PING_TEXT = '机器人没法私聊你。请在服务器任意频道发送「绑定」拿验证码，再用你自己的 QQ 在联盟 QQ 群里发出；限期内没有完成会被移出服务器。发送「状态」查看详情。'

export interface GuardOptions {
  now?: () => number
  /** false: no timers at all (tests call `patrol()`, `pollEvents()`, `tick()` themselves). */
  timers?: boolean
  /** Delay before the first patrol after start (default 20 s). */
  patrolStartDelayMs?: number
  /** KOOK call runner (tests use one without write gaps). */
  runner?: KookRunner
  /** Retry waits for AA calls (tests pass `[]`). */
  aaRetryDelays?: number[]
}

interface Target {
  kookId: string
  /** `firstSeenAt` to use when the person has no row yet. */
  hint?: number
}

interface Listing {
  members: Map<string, KookMember>
  /** Every page / every lookup worked. */
  complete: boolean
  error?: string
}

interface Judgement {
  member: Map<string, GroupResult>
  roles: Map<string, Map<string, GroupResult>>
  /** The member group failed for at least one batch. */
  memberFailed: boolean
}

export interface ExecStats {
  grants: number
  revokes: number
  nicknames: number
  kicks: number
  reminders: number
  /** Everything for the patrol summary: failures, offline, "round set aside" (one line each). */
  problems: string[]
  /** AA "cannot tell" notes, once per (person, reason) a day: patrol summary and log only. */
  notes: string[]
  /** Corp roles (军团身份组): given / taken back / newly made (in report mode: would be). */
  corpGrants: number
  corpRevokes: number
  corpCreates: number
  /** Corp channel groups newly made (in report mode: would be). */
  corpGroups: number
  /** Corp tickers whose role was not made this run (limit per run); they are retried next round. */
  corpDeferred: Set<string>
  /** Corp tickers whose role must not be made, claimed or given this run (blocked, deferred or unsafe); asked once per run. */
  corpSkip: Set<string>
  /** New write failures (first time recorded): the only lines pushed to ops outside a patrol. */
  alerts: string[]
  /** The round was cut short (KOOK offline). */
  aborted: boolean
}

interface RunOptions {
  listing?: Listing
  /** Server size from a complete patrol; undefined = read the stored one. */
  memberCount?: number
  listComplete?: boolean
}

/** Corp roles for one `execute` call: the mapping as it is now and what to do per person. */
interface CorpRun {
  source: PlanSource
  mapping: Record<string, string>
  actions: Map<string, CorpAction>
  /** Role changes were held back this run (name card format / too many takebacks): no new groups either. */
  held?: boolean
}

interface RunOutcome {
  ran: boolean
  /** The member group could not be asked (events must not move their cursor then). */
  aaFailed: boolean
  result: PlanResult | null
  stats: ExecStats
  people: number
}

export const emptyStats = (): ExecStats => ({
  grants: 0, revokes: 0, nicknames: 0, kicks: 0, reminders: 0, corpGrants: 0, corpRevokes: 0, corpCreates: 0, corpGroups: 0, corpDeferred: new Set(), corpSkip: new Set(),
  problems: [], notes: [], alerts: [], aborted: false,
})
const unknownResult = (reason: string): GroupResult => ({ decision: 'unknown', reason, card: null })

function toResult(verdict: Verdict): GroupResult {
  if (verdict.decision === 'allow' || verdict.decision === 'deny') {
    return { decision: verdict.decision, reason: verdict.reason, card: verdict.card }
  }
  return unknownResult(verdict.reason) // review / unknown: nothing is touched
}

/** One alert at a time per key, and a "recovered" message when it ends. */
class AlertBoard {
  private active = new Map<string, number>()
  constructor(private push: (text: string) => void, private now: () => number) {}

  raise(key: string, text: string, since = this.now()): boolean {
    if (this.active.has(key)) return false
    this.active.set(key, since)
    this.push(text)
    return true
  }

  resolve(key: string, label: string): boolean {
    const since = this.active.get(key)
    if (since === undefined) return false
    this.active.delete(key)
    this.push(`✅ 已恢复（中断 ${Math.max(1, Math.round((this.now() - since) / MIN))} 分钟）：${label}`)
    return true
  }

  has(key: string) {
    return this.active.has(key)
  }
}

export class Guard implements GuardControl {
  readonly logger: Logger
  readonly store: Store
  readonly aa: AaClient
  readonly kookClient: KookClient
  readonly notifier: Notifier
  readonly link: LinkService
  /** Resolves when the stored pause flag and failure log are loaded. */
  readonly ready: Promise<void>

  private readonly now: () => number
  private readonly abort = new AbortController()
  private disposers: Array<() => void> = []
  private timerHandles: NodeJS.Timeout[] = []
  private installed = false
  private _paused = false
  private groupChecks: GroupCheck[] | null = null
  private groupsAt = 0
  private roleCache: { at: number; roles: KookRole[] } | null = null
  private failures = new FailureLog()
  private failuresSnapshot = ''
  private corpGroupReset = false
  private notesSeen: Record<string, number> | null = null
  private master: { id: string; at: number } | null = null
  private notesDirty = false
  private readonly board: AlertBoard
  private chain: Promise<unknown> = Promise.resolve()
  private patrolLoop: Promise<string> | null = null
  private patrolQueued = false
  private eventsBusy = false
  private aaFailSince: number | null = null
  private kookWasOffline = false
  private joinJudged = new Map<string, number>()
  private deferred = new Map<string, number>()
  private names = new Map<string, { text: string; at: number }>()
  private lastPatrolText = ''
  /** Corp tickers whose role is being made right now (one creation per ticker at a time). */
  private corpCreating = new Map<string, Promise<string | null>>()
  /** Serialises changes of the stored corp mapping. */
  private corpMapChain: Promise<unknown> = Promise.resolve()
  /** Corp roles are made / claimed one after the other (the role count and the 95 limit stay right). */
  private corpMakeChain: Promise<unknown> = Promise.resolve()
  /** When roles were made by a non-patrol path (last 24 hours). */
  private corpEventCreates: number[] = []

  constructor(private ctx: Context, private config: Config, private options: GuardOptions = {}) {
    this.logger = ctx.logger('aakook')
    this.now = options.now ?? Date.now
    this.store = new Store(ctx, this.now)
    this.aa = new AaClient(ctx, {
      baseUrl: config.aaBaseUrl,
      keyId: config.keyId,
      secret: config.secret,
      timeoutMs: config.timeoutSeconds * 1000,
      perMinute: config.aaPerMinute,
      onThrottled: (waitMs) => this.logger.warn('本分钟调用 AA 已达 %d 次上限，排队等待 %d 秒', config.aaPerMinute, Math.ceil(waitMs / 1000)),
    })
    this.kookClient = new KookClient({
      getBot: () => this.findKookBot(),
      runner: options.runner,
      log: (message) => this.logger.warn('%s', message),
    })
    this.notifier = new Notifier(
      makeDeliver(ctx, config.qqBotId, () => this.kookApi(), this.logger),
      this.logger,
      () => this.config.reportTo,
      this.now,
    )
    this.board = new AlertBoard((text) => this.notifier.push(text), this.now)
    this.link = new LinkService({
      ctx, config, store: this.store, kook: () => this.kookApi(), now: this.now,
      hooks: {
        onLinkChange: (change) => this.onLinkChange(change),
        isInGuild: (kookId) => this.isInGuild(kookId),
        displayName: (kookId) => this.displayName(kookId),
        alert: (text) => this.notifier.push(text),
      },
    })
    this.ready = this.load()
  }

  private async load() {
    try {
      this._paused = !!(await this.store.getKv(kvKeys.paused(this.config.guildId)))
      const saved = await this.store.getKv<Record<string, string>>(kvKeys.failures(this.config.guildId))
      this.failures = new FailureLog(saved)
      this.failuresSnapshot = JSON.stringify(this.failures.toJSON())
    } catch (error) {
      this.logger.warn('读取暂停状态失败：%s', errorText(error))
    }
  }

  get paused() {
    return this._paused
  }

  // ---------------------------------------------------------------- lifecycle

  install() {
    if (this.installed) return
    this.installed = true
    const fatal = this.fatalProblems()
    if (fatal.length) {
      this.logger.warn('配置有错，插件什么都不做：%s', fatal.join('；'))
      this.board.raise('config', `⚠️ 配置错误，插件什么都不做（${fatal.join('；')}）`)
      void this.markBlocked()
      return
    }
    this.link.install()
    const { ctx } = this
    const safe = (name: string, fn: (session: Session) => Promise<void>) => (session: Session) => {
      fn(session).catch((error) => this.logger.warn('处理 %s 出错：%s', name, errorText(error)))
    }
    this.disposers.push((ctx as any).on('guild-member-added', safe('进服事件', (s) => this.onJoin(s))))
    this.disposers.push((ctx as any).on('guild-member-deleted', safe('离服事件', (s) => this.onLeave(s))))
    this.disposers.push((ctx as any).on('guild-deleted', safe('机器人被移出服务器', (s) => this.onBotRemoved(s))))
    this.disposers.push(ctx.on('bot-status-updated', (bot) => {
      if (bot.platform !== 'kook' || bot.selfId !== this.config.kookBotId) return
      if (bot.status === Universal.Status.ONLINE) {
        if (this.kookWasOffline) {
          this.kookWasOffline = false
          this.logger.info('KOOK 连接恢复，先巡检一次')
          void this.requestPatrol()
        }
      } else {
        this.kookWasOffline = true
      }
    }))
    if (this.options.timers === false) return
    const every = (ms: number, name: string, fn: () => Promise<unknown>) => {
      const timer = setInterval(() => fn().catch((error) => this.logger.warn('%s出错：%s', name, errorText(error))), ms)
      timer.unref?.()
      this.timerHandles.push(timer)
    }
    const first = setTimeout(() => void this.requestPatrol().catch((error) => this.logger.warn('巡检出错：%s', errorText(error))), this.options.patrolStartDelayMs ?? 20_000)
    first.unref?.()
    this.timerHandles.push(first)
    every(this.config.patrolIntervalHours * HOUR, '巡检', () => this.requestPatrol())
    every(this.config.eventPollSeconds * 1000, '拉取 AA 变化', () => this.pollEvents())
    every(TEN_MINUTES, '10 分钟检查', () => this.tick())
  }

  dispose() {
    this.abort.abort()
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.timerHandles.splice(0)) {
      clearTimeout(timer)
      clearInterval(timer)
    }
    this.link.dispose()
    this.notifier.dispose()
  }

  // ---------------------------------------------------------------- config state

  private fatalProblems(): string[] {
    return validateConfig(this.config).filter((p: ConfigProblem) => p.fatal).map((p) => p.message)
  }

  /** Config lines that stop the plugin: bad config values, or a wrong member group in AA. */
  configErrors(): string[] {
    const lines = this.fatalProblems()
    const member = this.groupChecks?.find((c) => c.item === 'member')
    if (member && !member.ok) lines.push(`「成员」对应的 AA 群 ${member.aaGroup}：${member.message}`)
    return lines
  }

  /** Why nothing may be done now (null = fine). */
  private blockedReason(): string | null {
    const errors = this.configErrors()
    if (errors.length) return `配置错误：${errors.join('；')}`
    if (this.config.mode === 'off') return '模式是 off'
    return null
  }

  private roleUsable(roleId: string): boolean {
    const check = this.groupChecks?.find((c) => c.item === roleId)
    return !!check && check.ok
  }

  private roleName(roleId: string): string {
    if (roleId === this.config.memberRoleId) return '成员'
    return normalizedRoleMap(this.config).find((e) => e.roleId === roleId)?.note || roleId
  }

  /** Read AA's group list and compare it with the config. Falls back to the stored list when AA is unreachable. */
  private async ensureGroups(force = false): Promise<boolean> {
    const now = this.now()
    if (!force && this.groupChecks && now - this.groupsAt < GROUPS_FRESH_MS) return true
    const result = await this.aa.groups({ signal: this.abort.signal, retryDelays: this.options.aaRetryDelays })
    let groups: ManagedGroup[] | undefined
    if (result.ok) {
      groups = result.groups
      await this.store.setKv(kvKeys.groupsCache(this.config.aaBaseUrl), groups)
      this.noteAaOk()
    } else {
      this.noteAaFailure(result, '读取群列表')
      groups = await this.store.getKv<ManagedGroup[]>(kvKeys.groupsCache(this.config.aaBaseUrl))
      if (!groups) return false
    }
    this.groupChecks = checkAaGroups(this.config, groups)
    this.groupsAt = now
    const member = this.groupChecks.find((c) => c.item === 'member')
    if (member && !member.ok) {
      this.board.raise('member-group', `⚠️ 配置错误：「成员」对应的 AA 群 ${member.aaGroup}：${member.message}，插件什么都不做`)
    } else {
      this.board.resolve('member-group', '「成员」对应的 AA 群')
    }
    for (const check of this.groupChecks) {
      if (check.item === 'member') continue
      const key = `role:${check.item}`
      if (check.ok) this.board.resolve(key, `身份组 ${this.roleName(check.item)}`)
      else this.board.raise(key, `⚠️ 身份组 ${this.roleName(check.item)}（AA 群 ${check.aaGroup}）：${check.message}，这个身份组不动`)
    }
    return true
  }

  // ---------------------------------------------------------------- KOOK access

  private findKookBot() {
    const bot = this.ctx.bots.find((b) => b.platform === 'kook' && b.selfId === this.config.kookBotId)
    return bot && bot.status === Universal.Status.ONLINE ? (bot as any) : null
  }

  /** The KOOK API, or null while the bot is offline. */
  private kookApi(): KookApi | null {
    return this.findKookBot() ? this.kookClient : null
  }

  private async getRoles(force = false): Promise<KookRole[]> {
    const now = this.now()
    if (!force && this.roleCache && now - this.roleCache.at < ROLES_FRESH_MS) return this.roleCache.roles
    const roles = await this.kookClient.listRoles(this.config.guildId)
    this.roleCache = { at: now, roles }
    return roles
  }

  /** Learn the owner from a member list (the list flags it; the single-user view does not). */
  private learnMaster(members: KookMember[]) {
    const owner = members.find((m) => m.isMaster)
    if (owner) this.master = { id: owner.id, at: this.now() }
  }

  /** The server owner's id: from the last member list, or the guild view; null when unknown. */
  private async masterId(): Promise<string | null> {
    if (this.master && this.now() - this.master.at < HOUR) return this.master.id
    try {
      const id = await this.kookClient.getMasterId(this.config.guildId)
      if (id) this.master = { id, at: this.now() }
    } catch (error) {
      this.logger.warn('读不到服务器主是谁：%s', errorText(error))
    }
    return this.master?.id ?? null
  }

  private withMaster(members: KookMember[], masterId: string | null): KookMember[] {
    return members.map((m) => (masterId && m.id === masterId && !m.isMaster ? { ...m, isMaster: true } : m))
  }

  private tagOf(kookId: string, member?: KookMember | null): string {
    return kookTag({ username: member?.username, identify_num: member?.identifyNum, id: kookId })
  }

  private async isInGuild(kookId: string): Promise<boolean> {
    try {
      return !!(await this.kookClient.getMember(this.config.guildId, kookId))
    } catch {
      return false
    }
  }

  private async displayName(kookId: string): Promise<string> {
    const cached = this.names.get(kookId)
    if (cached && this.now() - cached.at < NAME_FRESH_MS) return cached.text
    try {
      const member = await this.kookClient.getMember(this.config.guildId, kookId)
      const text = this.tagOf(kookId, member)
      if (member) this.names.set(kookId, { text, at: this.now() })
      return text
    } catch {
      return cached?.text ?? kookId
    }
  }

  // ---------------------------------------------------------------- AA state

  private noteAaFailure(failure: ApiFailure, what: string) {
    const now = this.now()
    this.logger.warn('%s失败：%s', what, describeFailure(failure))
    if (this.aaFailSince === null) this.aaFailSince = now
    if (now - this.aaFailSince > HOUR) {
      this.board.raise('aa', `⚠️ AA 连续失败超过 1 小时（${describeFailure(failure)}）`, this.aaFailSince)
    }
  }

  private noteAaOk() {
    this.aaFailSince = null
    this.board.resolve('aa', 'AA')
  }

  /** Ask AA about these QQs: one `check` per group (member group + every usable role group). */
  private async judge(qqs: string[]): Promise<Judgement> {
    const judgement: Judgement = { member: new Map(), roles: new Map(), memberFailed: false }
    const unique = [...new Set(qqs)]
    if (!unique.length) return judgement
    const options = { signal: this.abort.signal, retryDelays: this.options.aaRetryDelays }
    const groups = [
      { item: 'member', aaGroup: this.config.memberAaGroup.trim() },
      ...normalizedRoleMap(this.config).map((e) => ({ item: e.roleId, aaGroup: e.aaGroup })),
    ]
    for (const group of groups) {
      const results = new Map<string, GroupResult>()
      if (group.item === 'member') judgement.member = results
      else judgement.roles.set(group.item, results)
      if (group.item !== 'member' && !this.roleUsable(group.item)) {
        for (const qq of unique) results.set(qq, unknownResult('CONFIG'))
        continue
      }
      const { verdicts, failed } = await this.aa.checkMany(group.aaGroup, unique, options)
      for (const [qq, verdict] of verdicts) results.set(qq, toResult(verdict))
      for (const batch of failed) {
        for (const qq of batch.qqs) results.set(qq, unknownResult('AA_FAILED'))
        if (group.item === 'member') {
          judgement.memberFailed = true
          this.noteAaFailure(batch.failure, '判定「成员」')
        } else {
          this.logger.warn('身份组 %s 的判定失败：%s', this.roleName(group.item), describeFailure(batch.failure))
          if (batch.failure.status === 404) this.groupsAt = 0 // the group is gone: read the list again next time
        }
      }
      if (group.item === 'member' && !failed.length) this.noteAaOk()
    }
    return judgement
  }

  // ---------------------------------------------------------------- member lookup

  private async loadMembers(ids: string[]): Promise<Listing> {
    const api = this.kookClient
    const guildId = this.config.guildId
    let roles: KookRole[]
    try {
      roles = await this.getRoles()
    } catch (error) {
      const message = `读取身份组列表失败：${errorText(error)}`
      this.logger.warn('%s', message)
      return { members: new Map(), complete: false, error: message }
    }
    if (ids.length > SMALL_LOOKUP) {
      const list = await api.listMembers(guildId)
      this.learnMaster(list.members)
      return { members: new Map(markAdmins(list.members, roles).map((m) => [m.id, m])), complete: list.complete, error: list.error }
    }
    const members = new Map<string, KookMember>()
    let complete = true
    let error: string | undefined
    // the single-user view does not say who owns the server: without that, nobody may be judged for a kick
    const masterId = await this.masterId()
    if (!masterId) {
      complete = false
      error = '读不到服务器主是谁'
    }
    for (const id of ids) {
      try {
        const member = await api.getMember(guildId, id)
        if (member) members.set(id, markAdmins(this.withMaster([member], masterId), roles)[0])
      } catch (e) {
        complete = false
        error = `读取 KOOK 用户 ${id} 失败：${errorText(e)}`
        this.logger.warn('%s', error)
      }
    }
    return { members, complete, error }
  }

  // ---------------------------------------------------------------- the core: gather -> plan -> execute

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn)
    this.chain = result.catch(() => undefined)
    return result
  }

  /** Judge these people and carry out what policy says. Never throws for a normal failure. */
  private async run(source: PlanSource, targets: Target[], options: RunOptions = {}): Promise<RunOutcome> {
    const none: RunOutcome = { ran: false, aaFailed: false, result: null, stats: emptyStats(), people: 0 }
    await this.ready
    const blocked = this.blockedReason()
    if (blocked) {
      this.logger.info('没有处理（%s）：%s', source, blocked)
      await this.markBlocked()
      return none
    }
    if (this.stopped()) return none
    const byId = new Map<string, Target>()
    for (const target of targets) if (!byId.has(target.kookId)) byId.set(target.kookId, target)
    if (!byId.size) return none
    if (!(await this.ensureGroups())) return { ...none, aaFailed: true }
    if (this.stopped()) return none
    if (this.configErrors().length) { // the group check just found a wrong member group
      await this.markBlocked()
      return none
    }
    if (!this.kookApi()) {
      this.kookWasOffline = true
      this.logger.warn('KOOK 机器人不在线，这一轮（%s）什么都没做', source)
      return none
    }
    const ids = [...byId.keys()]
    const listing = options.listing ?? await this.loadMembers(ids)
    if (this.stopped()) return none
    const links = new Map((await this.store.allLinks()).map((l) => [l.kookId, l]))
    const qqs: string[] = []
    for (const id of ids) {
      const link = links.get(id)
      if (link && listing.members.has(id)) qqs.push(link.qq)
    }
    const judgement = await this.judge(qqs)
    if (this.stopped()) return none
    return this.locked(() => this.planAndExecute(source, byId, listing, links, judgement, options))
  }

  private async planAndExecute(
    source: PlanSource, targets: Map<string, Target>, listing: Listing, links: Map<string, LinkRecord>,
    judgement: Judgement, options: RunOptions,
  ): Promise<RunOutcome> {
    const { store, config } = this
    const guildId = config.guildId
    const now = this.now()
    const none: RunOutcome = { ran: false, aaFailed: false, result: null, stats: emptyStats(), people: 0 }
    if (this.stopped()) return none
    const policyConfig = toPolicyConfig(config)
    await this.noteResumed(now)
    await this.noteMode(now)
    if (config.mode === 'sync' || config.mode === 'enforce') {
      if ((await store.getKv<number>(kvKeys.activeSince(guildId))) === undefined) await store.setKv(kvKeys.activeSince(guildId), now)
    }
    const [records, hold, activeSince, enforceSince, resumedAt, storedCount, windowKicks, windowRevokes, kicksLastHour] = await Promise.all([
      store.members(guildId),
      store.getKv<HoldState>(kvKeys.hold(guildId)),
      store.getKv<number>(kvKeys.activeSince(guildId)),
      store.getKv<number>(kvKeys.enforceSince(guildId)),
      store.getKv<number>(kvKeys.resumedAt(guildId)),
      store.getKv<number>(kvKeys.memberCount(guildId)),
      store.countAudit(['kick'], now - policyConfig.breakerCooldownMs),
      store.countAudit(['revoke-member'], now - policyConfig.breakerCooldownMs),
      store.countAudit(['kick', 'kick-released'], now - HOUR),
    ])
    if (this.stopped()) return none
    const recordOf = new Map(records.map((r) => [r.kookId, r]))
    // links are read again under the lock: whoever linked (or changed QQ) since `judge` was asked has no valid answer yet
    const current = new Map((await store.allLinks()).map((l) => [l.kookId, l]))
    const inputs = new Map<string, PersonInput>()
    for (const target of targets.values()) {
      if ((current.get(target.kookId)?.qq ?? null) !== (links.get(target.kookId)?.qq ?? null)) {
        this.logger.info('KOOK 用户 %s 的关联在判定期间变了，这一轮不处理他，留给下一轮', target.kookId)
        continue
      }
      const qq = links.get(target.kookId)?.qq ?? null
      const roleResults: Record<string, GroupResult> = {}
      if (qq) {
        for (const [roleId, results] of judgement.roles) {
          const result = results.get(qq)
          if (result) roleResults[roleId] = result
        }
      }
      inputs.set(target.kookId, {
        kookId: target.kookId,
        member: listing.members.get(target.kookId) ?? null,
        record: recordOf.get(target.kookId) ?? null,
        firstSeenAtHint: target.hint ?? now,
        qq,
        memberResult: qq ? judgement.member.get(qq) ?? unknownResult('AA_FAILED') : null,
        roleResults,
        fresh: true,
      })
    }
    const result = planBatch({
      now, source, config: policyConfig, people: [...inputs.values()],
      guild: {
        memberCount: options.memberCount ?? storedCount ?? null,
        listComplete: options.listComplete ?? listing.complete,
        windowKicks, windowRevokes, kicksLastHour,
        hold: hold ?? null, activeSince: activeSince ?? null, enforceSince: enforceSince ?? null, resumedAt: resumedAt ?? null, guildId,
      },
    })
    const stats = await this.execute(result, {
      source, now, members: listing.members, inputs, links: current, hold: hold ?? null, memberCount: options.memberCount ?? storedCount ?? null,
    })
    return { ran: true, aaFailed: judgement.memberFailed, result, stats, people: result.counts.people }
  }

  private async noteMode(now: number) {
    const key = `mode:${this.config.guildId}`
    const last = await this.store.getKv<string>(key)
    if (last === this.config.mode) return
    await this.store.setKv(key, this.config.mode)
    if (last !== undefined) await this.store.audit('mode', '', '', `模式 ${last} → ${this.config.mode}`, 'bot')
    // a final reminder sent before the switch to enforce does not count (people get a fresh one first)
    if (last !== undefined && this.config.mode === 'enforce') await this.store.setKv(kvKeys.enforceSince(this.config.guildId), now)
  }

  /** The plugin could not work (config error, mode off): remember it, so the next batch counts as a resume. */
  private async markBlocked() {
    const key = kvKeys.blockedAt(this.config.guildId)
    try {
      if ((await this.store.getKv<number>(key)) === undefined) await this.store.setKv(key, this.now())
    } catch (error) {
      this.logger.warn('记录「暂时不能工作」失败：%s', errorText(error))
    }
  }

  private async noteResumed(now: number) {
    const key = kvKeys.blockedAt(this.config.guildId)
    if ((await this.store.getKv<number>(key)) === undefined) return
    await this.store.setKv(kvKeys.resumedAt(this.config.guildId), now)
    await this.store.removeKv(key)
  }

  // ---------------------------------------------------------------- executing a plan

  /** Paused or reloaded: no more writes of any kind. */
  private stopped(): boolean {
    return this._paused || this.abort.signal.aborted
  }

  /** The same (person, role) in the opposite direction no longer holds once this one worked. */
  private clearOpposite(kookId: string, action: string) {
    if (action.startsWith('grant:')) this.failures.clear(kookId, `revoke:${action.slice(6)}`)
    else if (action.startsWith('revoke:')) this.failures.clear(kookId, `grant:${action.slice(7)}`)
  }

  /** True the first time `(person, text)` is seen within `ttl` (stored, so a reload does not repeat it). */
  private async noteOnce(kookId: string, text: string, ttl = DAY): Promise<boolean> {
    const now = this.now()
    if (!this.notesSeen) this.notesSeen = (await this.store.getKv<Record<string, number>>(kvKeys.notes(this.config.guildId))) ?? {}
    const key = `${kookId}|${text}`
    const at = this.notesSeen[key]
    if (at !== undefined && now - at < ttl) return false
    this.notesSeen[key] = now
    this.notesDirty = true
    return true
  }

  private async saveNotes() {
    if (!this.notesSeen || !this.notesDirty) return
    const now = this.now()
    for (const [key, at] of Object.entries(this.notesSeen)) if (now - at > NOTE_KEEP_MS) delete this.notesSeen[key]
    this.notesDirty = false
    await this.store.setKv(kvKeys.notes(this.config.guildId), this.notesSeen)
  }

  private async attempt(kookId: string, tag: string, action: string, target: string, label: string, stats: ExecStats, fn: () => Promise<void>): Promise<boolean> {
    if (this.stopped() || stats.aborted) return false
    if (!this.failures.shouldTry(kookId, action, target, this.now())) return false
    try {
      await fn()
      this.failures.clear(kookId, action)
      this.clearOpposite(kookId, action)
      return true
    } catch (error) {
      if (error instanceof KookOfflineError) {
        stats.aborted = true
        this.kookWasOffline = true
        this.logger.warn('%s：%s时 KOOK 机器人不在线，这一轮提前结束', tag, label)
        stats.problems.push('KOOK 机器人掉线，这一轮提前结束，恢复后会再处理')
        return false
      }
      if (!isExplicitRejection(error)) {
        // not KOOK saying no (5xx, network, timeout, 429 used up): nothing is remembered, the next round tries again
        this.logger.warn('%s：%s没成功（不是 KOOK 拒绝，下一轮再试）：%s', tag, label, errorText(error))
        stats.problems.push(`${tag}：${label}没成功（${errorText(error)}），下一轮再试`)
        return false
      }
      const first = this.failures.record(kookId, action, target, this.now())
      this.logger.warn('%s：%s失败：%s', tag, label, errorText(error))
      if (first) {
        const line = `${tag}：${label}失败（${errorText(error)}），24 小时内不再重试（目标变化或手动巡检除外）`
        stats.problems.push(line)
        stats.alerts.push(line)
      }
      return false
    }
  }

  private async execute(result: PlanResult, c: {
    source: PlanSource; now: number; members: Map<string, KookMember>; inputs: Map<string, PersonInput>
    links: Map<string, LinkRecord>; hold: HoldState | null; memberCount: number | null
  }): Promise<ExecStats> {
    const { store, config } = this
    const guildId = config.guildId
    const { now } = c
    const mode = config.mode
    const stats = emptyStats()
    if (this.stopped()) return stats

    // alerts first: they are about the decision, not about the writes
    for (const alert of result.alerts) {
      if (alert.kind === 'unknown-heavy') this.board.raise('unknown-heavy', alert.text)
      else {
        this.notifier.push(alert.text)
        await store.audit(alert.kind === 'breaker-kick' || alert.kind === 'breaker-revoke' ? 'hold' : 'release', '', '', alert.text.replace(/\n+/g, ' '), 'bot')
      }
    }
    if (!result.roundSkipped && !result.alerts.some((a) => a.kind === 'unknown-heavy')) this.board.resolve('unknown-heavy', 'AA 判定')
    if (JSON.stringify(result.hold) !== JSON.stringify(c.hold)) {
      if (result.hold) await store.setKv(kvKeys.hold(guildId), result.hold)
      else await store.removeKv(kvKeys.hold(guildId))
    }
    if (result.roundSkipped) {
      stats.problems.push(result.roundSkipped)
      return stats
    }

    const api = this.kookApi()
    const canWrite = !!api && (mode === 'sync' || mode === 'enforce')
    const corp = await this.prepareCorp(result, c, stats, canWrite)
    const toSave = new Map<string, MemberRecord>()
    const unsaved = new Set<string>()
    const pings = new Map<string, 'new' | 'last'>()
    const flush = async (force = false) => {
      if (!unsaved.size || (!force && unsaved.size < SAVE_EVERY)) return
      const records = [...unsaved].map((id) => toSave.get(id)!)
      unsaved.clear()
      await store.saveMembers(records)
    }
    const keep = (id: string, record: MemberRecord) => {
      toSave.set(id, record)
      unsaved.add(id)
    }

    for (const plan of result.people) {
      if (this.stopped() || stats.aborted) break
      if (plan.outcome === 'absent') continue
      if (canWrite && !this.kookApi()) {
        this.kookWasOffline = true
        stats.aborted = true
        stats.problems.push('KOOK 机器人掉线，这一轮提前结束，恢复后会再处理')
        break
      }
      const input = c.inputs.get(plan.kookId)!
      const member = c.members.get(plan.kookId) ?? null
      const tag = this.tagOf(plan.kookId, member)
      const qq = input.qq ?? ''
      let record: MemberRecord = { ...plan.record }
      // an AA "cannot tell" is logged and goes into the patrol summary, once per (person, reason) a day
      if (plan.note) {
        if (await this.noteOnce(plan.kookId, `log|${plan.note}`)) this.logger.info('%s：%s', tag, plan.note)
        if (c.source === 'patrol' && await this.noteOnce(plan.kookId, `patrol|${plan.note}`)) stats.notes.push(`${tag}：${plan.note}`)
      }

      if (mode === 'report') {
        // nothing is changed in KOOK; remember the judgement for 「状态」 and say what would happen
        if (input.member && !input.member.isBot) record = { ...record, lastResult: this.storedResult(input, now), lastCheckedAt: now }
        keep(plan.kookId, record)
        if (plan.grant.length) stats.grants += plan.grant.length
        if (plan.revoke.length) stats.revokes += plan.revoke.length
        if (plan.nickname !== null) stats.nicknames++
        const wouldCorp = corp?.actions.get(plan.kookId)
        if (wouldCorp) {
          if (wouldCorp.grant) stats.corpGrants++
          stats.corpRevokes += wouldCorp.revoke.length
        }
        await flush()
        continue
      }
      if (!canWrite) {
        if (!api) stats.problems.push('KOOK 机器人不在线，没有写入')
        continue
      }

      // kick: confirm right before, with a live lookup
      if (plan.kick) {
        const kicked = await this.kickOne(plan, record, tag, qq, stats)
        if (kicked) {
          record = { ...record, kickedByBot: true, leftAt: now }
          stats.kicks++
        }
        keep(plan.kookId, record)
        await flush(true)
        continue
      }

      for (const roleId of plan.revoke) {
        const ok = await this.attempt(plan.kookId, tag, `revoke:${roleId}`, 'revoke', `收回身份组「${this.roleName(roleId)}」`, stats,
          () => api!.revokeRole(guildId, plan.kookId, roleId))
        if (!ok) continue
        stats.revokes++
        if (roleId === config.memberRoleId) {
          // people released from a hold are not counted by the breaker again
          await store.audit(record.releasedRevoke ? 'revoke-member-released' : 'revoke-member', plan.kookId, qq, `收回「成员」（${reasonShort(record.reason || 'NOT_LINKED')}）`, 'bot')
        }
      }
      for (const roleId of plan.grant) {
        const ok = await this.attempt(plan.kookId, tag, `grant:${roleId}`, 'grant', `给身份组「${this.roleName(roleId)}」`, stats,
          () => api!.grantRole(guildId, plan.kookId, roleId))
        if (ok) stats.grants++
      }
      if (plan.nickname !== null) {
        const nickname = plan.nickname
        const ok = await this.attempt(plan.kookId, tag, 'nickname', nickname, '改昵称', stats, () => api!.setNickname(guildId, plan.kookId, nickname))
        if (ok) stats.nicknames++
      }
      const corpAction = corp?.actions.get(plan.kookId)
      if (corp && corpAction) await this.applyCorp(corpAction, plan, tag, stats, corp)
      if (plan.countdown === 'started') await store.audit('countdown-start', plan.kookId, qq, `${record.deadlineWhy}，到期 ${record.deadline ? formatBeijing(record.deadline) : ''}`, 'bot')
      else if (plan.countdown === 'cleared') await store.audit('countdown-clear', plan.kookId, qq, '合格，倒计时清除', 'bot')
      else if (plan.countdown === 'extended') await store.audit('countdown-extend', plan.kookId, qq, `顺延到 ${record.deadline ? formatBeijing(record.deadline) : ''}`, 'bot')

      if (plan.remind && !this.stopped() && !stats.aborted) {
        const delivered = await this.remind(plan, record, pings)
        if (delivered) {
          if (plan.remind === 'new') record.newRemindedAt = now
          if (plan.remind === 'last') record.finalRemindedAt = now
          stats.reminders++
        }
      }
      keep(plan.kookId, record)
      await flush()
    }
    await flush(true)

    // people whose private message did not arrive are @-ed together in the verification channel
    if (pings.size && api && !this.stopped() && !stats.aborted) {
      for (const batch of chunk([...pings.keys()], PING_BATCH)) {
        if (this.stopped()) break
        const content = `${batch.map(mentionKmd).join(' ')} ${escapeKmd(PING_TEXT)}`
        if (await api.sendChannel(config.verifyChannelId, content)) {
          for (const id of batch) {
            const record = toSave.get(id)
            if (!record) continue
            if (pings.get(id) === 'new') record.newRemindedAt = now
            else record.finalRemindedAt = now
            unsaved.add(id)
            stats.reminders++
          }
        }
      }
      await flush(true)
    }
    // a final reminder that reached nobody: the person is not kicked (no delivery, no kick), and ops hear about it once
    if (!this.stopped() && !stats.aborted) {
      for (const [id, kind] of pings) {
        const record = toSave.get(id)
        if (kind !== 'last' || !record || record.finalRemindedAt === now) continue
        if (await this.noteOnce(id, `last-undeliverable:${record.deadlineStart}`, 30 * DAY)) {
          const line = `${this.tagOf(id, c.members.get(id))} 的最后提醒发不出去（私聊和验证频道都失败），到期也不会被移出；请联系他本人`
          stats.problems.push(line)
          stats.alerts.push(line)
        }
      }
    }

    if (corp && !this.stopped() && !stats.aborted) await this.prepareCorpChannels(result, c, corp, stats)
    if (stats.corpDeferred.size) {
      stats.problems.push(`还有 ${stats.corpDeferred.size} 个军团身份组留到下一轮再建（每轮最多新建 ${CORP_CREATES_PER_RUN} 个）：${[...stats.corpDeferred].map((t) => `[${t}]`).join('、')}`)
    }
    await this.saveFailures()
    await this.saveNotes()
    // outside a patrol only new write failures are pushed; everything else is in the next patrol summary
    if (stats.alerts.length && c.source !== 'patrol') {
      this.notifier.push(`KOOK 操作有 ${stats.alerts.length} 项需要处理：\n${stats.alerts.slice(0, REPORT_PROBLEM_LINES).join('\n')}`)
    }
    return stats
  }

  private storedResult(input: PersonInput, now: number): StoredResult {
    return { at: now, qq: input.qq, member: input.memberResult, roles: input.roleResults }
  }

  private async saveFailures() {
    const text = JSON.stringify(this.failures.toJSON())
    if (text === this.failuresSnapshot) return
    this.failuresSnapshot = text
    await this.store.setKv(kvKeys.failures(this.config.guildId), this.failures.toJSON())
  }

  /** Send one reminder privately; returns true when it was delivered. Failed `new` / `last` ones go to `pings`. */
  private async remind(plan: PersonPlan, record: MemberRecord, pings: Map<string, 'new' | 'last'>): Promise<boolean> {
    const kind = plan.remind!
    const now = this.now()
    const deadline = Math.max(record.deadline ?? now, now) // never show a time that has already passed
    const text = renderReminder(this.config, kind, {
      deadline, reason: record.reason, hours: Math.ceil((deadline - now) / HOUR), bindUrl: this.config.bindUrl,
    })
    const api = this.kookApi()
    if (!api) return false // offline: nothing was tried, so it is neither delivered nor "undeliverable"
    if (await api.sendDirect(plan.kookId, escapeKmd(text))) return true
    this.logger.info('提醒（%s）没能私聊给 KOOK 用户 %s', kind, plan.kookId)
    if (kind === 'new' || kind === 'last') pings.set(plan.kookId, kind)
    return false
  }

  private async kickOne(plan: PersonPlan, record: MemberRecord, tag: string, qq: string, stats: ExecStats): Promise<boolean> {
    if (this.stopped() || stats.aborted) return false
    const api = this.kookClient
    const guildId = this.config.guildId
    let view: KookMember | null
    try {
      view = await api.getMember(guildId, plan.kookId)
      if (view) {
        const masterId = await this.masterId()
        if (!masterId) throw new Error('读不到服务器主是谁')
        view = markAdmins(this.withMaster([view], masterId), await this.getRoles())[0]
      }
    } catch (error) {
      this.logger.warn('%s：踢人前确认失败，不踢：%s', tag, errorText(error))
      stats.problems.push(`${tag}：踢人前确认失败，这次不踢（${errorText(error)}）`)
      return false
    }
    if (!view) {
      // getMember also returns null when KOOK sends no roles for the person: either way nobody is kicked on a guess
      this.logger.info('%s：踢人前读不到成员或身份组（已离开，或 KOOK 没给身份组），不踢', tag)
      return false
    }
    // the link is read once more: someone who linked (or changed QQ) after the judgement is not kicked on old facts
    const nowLink = await this.store.linkByKook(plan.kookId)
    const hit = whitelistHit(toPolicyConfig(this.config), plan.kookId, view.roles, nowLink?.qq ?? null)
    if (view.isMaster || view.isAdmin || view.isBot || hit) {
      this.logger.warn('%s：踢人前确认发现是受保护的人%s，不踢', tag, hit ? `（白名单：${hit.kind === 'kook' ? 'KOOK ID' : hit.kind === 'role' ? '身份组' : 'QQ'}）` : '')
      return false
    }
    if ((nowLink?.qq ?? '') !== qq) {
      this.logger.info('%s：踢人前发现关联变了，不踢，留给下一轮', tag)
      return false
    }
    const deadline = String(record.deadline)
    const ok = await this.attempt(plan.kookId, tag, 'kick', deadline, '移出服务器', stats, () => api.kick(guildId, plan.kookId))
    // people released from a hold are not counted by the breaker again (kickPerHour still counts every kick)
    if (ok) await this.store.audit(record.releasedKick ? 'kick-released' : 'kick', plan.kookId, qq, `到期未通过（${record.deadlineWhy}，${reasonShort(record.reason || 'NOT_LINKED')}）`, 'bot')
    return ok
  }

  // ---------------------------------------------------------------- corp roles (军团身份组)

  private async readCorpMap(): Promise<Record<string, string>> {
    const stored = (await this.store.getKv<Record<string, string>>(kvKeys.corpRoles(this.config.guildId))) ?? {}
    const map: Record<string, string> = {}
    for (const [ticker, id] of Object.entries(stored)) {
      const roleId = normalizeKookId(id)
      if (ticker && roleId) map[ticker] = roleId
    }
    return map
  }

  /** Change the stored mapping one change at a time (read, change, write), so two tickers never overwrite each other. */
  private updateCorpMap(change: (map: Record<string, string>) => void): Promise<Record<string, string>> {
    const result = this.corpMapChain.then(async () => {
      const map = await this.readCorpMap()
      change(map)
      await this.store.setKv(kvKeys.corpRoles(this.config.guildId), map)
      return map
    })
    this.corpMapChain = result.catch(() => undefined)
    return result
  }

  /** Role ids the plugin manages in other ways (never claimed as a corp role). */
  private otherManagedRoleIds(): Set<string> {
    const policy = toPolicyConfig(this.config)
    return new Set([policy.memberRoleId, ...policy.roleMap.map((e) => e.roleId), ...policy.whitelistRoles, '0'])
  }

  /**
   * Decide the corp role work of one `execute` call: read the mapping, drop mapped roles that are gone (patrol only: the
   * role list is read again to be sure, and a big "everything vanished" is not believed), leave out mapped roles that
   * became unsafe, work out per person what to give / take back, and stop everything (alert) when the AA name card
   * format looks changed or too many corp roles would be taken back at once. Null = corp roles are off or could not be prepared.
   * In report mode nothing is written; the counts and the lines about roles that would be made / claimed go into `stats`.
   */
  private async prepareCorp(result: PlanResult, c: { source: PlanSource; members: Map<string, KookMember>; inputs: Map<string, PersonInput>; memberCount: number | null }, stats: ExecStats, canWrite: boolean): Promise<CorpRun | null> {
    const { config } = this
    if (!config.corpRoles) return null
    const report = config.mode === 'report'
    if (!report && !canWrite) return null
    let roles: KookRole[]
    try {
      roles = await this.getRoles()
    } catch (error) {
      this.logger.warn('军团身份组：读取身份组列表失败，这一轮不处理：%s', errorText(error))
      stats.problems.push(`军团身份组：读取身份组列表失败（${errorText(error)}），这一轮没有处理`)
      return null
    }
    let mapping = await this.readCorpMap()
    if (c.source === 'patrol') {
      const missing = (list: KookRole[]) => Object.entries(mapping).filter(([, id]) => !list.some((r) => r.id === id))
      let gone = missing(roles)
      if (gone.length) {
        // the list may have been read before a role was made (events run during a patrol): look again before believing it
        try {
          roles = await this.getRoles(true)
        } catch (error) {
          this.logger.warn('军团身份组：再读身份组列表失败，这一轮不处理：%s', errorText(error))
          stats.problems.push(`军团身份组：读取身份组列表失败（${errorText(error)}），这一轮没有处理`)
          return null
        }
        gone = missing(roles)
      }
      const total = Object.keys(mapping).length
      const listLooksWrong = gone.length > 0 && (!roles.some((r) => r.id === String(config.memberRoleId)) || (gone.length > 2 && gone.length * 5 > total))
      if (listLooksWrong) {
        const text = `⚠️ 军团身份组：映射里 ${total} 个身份组有 ${gone.length} 个在服务器的身份组列表里找不到，像是身份组列表不全，没有清理映射，这些军团身份组本轮也不发放；如果真的是被删了，请手动清掉映射`
        this.board.raise('corp-roles-list', text)
        stats.problems.push(text)
        for (const [ticker] of gone) stats.corpSkip.add(ticker)
        mapping = Object.fromEntries(Object.entries(mapping).filter(([ticker]) => !stats.corpSkip.has(ticker)))
      } else {
        this.board.resolve('corp-roles-list', '身份组列表')
        if (gone.length) {
          for (const [ticker, id] of gone) this.logger.warn('军团身份组 [%s]（%s）在服务器里已不存在，从映射里移除，需要时会重建', ticker, id)
          mapping = await this.updateCorpMap((map) => { for (const [ticker] of gone) delete map[ticker] })
        }
      }
    }
    // mapped roles that must not be touched any more: now used as the member / roleMap / whitelist role, or given management rights
    const managed = this.otherManagedRoleIds()
    for (const [ticker, id] of Object.entries(mapping)) {
      const role = roles.find((r) => r.id === id)
      const reason = managed.has(id) ? '它现在被用作「成员」/ roleMap / 白名单身份组' : role && corpRolePrivileged(role) ? '它现在有管理类权限' : ''
      if (reason) {
        const text = `⚠️ 军团身份组 [${ticker}]（${id}）：${reason}，权限不是 0 的军团身份组不会再发放或收回；请检查它`
        this.board.raise(`corp-unsafe:${ticker}`, text)
        stats.problems.push(text)
        stats.corpSkip.add(ticker)
      } else {
        this.board.resolve(`corp-unsafe:${ticker}`, `军团身份组 [${ticker}]`)
      }
    }
    mapping = Object.fromEntries(Object.entries(mapping).filter(([ticker]) => !stats.corpSkip.has(ticker)))
    const memberRoleId = String(config.memberRoleId)
    const people = result.people
      .filter((plan) => plan.outcome !== 'absent' && !plan.kick)
      .flatMap((plan) => {
        const member = c.members.get(plan.kookId)
        const input = c.inputs.get(plan.kookId)
        if (!member || member.isBot || !input) return []
        const verdict = input.memberResult
        // not linked and losing the member role in this very run: counts as "no" (else the corp role would outlive the member role)
        const unlinkedRevoked = input.qq === null && plan.revoke.map(String).includes(memberRoleId)
        // linked once, no link now, and the member role is already gone (taken back earlier): the corp role must not outlive it either.
        // Someone who never had a link, and protected people (whose roles are left alone without an AA answer), stay untouched.
        const lostMember = input.qq === null && plan.outcome !== 'protected' && plan.record.everLinked && !member.roles.map(String).includes(memberRoleId)
        return [{ kookId: plan.kookId, roles: member.roles, decision: verdict?.decision ?? (unlinkedRevoked || lostMember ? 'deny' as const : 'unknown' as const), card: verdict?.card ?? null }]
      })
    const plan = planCorp(people, mapping)
    const withheld = new Set(result.people.filter((p) => p.withheld.includes('breaker-revoke')).map((p) => p.kookId))
    const actions = new Map(plan.actions.map((a) => [a.kookId, withheld.has(a.kookId) ? { ...a, revoke: [] } : a]))

    // 1. the name card format changed? (only a full patrol sees enough people)
    const formatBroken = c.source === 'patrol' && plan.allowCount >= CORP_FORMAT_MIN_ALLOW && plan.unparsedCount * 2 > plan.allowCount
    if (formatBroken) {
      const text = `⚠️ AA 名片格式可能变了：合格成员 ${plan.allowCount} 人里有 ${plan.unparsedCount} 人读不到军团简称，本轮军团身份组都没有动`
      this.board.raise('corp-format', text)
      stats.problems.push(text)
    } else if (c.source === 'patrol') {
      this.board.resolve('corp-format', '军团简称')
    }
    // 2. too many corp roles to take back at once? (same threshold as the breaker)
    const revokeCount = [...actions.values()].filter((a) => a.revoke.length > 0).length
    const threshold = c.memberCount === null ? Math.max(1, config.breakerCount) : breakerThreshold(c.memberCount, toPolicyConfig(config))
    const tooMany = revokeCount > threshold
    if (tooMany) {
      const text = `⚠️ 军团身份组收回熔断：本轮有 ${revokeCount} 人要收回军团身份组，阈值 ${threshold}，本轮军团身份组都没有动；如果是真的（例如军团合并），调大 breakerCount 或 breakerPercent 后再巡检`
      this.board.raise('corp-revoke', text)
      stats.problems.push(text)
    } else if (c.source === 'patrol') {
      this.board.resolve('corp-revoke', '军团身份组收回')
    }
    if (formatBroken || tooMany) return { source: c.source, mapping, actions: new Map(), held: true }

    if (report) this.reportCorp(actions, people, mapping, roles, managed, stats)
    return { source: c.source, mapping, actions }
  }

  /** Report mode: say what sync would do about roles (claim a same-name role, make a new one, hit the limit). */
  private reportCorp(actions: Map<string, CorpAction>, people: Array<{ roles: string[]; decision: 'allow' | 'deny' | 'unknown'; card: string | null }>, mapping: Record<string, string>, roles: KookRole[], managed: Set<string>, stats: ExecStats) {
    const mappedIds = new Set(Object.values(mapping))
    const wouldMake: string[] = []
    const blocked: string[] = []
    let capped = 0
    let total = roles.length
    const seen = new Set<string>()
    for (const action of actions.values()) {
      const ticker = action.grant
      if (!ticker || mapping[ticker] || stats.corpSkip.has(ticker) || seen.has(ticker)) continue
      seen.add(ticker)
      const name = renderCorpRoleName(this.config.corpRoleName, ticker)
      const same = roles.find((r) => r.name === name && !managed.has(r.id) && !mappedIds.has(r.id))
      if (same) {
        if (corpRolePrivileged(same) || same.permissions !== 0) {
          blocked.push(ticker)
          continue
        }
        const holders = people.filter((p) => p.roles.includes(same.id))
        const losing = holders.filter((p) => {
          if (p.decision === 'deny') return true
          const own = p.decision === 'allow' ? parseTicker(p.card) : null
          return own !== null && tickerKey(own) !== ticker
        })
        stats.problems.push(`将沿用身份组 [${ticker}]（现有 ${holders.length} 人持有，其中 ${losing.length} 人不属于该军团或不合格，之后会被收回）`)
        continue
      }
      if (total >= CORP_ROLE_STOP_AT) {
        capped++
        continue
      }
      total++
      wouldMake.push(ticker)
    }
    stats.corpCreates += wouldMake.length
    if (wouldMake.length) {
      const shown = wouldMake.slice(0, CORP_CREATES_PER_RUN).map((t) => `[${t}]`).join('、')
      stats.problems.push(`将建身份组 ${shown}${wouldMake.length > CORP_CREATES_PER_RUN ? `等 ${wouldMake.length} 个（每轮最多新建 ${CORP_CREATES_PER_RUN} 个）` : ''}`)
    }
    if (blocked.length) stats.problems.push(`同名身份组有权限，不会沿用也不会新建：${blocked.map((t) => `[${t}]`).join('、')}；请改名，或把它的权限清成 0`)
    if (capped) stats.problems.push(`服务器身份组已有 ${roles.length} 个，另有 ${capped} 个军团身份组因接近 KOOK 上限（${CORP_ROLE_STOP_AT}）不会新建`)
  }

  /** Take back old corp roles, then give the right one (made first when it does not exist yet). */
  private async applyCorp(action: CorpAction, plan: PersonPlan, tag: string, stats: ExecStats, corp: CorpRun) {
    const { guildId } = this.config
    const api = this.kookClient
    const label = (roleId: string) => {
      const ticker = Object.entries(corp.mapping).find(([, id]) => id === roleId)?.[0]
      return ticker ? `军团身份组「${ticker}」` : `军团身份组 ${roleId}`
    }
    let target: string | null = null
    if (action.grant) {
      target = corp.mapping[action.grant] ?? (await this.ensureCorpRole(action.grant, stats, corp.source))
      if (target) corp.mapping[action.grant] = target
      // the new role cannot be had now (limit, failure): keep the old corp roles until it can be given in one go
      else return
    }
    for (const roleId of action.revoke) {
      const ok = await this.attempt(plan.kookId, tag, `revoke:${roleId}`, 'revoke', `收回${label(roleId)}`, stats, () => api.revokeRole(guildId, plan.kookId, roleId))
      if (ok) stats.corpRevokes++
    }
    if (target) {
      const roleId = target
      const ok = await this.attempt(plan.kookId, tag, `grant:${roleId}`, 'grant', `给${label(roleId)}`, stats, () => api.grantRole(guildId, plan.kookId, roleId))
      if (ok) stats.corpGrants++
    }
  }

  /** The role id for a corp ticker: from the mapping, a same-name role claimed, or a new one. Null when it cannot be had now. */
  private ensureCorpRole(ticker: string, stats: ExecStats, source: PlanSource = 'patrol'): Promise<string | null> {
    if (stats.corpSkip.has(ticker)) return Promise.resolve(null)
    const running = this.corpCreating.get(ticker)
    if (running) return running
    const made = this.corpMakeChain.then(() => this.makeCorpRole(ticker, stats, source)).finally(() => this.corpCreating.delete(ticker))
    this.corpMakeChain = made.catch(() => undefined)
    this.corpCreating.set(ticker, made)
    return made
  }

  private async makeCorpRole(ticker: string, stats: ExecStats, source: PlanSource): Promise<string | null> {
    const { config } = this
    const existing = (await this.readCorpMap())[ticker]
    if (existing) return stats.corpSkip.has(ticker) ? null : existing
    if (this.stopped() || stats.aborted) return null
    const name = renderCorpRoleName(config.corpRoleName, ticker)
    let roles: KookRole[]
    try {
      // always a fresh list: a role made by hand a minute ago, or made by a request that timed out, must be found (not made twice)
      roles = await this.getRoles(true)
    } catch (error) {
      this.logger.warn('军团身份组 [%s]：读取身份组列表失败：%s', ticker, errorText(error))
      stats.problems.push(`军团身份组 [${ticker}]：读取身份组列表失败（${errorText(error)}），下一轮再试`)
      stats.corpSkip.add(ticker)
      return null
    }
    // a role with exactly this name is used as it is (claimed), unless the plugin manages it in another way or it has any permission
    const managed = this.otherManagedRoleIds()
    for (const id of Object.values(await this.readCorpMap())) managed.add(id)
    const claim = roles.find((r) => r.name === name && !managed.has(r.id))
    if (claim) {
      if (claim.permissions !== 0 || corpRolePrivileged(claim)) {
        const text = `⚠️ 军团身份组 [${ticker}]：服务器里已有同名身份组「${name}」，但它有权限${claim.isAdmin ? '（含管理员权限）' : ''}，同名身份组有权限不能沿用；请改名，或把它的权限清成 0，之后会自动处理`
        this.board.raise(`corp-claim:${ticker}`, text)
        stats.problems.push(text)
        stats.corpSkip.add(ticker)
        return null
      }
      this.board.resolve(`corp-claim:${ticker}`, `军团身份组 [${ticker}]`)
      await this.updateCorpMap((map) => { map[ticker] = claim.id })
      this.logger.info('军团身份组 [%s]：沿用服务器里已有的同名身份组 %s', ticker, claim.id)
      return claim.id
    }
    if (source !== 'patrol') {
      // events and ticks may only make a few roles a day: a wrong card format would otherwise fill the server with junk roles
      const dayAgo = this.now() - 24 * HOUR
      this.corpEventCreates = this.corpEventCreates.filter((at) => at > dayAgo)
      if (this.corpEventCreates.length >= CORP_EVENT_CREATES_PER_DAY) {
        stats.corpDeferred.add(ticker)
        stats.corpSkip.add(ticker)
        return null
      }
    }
    if (stats.corpCreates >= CORP_CREATES_PER_RUN) {
      stats.corpDeferred.add(ticker)
      stats.corpSkip.add(ticker)
      return null
    }
    if (roles.length >= CORP_ROLE_STOP_AT) {
      const text = `⚠️ 服务器身份组已有 ${roles.length} 个（KOOK 上限 100），不再新建军团身份组 [${ticker}]；请清理不用的身份组`
      this.board.raise('corp-limit', text)
      stats.problems.push(text)
      stats.corpSkip.add(ticker)
      return null
    }
    this.board.resolve('corp-limit', '身份组数量')
    let created: KookRole | null = null
    const ok = await this.attempt('corp', '军团身份组', `create:${ticker}`, ticker, `新建身份组「${name}」`, stats, async () => {
      const role = await this.kookClient.createRole(config.guildId, name)
      created = role
      // KOOK gives a new role its default permissions (not 0): clear them before anyone gets the role
      try {
        await this.kookClient.resetRole(config.guildId, role.id)
      } catch (error) {
        if (error instanceof KookOfflineError) throw error
        throw new Error(`身份组「${name}」已建（${role.id}）但没能把权限设成 0：${errorText(error)}；没有发放，请手动把它的权限清成 0 或删掉`)
      }
    })
    if (!ok || !created) {
      stats.corpSkip.add(ticker)
      return null
    }
    const role: KookRole = created
    // read the list again: only a role that really has permissions 0 is recorded and given out
    let seen: KookRole | undefined
    try {
      seen = (await this.getRoles(true)).find((r) => r.id === role.id)
    } catch (error) {
      this.logger.warn('军团身份组 [%s]：确认新身份组权限时读取列表失败：%s', ticker, errorText(error))
    }
    if (!seen || seen.permissions !== 0) {
      const text = `⚠️ 军团身份组 [${ticker}]：新建的身份组「${name}」（${role.id}）读回的权限不是 0（或读不到），没有发放；请手动把它的权限清成 0 或删掉它`
      this.board.raise(`corp-claim:${ticker}`, text)
      stats.problems.push(text)
      stats.alerts.push(text)
      stats.corpSkip.add(ticker)
      return null
    }
    await this.updateCorpMap((map) => { map[ticker] = role.id })
    if (source !== 'patrol') this.corpEventCreates.push(this.now())
    stats.corpCreates++
    await this.store.audit('corp-create', '', '', `新建军团身份组「${name}」（${role.id}）`, 'bot')
    return role.id
  }

  // ---------------------------------------------------------------- corp channel groups (军团分组)

  private async readCorpChannels(): Promise<Record<string, CorpChannelEntry>> {
    const stored = (await this.store.getKv<Record<string, CorpChannelEntry>>(kvKeys.corpChannels(this.config.guildId))) ?? {}
    const entries: Record<string, CorpChannelEntry> = {}
    for (const [ticker, entry] of Object.entries(stored)) {
      if (ticker && entry && typeof entry.categoryId === 'string' && (entry.categoryId || entry.pending)) entries[ticker] = { ...entry, channelIds: entry.channelIds ?? {}, secured: entry.secured ?? [] }
    }
    return entries
  }

  private corpGroupSummary(entries: CorpChannelEntry[]): string {
    const live = entries.filter((e) => !e.deleted && e.categoryId)
    const parts = [`已建 ${live.filter((e) => e.done).length} 个`]
    const unfinished = live.filter((e) => !e.done && !e.stopped).length
    const stopped = live.filter((e) => e.stopped).length
    if (unfinished) parts.push(`没建全 ${unfinished} 个`)
    if (stopped) parts.push(`已停止补建 ${stopped} 个`)
    const gone = entries.filter((e) => e.deleted).length
    if (gone) parts.push(`已被删除 ${gone} 个`)
    return parts.join('｜')
  }

  /** Linked members per ticker who hold the corp role now or are about to (this run's decision). */
  private corpHolders(result: PlanResult, c: { members: Map<string, KookMember>; inputs: Map<string, PersonInput> }, corp: CorpRun): Record<string, number> {
    const byRole = new Map(Object.entries(corp.mapping).map(([ticker, id]) => [id, ticker]))
    const holders: Record<string, number> = {}
    for (const plan of result.people) {
      const member = c.members.get(plan.kookId)
      const input = c.inputs.get(plan.kookId)
      if (!member || member.isBot || !input || input.qq === null || plan.kick) continue
      const action = corp.actions.get(plan.kookId)
      const tickers = new Set<string>()
      for (const id of member.roles) {
        const ticker = byRole.get(id)
        if (ticker && !action?.revoke.includes(id)) tickers.add(ticker)
      }
      if (action?.grant) tickers.add(action.grant)
      for (const ticker of tickers) holders[ticker] = (holders[ticker] ?? 0) + 1
    }
    return holders
  }

  /** A "no" from KOOK on a channel call most likely means the bot lacks a permission: say which. */
  private async channelCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      if (isExplicitRejection(error)) throw new Error(`${errorText(error)}（请给机器人的身份组开「频道管理」和「管理角色权限」）`)
      throw error
    }
  }

  /**
   * Corp channel groups: one category per corp (hidden from everyone but the corp role and the bot) with the template's
   * channels in it. Patrol only. Never deletes anything. In report mode it only says what would be made.
   * Nothing is written when the channel list could not be read (an unreadable list is not "the owner deleted it").
   * While the bot cannot set permissions (or a group is not hidden yet) no new group is made: a new category is
   * visible to everybody until its permissions are set.
   */
  private async prepareCorpChannels(result: PlanResult, c: { source: PlanSource; members: Map<string, KookMember>; inputs: Map<string, PersonInput> }, corp: CorpRun, stats: ExecStats) {
    const { config } = this
    if (!corpChannelsOn(config) || c.source !== 'patrol' || !normalizedCorpTemplate(config).length) return
    const guildId = config.guildId
    const report = config.mode === 'report'
    const holders = this.corpHolders(result, c, corp)
    const exclude = new Set(config.corpChannelExclude.map((t) => tickerKey(String(t).trim())).filter(Boolean))
    const entries = await this.readCorpChannels()
    const wanted = Object.keys(corp.mapping).some((t) => !exclude.has(t) && !(t in entries) && (holders[t] ?? 0) >= config.corpChannelMinMembers)
    const list = (tickers: string[]) => tickers.map((t) => `[${t}]`).join('、')
    if (corp.held) {
      // the corp roles were not touched this run (some may still sit on people who should not have them): a private group now would show them its content
      if (wanted) stats.problems.push('军团分组：这一轮军团身份组没有动（名片格式或收回熔断），不新建分组')
      return
    }
    if (!wanted && !Object.keys(entries).length) return
    let channels
    try {
      channels = await this.kookClient.listChannels(guildId)
    } catch (error) {
      if (error instanceof KookOfflineError) this.kookWasOffline = true
      this.logger.warn('军团分组：读取频道列表失败，这一轮不处理：%s', errorText(error))
      stats.problems.push(`军团分组：读取频道列表失败（${errorText(error)}），这一轮没有处理`)
      return
    }
    const save = () => this.store.setKv(kvKeys.corpChannels(guildId), entries)
    let changed = false
    // a category that was asked for but whose answer was lost: found again by its name and finished as our own
    for (const [ticker, entry] of Object.entries(entries)) {
      if (entry.categoryId || !entry.pending) continue
      const claimed = new Set(Object.values(entries).map((e) => e.categoryId))
      const found = channels.find((ch) => ch.isCategory && ch.name === entry.pending!.name && !claimed.has(ch.id))
      if (found) {
        entry.categoryId = found.id
        entry.done = false
        this.logger.info('军团分组 [%s]：上一轮建分类没收到答复，在频道列表里找到了（%s），按自己建的补完权限', ticker, found.id)
      } else delete entries[ticker]
      delete entry.pending
      changed = true
    }
    if (!report) {
      for (const [ticker, entry] of Object.entries(entries)) {
        if (entry.deleted || entry.adopted || !entry.roleId || !corp.mapping[ticker] || entry.roleId === corp.mapping[ticker]) continue
        // the corp role was made again (the owner deleted it): the overwrites still name the old id
        entry.roleId = corp.mapping[ticker]
        entry.done = false
        entry.stopped = false
        entry.attempts = 0
        entry.secured = []
        changed = true
        this.logger.warn('军团分组 [%s]：军团身份组换了新的，分组的权限按新身份组重设', ticker)
        stats.problems.push(`军团分组 [${ticker}]：军团身份组换了新的，分组的权限会按新身份组重设`)
      }
      if (this.corpGroupReset) {
        this.corpGroupReset = false
        for (const entry of Object.values(entries)) {
          if (entry.stopped || entry.attempts) {
            entry.stopped = false
            entry.attempts = 0
            changed = true
          }
        }
      }
    }
    const plan = planCorpChannels({
      holders, mapping: corp.mapping, entries, channels, minMembers: config.corpChannelMinMembers, exclude,
      categoryName: (ticker) => renderCorpRoleName(config.corpCategoryName, ticker), limit: CORP_GROUPS_PER_RUN,
    })
    // a list that suddenly lacks many groups (or everything) is more likely a bad list / lost view than a clean-up by the owner
    const live = Object.values(entries).filter((e) => !e.deleted).length
    if (plan.deleted.length && (channels.length === 0 || (plan.deleted.length > 2 && plan.deleted.length * 5 > live))) {
      const text = `⚠️ 军团分组：${live} 个分组里有 ${plan.deleted.length} 个在频道列表里找不到，像是列表不全或机器人看不到它们，没有标记为已删除：${list(plan.deleted)}`
      this.logger.warn('%s', text)
      stats.problems.push(text)
      plan.deleted = []
    }
    // written off only when missing in two patrols in a row (the list shows only what the bot can see)
    const missingNow = new Set(plan.deleted)
    const writeOff = plan.deleted.filter((t) => entries[t].missing)
    const firstMiss = plan.deleted.filter((t) => !entries[t].missing)
    plan.deleted = writeOff
    if (report) {
      stats.corpGroups = plan.create.length
      if (plan.create.length) stats.problems.push(`将建 ${plan.create.length} 个分组：${list(plan.create)}`)
      if (plan.adopt.length) stats.problems.push(`同名分组已存在，将沿用，权限不会动：${list(plan.adopt.map((a) => a.ticker))}`)
      if (writeOff.length) stats.problems.push(`分组已不在 KOOK（被删掉了？），sync 时会标记为已删除、不再重建：${list(writeOff)}`)
      if (firstMiss.length) stats.problems.push(`分组在频道列表里找不到（第 1 次）：${list(firstMiss)}`)
    } else {
      for (const [ticker, entry] of Object.entries(entries)) {
        if (!entry.deleted && !missingNow.has(ticker) && entry.missing) {
          delete entry.missing
          changed = true
        }
      }
      for (const ticker of firstMiss) {
        entries[ticker].missing = true
        changed = true
        this.logger.warn('军团分组 [%s]：分类 %s 在频道列表里找不到（第 1 次），下一轮还找不到就标记为已删除', ticker, entries[ticker].categoryId)
        stats.problems.push(`军团分组 [${ticker}] 在频道列表里找不到（第 1 次），下一轮还找不到就标记为已删除、不再重建`)
      }
      for (const ticker of writeOff) {
        entries[ticker].deleted = true
        delete entries[ticker].missing
        changed = true
        this.logger.warn('军团分组 [%s]：分类 %s 连续两轮不在 KOOK，标记为已删除，不再重建', ticker, entries[ticker].categoryId)
        stats.problems.push(`军团分组 [${ticker}] 已被删除，不再重建`)
      }
      for (const { ticker, categoryId } of plan.adopt) {
        entries[ticker] = { categoryId, channelIds: {}, secured: [], createdAt: this.now(), done: true, adopted: true }
        this.logger.info('军团分组 [%s]：沿用服务器里已有的同名分类 %s，权限没动', ticker, categoryId)
        stats.problems.push(`军团分组 [${ticker}]：同名分组已存在，已沿用，权限没动（它现在是什么权限就是什么权限，请自己看一下）`)
        changed = true
      }
      if (changed) await save()
      let permFailed = false
      let secured = 0
      for (const ticker of plan.repair) {
        if (this.stopped() || stats.aborted) break
        const res = await this.fillCorpGroup(ticker, entries, corp.mapping[ticker], channels, stats, save)
        permFailed ||= res.permFailed
        secured += res.secured
      }
      // a new category is visible to everybody until its permissions are set: nothing new while one is not hidden yet
      const notHidden = (e: CorpChannelEntry) => !e.deleted && !e.adopted && (e.pending || (e.categoryId && !e.secured.includes(e.categoryId)))
      const unhiddenNow = () => Object.entries(entries).filter(([, e]) => notHidden(e)).map(([t]) => t)
      let unhidden = unhiddenNow()
      const queue = [...plan.create, ...plan.deferred]
      const tried = new Set<string>()
      let made = 0
      if (!permFailed && !unhidden.length) {
        for (const ticker of queue) {
          if (made >= CORP_GROUPS_PER_RUN || this.stopped() || stats.aborted) break
          tried.add(ticker)
          const res = await this.fillCorpGroup(ticker, entries, corp.mapping[ticker], channels, stats, save)
          if (res.made) made++
          secured += res.secured
          if (res.permFailed) {
            permFailed = true
            break
          }
          // this one is not hidden yet (e.g. a 5xx / timeout / 429 that is not a clear refusal, or the answer was lost): no more new ones this round
          if (notHidden(entries[ticker] ?? ({} as CorpChannelEntry))) {
            this.logger.warn('军团分组 [%s]：分类没建好或权限没设好（不是被拒），本轮不再新建；下一轮先补它，补不好后面的军团一直建不出来', ticker)
            break
          }
        }
        unhidden = unhiddenNow()
      }
      if (permFailed) {
        this.board.raise('corp-channel-perm', '⚠️ 军团分组：机器人建频道或设权限被 KOOK 拒绝，已暂停新建分组；请给机器人的身份组开「频道管理」和「管理角色权限」，开好后发 kookaa.patrol')
      } else if (secured > 0 && !unhidden.length) {
        this.board.resolve('corp-channel-perm', '军团分组的建频道 / 设权限')
      }
      plan.deferred = queue.filter((t) => !tried.has(t) && !(t in entries))
      if (plan.deferred.length && (permFailed || unhidden.length)) {
        stats.problems.push(`还有 ${plan.deferred.length} 个军团分组没建：有分组的权限还没设好，先补好再建新的${unhidden.length ? `（${list(unhidden)}）` : ''}`)
        plan.deferred = []
      }
    }
    if (plan.deferred.length) stats.problems.push(`还有 ${plan.deferred.length} 个军团分组留到下一轮再建（每轮最多新建 ${CORP_GROUPS_PER_RUN} 个）：${list(plan.deferred)}`)
    const empty: string[] = []
    for (const ticker of plan.empty) if (await this.noteOnce('corp', `empty:${ticker}`, 7 * DAY)) empty.push(ticker)
    if (empty.length) stats.problems.push(`这些军团现在没有成员，分组保留没动：${list(empty)}`)
  }

  /**
   * Make (or finish) one group: the category, its permissions, then every template channel with its permissions.
   * Every id is saved as soon as it exists, so a reload or a failure in the middle never leads to a second group;
   * a later patrol only makes what is missing. The category is hidden before any channel is made in it.
   * Before asking for a category a `pending` note is saved, and a channel is looked for by name in its category first,
   * so an answer that got lost (timeout) does not lead to a duplicate or to a "same name, hands off" take-over.
   * A round counts against the repair limit only when something was really sent to KOOK.
   */
  private async fillCorpGroup(ticker: string, entries: Record<string, CorpChannelEntry>, roleId: string, channels: KookChannel[], stats: ExecStats, save: () => Promise<void>): Promise<{ made: boolean; permFailed: boolean; secured: number }> {
    const { config } = this
    const { guildId } = config
    const api = this.kookClient
    const tag = `军团分组 [${ticker}]`
    const res = { made: false, permFailed: false, secured: 0 }
    let sent = false
    /** One write to KOOK: tells whether anything was really sent, and whether KOOK said no. */
    const write = async (action: string, target: string, label: string, fn: () => Promise<void>, perm = true) => {
      let ran = false
      let rejected = false
      const ok = await this.attempt('corp', '军团分组', action, target, label, stats, async () => {
        ran = true
        try {
          await this.channelCall(fn)
        } catch (error) {
          rejected = isExplicitRejection(error)
          throw error
        }
      })
      if (ran) sent = true
      if (rejected && perm) res.permFailed = true // a refused category / permission call means the bot lacks a permission; a refused channel may be just that channel
      return { ok, ran, rejected }
    }
    let entry = entries[ticker]
    const repairing = !!entry
    if (entry) {
      if ((entry.attempts ?? 0) >= CORP_GROUP_REPAIRS) {
        entry.stopped = true
        await save()
        const text = `⚠️ ${tag}：补了 ${CORP_GROUP_REPAIRS} 轮还没建全或没设好权限，已停止，不再尝试（没有删任何东西）；请手动检查，它可能对所有人可见。补好机器人的权限后发 kookaa.patrol 可重新补建`
        this.logger.warn('%s', text)
        stats.problems.push(text)
        return res
      }
    } else {
      // the 24 h pause after a refusal is shared by all groups: while it runs nothing is even written down
      if (!this.failures.shouldTry('corp', 'category', 'perm', this.now())) return res
      const name = renderCorpRoleName(config.corpCategoryName, ticker)
      entries[ticker] = { categoryId: '', channelIds: {}, secured: [], createdAt: this.now(), done: false, roleId, pending: { name, at: this.now() } }
      await save()
      let made: { id: string } | null = null
      const out = await write('category', 'perm', `新建分类「${name}」`, async () => {
        made = await api.createChannel(guildId, name, { category: true })
      })
      if (!out.ok || !made) {
        // refused / not sent: nothing exists. A lost answer (timeout, 5xx) keeps the note: the next patrol looks for the name.
        if (!out.ran || out.rejected) {
          delete entries[ticker]
          await save()
        }
        return res
      }
      entry = entries[ticker]
      delete entry.pending
      entry.categoryId = (made as { id: string }).id
      res.made = true
      stats.corpGroups++
      await save()
      await this.store.audit('corp-channel', '', '', `新建军团分组「${name}」（${entry.categoryId}）`, 'bot')
    }
    const group = entry
    group.roleId = roleId
    const secure = async (channelId: string): Promise<boolean> => {
      if (group.secured.includes(channelId)) return true
      const botId = config.kookBotId.trim()
      // the bot first (it must keep seeing what it made), then the corp, then everyone else is shut out
      const out = await write('secure', 'perm', `设置${tag}的权限`, async () => {
        await api.setChannelRole(channelId, { type: 'user_id', value: botId }, CHANNEL_VIEW, 0)
        await api.setChannelRole(channelId, { type: 'role_id', value: roleId }, CHANNEL_VIEW, 0)
        await api.setChannelRole(channelId, { type: 'role_id', value: '0' }, 0, CHANNEL_VIEW)
      })
      if (!out.ok) return false
      // read back all three: @全体成员 cannot see, the corp role and the bot can
      let confirmed = false
      try {
        const roles = await api.getChannelRoles(channelId)
        const can = (v: { allow: number } | undefined) => !!v && Math.floor(v.allow / CHANNEL_VIEW) % 2 === 1
        const everyone = roles.roles.find((r) => r.id === '0')
        confirmed = !!everyone && Math.floor(everyone.deny / CHANNEL_VIEW) % 2 === 1
          && can(roles.roles.find((r) => r.id === roleId)) && can(roles.users.find((u) => u.id === botId))
      } catch (error) {
        this.logger.warn('%s：读回频道 %s 的权限失败：%s', tag, channelId, errorText(error))
      }
      if (!confirmed) {
        res.permFailed = true
        const text = `⚠️ ${tag}：频道 ${channelId} 的权限没能确认（读回时 @全体成员 没有「不可查看」，或军团身份组 / 机器人没有「可查看」），它可能对所有人可见，请马上手动检查；没有删任何东西，下一轮会再试`
        this.logger.warn('%s', text)
        stats.problems.push(text)
        return false
      }
      group.secured.push(channelId)
      res.secured++
      await save()
      return true
    }
    // nothing is made inside a category that is not hidden yet
    if (await secure(group.categoryId)) {
      const seen = new Set<string>()
      for (const item of normalizedCorpTemplate(config)) {
        if (this.stopped() || stats.aborted) break
        const key = `${item.type}:${item.name}`
        if (seen.has(key)) continue
        seen.add(key)
        let channelId = group.channelIds[key]
        if (!channelId) {
          const name = renderCorpRoleName(item.name, ticker)
          const known = new Set(Object.values(group.channelIds))
          const existing = channels.find((ch) => !ch.isCategory && ch.parentId === group.categoryId && ch.name === name && !known.has(ch.id))
          if (existing) {
            // made before but the answer was lost: use it, do not make a second one
            channelId = group.channelIds[key] = existing.id
            await save()
          } else {
            let made: { id: string } | null = null
            const out = await write(`channel:${ticker}:${key}`, key, `新建频道「${name}」（${tag}）`, async () => {
              made = await api.createChannel(guildId, name, { parentId: group.categoryId, voice: item.type === 'voice' })
            }, false)
            if (!out.ok || !made) {
              if (res.permFailed) break
              continue
            }
            channelId = group.channelIds[key] = (made as { id: string }).id
            await save()
          }
        }
        await secure(channelId)
        if (res.permFailed) break
      }
      const ids = [...seen].map((key) => group.channelIds[key])
      group.done = !res.permFailed && ids.every((id) => !!id && group.secured.includes(id)) && group.secured.includes(group.categoryId)
    }
    if (repairing && sent && !group.done) group.attempts = (group.attempts ?? 0) + 1
    await save()
    return res
  }

  // ---------------------------------------------------------------- patrol

  /** Patrol now, or after the one that is running. Resolves with the summary text. */
  requestPatrol(): Promise<string> {
    if (this.patrolLoop) {
      this.patrolQueued = true
      return this.patrolLoop
    }
    this.patrolLoop = (async () => {
      let text = ''
      do {
        this.patrolQueued = false
        try {
          text = await this.patrolOnce()
        } catch (error) {
          text = `巡检出错：${errorText(error)}`
          this.logger.warn('%s', text)
        }
      } while (this.patrolQueued)
      return text
    })().finally(() => {
      this.patrolLoop = null
    })
    return this.patrolLoop
  }

  /** Same as `requestPatrol` (kept as the plain name for tests and callers). */
  patrol(): Promise<string> {
    return this.requestPatrol()
  }

  /** Resolves when no patrol is running (does not start one). */
  async patrolIdle(): Promise<void> {
    while (this.patrolLoop) await this.patrolLoop
  }

  private async patrolOnce(): Promise<string> {
    await this.ready
    const { store, config } = this
    const guildId = config.guildId
    const blocked = this.blockedReason()
    if (blocked) {
      await this.markBlocked()
      return `没有巡检：${blocked}`
    }
    if (this._paused) return '没有巡检：已暂停'
    if (!(await this.ensureGroups())) {
      this.board.raise('aa-groups', '⚠️ 巡检没有做：读不到 AA 的群列表')
      return '没有巡检：读不到 AA 的群列表'
    }
    this.board.resolve('aa-groups', 'AA 群列表')
    if (this.configErrors().length) return `没有巡检：${this.blockedReason()}`
    if (!this.kookApi()) {
      this.kookWasOffline = true
      return '没有巡检：KOOK 机器人不在线'
    }
    const now = this.now()
    this.roleCache = null
    const api = this.kookClient
    let roles: KookRole[]
    let list
    try {
      roles = await this.getRoles(true)
      list = await api.listMembers(guildId)
    } catch (error) {
      const text = `没有巡检：读取成员列表失败（${errorText(error)}）`
      this.logger.warn('%s', text)
      return text
    }
    if (this.stopped()) return '没有巡检：插件已暂停或重载'
    this.checkWhitelistRoles(roles)
    this.learnMaster(list.members)
    const members = markAdmins(list.members, roles)
    const listing: Listing = { members: new Map(members.map((m) => [m.id, m])), complete: list.complete, error: list.error }
    if (list.complete) {
      this.board.resolve('list-incomplete', '成员列表')
    } else {
      this.board.raise('list-incomplete', `⚠️ 成员列表没读全（${list.error ?? '原因不明'}），这一轮不踢人、不按「离开」处理`)
    }

    const stored = await store.members(guildId)
    if (list.complete) {
      // gone without an event: leave marks; old leavers are forgotten
      const present = listing.members
      const gone = stored.filter((r) => r.leftAt === null && !present.has(r.kookId))
      if (gone.length) await store.saveMembers(gone.map((r) => ({ ...r, leftAt: now })))
      const stale = stored.filter((r) => r.leftAt !== null && now - r.leftAt > LEFT_KEEP_MS && !present.has(r.kookId)).map((r) => r.kookId)
      await store.removeMembers(guildId, stale)
      await store.setKv(kvKeys.memberCount(guildId), members.length)
    }
    await store.pruneAudit(now)
    await store.pruneCodes(now)

    const outcome = await this.run('patrol', members.map((m) => ({ kookId: m.id })), {
      listing,
      listComplete: list.complete,
      memberCount: list.complete ? members.length : undefined,
    })
    if (this.abort.signal.aborted) return '巡检中途插件已重载，没有保存结果'
    const text = this.patrolSummary(outcome, members.length)
    this.lastPatrolText = text
    await store.setKv(kvKeys.lastPatrol(guildId), { at: now, text, complete: list.complete })
    this.notifier.push(text)
    return text
  }

  /** A whitelist role that does not exist (typo, other server, deleted and recreated) protects nobody: say so. */
  private checkWhitelistRoles(roles: KookRole[]) {
    const missing = toPolicyConfig(this.config).whitelistRoles.filter((id) => !roles.some((r) => r.id === id))
    if (missing.length) this.board.raise('whitelist-roles', `⚠️ 白名单身份组 ${missing.join('、')} 在服务器里不存在，这些身份组里的人不会免检，请改成正确的身份组 ID`)
    else this.board.resolve('whitelist-roles', '白名单身份组')
  }

  private patrolSummary(outcome: RunOutcome, size: number): string {
    const mode = this.config.mode
    if (!outcome.ran || !outcome.result) {
      const aa = outcome.aaFailed ? '（读不到 AA）' : ''
      return `KOOK 巡检：服务器 ${size} 人｜这一轮没有处理${aa}`
    }
    const { counts } = outcome.result
    const would = mode === 'report'
    const s = outcome.stats
    const corp = this.config.corpRoles
      ? `｜军团身份组：${would ? `将给 ${s.corpGrants} / 将收 ${s.corpRevokes} / 将建 ${s.corpCreates}` : `给 ${s.corpGrants} / 收 ${s.corpRevokes} / 新建 ${s.corpCreates}`}${corpChannelsOn(this.config) ? `｜军团分组：${would ? '将建' : '新建'} ${s.corpGroups}` : ''}`
      : ''
    const head = `KOOK 巡检${would ? '（report 模式，下面是「将会」做的）' : ''}：服务器 ${size} 人｜已关联 ${counts.linked}｜合格 ${counts.qualified}｜给身份组 ${would ? counts.grants : s.grants}｜收身份组 ${would ? counts.revokes : s.revokes}｜改昵称 ${would ? counts.nicknames : s.nicknames}｜倒计时中 ${counts.counting}｜本轮踢出 ${s.kicks}${corp}`
    const lines = [...s.problems, ...s.notes]
    if (lines.length === 0) return head
    const shown = lines.slice(0, REPORT_PROBLEM_LINES)
    if (lines.length > shown.length) shown.push(`等 ${lines.length - shown.length} 项`)
    return `${head}\n${shown.join('\n')}`
  }

  // ---------------------------------------------------------------- AA events

  async pollEvents(): Promise<void> {
    await this.ready
    if (this.eventsBusy || this._paused || this.blockedReason()) return
    this.eventsBusy = true
    try {
      const key = kvKeys.cursor(this.config.aaBaseUrl)
      const cursor = await this.store.getKv<number>(key)
      const options = { signal: this.abort.signal, retryDelays: [] as number[] }
      if (typeof cursor !== 'number') {
        await this.initCursor(key)
        return
      }
      const qqs = new Set<string>()
      let groupsChanged = false
      let recheckAll = false
      let last = cursor
      for (let page = 0; page < 20; page++) {
        const result = await this.aa.events(last, 200, options)
        if (!result.ok) {
          this.noteAaFailure(result, '拉取 AA 变化')
          return
        }
        this.noteAaOk()
        for (const event of result.events) {
          if ((event.kind === 'recheck' || event.kind === 'card') && event.qq) qqs.add(event.qq)
          else if (event.kind === 'recheck_all') recheckAll = true
          else if (event.kind === 'groups') groupsChanged = true
        }
        last = result.lastId
        if (!result.hasMore) break
      }
      if (groupsChanged) {
        this.groupsAt = 0
        await this.ensureGroups(true)
      }
      if (recheckAll) {
        void this.requestPatrol()
      } else if (qqs.size) {
        // only people who are linked matter
        const links = await this.store.linksByQqs([...qqs])
        if (links.length) {
          const outcome = await this.run('event', links.map((l) => ({ kookId: l.kookId })))
          if (!outcome.ran || outcome.aaFailed) return // not done: keep the cursor, try the same events again
        }
      }
      if (last !== cursor) await this.store.setKv(key, last)
    } finally {
      this.eventsBusy = false
    }
  }

  /** First run: only remember the newest event id, then do a full patrol. */
  private async initCursor(key: string) {
    let last = 0
    for (let page = 0; page < 1000; page++) {
      const result = await this.aa.events(last, 500, { signal: this.abort.signal, retryDelays: [] })
      if (!result.ok) {
        this.noteAaFailure(result, '初始化事件游标')
        return
      }
      last = result.lastId
      if (!result.hasMore) break
    }
    await this.store.setKv(key, last)
    void this.requestPatrol()
  }

  // ---------------------------------------------------------------- the 10-minute check

  /** Reminders before the deadline and kicks after it; also people whose join judgement was held back. */
  async tick(options: { extraIds?: string[] } = {}): Promise<ExecStats | null> {
    await this.ready
    const mode = this.config.mode
    if (this._paused || this.blockedReason() || (mode !== 'sync' && mode !== 'enforce')) return null
    const now = this.now()
    const policy = toPolicyConfig(this.config)
    const targets = new Map<string, Target>()
    for (const [kookId, due] of this.deferred) {
      if (due <= now) {
        this.deferred.delete(kookId)
        this.joinJudged.set(kookId, now)
        targets.set(kookId, { kookId })
      }
    }
    const gate = Math.max(
      (await this.store.getKv<number>(kvKeys.enforceSince(this.config.guildId))) ?? 0,
      (await this.store.getKv<number>(kvKeys.resumedAt(this.config.guildId))) ?? 0,
    )
    for (const record of await this.store.countingMembers(this.config.guildId)) {
      if (record.leftAt !== null || record.deadline === null) continue
      const remaining = record.deadline - now
      const start = record.deadlineStart ?? record.deadline - policy.graceMs
      const lastNeeded = record.finalRemindedAt === null || record.finalRemindedAt < start || record.finalRemindedAt < gate
      if (remaining <= policy.remindBeforeMs && (lastNeeded || remaining <= 0)) targets.set(record.kookId, { kookId: record.kookId })
    }
    for (const id of options.extraIds ?? []) targets.set(id, { kookId: id })
    if (!targets.size) return null
    const outcome = await this.run('tick', [...targets.values()])
    return outcome.ran ? outcome.stats : null
  }

  // ---------------------------------------------------------------- events from KOOK

  private ours(session: Session): boolean {
    return session.platform === 'kook' && session.selfId === this.config.kookBotId && session.guildId === this.config.guildId
  }

  private async onJoin(session: Session) {
    if (!this.ours(session)) return
    const kookId = normalizeKookId(session.userId)
    if (!kookId || kookId === this.config.kookBotId) return
    await this.ready
    if (this.blockedReason()) return
    const now = this.now()
    const raw = (session as any).kook?.extra?.body?.joined_at
    let hint = sanitizeJoinedAt(raw, now)
    if (hint === null) {
      if (raw !== undefined) this.logger.info('进服事件里的 joined_at（%s）不合理，改用收到事件的时间', String(raw))
      hint = now
    }
    const { store, config } = this
    if (!(await store.member(config.guildId, kookId))) await store.saveMembers([newMemberRecord(config.guildId, kookId, hint)])
    if (await store.linkByKook(kookId)) {
      const last = this.joinJudged.get(kookId)
      if (last !== undefined && now - last < TEN_MINUTES) {
        this.deferJoin(kookId, last + TEN_MINUTES)
        return
      }
      this.joinJudged.set(kookId, now)
    }
    await this.run('join', [{ kookId, hint }])
  }

  /** A person who joined again within 10 minutes: judge once the limit has passed, without waiting for the next patrol. */
  private deferJoin(kookId: string, due: number) {
    this.deferred.set(kookId, due)
    if (this.options.timers === false) return
    const timer = setTimeout(() => void this.tick().catch((error) => this.logger.warn('补判进服的人出错：%s', errorText(error))), Math.max(1000, due - this.now() + 1000))
    timer.unref?.()
    this.timerHandles.push(timer)
  }

  private async onLeave(session: Session) {
    if (!this.ours(session)) return
    const kookId = normalizeKookId(session.userId)
    if (!kookId || kookId === this.config.kookBotId) return
    await this.store.patchMember(this.config.guildId, kookId, { leftAt: this.now() })
  }

  private async onBotRemoved(session: Session) {
    // the adapter maps "bot left / server deleted" to this event, with the bot's own id as `guildId`:
    // the server is in the raw event (`extra.body.guild_id`) and only these two notice types mean "our access is gone"
    if (session.platform !== 'kook' || session.selfId !== this.config.kookBotId) return
    const extra = (session as any).kook?.extra
    if (extra?.type !== 'self_exited_guild' && extra?.type !== 'deleted_guild') return
    const guildId = String(extra?.body?.guild_id ?? session.guildId ?? '')
    if (guildId !== this.config.guildId) return
    await this.ready
    await this.pause('auto', true)
  }

  private async onLinkChange(change: LinkChange): Promise<void> {
    await this.ready
    this.names.delete(change.kookId)
    await this.run('link', [{ kookId: change.kookId }])
  }

  // ---------------------------------------------------------------- GuardControl

  async pause(actor: string, automatic = false): Promise<string> {
    await this.ready
    if (this._paused) return '已经是暂停状态。'
    this._paused = true
    await this.store.setKv(kvKeys.paused(this.config.guildId), { at: this.now(), by: actor })
    await this.store.audit('pause', '', '', automatic ? '机器人被移出服务器，自动暂停' : '暂停', actor)
    if (automatic) this.notifier.push('⚠️ 机器人被移出了本服务器，已自动暂停（不再改身份组、昵称，不提醒、不踢人）')
    return '已暂停：不再改身份组、昵称，不提醒、不踢人。发送 kookaa.resume 恢复。'
  }

  async postCard(actor: string): Promise<string> {
    const channel = normalizeKookId(this.config.verifyChannelId)
    if (!channel) return '没有发出卡片：插件配置里的「验证」频道 ID（verifyChannelId）是空的。请填上频道 ID 后再发 kookaa.card。'
    const api = this.kookApi()
    if (!api) return '没有发出卡片：KOOK 机器人不在线。等它上线后再发 kookaa.card。'
    if (this.config.mode === 'off') this.logger.info('模式是 off，但运维 %s 要求发卡片，照发', actor)
    try {
      const id = await api.sendCard(channel, buildCard(this.config))
      this.logger.info('运维 %s 在验证频道发出了绑定卡片（消息 ID %s）', actor, id || '未知')
      return `✅ 已在验证频道发出卡片，请手动置顶；旧卡片可以删掉。${id ? `（消息 ID：${id}）` : ''}`
    } catch (error) {
      this.logger.warn('发卡片失败：%s', errorText(error))
      return `❌ 没有发出卡片：${errorText(error)}。请确认机器人在验证频道有「发送消息」权限。`
    }
  }

  async resume(actor: string): Promise<string> {
    await this.ready
    if (!this._paused) return '现在没有暂停。'
    this._paused = false
    await this.store.removeKv(kvKeys.paused(this.config.guildId))
    await this.store.setKv(kvKeys.resumedAt(this.config.guildId), this.now())
    await this.store.audit('resume', '', '', '恢复', actor)
    void this.requestPatrol() // a long pause: the first thing is a patrol; overdue people get their last reminder first
    return '已恢复，正在巡检。过期的人会先补最后提醒，不会立刻被踢。'
  }

  async patrolNow(): Promise<string> {
    this.failures = new FailureLog() // an operator who runs a patrol has probably fixed a permission: try everything again
    this.corpGroupReset = true // ... and half-made groups that were given up on are tried again
    await this.saveFailures()
    return this.requestPatrol()
  }

  async kickNow(actor: string): Promise<string> {
    await this.ready
    const key = kvKeys.hold(this.config.guildId)
    const hold = await this.store.getKv<HoldState>(key)
    if (!hold) return '现在没有熔断冷静期。'
    const now = this.now()
    await this.store.setKv(key, { ...hold, until: Math.min(hold.until, now) })
    await this.store.audit('release', '', '', `运维放行冷静期（${hold.blocked.length} 人）`, actor)
    await this.tick({ extraIds: hold.blocked })
    return `已放行被拦住的 ${hold.blocked.length} 人：他们不再顺延，按每小时移出上限（kickPerHour）立即开始移出；还没收到最后提醒的会先补提醒，满 1 小时后才移出。`
  }

  private async resolveTarget(target: { kind: 'kook' | 'qq'; id: string }): Promise<{ kookId: string | null; link: LinkRecord | null }> {
    if (target.kind === 'kook') return { kookId: target.id, link: await this.store.linkByKook(target.id) }
    const link = await this.store.linkByQq(target.id)
    return { kookId: link?.kookId ?? null, link }
  }

  async describeLink(target: { kind: 'kook' | 'qq'; id: string }): Promise<string | null> {
    const { kookId, link } = await this.resolveTarget(target)
    if (!kookId || !link) return null
    return `${await this.displayName(kookId)} ↔ QQ ${maskQq(link.qq)}`
  }

  async unlink(target: { kind: 'kook' | 'qq'; id: string }, actor: string): Promise<string> {
    const { kookId } = await this.resolveTarget(target)
    if (!kookId) return '没有找到这个关联。'
    const removed = await this.link.forceUnlink(kookId, actor)
    return removed ? `已解除 ${await this.displayName(kookId)} 和 QQ ${maskQq(removed.qq)} 的关联，身份组按「失去关联」处理。` : '没有找到这个关联。'
  }

  /** One line saying which whitelist the person is on (nothing when none). Roles come from a live lookup. */
  private async whitelistLine(kookId: string, qq: string | null): Promise<string | null> {
    const pc = toPolicyConfig(this.config)
    if (pc.whitelist.includes(kookId)) return '白名单：KOOK ID'
    let roles: string[] | null = null
    let failed = false // only a failed lookup is worth a hint: null means the person is not in the server
    if (pc.whitelistRoles.length) {
      try {
        roles = (await this.kookApi()?.getMember(this.config.guildId, kookId))?.roles ?? null
      } catch {
        failed = true
      }
    }
    const hit = whitelistHit(pc, kookId, roles ?? [], qq)
    if (hit?.kind === 'qq') return '白名单：QQ 白名单'
    if (hit?.kind === 'role') {
      const name = (await this.getRoles().catch(() => [] as KookRole[])).find((r) => r.id === hit.roleId)?.name
      return `白名单：身份组「${name || hit.roleId}」`
    }
    return failed ? '白名单：读不到身份组，没法核对身份组白名单' : null
  }

  async inspect(target: { kind: 'kook' | 'qq'; id: string }, options: { full?: boolean } = {}): Promise<string> {
    await this.ready
    const showQq = (qq: string) => (options.full ? qq : maskQq(qq)) // a group may read along: only a private chat gets the full number
    const { kookId, link } = await this.resolveTarget(target)
    if (!kookId) return `QQ ${showQq(target.id)} 没有关联任何 KOOK 账号。`
    const record = await this.store.member(this.config.guildId, kookId)
    const lines = [`KOOK：${await this.displayName(kookId)}（${kookId}）`]
    lines.push(link ? `关联的 QQ：${showQq(link.qq)}（${formatBeijing(link.linkedAt)} 关联）` : '关联的 QQ：没有')
    const whitelistLine = await this.whitelistLine(kookId, link?.qq ?? null)
    if (whitelistLine) lines.push(whitelistLine)
    let memberResult: GroupResult | undefined
    if (link && (await this.ensureGroups())) {
      const judgement = await this.judge([link.qq])
      memberResult = judgement.member.get(link.qq)
      const show = (name: string, r: GroupResult | undefined) => `- ${name}：${r ? (r.decision === 'allow' ? '合格' : r.decision === 'deny' ? `不合格（${reasonShort(r.reason)}）` : `无法判断（${r.reason}）`) : '没有结果'}`
      lines.push('现在向 AA 问到的结果：')
      lines.push(show('成员', judgement.member.get(link.qq)))
      for (const [roleId, results] of judgement.roles) lines.push(show(this.roleName(roleId), results.get(link.qq)))
    }
    if (this.config.corpRoles) lines.push(...(await this.corpInspectLines(kookId, memberResult)))
    if (record) {
      lines.push(record.deadline
        ? `倒计时：${formatBeijing(record.deadline)} 到期（${record.deadlineWhy}，${reasonShort(record.reason || 'NOT_LINKED')}）｜最后提醒：${record.finalRemindedAt ? formatBeijing(record.finalRemindedAt) : '还没发'}${record.releasedKick || record.releasedRevoke ? '｜已放行' : ''}`
        : '倒计时：没有')
      lines.push(`首次看到：${formatBeijing(record.firstSeenAt)}｜曾经关联过：${record.everLinked ? '是' : '否'}｜${record.leftAt ? `已离开（${formatBeijing(record.leftAt)}）` : '在服务器里'}${record.kickedByBot ? '｜被机器人踢过' : ''}`)
    } else {
      lines.push('数据库里还没有这个人的记录。')
    }
    return lines.join('\n')
  }

  /** Lines for kookaa.check: the corp ticker from the card, and the corp roles the person holds (live lookup). */
  private async corpInspectLines(kookId: string, result: GroupResult | undefined): Promise<string[]> {
    const ticker = result?.decision === 'allow' ? parseTicker(result.card) : null
    const lines = [`军团简称：${ticker ?? (result?.decision === 'allow' ? '没解析到' : '没有（成员判定不是合格，或没有结果）')}`]
    const mapping = await this.readCorpMap()
    let held: string[]
    try {
      const member = await this.kookApi()?.getMember(this.config.guildId, kookId)
      if (!member) return [...lines, '军团身份组：读不到这个人在服务器里的身份组']
      held = member.roles
    } catch {
      return [...lines, '军团身份组：读不到这个人在服务器里的身份组']
    }
    const heldTickers = Object.entries(mapping).filter(([, id]) => held.includes(id)).map(([t]) => t)
    const nameOf = (t: string) => renderCorpRoleName(this.config.corpRoleName, t)
    if (corpChannelsOn(this.config) && ticker) {
      const entry = (await this.readCorpChannels())[tickerKey(ticker)]
      lines.push(`军团分组：${!entry ? '还没建' : entry.deleted ? '已被删除，不再重建' : entry.adopted ? '沿用了服务器里已有的同名分组' : entry.stopped ? '没建全，已停止补建' : entry.done ? '已建' : '没建全，下一轮继续补'}`)
    }
    if (ticker) {
      lines.push(`军团身份组：${nameOf(ticker)}（${!mapping[ticker] ? '还没建' : held.includes(mapping[ticker]) ? '已持有' : '未持有'}）`)
      const others = heldTickers.filter((t) => t !== ticker)
      if (others.length) lines.push(`持有的其他军团身份组：${others.map(nameOf).join('、')}`)
    } else {
      lines.push(`军团身份组：${heldTickers.length ? `持有 ${heldTickers.map(nameOf).join('、')}` : '没有'}`)
    }
    return lines
  }

  configErrorsText(): string {
    return this.configErrors().join('；')
  }

  async statusReport(): Promise<string> {
    await this.ready
    const { store, config } = this
    const guildId = config.guildId
    const lines: string[] = []
    const hold = await store.getKv<HoldState>(kvKeys.hold(guildId))
    const state = [this._paused ? '已暂停' : null, hold ? `熔断冷静中（到 ${formatBeijing(hold.until)}，拦住 ${hold.blocked.length} 人）` : null].filter(Boolean).join('，')
    lines.push(`模式：${config.mode}${state ? `｜${state}` : ''}`)
    const errors = this.configErrors()
    lines.push(errors.length ? `配置错误：${errors.join('；')}` : '配置：正常')
    if (!this.groupChecks) await this.ensureGroups().catch(() => false)
    if (this.groupChecks) {
      for (const check of this.groupChecks) {
        lines.push(`${check.ok ? '✅' : '❌'} ${check.item === 'member' ? '成员' : this.roleName(check.item)}（AA 群 ${check.aaGroup}）${check.ok ? '' : `：${check.message}`}`)
      }
    } else {
      lines.push('AA 群核对：读不到 AA，还没有结果')
    }
    const patrol = await store.getKv<{ at: number; text: string }>(kvKeys.lastPatrol(guildId))
    lines.push(patrol ? `上次巡检：${formatBeijing(patrol.at)}\n${patrol.text}` : '上次巡检：还没有')
    const cursor = await store.getKv<number>(kvKeys.cursor(config.aaBaseUrl))
    lines.push(`事件游标：${cursor ?? '还没有'}`)
    lines.push(`本分钟 AA 调用：${this.aa.callsInWindow()} / ${config.aaPerMinute}`)
    const wl = toPolicyConfig(config)
    if (wl.whitelist.length || wl.whitelistRoles.length || wl.qqWhitelist.length) {
      lines.push(`白名单：KOOK ID ${wl.whitelist.length} 个｜身份组 ${wl.whitelistRoles.length} 个｜QQ ${wl.qqWhitelist.length} 个`)
      if (wl.whitelistRoles.length) {
        const known = await this.getRoles().catch(() => null)
        const names = wl.whitelistRoles.map((id) => (known ? known.find((r) => r.id === id)?.name ?? `${id}（不存在）` : id))
        lines.push(`白名单身份组：${names.join('、')}`)
      }
    }
    if (config.corpRoles) lines.push(`军团身份组：已映射 ${Object.keys(await this.readCorpMap()).length} 个`)
    if (config.corpChannels) lines.push(corpChannelsOn(config) ? `军团分组：${this.corpGroupSummary(Object.values(await this.readCorpChannels()))}` : '军团分组：没有生效（要同时打开 corpRoles）')
    const counting = await store.countingMembers(guildId)
    lines.push(`倒计时中：${counting.length} 人｜服务器人数（上次完整巡检）：${(await store.getKv<number>(kvKeys.memberCount(guildId))) ?? '未知'}`)
    return lines.join('\n')
  }
}
