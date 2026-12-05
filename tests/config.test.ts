import { describe, expect, it } from 'vitest'
import { checkAaGroups, Config, isOperator, normalizedRoleMap, parseReportTo, toPolicyConfig, validateConfig } from '../src/config'
import { makeConfig, TEST } from './fakes'

const base = () => makeConfig('https://auth.example.com')
const fatal = (config: ReturnType<typeof base>) => validateConfig(config).filter((p) => p.fatal)

describe('Schema 默认值（规格 2.2）', () => {
  it('默认值保守：report 模式、48 小时、12 小时、熔断 5 / 10% / 6 小时、每小时 10 个', () => {
    const c = base()
    expect(c.mode).toBe('report')
    expect(c.graceHours).toBe(48)
    expect(c.remindBeforeHours).toBe(12)
    expect(c.codeMinutes).toBe(10)
    expect(c.patrolIntervalHours).toBe(6)
    expect(c.eventPollSeconds).toBe(60)
    expect([c.breakerCount, c.breakerPercent, c.breakerCooldownHours, c.kickPerHour]).toEqual([5, 10, 6, 10])
    expect(c.aaPerMinute).toBe(30)
    expect(c.timeoutSeconds).toBe(30)
    expect(c.nicknameSync).toBe(true)
    expect(c.keepUnlinkedRoles).toBe(true)
    expect(c.reportTo).toBe('')
    expect(c.remindNewTemplate).toContain('{deadline}')
  })

  it('只填 AA 连接三项也能通过 Schema（CI 的加载检查用）', () => {
    const c = (Config as any)({ aaBaseUrl: 'https://a.example.com', keyId: 'k', secret: 's' })
    expect(c.kookBotId).toBe('')
  })
})

describe('validateConfig', () => {
  it('完整配置没有问题', () => {
    expect(validateConfig(base())).toEqual([])
  })

  it('缺必填项：逐项指出，且是致命的', () => {
    const c = (Config as any)({ aaBaseUrl: 'https://a.example.com', keyId: 'k', secret: 's' }) as ReturnType<typeof base>
    const keys = fatal(c).map((p) => p.key)
    expect(keys).toEqual(expect.arrayContaining(['kookBotId', 'guildId', 'memberRoleId', 'memberAaGroup', 'verifyChannelId', 'qqBotId']))
  })

  it('roleMap 里身份组重复、群号重复、含 memberRoleId、含成员群：致命', () => {
    const dupRole = makeConfig('https://a.example.com', { roleMap: [{ roleId: TEST.roleA, aaGroup: TEST.groupA, note: '' }, { roleId: TEST.roleA, aaGroup: TEST.groupB, note: '' }] })
    expect(fatal(dupRole).some((p) => /身份组重复/.test(p.message))).toBe(true)
    const dupGroup = makeConfig('https://a.example.com', { roleMap: [{ roleId: TEST.roleA, aaGroup: TEST.groupA, note: '' }, { roleId: TEST.roleB, aaGroup: TEST.groupA, note: '' }] })
    expect(fatal(dupGroup).some((p) => /群号重复/.test(p.message))).toBe(true)
    const hasMember = makeConfig('https://a.example.com', { roleMap: [{ roleId: TEST.memberRole, aaGroup: TEST.groupA, note: '' }] })
    expect(fatal(hasMember).some((p) => /「成员」身份组/.test(p.message))).toBe(true)
    const sameGroup = makeConfig('https://a.example.com', { roleMap: [{ roleId: TEST.roleA, aaGroup: TEST.memberGroup, note: '' }] })
    expect(fatal(sameGroup).some((p) => /相同/.test(p.message))).toBe(true)
  })

  it('ID 格式不对：致命；名单里写错的项：只警告并忽略', () => {
    expect(fatal(makeConfig('https://a.example.com', { guildId: 'abc' })).map((p) => p.key)).toContain('guildId')
    const warnOnly = validateConfig(makeConfig('https://a.example.com', { whitelist: ['abc', '1000000001'], operators: ['10001'], reportTo: 'discord:1' }))
    expect(warnOnly.every((p) => !p.fatal)).toBe(true)
    expect(warnOnly.map((p) => p.key)).toEqual(expect.arrayContaining(['whitelist[0]', 'operators[0]', 'reportTo']))
  })

  it('whitelistRoles 含「成员」或 roleMap 身份组：致命；写错的项只警告', () => {
    const memberRole = makeConfig('https://a.example.com', { whitelistRoles: [TEST.memberRole] })
    expect(fatal(memberRole).some((p) => p.key === 'whitelistRoles[0]' && /改成手动管理/.test(p.message))).toBe(true)
    const mapped = makeConfig('https://a.example.com', { whitelistRoles: ['4000000099', TEST.roleB] })
    expect(fatal(mapped).map((p) => p.key)).toEqual(['whitelistRoles[1]'])
    const ok = makeConfig('https://a.example.com', { whitelistRoles: ['4000000099'], qqWhitelist: ['10001'] })
    expect(validateConfig(ok)).toEqual([])
    const warnOnly = validateConfig(makeConfig('https://a.example.com', { whitelistRoles: ['abc'], qqWhitelist: ['x'] }))
    expect(warnOnly.every((p) => !p.fatal)).toBe(true)
    expect(warnOnly.map((p) => p.key)).toEqual(['whitelistRoles[0]', 'qqWhitelist[0]'])
    expect(toPolicyConfig(makeConfig('https://a.example.com', { whitelistRoles: ['abc', '4000000099'], qqWhitelist: ['x', '10001'] }))).toMatchObject({ whitelistRoles: ['4000000099'], qqWhitelist: ['10001'] })
  })

  it('whitelistRoles 含 0（全体成员）：致命', () => {
    const zero = makeConfig('https://a.example.com', { whitelistRoles: ['0'] })
    expect(fatal(zero).some((p) => p.key === 'whitelistRoles[0]' && /全体成员/.test(p.message))).toBe(true)
  })

  it('配置错误里不会出现密钥', () => {
    const text = JSON.stringify(validateConfig(makeConfig('', { secret: 'super-secret-value' })))
    expect(text).not.toContain('super-secret-value')
  })
})

describe('reportTo、operators、roleMap', () => {
  it('reportTo 解析 onebot 与 kook', () => {
    expect(parseReportTo('onebot:70001')).toEqual({ platform: 'onebot', channelId: '70001' })
    expect(parseReportTo('kook:3000000001')).toEqual({ platform: 'kook', channelId: '3000000001' })
    expect(parseReportTo('')).toBeNull()
    expect(parseReportTo('kook:abc')).toBeNull()
    expect(parseReportTo('discord:1')).toBeNull()
  })

  it('operators 要带平台', () => {
    const c = makeConfig('https://a.example.com', { operators: ['onebot:10001', 'kook:1000000001'] })
    expect(isOperator(c, 'onebot', '10001')).toBe(true)
    expect(isOperator(c, 'kook', '10001')).toBe(false)
    expect(isOperator(c, 'kook', '1000000001')).toBe(true)
  })

  it('roleMap 的 ID 统一成字符串，坏项丢掉', () => {
    // numbers can come from a hand-edited YAML file (the console's Schema would only allow strings)
    const roleMap = [{ roleId: 4000000002 as any, aaGroup: 60002 as any, note: 'x' }, { roleId: 'bad', aaGroup: '60003', note: '' }]
    expect(normalizedRoleMap({ roleMap })).toEqual([{ roleId: '4000000002', aaGroup: '60002', note: 'x' }])
  })

  it('toPolicyConfig 换算成毫秒', () => {
    const p = toPolicyConfig(makeConfig('https://a.example.com'))
    expect(p.graceMs).toBe(48 * 3600_000)
    expect(p.remindBeforeMs).toBe(12 * 3600_000)
    expect(p.breakerCooldownMs).toBe(6 * 3600_000)
    expect(p.roleMap.map((r) => r.roleId)).toEqual([TEST.roleA, TEST.roleB])
  })
})

describe('checkAaGroups（对照 AA 的 groups）', () => {
  const groups = [
    { groupId: TEST.memberGroup, name: '成员', kind: 'fixed' },
    { groupId: TEST.groupA, name: 'A', kind: 'role' },
  ]

  it('成员群是固定群、小群是 role 群才算对；缺的和类型不对的标 ❌', () => {
    const result = checkAaGroups(base(), groups)
    expect(result.find((r) => r.item === 'member')?.ok).toBe(true)
    expect(result.find((r) => r.item === TEST.roleA)?.ok).toBe(true)
    const missing = result.find((r) => r.item === TEST.roleB)
    expect(missing?.ok).toBe(false)
    expect(missing?.message).toContain('没有这个群')
  })

  it('成员群是 role 群：不对', () => {
    const result = checkAaGroups(base(), [{ groupId: TEST.memberGroup, name: '成员', kind: 'role' }])
    const member = result.find((r) => r.item === 'member')
    expect(member?.ok).toBe(false)
    expect(member?.message).toContain('fixed')
  })
})
