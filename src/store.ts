// Database tables (all prefixed `aakook_`) and small read/write helpers.
//
// Koishi adds columns for new fields automatically but never drops or renames them. All times are stored as
// timestamps and handed to the rest of the plugin as epoch milliseconds (see types.ts).

import type { Context } from 'koishi'
import type { AuditRecord, CodeRecord, LinkRecord, MemberRecord, PendingRecord, StoredResult } from './types'

interface LinkRow { kookId: string; qq: string; linkedAt: Date }
interface CodeRow { code: string; kookId: string; expiresAt: Date }
interface PendingRow { code: string; kookId: string; qq: string; expiresAt: Date }
interface MemberRow {
  guildId: string
  kookId: string
  firstSeenAt: Date
  everLinked: boolean
  deadline: Date | null
  deadlineWhy: string | null
  deadlineStart: Date | null
  reason: string
  finalRemindedAt: Date | null
  newRemindedAt: Date | null
  releasedKick: boolean
  releasedRevoke: boolean
  extendedAt: Date | null
  returnExtendedAt: Date | null
  leftAt: Date | null
  kickedByBot: boolean
  protectedAt: Date | null
  lastCheckedAt: Date | null
  lastResult: string
}
interface KvRow { key: string; value: string }
interface AuditRow { id: number; at: Date; action: string; kookId: string; qq: string; detail: string; actor: string }

declare module 'koishi' {
  interface Tables {
    aakook_link: LinkRow
    aakook_code: CodeRow
    aakook_pending: PendingRow
    aakook_member: MemberRow
    aakook_kv: KvRow
    aakook_audit: AuditRow
  }
}

export const AUDIT_KEEP_DAYS = 180

export function extendModels(ctx: Context) {
  ctx.model.extend('aakook_link', {
    kookId: { type: 'string', length: 32 },
    qq: { type: 'string', length: 32 },
    linkedAt: 'timestamp',
  }, { primary: 'kookId', unique: ['qq'] })

  ctx.model.extend('aakook_code', {
    code: { type: 'string', length: 16 },
    kookId: { type: 'string', length: 32 },
    expiresAt: 'timestamp',
  }, { primary: 'code' })

  ctx.model.extend('aakook_pending', {
    code: { type: 'string', length: 16 },
    kookId: { type: 'string', length: 32 },
    qq: { type: 'string', length: 32 },
    expiresAt: 'timestamp',
  }, { primary: 'code' })

  ctx.model.extend('aakook_member', {
    guildId: { type: 'string', length: 32 },
    kookId: { type: 'string', length: 32 },
    firstSeenAt: 'timestamp',
    everLinked: { type: 'boolean', initial: false },
    deadline: { type: 'timestamp', nullable: true },
    deadlineWhy: { type: 'string', length: 16, nullable: true },
    deadlineStart: { type: 'timestamp', nullable: true },
    reason: { type: 'string', length: 64, initial: '' },
    finalRemindedAt: { type: 'timestamp', nullable: true },
    newRemindedAt: { type: 'timestamp', nullable: true },
    releasedKick: { type: 'boolean', initial: false },
    releasedRevoke: { type: 'boolean', initial: false },
    extendedAt: { type: 'timestamp', nullable: true },
    returnExtendedAt: { type: 'timestamp', nullable: true },
    leftAt: { type: 'timestamp', nullable: true },
    kickedByBot: { type: 'boolean', initial: false },
    protectedAt: { type: 'timestamp', nullable: true },
    lastCheckedAt: { type: 'timestamp', nullable: true },
    lastResult: { type: 'text', initial: '' },
  }, { primary: ['guildId', 'kookId'] })

  ctx.model.extend('aakook_kv', {
    key: { type: 'string', length: 255 },
    value: 'text',
  }, { primary: 'key' })

  ctx.model.extend('aakook_audit', {
    id: 'unsigned',
    at: 'timestamp',
    action: { type: 'string', length: 32 },
    kookId: { type: 'string', length: 32 },
    qq: { type: 'string', length: 32 },
    detail: 'text',
    actor: { type: 'string', length: 64 },
  }, { primary: 'id', autoInc: true })
}

const ms = (value: Date | null | undefined): number | null => (value ? new Date(value).getTime() : null)
const date = (value: number | null | undefined): Date | null => (value === null || value === undefined ? null : new Date(value))

function parseResult(text: string | null | undefined): StoredResult | null {
  if (!text) return null
  try {
    return JSON.parse(text) as StoredResult
  } catch {
    return null
  }
}

export function rowToMember(row: MemberRow): MemberRecord {
  return {
    guildId: row.guildId,
    kookId: row.kookId,
    firstSeenAt: ms(row.firstSeenAt) ?? 0,
    everLinked: !!row.everLinked,
    deadline: ms(row.deadline),
    deadlineWhy: row.deadlineWhy === 'new' || row.deadlineWhy === 'denied' ? row.deadlineWhy : null,
    deadlineStart: ms(row.deadlineStart),
    reason: row.reason ?? '',
    finalRemindedAt: ms(row.finalRemindedAt),
    newRemindedAt: ms(row.newRemindedAt),
    releasedKick: !!row.releasedKick,
    releasedRevoke: !!row.releasedRevoke,
    extendedAt: ms(row.extendedAt),
    returnExtendedAt: ms(row.returnExtendedAt),
    leftAt: ms(row.leftAt),
    kickedByBot: !!row.kickedByBot,
    protectedAt: ms(row.protectedAt),
    lastCheckedAt: ms(row.lastCheckedAt),
    lastResult: parseResult(row.lastResult),
  }
}

export function memberToRow(record: MemberRecord): MemberRow {
  return {
    guildId: record.guildId,
    kookId: record.kookId,
    firstSeenAt: new Date(record.firstSeenAt),
    everLinked: record.everLinked,
    deadline: date(record.deadline),
    deadlineWhy: record.deadlineWhy,
    deadlineStart: date(record.deadlineStart),
    reason: record.reason,
    finalRemindedAt: date(record.finalRemindedAt),
    newRemindedAt: date(record.newRemindedAt),
    releasedKick: record.releasedKick,
    releasedRevoke: record.releasedRevoke,
    extendedAt: date(record.extendedAt),
    returnExtendedAt: date(record.returnExtendedAt),
    leftAt: date(record.leftAt),
    kickedByBot: record.kickedByBot,
    protectedAt: date(record.protectedAt),
    lastCheckedAt: date(record.lastCheckedAt),
    lastResult: record.lastResult ? JSON.stringify(record.lastResult) : '',
  }
}

/** A fresh record for someone seen for the first time. */
export function newMemberRecord(guildId: string, kookId: string, firstSeenAt: number): MemberRecord {
  return {
    guildId, kookId, firstSeenAt,
    everLinked: false, deadline: null, deadlineWhy: null, deadlineStart: null, reason: '',
    finalRemindedAt: null, newRemindedAt: null, releasedKick: false, releasedRevoke: false, extendedAt: null, returnExtendedAt: null, leftAt: null, kickedByBot: false, protectedAt: null,
    lastCheckedAt: null, lastResult: null,
  }
}

// ---------------------------------------------------------------- kv keys

/** Every key that depends on the server carries the guild id, so changing `guildId` starts clean. */
export const kvKeys = {
  /** AA event cursor; separate from aaqqbot's key on purpose. */
  cursor: (aaBaseUrl: string) => `cursor:${aaBaseUrl.trim().replace(/\/+$/, '')}`,
  paused: (guildId: string) => `paused:${guildId}`,
  hold: (guildId: string) => `hold:${guildId}`,
  activeSince: (guildId: string) => `activeSince:${guildId}`,
  /** When the server last switched to enforce (a final reminder older than this does not count). */
  enforceSince: (guildId: string) => `enforceSince:${guildId}`,
  /** When the plugin last resumed (after a pause, a config error or mode off). */
  resumedAt: (guildId: string) => `resumedAt:${guildId}`,
  /** Set while the plugin could not work (config error / mode off); the next batch turns it into `resumedAt`. */
  blockedAt: (guildId: string) => `blockedAt:${guildId}`,
  /** Member count of the last complete patrol. */
  memberCount: (guildId: string) => `memberCount:${guildId}`,
  lastPatrol: (guildId: string) => `lastPatrol:${guildId}`,
  /** Cached AA group list. */
  groupsCache: (aaBaseUrl: string) => `groups:${aaBaseUrl.trim().replace(/\/+$/, '')}`,
  /** `(person, action, target)` failures already reported. */
  failures: (guildId: string) => `failures:${guildId}`,
  /** `(person, note)` -> when it was last put into a report (once a day). */
  notes: (guildId: string) => `notes:${guildId}`,
  /** Corp ticker -> KOOK role id of the roles the plugin made (or claimed); the only roles it ever touches for corps. */
  corpRoles: (guildId: string) => `corpRoles:${guildId}`,
  /** Corp ticker -> the channel group made for it (`CorpChannelEntry`); a group is never made twice, a deleted one never again. */
  corpChannels: (guildId: string) => `corpChannels:${guildId}`,
}

export class Store {
  constructor(private ctx: Context, private now: () => number = Date.now) {}

  private get db() {
    return this.ctx.database
  }

  // ---------------------------------------------------------------- links

  async linkByKook(kookId: string): Promise<LinkRecord | null> {
    const [row] = await this.db.get('aakook_link', { kookId })
    return row ? { kookId: row.kookId, qq: row.qq, linkedAt: ms(row.linkedAt) ?? 0 } : null
  }

  async linkByQq(qq: string): Promise<LinkRecord | null> {
    const [row] = await this.db.get('aakook_link', { qq })
    return row ? { kookId: row.kookId, qq: row.qq, linkedAt: ms(row.linkedAt) ?? 0 } : null
  }

  async allLinks(): Promise<LinkRecord[]> {
    return (await this.db.get('aakook_link', {})).map((row) => ({ kookId: row.kookId, qq: row.qq, linkedAt: ms(row.linkedAt) ?? 0 }))
  }

  /** Links for a set of QQs (the AA `recheck` events). */
  async linksByQqs(qqs: string[]): Promise<LinkRecord[]> {
    if (!qqs.length) return []
    return (await this.db.get('aakook_link', { qq: qqs })).map((row) => ({ kookId: row.kookId, qq: row.qq, linkedAt: ms(row.linkedAt) ?? 0 }))
  }

  /**
   * Make `kookId` ↔ `qq` the one link for both sides: an older link of the same KOOK id and an older link
   * of the same QQ (held by another KOOK id) are removed first. Returns what was replaced.
   * The caller must serialise calls (link.ts holds its lock).
   */
  async setLink(kookId: string, qq: string, at = this.now()): Promise<{ replacedKook: LinkRecord | null; replacedQq: LinkRecord | null }> {
    const replacedKook = await this.linkByKook(kookId)
    const replacedQq = await this.linkByQq(qq)
    if (replacedQq && replacedQq.kookId !== kookId) await this.db.remove('aakook_link', { kookId: replacedQq.kookId })
    await this.db.upsert('aakook_link', [{ kookId, qq, linkedAt: new Date(at) }])
    return { replacedKook, replacedQq: replacedQq && replacedQq.kookId !== kookId ? replacedQq : null }
  }

  /** Returns the removed link, or null if there was none. */
  async removeLink(kookId: string): Promise<LinkRecord | null> {
    const existing = await this.linkByKook(kookId)
    if (existing) await this.db.remove('aakook_link', { kookId })
    return existing
  }

  // ---------------------------------------------------------------- codes

  async putCode(record: CodeRecord) {
    await this.db.upsert('aakook_code', [{ code: record.code, kookId: record.kookId, expiresAt: new Date(record.expiresAt) }])
  }

  async codeOf(code: string): Promise<CodeRecord | null> {
    const [row] = await this.db.get('aakook_code', { code })
    return row ? { code: row.code, kookId: row.kookId, expiresAt: ms(row.expiresAt) ?? 0 } : null
  }

  /**
   * Delete a code and return it; null when it does not exist, is already used, or has expired.
   * "Delete first, continue only if the delete worked" is how one code can only succeed once.
   */
  async takeCode(code: string, at = this.now()): Promise<CodeRecord | null> {
    const record = await this.codeOf(code)
    if (!record) return null
    const result = await this.db.remove('aakook_code', { code })
    if (result && typeof result.removed === 'number' && result.removed < 1) return null
    return record.expiresAt > at ? record : null
  }

  /** Drops this person's open codes and any switch of QQ waiting for confirmation. */
  async removeCodesOf(kookId: string) {
    await this.db.remove('aakook_code', { kookId })
    await this.db.remove('aakook_pending', { kookId })
  }

  async pruneCodes(at = this.now()) {
    await this.db.remove('aakook_code', { expiresAt: { $lt: new Date(at) } })
    await this.db.remove('aakook_pending', { expiresAt: { $lt: new Date(at) } })
  }

  // ---------------------------------------------------------------- pending switches of QQ

  async putPending(record: PendingRecord) {
    await this.db.upsert('aakook_pending', [{ code: record.code, kookId: record.kookId, qq: record.qq, expiresAt: new Date(record.expiresAt) }])
  }

  async pendingOf(code: string): Promise<PendingRecord | null> {
    const [row] = await this.db.get('aakook_pending', { code })
    return row ? { code: row.code, kookId: row.kookId, qq: row.qq, expiresAt: ms(row.expiresAt) ?? 0 } : null
  }

  async removePending(code: string) {
    await this.db.remove('aakook_pending', { code })
  }

  // ---------------------------------------------------------------- members

  async member(guildId: string, kookId: string): Promise<MemberRecord | null> {
    const [row] = await this.db.get('aakook_member', { guildId, kookId })
    return row ? rowToMember(row) : null
  }

  async members(guildId: string): Promise<MemberRecord[]> {
    return (await this.db.get('aakook_member', { guildId })).map(rowToMember)
  }

  /** Members that have a countdown running. */
  async countingMembers(guildId: string): Promise<MemberRecord[]> {
    return (await this.db.get('aakook_member', { guildId })).filter((row) => row.deadline).map(rowToMember)
  }

  async saveMembers(records: MemberRecord[]) {
    if (records.length) await this.db.upsert('aakook_member', records.map(memberToRow))
  }

  /** Return the row, creating it (with `firstSeenAt = at`) when missing. */
  async ensureMember(guildId: string, kookId: string, at = this.now()): Promise<MemberRecord> {
    const existing = await this.member(guildId, kookId)
    if (existing) return existing
    const created = newMemberRecord(guildId, kookId, at)
    await this.saveMembers([created])
    return created
  }

  /** Patch some fields of an existing row; does nothing if the row is missing. Returns the new row or null. */
  async patchMember(guildId: string, kookId: string, patch: Partial<MemberRecord>): Promise<MemberRecord | null> {
    const existing = await this.member(guildId, kookId)
    if (!existing) return null
    const next = { ...existing, ...patch, guildId, kookId }
    await this.saveMembers([next])
    return next
  }

  async removeMembers(guildId: string, kookIds: string[]) {
    if (kookIds.length) await this.db.remove('aakook_member', { guildId, kookId: kookIds })
  }

  // ---------------------------------------------------------------- kv

  async getKv<T>(key: string): Promise<T | undefined> {
    const [row] = await this.db.get('aakook_kv', { key })
    if (!row) return undefined
    try {
      return JSON.parse(row.value) as T
    } catch {
      return undefined
    }
  }

  async setKv(key: string, value: unknown) {
    await this.db.upsert('aakook_kv', [{ key, value: JSON.stringify(value) }])
  }

  async removeKv(key: string) {
    await this.db.remove('aakook_kv', { key })
  }

  // ---------------------------------------------------------------- audit

  async audit(action: string, kookId: string, qq: string, detail: string, actor = 'bot') {
    await this.db.create('aakook_audit', { at: new Date(this.now()), action, kookId, qq, detail, actor })
  }

  /** How many audit rows of these actions exist since `since` (breaker windows). */
  async countAudit(actions: string[], since: number): Promise<number> {
    return (await this.db.get('aakook_audit', { action: actions, at: { $gte: new Date(since) } }, ['id'])).length
  }

  async auditSince(actions: string[], since: number): Promise<AuditRecord[]> {
    const rows = await this.db.get('aakook_audit', { action: actions, at: { $gte: new Date(since) } })
    return rows.map((row) => ({ id: row.id, at: ms(row.at) ?? 0, action: row.action, kookId: row.kookId, qq: row.qq, detail: row.detail, actor: row.actor }))
  }

  async recentAudit(limit: number): Promise<AuditRecord[]> {
    const rows = await this.db.select('aakook_audit').orderBy('id', 'desc').limit(limit).execute()
    return rows.map((row) => ({ id: row.id, at: ms(row.at) ?? 0, action: row.action, kookId: row.kookId, qq: row.qq, detail: row.detail, actor: row.actor }))
  }

  async pruneAudit(at = this.now()) {
    await this.db.remove('aakook_audit', { at: { $lt: new Date(at - AUDIT_KEEP_DAYS * 86400_000) } })
  }
}
