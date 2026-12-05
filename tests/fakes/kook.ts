// A fake of `bot.internal` (the raw KOOK API of @satorijs/adapter-kook 4.8.1): keeps members and roles in
// memory, applies grants / revokes / nicknames / kicks, records every call, and can inject failures.

import type { KookBotLike, KookInternal, KookList, KookUser } from '../../src/kook'

export interface KookCall {
  method: string
  params: any
  at: number
}

export interface FakeKookUser extends KookUser {
  nickname?: string
}

/** What a failure looks like. A plain message mimics the adapter's `Error(message)` for `code != 0`. */
export type Failure =
  | { message: string }
  | { status: number; resetSeconds?: number }
  /** A network-level error: no response, but a system code like ECONNRESET / ETIMEDOUT. */
  | { code: string }

export class FakeKook implements KookBotLike {
  internal: KookInternal
  calls: KookCall[] = []
  members = new Map<string, FakeKookUser>()
  /** role_id -> { name, permissions } */
  roles = new Map<number, { name: string; permissions: number }>()
  /** Messages the bot sent. */
  direct: Array<{ userId: string; content: string; type?: number }> = []
  channel: Array<{ channelId: string; content: string; tempUserId?: string; type?: number }> = []
  /** Overrides `master_id` of the guild view (default: the member flagged `is_master`). */
  masterId: string | null = null
  /** Users the bot cannot DM (createDirectMessage fails). */
  dmBlocked = new Set<string>()
  /** Page size the fake serves regardless of the request (to test paging); 0 = use the requested size. */
  forcePageSize = 0
  /** Fail the user-list request for this page (1-based) once or always. */
  failPage: number | null = null
  private failures: Array<{ method: string; match?: (params: any) => boolean; failure: Failure; times: number }> = []

  constructor() {
    const self = this
    const wrap = (method: string, impl: (params: any) => any) => async (params: any) => {
      self.calls.push({ method, params: JSON.parse(JSON.stringify(params ?? {})), at: Date.now() })
      const index = self.failures.findIndex((f) => f.method === method && (!f.match || f.match(params)))
      if (index >= 0) {
        const entry = self.failures[index]
        if (--entry.times <= 0) self.failures.splice(index, 1)
        throw makeError(entry.failure)
      }
      return impl(params)
    }
    this.internal = {
      grantGuildRole: wrap('grantGuildRole', (p) => {
        const user = this.members.get(String(p.user_id))
        if (!user) throw new Error('用户不在服务器内')
        if (!user.roles?.includes(p.role_id)) user.roles = [...(user.roles ?? []), p.role_id]
        return { user_id: p.user_id, guild_id: p.guild_id, roles: user.roles }
      }),
      revokeGuildRole: wrap('revokeGuildRole', (p) => {
        const user = this.members.get(String(p.user_id))
        if (!user) throw new Error('用户不在服务器内')
        user.roles = (user.roles ?? []).filter((r) => r !== p.role_id)
        return { user_id: p.user_id, guild_id: p.guild_id, roles: user.roles }
      }),
      setGuildUserNickname: wrap('setGuildUserNickname', (p) => {
        const user = this.members.get(String(p.user_id))
        if (!user) throw new Error('用户不在服务器内')
        user.nickname = p.nickname
      }),
      kickoutGuildUser: wrap('kickoutGuildUser', (p) => {
        if (!this.members.delete(String(p.target_id))) throw new Error('用户不在服务器内')
      }),
      getGuildUserList: wrap('getGuildUserList', (p) => {
        const size = this.forcePageSize || p.page_size || 50
        const page = p.page ?? 1
        if (this.failPage === page) throw new Error('服务器繁忙')
        const all = [...this.members.values()]
        const items = all.slice((page - 1) * size, page * size)
        return { items: items.map((u) => ({ ...u })), meta: { page, page_total: Math.max(1, Math.ceil(all.length / size)), page_size: size, total: all.length } } satisfies KookList<KookUser>
      }),
      getGuildRoleList: wrap('getGuildRoleList', (p) => {
        const size = p.page_size || 50
        const page = p.page ?? 1
        const all = [...this.roles.entries()].map(([role_id, r]) => ({ role_id, name: r.name, permissions: r.permissions }))
        return { items: all.slice((page - 1) * size, page * size), meta: { page, page_total: Math.max(1, Math.ceil(all.length / size)), page_size: size, total: all.length } }
      }),
      getGuildView: wrap('getGuildView', (p) => {
        const owner = [...this.members.values()].find((u) => u.is_master)
        return { id: p.guild_id, master_id: this.masterId ?? owner?.id ?? '1999999999' }
      }),
      getUserView: wrap('getUserView', (p) => {
        const user = this.members.get(String(p.user_id))
        if (!user) return { id: p.user_id } // KOOK still answers for a non-member, without guild roles
        // like the real API: the single-user view has no `is_master` (only the member list and the guild view tell who owns the server)
        const { is_master: _ignored, ...view } = user
        return { ...view }
      }),
      createDirectMessage: wrap('createDirectMessage', (p) => {
        if (this.dmBlocked.has(String(p.target_id))) throw new Error('无法发送私信')
        this.direct.push({ userId: String(p.target_id), content: p.content, type: p.type })
        return { msg_id: `m${this.direct.length}` }
      }),
      createMessage: wrap('createMessage', (p) => {
        this.channel.push({ channelId: String(p.target_id), content: p.content, tempUserId: p.temp_target_id, type: p.type })
        return { msg_id: `c${this.channel.length}` }
      }),
    }
  }

  addMember(user: FakeKookUser) {
    this.members.set(user.id, { username: `用户${user.id}`, identify_num: '0001', roles: [], joined_at: 1_700_000_000_000, ...user })
    return this.members.get(user.id)!
  }

  addRole(roleId: number, name: string, permissions = 0) {
    this.roles.set(roleId, { name, permissions })
  }

  /** Fail the next `times` calls of `method` (optionally only those whose params match). */
  fail(method: string, failure: Failure | string, times = 1, match?: (params: any) => boolean) {
    this.failures.push({ method, match, failure: typeof failure === 'string' ? { message: failure } : failure, times })
  }

  calling(method: string) {
    return this.calls.filter((c) => c.method === method)
  }

  /** Calls that change something in KOOK. */
  writes() {
    const names = new Set(['grantGuildRole', 'revokeGuildRole', 'setGuildUserNickname', 'kickoutGuildUser', 'createDirectMessage', 'createMessage'])
    return this.calls.filter((c) => names.has(c.method))
  }

  rolesOf(userId: string): number[] {
    return this.members.get(userId)?.roles ?? []
  }

  /** Direct messages sent to one user, as plain content strings. */
  directTo(userId: string): string[] {
    return this.direct.filter((m) => m.userId === userId).map((m) => m.content)
  }
}

function makeError(failure: Failure): Error {
  if ('status' in failure) {
    const error: any = new Error(`Request failed with status code ${failure.status}`)
    error.response = {
      status: failure.status,
      headers: new Map(failure.resetSeconds === undefined ? [] : [['x-rate-limit-reset', String(failure.resetSeconds)]]),
    }
    return error
  }
  if ('code' in failure) {
    const error: any = new Error(`connect ${failure.code}`)
    error.code = failure.code
    return error
  }
  return new Error(failure.message)
}
