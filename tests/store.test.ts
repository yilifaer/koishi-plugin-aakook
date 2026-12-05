import { Context } from 'koishi'
import Memory from '@koishijs/plugin-database-memory'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { extendModels, kvKeys, newMemberRecord, Store } from '../src/store'

let app: Context
let store: Store
const clock = { now: Date.UTC(2026, 0, 1) }

beforeEach(async () => {
  app = new Context()
  app.plugin(Memory as any)
  app.plugin({ name: 't', inject: ['database'], apply: (ctx: Context) => extendModels(ctx) } as any)
  await app.start()
  store = new Store(app, () => clock.now)
})

afterEach(async () => {
  await app.stop()
})

describe('关联', () => {
  it('建立、按 KOOK / QQ 查、删除', async () => {
    await store.setLink('1000000001', '10001')
    expect((await store.linkByKook('1000000001'))?.qq).toBe('10001')
    expect((await store.linkByQq('10001'))?.kookId).toBe('1000000001')
    expect(await store.removeLink('1000000001')).toMatchObject({ qq: '10001' })
    expect(await store.linkByQq('10001')).toBeNull()
    expect(await store.removeLink('1000000001')).toBeNull()
  })

  it('QQ 是唯一的：同一个 QQ 绑到另一个 KOOK 账号会顶掉旧的，并返回被顶掉的', async () => {
    await store.setLink('1000000001', '10001')
    const result = await store.setLink('1000000002', '10001')
    expect(result.replacedQq?.kookId).toBe('1000000001')
    expect(await store.linkByKook('1000000001')).toBeNull()
    expect((await store.allLinks()).length).toBe(1)
  })

  it('同一个 KOOK 账号换 QQ：返回旧的', async () => {
    await store.setLink('1000000001', '10001')
    const result = await store.setLink('1000000001', '10002')
    expect(result.replacedKook?.qq).toBe('10001')
    expect((await store.linkByKook('1000000001'))?.qq).toBe('10002')
    expect(await store.linkByQq('10001')).toBeNull()
  })

  it('按一组 QQ 查关联', async () => {
    await store.setLink('1000000001', '10001')
    await store.setLink('1000000002', '10002')
    expect((await store.linksByQqs(['10002', '10009'])).map((l) => l.kookId)).toEqual(['1000000002'])
    expect(await store.linksByQqs([])).toEqual([])
  })
})

describe('验证码', () => {
  it('取走一次就没有了；过期的取不到', async () => {
    await store.putCode({ code: 'KOOK-ABC234', kookId: '1000000001', expiresAt: clock.now + 600_000 })
    expect(await store.takeCode('KOOK-ABC234')).toMatchObject({ kookId: '1000000001' })
    expect(await store.takeCode('KOOK-ABC234')).toBeNull()
    await store.putCode({ code: 'KOOK-XYZ789', kookId: '1000000001', expiresAt: clock.now - 1 })
    expect(await store.takeCode('KOOK-XYZ789')).toBeNull()
  })

  it('同一个码并发取，只有一个成功', async () => {
    await store.putCode({ code: 'KOOK-ABC234', kookId: '1000000001', expiresAt: clock.now + 600_000 })
    const results = await Promise.all([store.takeCode('KOOK-ABC234'), store.takeCode('KOOK-ABC234')])
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it('按人清掉旧码、清掉过期码', async () => {
    await store.putCode({ code: 'KOOK-AAAAAA', kookId: '1000000001', expiresAt: clock.now + 600_000 })
    await store.putCode({ code: 'KOOK-BBBBBB', kookId: '1000000002', expiresAt: clock.now - 5 })
    await store.removeCodesOf('1000000001')
    await store.pruneCodes()
    expect(await store.codeOf('KOOK-AAAAAA')).toBeNull()
    expect(await store.codeOf('KOOK-BBBBBB')).toBeNull()
  })
})

describe('成员记录', () => {
  it('读写往返：时间用毫秒数，lastResult 是对象', async () => {
    const record = {
      ...newMemberRecord('2000000001', '1000000001', clock.now),
      everLinked: true, deadline: clock.now + 1000, deadlineWhy: 'denied' as const, deadlineStart: clock.now,
      reason: 'NO_ACCESS', finalRemindedAt: clock.now + 5, releasedKick: true,
      lastResult: { at: clock.now, qq: '10001', member: { decision: 'deny' as const, reason: 'NO_ACCESS', card: null }, roles: {} },
    }
    await store.saveMembers([record])
    expect(await store.member('2000000001', '1000000001')).toEqual(record)
  })

  it('主键含 guildId：不同服务器互不影响', async () => {
    await store.saveMembers([newMemberRecord('2000000001', '1000000001', 1), newMemberRecord('2000000002', '1000000001', 2)])
    expect((await store.members('2000000001')).length).toBe(1)
    await store.patchMember('2000000001', '1000000001', { deadline: 5, deadlineWhy: 'new' })
    expect((await store.member('2000000002', '1000000001'))?.deadline).toBeNull()
    expect((await store.countingMembers('2000000001')).length).toBe(1)
    expect((await store.countingMembers('2000000002')).length).toBe(0)
  })

  it('patchMember 不会凭空创建行；ensureMember 会', async () => {
    expect(await store.patchMember('2000000001', '1000000009', { everLinked: true })).toBeNull()
    const created = await store.ensureMember('2000000001', '1000000009')
    expect(created.firstSeenAt).toBe(clock.now)
    expect((await store.patchMember('2000000001', '1000000009', { everLinked: true }))?.everLinked).toBe(true)
  })
})

describe('kv 和审计', () => {
  it('kv 往返；键里带服务器 ID，AA 网址的游标键不会和 aaqqbot 的相同', async () => {
    await store.setKv(kvKeys.paused('2000000001'), { at: 1 })
    expect(await store.getKv(kvKeys.paused('2000000001'))).toEqual({ at: 1 })
    expect(await store.getKv(kvKeys.paused('2000000002'))).toBeUndefined()
    expect(kvKeys.cursor('https://auth.example.com/')).toBe('cursor:https://auth.example.com')
    await store.removeKv(kvKeys.paused('2000000001'))
    expect(await store.getKv(kvKeys.paused('2000000001'))).toBeUndefined()
  })

  it('审计：按动作和时间统计；保留 180 天', async () => {
    await store.audit('kick', '1000000001', '10001', 'x')
    clock.now += 3600_000
    await store.audit('revoke-member', '1000000002', '', 'y')
    expect(await store.countAudit(['kick', 'revoke-member'], clock.now - 7200_000)).toBe(2)
    expect(await store.countAudit(['kick'], clock.now - 1800_000)).toBe(0)
    expect((await store.recentAudit(1))[0].action).toBe('revoke-member')
    clock.now += 181 * 86400_000
    await store.pruneAudit()
    expect(await store.recentAudit(10)).toEqual([])
  })
})
