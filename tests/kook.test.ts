import { describe, expect, it } from 'vitest'
import { escapeKmd, FAILURE_TTL_MS, FailureLog, hasAdminPermission, isExplicitRejection, KookClient, KookOfflineError, KookRunner, markAdmins, mentionKmd, sanitizeJoinedAt } from '../src/kook'
import { FakeKook } from './fakes'

const GUILD = '2000000001'

function setup(kook = new FakeKook()) {
  const waits: number[] = []
  let now = 1_000_000
  const runner = new KookRunner({ now: () => now, sleep: async (ms) => { waits.push(ms); now += ms } })
  const client = new KookClient({ getBot: () => kook, runner })
  return { kook, client, waits, runner }
}

describe('kookCall：写操作间隔、429、普通错误', () => {
  it('两次写操作之间至少隔 300ms', async () => {
    const { client, waits, kook } = setup()
    kook.addMember({ id: '1000000001' })
    await client.grantRole(GUILD, '1000000001', '4000000001')
    await client.revokeRole(GUILD, '1000000001', '4000000001')
    expect(waits.some((w) => w >= 299)).toBe(true)
    expect(kook.writes().map((c) => c.method)).toEqual(['grantGuildRole', 'revokeGuildRole'])
  })

  it('429：按 X-Rate-Limit-Reset 的秒数等待后重试，成功', async () => {
    const { client, waits, kook } = setup()
    kook.addMember({ id: '1000000001' })
    kook.fail('grantGuildRole', { status: 429, resetSeconds: 2 }, 1)
    await client.grantRole(GUILD, '1000000001', '4000000001')
    expect(waits).toContain(2000)
    expect(kook.calling('grantGuildRole')).toHaveLength(2)
    expect(kook.rolesOf('1000000001')).toEqual([4000000001])
  })

  it('429 最多重试 3 次，之后抛出', async () => {
    const { client, kook } = setup()
    kook.addMember({ id: '1000000001' })
    kook.fail('grantGuildRole', { status: 429, resetSeconds: 1 }, 10)
    await expect(client.grantRole(GUILD, '1000000001', '4000000001')).rejects.toThrow()
    expect(kook.calling('grantGuildRole')).toHaveLength(4) // 1 try + 3 retries
  })

  it('普通 Error（适配器对 code != 0 只抛 Error(message)）：不重试', async () => {
    const { client, kook } = setup()
    kook.addMember({ id: '1000000001' })
    kook.fail('setGuildUserNickname', '没有权限', 5)
    await expect(client.setNickname(GUILD, '1000000001', 'x')).rejects.toThrow('没有权限')
    expect(kook.calling('setGuildUserNickname')).toHaveLength(1)
  })

  it('身份组 ID 用数字发给 KOOK；踢人用 target_id', async () => {
    const { client, kook } = setup()
    kook.addMember({ id: '1000000001' })
    await client.grantRole(GUILD, '1000000001', '4000000001')
    expect(kook.calling('grantGuildRole')[0].params).toEqual({ guild_id: GUILD, user_id: '1000000001', role_id: 4000000001 })
    await client.kick(GUILD, '1000000001')
    expect(kook.calling('kickoutGuildUser')[0].params).toEqual({ guild_id: GUILD, target_id: '1000000001' })
    expect(kook.members.has('1000000001')).toBe(false)
  })

  it('机器人不在线：抛错', async () => {
    const client = new KookClient({ getBot: () => null })
    await expect(client.kick(GUILD, '1')).rejects.toThrow('不在线')
  })
})

describe('失败去重：(人, 动作, 目标值)', () => {
  it('同一个目标值只报一次，目标值变了才再试', () => {
    const log = new FailureLog()
    expect(log.shouldTry('A', 'nickname', '[IGC] A')).toBe(true)
    expect(log.record('A', 'nickname', '[IGC] A')).toBe(true)
    expect(log.record('A', 'nickname', '[IGC] A')).toBe(false)
    expect(log.shouldTry('A', 'nickname', '[IGC] A')).toBe(false)
    expect(log.shouldTry('A', 'nickname', '[IGC] A2')).toBe(true)
    expect(log.shouldTry('B', 'nickname', '[IGC] A')).toBe(true)
    log.clear('A', 'nickname')
    expect(log.shouldTry('A', 'nickname', '[IGC] A')).toBe(true)
  })

  it('F5 记录 24 小时后过期：过期后可以再试一次，再失败才再报告', () => {
    const log = new FailureLog()
    expect(log.record('A', 'grant:1', 'grant', 1000)).toBe(true)
    expect(log.shouldTry('A', 'grant:1', 'grant', 1000 + FAILURE_TTL_MS - 1)).toBe(false)
    expect(log.shouldTry('A', 'grant:1', 'grant', 1000 + FAILURE_TTL_MS)).toBe(true)
    expect(log.record('A', 'grant:1', 'grant', 1000 + FAILURE_TTL_MS)).toBe(true)
  })

  it('F5 旧格式（只有目标值）的记录当作已过期，重载后试一次', () => {
    const restored = new FailureLog({ 'A|nickname': '[IGC] A' })
    expect(restored.shouldTry('A', 'nickname', '[IGC] A', 5)).toBe(true)
  })

  it('F5 只有 KOOK 明确拒绝（适配器的普通 Error）才算：HTTP 响应、网络错误、超时、掉线都不算', () => {
    expect(isExplicitRejection(new Error('没有权限'))).toBe(true)
    const http: any = new Error('Request failed with status code 500')
    http.response = { status: 500 }
    expect(isExplicitRejection(http)).toBe(false)
    const net: any = new Error('connect ECONNRESET')
    net.code = 'ECONNRESET'
    expect(isExplicitRejection(net)).toBe(false)
    const timeout = new Error('timeout')
    timeout.name = 'TimeoutError'
    expect(isExplicitRejection(timeout)).toBe(false)
    expect(isExplicitRejection(new KookOfflineError())).toBe(false)
    expect(isExplicitRejection('x')).toBe(false)
  })

  it('能存进 kv 再读回来（重载后接着用）', () => {
    const log = new FailureLog()
    log.record('A', 'grant:4000000001', 'yes')
    const restored = new FailureLog(JSON.parse(JSON.stringify(log.toJSON())))
    expect(restored.shouldTry('A', 'grant:4000000001', 'yes')).toBe(false)
  })
})

describe('成员列表 / 身份组 / 单人', () => {
  it('自己翻页：每页 3 个共 8 个，拿全了才算 complete；roles 变成字符串', async () => {
    const { client, kook } = setup()
    kook.forcePageSize = 3
    for (let i = 1; i <= 8; i++) kook.addMember({ id: `100000000${i}`, roles: [4000000001], nickname: `昵称${i}`, is_master: i === 1, bot: i === 8, joined_at: 123 })
    const result = await client.listMembers(GUILD)
    expect(result.complete).toBe(true)
    expect(result.members).toHaveLength(8)
    expect(kook.calling('getGuildUserList').map((c) => c.params.page)).toEqual([1, 2, 3])
    expect(result.members[0]).toMatchObject({ id: '1000000001', roles: ['4000000001'], isMaster: true, nickname: '昵称1', joinedAt: 123 })
    expect(result.members[7].isBot).toBe(true)
  })

  it('第 2 页失败：complete = false，并说明原因', async () => {
    const { client, kook } = setup()
    kook.forcePageSize = 3
    for (let i = 1; i <= 8; i++) kook.addMember({ id: `100000000${i}` })
    kook.failPage = 2
    const result = await client.listMembers(GUILD)
    expect(result.complete).toBe(false)
    expect(result.error).toContain('第 2 页')
    expect(result.members).toHaveLength(3)
  })

  it('读不到昵称：nickname 是 null（当作「不同」）', async () => {
    const { client, kook } = setup()
    kook.addMember({ id: '1000000001' })
    expect((await client.listMembers(GUILD)).members[0].nickname).toBeNull()
  })

  it('身份组列表翻页，管理员位识别', async () => {
    const { client, kook } = setup()
    kook.addRole(1, '管理员', 1)
    kook.addRole(2, '成员', 0b10)
    const roles = await client.listRoles(GUILD)
    expect(roles.map((r) => [r.id, r.isAdmin])).toEqual([['1', true], ['2', false]])
    expect(hasAdminPermission(0b11)).toBe(true)
    const marked = markAdmins([{ id: 'a', username: '', identifyNum: '', nickname: null, roles: ['1'], isMaster: false, isBot: false, isAdmin: false, joinedAt: null }], roles)
    expect(marked[0].isAdmin).toBe(true)
  })

  it('listRoles：缺 meta.page_total 且本页没满 → 按一页处理；缺且满页 → 格式错误，不当成只有一页', async () => {
    const { client, kook } = setup()
    kook.internal.getGuildRoleList = async () => ({ items: [{ role_id: 1, name: 'a', permissions: 0 }] })
    expect((await client.listRoles(GUILD)).map((r) => r.id)).toEqual(['1'])
    kook.internal.getGuildRoleList = async () => ({ items: Array.from({ length: 50 }, (_, i) => ({ role_id: i + 1, name: 'a', permissions: 0 })) })
    await expect(client.listRoles(GUILD)).rejects.toThrow('格式')
    kook.internal.getGuildRoleList = async () => ({ items: 'x' }) as any
    await expect(client.listRoles(GUILD)).rejects.toThrow('格式')
  })

  it('listChannels：分页读全；is_category 布尔和 0 / 1 都认；缺 page_total 的规则和 listRoles 一致', async () => {
    const { client, kook } = setup()
    const cat = kook.addChannel('A 内部', { category: true })
    kook.addChannel('文字', { parentId: cat.id })
    for (let i = 0; i < 60; i++) kook.addChannel(`c${i}`)
    const all = await client.listChannels(GUILD)
    expect(all).toHaveLength(62)
    expect(kook.calling('getChannelList').map((c) => c.params.page)).toEqual([1, 2])
    expect(all.find((c) => c.id === cat.id)).toMatchObject({ name: 'A 内部', isCategory: true, parentId: '' })
    kook.internal.getChannelList = async () => ({ items: [{ id: '5', name: 'x', is_category: 1 }] })
    expect(await client.listChannels(GUILD)).toEqual([{ id: '5', name: 'x', isCategory: true, parentId: '' }])
    kook.internal.getChannelList = async () => ({ items: Array.from({ length: 50 }, (_, i) => ({ id: String(i + 1), name: 'x' })) })
    await expect(client.listChannels(GUILD)).rejects.toThrow('格式')
  })

  it('createChannel：分类用 is_category=1；子频道带 parent_id，语音 type=2', async () => {
    const { client, kook } = setup()
    const cat = await client.createChannel(GUILD, 'A 内部', { category: true })
    const text = await client.createChannel(GUILD, '文字', { parentId: cat.id })
    const voice = await client.createChannel(GUILD, '语音 1', { parentId: cat.id, voice: true })
    expect(kook.calling('createChannel').map((c) => c.params)).toEqual([
      { guild_id: GUILD, name: 'A 内部', is_category: 1 },
      { guild_id: GUILD, name: '文字', type: 1, parent_id: cat.id },
      { guild_id: GUILD, name: '语音 1', type: 2, parent_id: cat.id },
    ])
    expect([cat.isCategory, text.isCategory, voice.isCategory]).toEqual([true, false, false])
  })

  it('setChannelRole：先 create（已存在也当正常）再 update；getChannelRoles 读回', async () => {
    const { client, kook } = setup()
    const ch = kook.addChannel('文字')
    await client.setChannelRole(ch.id, { type: 'role_id', value: '0' }, 0, 2048) // @全体成员 的覆盖本来就有：create 报已存在，继续 update
    expect(kook.calling('createChannelRole')).toHaveLength(1)
    expect(kook.calling('updateChannelRole')).toHaveLength(1)
    await client.setChannelRole(ch.id, { type: 'user_id', value: '1000000009' }, 2048, 0)
    expect(kook.calling('createChannelRole')).toHaveLength(2)
    expect(await client.getChannelRoles(ch.id)).toEqual({
      roles: [{ id: '0', allow: 0, deny: 2048 }],
      users: [{ id: '1000000009', allow: 2048, deny: 0 }],
    })
  })

  it('setChannelRole：update 对不存在的覆盖静默成功（不创建）时，也能设好权限', async () => {
    const { client, kook } = setup()
    kook.silentMissingChannelRoleUpdate = true
    const ch = kook.addChannel('文字')
    await client.setChannelRole(ch.id, { type: 'user_id', value: '1000000009' }, 2048, 0)
    expect((await client.getChannelRoles(ch.id)).users).toEqual([{ id: '1000000009', allow: 2048, deny: 0 }])
  })

  it('setChannelRole：create 报「已存在」时继续 update', async () => {
    const { client, kook } = setup()
    const ch = kook.addChannel('文字')
    kook.fail('createChannelRole', '权限已存在')
    await client.setChannelRole(ch.id, { type: 'role_id', value: '0' }, 0, 2048)
    expect(kook.calling('updateChannelRole')).toHaveLength(1)
    expect((await client.getChannelRoles(ch.id)).roles).toEqual([{ id: '0', allow: 0, deny: 2048 }])
  })

  it('setChannelRole：create 被当成「已存在」吞掉时记一行日志（只记第一次）', async () => {
    const kook = new FakeKook()
    const logs: string[] = []
    const client = new KookClient({ getBot: () => kook, runner: new KookRunner({ now: () => 1, sleep: async () => {} }), log: (m) => logs.push(m) })
    const ch = kook.addChannel('文字')
    await client.setChannelRole(ch.id, { type: 'role_id', value: '0' }, 0, 2048)
    await client.setChannelRole(ch.id, { type: 'role_id', value: '0' }, 0, 2048)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('createChannelRole')
  })

  it('setChannelRole：网络错误不当成「已存在」，不去 update', async () => {
    const { client, kook } = setup()
    const ch = kook.addChannel('文字')
    kook.fail('createChannelRole', { code: 'ECONNRESET' })
    await expect(client.setChannelRole(ch.id, { type: 'role_id', value: '0' }, 0, 2048)).rejects.toThrow()
    expect(kook.calling('updateChannelRole')).toHaveLength(0)
  })

  it('createRole：data 是对象或数组都能读；resetRole 把权限 / hoist / mentionable 设成 0', async () => {
    const { client, kook } = setup()
    const a = await client.createRole(GUILD, '[A]')
    kook.rolesAsArray = true
    const b = await client.createRole(GUILD, '[B]')
    expect([a.name, b.name]).toEqual(['[A]', '[B]'])
    expect(b.permissions).toBe(147643914)
    await client.resetRole(GUILD, b.id)
    expect(kook.calling('updateGuildRole')[0].params).toEqual({ guild_id: GUILD, role_id: Number(b.id), permissions: 0, hoist: 0, mentionable: 0 })
    expect(kook.roles.get(Number(b.id))?.permissions).toBe(0)
  })

  it('F7 getMember：单人查询没有 is_master，isMaster 一律 false；没有 roles 或 joined_at 为 0 / 缺失按「不在服务器」；getMasterId 读 master_id', async () => {
    const { client, kook } = setup()
    kook.addMember({ id: '1000000001', roles: [7], is_master: true })
    kook.addMember({ id: '1000000003', roles: [7], joined_at: 0 })
    kook.addMember({ id: '1000000004', roles: [7], joined_at: undefined })
    kook.addMember({ id: '1000000005', roles: undefined })
    expect((await client.getMember(GUILD, '1000000001'))?.isMaster).toBe(false)
    expect((await client.listMembers(GUILD)).members.find((m) => m.id === '1000000001')?.isMaster).toBe(true)
    expect(await client.getMember(GUILD, '1000000003')).toBeNull()
    expect(await client.getMember(GUILD, '1000000004')).toBeNull()
    expect(await client.getMember(GUILD, '1000000005')).toBeNull() // no roles: never a member with an empty role list
    expect(await client.getMember(GUILD, '1000000099')).toBeNull()
    expect(await client.getMasterId(GUILD)).toBe('1000000001')
    kook.masterId = ''
    expect(await client.getMasterId(GUILD)).toBeNull()
  })

  it('getMember：在服务器里返回身份组；不在返回 null', async () => {
    const { client, kook } = setup()
    kook.addMember({ id: '1000000001', roles: [7] })
    expect((await client.getMember(GUILD, '1000000001'))?.roles).toEqual(['7'])
    expect(await client.getMember(GUILD, '1000000002')).toBeNull()
  })
})

describe('消息', () => {
  it('私聊失败返回 false，不抛错', async () => {
    const { client, kook } = setup()
    kook.dmBlocked.add('1000000001')
    expect(await client.sendDirect('1000000001', 'hi')).toBe(false)
    expect(await client.sendDirect('1000000002', 'hi')).toBe(true)
    expect(kook.direct).toEqual([{ userId: '1000000002', content: 'hi', type: 9 }])
  })

  it('临时消息带 temp_target_id', async () => {
    const { client, kook } = setup()
    expect(await client.sendTemp('3000000001', '1000000001', 'code')).toBe(true)
    expect(kook.calling('createMessage')[0].params).toEqual({ type: 9, target_id: '3000000001', temp_target_id: '1000000001', content: 'code' })
  })
})

describe('KMarkdown', () => {
  it('转义 \\ * ` ~ ( ) [ ] >', () => {
    expect(escapeKmd('a*b`c~d(e)f[g]h>i\\j')).toBe('a\\*b\\`c\\~d\\(e\\)f\\[g\\]h\\>i\\\\j')
    expect(escapeKmd('(met)all(met)')).toBe('\\(met\\)all\\(met\\)')
  })

  it('@ 只接受纯数字 ID', () => {
    expect(mentionKmd('1000000001')).toBe('(met)1000000001(met)')
    expect(mentionKmd('all')).toBe('')
  })
})

describe('joined_at', () => {
  const now = 1_800_000_000_000
  it('毫秒值在窗口内保留；秒级数值、过旧、未来的丢弃', () => {
    expect(sanitizeJoinedAt(now - 1000, now)).toBe(now - 1000)
    expect(sanitizeJoinedAt(Math.floor(now / 1000), now)).toBeNull()
    expect(sanitizeJoinedAt(now - 25 * 3600_000, now)).toBeNull()
    expect(sanitizeJoinedAt(now + 10 * 60_000, now)).toBeNull()
    expect(sanitizeJoinedAt('x', now)).toBeNull()
  })
})
