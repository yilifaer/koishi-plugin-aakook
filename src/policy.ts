// Pure decision logic (spec 4.2, 5, 6): judgements + stored state -> plan. No clock, no database, no network, no koishi.
// Rules are written out in docs/DESIGN.md section 4.2; the numbers in comments refer to that list.

import { newMemberRecord } from './store'
import type {
  GroupResult, HoldState, MemberRecord, Outcome, PersonInput, PersonPlan, PlanAlert, PlanBatchFn, PlanCounts,
  PlanInput, PlanResult, PolicyConfig,
} from './types'
import { charLength } from './util'

const HOUR = 3_600_000
/** Same person joining again within this time gets no second "welcome" reminder. */
const NEW_REMIND_DEDUP_MS = 10 * 60_000
/** A kick needs the final reminder to be at least this old. */
const KICK_AFTER_REMIND_MS = HOUR
const NICK_MIN = 2
const NICK_MAX = 64

/** threshold = max(1, min(count, floor(size * pct / 100))); no size known = 0 (no kick is allowed). */
export function breakerThreshold(
  memberCount: number | null,
  config: Pick<PolicyConfig, 'breakerCount' | 'breakerPercent'>,
): number {
  if (memberCount === null) return 0
  return Math.max(1, Math.min(config.breakerCount, Math.floor((memberCount * config.breakerPercent) / 100)))
}

// ---------------------------------------------------------------- whitelist

/** Which whitelist a person is on: KOOK user id, a held KOOK role, or the linked QQ. */
export type WhitelistHit = { kind: 'kook' } | { kind: 'role'; roleId: string } | { kind: 'qq' }

/** Any one source is enough. `roles` are the person's current role ids as strings; `qq` is the current link (or null). */
export function whitelistHit(
  config: Pick<PolicyConfig, 'whitelist' | 'whitelistRoles' | 'qqWhitelist'>, kookId: string, roles: readonly string[], qq: string | null,
): WhitelistHit | null {
  if (config.whitelist.includes(kookId)) return { kind: 'kook' }
  const roleId = config.whitelistRoles.find((id) => roles.includes(id))
  if (roleId !== undefined) return { kind: 'role', roleId }
  if (qq !== null && config.qqWhitelist.includes(qq)) return { kind: 'qq' }
  return null
}

// ---------------------------------------------------------------- per person draft

/** What the person is, before time rules and breakers. */
type Kind = 'allowed' | 'denied' | 'new' | 'lost' | 'unknown' | 'bot' | 'absent'

interface Draft {
  input: PersonInput
  kind: Kind
  outcome: Outcome
  /** Row as stored (or newly created); returned untouched for absent people / off / report. */
  original: MemberRecord
  /** Row to build on: left-flag cleared, or reset for someone the bot kicked earlier. */
  base: MemberRecord
  isProtected: boolean
  grant: string[]
  revoke: string[]
  nickname: string | null
  /** The plan takes the member role away (first-time "revoke member" for the breaker). */
  revokesMember: boolean
  /** Was marked as left and is seen in the server again in this batch. */
  returned: boolean
  note: string
}

function buildDraft(p: PersonInput, input: PlanInput): Draft {
  const { now, config: cfg } = input
  const guildId = input.guild.guildId ?? p.record?.guildId ?? ''
  const original = p.record ?? newMemberRecord(guildId, p.kookId, p.firstSeenAtHint)
  const empty = { grant: [] as string[], revoke: [] as string[], nickname: null, revokesMember: false, returned: false, note: '', isProtected: false }
  const m = p.member
  if (!m) return { input: p, kind: 'absent', outcome: 'absent', original, base: original, ...empty }

  // Back in the server: leaving is over; someone the bot kicked earlier starts again as a new person (link kept).
  let base = original
  if (base.kickedByBot) base = { ...newMemberRecord(guildId, p.kookId, now), everLinked: base.everLinked }
  // the last reminder from before leaving does not count any more: it has to be sent again (and delivered) after coming back
  else if (base.leftAt !== null) base = { ...base, leftAt: null, finalRemindedAt: null }

  // Bots are never managed (they have no AA identity).
  if (m.isBot) return { input: p, kind: 'bot', outcome: 'protected', original, base, ...empty, isProtected: true }

  const isProtected = m.isMaster || m.isAdmin || whitelistHit(cfg, p.kookId, m.roles, p.qq) !== null
  const held = new Set(m.roles)
  const heldManaged = [cfg.memberRoleId, ...cfg.roleMap.map((e) => e.roleId)].filter((id, i, a) => held.has(id) && a.indexOf(id) === i)
  const returned = original.leftAt !== null
  const draft = (kind: Kind, outcome: Outcome, extra: Partial<Draft> = {}): Draft => ({
    input: p, kind, outcome: isProtected ? 'protected' : outcome, original, base, ...empty, isProtected, returned, ...extra,
  })

  // 6. no clear AA answer -> nothing is touched
  if (p.qq !== null && (!p.memberResult || p.memberResult.decision === 'unknown')) {
    const why = p.memberResult?.reason ?? 'AA_FAILED'
    return draft('unknown', 'unknown', { note: `AA 无法判断（${why}），本次不做任何改动` })
  }

  // 5. no link
  if (p.qq === null) {
    const lost = base.everLinked
    // Protected people without a link have no AA answer to follow: leave their roles alone.
    const revoke = isProtected ? [] : lost || !cfg.keepUnlinkedRoles ? heldManaged : []
    return draft(lost ? 'lost' : 'new', 'unlinked', { revoke, revokesMember: revoke.includes(cfg.memberRoleId) })
  }

  const mr = p.memberResult as GroupResult
  if (mr.decision === 'deny') {
    return draft('denied', 'denied', { revoke: heldManaged, revokesMember: held.has(cfg.memberRoleId) })
  }

  // 3. allow
  const grant: string[] = []
  const revoke: string[] = []
  if (!held.has(cfg.memberRoleId)) grant.push(cfg.memberRoleId)
  for (const e of cfg.roleMap) {
    const r = p.roleResults[e.roleId]
    if (!r) continue
    if (r.decision === 'allow' && !held.has(e.roleId)) grant.push(e.roleId)
    else if (r.decision === 'deny' && held.has(e.roleId)) revoke.push(e.roleId)
  }
  let nickname: string | null = null
  const card = mr.card?.trim() ?? ''
  if (cfg.nicknameSync && card && card !== m.nickname) {
    const len = charLength(card)
    if (len >= NICK_MIN && len <= NICK_MAX) nickname = card
  }
  return draft('allowed', 'allowed', { grant, revoke, nickname })
}

// ---------------------------------------------------------------- time rules for one person

interface Finalized {
  plan: PersonPlan
  /** Everything for a kick holds except mode, breaker and kickPerHour. */
  kickWanted: boolean
}

interface Released {
  kick: boolean
  revoke: boolean
}

function judgedRecord(d: Draft, now: number, released: Released): MemberRecord {
  const p = d.input
  const rec: MemberRecord = { ...d.base, everLinked: d.base.everLinked || p.qq !== null, releasedKick: released.kick, releasedRevoke: released.revoke }
  rec.lastResult = { at: now, qq: p.qq, member: p.memberResult, roles: p.roleResults }
  if (d.kind === 'allowed' || d.kind === 'denied') {
    rec.reason = p.memberResult?.reason ?? rec.reason
    rec.lastCheckedAt = now
  } else if (d.kind === 'new' || d.kind === 'lost') {
    rec.reason = 'NOT_LINKED'
    rec.lastCheckedAt = now
  }
  return rec
}

function cleared(rec: MemberRecord): MemberRecord {
  return { ...rec, deadline: null, deadlineWhy: null, deadlineStart: null, finalRemindedAt: null, extendedAt: null, returnExtendedAt: null, releasedKick: false, releasedRevoke: false }
}

function finalize(d: Draft, input: PlanInput, ctx: { released: Released; revokeBlocked: boolean }): Finalized {
  const { now, config: cfg, guild } = input
  const p = d.input
  const mode = cfg.mode
  const plan: PersonPlan = {
    kookId: p.kookId, outcome: d.outcome, grant: [...d.grant], revoke: [...d.revoke], nickname: d.nickname,
    countdown: 'none', remind: null, kick: false, record: d.original, withheld: [], note: d.note,
  }
  if (d.kind === 'absent') return { plan, kickWanted: false }
  if (d.kind === 'bot') {
    plan.record = d.base
    return { plan, kickWanted: false }
  }

  let rec = judgedRecord(d, now, ctx.released)
  if (d.isProtected) rec.protectedAt = now
  plan.record = rec

  if (ctx.revokeBlocked) {
    plan.revoke = []
    plan.withheld.push('breaker-revoke')
    return { plan, kickWanted: false }
  }

  if (d.kind === 'unknown') return { plan, kickWanted: false }

  if (d.kind === 'allowed' || d.isProtected) {
    // 3. qualified (or protected: a countdown that could never end in a kick is pointless) -> countdown off
    if (d.base.deadline !== null) {
      plan.countdown = 'cleared'
      rec = cleared(rec)
    } else if (rec.releasedKick || rec.releasedRevoke) rec = { ...rec, releasedKick: false, releasedRevoke: false }
    plan.record = rec
    return { plan, kickWanted: false }
  }

  // kinds denied / new / lost: countdown logic
  let deadline = rec.deadline
  let start = rec.deadlineStart
  let startedNow = false
  if (deadline === null) {
    // 4 / 5 / 7: new people count from max(firstSeen, activeSince, last time protected); denied and lost-link people from now
    start = d.kind === 'new' ? Math.max(rec.firstSeenAt, guild.activeSince ?? now, rec.protectedAt ?? 0) : now
    deadline = start + cfg.graceMs
    rec.deadlineWhy = d.kind === 'new' ? 'new' : 'denied'
    rec.finalRemindedAt = null
    rec.returnExtendedAt = null
    startedNow = true
    plan.countdown = 'started'
  } else {
    // already counting: the end time is kept (a bigger graceHours does not extend it), only the reason may change (new -> denied)
    if (d.kind !== 'new') rec.deadlineWhy = 'denied'
    if (start === null) start = deadline - cfg.graceMs
    // a smaller graceHours shortens it. A deadline that was moved by an extension is tied to its final reminder: left alone.
    // Overdue by the new length: the final reminder below still comes first (with its extension), and the kick rules
    // need it to be at least an hour old and newer than enforceSince, so nobody is kicked on the strength of the new length alone.
    const extended = (rec.extendedAt !== null && rec.extendedAt >= start) || (rec.returnExtendedAt !== null && rec.returnExtendedAt >= start)
    if (!extended) deadline = Math.min(deadline, start + cfg.graceMs)
  }
  rec.deadlineStart = start

  // 8. reminders
  // A final reminder only counts when it came after the countdown started AND at or after the last switch to enforce
  // and the last resume. Someone who came back has `finalRemindedAt` cleared in buildDraft, so it must be sent again.
  const gate = Math.max(guild.enforceSince ?? 0, guild.resumedAt ?? 0)
  const lastNeeded = rec.finalRemindedAt === null || rec.finalRemindedAt < start || rec.finalRemindedAt < gate
  const remaining = deadline - now
  if ((!startedNow || start < now) && lastNeeded && remaining <= cfg.remindBeforeMs) {
    plan.remind = 'last'
    // extend at most once per countdown (and once more after each new gate): if the reminder cannot be delivered,
    // repeating the extension every round would keep the person here forever
    // Someone who came back has their own single extension per countdown (the normal one may already be used up by the
    // first final reminder, which usually arrives a few minutes short of 12 hours); leaving again does not give another.
    const mayExtend = d.returned
      ? rec.returnExtendedAt === null || rec.returnExtendedAt < start
      : rec.extendedAt === null || rec.extendedAt < Math.max(start, gate)
    if (remaining < cfg.remindBeforeMs && !rec.releasedKick && mayExtend) {
      deadline = now + cfg.remindBeforeMs
      if (d.returned) rec.returnExtendedAt = now
      else rec.extendedAt = now
      if (!startedNow) plan.countdown = 'extended'
    }
  } else if (startedNow) {
    if (d.kind === 'new') {
      const recent = d.base.newRemindedAt !== null && now - d.base.newRemindedAt < NEW_REMIND_DEDUP_MS
      plan.remind = recent ? null : 'new'
    } else plan.remind = 'denied'
  }
  rec.deadline = deadline

  // 9. kick conditions that are pure
  const deadlinePassed = !startedNow && now >= deadline
  const wasPassed = !startedNow && rec.deadline !== null && now >= (d.base.deadline ?? Infinity)
  const reminded = d.base.finalRemindedAt
  const finalOk = reminded !== null && start !== null && reminded > start && reminded >= gate && now - reminded >= KICK_AFTER_REMIND_MS
  if (wasPassed && !finalOk && mode === 'enforce') plan.withheld.push('no-final-reminder')
  plan.record = rec
  return { plan, kickWanted: deadlinePassed && finalOk && p.fresh }
}

// ---------------------------------------------------------------- batch

function holdText(kind: 'kick' | 'revoke', n: number, threshold: number, windowCount: number, hours: number): string {
  const what = kind === 'kick' ? '踢人' : '收回「成员」身份组'
  return `⚠️ ${what}熔断：本轮要处理 ${n} 人，窗口内已处理 ${windowCount} 人，阈值 ${threshold}；暂停 ${what} ${Math.round((hours * 10)) / 10} 小时`
}

export const planBatch: PlanBatchFn = (input: PlanInput): PlanResult => {
  const { now, config: cfg, guild } = input
  const drafts = input.people.map((p) => buildDraft(p, input))

  if (cfg.mode === 'off') return finish(input, drafts, drafts.map((d) => idle(d)), guild.hold, [], null)
  if (cfg.mode === 'report') return finish(input, drafts, drafts.map((d) => reportPlan(d, input)), guild.hold, [], null)

  const tk = breakerThreshold(guild.memberCount, cfg)
  // Without a complete patrol there is no size; revoking must still work for link events, so fall back to the plain count.
  const tr = guild.memberCount === null ? Math.max(1, cfg.breakerCount) : tk

  // 11. too many linked people without a clear answer: set the whole round aside
  const unknownIds = drafts.filter((d) => d.input.member && d.input.qq !== null && (!d.input.memberResult || d.input.memberResult.decision === 'unknown')).map((d) => d.input.kookId)
  if (unknownIds.length > tr) {
    const alert: PlanAlert = {
      kind: 'unknown-heavy', kookIds: unknownIds,
      text: `⚠️ AA 无法判断的人太多，本轮没有做任何改动（无法判断 ${unknownIds.length} 人，阈值 ${tr}）`,
    }
    const plans = drafts.map((d) => { const plan = idle(d); if (d.kind !== 'absent') plan.withheld.push('unknown-heavy'); return plan })
    return finish(input, drafts, plans, guild.hold, [alert], `AA 无法判断的人太多（${unknownIds.length} 人 > ${tr}）`)
  }

  const fins = drafts.map((d) => finalize(d, input, { released: { kick: d.base.releasedKick, revoke: d.base.releasedRevoke }, revokeBlocked: false }))

  const canKick = cfg.mode === 'enforce' && guild.listComplete && guild.memberCount !== null
  const revokeCand = drafts.filter((d) => d.revokesMember && !d.base.releasedRevoke).map((d) => d.input.kookId)
  const kickCand = canKick ? drafts.filter((d, i) => fins[i].kickWanted && !d.base.releasedKick).map((d) => d.input.kookId) : []

  // 10. breakers
  const hold = guild.hold
  const alerts: PlanAlert[] = []
  const blockedRevoke = new Set<string>()
  const blockedKick = new Set<string>()
  const releasedKickNow = new Set<string>()
  const releasedRevokeNow = new Set<string>()
  const triggered = new Set<'kick' | 'revoke'>()
  const retained = new Set<'kick' | 'revoke'>()
  const newBlockedIds = new Set<string>()
  const hours = cfg.breakerCooldownMs / HOUR
  // F1: a batch about other people must not end or release a hold
  const completePatrol = input.source === 'patrol' && guild.listComplete
  const listed = new Set(input.people.map((p) => p.kookId))
  const covers = completePatrol || (guild.listComplete && !!hold && hold.blocked.every((id) => listed.has(id)))

  const evalType = (t: 'kick' | 'revoke', cand: string[], threshold: number, windowCount: number, blocked: Set<string>, releasedNow: Set<string>) => {
    const holdsT = !!hold && (hold.blocks === 'both' || hold.blocks === t)
    const freshCheck = (ids: string[]) => {
      if (ids.length > 0 && windowCount + ids.length > threshold) {
        for (const id of ids) { blocked.add(id); newBlockedIds.add(id) }
        triggered.add(t)
        alerts.push({ kind: t === 'kick' ? 'breaker-kick' : 'breaker-revoke', kookIds: ids, text: holdText(t, ids.length, threshold, windowCount, hours) })
      }
    }
    if (!hold || !holdsT) return freshCheck(cand)
    if (now < hold.until) {
      // still cooling down. Only a complete patrol sees everybody: any other batch keeps the hold as it is
      if (!completePatrol) { for (const id of cand) blocked.add(id); retained.add(t); return }
      // back to normal as soon as this batch would not trip a fresh breaker
      const recovered = cand.length === 0 || (cand.length <= threshold && windowCount + cand.length <= threshold)
      if (!recovered) { for (const id of cand) blocked.add(id); retained.add(t) }
      return
    }
    // cool-down is over: only a batch that covers the blocked people may release them (or cool down again)
    if (!covers) { for (const id of cand) blocked.add(id); retained.add(t); return }
    // the same people go ahead as "released"; a big change cools down again
    const old = new Set(hold.blocked)
    const newcomers = cand.filter((id) => !old.has(id))
    if (newcomers.length <= threshold) {
      for (const id of cand) if (old.has(id)) releasedNow.add(id)
      freshCheck(newcomers)
    } else freshCheck(cand)
  }
  const kickWindow = guild.windowKicks
  evalType('revoke', revokeCand, tr, guild.windowRevokes, blockedRevoke, releasedRevokeNow)
  evalType('kick', kickCand, tk, kickWindow, blockedKick, releasedKickNow)

  let holdOut: HoldState | null = null
  if (triggered.size > 0 || retained.size > 0) {
    const types = new Set([...triggered, ...retained])
    const blocks: HoldState['blocks'] = types.size === 2 ? 'both' : [...types][0]
    if (triggered.size > 0) {
      const blockedIds = new Set([...newBlockedIds, ...(retained.size > 0 && hold ? hold.blocked : [])])
      holdOut = {
        since: hold && now < hold.until ? hold.since : now, until: now + cfg.breakerCooldownMs, blocks,
        blocked: [...blockedIds], note: `熔断冷静中，${hours} 小时后同一批人自动放行`,
      }
    } else holdOut = { ...hold!, blocks }
  }
  const releasedNow = new Set([...releasedKickNow, ...releasedRevokeNow])
  if (releasedNow.size > 0) {
    alerts.push({ kind: 'released', kookIds: [...releasedNow], text: `✅ 冷静期结束，${releasedNow.size} 人按原计划继续处理（已放行，不再顺延、不再计入熔断）` })
  } else if (hold && !holdOut) {
    alerts.push({ kind: 'breaker-ended', kookIds: [], text: '✅ 熔断已解除（要处理的人数已恢复正常）' })
  }

  // re-run the people whose situation changed (blocked revoke, newly released)
  const finals = drafts.map((d, i) => {
    const id = d.input.kookId
    if (blockedRevoke.has(id) || releasedNow.has(id)) {
      return finalize(d, input, {
        released: { kick: d.base.releasedKick || releasedKickNow.has(id), revoke: d.base.releasedRevoke || releasedRevokeNow.has(id) },
        revokeBlocked: blockedRevoke.has(id),
      })
    }
    return fins[i]
  })

  // kick selection: breaker, then kickPerHour (oldest deadline first)
  const wanted = finals.map((f, i) => ({ f, i })).filter(({ f }) => f.kickWanted)
  if (cfg.mode !== 'enforce') {
    for (const { f } of wanted) f.plan.withheld.push('mode')
  } else if (canKick) {
    let slots = Math.max(0, cfg.kickPerHour - guild.kicksLastHour)
    const order = wanted
      .filter(({ f }) => !blockedKick.has(f.plan.kookId))
      .sort((a, b) => (a.f.plan.record.deadline ?? 0) - (b.f.plan.record.deadline ?? 0) || a.i - b.i)
    for (const { f } of wanted) if (blockedKick.has(f.plan.kookId)) f.plan.withheld.push('breaker-kick')
    for (const { f } of order) {
      if (slots > 0) { f.plan.kick = true; slots-- } else f.plan.withheld.push('kick-per-hour')
    }
  }

  return finish(input, drafts, finals.map((f) => f.plan), holdOut, alerts, null)
}

function idle(d: Draft): PersonPlan {
  return {
    kookId: d.input.kookId, outcome: d.outcome, grant: [], revoke: [], nickname: null, countdown: 'none', remind: null,
    kick: false, record: d.original, withheld: [], note: d.kind === 'unknown' ? d.note : '',
  }
}

/** report mode: what would be done, nothing is written but `firstSeenAt` (the row is only created). */
function reportPlan(d: Draft, input: PlanInput): PersonPlan {
  const plan = idle(d)
  if (d.kind === 'absent' || d.kind === 'bot' || d.kind === 'unknown') return plan
  plan.grant = d.grant
  plan.revoke = d.revoke
  plan.nickname = d.nickname
  const wouldCount = !d.isProtected && (d.kind === 'denied' || d.kind === 'new' || d.kind === 'lost') && d.base.deadline === null
  const wouldClear = (d.kind === 'allowed' || d.isProtected) && d.base.deadline !== null
  if (d.grant.length || d.revoke.length || d.nickname !== null || wouldCount || wouldClear) plan.withheld.push('mode')
  void input
  return plan
}

function finish(
  input: PlanInput, drafts: Draft[], plans: PersonPlan[], hold: HoldState | null, alerts: PlanAlert[], roundSkipped: string | null,
): PlanResult {
  const counts: PlanCounts = { people: 0, linked: 0, qualified: 0, grants: 0, revokes: 0, nicknames: 0, counting: 0, kicks: 0 }
  plans.forEach((plan, i) => {
    const d = drafts[i]
    if (d.kind === 'absent') return
    counts.people++
    if (d.kind !== 'bot' && d.input.qq !== null) counts.linked++
    if (d.kind === 'allowed') counts.qualified++
    counts.grants += plan.grant.length
    counts.revokes += plan.revoke.length
    if (plan.nickname !== null) counts.nicknames++
    if (plan.record.deadline !== null) counts.counting++
    if (plan.kick) counts.kicks++
  })
  void input
  return { people: plans, hold, alerts, roundSkipped, counts }
}
