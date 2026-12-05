import { describe, expect, it } from 'vitest'
import { breakerThreshold, planBatch, whitelistHit } from '../src/policy'
import { newMemberRecord } from '../src/store'
import type {
  GroupResult, GuildContext, HoldState, KookMember, MemberRecord, PersonInput, PersonPlan, PlanInput, PlanResult, PlanSource, PolicyConfig,
} from '../src/types'

const H = 3_600_000
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0)
const GUILD = '3000000001'
const MEMBER = '2000000001'
const ROLE_A = '2000000002'
const ROLE_B = '2000000003'
const WL_ROLE = '2000000009'

const ALLOW = (card: string | null = null): GroupResult => ({ decision: 'allow', reason: 'OK', card })
const DENY = (reason = 'NO_ACCESS'): GroupResult => ({ decision: 'deny', reason, card: null })
const UNKNOWN = (reason = 'AA_FAILED'): GroupResult => ({ decision: 'unknown', reason, card: null })

function cfg(over: Partial<PolicyConfig> = {}): PolicyConfig {
  return {
    mode: 'enforce', graceMs: 48 * H, remindBeforeMs: 12 * H, memberRoleId: MEMBER,
    roleMap: [{ roleId: ROLE_A, aaGroup: '90001', note: 'a' }, { roleId: ROLE_B, aaGroup: '90002', note: 'b' }],
    whitelist: [], whitelistRoles: [], qqWhitelist: [], nicknameSync: true, keepUnlinkedRoles: true,
    breakerCount: 5, breakerPercent: 10, breakerCooldownMs: 6 * H, kickPerHour: 10, ...over,
  }
}

function member(id: string, over: Partial<KookMember> = {}): KookMember {
  return {
    id, username: `u${id}`, identifyNum: '0001', nickname: null, roles: [], isMaster: false, isBot: false, isAdmin: false,
    joinedAt: null, ...over,
  }
}

function rec(id: string, over: Partial<MemberRecord> = {}): MemberRecord {
  return { ...newMemberRecord(GUILD, id, NOW - 100 * H), ...over }
}

interface PO {
  roles?: string[]
  m?: Partial<KookMember>
  record?: MemberRecord | null
  qq?: string | null
  member?: GroupResult | null
  rr?: Record<string, GroupResult>
  fresh?: boolean
  absent?: boolean
}

function person(id: string, o: PO = {}): PersonInput {
  const qq = o.qq === undefined ? '10001' : o.qq
  return {
    kookId: id,
    member: o.absent ? null : member(id, { roles: o.roles ?? [], ...o.m }),
    record: o.record === undefined ? rec(id) : o.record,
    firstSeenAtHint: NOW,
    qq,
    memberResult: o.member === undefined ? (qq === null ? null : ALLOW()) : o.member,
    roleResults: o.rr ?? {},
    fresh: o.fresh ?? true,
  }
}

function guild(over: Partial<GuildContext> = {}): GuildContext {
  return {
    memberCount: 300, listComplete: true, windowKicks: 0, windowRevokes: 0, kicksLastHour: 0, hold: null, activeSince: NOW - 1000 * H,
    guildId: GUILD, ...over,
  }
}

function run(people: PersonInput[], over: { now?: number; source?: PlanSource; config?: Partial<PolicyConfig>; guild?: Partial<GuildContext> } = {}): PlanResult {
  const input: PlanInput = {
    now: over.now ?? NOW, source: over.source ?? 'patrol', config: cfg(over.config), people, guild: guild(over.guild),
  }
  return planBatch(input)
}

function one(p: PersonInput, over: Parameters<typeof run>[1] = {}): PersonPlan {
  return run([p], over).people[0]
}

const ids = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `${1000000000 + from + i}`)

describe('熔断阈值', () => {
  it('max(1, min(数量, 人数×百分比))', () => {
    const c = { breakerCount: 5, breakerPercent: 10 }
    expect(breakerThreshold(300, c)).toBe(5)
    expect(breakerThreshold(50, c)).toBe(5)
    expect(breakerThreshold(30, c)).toBe(3)
    expect(breakerThreshold(5, c)).toBe(1)
    expect(breakerThreshold(0, c)).toBe(1)
    expect(breakerThreshold(null, c)).toBe(0)
  })
})

describe('模式', () => {
  it('off：全部空动作，原样返回记录', () => {
    const r = run([person('1000000001', { member: DENY() })], { config: { mode: 'off' } })
    const p = r.people[0]
    expect(p.grant).toEqual([]); expect(p.revoke).toEqual([]); expect(p.countdown).toBe('none'); expect(p.kick).toBe(false)
    expect(p.record.deadline).toBeNull()
  })

  it('report：算出将会做的，但不写倒计时、不踢、不提醒，withheld 记 mode', () => {
    const r = run([
      person('1000000001', { roles: [MEMBER, ROLE_A], member: DENY() }),
      person('1000000002', { roles: [], member: ALLOW('甲乙') }),
    ], { config: { mode: 'report' } })
    const [a, b] = r.people
    expect(a.revoke.sort()).toEqual([MEMBER, ROLE_A].sort())
    expect(a.countdown).toBe('none'); expect(a.remind).toBeNull(); expect(a.record.deadline).toBeNull()
    expect(a.withheld).toContain('mode')
    expect(b.grant).toEqual([MEMBER]); expect(b.nickname).toBe('甲乙'); expect(b.withheld).toContain('mode')
    expect(r.counts.grants).toBe(1); expect(r.counts.revokes).toBe(2); expect(r.counts.nicknames).toBe(1)
  })

  it('report：没有记录的人只补 firstSeenAt', () => {
    const p = person('1000000001', { record: null, qq: null })
    const out = one(p, { config: { mode: 'report' } })
    expect(out.record.firstSeenAt).toBe(NOW)
    expect(out.record.deadline).toBeNull()
  })

  it('sync：给收、倒计时、提醒都做，但不踢（到期且提醒过的人记 mode）', () => {
    const start = NOW - 60 * H
    const r = rec('1000000001', { deadline: NOW - 2 * H, deadlineWhy: 'denied', deadlineStart: start, finalRemindedAt: NOW - 5 * H })
    const out = one(person('1000000001', { record: r, member: DENY() }), { config: { mode: 'sync' } })
    expect(out.kick).toBe(false)
    expect(out.withheld).toContain('mode')
    const fresh = one(person('1000000002', { member: DENY(), roles: [MEMBER] }), { config: { mode: 'sync' } })
    expect(fresh.revoke).toEqual([MEMBER]); expect(fresh.countdown).toBe('started'); expect(fresh.remind).toBe('denied')
  })
})

describe('成员群 allow（测试 11）', () => {
  it('给「成员」和 allow 的身份组、收 deny 的、昵称改成 card；不碰配置外身份组', () => {
    const out = one(person('1000000001', {
      roles: ['9999', ROLE_B], member: ALLOW('[IGC] 甲'), rr: { [ROLE_A]: ALLOW(), [ROLE_B]: DENY() },
    }))
    expect(out.outcome).toBe('allowed')
    expect(out.grant.sort()).toEqual([MEMBER, ROLE_A].sort())
    expect(out.revoke).toEqual([ROLE_B])
    expect(out.nickname).toBe('[IGC] 甲')
    expect([...out.grant, ...out.revoke]).not.toContain('9999')
  })

  it('小群 unknown / 没答案：不动', () => {
    const out = one(person('1000000001', { roles: [MEMBER, ROLE_A], member: ALLOW(), rr: { [ROLE_A]: UNKNOWN() } }))
    expect(out.grant).toEqual([]); expect(out.revoke).toEqual([])
    const out2 = one(person('1000000001', { roles: [MEMBER, ROLE_A, ROLE_B], member: ALLOW() }))
    expect(out2.revoke).toEqual([])
  })

  it('昵称：相同不改；nickname 为 null 当作不同；少于 2 或多于 64 个字符跳过；关闭同步不改', () => {
    expect(one(person('1000000001', { roles: [MEMBER], m: { nickname: '甲乙' }, member: ALLOW('甲乙') })).nickname).toBeNull()
    expect(one(person('1000000001', { roles: [MEMBER], m: { nickname: null }, member: ALLOW('甲乙') })).nickname).toBe('甲乙')
    expect(one(person('1000000001', { roles: [MEMBER], member: ALLOW('甲') })).nickname).toBeNull()
    expect(one(person('1000000001', { roles: [MEMBER], member: ALLOW('a'.repeat(64)) })).nickname).toBe('a'.repeat(64))
    expect(one(person('1000000001', { roles: [MEMBER], member: ALLOW('a'.repeat(65)) })).nickname).toBeNull()
    expect(one(person('1000000001', { roles: [MEMBER], member: ALLOW('😀😀') })).nickname).toBe('😀😀')
    expect(one(person('1000000001', { roles: [MEMBER], member: ALLOW(null) })).nickname).toBeNull()
    expect(one(person('1000000001', { roles: [MEMBER], member: ALLOW('甲乙') }), { config: { nicknameSync: false } }).nickname).toBeNull()
  })

  it('allow 清除倒计时（含已放行标记）', () => {
    const r = rec('1000000001', { deadline: NOW + 5 * H, deadlineWhy: 'denied', deadlineStart: NOW - H, releasedKick: true, finalRemindedAt: NOW - 100 })
    const out = one(person('1000000001', { record: r, roles: [MEMBER], member: ALLOW() }))
    expect(out.countdown).toBe('cleared')
    expect(out.record.deadline).toBeNull(); expect(out.record.releasedKick).toBe(false); expect(out.record.releasedRevoke).toBe(false); expect(out.record.finalRemindedAt).toBeNull()
  })
})

describe('成员群 deny（测试 12）', () => {
  it('收回「成员」和所有 roleMap 身份组，48 小时倒计时，发 denied 提醒；配置外身份组不碰', () => {
    const out = one(person('1000000001', { roles: [MEMBER, ROLE_A, ROLE_B, '9999'], member: DENY() }))
    expect(out.outcome).toBe('denied')
    expect(out.revoke.sort()).toEqual([MEMBER, ROLE_A, ROLE_B].sort())
    expect(out.countdown).toBe('started')
    expect(out.remind).toBe('denied')
    expect(out.record.deadline).toBe(NOW + 48 * H)
    expect(out.record.deadlineWhy).toBe('denied')
    expect(out.record.deadlineStart).toBe(NOW)
    expect(out.record.reason).toBe('NO_ACCESS')
    expect(out.nickname).toBeNull()
  })

  it('已在倒计时：保留到期时间，原因改成 denied，不重发提醒', () => {
    const r = rec('1000000001', { deadline: NOW + 20 * H, deadlineWhy: 'new', deadlineStart: NOW - 28 * H })
    const out = one(person('1000000001', { record: r, member: DENY() }))
    expect(out.countdown).toBe('none')
    expect(out.remind).toBeNull()
    expect(out.record.deadline).toBe(NOW + 20 * H)
    expect(out.record.deadlineWhy).toBe('denied')
  })
})

describe('没有关联（测试 19、29c）', () => {
  it('从没关联过：keepUnlinkedRoles 开则身份组不动；起点 = max(firstSeenAt, activeSince)', () => {
    const r = rec('1000000001', { firstSeenAt: NOW - 500 * H })
    const out = one(person('1000000001', { record: r, qq: null, roles: [MEMBER, ROLE_A] }), { guild: { activeSince: NOW - 10 * H } })
    expect(out.outcome).toBe('unlinked')
    expect(out.revoke).toEqual([])
    expect(out.countdown).toBe('started'); expect(out.remind).toBe('new')
    expect(out.record.deadlineWhy).toBe('new')
    expect(out.record.deadline).toBe(NOW - 10 * H + 48 * H)
    expect(out.record.deadlineStart).toBe(NOW - 10 * H)
    expect(out.record.reason).toBe('NOT_LINKED')
  })

  it('起点取较晚的：firstSeenAt 晚于 activeSince 时用 firstSeenAt；activeSince 为 null 当作现在', () => {
    const r = rec('1000000001', { firstSeenAt: NOW - 3 * H })
    expect(one(person('1000000001', { record: r, qq: null }), { guild: { activeSince: NOW - 10 * H } }).record.deadlineStart).toBe(NOW - 3 * H)
    expect(one(person('1000000001', { record: r, qq: null }), { guild: { activeSince: null } }).record.deadlineStart).toBe(NOW)
  })

  it('keepUnlinkedRoles 关：全收回', () => {
    const out = one(person('1000000001', { qq: null, roles: [MEMBER, ROLE_A, '9999'] }), { config: { keepUnlinkedRoles: false } })
    expect(out.revoke.sort()).toEqual([MEMBER, ROLE_A].sort())
  })

  it('30 个没关联的老成员（keepUnlinkedRoles 开）：身份组不动、从上线时起算、不会立即踢', () => {
    const r = run(ids(30).map((id) => person(id, { qq: null, roles: [MEMBER], record: rec(id, { firstSeenAt: NOW - 900 * H }) })), { guild: { activeSince: NOW } })
    for (const p of r.people) {
      expect(p.revoke).toEqual([]); expect(p.kick).toBe(false); expect(p.record.deadlineStart).toBe(NOW)
      expect(p.record.deadline).toBe(NOW + 48 * H)
    }
    expect(r.hold).toBeNull()
  })

  it('曾经关联过（解绑）：马上收回全部；没倒计时 → denied 从现在算', () => {
    const r = rec('1000000001', { everLinked: true })
    const out = one(person('1000000001', { record: r, qq: null, roles: [MEMBER, ROLE_A] }))
    expect(out.revoke.sort()).toEqual([MEMBER, ROLE_A].sort())
    expect(out.countdown).toBe('started')
    expect(out.remind).toBe('denied')
    expect(out.record.deadlineWhy).toBe('denied')
    expect(out.record.deadline).toBe(NOW + 48 * H)
  })

  it('29c：正在倒计时、再关联又解绑 → 到期时间不变，不重发提醒', () => {
    const r = rec('1000000001', { everLinked: true, deadline: NOW + 30 * H, deadlineWhy: 'new', deadlineStart: NOW - 18 * H })
    const out = one(person('1000000001', { record: r, qq: null, roles: [] }))
    expect(out.countdown).toBe('none'); expect(out.remind).toBeNull()
    expect(out.record.deadline).toBe(NOW + 30 * H)
    expect(out.record.deadlineWhy).toBe('denied')
  })
})

describe('unknown（测试 13）', () => {
  it('成员群 unknown：什么都不动，不开始也不清除倒计时，note 写原因', () => {
    const r = rec('1000000001', { deadline: NOW + 5 * H, deadlineWhy: 'denied', deadlineStart: NOW - 43 * H })
    const out = one(person('1000000001', { record: r, roles: [MEMBER, ROLE_A], member: UNKNOWN('AA_FAILED'), rr: { [ROLE_A]: DENY() } }))
    expect(out.outcome).toBe('unknown')
    expect(out.grant).toEqual([]); expect(out.revoke).toEqual([]); expect(out.nickname).toBeNull()
    expect(out.countdown).toBe('none'); expect(out.remind).toBeNull(); expect(out.kick).toBe(false)
    expect(out.record.deadline).toBe(NOW + 5 * H)
    expect(out.note).toContain('AA_FAILED')
  })

  it('已关联但没拿到成员群答案（null）也当 unknown', () => {
    const out = one(person('1000000001', { roles: [MEMBER], member: null }))
    expect(out.outcome).toBe('unknown'); expect(out.revoke).toEqual([])
  })
})

describe('受保护的人（测试 24）', () => {
  it('服主、管理员、白名单、机器人：不开始倒计时、不提醒、不踢；允许时身份组照给', () => {
    const cases: PO[] = [{ m: { isMaster: true } }, { m: { isAdmin: true } }, { m: { isBot: true } }]
    for (const c of cases) {
      const out = one(person('1000000001', { ...c, qq: null, roles: [] }))
      expect(out.outcome).toBe('protected'); expect(out.countdown).toBe('none'); expect(out.remind).toBeNull(); expect(out.kick).toBe(false)
    }
    const wl = one(person('1000000001', { member: ALLOW('甲乙') }), { config: { whitelist: ['1000000001'] } })
    expect(wl.grant).toEqual([MEMBER]); expect(wl.nickname).toBe('甲乙')
    const wlDeny = one(person('1000000001', { member: DENY(), roles: [MEMBER] }), { config: { whitelist: ['1000000001'] } })
    expect(wlDeny.revoke).toEqual([MEMBER]); expect(wlDeny.countdown).toBe('none'); expect(wlDeny.remind).toBeNull()
  })

  it('已过期且提醒过的保护对象也不踢；已有倒计时被清掉', () => {
    const r = rec('1000000001', { deadline: NOW - 5 * H, deadlineWhy: 'denied', deadlineStart: NOW - 60 * H, finalRemindedAt: NOW - 20 * H })
    const out = one(person('1000000001', { record: r, member: DENY(), m: { isAdmin: true } }))
    expect(out.kick).toBe(false); expect(out.countdown).toBe('cleared'); expect(out.record.deadline).toBeNull()
  })

  it('机器人没有关联也不被收身份组', () => {
    const out = one(person('1000000001', { qq: null, roles: [MEMBER], m: { isBot: true } }), { config: { keepUnlinkedRoles: false } })
    expect(out.revoke).toEqual([])
  })
})

describe('提醒与顺延（测试 18、20、21、29b）', () => {
  const start = (h: number) => NOW - h * H // 倒计时开始于 h 小时前
  const counting = (hAgo: number, over: Partial<MemberRecord> = {}) =>
    rec('1000000001', { everLinked: true, deadline: start(hAgo) + 48 * H, deadlineWhy: 'denied', deadlineStart: start(hAgo), ...over })
  const deny = (r: MemberRecord) => person('1000000001', { record: r, member: DENY() })

  it('35 小时：还没到最后提醒的时候', () => {
    const out = one(deny(counting(35)))
    expect(out.remind).toBeNull(); expect(out.countdown).toBe('none')
  })

  it('36 小时（剩余刚好 12 小时）：发最后提醒，不顺延', () => {
    const out = one(deny(counting(36)))
    expect(out.remind).toBe('last')
    expect(out.countdown).toBe('none')
    expect(out.record.deadline).toBe(start(36) + 48 * H)
  })

  it('剩余 11 小时：发最后提醒，并顺延到现在 + 12 小时', () => {
    const out = one(deny(counting(37)))
    expect(out.remind).toBe('last'); expect(out.countdown).toBe('extended')
    expect(out.record.deadline).toBe(NOW + 12 * H)
  })

  it('已经过期但没发过最后提醒（停机 / resume / 刚切 enforce）：顺延并提醒，不踢，剩余为正（29b、测试 20、21）', () => {
    const out = one(deny(counting(120)))
    expect(out.remind).toBe('last'); expect(out.countdown).toBe('extended'); expect(out.kick).toBe(false)
    expect(out.record.deadline).toBe(NOW + 12 * H)
    expect(out.withheld).toContain('no-final-reminder')
  })

  it('最后提醒只发一次：这次倒计时已送达就不再给；没送达（finalRemindedAt 为空）会再给', () => {
    expect(one(deny(counting(40, { finalRemindedAt: start(39) }))).remind).toBeNull()
    expect(one(deny(counting(40))).remind).toBe('last')
    // 上一次倒计时的提醒记录不算数
    expect(one(deny(counting(40, { finalRemindedAt: start(60) }))).remind).toBe('last')
  })

  it('没送达后下一轮再给：同一时刻不再顺延；隔一段时间再给也只顺延这一次（没送达就不会被踢）', () => {
    const r = counting(37) // 第一轮：顺延到现在+12h，guard 没写 finalRemindedAt
    const first = one(deny(r))
    const same = one(deny(first.record))
    expect(same.remind).toBe('last'); expect(same.countdown).toBe('none')
    expect(same.record.deadline).toBe(first.record.deadline)
    // F11: 隔一段时间再给：同一次倒计时已经顺延过一次，不再顺延；没送达就不会被踢
    const later = one(deny(first.record), { now: NOW + 600_000 })
    expect(later.remind).toBe('last'); expect(later.kick).toBe(false); expect(later.countdown).toBe('none')
    expect(later.record.deadline).toBe(first.record.deadline)
    const muchLater = one(deny(first.record), { now: NOW + 13 * H })
    expect(muchLater.kick).toBe(false); expect(muchLater.remind).toBe('last'); expect(muchLater.withheld).toContain('no-final-reminder')
  })

  describe('graceHours 调整后的已有倒计时', () => {
    const shorter = { config: { graceMs: 24 * H } }

    it('调小：截止缩到 开始时间 + 新长度，不另外提醒', () => {
      const out = one(deny(counting(10)), shorter) // 原截止 NOW+38h，新截止 NOW+14h，还没到最后提醒的时候
      expect(out.record.deadline).toBe(start(10) + 24 * H)
      expect(out.record.deadline).toBe(NOW + 14 * H)
      expect(out.remind).toBeNull(); expect(out.countdown).toBe('none'); expect(out.kick).toBe(false)
    })

    it('调大：已有的截止不延长', () => {
      const out = one(deny(counting(10)), { config: { graceMs: 96 * H } })
      expect(out.record.deadline).toBe(start(10) + 48 * H)
    })

    it('调小后已经过期、没发过最后提醒：先发最后提醒（并顺延），不踢；提醒送达 1 小时后到期才踢', () => {
      const first = one(deny(counting(30)), shorter) // 新截止是 6 小时前
      expect(first.remind).toBe('last'); expect(first.kick).toBe(false)
      expect(first.record.deadline).toBe(NOW + 12 * H) // 提醒后至少再留 remindBefore
      // 提醒送达，过了 1 小时之后，没到顺延后的截止：不踢
      const reminded = { ...first.record, finalRemindedAt: NOW }
      expect(one(deny(reminded), { ...shorter, now: NOW + 2 * H }).kick).toBe(false)
      // 到了截止：踢
      expect(one(deny(reminded), { ...shorter, now: NOW + 12 * H }).kick).toBe(true)
    })

    it('调小后已经过期、最后提醒是不到 1 小时前发的：这一轮不踢，满 1 小时才踢', () => {
      const r = counting(30, { finalRemindedAt: NOW - 30 * 60_000 }) // 开始于 30 小时前，提醒在 30 分钟前，新截止 6 小时前
      expect(one(deny(r), shorter).kick).toBe(false)
      expect(one(deny(r), { ...shorter, now: NOW + 31 * 60_000 }).kick).toBe(true)
    })

    it('调小后已经过期、最后提醒早于 enforceSince：不算数，先重新提醒', () => {
      const r = counting(30, { finalRemindedAt: NOW - 20 * H })
      const out = one(deny(r), { ...shorter, guild: { enforceSince: NOW - 1 * H } })
      expect(out.remind).toBe('last'); expect(out.kick).toBe(false)
    })

    it('已经因最后提醒顺延过的截止不被调小改回去', () => {
      const first = one(deny(counting(37))) // 顺延到 NOW+12h
      const out = one(deny(first.record), { config: { graceMs: 24 * H } })
      expect(out.record.deadline).toBe(NOW + 12 * H)
    })

    it('report 模式：调小也不开始倒计时、不写截止', () => {
      const none = person('1000000001', { record: rec('1000000001', { everLinked: true }), member: DENY() })
      const out = one(none, { ...shorter, config: { graceMs: 24 * H, mode: 'report' } })
      expect(out.record.deadline).toBeNull(); expect(out.countdown).toBe('none')
    })
  })

  describe('F2 切换模式 / 恢复 / 回来之后，旧的最后提醒不算数', () => {
    // 72 小时倒计时已发过最后提醒，也已过期（提醒发在 sync 阶段 / 暂停前 / 离开前）
    const overdue = (over: Partial<MemberRecord> = {}) => counting(60, { deadline: NOW - 12 * H, finalRemindedAt: NOW - 30 * H, ...over })

    it('没有切换记录：已过期且提醒过 → 照常踢（不改变原行为）', () => {
      expect(one(deny(overdue())).kick).toBe(true)
    })

    it('enforceSince 晚于最后提醒：补最后提醒并顺延 12 小时，不踢', () => {
      const out = one(deny(overdue()), { guild: { enforceSince: NOW - 2 * H } })
      expect(out.kick).toBe(false); expect(out.remind).toBe('last'); expect(out.countdown).toBe('extended')
      expect(out.record.deadline).toBe(NOW + 12 * H)
    })

    it('resumedAt 晚于最后提醒：同样补提醒并顺延', () => {
      const out = one(deny(overdue()), { guild: { resumedAt: NOW - 10 * 60_000 } })
      expect(out.kick).toBe(false); expect(out.remind).toBe('last'); expect(out.record.deadline).toBe(NOW + 12 * H)
    })

    it('最后提醒晚于 enforceSince / resumedAt：照常', () => {
      const r = overdue({ finalRemindedAt: NOW - 3 * H })
      const out = one(deny(r), { guild: { enforceSince: NOW - 5 * H, resumedAt: NOW - 4 * H } })
      expect(out.kick).toBe(true); expect(out.remind).toBeNull()
    })

    it('回来的人（leftAt 有值）：回来这一轮补最后提醒并顺延，不踢；之后（leftAt 清掉、提醒已送达）照常', () => {
      const back = one(deny(overdue({ leftAt: NOW - 5 * H })))
      expect(back.kick).toBe(false); expect(back.remind).toBe('last'); expect(back.record.deadline).toBe(NOW + 12 * H)
      expect(back.record.leftAt).toBeNull()
      const later = one(deny({ ...back.record, finalRemindedAt: NOW }), { now: NOW + 13 * H })
      expect(later.kick).toBe(true)
    })

    it('回来的人：旧的最后提醒作废（清掉），回来那一轮没送达时，后面几轮也不踢', () => {
      const back = one(deny(overdue({ leftAt: NOW - 5 * H })))
      expect(back.record.finalRemindedAt).toBeNull()
      // 回来那一轮私聊和频道都失败：记录原样保存，过了 12 小时、24 小时仍不踢，且继续要求补发
      const t12 = one(deny(back.record), { now: NOW + 13 * H })
      expect(t12.kick).toBe(false); expect(t12.remind).toBe('last')
      const t24 = one(deny(t12.record), { now: NOW + 25 * H })
      expect(t24.kick).toBe(false); expect(t24.remind).toBe('last')
      // 送达后满 1 小时才踢
      const sent = { ...t24.record, finalRemindedAt: NOW + 25 * H }
      expect(one(deny(sent), { now: NOW + 25 * H + 30 * 60_000 }).kick).toBe(false)
      expect(one(deny(sent), { now: NOW + 26 * H + 60_000 }).kick).toBe(true)
    })

    it('已到期的人反复离开再回来：只在第一次顺延，之后每次只补提醒', () => {
      let r = overdue({ leftAt: NOW - H })
      let now = NOW
      const first = one(deny(r), { now })
      expect(first.countdown).toBe('extended')
      r = { ...first.record, finalRemindedAt: now }
      for (let i = 0; i < 4; i++) {
        now += 11 * H
        const out = one(deny({ ...r, leftAt: now - H }), { now })
        expect(out.countdown, `round ${i}`).not.toBe('extended')
        expect(out.record.deadline).toBe(first.record.deadline)
        r = { ...out.record, finalRemindedAt: now }
      }
      expect(one(deny(r), { now: now + 2 * H }).kick).toBe(true)
    })

    it('已放行的人：补提醒但不顺延（K5），1 小时后才踢', () => {
      const r = overdue({ releasedKick: true })
      const out = one(deny(r), { guild: { enforceSince: NOW - 2 * H } })
      expect(out.remind).toBe('last'); expect(out.kick).toBe(false); expect(out.countdown).toBe('none')
      expect(out.record.deadline).toBe(r.deadline)
      const next = one(deny({ ...out.record, finalRemindedAt: NOW }), { now: NOW + 61 * 60_000, guild: { enforceSince: NOW - 2 * H } })
      expect(next.kick).toBe(true)
    })
  })

  it('F11 新的闸门（enforceSince / resumedAt）之后可以再顺延一次，但同一闸门下只一次', () => {
    const r = counting(37) // 前一次已顺延过：extendedAt 在倒计时开始之后
    const ext = one(deny(r)).record
    expect(ext.extendedAt).toBe(NOW)
    const again = one(deny(ext), { now: NOW + 3 * H, guild: { resumedAt: NOW + 2 * H } })
    expect(again.remind).toBe('last'); expect(again.countdown).toBe('extended')
    expect(again.record.deadline).toBe(NOW + 3 * H + 12 * H)
  })

  it('同一人 10 分钟内重复进服不重复发 new 提醒', () => {
    const r = rec('1000000001', { firstSeenAt: NOW, newRemindedAt: NOW - 5 * 60_000 })
    const out = one(person('1000000001', { record: r, qq: null }))
    expect(out.countdown).toBe('started'); expect(out.remind).toBeNull()
    const old = one(person('1000000001', { record: rec('1000000001', { firstSeenAt: NOW, newRemindedAt: NOW - 11 * 60_000 }), qq: null }))
    expect(old.remind).toBe('new')
  })

  it('测试 18：新人从进服起 36 小时收到最后提醒，47 小时不踢，48 小时后踢', () => {
    const base = rec('1000000001', { firstSeenAt: NOW, deadline: NOW + 48 * H, deadlineWhy: 'new', deadlineStart: NOW })
    const at = (h: number, r: MemberRecord) => one(person('1000000001', { record: r, qq: null }), { now: NOW + h * H, guild: { activeSince: NOW - H } })
    const p36 = at(36, base)
    expect(p36.remind).toBe('last'); expect(p36.kick).toBe(false)
    const reminded = { ...p36.record, finalRemindedAt: NOW + 36 * H } // guard 写入送达时间
    expect(at(47, reminded).kick).toBe(false)
    expect(at(47.99, reminded).kick).toBe(false)
    expect(at(48, reminded).kick).toBe(true)
    expect(at(60, reminded).kick).toBe(true)
  })

  it('已放行的人不顺延，只发提醒；deadline 不动', () => {
    const r = counting(120, { releasedKick: true })
    const out = one(deny(r))
    expect(out.remind).toBe('last'); expect(out.countdown).toBe('none')
    expect(out.record.deadline).toBe(r.deadline)
    expect(out.kick).toBe(false)
  })

  it('刚开始的倒计时起点已经很早（new，activeSince 很早）：发 last 并顺延，不发 new', () => {
    const r = rec('1000000001', { firstSeenAt: NOW - 200 * H })
    const out = one(person('1000000001', { record: r, qq: null }), { guild: { activeSince: NOW - 100 * H } })
    expect(out.remind).toBe('last')
    expect(out.record.deadline).toBe(NOW + 12 * H)
    expect(out.countdown).toBe('started')
  })
})

describe('踢人（测试 22、23）', () => {
  const reminded = (over: Partial<MemberRecord> = {}) => rec('1000000001', {
    everLinked: true, deadline: NOW - 10 * 60_000, deadlineWhy: 'denied', deadlineStart: NOW - 48 * H - 10 * 60_000,
    finalRemindedAt: NOW - 3 * H, ...over,
  })
  const kickOf = (o: PO = {}, over: Parameters<typeof run>[1] = {}) =>
    one(person('1000000001', { record: reminded(), member: DENY(), ...o }), over)

  it('全部条件满足 → 踢', () => {
    expect(kickOf().kick).toBe(true)
    expect(kickOf({ qq: null, member: null }).kick).toBe(true)
  })

  it('每一个条件缺一个都不踢', () => {
    expect(kickOf({ record: reminded({ deadline: NOW + 1, deadlineStart: NOW + 1 - 48 * H }) }).kick).toBe(false) // 没到期
    expect(kickOf({ record: reminded({ finalRemindedAt: null }) }).kick).toBe(false)
    expect(kickOf({ record: reminded({ finalRemindedAt: NOW - 48 * H - 20 * 60_000 }) }).kick).toBe(false) // 提醒早于倒计时开始
    expect(kickOf({ record: reminded({ finalRemindedAt: NOW - 59 * 60_000 }) }).kick).toBe(false) // 提醒不足 1 小时
    expect(kickOf({ record: reminded({ finalRemindedAt: NOW - 60 * 60_000 }) }).kick).toBe(true)
    expect(kickOf({ fresh: false }).kick).toBe(false)
    expect(kickOf({ member: ALLOW() }).kick).toBe(false) // 又合格了
    expect(kickOf({ member: UNKNOWN() }).kick).toBe(false) // 23：到期那一刻 AA 失败
    expect(kickOf({}, { guild: { memberCount: null } }).kick).toBe(false)
    expect(kickOf({}, { guild: { listComplete: false } }).kick).toBe(false)
    expect(kickOf({}, { config: { mode: 'sync' } }).kick).toBe(false)
    // 旧数据没有 deadlineStart：按 deadline - graceMs 推算
    expect(kickOf({ record: reminded({ deadlineStart: null }) }).kick).toBe(true)
  })

  it('23：到期那一刻 AA 失败不踢，下一轮恢复仍 deny 就踢；到期前完成关联并 allow → 清除', () => {
    expect(kickOf({ member: UNKNOWN('AA_FAILED') }).kick).toBe(false)
    expect(kickOf({ member: DENY() }, { now: NOW + 600_000 }).kick).toBe(true)
    expect(kickOf({ member: ALLOW() }).countdown).toBe('cleared')
  })

  it('22：已关联且合格的人解绑 → 47 小时不踢，48 小时后（提醒过）才踢', () => {
    const t0 = NOW
    const first = one(person('1000000001', { record: rec('1000000001', { everLinked: true }), qq: null, roles: [MEMBER] }))
    expect(first.record.deadline).toBe(t0 + 48 * H)
    const r1 = { ...first.record }
    const at = (h: number, r: MemberRecord) => one(person('1000000001', { record: r, qq: null }), { now: t0 + h * H })
    const p36 = at(36, r1)
    expect(p36.remind).toBe('last')
    const r2 = { ...p36.record, finalRemindedAt: t0 + 36 * H }
    expect(at(47, r2).kick).toBe(false)
    expect(at(48, r2).kick).toBe(true)
  })

  it('受保护的人永不踢（服主 / 管理员 / 白名单 / 机器人）', () => {
    expect(kickOf({ m: { isMaster: true } }).kick).toBe(false)
    expect(kickOf({ m: { isAdmin: true } }).kick).toBe(false)
    expect(kickOf({ m: { isBot: true } }).kick).toBe(false)
    expect(kickOf({}, { config: { whitelist: ['1000000001'] } }).kick).toBe(false)
  })

  it('kickPerHour：多的留到下一小时，先踢到期最早的', () => {
    const list = ids(4).map((id, i) => person(id, { record: reminded({ kookId: id, deadline: NOW - (i + 1) * 60_000, deadlineStart: NOW - (i + 1) * 60_000 - 48 * H }), member: DENY() }))
    const r = run(list, { config: { kickPerHour: 2 }, guild: { kicksLastHour: 0 } })
    expect(r.people.map((p) => p.kick)).toEqual([false, false, true, true])
    expect(r.people[0].withheld).toContain('kick-per-hour')
    const r2 = run(list, { config: { kickPerHour: 2 }, guild: { kicksLastHour: 1 } })
    expect(r2.people.filter((p) => p.kick)).toHaveLength(1)
    expect(run(list, { config: { kickPerHour: 2 }, guild: { kicksLastHour: 5 } }).people.some((p) => p.kick)).toBe(false)
    expect(r.counts.kicks).toBe(2)
  })
})

describe('熔断：踢人（测试 25、29a）', () => {
  const due = (id: string, over: Partial<MemberRecord> = {}) => person(id, {
    member: DENY(),
    record: rec(id, { everLinked: true, deadline: NOW - 600_000, deadlineWhy: 'denied', deadlineStart: NOW - 49 * H, finalRemindedAt: NOW - 3 * H, ...over }),
  })

  it('300 人服务器，一轮 8 人到期 → 一个都不踢，报警，进入冷静', () => {
    const r = run(ids(8).map((id) => due(id)))
    expect(r.people.every((p) => !p.kick)).toBe(true)
    expect(r.people.every((p) => p.withheld.includes('breaker-kick'))).toBe(true)
    expect(r.alerts.map((a) => a.kind)).toEqual(['breaker-kick'])
    expect(r.hold).toMatchObject({ blocks: 'kick', since: NOW, until: NOW + 6 * H })
    expect(r.hold!.blocked.sort()).toEqual(ids(8))
  })

  it('刚好等于阈值不触发；阈值是 min（「且」）：5 个都踢', () => {
    const r = run(ids(5).map((id) => due(id)))
    expect(r.people.filter((p) => p.kick)).toHaveLength(5)
    expect(r.hold).toBeNull()
  })

  it('8 人分在两个窗口各 4 人：第二个窗口熔断', () => {
    const first = run(ids(4).map((id) => due(id)))
    expect(first.people.filter((p) => p.kick)).toHaveLength(4)
    const second = run(ids(4, 10).map((id) => due(id)), { guild: { windowKicks: 4 } })
    expect(second.people.some((p) => p.kick)).toBe(false)
    expect(second.alerts[0].kind).toBe('breaker-kick')
  })

  it('小服务器阈值按百分比：30 人 → 阈值 3', () => {
    const r = run(ids(4).map((id) => due(id)), { guild: { memberCount: 30 } })
    expect(r.people.some((p) => p.kick)).toBe(false)
    expect(run(ids(3).map((id) => due(id)), { guild: { memberCount: 30 } }).people.filter((p) => p.kick)).toHaveLength(3)
  })

  it('冷静期内（情况没变）仍然拦住，hold 保持不变、不重复报警', () => {
    const hold: HoldState = { since: NOW - 2 * H, until: NOW + 4 * H, blocks: 'kick', blocked: ids(8), note: '' }
    const r = run(ids(8).map((id) => due(id)), { guild: { hold } })
    expect(r.people.some((p) => p.kick)).toBe(false)
    expect(r.alerts).toEqual([])
    expect(r.hold).toEqual(hold)
  })

  it('F1 冷静期内：非巡检批次（join / link / event / tick）没有被拦的人，hold 原样保留，不发 ended / released', () => {
    const hold: HoldState = { since: NOW - 2 * H, until: NOW + 4 * H, blocks: 'kick', blocked: ids(8), note: '' }
    for (const source of ['join', 'link', 'event', 'tick'] as const) {
      const r = run([person('1000000999', { member: ALLOW() })], { source, guild: { hold } })
      expect(r.hold, source).toEqual(hold)
      expect(r.alerts, source).toEqual([])
    }
    // 巡检但名单不完整：同样不能判「已恢复」
    const partial = run([person('1000000999', { member: ALLOW() })], { guild: { hold, listComplete: false } })
    expect(partial.hold).toEqual(hold)
    expect(partial.alerts).toEqual([])
  })

  it('F1 冷静期内：非巡检批次里要踢的人照样被拦，hold 不变；完整巡检才能判已恢复', () => {
    const hold: HoldState = { since: NOW - 2 * H, until: NOW + 4 * H, blocks: 'kick', blocked: ids(8), note: '' }
    const r = run(ids(2, 100).map((id) => due(id)), { source: 'tick', guild: { hold } })
    expect(r.people.some((p) => p.kick)).toBe(false)
    expect(r.people.every((p) => p.withheld.includes('breaker-kick'))).toBe(true)
    expect(r.hold).toEqual(hold)
    expect(r.alerts).toEqual([])
    const patrol = run(ids(2, 100).map((id) => due(id)), { source: 'patrol', guild: { hold } })
    expect(patrol.people.filter((p) => p.kick)).toHaveLength(2)
    expect(patrol.hold).toBeNull()
  })

  it('F1 冷静期内：收回「成员」的 hold 也一样，link 批次不会清掉它', () => {
    const hold: HoldState = { since: NOW - 2 * H, until: NOW + 4 * H, blocks: 'revoke', blocked: ids(8), note: '' }
    const r = run([person('1000000999', { member: ALLOW() })], { source: 'link', guild: { hold } })
    expect(r.hold).toEqual(hold)
    expect(r.alerts).toEqual([])
  })

  it('F1 冷静期满后：只有覆盖被拦人群的批次才放行；无关批次保留 hold，不发 released / ended', () => {
    const forty = ids(40)
    const hold: HoldState = { since: NOW - 7 * H, until: NOW - H, blocks: 'kick', blocked: forty, note: '' }
    const other = run([person('1000000999', { member: ALLOW() })], { source: 'event', guild: { hold } })
    expect(other.hold).toEqual(hold)
    expect(other.alerts).toEqual([])
    // 只含其中几个人的 tick：也不算覆盖
    const some = run(forty.slice(0, 3).map((id) => due(id, { deadline: NOW - 7 * H })), { source: 'tick', guild: { hold } })
    expect(some.people.some((p) => p.kick)).toBe(false)
    expect(some.hold).toEqual(hold)
    // 含全部被拦的人（kicknow 的 tick）：放行
    const all = run(forty.map((id) => due(id, { deadline: NOW - 7 * H })), { source: 'tick', guild: { hold } })
    expect(all.people.filter((p) => p.kick)).toHaveLength(10)
    expect(all.people.every((p) => p.record.releasedKick)).toBe(true)
    expect(all.hold).toBeNull()
    expect(all.alerts.map((a) => a.kind)).toEqual(['released'])
  })

  it('冷静中情况已恢复（人数降到阈值内）→ 立即结束，正常踢', () => {
    const hold: HoldState = { since: NOW - 2 * H, until: NOW + 4 * H, blocks: 'kick', blocked: ids(8), note: '' }
    const r = run(ids(3).map((id) => due(id)), { guild: { hold } })
    expect(r.people.filter((p) => p.kick)).toHaveLength(3)
    expect(r.hold).toBeNull()
    expect(r.alerts.map((a) => a.kind)).toEqual(['breaker-ended'])
  })

  it('29a：冷静期满、还是这 40 人 → 已放行，不再顺延，按 kickPerHour 踢 10 人', () => {
    const forty = ids(40)
    const hold: HoldState = { since: NOW - 7 * H, until: NOW - H, blocks: 'kick', blocked: forty, note: '' }
    const r = run(forty.map((id) => due(id, { deadline: NOW - 7 * H })), { guild: { hold } })
    expect(r.people.filter((p) => p.kick)).toHaveLength(10)
    expect(r.people.filter((p) => p.withheld.includes('kick-per-hour'))).toHaveLength(30)
    expect(r.people.every((p) => p.record.releasedKick)).toBe(true)
    expect(r.people.every((p) => p.countdown === 'none')).toBe(true)
    expect(r.hold).toBeNull()
    expect(r.alerts.map((a) => a.kind)).toEqual(['released'])
  })

  it('29a：下一小时：已放行的人不计熔断，不顺延，只受 kickPerHour', () => {
    const forty = ids(40)
    const list = forty.map((id) => due(id, { deadline: NOW - 8 * H, releasedKick: true }))
    const r = run(list, { guild: { windowKicks: 10, kicksLastHour: 0 } })
    expect(r.people.filter((p) => p.kick)).toHaveLength(10)
    expect(r.hold).toBeNull()
    expect(r.alerts).toEqual([])
    const half = run(list, { guild: { windowKicks: 10, kicksLastHour: 4 } })
    expect(half.people.filter((p) => p.kick)).toHaveLength(6)
  })

  it('冷静期满但变化很大（新增的人超过阈值）→ 重新冷静并报警', () => {
    const forty = ids(40)
    const hold: HoldState = { since: NOW - 7 * H, until: NOW - H, blocks: 'kick', blocked: forty, note: '' }
    const bigger = [...forty, ...ids(20, 100)]
    const r = run(bigger.map((id) => due(id)), { guild: { hold } })
    expect(r.people.some((p) => p.kick)).toBe(false)
    expect(r.people.some((p) => p.record.releasedKick)).toBe(false)
    expect(r.alerts.map((a) => a.kind)).toEqual(['breaker-kick'])
    expect(r.hold!.since).toBe(NOW)
  })

  it('冷静期满，新增的人没超过阈值 → 放行原来那批，新增的人按窗口另算', () => {
    const forty = ids(40)
    const hold: HoldState = { since: NOW - 7 * H, until: NOW - H, blocks: 'kick', blocked: forty, note: '' }
    const r = run([...forty, ...ids(2, 100)].map((id) => due(id)), { guild: { hold }, config: { kickPerHour: 100 } })
    expect(r.people.filter((p) => p.kick)).toHaveLength(42)
    expect(r.people.filter((p) => p.record.releasedKick)).toHaveLength(40)
  })

  it('kicknow 之后（hold 已清、人已标记 released）不再熔断', () => {
    const r = run(ids(8).map((id) => due(id, { releasedKick: true })))
    expect(r.people.filter((p) => p.kick)).toHaveLength(8)
  })

  it('F9 收回的放行标记不管踢人：releasedRevoke 的人到期照样受踢人熔断约束', () => {
    const r = run(ids(8).map((id) => due(id, { releasedRevoke: true })))
    expect(r.people.some((p) => p.kick)).toBe(false)
    expect(r.alerts.map((a) => a.kind)).toEqual(['breaker-kick'])
  })

  it('F9 踢人的放行标记不管收回：releasedKick 的人被收「成员」仍受收回熔断约束', () => {
    const lose = (id: string) => person(id, { qq: null, roles: [MEMBER], record: rec(id, { everLinked: true, releasedKick: true }) })
    const r = run(ids(8).map(lose))
    expect(r.people.every((p) => p.revoke.length === 0)).toBe(true)
    expect(r.alerts.map((a) => a.kind)).toEqual(['breaker-revoke'])
  })

  it('一次熔断也拦不到 sync 模式（不踢）', () => {
    const r = run(ids(8).map((id) => due(id)), { config: { mode: 'sync' } })
    expect(r.hold).toBeNull(); expect(r.alerts).toEqual([])
  })
})

describe('熔断：首次收回「成员」（测试 26、29e）', () => {
  const lose = (id: string, over: PO = {}) => person(id, { roles: [MEMBER, ROLE_A], member: DENY('NO_ACCESS'), ...over })

  it('26：50 人服务器里 40 人同时 NO_ACCESS → 一个都不收、不开倒计时、不提醒、报警一条', () => {
    const r = run(ids(40).map((id) => lose(id)), { guild: { memberCount: 50 } })
    for (const p of r.people) {
      expect(p.revoke).toEqual([]); expect(p.countdown).toBe('none'); expect(p.remind).toBeNull()
      expect(p.withheld).toEqual(['breaker-revoke']); expect(p.record.deadline).toBeNull()
    }
    expect(r.alerts).toHaveLength(1); expect(r.alerts[0].kind).toBe('breaker-revoke')
    expect(r.hold).toMatchObject({ blocks: 'revoke' })
    expect(r.counts.revokes).toBe(0)
  })

  it('29e：窗口内累计（分多个轮询周期）也会熔断', () => {
    const first = run(ids(3).map((id) => lose(id)))
    expect(first.people.every((p) => p.revoke.includes(MEMBER))).toBe(true)
    const second = run(ids(3, 10).map((id) => lose(id)), { guild: { windowRevokes: 3 } })
    expect(second.people.every((p) => p.revoke.length === 0)).toBe(true)
    expect(second.hold!.blocks).toBe('revoke')
    // 分批到 4 + 2 也超过 5
    expect(run(ids(2, 20).map((id) => lose(id)), { guild: { windowRevokes: 4 } }).people.some((p) => p.revoke.length > 0)).toBe(false)
  })

  it('没有「成员」身份组的人（只有小群身份组）收回不计入熔断', () => {
    const r = run(ids(20).map((id) => lose(id, { roles: [ROLE_A] })))
    expect(r.people.every((p) => p.revoke.length === 1 && p.countdown === 'started')).toBe(true)
    expect(r.hold).toBeNull()
  })

  it('踢人和收回各数各的：同时触发 → blocks both', () => {
    const due = ids(6).map((id) => person(id, { member: DENY(), record: rec(id, { everLinked: true, deadline: NOW - 600_000, deadlineWhy: 'denied', deadlineStart: NOW - 49 * H, finalRemindedAt: NOW - 3 * H }) }))
    const r = run([...due, ...ids(6, 50).map((id) => lose(id))])
    expect(r.hold!.blocks).toBe('both')
    expect(r.alerts.map((a) => a.kind).sort()).toEqual(['breaker-kick', 'breaker-revoke'])
  })

  it('冷静期满、同一批人 → 已放行：收回「成员」，开始倒计时；不顺延', () => {
    const batch = ids(8)
    const hold: HoldState = { since: NOW - 7 * H, until: NOW - H, blocks: 'revoke', blocked: batch, note: '' }
    const r = run(batch.map((id) => lose(id)), { guild: { hold } })
    for (const p of r.people) {
      expect(p.revoke).toContain(MEMBER); expect(p.record.releasedRevoke).toBe(true); expect(p.record.releasedKick).toBe(false); expect(p.countdown).toBe('started')
    }
    expect(r.alerts.map((a) => a.kind)).toEqual(['released'])
    expect(r.hold).toBeNull()
  })

  it('已放行的人不计入阈值（窗口已满也照收）', () => {
    const r = run(ids(8).map((id) => lose(id, { record: rec(id, { releasedRevoke: true }) })), { guild: { windowRevokes: 50 } })
    expect(r.people.every((p) => p.revoke.includes(MEMBER))).toBe(true)
    expect(r.hold).toBeNull()
  })

  it('memberCount 为 null 时收回用 breakerCount 作阈值（没有完整巡检也能处理关联变化）', () => {
    expect(run([lose('1000000001')], { guild: { memberCount: null } }).people[0].revoke).toContain(MEMBER)
    expect(run(ids(6).map((id) => lose(id)), { guild: { memberCount: null } }).people.every((p) => p.revoke.length === 0)).toBe(true)
  })
})

describe('unknownHeavy（测试 13、29f）', () => {
  it('成员群 unknown 的已关联人数 > 阈值 → 整轮不写，只报告', () => {
    const list = [
      ...ids(6).map((id) => person(id, { roles: [MEMBER], member: UNKNOWN('AA_FAILED') })),
      person('1000000099', { roles: [], member: ALLOW('甲乙') }),
    ]
    const r = run(list)
    expect(r.roundSkipped).toBeTruthy()
    expect(r.alerts.map((a) => a.kind)).toEqual(['unknown-heavy'])
    for (const p of r.people) {
      expect(p.grant).toEqual([]); expect(p.revoke).toEqual([]); expect(p.nickname).toBeNull(); expect(p.kick).toBe(false); expect(p.countdown).toBe('none')
    }
  })

  it('刚好等于阈值不触发；没有关联的人不算', () => {
    const r = run([...ids(5).map((id) => person(id, { member: UNKNOWN() })), ...ids(20, 50).map((id) => person(id, { qq: null }))])
    expect(r.roundSkipped).toBeNull()
  })

  it('29f：只有小群失败 / 没答案 → 不触发，只有这个身份组不动，「成员」和踢人照常', () => {
    const list = ids(30).map((id) => person(id, { roles: [MEMBER, ROLE_A], member: ALLOW(), rr: { [ROLE_A]: UNKNOWN('AA_FAILED') } }))
    const r = run(list)
    expect(r.roundSkipped).toBeNull()
    expect(r.people.every((p) => p.revoke.length === 0 && p.grant.length === 0)).toBe(true)
    const kicked = run([person('1000000001', { member: DENY(), rr: {}, record: rec('1000000001', { everLinked: true, deadline: NOW - 600_000, deadlineWhy: 'denied', deadlineStart: NOW - 49 * H, finalRemindedAt: NOW - 3 * H }) })])
    expect(kicked.people[0].kick).toBe(true)
  })

  it('小服务器阈值更低：30 人 → 阈值 3', () => {
    const r = run(ids(4).map((id) => person(id, { member: UNKNOWN() })), { guild: { memberCount: 30 } })
    expect(r.roundSkipped).not.toBeNull()
  })
})

describe('成员列表不完整（测试 27）', () => {
  it('不踢，其余照常（给 / 收 / 倒计时）', () => {
    const due = person('1000000001', { member: DENY(), record: rec('1000000001', { everLinked: true, deadline: NOW - 600_000, deadlineWhy: 'denied', deadlineStart: NOW - 49 * H, finalRemindedAt: NOW - 3 * H }) })
    const other = person('1000000002', { member: ALLOW('甲乙') })
    const r = run([due, other], { guild: { listComplete: false } })
    expect(r.roundSkipped).toBeNull()
    expect(r.people[0].kick).toBe(false)
    expect(r.people[1].grant).toEqual([MEMBER])
  })
})

describe('离开与回来（测试 28、29h）', () => {
  it('不在服务器的人：absent，记录原样，不算人数', () => {
    const r = rec('1000000001', { leftAt: NOW - H, deadline: NOW + 5 * H, deadlineWhy: 'new', deadlineStart: NOW - 43 * H })
    const out = run([person('1000000001', { record: r, absent: true, member: DENY() })])
    expect(out.people[0].outcome).toBe('absent')
    expect(out.people[0].record).toEqual(r)
    expect(out.people[0].revoke).toEqual([])
    expect(out.counts.people).toBe(0)
  })

  it('没有记录的人：按 hint 建记录，guildId 来自 GuildContext', () => {
    const out = one(person('1000000001', { record: null, qq: null }))
    expect(out.record.guildId).toBe(GUILD)
    expect(out.record.firstSeenAt).toBe(NOW)
  })

  it('离开后回来（不是被踢的）：清 leftAt，倒计时不重置', () => {
    const r = rec('1000000001', { leftAt: NOW - 3 * H, deadline: NOW + 20 * H, deadlineWhy: 'new', deadlineStart: NOW - 28 * H })
    const out = one(person('1000000001', { record: r, qq: null }))
    expect(out.record.leftAt).toBeNull()
    expect(out.record.deadline).toBe(NOW + 20 * H)
    expect(out.countdown).toBe('none')
  })

  it('离开后回来时已过期：先补最后提醒并顺延，不立刻踢', () => {
    const r = rec('1000000001', { leftAt: NOW - 3 * H, deadline: NOW - 30 * H, deadlineWhy: 'new', deadlineStart: NOW - 78 * H })
    const out = one(person('1000000001', { record: r, qq: null }))
    expect(out.kick).toBe(false); expect(out.remind).toBe('last'); expect(out.record.deadline).toBe(NOW + 12 * H)
  })

  it('被机器人踢出的人回来：按新人重来，清标记、清倒计时和提醒记录，关联过的标记保留', () => {
    const r = rec('1000000001', {
      kickedByBot: true, leftAt: NOW - 5 * H, everLinked: true, firstSeenAt: NOW - 300 * H,
      deadline: NOW - 6 * H, deadlineWhy: 'new', deadlineStart: NOW - 54 * H, finalRemindedAt: NOW - 20 * H, newRemindedAt: NOW - 300 * H,
    })
    const out = one(person('1000000001', { record: r, qq: null }))
    expect(out.record.kickedByBot).toBe(false)
    expect(out.record.leftAt).toBeNull()
    expect(out.record.firstSeenAt).toBe(NOW)
    expect(out.record.everLinked).toBe(true)
    expect(out.record.deadline).toBe(NOW + 48 * H)
    expect(out.record.finalRemindedAt).toBeNull()
    expect(out.countdown).toBe('started'); expect(out.kick).toBe(false)
  })

  it('29h：清标记后自己离开再回来，第二次不按新人算', () => {
    const r = rec('1000000001', { kickedByBot: true, leftAt: NOW - 5 * H })
    const back = one(person('1000000001', { record: r, qq: null }))
    expect(back.record.kickedByBot).toBe(false)
    const again = one(person('1000000001', { record: { ...back.record, leftAt: NOW + H }, qq: null }), { now: NOW + 5 * H })
    expect(again.record.firstSeenAt).toBe(NOW)
    expect(again.record.deadline).toBe(NOW + 48 * H)
  })

  it('被机器人踢出的人回来且已合格：直接给身份组', () => {
    const r = rec('1000000001', { kickedByBot: true, leftAt: NOW - H, everLinked: true })
    const out = one(person('1000000001', { record: r, member: ALLOW('甲乙') }))
    expect(out.grant).toEqual([MEMBER]); expect(out.record.kickedByBot).toBe(false)
  })
})

describe('汇总与其他', () => {
  it('counts 汇总', () => {
    const r = run([
      person('1000000001', { roles: [], member: ALLOW('甲乙') }),
      person('1000000002', { roles: [MEMBER], member: DENY() }),
      person('1000000003', { qq: null }),
      person('1000000004', { absent: true }),
      person('1000000005', { member: UNKNOWN() }),
    ])
    expect(r.counts).toMatchObject({ people: 4, linked: 3, qualified: 1, grants: 1, revokes: 1, nicknames: 1, counting: 2, kicks: 0 })
  })

  it('同样的输入同样的输出，不改输入', () => {
    const list = [person('1000000001', { roles: [MEMBER], member: DENY() })]
    const snapshot = JSON.stringify(list)
    const a = run(list)
    const b = run(list)
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
    expect(JSON.stringify(list)).toBe(snapshot)
  })

  it('lastResult 带上这一轮的判定，供「状态」命令使用', () => {
    const out = one(person('1000000001', { roles: [MEMBER], member: ALLOW('甲乙'), rr: { [ROLE_A]: ALLOW() } }))
    expect(out.record.lastResult).toMatchObject({ at: NOW, qq: '10001' })
    expect(out.record.lastResult!.roles[ROLE_A].decision).toBe('allow')
    expect(out.record.lastCheckedAt).toBe(NOW)
  })
})

describe('白名单的另外两种来源：身份组、QQ 号', () => {
  const ROLES = { whitelistRoles: [WL_ROLE] }
  const QQS = { qqWhitelist: ['10001'] }
  const reminded = (over: Partial<MemberRecord> = {}) => rec('1000000001', {
    everLinked: true, deadline: NOW - 10 * 60_000, deadlineWhy: 'denied', deadlineStart: NOW - 48 * H - 10 * 60_000,
    finalRemindedAt: NOW - 3 * H, ...over,
  })

  it('身份组命中：不提醒、不倒计时、不踢，身份组照常按 AA 给', () => {
    const fresh = one(person('1000000001', { roles: [WL_ROLE], qq: null }), { config: ROLES })
    expect(fresh.outcome).toBe('protected'); expect(fresh.countdown).toBe('none'); expect(fresh.remind).toBeNull(); expect(fresh.kick).toBe(false)
    const due = one(person('1000000001', { roles: [WL_ROLE], member: DENY(), record: rec('1000000001', { deadline: NOW - 5 * H, deadlineWhy: 'denied', deadlineStart: NOW - 60 * H, finalRemindedAt: NOW - 20 * H }) }), { config: ROLES })
    expect(due.kick).toBe(false)
    const allowed = one(person('1000000001', { roles: [WL_ROLE], member: ALLOW('甲乙') }), { config: ROLES })
    expect(allowed.grant).toEqual([MEMBER]); expect(allowed.nickname).toBe('甲乙')
    const denied = one(person('1000000001', { roles: [WL_ROLE, MEMBER], member: DENY() }), { config: ROLES })
    expect(denied.revoke).toEqual([MEMBER]); expect(denied.countdown).toBe('none'); expect(denied.remind).toBeNull()
  })

  it('没有这个身份组的人照常判定；身份组没配置时也不免检', () => {
    expect(one(person('1000000001', { roles: [], qq: null }), { config: ROLES }).countdown).toBe('started')
    expect(one(person('1000000001', { roles: [WL_ROLE], qq: null })).countdown).toBe('started')
  })

  it('巡检时有倒计时的人挂上白名单身份组：倒计时清掉', () => {
    const r = rec('1000000001', { deadline: NOW + 10 * H, deadlineWhy: 'new', deadlineStart: NOW - 38 * H })
    const out = one(person('1000000001', { record: r, roles: [WL_ROLE], qq: null }), { config: ROLES })
    expect(out.countdown).toBe('cleared'); expect(out.record.deadline).toBeNull()
  })

  it('QQ 白名单命中：同样免检；换绑到不在名单里的 QQ 恢复正常判定', () => {
    const hit = one(person('1000000001', { qq: '10001', member: DENY() }), { config: QQS })
    expect(hit.outcome).toBe('protected'); expect(hit.countdown).toBe('none'); expect(hit.remind).toBeNull()
    const moved = one(person('1000000001', { qq: '10002', member: DENY() }), { config: QQS })
    expect(moved.outcome).toBe('denied'); expect(moved.countdown).toBe('started')
    const r = rec('1000000001', { deadline: NOW + 10 * H, deadlineWhy: 'denied', deadlineStart: NOW - 38 * H })
    expect(one(person('1000000001', { record: r, qq: '10001', member: DENY() }), { config: QQS }).countdown).toBe('cleared')
    expect(one(person('1000000001', { qq: null }), { config: QQS }).countdown).toBe('started')
  })

  it('熔断计数不把白名单的人算进去', () => {
    const list = ids(8).map((id, i) => person(id, {
      record: reminded({ kookId: id, deadline: NOW - 60_000 }), member: DENY(), roles: i < 4 ? [WL_ROLE] : [],
    }))
    const r = run(list, { config: ROLES })
    expect(r.alerts).toEqual([]); expect(r.people.filter((p) => p.kick)).toHaveLength(4)
  })

  it('从未绑定的人失去白名单身份组：从这一刻起算完整的倒计时，先发首次提醒', () => {
    const first = one(person('1000000001', { roles: [WL_ROLE], qq: null }), { config: ROLES })
    expect(first.record.protectedAt).toBe(NOW)
    const later = NOW + H
    const out = one(person('1000000001', { roles: [], qq: null, record: first.record }), { config: ROLES, now: later })
    expect(out.countdown).toBe('started'); expect(out.remind).toBe('new')
    expect(out.record.deadline).toBe(NOW + 48 * H)
    // an old row without the field (null) behaves as before
    const legacy = one(person('1000000001', { roles: [], qq: null }), { config: ROLES })
    expect(legacy.remind).toBe('last')
  })

  it('whitelistHit：说明命中哪一种；身份组按字符串比较', () => {
    const c = { whitelist: ['1000000001'], whitelistRoles: [WL_ROLE], qqWhitelist: ['10001'] }
    expect(whitelistHit(c, '1000000001', [], null)).toEqual({ kind: 'kook' })
    expect(whitelistHit(c, '1000000002', [ROLE_A, WL_ROLE], null)).toEqual({ kind: 'role', roleId: WL_ROLE })
    expect(whitelistHit(c, '1000000002', [], '10001')).toEqual({ kind: 'qq' })
    expect(whitelistHit(c, '1000000002', [ROLE_A], '10002')).toBeNull()
  })
})
