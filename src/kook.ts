// Thin wrapper over `bot.internal` of @satorijs/adapter-kook 4.8.1 (the raw KOOK HTTP API).
//
// Facts about the adapter (read from its source, 4.8.1):
//   - every `internal.*` call throws `Error(message)` when KOOK answers `code != 0` (no code is kept),
//   - HTTP failures (like 429) come as the HTTP plugin's error with `error.response.status / headers`,
//   - ids in KOOK payloads are strings, but `roles` / `role_id` are numbers.
// So: never match error text; a failed write is recorded once per (person, action, target) and not retried.

import type { ChannelRoles, KookApi, KookChannel, KookMember, KookRole, MemberListResult } from './types'
import { errorText, normalizeKookId, sleep } from './util'

// ---------------------------------------------------------------- what we use of bot.internal

export interface KookUser {
  id: string
  username?: string
  identify_num?: string
  bot?: boolean
  roles?: number[]
  is_master?: boolean
  joined_at?: number
  /** Not in the adapter's types, but KOOK returns it in the member list. */
  nickname?: string
}

/** A role as KOOK returns it (the docs show `data` as an array for create / update, so both shapes are read). */
export interface KookRoleObject {
  role_id: number
  name?: string
  permissions?: number
}

/** A channel as KOOK returns it (`is_category` may come as a boolean or 0 / 1). */
export interface KookChannelObject {
  id: string
  name?: string
  is_category?: boolean | number
  parent_id?: string
  type?: number
}

export interface KookChannelRoleIndex {
  permission_overwrites?: Array<{ role_id: number | string; allow?: number; deny?: number }>
  permission_users?: Array<{ user?: { id?: string }; allow?: number; deny?: number }>
  permission_sync?: number
}

export interface KookList<T> {
  items: T[]
  meta?: { page?: number; page_total?: number; page_size?: number; total?: number }
}

export interface KookInternal {
  getGuildView(param: { guild_id: string }): Promise<{ id?: string; master_id?: string }>
  grantGuildRole(param: { guild_id: string; user_id?: string; role_id: number }): Promise<unknown>
  revokeGuildRole(param: { guild_id: string; user_id?: string; role_id: number }): Promise<unknown>
  setGuildUserNickname(param: { guild_id: string; user_id: string; nickname: string }): Promise<unknown>
  kickoutGuildUser(param: { guild_id: string; target_id: string }): Promise<unknown>
  getGuildUserList(param: { guild_id: string; page?: number; page_size?: number }): Promise<KookList<KookUser>>
  /** KOOK `POST /guild-role/create`: answers with the new role (`role_id` is a number). */
  createGuildRole(param: { guild_id: string; name: string }): Promise<KookRoleObject | KookRoleObject[]>
  /** KOOK `POST /guild-role/update`. */
  updateGuildRole(param: { guild_id: string; role_id: number; name?: string; permissions?: number; hoist?: number; mentionable?: number }): Promise<KookRoleObject | KookRoleObject[]>
  getGuildRoleList(param: { guild_id: string; page?: number; page_size?: number }): Promise<KookList<{ role_id: number; name: string; permissions: number }>>
  /** KOOK `GET /channel/list` (needs `internal.getChannelList`; not in older adapters). */
  getChannelList(param: { guild_id: string; page?: number; page_size?: number }): Promise<KookList<KookChannelObject>>
  /** KOOK `POST /channel/create`: `type` 1 = text, 2 = voice; `is_category` 1 = category. */
  createChannel(param: { guild_id: string; parent_id?: string; name: string; type?: number; is_category?: number }): Promise<KookChannelObject>
  getChannelRoleIndex(param: { channel_id: string }): Promise<KookChannelRoleIndex>
  createChannelRole(param: { channel_id: string; type: 'role_id' | 'user_id'; value: string }): Promise<unknown>
  updateChannelRole(param: { channel_id: string; type: 'role_id' | 'user_id'; value: string; allow?: number; deny?: number }): Promise<unknown>
  getUserView(param: { user_id: string; guild_id?: string }): Promise<KookUser>
  createDirectMessage(param: { target_id?: string; type?: number; content: string }): Promise<unknown>
  createMessage(param: { type?: number; target_id: string; content: string; temp_target_id?: string }): Promise<unknown>
}

/** `bot.internal` is typed by the adapter; tests pass a fake with the same shape. */
export interface KookBotLike {
  internal: KookInternal
}

// ---------------------------------------------------------------- kookCall

export interface RunnerOptions {
  /** Minimum gap between two write calls. */
  minWriteGapMs?: number
  /** How many times a 429 is retried. */
  maxRetries?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** Waits at most this long for one 429 (seconds from `X-Rate-Limit-Reset`). */
const MAX_RATE_WAIT_MS = 60_000

/** Read the HTTP status of an error thrown by the HTTP plugin; undefined for plain Errors. */
export function httpStatusOf(error: any): number | undefined {
  const status = error?.response?.status ?? error?.status
  return typeof status === 'number' ? status : undefined
}

function headerOf(error: any, name: string): string | null {
  const headers = error?.response?.headers
  if (!headers) return null
  if (typeof headers.get === 'function') return headers.get(name)
  const found = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase())
  return found ? String(headers[found]) : null
}

/**
 * Serialises nothing by itself; it spaces writes (>= 300 ms apart) and retries HTTP 429 a few times,
 * waiting `X-Rate-Limit-Reset` seconds. Any other error (including the adapter's plain `Error(message)`) is
 * thrown straight away: the caller records it once and does not retry.
 */
export class KookRunner {
  private lastWriteAt = 0
  private writeChain: Promise<void> = Promise.resolve()
  private minGap: number
  private maxRetries: number
  private now: () => number
  private wait: (ms: number) => Promise<void>

  constructor(options: RunnerOptions = {}) {
    this.minGap = options.minWriteGapMs ?? 300
    this.maxRetries = options.maxRetries ?? 3
    this.now = options.now ?? Date.now
    this.wait = options.sleep ?? ((ms) => sleep(ms))
  }

  /** Run one call. `write: true` spaces it from the previous write. */
  async call<T>(fn: () => Promise<T>, { write = false }: { write?: boolean } = {}): Promise<T> {
    let attempt = 0
    while (true) {
      if (write) await this.spaceWrite()
      try {
        return await fn()
      } catch (error) {
        if (httpStatusOf(error) !== 429 || attempt >= this.maxRetries) throw error
        attempt++
        const seconds = Number(headerOf(error, 'x-rate-limit-reset'))
        const waitMs = Math.min(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000, MAX_RATE_WAIT_MS)
        await this.wait(waitMs)
      }
    }
  }

  /** Reserve the next write slot (writes from different callers queue up in order). */
  private spaceWrite(): Promise<void> {
    const turn = this.writeChain.then(async () => {
      const gap = this.lastWriteAt + this.minGap - this.now()
      if (gap > 0) await this.wait(gap)
      this.lastWriteAt = this.now()
    })
    this.writeChain = turn.catch(() => undefined)
    return turn
  }
}

// ---------------------------------------------------------------- failure de-duplication

/** A failure record is forgotten after this long: the call is tried once more (and reported again if it fails again). */
export const FAILURE_TTL_MS = 24 * 3_600_000

/** Thrown when the KOOK bot is not online: nothing was sent, so it is never a "KOOK said no". */
export class KookOfflineError extends Error {
  constructor() {
    super('KOOK 机器人不在线')
    this.name = 'KookOfflineError'
  }
}

/**
 * Did KOOK itself say no? The adapter throws a plain `Error(message)` when KOOK answers `code != 0`; everything
 * else (an HTTP error with a response, a network error with a system code, a timeout / abort, an offline bot, 429
 * that ran out of retries) says nothing about whether the call can work, so it is not remembered and the next round tries again.
 */
export function isExplicitRejection(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof KookOfflineError) return false
  const e = error as any
  if (e.name !== 'Error') return false
  if (e.response || typeof e.status === 'number' || e.code !== undefined || e.cause !== undefined) return false
  return true
}

/**
 * "(person, action, target value) was refused": report it once, do not retry until the target value changes or
 * `FAILURE_TTL_MS` has passed. Example: (A, nickname, "[IGC] A") refused -> not tried again until AA's card for A changes.
 */
export class FailureLog {
  private entries = new Map<string, { target: string; at: number }>()

  /** `saved` may hold the old format (`key -> target`); those records count as already expired. */
  constructor(saved?: Record<string, string | { target: string; at: number }>) {
    if (!saved) return
    for (const [key, value] of Object.entries(saved)) {
      if (typeof value === 'string') this.entries.set(key, { target: value, at: Number.NEGATIVE_INFINITY })
      else if (value && typeof value.target === 'string' && typeof value.at === 'number') this.entries.set(key, { target: value.target, at: value.at })
    }
  }

  private key(kookId: string, action: string) {
    return `${kookId}|${action}`
  }

  private known(kookId: string, action: string, target: string, now: number) {
    const entry = this.entries.get(this.key(kookId, action))
    return !!entry && entry.target === target && now - entry.at < FAILURE_TTL_MS
  }

  /** Should we try this? False when the very same (person, action, target) was refused less than 24 hours ago. */
  shouldTry(kookId: string, action: string, target: string, now = 0): boolean {
    return !this.known(kookId, action, target, now)
  }

  /** Remember a refusal. Returns true the first time (report it), false when it was already known. */
  record(kookId: string, action: string, target: string, now = 0): boolean {
    const first = !this.known(kookId, action, target, now)
    this.entries.set(this.key(kookId, action), { target, at: now })
    return first
  }

  /** Forget (e.g. the action worked this time). */
  clear(kookId: string, action: string) {
    this.entries.delete(this.key(kookId, action))
  }

  get size() {
    return this.entries.size
  }

  toJSON(): Record<string, { target: string; at: number }> {
    return Object.fromEntries([...this.entries].filter(([, v]) => Number.isFinite(v.at)))
  }
}

// ---------------------------------------------------------------- KMarkdown

/** Escape text for KMarkdown (message type 9): `\ * ` ~ ( ) [ ] >`. Use for every external string put into `content`. */
export function escapeKmd(text: string): string {
  return String(text ?? '').replace(/[\\*`~()[\]>]/g, (c) => `\\${c}`)
}

/** `(met)id(met)`: a real @ of one user in KMarkdown. Only digits are accepted so nothing else can be smuggled in. */
export function mentionKmd(userId: string): string {
  const id = normalizeKookId(userId)
  return id ? `(met)${id}(met)` : ''
}

// ---------------------------------------------------------------- helpers

const PAGE_SIZE = 50
const MAX_PAGES = 400

/** KOOK `joined_at` is documented in ms; sanity-check it (spec 5.1): within [now - 24h, now + 5min], else null. */
export function sanitizeJoinedAt(raw: unknown, now: number): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  return raw >= now - 24 * 3600_000 && raw <= now + 5 * 60_000 ? raw : null
}

/** Bit 0 of a KOOK role's `permissions` is "administrator". */
export function hasAdminPermission(permissions: number): boolean {
  return (permissions & 1) === 1
}

/** Fill `isAdmin` from the role list (guild owner is `isMaster`, handled separately). */
export function markAdmins(members: KookMember[], roles: KookRole[]): KookMember[] {
  const adminRoles = new Set(roles.filter((r) => r.isAdmin).map((r) => r.id))
  return members.map((m) => ({ ...m, isAdmin: m.roles.some((r) => adminRoles.has(r)) }))
}

/**
 * Page count of a KOOK list; null = not a list we can trust. A missing `page_total` is only believed when the page
 * is not full (then it is the one and only page): reading page 1 of several would make later items look missing.
 */
function pageTotalOf(list: KookList<unknown> | undefined): number | null {
  if (!Array.isArray(list?.items)) return null
  const total = list.meta?.page_total
  if (typeof total === 'number') return Math.max(1, total)
  const size = typeof list.meta?.page_size === 'number' && list.meta.page_size > 0 ? Math.min(PAGE_SIZE, list.meta.page_size) : PAGE_SIZE
  return list.items.length < size ? 1 : null
}

function toMember(user: KookUser): KookMember | null {
  const id = normalizeKookId(user?.id)
  if (!id) return null
  return {
    id,
    username: String(user.username ?? ''),
    identifyNum: String(user.identify_num ?? ''),
    nickname: typeof user.nickname === 'string' ? user.nickname : null,
    roles: (user.roles ?? []).map(String),
    isMaster: user.is_master === true,
    isBot: user.bot === true,
    isAdmin: false,
    joinedAt: typeof user.joined_at === 'number' ? user.joined_at : null,
  }
}

// ---------------------------------------------------------------- KookClient

export interface KookClientOptions {
  /** The KOOK bot's `internal`, or null when the bot is offline / not found. */
  getBot: () => KookBotLike | null
  runner?: KookRunner
  /** One-line failure logger. */
  log?: (message: string) => void
}

/** Implements KookApi over the adapter. Methods throw on failure unless documented otherwise. */
export class KookClient implements KookApi {
  readonly runner: KookRunner
  private getBot: () => KookBotLike | null
  private log: (message: string) => void

  constructor(options: KookClientOptions) {
    this.getBot = options.getBot
    this.runner = options.runner ?? new KookRunner()
    this.log = options.log ?? (() => {})
  }

  private internal(): KookInternal {
    const bot = this.getBot()
    if (!bot) throw new KookOfflineError()
    return bot.internal
  }

  private numericRole(roleId: string): number {
    const id = normalizeKookId(roleId)
    if (!id) throw new Error(`身份组 ID 不对：${roleId}`)
    return Number(id)
  }

  async grantRole(guildId: string, userId: string, roleId: string) {
    const role_id = this.numericRole(roleId)
    await this.runner.call(() => this.internal().grantGuildRole({ guild_id: guildId, user_id: userId, role_id }), { write: true })
  }

  async revokeRole(guildId: string, userId: string, roleId: string) {
    const role_id = this.numericRole(roleId)
    await this.runner.call(() => this.internal().revokeGuildRole({ guild_id: guildId, user_id: userId, role_id }), { write: true })
  }

  async setNickname(guildId: string, userId: string, nickname: string) {
    await this.runner.call(() => this.internal().setGuildUserNickname({ guild_id: guildId, user_id: userId, nickname }), { write: true })
  }

  async kick(guildId: string, userId: string) {
    // KOOK's /guild/kickout wants `target_id`; the adapter's own kickGroup sends `user_id`, so it is not used
    await this.runner.call(() => this.internal().kickoutGuildUser({ guild_id: guildId, target_id: userId }), { write: true })
  }

  async listMembers(guildId: string): Promise<MemberListResult> {
    const byId = new Map<string, KookMember>()
    let pageTotal = 1
    for (let page = 1; page <= pageTotal; page++) {
      if (page > MAX_PAGES) return { complete: false, members: [...byId.values()], error: '成员列表页数异常多，已停止' }
      let list: KookList<KookUser>
      try {
        list = await this.runner.call(() => this.internal().getGuildUserList({ guild_id: guildId, page, page_size: PAGE_SIZE }))
      } catch (error) {
        const message = `成员列表第 ${page} 页读取失败：${errorText(error)}`
        this.log(message)
        return { complete: false, members: [...byId.values()], error: message }
      }
      const total = list?.meta?.page_total
      if (!Array.isArray(list?.items) || typeof total !== 'number') {
        return { complete: false, members: [...byId.values()], error: `成员列表第 ${page} 页格式不对` }
      }
      pageTotal = Math.max(1, total)
      for (const user of list.items) {
        const member = toMember(user)
        if (member) byId.set(member.id, member)
      }
    }
    return { complete: true, members: [...byId.values()] }
  }

  /**
   * Not tested against the real API: for someone who is not in the server `getUserView` is assumed to come back without
   * `roles` or with `joined_at` 0 / missing, which is read as "not in the server". The single-user view has no `is_master`:
   * the owner is told apart by `getMasterId` (`isMaster` stays false here).
   */
  async getMember(guildId: string, userId: string): Promise<KookMember | null> {
    const user = await this.runner.call(() => this.internal().getUserView({ user_id: userId, guild_id: guildId }))
    if (!user || !Array.isArray(user.roles) || !user.joined_at) return null
    return toMember({ ...user, id: user.id ?? userId, is_master: undefined })
  }

  async getMasterId(guildId: string): Promise<string | null> {
    const view = await this.runner.call(() => this.internal().getGuildView({ guild_id: guildId }))
    return normalizeKookId(view?.master_id)
  }

  async listRoles(guildId: string): Promise<KookRole[]> {
    const roles: KookRole[] = []
    let pageTotal = 1
    for (let page = 1; page <= pageTotal && page <= MAX_PAGES; page++) {
      const list = await this.runner.call(() => this.internal().getGuildRoleList({ guild_id: guildId, page, page_size: PAGE_SIZE }))
      // no page count on a full page = not a list we can trust (reading page 1 only would make roles on later pages look deleted)
      const total = pageTotalOf(list)
      if (total === null) throw new Error('身份组列表格式不对')
      pageTotal = total
      for (const item of list.items) {
        roles.push({ id: String(item.role_id), name: String(item.name ?? ''), permissions: Number(item.permissions) || 0, isAdmin: hasAdminPermission(Number(item.permissions) || 0) })
      }
    }
    return roles
  }

  async createRole(guildId: string, name: string): Promise<KookRole> {
    const internal = this.internal()
    // not tested against the real adapter (it is not installed in this repo): a missing method is a plain Error, so it is reported once
    if (typeof internal.createGuildRole !== 'function') throw new Error('KOOK 适配器没有 createGuildRole 方法')
    const answer = await this.runner.call(() => internal.createGuildRole({ guild_id: guildId, name }), { write: true })
    // KOOK's docs show `data` as an array for create / update, the adapter may hand back the object: read both
    const role = Array.isArray(answer) ? answer[0] : answer
    const id = normalizeKookId(role?.role_id)
    if (!id) throw new Error('KOOK 没有返回新身份组的 ID')
    const permissions = Number(role.permissions) || 0
    return { id, name: String(role.name ?? name), permissions, isAdmin: hasAdminPermission(permissions) }
  }

  async resetRole(guildId: string, roleId: string) {
    const internal = this.internal()
    if (typeof internal.updateGuildRole !== 'function') throw new Error('KOOK 适配器没有 updateGuildRole 方法')
    await this.runner.call(() => internal.updateGuildRole({ guild_id: guildId, role_id: Number(roleId), permissions: 0, hoist: 0, mentionable: 0 }), { write: true })
  }

  private channelOf(item: KookChannelObject): KookChannel | null {
    const id = normalizeKookId(item?.id)
    if (!id) return null
    return { id, name: String(item.name ?? ''), isCategory: item.is_category === true || item.is_category === 1, parentId: normalizeKookId(item.parent_id) ?? '' }
  }

  async listChannels(guildId: string): Promise<KookChannel[]> {
    const internal = this.internal()
    if (typeof internal.getChannelList !== 'function') throw new Error('KOOK 适配器没有 getChannelList 方法')
    const channels = new Map<string, KookChannel>()
    let pageTotal = 1
    for (let page = 1; page <= pageTotal && page <= MAX_PAGES; page++) {
      const list = await this.runner.call(() => internal.getChannelList({ guild_id: guildId, page, page_size: PAGE_SIZE }))
      const total = pageTotalOf(list)
      if (total === null) throw new Error('频道列表格式不对')
      pageTotal = total
      for (const item of list.items) {
        const channel = this.channelOf(item)
        if (channel) channels.set(channel.id, channel)
      }
    }
    return [...channels.values()]
  }

  async createChannel(guildId: string, name: string, options: { parentId?: string; voice?: boolean; category?: boolean } = {}): Promise<KookChannel> {
    const internal = this.internal()
    if (typeof internal.createChannel !== 'function') throw new Error('KOOK 适配器没有 createChannel 方法')
    const param = options.category
      ? { guild_id: guildId, name, is_category: 1 }
      : { guild_id: guildId, name, type: options.voice ? 2 : 1, ...(options.parentId ? { parent_id: options.parentId } : {}) }
    const channel = this.channelOf(await this.runner.call(() => internal.createChannel(param), { write: true }))
    if (!channel) throw new Error('KOOK 没有返回新频道的 ID')
    return { ...channel, name: channel.name || name, isCategory: !!options.category }
  }

  private loggedCreateRoleRejection = false

  async setChannelRole(channelId: string, target: { type: 'role_id' | 'user_id'; value: string }, allow: number, deny: number) {
    const internal = this.internal()
    if (typeof internal.updateChannelRole !== 'function' || typeof internal.createChannelRole !== 'function') throw new Error('KOOK 适配器没有频道权限方法')
    // make the overwrite first (KOOK saying "exists already" is fine), then set allow / deny: no need to know what update does for a missing one
    try {
      await this.runner.call(() => internal.createChannelRole({ channel_id: channelId, ...target }), { write: true })
    } catch (error) {
      // other errors (offline, 429, network) go up as they are
      if (!isExplicitRejection(error)) throw error
      // log the first one only: lets us see what KOOK / the adapter really throws for "exists already" (role 0 always does)
      if (!this.loggedCreateRoleRejection) {
        this.loggedCreateRoleRejection = true
        this.log(`createChannelRole 被拒（当作已存在，继续 update）：${errorText(error)}`)
      }
    }
    await this.runner.call(() => internal.updateChannelRole({ channel_id: channelId, ...target, allow, deny }), { write: true })
  }

  async getChannelRoles(channelId: string): Promise<ChannelRoles> {
    const index = await this.runner.call(() => this.internal().getChannelRoleIndex({ channel_id: channelId }))
    if (!Array.isArray(index?.permission_overwrites)) throw new Error('频道权限格式不对')
    return {
      roles: index.permission_overwrites.map((r) => ({ id: String(r.role_id), allow: Number(r.allow) || 0, deny: Number(r.deny) || 0 })),
      users: (index.permission_users ?? []).map((u) => ({ id: String(u.user?.id ?? ''), allow: Number(u.allow) || 0, deny: Number(u.deny) || 0 })),
    }
  }

  async sendDirect(userId: string, content: string): Promise<boolean> {
    try {
      await this.runner.call(() => this.internal().createDirectMessage({ target_id: userId, type: 9, content }), { write: true })
      return true
    } catch (error) {
      this.log(`私聊发送失败：${errorText(error)}`)
      return false
    }
  }

  async sendTemp(channelId: string, userId: string, content: string): Promise<boolean> {
    try {
      await this.runner.call(() => this.internal().createMessage({ type: 9, target_id: channelId, temp_target_id: userId, content }), { write: true })
      return true
    } catch (error) {
      this.log(`临时消息发送失败：${errorText(error)}`)
      return false
    }
  }

  async sendChannel(channelId: string, content: string): Promise<boolean> {
    try {
      await this.runner.call(() => this.internal().createMessage({ type: 9, target_id: channelId, content }), { write: true })
      return true
    } catch (error) {
      this.log(`频道消息发送失败：${errorText(error)}`)
      return false
    }
  }

  async sendCard(channelId: string, cardJson: string): Promise<string> {
    const result: any = await this.runner.call(() => this.internal().createMessage({ type: 10, target_id: channelId, content: cardJson }), { write: true })
    return typeof result?.msg_id === 'string' ? result.msg_id : ''
  }
}
