// 0.3.0: corp roles (军团身份组). One KOOK role per corp ticker taken from the AA name card of members judged `allow`.
// Pure helpers first, then Guard + FakeKook + FakeAA (patrol / events).

import { afterEach, describe, expect, it } from 'vitest'
import type { Config } from '../src/config'
import { validateConfig } from '../src/config'
import { CorpChannelEntry, parseTicker, planCorpChannels, renderCorpRoleName } from '../src/corp'
import { emptyStats, Guard } from '../src/guard'
import { KookRunner } from '../src/kook'
import { extendModels, kvKeys, Store } from '../src/store'
import { createFakeEnv, FakeEnv, IDS, makeConfig, TEST } from './fakes'

const U = (n: number) => String(1000000000 + n)
const Q = (n: number) => String(10000 + n)
const ROLE = { member: Number(TEST.memberRole), a: Number(TEST.roleA) }
/** Roles that already exist in KOOK before the plugin runs. */
const OLD = { krs: 5500000001, urex: 5500000002, manual: 5500000009 }
const CARD = { krs: '[KR.S] ggbomb - 小七', urex: '[UREX] Uncle Kinnara - 老K', idad: '[ID-AD] Eli-yilifaer' }

let env: FakeEnv
let store: Store
let guard: Guard
let config: Config

async function setup(patch: Partial<Config> = {}) {
  env = await createFakeEnv()
  extendModels(env.app)
  store = new Store(env.app, () => env.clock.now)
  env.aa.addGroup(TEST.memberGroup, 'fixed')
  env.aa.addGroup(TEST.groupA, 'role')
  env.aa.addGroup(TEST.groupB, 'role')
  config = makeConfig(env.aa.baseUrl, { mode: 'sync', corpRoles: true, aaPerMinute: 120, reportTo: `onebot:${TEST.reportGroup}`, ...patch })
  guard = new Guard(env.app, config, {
    now: () => env.clock.now,
    timers: false,
    runner: new KookRunner({ minWriteGapMs: 0, sleep: async () => {} }),
    aaRetryDelays: [],
  })
  guard.install()
  await guard.ready
  env.kook.addRole(ROLE.member, '成员') // the real role list always holds the member role
}

afterEach(async () => {
  guard?.dispose()
  await env?.stop()
  guard = undefined as any
  env = undefined as any
})

/** A linked member whose AA judgement is `allow` with this card (null card = AA gave none). */
async function person(n: number, card: string | null, roles: number[] = []) {
  env.kook.addMember({ id: U(n), roles })
  await store.setLink(U(n), Q(n), env.clock.now)
  const rec = await store.ensureMember(IDS.guild, U(n), env.clock.now)
  await store.saveMembers([{ ...rec, everLinked: true }])
  env.aa.allow(TEST.memberGroup, Q(n), card)
}

const rolesOf = (n: number) => env.kook.rolesOf(U(n))
const mapping = async () => (await store.getKv<Record<string, string>>(kvKeys.corpRoles(IDS.guild))) ?? {}
const created = () => env.kook.calling('createGuildRole')
const advance = (ms: number) => { env.clock.now += ms }
async function reports() {
  await guard.notifier.flush()
  return guard.notifier.history.join('\n')
}

// ---------------------------------------------------------------- pure

describe('parseTicker', () => {
  it('取名片开头方括号里的军团简称', () => {
    expect(parseTicker(CARD.krs)).toBe('KR.S')
    expect(parseTicker(CARD.urex)).toBe('UREX')
    expect(parseTicker(CARD.idad)).toBe('ID-AD')
    expect(parseTicker('  [ UREX ] 名字')).toBe('UREX')
  })

  it('解析不到：没有方括号、不在开头、空括号、太长、嵌套、没有名片', () => {
    expect(parseTicker('ggbomb - 小七')).toBeNull()
    expect(parseTicker('名字 [UREX]')).toBeNull()
    expect(parseTicker('[] 名字')).toBeNull()
    expect(parseTicker('[   ] 名字')).toBeNull()
    expect(parseTicker('[12345678901234567] 名字')).toBeNull()
    expect(parseTicker('[[A]] 名字')).toBeNull()
    expect(parseTicker(null)).toBeNull()
    expect(parseTicker('')).toBeNull()
  })

  it('括号里有换行 / 制表符：解析不到', () => {
    expect(parseTicker('[A\nB] x')).toBeNull()
    expect(parseTicker('[A\tB] x')).toBeNull()
  })

  it('renderCorpRoleName：替换 {ticker}', () => {
    expect(renderCorpRoleName('[{ticker}]', 'KR.S')).toBe('[KR.S]')
    expect(renderCorpRoleName('军团 {ticker}', 'UREX')).toBe('军团 UREX')
  })
})

describe('配置核对', () => {
  it('corpRoles 默认关，corpRoleName 默认 [{ticker}]', () => {
    const c = makeConfig('https://auth.example.com')
    expect(c.corpRoles).toBe(false)
    expect(c.corpRoleName).toBe('[{ticker}]')
  })

  it('corpRoles 打开且名字模板里没有 {ticker} → 致命错误（所有军团会撞同一个身份组）', () => {
    const bad = makeConfig('https://auth.example.com', { corpRoles: true, corpRoleName: '军团' })
    expect(validateConfig(bad).filter((p) => p.fatal).map((p) => p.key)).toEqual(['corpRoleName'])
    const fine = makeConfig('https://auth.example.com', { corpRoles: true })
    expect(validateConfig(fine)).toEqual([])
  })

  it('corpRoles 关着时不检查名字模板', () => {
    expect(validateConfig(makeConfig('https://auth.example.com', { corpRoles: false, corpRoleName: '军团' }))).toEqual([])
  })
})

// ---------------------------------------------------------------- guard

describe('军团身份组：发放', () => {
  it('首次遇到简称：自动建身份组（名字 [KR.S]）、记进映射、发给他；巡检汇总有「给 1 / 收 0 / 新建 1」', async () => {
    await setup()
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(created()).toHaveLength(1)
    expect(created()[0].params).toEqual({ guild_id: IDS.guild, name: '[KR.S]' })
    const map = await mapping()
    expect(Object.keys(map)).toEqual(['KR.S'])
    expect(rolesOf(1)).toContain(Number(map['KR.S']))
    expect(rolesOf(1)).toContain(ROLE.member)
    expect(text).toContain('军团身份组：给 1 / 收 0 / 新建 1')
    // a second patrol: nothing more to do
    const again = await guard.patrol()
    expect(created()).toHaveLength(1)
    expect(again).toContain('军团身份组：给 0 / 收 0 / 新建 0')
  })

  it('corpRoleName 自定义只影响新建的名字', async () => {
    await setup({ corpRoleName: '军团-{ticker}' })
    await person(1, CARD.urex)
    await guard.patrol()
    expect(created()[0].params.name).toBe('军团-UREX')
  })

  it('同一军团的第二个人：用已有映射，不再新建', async () => {
    await setup()
    await person(1, CARD.krs)
    await person(2, '[KR.S] 另一个人')
    await guard.patrol()
    expect(created()).toHaveLength(1)
    const id = Number((await mapping())['KR.S'])
    expect(rolesOf(1)).toContain(id)
    expect(rolesOf(2)).toContain(id)
  })

  it('服务器里已有名字恰好等于 [KR.S] 的身份组：认领（记进映射），不新建', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    await person(1, CARD.krs)
    await guard.patrol()
    expect(created()).toHaveLength(0)
    expect(await mapping()).toEqual({ 'KR.S': String(OLD.krs) })
    expect(rolesOf(1)).toContain(OLD.krs)
  })

  it('已有同名身份组带管理员权限：不认领（会把管理员发给全军团），不建，报警', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]', 1)
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(created()).toHaveLength(0)
    expect(await mapping()).toEqual({})
    expect(rolesOf(1)).not.toContain(OLD.krs)
    expect(text).toContain('管理员权限')
  })

  it('已有同名身份组就是「成员」身份组：不认领', async () => {
    await setup({ corpRoleName: '{ticker}' })
    env.kook.addRole(ROLE.member, 'MEMBER')
    await person(1, '[MEMBER] 名字')
    await guard.patrol()
    expect(created()).toHaveLength(1) // a fresh role is made instead, the managed one is never claimed
    expect((await mapping()).MEMBER).not.toBe(String(ROLE.member))
  })

  it('换军团：摘掉旧军团身份组、挂上新的；其他身份组不动', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    env.kook.addRole(OLD.urex, '[UREX]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs), UREX: String(OLD.urex) })
    await person(1, CARD.urex, [OLD.krs, 9999999])
    await guard.patrol()
    expect(rolesOf(1)).toContain(OLD.urex)
    expect(rolesOf(1)).not.toContain(OLD.krs)
    expect(rolesOf(1)).toContain(9999999)
    expect(created()).toHaveLength(0)
  })

  it('只动映射里的身份组：名字长得像军团、但不在映射里的身份组，不收也不发', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    env.kook.addRole(OLD.manual, '[OTHER]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    await person(1, CARD.idad, [OLD.krs, OLD.manual])
    await guard.patrol()
    expect(rolesOf(1)).toContain(OLD.manual)
    expect(rolesOf(1)).not.toContain(OLD.krs)
    expect(env.kook.calling('revokeGuildRole').map((c) => c.params.role_id)).toEqual([OLD.krs])
  })
})

describe('军团身份组：判定', () => {
  async function withRoles() {
    env.kook.addRole(OLD.krs, '[KR.S]')
    env.kook.addRole(OLD.urex, '[UREX]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs), UREX: String(OLD.urex) })
  }

  it('成员 deny：收回映射里所有军团身份组（其他身份组不动）', async () => {
    await setup()
    await withRoles()
    await person(1, null, [ROLE.member, OLD.krs, OLD.urex, 9999999])
    env.aa.deny(TEST.memberGroup, Q(1), 'NO_ACCESS')
    const text = await guard.patrol()
    expect(rolesOf(1)).toEqual([9999999])
    expect(text).toContain('军团身份组：给 0 / 收 2 / 新建 0')
  })

  it('AA 返回 review：军团身份组不动', async () => {
    await setup()
    await withRoles()
    await person(1, null, [ROLE.member, OLD.krs])
    env.aa.review(TEST.memberGroup, Q(1))
    await guard.patrol()
    expect(rolesOf(1)).toContain(OLD.krs)
    expect(env.kook.calling('revokeGuildRole')).toHaveLength(0)
    expect(created()).toHaveLength(0)
  })

  it('合格但名片解析不到简称：军团身份组不动（不发、不收、不建）', async () => {
    await setup()
    await withRoles()
    await person(1, 'ggbomb - 小七', [OLD.krs])
    await person(2, null)
    await guard.patrol()
    expect(rolesOf(1)).toContain(OLD.krs)
    expect(rolesOf(2)).not.toContain(OLD.krs)
    expect(created()).toHaveLength(0)
    expect(env.kook.calling('revokeGuildRole').filter((c) => [OLD.krs, OLD.urex].includes(c.params.role_id))).toHaveLength(0)
  })

  it('没有关联的人：军团身份组不动', async () => {
    await setup()
    await withRoles()
    env.kook.addMember({ id: U(1), roles: [OLD.krs] })
    await guard.patrol()
    expect(rolesOf(1)).toContain(OLD.krs)
  })

  it('映射里的身份组被所有者在 KOOK 删掉：巡检时从映射移除，下次需要时重建', async () => {
    await setup()
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': '5999999999', UREX: String(OLD.urex) })
    env.kook.addRole(OLD.urex, '[UREX]')
    await person(1, CARD.krs)
    await guard.patrol()
    const map = await mapping()
    expect(map.UREX).toBe(String(OLD.urex))
    expect(map['KR.S']).not.toBe('5999999999')
    expect(created()).toHaveLength(1)
    expect(rolesOf(1)).toContain(Number(map['KR.S']))
  })

  it('映射里的身份组被删，当时没有人需要它：只是从映射移除，不建', async () => {
    await setup()
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': '5999999999' })
    await person(1, CARD.urex)
    await guard.patrol()
    expect(Object.keys(await mapping())).toEqual(['UREX'])
    expect(created()).toHaveLength(1)
    expect(created()[0].params.name).toBe('[UREX]')
  })
})

describe('军团身份组：模式与开关', () => {
  it('report 模式：不建、不发，只在报告里说将建哪个、将给 / 收几个', async () => {
    await setup({ mode: 'report' })
    env.kook.addRole(OLD.urex, '[UREX]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { UREX: String(OLD.urex) })
    await person(1, CARD.krs)
    await person(2, CARD.krs)
    await person(3, CARD.idad)
    await person(4, '无简称', [])
    env.kook.addMember({ id: U(5), roles: [OLD.urex] })
    await person(6, CARD.krs, [OLD.urex])
    const text = await guard.patrol()
    expect(env.kook.writes()).toHaveLength(0)
    expect(created()).toHaveLength(0)
    expect(await mapping()).toEqual({ UREX: String(OLD.urex) })
    expect(text).toContain('将建身份组 [KR.S]、[ID-AD]')
    expect(text).toContain('军团身份组：将给 4 / 将收 1 / 将建 2')
  })

  it('corpRoles = false：完全不动（不读不建不发不收），汇总里也没有军团那一项', async () => {
    await setup({ corpRoles: false })
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    await person(1, CARD.urex, [OLD.krs])
    await person(2, CARD.krs)
    const text = await guard.patrol()
    expect(created()).toHaveLength(0)
    expect(rolesOf(1)).toContain(OLD.krs)
    expect(rolesOf(2)).not.toContain(OLD.krs)
    expect(text).not.toContain('军团')
    expect(env.kook.calling('revokeGuildRole').filter((c) => c.params.role_id === OLD.krs)).toHaveLength(0)
  })
})

describe('军团身份组：限额与并发', () => {
  it('每轮最多新建 10 个：超出的留到下一轮，报告里说', async () => {
    await setup()
    for (let i = 1; i <= 12; i++) await person(i, `[T${String(i).padStart(2, '0')}] 名字${i}`)
    const first = await guard.patrol()
    expect(created()).toHaveLength(10)
    expect(Object.keys(await mapping())).toHaveLength(10)
    expect(first).toContain('新建 10')
    expect(first).toContain('还有 2 个军团身份组留到下一轮')
    expect([...Array(12).keys()].filter((i) => rolesOf(i + 1).some((id) => id >= 6000000001))).toHaveLength(10)
    const second = await guard.patrol()
    expect(created()).toHaveLength(12)
    expect(second).toContain('新建 2')
    expect([...Array(12).keys()].filter((i) => rolesOf(i + 1).some((id) => id >= 6000000001))).toHaveLength(12)
  })

  it('同一时间同一简称只建一次：两批同时来', async () => {
    await setup()
    await person(1, CARD.krs)
    await person(2, CARD.krs)
    await Promise.all([guard.tick({ extraIds: [U(1)] }), guard.tick({ extraIds: [U(2)] })])
    expect(created()).toHaveLength(1)
    const id = Number((await mapping())['KR.S'])
    expect(rolesOf(1)).toContain(id)
    expect(rolesOf(2)).toContain(id)
  })

  it('进程内锁：同时要建同一个简称，只调用一次 KOOK', async () => {
    await setup()
    const stats = emptyStats()
    const ensure = (guard as any).ensureCorpRole.bind(guard) as (ticker: string, stats: unknown) => Promise<string | null>
    const [a, b, c] = await Promise.all([ensure('KR.S', stats), ensure('KR.S', stats), ensure('KR.S', stats)])
    expect(created()).toHaveLength(1)
    expect(a).not.toBeNull()
    expect([b, c]).toEqual([a, a])
  })

  it('服务器里身份组已有 95 个：不建，报警；其他事照常', async () => {
    await setup()
    for (let i = env.kook.roles.size; i < 95; i++) env.kook.addRole(7000000000 + i, `其他${i}`)
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(created()).toHaveLength(0)
    expect(rolesOf(1)).toContain(ROLE.member)
    expect(text).toContain('95')
    expect(await reports()).toContain('身份组已有 95 个')
  })

  it('建身份组被 KOOK 拒绝：记一次、报告里有，下一轮（24 小时内）不重试，其他事照常', async () => {
    await setup()
    env.kook.fail('createGuildRole', 'no permission', 5)
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(created()).toHaveLength(1)
    expect(text).toContain('[KR.S]')
    expect(rolesOf(1)).toContain(ROLE.member)
    await guard.patrol()
    expect(created()).toHaveLength(1)
  })
})

describe('军团身份组：防止名片格式变化时大面积误动', () => {
  it('一次巡检里解析不到简称的合格成员超过一半：军团身份组整体不动并报警', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    for (let i = 1; i <= 5; i++) await person(i, `[UREX] 名字${i}`, [OLD.krs])
    for (let i = 6; i <= 12; i++) await person(i, `名字${i}（新格式）`, [OLD.krs])
    const text = await guard.patrol()
    expect(created()).toHaveLength(0)
    for (let i = 1; i <= 12; i++) expect(rolesOf(i)).toContain(OLD.krs)
    expect(text).toContain('AA 名片格式可能变了')
    expect(await reports()).toContain('AA 名片格式可能变了')
    expect(env.kook.calling('revokeGuildRole')).toHaveLength(0)
  })

  it('合格成员很少（不到 10 个）时不套用这条：个别人没写简称是正常的', async () => {
    await setup()
    await person(1, '没有简称')
    await person(2, CARD.krs)
    const text = await guard.patrol()
    expect(created()).toHaveLength(1)
    expect(text).not.toContain('名片格式')
  })

  it('一次运行要收回的军团身份组超过熔断阈值：本轮不收（也不发），报警', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    for (let i = 0; i < 26; i++) env.kook.addMember({ id: U(5000 + i), bot: true })
    for (let i = 1; i <= 4; i++) {
      await person(i, null, [OLD.krs])
      env.aa.deny(TEST.memberGroup, Q(i), 'NO_ACCESS')
    }
    // 30 members -> threshold 3; four people would lose the corp role
    const text = await guard.patrol()
    for (let i = 1; i <= 4; i++) expect(rolesOf(i)).toContain(OLD.krs)
    expect(text).toContain('军团身份组')
    expect(await reports()).toContain('军团身份组收回')
  })
})

describe('军团身份组：显示', () => {
  it('kookaa.status 显示已映射的军团身份组数量', async () => {
    await setup()
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs), UREX: String(OLD.urex) })
    expect(await guard.statusReport()).toContain('军团身份组：已映射 2 个')
  })

  it('corpRoles 关着时 status 里没有军团那一行', async () => {
    await setup({ corpRoles: false })
    expect(await guard.statusReport()).not.toContain('军团身份组')
  })

  it('kookaa.check 显示这个人的军团简称和军团身份组', async () => {
    await setup()
    await person(1, CARD.krs)
    await guard.patrol()
    const text = await guard.inspect({ kind: 'kook', id: U(1) }, { full: true })
    expect(text).toContain('军团简称：KR.S')
    expect(text).toContain('军团身份组：[KR.S]（已持有）')
    env.kook.members.get(U(1))!.roles = []
    expect(await guard.inspect({ kind: 'kook', id: U(1) })).toContain('军团身份组：[KR.S]（未持有）')
  })

  it('check：名片解析不到简称时说「没解析到」', async () => {
    await setup()
    await person(1, 'ggbomb')
    expect(await guard.inspect({ kind: 'kook', id: U(1) })).toContain('军团简称：没解析到')
  })
})

describe('军团身份组：事件路径', () => {
  it('AA 改了名片（换军团）后，一次事件重判就能换身份组', async () => {
    await setup()
    await person(1, CARD.krs)
    await guard.patrol()
    const old = Number((await mapping())['KR.S'])
    env.aa.allow(TEST.memberGroup, Q(1), CARD.urex)
    advance(11 * 60_000)
    await guard.tick({ extraIds: [U(1)] })
    const map = await mapping()
    expect(rolesOf(1)).toContain(Number(map.UREX))
    expect(rolesOf(1)).not.toContain(old)
  })
})

// ---------------------------------------------------------------- after review

describe('审查加固：新建身份组的权限', () => {
  it('新建后立刻把权限设成 0（KOOK 默认权限不是 0），确认读回是 0 才记映射、才发放', async () => {
    await setup()
    await person(1, CARD.krs)
    await guard.patrol()
    const updates = env.kook.calling('updateGuildRole')
    expect(updates).toHaveLength(1)
    expect(updates[0].params).toMatchObject({ guild_id: IDS.guild, permissions: 0, hoist: 0, mentionable: 0 })
    const id = Number((await mapping())['KR.S'])
    expect(env.kook.roles.get(id)?.permissions).toBe(0)
    expect(rolesOf(1)).toContain(id)
    // the grant comes after the permission reset
    const order = env.kook.calls.map((c) => c.method)
    expect(order.indexOf('updateGuildRole')).toBeLessThan(order.indexOf('grantGuildRole', order.indexOf('createGuildRole')))
  })

  it('权限没设成功：不记映射、不发放、报警', async () => {
    await setup()
    env.kook.fail('updateGuildRole', 'no permission', 5)
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(await mapping()).toEqual({})
    expect(env.kook.calling('grantGuildRole').filter((c) => c.params.role_id >= 6000000001)).toHaveLength(0)
    expect(text).toContain('权限')
    expect(rolesOf(1)).toContain(ROLE.member)
  })

  it('update 看似成功但读回权限不是 0：不发放、报警', async () => {
    await setup()
    const real = env.kook.internal.updateGuildRole
    env.kook.internal.updateGuildRole = async (p) => { const r = await real(p); env.kook.roles.get(Number(p.role_id))!.permissions = 8; return r }
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(await mapping()).toEqual({})
    expect(text).toContain('权限')
    expect(env.kook.calling('grantGuildRole').filter((c) => c.params.role_id >= 6000000001)).toHaveLength(0)
  })

  it('KOOK 的 create / update 把 role 放在数组里返回也能读', async () => {
    await setup()
    env.kook.rolesAsArray = true
    await person(1, CARD.krs)
    await guard.patrol()
    const id = Number((await mapping())['KR.S'])
    expect(id).toBeGreaterThan(0)
    expect(rolesOf(1)).toContain(id)
  })

  it('同名身份组有任何权限（哪怕不是管理员）：不认领、不新建、报警；权限为 0 才认领', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]', 32)
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(created()).toHaveLength(0)
    expect(await mapping()).toEqual({})
    expect(rolesOf(1)).not.toContain(OLD.krs)
    expect(text).toContain('同名身份组有权限')
  })

  it('已映射的身份组后来被开了管理类权限：这一轮不发不收，报警；映射保留', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]', 32)
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    await person(1, CARD.krs)
    await person(2, CARD.urex, [OLD.krs])
    const text = await guard.patrol()
    expect(rolesOf(1)).not.toContain(OLD.krs)
    expect(rolesOf(2)).toContain(OLD.krs)
    expect(env.kook.calling('grantGuildRole').filter((c) => c.params.role_id === OLD.krs)).toHaveLength(0)
    expect(text).toContain('权限')
    expect(await mapping()).toMatchObject({ 'KR.S': String(OLD.krs) })
  })

  it('已映射的身份组后来被填进 memberRoleId / roleMap / whitelistRoles：军团逻辑不碰它', async () => {
    await setup()
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(ROLE.a) })
    await person(1, null, [ROLE.member, ROLE.a])
    env.aa.deny(TEST.memberGroup, Q(1), 'NO_ACCESS')
    const text = await guard.patrol()
    expect(text).toContain('军团身份组：给 0 / 收 0 / 新建 0') // the roleMap role itself is the main plan's business
  })
})

describe('审查加固：映射清理与重复新建', () => {
  it('巡检里读到的身份组列表漏了刚建的映射：再读一次确认，不误删映射、不重复新建', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    await person(1, CARD.krs)
    const real = env.kook.internal.getGuildRoleList
    let first = true
    env.kook.internal.getGuildRoleList = async (p) => {
      const list = await real(p)
      if (!first) return list
      first = false
      return { ...list, items: list.items.filter((r) => r.role_id !== OLD.krs) }
    }
    await guard.patrol()
    expect(await mapping()).toEqual({ 'KR.S': String(OLD.krs) })
    expect(created()).toHaveLength(0)
    expect(rolesOf(1)).toContain(OLD.krs)
  })

  it('一次有一大批映射身份组「消失」：不清理映射、不新建重复的，报警', async () => {
    await setup()
    const map: Record<string, string> = {}
    for (let i = 1; i <= 5; i++) map[`T${i}`] = String(5700000000 + i)
    await store.setKv(kvKeys.corpRoles(IDS.guild), map)
    await person(1, '[T1] 名字')
    const text = await guard.patrol()
    expect(await mapping()).toEqual(map)
    expect(created()).toHaveLength(0)
    expect(text).toContain('身份组列表')
  })

  it('身份组列表里没有「成员」身份组（列表可能不全）：不清理映射', async () => {
    await setup()
    env.kook.roles.delete(ROLE.member)
    env.kook.addRole(OLD.urex, '[UREX]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': '5999999999', UREX: String(OLD.urex) })
    await person(1, CARD.urex)
    await guard.patrol()
    expect(await mapping()).toMatchObject({ 'KR.S': '5999999999' })
  })

  it('新建前强制重读身份组列表：缓存里没有、5 分钟内手建的同名身份组被认领，不重复新建', async () => {
    await setup()
    await person(1, CARD.krs)
    await guard.patrol() // fills the role cache
    await person(2, CARD.urex)
    env.kook.addRole(OLD.urex, '[UREX]') // made by hand after the cache was read
    advance(60_000)
    await guard.tick({ extraIds: [U(2)] })
    expect(created()).toHaveLength(1) // only KR.S from the patrol
    expect((await mapping()).UREX).toBe(String(OLD.urex))
  })

  it('同时要建两个不同简称、身份组数在上限边缘：排队建，只建一个', async () => {
    await setup()
    // the fake already holds a few roles
    for (let i = env.kook.roles.size; i < 94; i++) env.kook.addRole(7100000000 + i, `补${i}`)
    const stats = emptyStats()
    const ensure = (guard as any).ensureCorpRole.bind(guard) as (ticker: string, stats: unknown, source: string) => Promise<string | null>
    const [a, b] = await Promise.all([ensure('AA', stats, 'patrol'), ensure('BB', stats, 'patrol')])
    expect(created()).toHaveLength(1)
    expect([a, b].filter((x) => x !== null)).toHaveLength(1)
  })

  it('大小写不同的简称是同一个军团：一个身份组', async () => {
    await setup()
    await person(1, '[kr.s] a')
    await person(2, '[KR.S] b')
    await guard.patrol()
    expect(created()).toHaveLength(1)
    expect(Object.keys(await mapping())).toEqual(['KR.S'])
  })
})

describe('审查加固：判定边界', () => {
  it('AA 无法判断的人太多、整轮搁置：军团身份组零写入', async () => {
    await setup({ breakerCount: 1 })
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    for (let i = 1; i <= 3; i++) { await person(i, null, [OLD.krs]); env.aa.review(TEST.memberGroup, Q(i)) }
    await person(4, CARD.urex)
    await person(5, null, [OLD.krs])
    env.aa.deny(TEST.memberGroup, Q(5), 'NO_ACCESS')
    await guard.patrol()
    expect(created()).toHaveLength(0)
    expect(env.kook.calling('revokeGuildRole')).toHaveLength(0)
    expect(env.kook.calling('grantGuildRole')).toHaveLength(0)
  })

  it('换军团时新身份组被延后（每轮上限）：旧身份组先不收，下一轮一次摘旧挂新', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    for (let i = 1; i <= 10; i++) await person(i, `[T${String(i).padStart(2, '0')}] 名字${i}`)
    await person(11, '[UREX] 换军团的人', [OLD.krs])
    await guard.patrol()
    expect(created()).toHaveLength(10)
    expect(rolesOf(11)).toContain(OLD.krs)
    await guard.patrol()
    expect(rolesOf(11)).not.toContain(OLD.krs)
    expect(rolesOf(11)).toContain(Number((await mapping()).UREX))
  })

  it('解绑（没有关联）并且「成员」被收回：军团身份组一起收回', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    env.kook.addMember({ id: U(1), roles: [ROLE.member, OLD.krs, 9999999] })
    const rec = await store.ensureMember(IDS.guild, U(1), env.clock.now)
    await store.saveMembers([{ ...rec, everLinked: true }])
    await guard.patrol()
    expect(rolesOf(1)).toEqual([9999999])
  })

  it('没有关联、也没有「成员」身份组的人：军团身份组不动', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    env.kook.addMember({ id: U(1), roles: [OLD.krs] })
    await guard.patrol()
    expect(rolesOf(1)).toContain(OLD.krs)
  })
})

describe('审查加固：事件路径与 report', () => {
  it('事件 / tick 路径 24 小时内最多新建 10 个军团身份组，多的留给巡检', async () => {
    await setup()
    for (let i = 1; i <= 11; i++) await person(i, `[T${String(i).padStart(2, '0')}] 名字${i}`)
    await guard.tick({ extraIds: [U(1), U(2), U(3), U(4), U(5), U(6)] })
    expect(created()).toHaveLength(6)
    advance(11 * 60_000)
    await guard.tick({ extraIds: [U(7), U(8), U(9), U(10), U(11)] })
    expect(created()).toHaveLength(10)
    await guard.patrol()
    expect(created()).toHaveLength(11)
  })

  it('report：已有 94 个身份组、要建 5 个 → 只说将建 1 个，其余因上限不建', async () => {
    await setup({ mode: 'report' })
    for (let i = env.kook.roles.size; i < 94; i++) env.kook.addRole(7000000000 + i, `其他${i}`)
    for (let i = 1; i <= 5; i++) await person(i, `[T${i}] 名字${i}`)
    const text = await guard.patrol()
    expect(text).toContain('将建身份组 [T1]')
    expect(text).not.toContain('[T2]')
    expect(text).toContain('军团身份组：将给 5 / 将收 0 / 将建 1')
    expect(text).toContain('上限')
  })

  it('report：有同名身份组可以认领 → 说「将沿用」和现有持有人数、会被收回的人数', async () => {
    await setup({ mode: 'report' })
    env.kook.addRole(OLD.krs, '[KR.S]')
    await person(1, CARD.krs, [OLD.krs])
    await person(2, CARD.urex, [OLD.krs])
    const text = await guard.patrol()
    expect(text).toContain('将沿用身份组 [KR.S]')
    expect(text).toContain('现有 2 人持有')
    expect(text).toContain('其中 1 人')
    expect(env.kook.writes()).toHaveLength(0)
  })

  it('report：同名身份组有权限不能沿用 → 报告里说', async () => {
    await setup({ mode: 'report' })
    env.kook.addRole(OLD.krs, '[KR.S]', 32)
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(text).toContain('同名身份组有权限')
  })
})

// ---------------------------------------------------------------- 4b: 关联过、已没有「成员」、还挂着军团身份组

describe('军团身份组：解绑后「成员」早已被收回', () => {
  it('关联过、现在没有关联、没有「成员」、还持有映射里的军团身份组：收回（和成员一样按不合格处理）', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    env.kook.addMember({ id: U(1), roles: [OLD.krs, 9999999] })
    const rec = await store.ensureMember(IDS.guild, U(1), env.clock.now)
    await store.saveMembers([{ ...rec, everLinked: true }])
    await guard.patrol()
    expect(rolesOf(1)).toEqual([9999999])
  })

  it('同样受熔断约束：一次要收回的人数超过阈值，整批都不动并报警', async () => {
    await setup({ breakerCount: 1 })
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    for (let i = 1; i <= 3; i++) {
      env.kook.addMember({ id: U(i), roles: [OLD.krs] })
      const rec = await store.ensureMember(IDS.guild, U(i), env.clock.now)
      await store.saveMembers([{ ...rec, everLinked: true }])
    }
    const text = await guard.patrol()
    expect(text).toContain('军团身份组收回熔断')
    for (let i = 1; i <= 3; i++) expect(rolesOf(i)).toContain(OLD.krs)
  })

  it('从没关联过的人（没有「成员」）持有军团身份组：不动', async () => {
    await setup()
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    env.kook.addMember({ id: U(1), roles: [OLD.krs] })
    await guard.patrol()
    expect(rolesOf(1)).toContain(OLD.krs)
  })
})

// ---------------------------------------------------------------- 军团分组

const VIEW = 2048
const groupOn = { corpChannels: true }
const channelsNamed = (name: string) => [...env.kook.channels.values()].filter((c) => c.name === name)
const categories = () => [...env.kook.channels.values()].filter((c) => c.is_category)
const entriesOf = async () => (await store.getKv<Record<string, any>>(kvKeys.corpChannels(IDS.guild))) ?? {}
const channelCalls = () => env.kook.calls.filter((c) => /Channel/.test(c.method))
function newGuard() {
  guard.dispose()
  guard = new Guard(env.app, config, { now: () => env.clock.now, timers: false, runner: new KookRunner({ minWriteGapMs: 0, sleep: async () => {} }), aaRetryDelays: [] })
  guard.install()
  return guard.ready
}

describe('军团分组：配置', () => {
  it('默认值：关；分类名 {ticker} 内部；模板 文字 / 语音 1 / 语音 2；至少 1 人；排除为空', () => {
    const c = makeConfig('https://auth.example.com')
    expect(c.corpChannels).toBe(false)
    expect(c.corpCategoryName).toBe('{ticker} 内部')
    expect(c.corpChannelTemplate).toEqual([{ type: 'text', name: '文字' }, { type: 'voice', name: '语音 1' }, { type: 'voice', name: '语音 2' }])
    expect(c.corpChannelMinMembers).toBe(1)
    expect(c.corpChannelExclude).toEqual([])
  })

  it('corpChannels 打开但 corpRoles 关着：非致命提示；分类名没有 {ticker} / 模板为空：致命', () => {
    const base = 'https://auth.example.com'
    const warnOnly = validateConfig(makeConfig(base, { corpChannels: true, corpRoles: false }))
    expect(warnOnly.map((p) => [p.key, p.fatal])).toEqual([['corpChannels', false]])
    const bad = validateConfig(makeConfig(base, { corpChannels: true, corpRoles: true, corpCategoryName: '内部', corpChannelTemplate: [] }))
    expect(bad.filter((p) => p.fatal).map((p) => p.key)).toEqual(['corpCategoryName', 'corpChannelTemplate'])
    expect(validateConfig(makeConfig(base, { corpChannels: true, corpRoles: true }))).toEqual([])
  })

  it('corpChannels 关着时不检查分组的配置', () => {
    expect(validateConfig(makeConfig('https://auth.example.com', { corpCategoryName: '内部', corpChannelTemplate: [] }))).toEqual([])
  })

  it('熔断上限：breakerCount / kickPerHour 最大 1000，breakerPercent 仍是 0–100', () => {
    const base = 'https://auth.example.com'
    expect(makeConfig(base, { breakerCount: 1000, kickPerHour: 1000 }).breakerCount).toBe(1000)
    expect(() => makeConfig(base, { breakerCount: 1001 })).toThrow()
    expect(() => makeConfig(base, { kickPerHour: 1001 })).toThrow()
    expect(() => makeConfig(base, { breakerPercent: 101 })).toThrow()
  })
})

describe('planCorpChannels（纯函数）', () => {
  const entry = (over: Partial<CorpChannelEntry> = {}): CorpChannelEntry => ({ categoryId: '1', channelIds: {}, secured: [], createdAt: 0, done: true, ...over })
  const input = (over: Partial<Parameters<typeof planCorpChannels>[0]> = {}) => ({
    holders: { A: 3, B: 2, C: 1 }, mapping: { A: '1', B: '2', C: '3' }, entries: {}, channels: [], categoryName: (t: string) => `${t} 内部`,
    minMembers: 1, exclude: new Set<string>(), limit: 2, ...over,
  })

  it('按人数从多到少建，超过上限的留到下一轮', () => {
    const plan = planCorpChannels(input())
    expect(plan.create).toEqual(['A', 'B'])
    expect(plan.deferred).toEqual(['C'])
  })

  it('人数不够、被排除、没有映射的军团不建', () => {
    const plan = planCorpChannels(input({ minMembers: 2, exclude: new Set(['A']), mapping: { A: '1', B: '2' }, limit: 9 }))
    expect(plan.create).toEqual(['B'])
  })

  it('已有记录（含已删除）的不再建', () => {
    const plan = planCorpChannels(input({ entries: { A: entry({ deleted: true }) }, channels: [{ id: '1', name: 'x', isCategory: true }], limit: 9 }))
    expect(plan.create).toEqual(['B', 'C'])
    expect(plan.deleted).toEqual([])
  })

  it('记录里的分类找不到：标记删除；已经标记的不再说', () => {
    const entries = { A: entry({ categoryId: '9' }), B: entry({ categoryId: '8', deleted: true }) }
    expect(planCorpChannels(input({ entries })).deleted).toEqual(['A'])
  })

  it('没建全的补建；停止的不补；同名分类沿用（不占上限）；没人的军团只提一下', () => {
    const entries = {
      A: entry({ categoryId: '1', done: false }),
      B: entry({ categoryId: '2', done: false, stopped: true }),
      D: entry({ categoryId: '4' }),
    }
    const channels = [
      { id: '1', name: 'A 内部', isCategory: true }, { id: '2', name: 'B 内部', isCategory: true }, { id: '4', name: 'D 内部', isCategory: true },
      { id: '7', name: 'C 内部', isCategory: true }, { id: '8', name: 'C 内部', isCategory: false },
    ]
    const plan = planCorpChannels(input({ entries, channels, mapping: { A: '1', B: '2', C: '3', D: '4' }, holders: { A: 1, B: 1, C: 1 } }))
    expect(plan.repair).toEqual(['A'])
    expect(plan.adopt).toEqual([{ ticker: 'C', categoryId: '7' }])
    expect(plan.create).toEqual([])
    expect(plan.empty).toEqual(['D'])
  })
})

describe('军团分组：新建', () => {
  it('巡检：先建分类，再在分类下建模板里的频道；分类和每个频道都是 @全体成员 不可查看、军团身份组和机器人可查看；读回确认', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    const text = await guard.patrol()
    const [cat] = categories()
    expect(cat.name).toBe('KR.S 内部')
    const children = [...env.kook.channels.values()].filter((c) => c.parent_id === cat.id)
    expect(children.map((c) => [c.name, c.type])).toEqual([['文字', 1], ['语音 1', 2], ['语音 2', 2]])
    const corpRole = (await mapping())['KR.S']
    for (const ch of [cat, ...children]) {
      expect(ch.roles.get('0')).toEqual({ allow: 0, deny: VIEW })
      expect(ch.roles.get(corpRole)).toEqual({ allow: VIEW, deny: 0 })
      expect(ch.users.get(IDS.kookBot)).toEqual({ allow: VIEW, deny: 0 })
    }
    expect(env.kook.calling('getChannelRoleIndex')).toHaveLength(4)
    expect(text).toContain('军团分组：新建 1')
    const entry = (await entriesOf())['KR.S']
    expect(entry).toMatchObject({ categoryId: cat.id, done: true })
    expect(Object.values(entry.channelIds)).toHaveLength(3)
  })

  it('再巡检、重载后再巡检：不重复建', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await guard.patrol()
    const n = env.kook.channels.size
    await guard.patrol()
    await newGuard()
    const text = await guard.patrol()
    expect(env.kook.channels.size).toBe(n)
    expect(text).toContain('军团分组：新建 0')
  })

  it('每轮最多新建 3 个，多的留到下一轮并在汇总里说明', async () => {
    await setup(groupOn)
    for (let i = 1; i <= 5; i++) await person(i, `[T${i}] 名字${i}`)
    const first = await guard.patrol()
    expect(categories()).toHaveLength(3)
    expect(first).toContain('还有 2 个军团分组留到下一轮再建')
    await guard.patrol()
    expect(categories()).toHaveLength(5)
  })

  it('corpChannelMinMembers 和 corpChannelExclude：人数不够、被排除的不建（简称不分大小写）', async () => {
    await setup({ ...groupOn, corpChannelMinMembers: 2, corpChannelExclude: ['urex'] })
    await person(1, CARD.krs)
    await person(2, '[KR.S] 另一个')
    await person(3, CARD.urex)
    await person(4, CARD.urex)
    await person(5, CARD.idad)
    await guard.patrol()
    expect(categories().map((c) => c.name)).toEqual(['KR.S 内部'])
  })

  it('军团身份组没建成（没有映射）：这一轮不建分组', async () => {
    await setup(groupOn)
    env.kook.fail('createGuildRole', '没有权限')
    await person(1, CARD.krs)
    await guard.patrol()
    expect(categories()).toHaveLength(0)
    expect(env.kook.calling('createChannel')).toHaveLength(0)
  })

  it('事件 / tick 路径不建分组，下一次巡检才建', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await guard.tick({ extraIds: [U(1)] })
    expect(Object.keys(await mapping())).toEqual(['KR.S'])
    expect(env.kook.calling('createChannel')).toHaveLength(0)
    await guard.patrol()
    expect(categories()).toHaveLength(1)
  })

  it('自定义模板：频道名可用 {ticker}，只建模板里的', async () => {
    await setup({ ...groupOn, corpCategoryName: '军团 {ticker}', corpChannelTemplate: [{ type: 'text', name: '{ticker} 聊天' }] })
    await person(1, CARD.krs)
    await guard.patrol()
    expect(categories().map((c) => c.name)).toEqual(['军团 KR.S'])
    expect(channelsNamed('KR.S 聊天')).toHaveLength(1)
    expect(env.kook.calling('createChannel')).toHaveLength(2)
  })

  it('report 模式：只说「将建 N 个分组」，不写 KOOK，不记状态', async () => {
    await setup({ ...groupOn, mode: 'report' })
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(text).toContain('将建 1 个分组：[KR.S]')
    expect(text).toContain('军团分组：将建 1')
    expect(env.kook.writes()).toHaveLength(0)
    expect(await entriesOf()).toEqual({})
  })
})

describe('军团分组：关着时完全不出现', () => {
  it('corpChannels 关：不读频道列表、不建、汇总和 status 里都没有分组', async () => {
    await setup()
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(channelCalls()).toHaveLength(0)
    expect(text).not.toContain('分组')
    expect(await guard.statusReport()).not.toContain('分组')
    expect(await guard.inspect({ kind: 'kook', id: U(1) })).not.toContain('分组')
  })

  it('corpChannels 开但 corpRoles 关：按关闭处理，status 里说没有生效，不读频道列表', async () => {
    await setup({ ...groupOn, corpRoles: false })
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(channelCalls()).toHaveLength(0)
    expect(text).not.toContain('军团分组')
    expect(await guard.statusReport()).toContain('军团分组：没有生效')
  })
})

describe('军团分组：不删、不重建被删的、读不到列表时不动', () => {
  it('所有者手动删了分类：标记为已删除并说一次，以后不再建，也不再说', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await guard.patrol()
    const [cat] = categories()
    env.kook.channels.delete(cat.id)
    const before = env.kook.calling('createChannel').length
    const first = await guard.patrol()
    expect(first).toContain('第 1 次')
    expect((await entriesOf())['KR.S'].deleted).toBeUndefined()
    const second = await guard.patrol()
    expect(second).toContain('军团分组 [KR.S] 已被删除，不再重建')
    expect((await entriesOf())['KR.S'].deleted).toBe(true)
    const third = await guard.patrol()
    expect(third).not.toContain('已被删除')
    expect(env.kook.calling('createChannel')).toHaveLength(before)
    expect(await guard.statusReport()).toContain('已被删除 1 个')
  })

  it('频道列表读失败：这一轮不做任何分组写入，也不当成被删除', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await guard.patrol()
    await person(2, CARD.urex)
    env.kook.fail('getChannelList', '服务器繁忙')
    const text = await guard.patrol()
    expect(text).toContain('读取频道列表失败')
    expect(env.kook.calling('createChannel')).toHaveLength(4)
    expect((await entriesOf())['KR.S'].deleted).toBeUndefined()
    await guard.patrol()
    expect(categories()).toHaveLength(2)
  })

  it('频道列表格式不对（缺 page_total 且满页）：当作读失败', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await guard.patrol()
    env.kook.internal.getChannelList = async () => ({ items: Array.from({ length: 50 }, (_, i) => ({ id: String(i + 1), name: 'x' })) })
    const text = await guard.patrol()
    expect(text).toContain('读取频道列表失败')
    expect((await entriesOf())['KR.S'].deleted).toBeUndefined()
  })

  it('列表是空的（机器人看不到任何频道）：不标记为已删除', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await guard.patrol()
    env.kook.channels.clear()
    const text = await guard.patrol()
    expect(text).toContain('没有标记为已删除')
    expect((await entriesOf())['KR.S'].deleted).toBeUndefined()
  })

  it('军团没人了：分组保留，不删任何东西，只在汇总里提一句（一周一次）', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await guard.patrol()
    await store.removeLink(U(1)) // 人还在服务器里，但解绑了：「成员」和军团身份组都被收回
    const text = await guard.patrol()
    expect(rolesOf(1)).not.toContain(Number((await mapping())['KR.S']))
    expect(text).toContain('这些军团现在没有成员，分组保留没动：[KR.S]')
    expect(categories()).toHaveLength(1)
    expect(await guard.patrol()).not.toContain('现在没有成员')
  })
})

describe('军团分组：中途失败与补建', () => {
  it('分类建好、一个子频道失败：记下已建的；下一轮只补缺的频道，不重建分类', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    env.kook.fail('createChannel', '服务器繁忙', 1, (p) => p.name === '语音 1')
    const first = await guard.patrol()
    expect(first).toContain('新建频道「语音 1」')
    expect(first).toContain('失败')
    let entry = (await entriesOf())['KR.S']
    expect(entry.done).toBe(false)
    expect(Object.keys(entry.channelIds)).toEqual(['text:文字', 'voice:语音 2'])
    await guard.patrolNow() // 运维手动巡检会清掉失败记录
    entry = (await entriesOf())['KR.S']
    expect(entry.done).toBe(true)
    expect(categories()).toHaveLength(1)
    expect(env.kook.calling('createChannel')).toHaveLength(5) // 分类 + 3 个 + 一次失败重试
  })

  it('补了 3 轮还没好：停止并报警，不删任何东西', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    env.kook.fail('createChannel', '服务器繁忙', 99, (p) => p.name === '语音 1')
    await guard.patrol()
    for (let i = 0; i < 3; i++) {
      env.clock.now += 25 * 3600_000 // 24 小时不重试过了，才算真补了一轮
      await guard.patrol()
    }
    env.clock.now += 25 * 3600_000
    const text = await guard.patrol()
    expect(text).toContain('已停止，不再尝试')
    expect((await entriesOf())['KR.S'].stopped).toBe(true)
    const calls = env.kook.calling('createChannel').length
    env.clock.now += 25 * 3600_000
    await guard.patrol()
    expect(env.kook.calling('createChannel')).toHaveLength(calls)
    expect(categories()).toHaveLength(1)
    expect(await guard.statusReport()).toContain('已停止补建 1 个')
    // 补好权限后发 kookaa.patrol：停止和次数清零，重新补
    ;(env.kook as any).failures.length = 0
    await guard.patrolNow()
    expect((await entriesOf())['KR.S']).toMatchObject({ done: true })
    expect((await entriesOf())['KR.S'].stopped).toBeFalsy()
  })

  it('权限设置后读回不是「不可查看」：报警，不算建好，不删东西；下一轮再设', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    env.kook.ignoreChannelRoleUpdates = true
    const text = await guard.patrol()
    expect(text).toContain('权限没能确认')
    expect((await entriesOf())['KR.S'].done).toBe(false)
    expect(env.kook.calling('createChannel')).toHaveLength(1) // 分类没确认前不在里面建频道
    env.kook.ignoreChannelRoleUpdates = false
    await guard.patrol()
    expect((await entriesOf())['KR.S'].done).toBe(true)
    expect(categories()).toHaveLength(1)
  })

  it('KOOK 拒绝建分类（权限不足）：记一行并提示开「频道管理」，不重试刷屏', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    env.kook.fail('createChannel', '没有权限', 99)
    const first = await guard.patrol()
    expect(first).toContain('频道管理')
    const calls = env.kook.calling('createChannel').length
    const second = await guard.patrol()
    expect(env.kook.calling('createChannel')).toHaveLength(calls)
    expect(second).not.toContain('频道管理')
  })

  it('服务器里已有同名分类、记录里没有：沿用，不新建，权限没动，报告里说', async () => {
    await setup(groupOn)
    const mine = env.kook.addChannel('KR.S 内部', { category: true })
    await person(1, CARD.krs)
    const text = await guard.patrol()
    expect(text).toContain('同名分组已存在，已沿用，权限没动')
    expect(env.kook.calling('createChannel')).toHaveLength(0)
    expect(env.kook.calling('updateChannelRole')).toHaveLength(0)
    expect(mine.roles.get('0')).toEqual({ allow: 0, deny: 0 })
    expect((await entriesOf())['KR.S']).toMatchObject({ categoryId: mine.id, done: true, adopted: true })
    await guard.patrol()
    expect(env.kook.calling('createChannel')).toHaveLength(0)
  })

  it('kookaa.status 和 kookaa.check 显示分组', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await guard.patrol()
    expect(await guard.statusReport()).toContain('军团分组：已建 1 个')
    expect(await guard.inspect({ kind: 'kook', id: U(1) })).toContain('军团分组：已建')
  })
})

describe('军团分组：审查后加固', () => {
  const VIEW_BIT = 2048

  it('分类建成、设权限被拒：不再建新分组，连续两轮分类总数仍是 1，报一次权限警告', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await person(2, CARD.urex)
    env.kook.fail('updateChannelRole', '没有权限', 99)
    const first = await guard.patrol()
    expect(categories()).toHaveLength(1)
    expect(first).toContain('频道管理')
    await guard.patrol()
    advance(25 * 3600_000)
    const third = await guard.patrol()
    expect(categories()).toHaveLength(1)
    expect(third).toContain('权限还没设好')
    expect(await reports()).toContain('kookaa.patrol')
  })

  it.each(['updateChannelRole', 'createChannelRole'])('设权限遇到非明确拒绝（%s 网络错误）：一轮只建 1 个分类，下一轮也不再建新分类、只补建', async (method) => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await person(2, CARD.urex)
    env.kook.fail(method, { code: 'ECONNRESET' }, 99)
    await guard.patrol()
    expect(categories()).toHaveLength(1)
    await guard.patrol()
    expect(categories()).toHaveLength(1)
    expect(Object.keys(await entriesOf())).toHaveLength(1)
    ;(env.kook as any).failures.length = 0
    await guard.patrolNow()
    expect((await entriesOf())['KR.S'].done).toBe(true)
    await guard.patrol()
    expect(categories()).toHaveLength(2)
  })

  it('建分类的答复丢了（超时）：这一轮不再建下一个军团的分类', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await person(2, CARD.urex)
    const real = env.kook.internal.createChannel
    env.kook.internal.createChannel = async (p: any) => {
      const out = await real(p)
      throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
    }
    await guard.patrol()
    expect(env.kook.calling('createChannel')).toHaveLength(1)
  })

  it('补建轮数只算真的发给 KOOK 的轮：24 小时冷却里的轮次不计数，不会被误停；补好权限后 kookaa.patrol 就补完', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    env.kook.fail('updateChannelRole', '没有权限', 99)
    for (let i = 0; i < 6; i++) await guard.patrol() // 全在冷却里
    let entry = (await entriesOf())['KR.S']
    expect(entry.stopped).toBeFalsy()
    expect(entry.attempts ?? 0).toBe(0)
    ;(env.kook as any).failures.length = 0
    await guard.patrolNow()
    entry = (await entriesOf())['KR.S']
    expect(entry.done).toBe(true)
    expect(categories()).toHaveLength(1)
  })

  it('分类建好但答复丢了（超时）：下一轮按自己建的补权限，不当成「同名沿用」', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    const real = env.kook.internal.createChannel
    let lost = true
    env.kook.internal.createChannel = async (p: any) => {
      const out = await real(p)
      if (lost && p.is_category === 1) {
        lost = false
        throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
      }
      return out
    }
    await guard.patrol()
    expect(categories()).toHaveLength(1)
    expect(categories()[0].roles.get('0')).toEqual({ allow: 0, deny: 0 }) // 还没设
    const text = await guard.patrol()
    expect(text).not.toContain('已沿用')
    const entry = (await entriesOf())['KR.S']
    expect(entry.adopted).toBeFalsy()
    expect(entry.done).toBe(true)
    expect(categories()).toHaveLength(1)
    expect(categories()[0].roles.get('0')).toEqual({ allow: 0, deny: VIEW_BIT })
  })

  it('子频道建好但答复丢了：下一轮在分类下按名字找到它沿用，不重复建', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    const real = env.kook.internal.createChannel
    let lost = true
    env.kook.internal.createChannel = async (p: any) => {
      const out = await real(p)
      if (lost && p.name === '语音 1') {
        lost = false
        throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
      }
      return out
    }
    await guard.patrol()
    await guard.patrol()
    expect(channelsNamed('语音 1')).toHaveLength(1)
    const entry = (await entriesOf())['KR.S']
    expect(entry.done).toBe(true)
    expect(Object.keys(entry.channelIds)).toHaveLength(3)
  })

  it('分类在列表里只缺一轮（又出现了）：不标记为已删除，记号清掉', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await guard.patrol()
    const [cat] = categories()
    env.kook.channels.delete(cat.id)
    await guard.patrol()
    expect((await entriesOf())['KR.S'].missing).toBe(true)
    env.kook.channels.set(cat.id, cat)
    await guard.patrol()
    const entry = (await entriesOf())['KR.S']
    expect(entry.missing).toBeUndefined()
    expect(entry.deleted).toBeUndefined()
  })

  it('某个军团建分类没成（不是被拒，不知道有没有建出来）：本轮停止新建，不往后顺延', async () => {
    await setup(groupOn)
    await person(1, '[AAA] 甲')
    await person(2, '[AAA] 乙')
    await person(3, '[BBB] 丙')
    await person(4, '[CCC] 丁')
    await person(5, '[DDD] 戊')
    env.kook.fail('createChannel', { code: 'ECONNRESET' }, 99, (p) => p.name === 'AAA 内部')
    await guard.patrol()
    expect(env.kook.calling('createChannel')).toHaveLength(1)
    expect(categories()).toHaveLength(0)
  })

  it('军团身份组这轮没有动（收回熔断）：不新建分组', async () => {
    await setup({ ...groupOn, breakerCount: 1 })
    env.kook.addRole(OLD.krs, '[KR.S]')
    await store.setKv(kvKeys.corpRoles(IDS.guild), { 'KR.S': String(OLD.krs) })
    await person(10, CARD.krs, [OLD.krs])
    for (let i = 1; i <= 3; i++) {
      env.kook.addMember({ id: U(i), roles: [OLD.krs] })
      const rec = await store.ensureMember(IDS.guild, U(i), env.clock.now)
      await store.saveMembers([{ ...rec, everLinked: true }])
    }
    const text = await guard.patrol()
    expect(text).toContain('军团身份组收回熔断')
    expect(text).toContain('不新建分组')
    expect(env.kook.calling('createChannel')).toHaveLength(0)
  })

  it('军团身份组被删后重建（新 id）：分组的权限按新身份组重设', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    await guard.patrol()
    const oldRole = (await mapping())['KR.S']
    env.kook.roles.delete(Number(oldRole))
    await guard.patrol()
    await guard.patrol()
    const newRole = (await mapping())['KR.S']
    expect(newRole).not.toBe(oldRole)
    const [cat] = categories()
    expect(cat.roles.get(newRole)).toEqual({ allow: VIEW_BIT, deny: 0 })
    expect((await entriesOf())['KR.S']).toMatchObject({ roleId: newRole, done: true })
    expect(categories()).toHaveLength(1)
  })

  it('读回时机器人自己没有「可查看」：权限没能确认', async () => {
    await setup(groupOn)
    await person(1, CARD.krs)
    const real = env.kook.internal.getChannelRoleIndex
    env.kook.internal.getChannelRoleIndex = async (p: any) => ({ ...(await real(p)), permission_users: [] })
    const text = await guard.patrol()
    expect(text).toContain('权限没能确认')
    expect((await entriesOf())['KR.S'].done).toBe(false)
  })

  it('corpChannelTemplate 最多 10 项', () => {
    const base = 'https://auth.example.com'
    const many = Array.from({ length: 11 }, (_, i) => ({ type: 'text' as const, name: `频道${i}` }))
    expect(() => makeConfig(base, { corpChannelTemplate: many })).toThrow()
    const bad = validateConfig({ ...makeConfig(base, { corpChannels: true, corpRoles: true }), corpChannelTemplate: many })
    expect(bad.filter((p) => p.fatal).map((p) => p.key)).toEqual(['corpChannelTemplate'])
  })
})
