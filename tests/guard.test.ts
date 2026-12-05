// K6 / K7 integration: Guard + commands against FakeAA, FakeKook and fake QQ / KOOK bots (spec section 9).

import { afterEach, describe, expect, it } from 'vitest'
import { registerCommands } from '../src/commands'
import type { Config } from '../src/config'
import { Guard } from '../src/guard'
import { KookRunner } from '../src/kook'
import { extendModels, kvKeys, newMemberRecord, Store } from '../src/store'
import type { HoldState, MemberRecord } from '../src/types'
import { createFakeEnv, FakeEnv, IDS, makeConfig, TEST } from './fakes'

const H = 3_600_000
const MIN = 60_000
const U = (n: number) => String(1000000000 + n) // KOOK user
const Q = (n: number) => String(10000 + n) // QQ
const ROLE = { member: Number(TEST.memberRole), a: Number(TEST.roleA), b: Number(TEST.roleB) }
const OPERATOR = '19999'
const ALLOW = { decision: 'allow', reason: 'OK', card: null }
const DENY_NO_ACCESS = { decision: 'deny', reason: 'NO_ACCESS', card: null }

let env: FakeEnv
let store: Store
let guard: Guard
let config: Config
let waits: number[]
const extraGuards: Guard[] = []

async function setup(patch: Partial<Config> = {}, options: { groups?: boolean; install?: boolean } = {}) {
  env = await createFakeEnv()
  extendModels(env.app)
  store = new Store(env.app, () => env.clock.now)
  if (options.groups !== false) {
    env.aa.addGroup(TEST.memberGroup, 'fixed')
    env.aa.addGroup(TEST.groupA, 'role')
    env.aa.addGroup(TEST.groupB, 'role')
  }
  config = makeConfig(env.aa.baseUrl, { mode: 'enforce', aaPerMinute: 120, reportTo: `onebot:${TEST.reportGroup}`, operators: [`onebot:${OPERATOR}`], ...patch })
  waits = []
  guard = newGuard(config)
  registerCommands(env.app, config, guard, () => env.clock.now)
  if (options.install !== false) guard.install()
  await guard.ready
}

function newGuard(cfg: Config): Guard {
  return new Guard(env.app, cfg, {
    now: () => env.clock.now,
    timers: false,
    runner: new KookRunner({ minWriteGapMs: 0, sleep: async (ms) => { waits.push(ms) } }),
    aaRetryDelays: [],
  })
}

afterEach(async () => {
  guard.dispose()
  for (const extra of extraGuards.splice(0)) extra.dispose()
  await env.stop()
})

// ---------------------------------------------------------------- helpers

function member(n: number, extra: Record<string, unknown> = {}) {
  return env.kook.addMember({ id: U(n), ...extra })
}

/** `count` bot accounts: they fill the server (the breaker size) but are never managed. */
function fillWithBots(count: number, from = 5000) {
  for (let i = 0; i < count; i++) env.kook.addMember({ id: U(from + i), bot: true })
}

async function link(n: number, qq = Q(n)) {
  await store.setLink(U(n), qq, env.clock.now)
  const rec = await store.ensureMember(IDS.guild, U(n), env.clock.now)
  await store.saveMembers([{ ...rec, everLinked: true }])
}

/** A person with a running countdown (default: already expired, final reminder long ago). */
async function seed(n: number, patch: Partial<MemberRecord> = {}) {
  const now = env.clock.now
  const record: MemberRecord = {
    ...newMemberRecord(IDS.guild, U(n), now - 5 * 24 * H),
    deadline: now - 2 * H, deadlineStart: now - 50 * H, deadlineWhy: 'new', reason: 'NOT_LINKED', finalRemindedAt: now - 14 * H,
    ...patch,
  }
  await store.saveMembers([record])
}

const rec = (n: number) => store.member(IDS.guild, U(n))
const hasMember = (n: number) => env.kook.members.has(U(n))
const rolesOf = (n: number) => env.kook.rolesOf(U(n))
const setMemberCount = (count: number) => store.setKv(kvKeys.memberCount(IDS.guild), count)
const advance = (ms: number) => { env.clock.now += ms }
async function reports() {
  await guard.notifier.flush()
  return guard.notifier.history.join('\n')
}
const count = (text: string, part: string) => text.split(part).length - 1

// ---------------------------------------------------------------- 判定与同步

describe('11-13. 判定与同步', () => {
  it('11. 成员群 allow：给「成员」和合格的身份组，收不合格的，昵称改成 card，配置外的身份组不碰', async () => {
    await setup()
    member(1, { roles: [ROLE.b, 9999999] })
    await link(1)
    env.aa.allow(TEST.memberGroup, Q(1), '[IGC] 甲')
    env.aa.allow(TEST.groupA, Q(1))
    env.aa.deny(TEST.groupB, Q(1), 'GROUP_ROLE_MISSING')
    await guard.patrol()
    expect(rolesOf(1).sort()).toEqual([9999999, ROLE.member, ROLE.a].sort())
    expect(env.kook.members.get(U(1))!.nickname).toBe('[IGC] 甲')
    expect(env.kook.calling('revokeGuildRole').map((c) => c.params.role_id)).toEqual([ROLE.b])
  })

  it('12. 成员群 deny（已关联）：全部收回，48 小时倒计时，私聊提醒一次', async () => {
    await setup()
    member(1, { roles: [ROLE.member, ROLE.a, ROLE.b, 9999999] })
    await link(1)
    env.aa.set(TEST.memberGroup, Q(1), DENY_NO_ACCESS)
    await guard.patrol()
    expect(rolesOf(1)).toEqual([9999999])
    const r = (await rec(1))!
    expect(r.deadlineWhy).toBe('denied')
    expect(r.deadline).toBe(env.clock.now + 48 * H)
    expect(env.kook.directTo(U(1))).toHaveLength(1)
    expect(env.kook.directTo(U(1))[0]).toContain('没有成员资格')
    await guard.patrol()
    expect(env.kook.directTo(U(1))).toHaveLength(1) // not again
  })

  it('13. review / AA 500 / 404：一个身份组都不动、不倒计时，报告里有', async () => {
    for (const kind of ['review', '500', '404']) {
      await setup()
      member(1, { roles: [ROLE.member, ROLE.a] })
      await link(1)
      if (kind === 'review') env.aa.review(TEST.memberGroup, Q(1))
      if (kind === '500') env.aa.failGroup(TEST.memberGroup, { status: 500, body: '{"ok":false,"error":"internal_error"}' })
      if (kind === '404') env.aa.failGroup(TEST.memberGroup, { status: 404, body: '{"ok":false,"error":"unknown_group"}' })
      const text = await guard.patrol()
      expect(env.kook.calling('revokeGuildRole'), kind).toHaveLength(0)
      expect(env.kook.calling('grantGuildRole'), kind).toHaveLength(0)
      expect((await rec(1))!.deadline, kind).toBeNull()
      expect(text, kind).toContain('无法判断')
      guard.dispose()
      await env.stop()
    }
    await setup() // keep afterEach happy
  })

  it('14. 3001 个已关联的人分两批 check，任何请求体里都没有 full_roster', async () => {
    await setup()
    const qqs: string[] = []
    const rows: any[] = []
    for (let i = 0; i < 3001; i++) {
      member(i + 1, { roles: [ROLE.member, ROLE.a, ROLE.b] })
      qqs.push(Q(i + 1))
      rows.push({ kookId: U(i + 1), qq: Q(i + 1), linkedAt: new Date(env.clock.now) })
    }
    await env.app.database.upsert('aakook_link', rows)
    for (const group of [TEST.memberGroup, TEST.groupA, TEST.groupB]) env.aa.setMany(group, qqs, ALLOW)
    await guard.patrol()
    expect(env.aa.checkBodies(TEST.memberGroup).map((b) => b.qqs.length)).toEqual([3000, 1])
    expect(env.aa.checkBodies()).toHaveLength(6)
    for (const body of env.aa.checkBodies()) expect(Object.keys(body).sort()).toEqual(['group_id', 'qqs'])
    expect(env.kook.writes()).toHaveLength(0)
  }, 60000)

  it('15. 500 条 recheck 事件只产生 1 + roleMap 项数 次 check；含 recheck_all 的一页只安排一次巡检', async () => {
    await setup()
    const qqs: string[] = []
    const rows: any[] = []
    for (let i = 0; i < 500; i++) {
      member(i + 1, { roles: [ROLE.member, ROLE.a, ROLE.b] })
      qqs.push(Q(i + 1))
      rows.push({ kookId: U(i + 1), qq: Q(i + 1), linkedAt: new Date(env.clock.now) })
    }
    await env.app.database.upsert('aakook_link', rows)
    for (const group of [TEST.memberGroup, TEST.groupA, TEST.groupB]) env.aa.setMany(group, qqs, ALLOW)
    await store.setKv(kvKeys.cursor(env.aa.baseUrl), 0)
    for (const qq of qqs) env.aa.addEvent('recheck', qq)
    await guard.pollEvents()
    expect(env.aa.checkBodies()).toHaveLength(3)
    expect(env.aa.checkBodies().every((b) => b.qqs.length === 500)).toBe(true)

    const before = env.aa.checkBodies().length
    env.aa.addEvent('recheck', Q(1))
    env.aa.addEvent('recheck_all')
    env.aa.addEvent('recheck', Q(2))
    await guard.pollEvents()
    await guard.patrolIdle()
    expect(env.aa.checkBodies().length - before).toBe(3) // one patrol: 1 + 2 groups, nothing from the individual events
  }, 60000)

  it('16. 昵称：相同不调接口；KOOK 拒绝只报告一次、下一轮不重复；429 按等待时间重试', async () => {
    await setup()
    member(1, { roles: [ROLE.member], nickname: '[IGC] 甲' })
    await link(1)
    env.aa.allow(TEST.memberGroup, Q(1), '[IGC] 甲')
    await guard.patrol()
    expect(env.kook.calling('setGuildUserNickname')).toHaveLength(0)

    env.aa.allow(TEST.memberGroup, Q(1), '[IGC] 乙')
    env.kook.fail('setGuildUserNickname', '权限不足', 100)
    await guard.patrol()
    await guard.patrol()
    expect(env.kook.calling('setGuildUserNickname')).toHaveLength(1)
    expect(count(await reports(), '改昵称失败')).toBe(1)

    member(2, { roles: [] })
    await link(2)
    env.aa.allow(TEST.memberGroup, Q(2), null)
    env.kook.fail('grantGuildRole', { status: 429, resetSeconds: 1 }, 1)
    await guard.patrol()
    expect(waits).toContain(1000)
    expect(rolesOf(2)).toEqual([ROLE.member])
  })

  it('17. report 模式：一个 KOOK 写接口都不调、不写倒计时；sync 模式：不踢', async () => {
    await setup({ mode: 'report' })
    member(1, { roles: [ROLE.member] }) // unlinked
    member(2, { roles: [] })
    await link(2)
    env.aa.allow(TEST.memberGroup, Q(2), '[IGC] 乙')
    const text = await guard.patrol()
    expect(env.kook.writes()).toHaveLength(0)
    expect((await rec(1))!.deadline).toBeNull()
    expect(text).toContain('将会')
    expect(text).toContain('给身份组 1')
    expect(await store.getKv(kvKeys.activeSince(IDS.guild))).toBeUndefined()

    config.mode = 'sync'
    member(3, { roles: [] })
    await seed(3, { deadline: env.clock.now - H, finalRemindedAt: env.clock.now - 5 * H })
    await guard.patrol()
    await guard.tick()
    expect(hasMember(3)).toBe(true)
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
  })
})

// ---------------------------------------------------------------- 倒计时与踢人

describe('18-24. 倒计时与踢人', () => {
  it('18. 新人进服未关联：36 小时收到最后提醒，47 小时不踢，48 小时后踢', async () => {
    await setup()
    member(1)
    await guard.patrol()
    const start = env.clock.now
    expect(env.kook.directTo(U(1))[0]).toContain('欢迎')
    expect((await rec(1))!.deadline).toBe(start + 48 * H)

    advance(36 * H)
    await guard.tick()
    expect(env.kook.directTo(U(1)).some((t) => t.includes('还剩 12 小时'))).toBe(true)
    expect((await rec(1))!.finalRemindedAt).toBe(env.clock.now)

    advance(11 * H)
    await guard.tick()
    expect(hasMember(1)).toBe(true)

    advance(H + MIN)
    await guard.tick()
    expect(hasMember(1)).toBe(false)
    expect(env.kook.calling('kickoutGuildUser')[0].params).toMatchObject({ guild_id: IDS.guild, target_id: U(1) })
    expect((await rec(1))!.kickedByBot).toBe(true)
    expect(await store.countAudit(['kick'], 0)).toBe(1)
  })

  it('19. 首次上线：30 个没关联的老成员，keepUnlinkedRoles 开 → 身份组不动、从上线起算、不会立即踢', async () => {
    await setup()
    for (let i = 1; i <= 30; i++) member(i, { roles: [ROLE.member] })
    await guard.patrol()
    expect(env.kook.calling('revokeGuildRole')).toHaveLength(0)
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
    for (let i = 1; i <= 30; i++) expect((await rec(i))!.deadline).toBe(env.clock.now + 48 * H)
    advance(H)
    await guard.tick()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
  })

  it('20. report 跑 3 天 → sync → enforce：倒计时从切换那一刻算，切换后不踢，到 36 小时都先收到最后提醒', async () => {
    await setup({ mode: 'report' })
    member(1)
    member(2)
    await guard.patrol()
    advance(72 * H)
    await guard.patrol()
    expect((await rec(1))!.deadline).toBeNull()
    config.mode = 'sync'
    await guard.patrol()
    const switched = env.clock.now
    expect((await rec(1))!.deadline).toBe(switched + 48 * H)
    config.mode = 'enforce'
    await guard.tick()
    await guard.patrol()
    expect(hasMember(1) && hasMember(2)).toBe(true)
    advance(37 * H)
    await guard.tick()
    for (const n of [1, 2]) expect(env.kook.directTo(U(n)).some((t) => t.includes('还剩 12 小时'))).toBe(true)
    expect(hasMember(1) && hasMember(2)).toBe(true)
  })

  it('21. pause 72 小时后 resume：不立即踢，先补最后提醒', async () => {
    await setup()
    member(1)
    await setMemberCount(50)
    await seed(1, { deadline: env.clock.now + 48 * H, deadlineStart: env.clock.now, finalRemindedAt: null })
    await guard.pause('operator:test')
    advance(72 * H)
    await guard.tick()
    await guard.patrol()
    expect(env.kook.writes()).toHaveLength(0) // paused: no writes at all
    await guard.resume('operator:test')
    await guard.patrolIdle()
    expect(hasMember(1)).toBe(true)
    const r = (await rec(1))!
    expect(r.deadline).toBe(env.clock.now + 12 * H)
    expect(r.finalRemindedAt).toBe(env.clock.now)
    expect(env.kook.directTo(U(1)).some((t) => t.includes('还剩 12 小时'))).toBe(true)
  })

  it('22. 进服 30 天、已关联且合格的人发「解绑」：47 小时不踢，48 小时后（提醒过）才踢', async () => {
    await setup()
    member(1, { roles: [ROLE.member] })
    await store.saveMembers([newMemberRecord(IDS.guild, U(1), env.clock.now - 30 * 24 * H)])
    await link(1)
    env.aa.allow(TEST.memberGroup, Q(1))
    await guard.patrol()
    await env.kookMessage(U(1), '解绑')
    expect(rolesOf(1)).toEqual([])
    const start = env.clock.now
    expect((await rec(1))!.deadline).toBe(start + 48 * H)
    advance(36 * H)
    await guard.tick()
    advance(11 * H)
    await guard.tick()
    expect(hasMember(1)).toBe(true)
    advance(H + MIN)
    await guard.tick()
    expect(hasMember(1)).toBe(false)
  })

  it('23. 到期那一刻 AA 失败不踢，恢复后仍 deny 才踢；到期前完成关联并 allow 则倒计时清除', async () => {
    await setup()
    member(1)
    member(2)
    await link(1)
    await setMemberCount(50)
    env.aa.set(TEST.memberGroup, Q(1), DENY_NO_ACCESS)
    await seed(1, { everLinked: true, deadlineWhy: 'denied', reason: 'NO_ACCESS' })
    env.aa.override('check', { status: 500, body: '{"ok":false,"error":"internal_error"}' })
    await guard.tick()
    expect(hasMember(1)).toBe(true)
    env.aa.clearFailures()
    await guard.tick()
    expect(hasMember(1)).toBe(false)

    await seed(2, { deadline: env.clock.now + 20 * H, deadlineStart: env.clock.now - 28 * H, finalRemindedAt: null })
    env.aa.allow(TEST.memberGroup, Q(2))
    await env.kookMessage(U(2), '绑定')
    const code = /KOOK-[A-Z0-9]{6}/.exec(env.kook.directTo(U(2)).pop()!)![0]
    await env.qqGroupMessage(Q(2), code)
    expect((await rec(2))!.deadline).toBeNull()
    expect(rolesOf(2)).toEqual([ROLE.member])
  })

  it('24. 服务器主、白名单、机器人、管理员永不被踢；踢前 getUserView 失败不踢', async () => {
    await setup({ whitelist: [U(2)] })
    env.kook.addRole(7777777, '管理员', 1)
    member(1, { is_master: true })
    member(2)
    member(3, { bot: true })
    member(4, { roles: [7777777] })
    member(5)
    await setMemberCount(50)
    for (const n of [1, 2, 3, 4, 5]) await seed(n)
    await guard.tick()
    expect([1, 2, 3, 4, 5].map(hasMember)).toEqual([true, true, true, true, false])
    expect(count(env.kook.directTo(U(1)).join(), '欢迎')).toBe(0)

  })

  it('24. 踢前 getUserView 失败：不踢，下一轮正常', async () => {
    await setup()
    member(6)
    await seed(6)
    env.kook.fail('getUserView', '服务器繁忙', 1)
    await guard.patrol() // the patrol reads the list (no getUserView), so the failure hits the pre-kick check
    expect(hasMember(6)).toBe(true)
    await guard.patrol()
    expect(hasMember(6)).toBe(false)
  })
})

describe('25-29. 熔断、列表、离开与回来', () => {
  it('25. 熔断：服务器 300 人、一轮 8 人到期 → 一个都不踢、报警一条；之后冷静中不重复报警', async () => {
    await setup()
    fillWithBots(292)
    for (let i = 1; i <= 8; i++) {
      member(i)
      await seed(i)
    }
    await guard.patrol()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
    await guard.patrol()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
    expect(count(await reports(), '踢人熔断')).toBe(1)
    expect((await store.getKv<HoldState>(kvKeys.hold(IDS.guild)))!.blocked).toHaveLength(8)
  })

  it('25. 熔断：8 人分在两个 10 分钟窗口各 4 人 → 第二个窗口熔断', async () => {
    await setup()
    fillWithBots(292)
    for (let i = 1; i <= 4; i++) {
      member(i)
      await seed(i)
    }
    await guard.patrol()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(4)
    advance(10 * MIN)
    for (let i = 5; i <= 8; i++) {
      member(i)
      await seed(i)
    }
    await guard.tick()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(4)
    expect(await store.getKv(kvKeys.hold(IDS.guild))).toBeTruthy()
  })

  it('25. kickPerHour 生效：每小时最多 2 个，多的留到下一小时', async () => {
    await setup({ kickPerHour: 2, breakerCount: 100, breakerPercent: 100 })
    fillWithBots(20)
    for (let i = 1; i <= 5; i++) {
      member(i)
      await seed(i)
    }
    await guard.patrol()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(2)
    advance(30 * MIN)
    await guard.tick()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(2)
    advance(31 * MIN)
    await guard.tick()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(4)
    advance(61 * MIN)
    await guard.tick()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(5)
  })

  it('26. 50 人服务器里 40 人同时变 NO_ACCESS：一个「成员」都不收、报警一条', async () => {
    await setup()
    fillWithBots(10)
    const qqs: string[] = []
    for (let i = 1; i <= 40; i++) {
      member(i, { roles: [ROLE.member] })
      await link(i)
      qqs.push(Q(i))
    }
    env.aa.setMany(TEST.memberGroup, qqs, DENY_NO_ACCESS)
    await guard.patrol()
    expect(env.kook.calling('revokeGuildRole')).toHaveLength(0)
    expect(count(await reports(), '收回「成员」身份组熔断')).toBe(1)
    expect((await store.getKv<HoldState>(kvKeys.hold(IDS.guild)))!.blocks).toBe('revoke')
    expect((await rec(1))!.deadline).toBeNull() // no countdown, no reminder while blocked
  })

  it('27. 成员列表第 2 页拿失败：本轮不踢、不按「离开」处理', async () => {
    await setup()
    member(1)
    member(2)
    member(3)
    await seed(1)
    await store.saveMembers([newMemberRecord(IDS.guild, U(9), env.clock.now - H)]) // not in KOOK any more
    await setMemberCount(50)
    env.kook.forcePageSize = 2
    env.kook.failPage = 2
    await guard.patrol()
    expect(hasMember(1)).toBe(true)
    expect((await rec(9))!.leftAt).toBeNull()
    expect(await reports()).toContain('成员列表没读全')
    env.kook.failPage = null
    await guard.patrol()
    expect((await rec(9))!.leftAt).toBe(env.clock.now)
    expect(hasMember(1)).toBe(false)
  })

  it('28. 离开后回来倒计时不重置；被机器人踢的回来按新人重来；丢了离开事件由完整巡检补上', async () => {
    await setup()
    member(1)
    member(2)
    await seed(1, { deadline: env.clock.now + 30 * H, deadlineStart: env.clock.now - 18 * H, finalRemindedAt: null })
    await env.kookLeave(U(1))
    expect((await rec(1))!.leftAt).toBe(env.clock.now)
    advance(H)
    await env.kookJoin(U(1))
    const back = (await rec(1))!
    expect(back.leftAt).toBeNull()
    expect(back.deadline).toBe(env.clock.now - H + 30 * H)

    await seed(2, { kickedByBot: true, leftAt: env.clock.now - 5 * H, everLinked: false })
    await env.kookJoin(U(2))
    const again = (await rec(2))!
    expect(again.kickedByBot).toBe(false)
    expect(again.firstSeenAt).toBe(env.clock.now)
    expect(again.deadline).toBe(env.clock.now + 48 * H)

    // 29h: left and came back once more: not a new person this time
    const first = again.deadline
    advance(2 * H)
    await env.kookLeave(U(2))
    await env.kookJoin(U(2))
    expect((await rec(2))!.deadline).toBe(first)

    // a leave event that never arrived
    await store.saveMembers([newMemberRecord(IDS.guild, U(3), env.clock.now - H)])
    await guard.patrol()
    expect((await rec(3))!.leftAt).toBe(env.clock.now)
  })

  it('29. joined_at 是秒级数值：改用收到事件的时间，不会立刻踢；合理的毫秒值照用', async () => {
    await setup()
    member(1)
    member(2)
    await env.kookJoin(U(1), { joinedAt: Math.floor(env.clock.now / 1000) })
    const r = (await rec(1))!
    expect(r.firstSeenAt).toBe(env.clock.now)
    expect(r.deadline).toBe(env.clock.now + 48 * H)
    expect(hasMember(1)).toBe(true)
    await env.kookJoin(U(2), { joinedAt: env.clock.now - 3 * H })
    expect((await rec(2))!.firstSeenAt).toBe(env.clock.now - 3 * H)
  })

  it('29a. 上线时 40 个老成员同时到期：熔断；冷静期满后还是这 40 人 → 已放行，按 kickPerHour 每小时 10 人踢完', async () => {
    await setup()
    fillWithBots(260)
    for (let i = 1; i <= 40; i++) {
      member(i)
      await seed(i)
    }
    await guard.patrol()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
    advance(6 * H + MIN)
    await guard.patrol()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(10)
    for (let round = 2; round <= 4; round++) {
      advance(61 * MIN)
      await guard.tick()
      expect(env.kook.calling('kickoutGuildUser'), `round ${round}`).toHaveLength(round * 10)
    }
    expect([...env.kook.members.keys()].filter((id) => !env.kook.members.get(id)!.bot)).toHaveLength(0)
    expect(await store.countAudit(['hold'], 0)).toBe(1) // never tripped again
  })

  it('29b. 停机 3 天后重启：过期但没发过最后提醒的人顺延到「现在 + 12 小时」并提醒，提醒里的剩余时间是正数', async () => {
    await setup()
    member(1)
    member(2)
    await setMemberCount(50)
    for (const n of [1, 2]) await seed(n, { deadline: env.clock.now - 48 * H, deadlineStart: env.clock.now - 96 * H, finalRemindedAt: null })
    await guard.tick()
    for (const n of [1, 2]) {
      expect((await rec(n))!.deadline).toBe(env.clock.now + 12 * H)
      expect(env.kook.directTo(U(n)).join()).toContain('还剩 12 小时')
      expect(hasMember(n)).toBe(true)
    }
  })

  it('29c. 正在倒计时的人关联后再解绑：到期时间不变', async () => {
    await setup()
    member(1)
    await seed(1, { deadline: env.clock.now + 30 * H, deadlineStart: env.clock.now - 18 * H, finalRemindedAt: null })
    const deadline = (await rec(1))!.deadline
    env.aa.set(TEST.memberGroup, Q(1), DENY_NO_ACCESS)
    await env.kookMessage(U(1), '绑定')
    await env.qqGroupMessage(Q(1), /KOOK-[A-Z0-9]{6}/.exec(env.kook.directTo(U(1)).pop()!)![0])
    expect((await rec(1))!.deadline).toBe(deadline)
    await env.kookMessage(U(1), '解绑')
    expect((await rec(1))!.deadline).toBe(deadline)
  })

  it('29d. 机器人被移出另一个服务器：不暂停；移出本服务器：自动暂停并报警', async () => {
    await setup()
    await env.kookBotRemoved('9999999999')
    expect(guard.paused).toBe(false)
    await env.kookBotRemoved(IDS.guild)
    expect(guard.paused).toBe(true)
    expect(await reports()).toContain('移出')
  })

  it('29e. 熔断计数跨轮询周期累计：120 条逐批到达的 recheck 事件让 40 人变成 deny，也会熔断', async () => {
    await setup()
    await setMemberCount(300)
    await store.setKv(kvKeys.cursor(env.aa.baseUrl), 0)
    const qqs: string[] = []
    for (let i = 1; i <= 40; i++) {
      member(i, { roles: [ROLE.member] })
      await link(i)
      qqs.push(Q(i))
    }
    env.aa.setMany(TEST.memberGroup, qqs, DENY_NO_ACCESS)
    for (let batch = 0; batch < 10; batch++) {
      for (let k = 0; k < 3; k++) for (let j = 0; j < 4; j++) env.aa.addEvent('recheck', qqs[batch * 4 + j])
      await guard.pollEvents()
    }
    expect(env.kook.calling('revokeGuildRole')).toHaveLength(4) // first poll: 4 <= 5; second: 4 + 4 > 5
    expect(await store.getKv(kvKeys.hold(IDS.guild))).toBeTruthy()
    expect(count(await reports(), '收回「成员」身份组熔断')).toBe(1)
  })

  it('29f. 某个小群在 AA 停用（404）：只有这个身份组不动，「成员」和踢人照常', async () => {
    await setup()
    member(1, { roles: [ROLE.a] })
    await link(1)
    env.aa.allow(TEST.memberGroup, Q(1))
    env.aa.allow(TEST.groupB, Q(1))
    env.aa.failGroup(TEST.groupA, { status: 404, body: '{"ok":false,"error":"unknown_group"}' })
    member(2)
    await seed(2)
    await guard.patrol()
    expect(rolesOf(1).sort()).toEqual([ROLE.a, ROLE.member, ROLE.b].sort())
    expect(hasMember(2)).toBe(false)
  })

  it('29g. 刚关联的人 5 分钟内换了 QQ：马上重新判定，不等巡检', async () => {
    await setup()
    member(1)
    env.aa.allow(TEST.memberGroup, Q(1))
    env.aa.deny(TEST.memberGroup, Q(2), 'NO_ACCESS')
    await env.kookMessage(U(1), '绑定')
    await env.qqGroupMessage(Q(1), /KOOK-[A-Z0-9]{6}/.exec(env.kook.directTo(U(1)).pop()!)![0])
    expect(rolesOf(1)).toEqual([ROLE.member])
    advance(5 * MIN)
    await env.kookMessage(U(1), '绑定')
    await env.qqGroupMessage(Q(2), /KOOK-[A-Z0-9]{6}/.exec(env.kook.directTo(U(1)).pop()!)![0])
    expect(rolesOf(1)).toEqual([])
    expect((await rec(1))!.deadlineWhy).toBe('denied')
  })
})

// ---------------------------------------------------------------- 换绑端到端

describe('4. 换绑端到端', () => {
  it('旧账号被收身份组、倒计时 48 小时、收到通知，审计和运维报告都有；47 小时时没被踢，新账号拿到身份组', async () => {
    await setup()
    member(1, { roles: [ROLE.member] })
    member(2)
    await link(1, Q(1))
    env.aa.allow(TEST.memberGroup, Q(1))
    await env.kookMessage(U(2), '绑定')
    const code = /KOOK-[A-Z0-9]{6}/.exec(env.kook.directTo(U(2)).pop()!)![0]
    await env.qqGroupMessage(Q(1), code)
    expect(rolesOf(1)).toEqual([ROLE.member]) // not replaced yet
    await env.qqPrivate(Q(1), `确认 ${code}`)
    expect(rolesOf(1)).toEqual([])
    expect(rolesOf(2)).toEqual([ROLE.member])
    const start = env.clock.now
    expect((await rec(1))!.deadline).toBe(start + 48 * H)
    expect(env.kook.directTo(U(1)).join()).toContain('转到别的 KOOK 账号')
    expect(await store.countAudit(['transfer'], 0)).toBe(1)
    expect(await reports()).toContain('换绑')
    advance(36 * H)
    await guard.tick()
    advance(11 * H)
    await guard.tick()
    expect(hasMember(1)).toBe(true)
  })
})

// ---------------------------------------------------------------- 事件、重载、配置

describe('30-33. 事件游标、重载、换服务器、配置核对', () => {
  it('30. recheck 只重判关联了这个 QQ 的人；游标存库、重载后继续；第一次只记游标再巡检', async () => {
    await setup()
    member(1)
    member(2)
    await link(1)
    await link(2)
    env.aa.deny(TEST.memberGroup, Q(1))
    env.aa.deny(TEST.memberGroup, Q(2))
    env.aa.addEvent('recheck', Q(5)) // old event
    await guard.pollEvents() // first run: only remember the newest id, then patrol
    await guard.patrolIdle()
    expect(await store.getKv(kvKeys.cursor(env.aa.baseUrl))).toBe(1)

    env.aa.allow(TEST.memberGroup, Q(1))
    env.aa.allow(TEST.memberGroup, Q(2))
    const before = env.aa.checkBodies().length
    env.aa.addEvent('recheck', Q(1))
    await guard.pollEvents()
    expect(env.aa.checkBodies(TEST.memberGroup).slice(before === 0 ? 0 : -1)[0].qqs).toEqual([Q(1)])
    expect(rolesOf(1)).toEqual([ROLE.member])
    expect(rolesOf(2)).toEqual([])
    expect(await store.getKv(kvKeys.cursor(env.aa.baseUrl))).toBe(2)

    guard.dispose()
    guard = newGuard(config)
    await guard.ready
    const checks = env.aa.checkBodies().length
    await guard.pollEvents()
    expect(env.aa.checkBodies().length).toBe(checks) // nothing new: nothing re-judged
  })

  it('30. AA 暂时拉不到事件或判定失败时，游标不前进，下一轮重试', async () => {
    await setup()
    member(1)
    await link(1)
    env.aa.allow(TEST.memberGroup, Q(1))
    await store.setKv(kvKeys.cursor(env.aa.baseUrl), 0)
    env.aa.addEvent('recheck', Q(1))
    env.aa.failGroup(TEST.memberGroup, { status: 500, body: '{"ok":false,"error":"internal_error"}' }, 1)
    await guard.pollEvents()
    expect(await store.getKv(kvKeys.cursor(env.aa.baseUrl))).toBe(0)
    await guard.pollEvents()
    expect(await store.getKv(kvKeys.cursor(env.aa.baseUrl))).toBe(1)
    expect(rolesOf(1)).toEqual([ROLE.member])
  })

  it('31. 重载后：倒计时、提醒记录、关联、暂停、冷静状态都还在', async () => {
    await setup()
    member(1)
    await link(1)
    await seed(1, { finalRemindedAt: env.clock.now - 3 * H })
    const hold: HoldState = { since: env.clock.now, until: env.clock.now + 6 * H, blocks: 'kick', blocked: [U(1)], note: 'x' }
    await store.setKv(kvKeys.hold(IDS.guild), hold)
    await guard.pause('operator:test')
    guard.dispose()
    const again = newGuard(config)
    extraGuards.push(again)
    await again.ready
    expect(again.paused).toBe(true)
    expect((await rec(1))!.finalRemindedAt).toBe(env.clock.now - 3 * H)
    expect((await store.linkByKook(U(1)))!.qq).toBe(Q(1))
    expect(await again.statusReport()).toContain('熔断冷静中')
  })

  it('32. 换 guildId：旧服务器的暂停、冷静状态和倒计时不影响新服务器', async () => {
    await setup()
    member(1)
    await seed(1)
    await store.setKv(kvKeys.hold(IDS.guild), { since: 1, until: env.clock.now + H, blocks: 'both', blocked: [], note: '' })
    await guard.pause('operator:test')
    const other = '2000000555'
    const guard2 = newGuard({ ...config, guildId: other })
    extraGuards.push(guard2)
    await guard2.ready
    expect(guard2.paused).toBe(false)
    expect(await store.getKv(kvKeys.hold(other))).toBeUndefined()
    expect(await store.member(other, U(1))).toBeNull()
    expect(await guard2.statusReport()).not.toContain('熔断冷静中')
  })

  it('33. memberAaGroup 是 role 群 → 配置错误、什么都不做；roleMap 里的群在 AA 停用 → 该项 ❌、该项不动', async () => {
    await setup({ memberAaGroup: TEST.groupA, roleMap: [{ roleId: TEST.roleB, aaGroup: TEST.groupB, note: 'B' }] })
    member(1, { roles: [] })
    await link(1)
    const text = await guard.patrol()
    expect(text).toContain('没有巡检')
    expect(env.kook.writes()).toHaveLength(0)
    expect(await guard.statusReport()).toContain('❌ 成员')
    guard.dispose()
    await env.stop()

    await setup()
    env.aa.removeGroup(TEST.groupA)
    member(1, { roles: [ROLE.a] })
    await link(1)
    env.aa.allow(TEST.memberGroup, Q(1))
    env.aa.allow(TEST.groupB, Q(1))
    await guard.patrol()
    expect(rolesOf(1).sort()).toEqual([ROLE.a, ROLE.member, ROLE.b].sort())
    const status = await guard.statusReport()
    expect(status).toContain('❌ 身份组 A')
    expect(status).toContain('✅ 成员')
  })

  it('33. roleMap 含「成员」身份组 / 重复 → 配置错误，什么都不做', async () => {
    await setup({ roleMap: [{ roleId: TEST.memberRole, aaGroup: TEST.groupA, note: 'x' }] })
    member(1)
    expect(guard.configErrors().length).toBeGreaterThan(0)
    await env.kookMessage(U(1), '绑定')
    expect(env.kook.directTo(U(1))).toHaveLength(0)
    expect(await guard.patrol()).toContain('配置错误')
    expect(env.aa.requests).toHaveLength(0)
    expect(env.kook.writes()).toHaveLength(0)
  })
})

describe('34. 管理命令', () => {
  const reply = () => env.qqBot.sent.map((m) => m.text)

  it('非 operators 不回应；operators 在私聊和 reportTo 群里可用，其他群不回应', async () => {
    await setup()
    await env.qqPrivate(Q(1), 'kookaa.status')
    expect(reply()).toHaveLength(0)
    await env.qqGroupMessage(OPERATOR, 'kookaa.status', { groupId: '55555' })
    expect(reply()).toHaveLength(0)
    await env.qqPrivate(OPERATOR, 'kookaa.status')
    expect(reply().join()).toContain('模式：enforce')
    await env.qqGroupMessage(OPERATOR, 'kookaa.status', { groupId: TEST.reportGroup })
    expect(reply().length).toBeGreaterThanOrEqual(2)
  })

  it('参数不带前缀被拒；unlink 不加 -y 不执行，60 秒内加 -y 才执行，过期或没有预览都不执行', async () => {
    await setup()
    member(1)
    await link(1)
    await env.qqPrivate(OPERATOR, `kookaa.check ${U(1)}`)
    expect(reply().pop()).toContain('前缀')
    await env.qqPrivate(OPERATOR, `kookaa.unlink kook:${U(1)} -y`)
    expect(reply().pop()).toContain('请先发')
    expect(await store.linkByKook(U(1))).not.toBeNull()
    await env.qqPrivate(OPERATOR, `kookaa.unlink kook:${U(1)}`)
    const preview = reply().pop()!
    expect(preview).toContain('60 秒')
    expect(preview).toContain('10****01')
    expect(await store.linkByKook(U(1))).not.toBeNull()
    advance(61_000)
    await env.qqPrivate(OPERATOR, `kookaa.unlink kook:${U(1)} -y`)
    expect(await store.linkByKook(U(1))).not.toBeNull()
    await env.qqPrivate(OPERATOR, `kookaa.unlink qq:${Q(1)}`)
    await env.qqPrivate(OPERATOR, `kookaa.unlink qq:${Q(1)} -y`)
    expect(await store.linkByKook(U(1))).toBeNull()
    expect(await store.countAudit(['unlink'], 0)).toBe(1)
  })

  it('check 只看不改，pause / resume / kicknow / patrol 可用', async () => {
    await setup()
    member(1)
    await link(1)
    env.aa.allow(TEST.memberGroup, Q(1))
    await env.qqPrivate(OPERATOR, `kookaa.check qq:${Q(1)}`)
    const text = reply().pop()!
    expect(text).toContain(Q(1))
    expect(text).toContain('合格')
    expect(env.kook.writes()).toHaveLength(0)
    await env.qqPrivate(OPERATOR, 'kookaa.pause')
    expect(guard.paused).toBe(true)
    await env.qqPrivate(OPERATOR, 'kookaa.resume')
    expect(guard.paused).toBe(false)
    await guard.patrolIdle()
    await env.qqPrivate(OPERATOR, 'kookaa.kicknow')
    expect(reply().pop()).toContain('没有熔断')
    await env.qqPrivate(OPERATOR, 'kookaa.patrol')
    expect(reply().pop()).toContain('KOOK 巡检')
  })

  it('kicknow：放行冷静期，被拦住的人按 kickPerHour 继续处理', async () => {
    await setup()
    fillWithBots(292)
    for (let i = 1; i <= 8; i++) {
      member(i)
      await seed(i, { finalRemindedAt: null })
    }
    await guard.patrol() // 8 people expired and none had a final reminder: all are extended, none kicked, no breaker
    expect(await store.getKv(kvKeys.hold(IDS.guild))).toBeUndefined()
    // now with final reminders sent long ago, 8 are due: breaker
    advance(14 * H)
    await guard.patrol()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
    expect(await store.getKv(kvKeys.hold(IDS.guild))).toBeTruthy()
    await env.qqPrivate(OPERATOR, 'kookaa.kicknow')
    expect(reply().pop()).toContain('已放行')
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(8)
    expect(await store.countAudit(['release'], 0)).toBeGreaterThanOrEqual(1)
  })
})

describe('7. 状态命令不调 AA', () => {
  it('「状态」连发 20 次，AA 一次都没被调用', async () => {
    await setup()
    member(1)
    await link(1)
    for (let i = 0; i < 20; i++) await env.kookDirect(U(1), '状态')
    expect(env.aa.checkBodies()).toHaveLength(0)
  })
})

// ---------------------------------------------------------------- 审查后修复（0.1.0 复核）

describe('F1. 熔断状态不被无关批次清掉', () => {
  it('熔断后来一个 join / link / event 批次：hold 仍在、没有「熔断已解除」；冷静期满后巡检放行同一批', async () => {
    await setup()
    fillWithBots(292)
    for (let i = 1; i <= 8; i++) {
      member(i)
      await seed(i)
    }
    await guard.patrol()
    const hold = (await store.getKv<HoldState>(kvKeys.hold(IDS.guild)))!
    expect(hold.blocked).toHaveLength(8)
    // 一个无关的新人进服、一个人换绑、一条 AA 事件：都不碰 hold
    member(50)
    await env.kookJoin(U(50))
    await link(51)
    member(51)
    await guard.tick({ extraIds: [U(50)] })
    expect(await store.getKv<HoldState>(kvKeys.hold(IDS.guild))).toEqual(hold)
    expect(await reports()).not.toContain('熔断已解除')
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
    // 冷静期满：巡检放行同一批
    advance(6 * H + MIN)
    await guard.patrol()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(8)
    expect(await reports()).toContain('冷静期结束')
  })
})

describe('F2. 切换模式 / 恢复 / 回来之后，已过期的人先补提醒再踢', () => {
  const lastReminders = (n: number) => env.kook.directTo(U(n)).filter((t) => t.includes('还剩 12 小时'))

  it('sync 阶段已发过最后提醒且已过期 → 切到 enforce：12 小时内不踢并收到新的「还剩 12 小时」', async () => {
    await setup({ mode: 'sync' })
    member(1)
    await setMemberCount(50)
    await seed(1) // 已过期，最后提醒是 14 小时前发的
    await guard.patrol()
    expect(hasMember(1)).toBe(true)
    config.mode = 'enforce'
    advance(MIN)
    await guard.patrol()
    expect(hasMember(1)).toBe(true)
    expect(lastReminders(1)).toHaveLength(1)
    expect((await rec(1))!.deadline).toBe(env.clock.now + 12 * H)
    advance(11 * H)
    await guard.tick()
    expect(hasMember(1)).toBe(true)
    advance(H + 2 * MIN)
    await guard.tick()
    expect(hasMember(1)).toBe(false)
  })

  it('pause 72 小时后 resume：已发过提醒且已过期的人也先补提醒，不立刻踢', async () => {
    await setup()
    member(1)
    await setMemberCount(50)
    await seed(1)
    await guard.pause('operator:test')
    advance(72 * H)
    await guard.resume('operator:test')
    await guard.patrolIdle()
    expect(hasMember(1)).toBe(true)
    expect(lastReminders(1)).toHaveLength(1)
    expect((await rec(1))!.deadline).toBe(env.clock.now + 12 * H)
  })

  it('配置错误 / off 之后恢复：同样先补提醒', async () => {
    await setup({ mode: 'off' })
    member(1)
    await setMemberCount(50)
    await seed(1)
    await guard.patrol() // off: nothing, but remembered as "was not running"
    config.mode = 'enforce'
    advance(3 * H)
    await guard.patrol()
    expect(hasMember(1)).toBe(true)
    expect(lastReminders(1)).toHaveLength(1)
  })

  it('离开后过期再回来：回来这一轮补提醒，不立刻踢', async () => {
    await setup()
    member(1)
    await setMemberCount(50)
    await seed(1)
    await env.kookLeave(U(1))
    expect((await rec(1))!.leftAt).not.toBeNull()
    await env.kookJoin(U(1))
    expect(hasMember(1)).toBe(true)
    expect(lastReminders(1)).toHaveLength(1)
    expect((await rec(1))!.deadline).toBe(env.clock.now + 12 * H)
  })

  it('正常流程已顺延过几分钟，离开、过期后回来：仍收到新的「还剩 12 小时」，12 小时内不踢；再离开再回来不再顺延', async () => {
    await setup()
    member(1)
    await setMemberCount(50)
    const now = env.clock.now
    await store.saveMembers([{ ...newMemberRecord(IDS.guild, U(1), now - 5 * 24 * H), deadline: now + 12 * H + 5 * MIN, deadlineStart: now - 36 * H + 5 * MIN, deadlineWhy: 'new', reason: 'NOT_LINKED' } as MemberRecord])
    await guard.tick()
    advance(10 * MIN)
    await guard.tick() // 还剩 11h55m：最后提醒 + 顺延几分钟，用掉正常额度
    const r1 = (await rec(1))!
    expect(r1.extendedAt).not.toBeNull()
    expect(r1.returnExtendedAt).toBeNull()
    expect(lastReminders(1)).toHaveLength(1)

    await env.kookLeave(U(1))
    advance(3 * 24 * H)
    await env.kookJoin(U(1))
    const r2 = (await rec(1))!
    expect(r2.deadline).toBe(env.clock.now + 12 * H)
    expect(r2.returnExtendedAt).toBe(env.clock.now)
    expect(lastReminders(1)).toHaveLength(2)
    expect(lastReminders(1)[1]).not.toContain('1970')
    advance(70 * MIN)
    await guard.tick()
    expect(hasMember(1)).toBe(true)
    advance(10 * H + 40 * MIN)
    await guard.tick()
    expect(hasMember(1)).toBe(true) // 回来才 11 小时 50 分，还没到期
    advance(20 * MIN)
    await guard.tick()
    expect(hasMember(1)).toBe(false)
  })

  it('回来顺延每次倒计时只有一次：再离开、过期、回来，不再顺延', async () => {
    await setup()
    member(1)
    await setMemberCount(50)
    await seed(1)
    await env.kookLeave(U(1))
    await env.kookJoin(U(1))
    const r1 = (await rec(1))!
    const firstReturn = r1.returnExtendedAt
    expect(firstReturn).toBe(env.clock.now)
    await env.kookLeave(U(1))
    advance(2 * 24 * H)
    await env.kookJoin(U(1))
    const r2 = (await rec(1))!
    expect(r2.returnExtendedAt).toBe(firstReturn)
    expect(r2.deadline).toBe(r1.deadline)
  })
})

describe('F3. 关联快照过期不能导致误踢', () => {
  it('judge 期间有人刚完成关联：这一轮不踢这个人（锁内重读关联，不一致就留给下一轮）', async () => {
    await setup()
    await setMemberCount(50)
    member(1)
    member(2)
    await link(2)
    env.aa.allow(TEST.memberGroup, Q(2))
    await seed(1) // 没关联、已过期、最后提醒早已发过：本来该踢
    const original = guard.aa.checkMany.bind(guard.aa)
    ;(guard.aa as any).checkMany = async (...args: any[]) => {
      const result = await (original as any)(...args)
      await store.setLink(U(1), Q(1), env.clock.now) // 人在 judge 期间发出了验证码
      return result
    }
    await guard.patrol()
    expect(hasMember(1)).toBe(true)
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
    expect(env.kook.calling('revokeGuildRole')).toHaveLength(0)
  })

  it('踢人前再读一次关联：这时才有关联（或 QQ 变了）就不踢，日志一行', async () => {
    await setup()
    await setMemberCount(50)
    member(1)
    await seed(1)
    const original = guard.kookClient.getMember.bind(guard.kookClient)
    ;(guard.kookClient as any).getMember = async (...args: any[]) => {
      const result = await (original as any)(...args)
      await store.setLink(U(1), Q(1), env.clock.now) // 踢人前确认之后、真正踢之前
      return result
    }
    await guard.patrol()
    expect(hasMember(1)).toBe(true)
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
  })
})

describe('F5. 写失败的记录：只记 KOOK 明确拒绝的，24 小时后再试', () => {
  const grantsOf = (n: number) => env.kook.calling('grantGuildRole').filter((c) => c.params.user_id === U(n))
  const allowed = async (n: number) => {
    member(n)
    await link(n)
    env.aa.allow(TEST.memberGroup, Q(n), null)
  }

  it('HTTP 5xx 和网络错误不记失败：下一轮照样重试，成功后身份组到位', async () => {
    await setup({ nicknameSync: false })
    await allowed(1)
    env.kook.fail('grantGuildRole', { status: 500 }, 1)
    await guard.patrol()
    expect(rolesOf(1)).toEqual([])
    env.kook.fail('grantGuildRole', { code: 'ECONNRESET' }, 1)
    await guard.patrol()
    expect(rolesOf(1)).toEqual([])
    await guard.patrol()
    expect(rolesOf(1)).toEqual([ROLE.member])
    expect(grantsOf(1)).toHaveLength(3)
    expect(await reports()).not.toContain('之后不再重试')
  })

  it('KOOK 明确拒绝：记一次、报告一次、之后不重试；24 小时后再试一次，成功就恢复', async () => {
    await setup({ nicknameSync: false })
    await allowed(1)
    env.kook.fail('grantGuildRole', '没有权限', 1)
    await guard.patrol()
    await guard.patrol()
    expect(grantsOf(1)).toHaveLength(1)
    expect(count(await reports(), '给身份组「成员」失败')).toBe(1)
    advance(24 * H + MIN)
    await guard.patrol()
    expect(grantsOf(1)).toHaveLength(2)
    expect(rolesOf(1)).toEqual([ROLE.member])
  })

  it('24 小时后再试仍被拒绝：再报告一次', async () => {
    await setup({ nicknameSync: false })
    await allowed(1)
    env.kook.fail('grantGuildRole', '没有权限', 2)
    await guard.patrol()
    await guard.notifier.flush()
    advance(25 * H)
    await guard.patrol()
    expect(grantsOf(1)).toHaveLength(2)
    expect(count(await reports(), '给身份组「成员」失败')).toBe(2)
  })

  it('一次被拒绝的 grant 之后，同一身份组 revoke 成功会清掉 grant 的记录：deny → allow 后能重新 grant', async () => {
    await setup({ nicknameSync: false })
    await allowed(1)
    env.kook.fail('grantGuildRole', '没有权限', 1)
    await guard.patrol()
    expect(grantsOf(1)).toHaveLength(1)
    env.kook.members.get(U(1))!.roles = [ROLE.member] // 管理员手动给了
    env.aa.set(TEST.memberGroup, Q(1), DENY_NO_ACCESS)
    await guard.patrol() // revoke 成功
    expect(rolesOf(1)).toEqual([])
    env.aa.allow(TEST.memberGroup, Q(1), null)
    await guard.patrol()
    expect(rolesOf(1)).toEqual([ROLE.member])
  })

  it('一轮执行中 KOOK 机器人掉线：立即中止，后面的人一个写操作都不做', async () => {
    await setup({ nicknameSync: false })
    for (const n of [1, 2, 3]) await allowed(n)
    const original = env.kook.internal.grantGuildRole
    env.kook.internal.grantGuildRole = async (p) => {
      const result = await original(p)
      env.kookBot.offline()
      return result
    }
    await guard.patrol()
    expect(env.kook.calling('grantGuildRole')).toHaveLength(1)
    // 掉线不算 KOOK 拒绝：恢复在线后的巡检把剩下的人补齐
    env.kook.internal.grantGuildRole = original
    env.kookBot.online()
    await guard.patrolIdle()
    await guard.patrol()
    for (const n of [1, 2, 3]) expect(rolesOf(n), `user ${n}`).toEqual([ROLE.member])
    expect(await reports()).not.toContain('之后不再重试')
  })
})

describe('F6. 暂停 / 重载立即停止写操作', () => {
  const threeAllowed = async () => {
    for (const n of [1, 2, 3]) {
      member(n)
      await link(n)
      env.aa.allow(TEST.memberGroup, Q(n), null)
    }
  }
  const grantsAfterFirst = (hook: () => Promise<void>) => {
    const original = env.kook.internal.grantGuildRole
    env.kook.internal.grantGuildRole = async (p) => {
      const result = await original(p)
      await hook()
      return result
    }
  }

  it('执行到一半 pause：剩下的人零写操作，已处理的人的记录已保存', async () => {
    await setup({ nicknameSync: false })
    await threeAllowed()
    grantsAfterFirst(async () => { await guard.pause('operator:test') })
    await guard.patrol()
    expect(env.kook.writes().map((c) => c.method)).toEqual(['grantGuildRole'])
    expect(await store.member(IDS.guild, U(1))).not.toBeNull()
    expect((await store.member(IDS.guild, U(1)))!.lastResult).not.toBeNull()
  })

  it('执行到一半 dispose（插件重载）：旧实例不再有写操作', async () => {
    await setup({ nicknameSync: false })
    await threeAllowed()
    grantsAfterFirst(async () => { guard.dispose() })
    await guard.patrol()
    expect(env.kook.writes().map((c) => c.method)).toEqual(['grantGuildRole'])
  })

  it('judge 期间 dispose：整轮不写 KOOK、不写成员记录', async () => {
    await setup({ nicknameSync: false })
    await threeAllowed()
    const original = guard.aa.checkMany.bind(guard.aa)
    ;(guard.aa as any).checkMany = async (...args: any[]) => {
      const result = await (original as any)(...args)
      guard.dispose()
      return result
    }
    await guard.patrol()
    expect(env.kook.writes().map((c) => c.method)).toEqual([])
    expect((await store.members(IDS.guild)).every((r) => r.lastResult === null && r.lastCheckedAt === null)).toBe(true)
  })
})

describe('F8. 已放行的人不算进熔断窗口', () => {
  it('放行后的踢人记 kick-released，不进窗口计数；之后新到期的少数人不会被它们拖进熔断；kickPerHour 照常全算', async () => {
    await setup({ kickPerHour: 12 })
    fillWithBots(260)
    for (let i = 1; i <= 40; i++) {
      member(i)
      await seed(i, { deadline: env.clock.now - 7 * H })
    }
    await guard.patrol()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
    advance(6 * H + MIN)
    await guard.patrol()
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(12)
    expect(await store.countAudit(['kick-released'], 0)).toBe(12)
    expect(await store.countAudit(['kick'], 0)).toBe(0)
    // 下一小时：两个新到期的人（不是被拦的那批）
    advance(61 * MIN)
    for (const n of [101, 102]) {
      member(n)
      await seed(n)
    }
    await guard.tick()
    expect(count(await reports(), '踢人熔断')).toBe(1) // never tripped again
    expect(await store.countAudit(['hold'], 0)).toBe(1)
    // kickPerHour 把已放行的也算进去：这一小时共踢 12 个（先踢到期最早的 = 被放行的）
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(24)
    expect(hasMember(101) && hasMember(102)).toBe(true)
  })

  it('已放行的人被收「成员」记 revoke-member-released，不进收回的窗口', async () => {
    await setup()
    fillWithBots(50)
    for (let i = 1; i <= 8; i++) {
      member(i, { roles: [ROLE.member] })
      await link(i)
      env.aa.set(TEST.memberGroup, Q(i), DENY_NO_ACCESS)
    }
    await guard.patrol() // 8 > 阈值 → 熔断，一个都不收
    expect(env.kook.calling('revokeGuildRole')).toHaveLength(0)
    advance(6 * H + MIN)
    await guard.patrol()
    expect(env.kook.calling('revokeGuildRole')).toHaveLength(8)
    expect(await store.countAudit(['revoke-member-released'], 0)).toBe(8)
    expect(await store.countAudit(['revoke-member'], 0)).toBe(0)
  })
})

describe('F10. 非巡检路径不刷屏', () => {
  it('AA 无法判断（review）的人：tick / event 每 10 分钟来一次，运维报告里一条都不推；巡检汇总一天最多提一次', async () => {
    await setup()
    member(1)
    await link(1)
    env.aa.review(TEST.memberGroup, Q(1))
    for (let i = 0; i < 6; i++) {
      await guard.tick({ extraIds: [U(1)] })
      advance(10 * MIN)
    }
    expect(await reports()).not.toContain('AA 无法判断')
    guard.notifier.history.length = 0
    await guard.patrol()
    expect(count(await reports(), 'AA 无法判断')).toBe(1)
    guard.notifier.history.length = 0
    advance(2 * H)
    await guard.patrol()
    expect(await reports()).not.toContain('AA 无法判断') // same person + same reason, same day
    guard.notifier.history.length = 0
    advance(24 * H)
    await guard.patrol()
    expect(count(await reports(), 'AA 无法判断')).toBe(1)
  })

  it('非巡检路径只推新出现的写入失败（同一个失败不重复推）', async () => {
    await setup({ nicknameSync: false })
    member(1)
    await link(1)
    env.aa.allow(TEST.memberGroup, Q(1), null)
    env.kook.fail('grantGuildRole', '没有权限', 5)
    for (let i = 0; i < 3; i++) {
      await guard.tick({ extraIds: [U(1)] })
      advance(10 * MIN)
    }
    expect(count(await reports(), '给身份组「成员」失败')).toBe(1)
  })
})

describe('F11. 最后提醒发不出去', () => {
  it('同一次倒计时只顺延一次、写一条审计；之后每 10 分钟不再顺延，也不会被踢；报告里说一次；能发了就补发', async () => {
    await setup()
    member(1)
    await setMemberCount(50)
    await seed(1, { finalRemindedAt: null, deadline: env.clock.now + 11 * H, deadlineStart: env.clock.now - 37 * H })
    env.kook.dmBlocked.add(U(1))
    env.kook.fail('createMessage', '没有权限', 1000)
    await guard.tick()
    const first = (await rec(1))!
    expect(first.deadline).toBe(env.clock.now + 12 * H)
    for (let i = 0; i < 6; i++) {
      advance(10 * MIN)
      await guard.tick()
    }
    expect((await rec(1))!.deadline).toBe(first.deadline)
    expect(await store.countAudit(['countdown-extend'], 0)).toBe(1)
    expect(count(await reports(), '最后提醒发不出去')).toBe(1)
    advance(13 * H)
    await guard.tick()
    expect(hasMember(1)).toBe(true) // 没送达最后提醒：不踢
    env.kook.dmBlocked.delete(U(1))
    await guard.tick()
    expect((await rec(1))!.finalRemindedAt).toBe(env.clock.now)
  })
})

describe('F2 x F11. 回来的人最后提醒发不出去', () => {
  it('回来时私聊和频道都失败：不报「不会被移出」之外的错话，12 / 24 小时后都不踢；送达后满 1 小时才踢', async () => {
    await setup()
    member(1)
    await setMemberCount(50)
    await seed(1)
    await env.kookLeave(U(1))
    env.kook.dmBlocked.add(U(1))
    env.kook.fail('createMessage', '没有权限', 1000)
    await env.kookJoin(U(1))
    expect(hasMember(1)).toBe(true)
    expect((await rec(1))!.finalRemindedAt).toBeNull()
    for (const h of [11, 13, 24]) {
      advance(h * H)
      await guard.tick()
      expect(hasMember(1), `after +${h}h`).toBe(true)
    }
    env.kook.dmBlocked.delete(U(1))
    env.kook.fail('createMessage', '', 0)
    await guard.tick()
    expect((await rec(1))!.finalRemindedAt).toBe(env.clock.now)
    advance(30 * MIN)
    await guard.tick()
    expect(hasMember(1)).toBe(true)
    advance(31 * MIN)
    await guard.tick()
    expect(hasMember(1)).toBe(false)
  })

  it('反复离开再回来不会反复顺延：到期后最多多拿一次 12 小时', async () => {
    await setup()
    member(1)
    await setMemberCount(50)
    await seed(1)
    await env.kookLeave(U(1))
    await env.kookJoin(U(1))
    const first = (await rec(1))!.deadline
    expect(first).toBe(env.clock.now + 12 * H)
    for (let i = 0; i < 3; i++) {
      advance(11 * H)
      await env.kookLeave(U(1))
      await env.kookJoin(U(1))
      expect((await rec(1))!.deadline, `round ${i}`).toBe(first)
    }
    advance(2 * H)
    await guard.tick()
    expect(hasMember(1)).toBe(false)
  })
})

describe('F5 x F11. 处理某人时 KOOK 掉线', () => {
  it('收身份组时掉线：同一个人的提醒不算「发不出去」，也不写去重键；之后真发不出去时仍会报一次', async () => {
    await setup({ nicknameSync: false })
    member(1, { roles: [ROLE.member] })
    await link(1)
    env.aa.set(TEST.memberGroup, Q(1), DENY_NO_ACCESS)
    await setMemberCount(50)
    await seed(1, { finalRemindedAt: null, deadline: env.clock.now + 11 * H, deadlineStart: env.clock.now - 37 * H })
    const original = env.kook.internal.revokeGuildRole
    env.kook.internal.revokeGuildRole = async (p) => {
      const result = await original(p)
      env.kookBot.offline()
      return result
    }
    await guard.patrol()
    expect(await reports()).not.toContain('最后提醒发不出去')
    env.kook.internal.revokeGuildRole = original
    env.kookBot.online()
    env.kook.dmBlocked.add(U(1))
    env.kook.fail('createMessage', '没有权限', 1000)
    advance(10 * MIN)
    await guard.tick({ extraIds: [U(1)] })
    expect(count(await reports(), '最后提醒发不出去')).toBe(1)
  })
})

describe('F7. 真实适配器的字段', () => {
  it('服务器主：单人查询（getUserView）没有 is_master，按 ID 和服务器主 ID 比较；第一次先问服务器信息并缓存', async () => {
    await setup()
    member(1, { is_master: true })
    member(2)
    await setMemberCount(50)
    await seed(1)
    await seed(2)
    await guard.tick()
    expect(hasMember(1)).toBe(true) // the owner is never kicked
    expect(hasMember(2)).toBe(false)
    await guard.tick({ extraIds: [U(1)] })
    expect(env.kook.calling('getGuildView')).toHaveLength(1)
  })

  it('读不到服务器主是谁：这一轮不踢任何人', async () => {
    await setup()
    member(1)
    await setMemberCount(50)
    await seed(1)
    env.kook.fail('getGuildView', '服务器繁忙', 100)
    await guard.tick()
    expect(hasMember(1)).toBe(true)
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
  })

  it('机器人被移出服务器：按事件里的 body.guild_id 判断服务器，只认 self_exited_guild / deleted_guild', async () => {
    await setup()
    await env.kookBotRemoved(IDS.guild, 'updated_guild')
    expect(guard.paused).toBe(false)
    await env.kookBotRemoved('9999999999')
    expect(guard.paused).toBe(false)
    await env.kookBotRemoved(IDS.guild, 'deleted_guild')
    expect(guard.paused).toBe(true)
  })
})

describe('F12. check 在群里不露出完整 QQ', () => {
  const reply = () => env.qqBot.sent.map((m) => m.text)

  it('在 reportTo 群里：QQ 打码（包括按 QQ 查的回显）；私聊里显示完整', async () => {
    await setup()
    member(1)
    await link(1)
    env.aa.allow(TEST.memberGroup, Q(1))
    await env.qqGroupMessage(OPERATOR, `kookaa.check kook:${U(1)}`, { groupId: TEST.reportGroup })
    const inGroup = reply().pop()!
    expect(inGroup).toContain('合格')
    expect(inGroup).toContain('10****01')
    expect(inGroup).not.toContain(Q(1))
    await env.qqGroupMessage(OPERATOR, `kookaa.check qq:${Q(9)}`, { groupId: TEST.reportGroup })
    expect(reply().pop()).not.toContain(Q(9))
    await env.qqPrivate(OPERATOR, `kookaa.check kook:${U(1)}`)
    expect(reply().pop()).toContain(Q(1))
  })
})

describe('F13. kicknow 的说法', () => {
  it('回复和命令说明不说「不会立刻踢」；放行的人不顺延，按 kickPerHour 立即开始移出', async () => {
    await setup()
    fillWithBots(292)
    for (let i = 1; i <= 8; i++) {
      member(i)
      await seed(i)
    }
    await guard.patrol()
    expect(await store.getKv(kvKeys.hold(IDS.guild))).toBeTruthy()
    await env.qqPrivate(OPERATOR, 'kookaa.kicknow')
    const text = env.qqBot.sent.at(-1)!.text
    expect(text).not.toContain('不会立刻')
    expect(text).toContain('kickPerHour')
    expect(text).toContain('不再顺延')
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(8)
    await env.qqPrivate(OPERATOR, 'kookaa')
    expect(env.qqBot.sent.at(-1)!.text).toContain('kookaa.kicknow')
    expect(env.qqBot.sent.at(-1)!.text).not.toContain('不会立刻')
  })
})

describe('白名单的另外两种来源：身份组、QQ 号', () => {
  const reply = () => env.qqBot.sent.map((m) => m.text)
  const WL_ROLE = 7000001
  const WL = { whitelistRoles: [String(WL_ROLE)] }

  it('身份组命中：不提醒、不踢，已有的倒计时被清掉', async () => {
    await setup(WL)
    member(1, { roles: [WL_ROLE] })
    member(2)
    await setMemberCount(50)
    await seed(1)
    await seed(2)
    await guard.patrol()
    expect([1, 2].map(hasMember)).toEqual([true, false])
    expect((await rec(1))!.deadline).toBeNull()
    expect(env.kook.directTo(U(1))).toHaveLength(0)
  })

  it('白名单身份组的人，成员身份组照常按 AA 给', async () => {
    await setup(WL)
    member(1, { roles: [WL_ROLE] })
    await link(1)
    env.aa.allow(TEST.memberGroup, Q(1))
    await guard.patrol()
    expect(rolesOf(1).sort()).toEqual([WL_ROLE, ROLE.member].sort())
  })

  it('踢人前实时复核发现刚挂上白名单身份组：不踢', async () => {
    await setup(WL)
    member(1)
    await seed(1)
    env.kook.viewPatch.set(U(1), { roles: [WL_ROLE] })
    await guard.patrol()
    expect(hasMember(1)).toBe(true)
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
  })

  it('踢人前实时复核拿不到身份组（按已离开处理）：不踢', async () => {
    await setup(WL)
    member(1)
    await seed(1)
    env.kook.viewPatch.set(U(1), { roles: undefined })
    await guard.patrol()
    expect(hasMember(1)).toBe(true)
    expect(env.kook.calling('kickoutGuildUser')).toHaveLength(0)
    env.kook.viewPatch.clear()
    await guard.patrol()
    expect(hasMember(1)).toBe(false)
  })

  it('QQ 白名单：绑定后免检；换绑到名单外的 QQ 恢复正常判定', async () => {
    await setup({ qqWhitelist: [Q(1)] })
    member(1)
    await link(1)
    env.aa.set(TEST.memberGroup, Q(1), DENY_NO_ACCESS)
    env.aa.set(TEST.memberGroup, Q(99), DENY_NO_ACCESS)
    await seed(1, { everLinked: true, deadlineWhy: 'denied', reason: 'NO_ACCESS' })
    await guard.patrol()
    expect(hasMember(1)).toBe(true)
    expect((await rec(1))!.deadline).toBeNull()
    await store.setLink(U(1), Q(99), env.clock.now)
    await seed(1, { everLinked: true, deadlineWhy: 'denied', reason: 'NO_ACCESS' })
    await guard.patrol()
    expect(hasMember(1)).toBe(false)
  })

  it('check 说明白名单是哪一种命中的（QQ 号不显示）', async () => {
    await setup({ whitelistRoles: [String(WL_ROLE)], qqWhitelist: [Q(2)], whitelist: [U(3)] })
    env.kook.addRole(WL_ROLE, '友军')
    member(1, { roles: [WL_ROLE] })
    member(2)
    member(3)
    await link(2)
    for (const [n, part] of [[1, '身份组「友军」'], [2, 'QQ 白名单'], [3, 'KOOK ID']] as const) {
      await env.qqPrivate(OPERATOR, `kookaa.check kook:${U(n)}`)
      expect(reply().pop()).toContain(`白名单：${part}`)
    }
  })

  it('从未绑定的人失去白名单身份组：收到首次提醒，倒计时从这一刻起算，当轮不踢', async () => {
    await setup(WL)
    await store.setKv(kvKeys.activeSince(IDS.guild), env.clock.now - 100 * H)
    member(1, { roles: [WL_ROLE] })
    await seed(1, { firstSeenAt: env.clock.now - 90 * H, deadline: null, deadlineStart: null, deadlineWhy: null, finalRemindedAt: null })
    await setMemberCount(50)
    await guard.patrol()
    expect(env.kook.directTo(U(1))).toHaveLength(0)
    const protectedAt = env.clock.now
    env.kook.members.get(U(1))!.roles = []
    advance(H)
    await guard.patrol()
    expect(hasMember(1)).toBe(true)
    expect(env.kook.directTo(U(1))).toHaveLength(1)
    expect(env.kook.directTo(U(1))[0]).toContain('欢迎')
    expect((await rec(1))!.deadline).toBe(protectedAt + 48 * H)
  })

  it('whitelistRoles 里有服务器里不存在的身份组：巡检告警，改对后解除', async () => {
    await setup({ whitelistRoles: ['7000009'] })
    member(1)
    await setMemberCount(50)
    await guard.patrol()
    expect(await reports()).toContain('白名单身份组 7000009 在服务器里不存在')
    expect(await guard.statusReport()).toContain('不存在')
    env.kook.addRole(7000009, '友军')
    await guard.patrol()
    expect(await reports()).toContain('白名单身份组')
    expect(await guard.statusReport()).not.toContain('不存在')
  })

  it('check：KOOK ID 命中时不再查身份组；已离开的人不提示「读不到身份组」', async () => {
    await setup({ whitelistRoles: [String(WL_ROLE)], whitelist: [U(1)] })
    member(1)
    await env.qqPrivate(OPERATOR, `kookaa.check kook:${U(1)}`)
    expect(reply().pop()).toContain('白名单：KOOK ID')
    await env.qqPrivate(OPERATOR, `kookaa.check kook:${U(2)}`)
    expect(reply().pop()).not.toContain('读不到身份组')
  })
})
