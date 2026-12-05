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

export interface FakeChannel {
  id: string
  name: string
  is_category: boolean
  parent_id: string
  type: number
  /** role id -> overwrite; role '0' (@全体成员) exists from the start, like in KOOK. */
  roles: Map<string, { allow: number; deny: number }>
  users: Map<string, { allow: number; deny: number }>
}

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
  /** Changes only what the single-user view (`getUserView`, the live look right before a kick) returns; `undefined` removes a field. */
  viewPatch = new Map<string, Partial<FakeKookUser>>()
  /** Fail the user-list request for this page (1-based) once or always. */
  failPage: number | null = null
  /** Next id `createGuildRole` hands out. */
  nextRoleId = 6000000001
  /** What a new role gets as `permissions` (the example in KOOK's docs for guild-role/create is not 0). */
  newRolePermissions = 147643914
  /** Answer `createGuildRole` / `updateGuildRole` with `[role]` (the shape of the docs' examples) instead of `role`. */
  rolesAsArray = false
  /** Leave `meta.page_total` out of the role and channel lists (some answers have no page count). */
  omitPageTotal = false
  /** Channels and categories (id -> channel); `createChannel` adds to it, tests may also add by hand. */
  channels = new Map<string, FakeChannel>()
  nextChannelId = 7000000001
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
        const meta: any = { page, page_total: Math.max(1, Math.ceil(all.length / size)), page_size: size, total: all.length }
        if (this.omitPageTotal) delete meta.page_total
        return { items: all.slice((page - 1) * size, page * size), meta }
      }),
      getChannelList: wrap('getChannelList', (p) => {
        const size = p.page_size || 50
        const page = p.page ?? 1
        const all = [...this.channels.values()]
        const meta: any = { page, page_total: Math.max(1, Math.ceil(all.length / size)), page_size: size, total: all.length }
        if (this.omitPageTotal) delete meta.page_total
        return { items: all.slice((page - 1) * size, page * size).map(({ roles: _r, users: _u, ...c }) => c), meta }
      }),
      createChannel: wrap('createChannel', (p) => {
        const channel = this.addChannel(p.name, { category: p.is_category === 1, parentId: p.parent_id, type: p.type })
        return { id: channel.id, name: channel.name, is_category: channel.is_category, parent_id: channel.parent_id, type: channel.type }
      }),
      getChannelRoleIndex: wrap('getChannelRoleIndex', (p) => {
        const channel = this.channels.get(String(p.channel_id))
        if (!channel) throw new Error('频道不存在')
        return {
          permission_overwrites: [...channel.roles].map(([role_id, v]) => ({ role_id: Number(role_id), ...v })),
          permission_users: [...channel.users].map(([id, v]) => ({ user: { id }, ...v })),
          permission_sync: 0,
        }
      }),
      createChannelRole: wrap('createChannelRole', (p) => {
        const channel = this.channels.get(String(p.channel_id))
        if (!channel) throw new Error('频道不存在')
        const table = p.type === 'role_id' ? channel.roles : channel.users
        if (table.has(String(p.value))) throw new Error('权限已存在')
        table.set(String(p.value), { allow: 0, deny: 0 })
        return {}
      }),
      updateChannelRole: wrap('updateChannelRole', (p) => {
        const channel = this.channels.get(String(p.channel_id))
        if (!channel) throw new Error('频道不存在')
        const entry = (p.type === 'role_id' ? channel.roles : channel.users).get(String(p.value))
        if (!entry) {
          if (this.silentMissingChannelRoleUpdate) return {}
          throw new Error('权限不存在')
        }
        if (!this.ignoreChannelRoleUpdates) {
          entry.allow = p.allow ?? entry.allow
          entry.deny = p.deny ?? entry.deny
        }
        return {}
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
        return { ...view, ...this.viewPatch.get(String(p.user_id)) }
      }),
      createGuildRole: wrap('createGuildRole', (p) => {
        const roleId = this.nextRoleId++
        this.roles.set(roleId, { name: p.name ?? '新角色', permissions: this.newRolePermissions })
        // the real API answers with the new role object (`role_id` is a number)
        const role = { role_id: roleId, name: p.name ?? '新角色', color: 0, position: 5, hoist: 0, mentionable: 0, permissions: this.newRolePermissions }
        return this.rolesAsArray ? [role] : role
      }),
      updateGuildRole: wrap('updateGuildRole', (p) => {
        const role = this.roles.get(Number(p.role_id))
        if (!role) throw new Error('身份组不存在')
        if (p.permissions !== undefined) role.permissions = p.permissions
        if (p.name !== undefined) role.name = p.name
        const answer = { role_id: Number(p.role_id), name: role.name, color: 0, position: 5, hoist: 0, mentionable: 0, permissions: role.permissions }
        return this.rolesAsArray ? [answer] : answer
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

  /** `updateChannelRole` answers fine but changes nothing (to test the read-back check). */
  ignoreChannelRoleUpdates = false
  /** `updateChannelRole` on an overwrite that does not exist answers fine and creates nothing (what KOOK does is not known). */
  silentMissingChannelRoleUpdate = false

  addChannel(name: string, options: { category?: boolean; parentId?: string; type?: number } = {}): FakeChannel {
    const id = String(this.nextChannelId++)
    const channel: FakeChannel = {
      id, name, is_category: !!options.category, parent_id: options.parentId ?? '', type: options.type ?? 1,
      roles: new Map([['0', { allow: 0, deny: 0 }]]), users: new Map(),
    }
    this.channels.set(id, channel)
    return channel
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
    const names = new Set(['grantGuildRole', 'revokeGuildRole', 'setGuildUserNickname', 'kickoutGuildUser', 'createGuildRole', 'updateGuildRole', 'createChannel', 'createChannelRole', 'updateChannelRole', 'createDirectMessage', 'createMessage'])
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
