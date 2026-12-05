// K6: the scheduler. Patrol, AA event polling, the 10-minute check, join / leave events, executing policy plans,
// ops reports and alerts. Rules live in policy.ts (pure); this file gathers the facts, calls policy.planBatch and
// carries out the plan. Everything that must survive a reload is in the database (see store.ts).

import { Context, Logger, Session, Universal } from 'koishi'
import { AaClient, ApiFailure, describeFailure, ManagedGroup, Verdict } from './aa'
import {
  checkAaGroups, Config, ConfigProblem, GroupCheck, normalizedRoleMap, toPolicyConfig, validateConfig,
} from './config'
import {
  escapeKmd, FailureLog, isExplicitRejection, KookClient, KookOfflineError, KookRunner, markAdmins, mentionKmd, sanitizeJoinedAt,
} from './kook'
import { buildCard } from './card'
import { LinkService } from './link'
import { makeDeliver, maskQq, Notifier } from './notifier'
import { planBatch } from './policy'
import { kvKeys, newMemberRecord, Store } from './store'
import { reasonShort, renderReminder } from './texts'
import type {
  GroupResult, GuardControl, HoldState, KookApi, KookMember, KookRole, LinkChange, LinkRecord, MemberRecord,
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

interface RunOutcome {
  ran: boolean
  /** The member group could not be asked (events must not move their cursor then). */
  aaFailed: boolean
  result: PlanResult | null
  stats: ExecStats
  people: number
}

const emptyStats = (): ExecStats => ({ grants: 0, revokes: 0, nicknames: 0, kicks: 0, reminders: 0, problems: [], notes: [], alerts: [], aborted: false })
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
    const stats = await this.execute(result, { source, now, members: listing.members, inputs, links: current, hold: hold ?? null })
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
    links: Map<string, LinkRecord>; hold: HoldState | null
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
    if (!view) return false // already gone
    const whitelisted = toPolicyConfig(this.config).whitelist.includes(plan.kookId)
    if (view.isMaster || view.isAdmin || view.isBot || whitelisted) {
      this.logger.warn('%s：踢人前确认发现是受保护的人，不踢', tag)
      return false
    }
    // the link is read once more: someone who linked (or changed QQ) after the judgement is not kicked on old facts
    const nowLink = await this.store.linkByKook(plan.kookId)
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

  private patrolSummary(outcome: RunOutcome, size: number): string {
    const mode = this.config.mode
    if (!outcome.ran || !outcome.result) {
      const aa = outcome.aaFailed ? '（读不到 AA）' : ''
      return `KOOK 巡检：服务器 ${size} 人｜这一轮没有处理${aa}`
    }
    const { counts } = outcome.result
    const would = mode === 'report'
    const s = outcome.stats
    const head = `KOOK 巡检${would ? '（report 模式，下面是「将会」做的）' : ''}：服务器 ${size} 人｜已关联 ${counts.linked}｜合格 ${counts.qualified}｜给身份组 ${would ? counts.grants : s.grants}｜收身份组 ${would ? counts.revokes : s.revokes}｜改昵称 ${would ? counts.nicknames : s.nicknames}｜倒计时中 ${counts.counting}｜本轮踢出 ${s.kicks}`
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

  async inspect(target: { kind: 'kook' | 'qq'; id: string }, options: { full?: boolean } = {}): Promise<string> {
    await this.ready
    const showQq = (qq: string) => (options.full ? qq : maskQq(qq)) // a group may read along: only a private chat gets the full number
    const { kookId, link } = await this.resolveTarget(target)
    if (!kookId) return `QQ ${showQq(target.id)} 没有关联任何 KOOK 账号。`
    const record = await this.store.member(this.config.guildId, kookId)
    const lines = [`KOOK：${await this.displayName(kookId)}（${kookId}）`]
    lines.push(link ? `关联的 QQ：${showQq(link.qq)}（${formatBeijing(link.linkedAt)} 关联）` : '关联的 QQ：没有')
    if (link && (await this.ensureGroups())) {
      const judgement = await this.judge([link.qq])
      const show = (name: string, r: GroupResult | undefined) => `- ${name}：${r ? (r.decision === 'allow' ? '合格' : r.decision === 'deny' ? `不合格（${reasonShort(r.reason)}）` : `无法判断（${r.reason}）`) : '没有结果'}`
      lines.push('现在向 AA 问到的结果：')
      lines.push(show('成员', judgement.member.get(link.qq)))
      for (const [roleId, results] of judgement.roles) lines.push(show(this.roleName(roleId), results.get(link.qq)))
    }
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
    const counting = await store.countingMembers(guildId)
    lines.push(`倒计时中：${counting.length} 人｜服务器人数（上次完整巡检）：${(await store.getKv<number>(kvKeys.memberCount(guildId))) ?? '未知'}`)
    return lines.join('\n')
  }
}
