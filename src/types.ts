// Shared types: the contract between link.ts (K2), policy.ts (K3-K5), guard.ts (K6) and commands.ts (K7).
// Everything here is plain data (numbers are epoch milliseconds, ids are strings) so policy.ts can stay pure.
// Read docs/DESIGN.md for the rules behind each field.

import type { Context } from 'koishi'
import type { Config, Mode, RoleMapEntry } from './config'
import type { Store } from './store'

export type { Mode, RoleMapEntry }

// ================================================================ database records

export type DeadlineWhy = 'new' | 'denied'

/** One row of `aakook_link`. */
export interface LinkRecord {
  kookId: string
  qq: string
  linkedAt: number
}

/** One row of `aakook_code`. */
export interface CodeRecord {
  /** `KOOK-XXXXXX`, upper case. */
  code: string
  kookId: string
  expiresAt: number
}

/** One row of `aakook_pending`: a switch of QQ that only `qq` may confirm (in a private chat) before `expiresAt`. */
export interface PendingRecord {
  code: string
  kookId: string
  qq: string
  expiresAt: number
}

/** One row of `aakook_member` (primary key guildId + kookId), converted to plain numbers. */
export interface MemberRecord {
  guildId: string
  kookId: string
  firstSeenAt: number
  /** Ever had a link (even if unlinked since). Decides `new` (never linked) vs `denied`. */
  everLinked: boolean
  /** End of the countdown; null = not counting down. */
  deadline: number | null
  deadlineWhy: DeadlineWhy | null
  /** When the current countdown started (needed by the "final reminder came after the countdown started" kick rule). */
  deadlineStart: number | null
  /** Last AA reason (`NOT_BOUND`, `NO_ACCESS`, `NOT_LINKED` ...). */
  reason: string
  /** When the final reminder of the *current* countdown was delivered; set by guard after a successful delivery. */
  finalRemindedAt: number | null
  /** When the "welcome, please verify" reminder was last delivered; set by guard after a successful delivery. */
  newRemindedAt: number | null
  /** Released from a kick hold: no more extensions, kicks not counted by the breaker, only `kickPerHour` applies. */
  releasedKick: boolean
  /** Released from a "revoke member" hold: the revocation is not counted by the breaker again. */
  releasedRevoke: boolean
  /** When this countdown was last extended (a final reminder could not be delivered in time); null = never. */
  extendedAt: number | null
  /** When this countdown got its one extra extension for coming back after leaving; null = never. Cleared when a countdown starts. */
  returnExtendedAt: number | null
  /** When the person left the server; null = in the server. */
  leftAt: number | null
  kickedByBot: boolean
  /** Last time the person was judged protected (whitelist, admin ...); null = never. A never-linked person who loses protection counts the grace period from here. */
  protectedAt: number | null
  lastCheckedAt: number | null
  /** Latest judgement summary, for the 「状态」 command. */
  lastResult: StoredResult | null
}

/** What 「状态」 shows without calling AA again (10 minute cache). */
export interface StoredResult {
  at: number
  /** The QQ judged (null = no link). */
  qq: string | null
  member: GroupResult | null
  /** roleId -> result, only for roles that got an answer. */
  roles: Record<string, GroupResult>
}

export interface AuditRecord {
  id: number
  at: number
  action: string
  kookId: string
  qq: string
  detail: string
  actor: string
}

// ================================================================ AA judgement, per group

/**
 * One AA answer for one (person, group). `unknown` covers everything that is not a clear answer:
 * AA `review`, a failed call, a missing answer, a group with a config error. `unknown` never changes anything.
 */
export interface GroupResult {
  decision: 'allow' | 'deny' | 'unknown'
  /** AA reason code, or a plugin code: `NOT_LINKED`, `AA_FAILED`, `CONFIG`. */
  reason: string
  /** AA name card (only for `allow`). */
  card: string | null
}

// ================================================================ KOOK side

/** A server member as seen in the member list (built by `KookApi.listMembers`). */
export interface KookMember {
  id: string
  username: string
  identifyNum: string
  /** Current server nickname; null = the API did not tell (treated as "different"). */
  nickname: string | null
  /** Role ids as strings. */
  roles: string[]
  isMaster: boolean
  isBot: boolean
  /** Has a role with the administrator permission (computed by guard from `listRoles`). */
  isAdmin: boolean
  /** Join time in ms; null if unknown. */
  joinedAt: number | null
}

export interface KookRole {
  id: string
  name: string
  permissions: number
  /** `permissions` has the administrator bit. */
  isAdmin: boolean
}

/** A channel (or category) as seen in the channel list. */
export interface KookChannel {
  id: string
  name: string
  isCategory: boolean
  /** Category id; '' = none. */
  parentId: string
}

/** Permission overwrites of one channel (ids as strings; allow / deny are KOOK permission bit sets). */
export interface ChannelRoles {
  roles: Array<{ id: string; allow: number; deny: number }>
  users: Array<{ id: string; allow: number; deny: number }>
}

/** Result of reading the whole member list. */
export interface MemberListResult {
  /** True only if every page was read. When false, no kick and no "left the server" processing may happen. */
  complete: boolean
  members: KookMember[]
  /** Why it is incomplete (one line), if it is. */
  error?: string
}

/** Thin wrapper over `bot.internal` (src/kook.ts implements it; tests use FakeKook). Every method may throw. */
export interface KookApi {
  grantRole(guildId: string, userId: string, roleId: string): Promise<void>
  revokeRole(guildId: string, userId: string, roleId: string): Promise<void>
  setNickname(guildId: string, userId: string, nickname: string): Promise<void>
  /** Uses KOOK's `target_id` parameter. */
  kick(guildId: string, userId: string): Promise<void>
  listMembers(guildId: string): Promise<MemberListResult>
  /** Single person (used right before a kick). `null` when the person is not in the server. */
  getMember(guildId: string, userId: string): Promise<KookMember | null>
  /** The user id of the server owner (`master_id` of the guild view), or null when KOOK did not tell. */
  getMasterId(guildId: string): Promise<string | null>
  listRoles(guildId: string): Promise<KookRole[]>
  /** Make a new server role with this name (KOOK `guild-role/create`); returns it. */
  createRole(guildId: string, name: string): Promise<KookRole>
  /** Set a role's permissions, hoist and mentionable to 0 (KOOK `guild-role/update`); a new role starts with KOOK's default permissions. */
  resetRole(guildId: string, roleId: string): Promise<void>
  /** Every channel and category of the server (KOOK `channel/list`). Throws when the answer is not a trustworthy list. */
  listChannels(guildId: string): Promise<KookChannel[]>
  /** Make a text channel, voice channel or category (a category has no `parentId`). */
  createChannel(guildId: string, name: string, options?: { parentId?: string; voice?: boolean; category?: boolean }): Promise<KookChannel>
  /** Set one overwrite of a channel (creates it first when the channel has none for this role / user). */
  setChannelRole(channelId: string, target: { type: 'role_id' | 'user_id'; value: string }, allow: number, deny: number): Promise<void>
  getChannelRoles(channelId: string): Promise<ChannelRoles>
  /** Private message; returns false when it could not be delivered (never throws for "cannot DM"). */
  sendDirect(userId: string, content: string): Promise<boolean>
  /** Temp message only `userId` can see in a channel; false when it failed. */
  sendTemp(channelId: string, userId: string, content: string): Promise<boolean>
  /** Plain channel message (KMarkdown). */
  sendChannel(channelId: string, content: string): Promise<boolean>
  /** A card message (type 10) in a channel; returns the message id ('' if KOOK did not give one). Throws on failure. */
  sendCard(channelId: string, cardJson: string): Promise<string>
}

// ================================================================ policy (K3-K5, pure)

/** The config values policy needs, normalised (ids are strings). Built by `toPolicyConfig(config)` in config.ts. */
export interface PolicyConfig {
  mode: Mode
  graceMs: number
  remindBeforeMs: number
  memberRoleId: string
  roleMap: RoleMapEntry[]
  whitelist: string[]
  /** KOOK role ids: holding any of them counts as being on the whitelist. */
  whitelistRoles: string[]
  /** QQ numbers: a person whose linked QQ is in this list counts as being on the whitelist. */
  qqWhitelist: string[]
  nicknameSync: boolean
  keepUnlinkedRoles: boolean
  breakerCount: number
  breakerPercent: number
  breakerCooldownMs: number
  kickPerHour: number
}

/** Where a batch comes from; only used in reports and audit text. */
export type PlanSource = 'patrol' | 'tick' | 'event' | 'join' | 'link'

/** Everything policy needs to know about one person. */
export interface PersonInput {
  kookId: string
  /** From the member list; null = not in the server right now (policy does nothing for them). */
  member: KookMember | null
  /** Stored row; null = never seen (policy creates it with `firstSeenAt = firstSeenAtHint`). */
  record: MemberRecord | null
  /** Join time to use for a person without a record (from the event, already sanity-checked, or "now" for patrol finds). */
  firstSeenAtHint: number
  /** Linked QQ; null = no link. */
  qq: string | null
  /** AA answer for the member group; null when there is no link. */
  memberResult: GroupResult | null
  /** AA answers for roleMap groups by KOOK role id. A missing key means "no answer": the role is left alone. */
  roleResults: Record<string, GroupResult>
  /** The person's AA answers are fresh (judged in this very run), required before a kick is allowed. */
  fresh: boolean
}

/** Server-wide numbers and persisted breaker state that policy needs. */
export interface GuildContext {
  /** Server size from the last *complete* patrol; null = never had one (nobody is kicked then). */
  memberCount: number | null
  /** This batch's member list was complete (patrol) or is irrelevant (other sources pass true). */
  listComplete: boolean
  /** Kicks done in the last `breakerCooldownHours` (all paths). */
  windowKicks: number
  /** First-time "member" revocations in the last `breakerCooldownHours` (all paths). */
  windowRevokes: number
  /** Kicks done in the last 60 minutes (for `kickPerHour`). */
  kicksLastHour: number
  /** Persisted cool-down state; null = none. */
  hold: HoldState | null
  /** When the server first entered sync / enforce (kv `activeSince:<guildId>`); null = not yet. */
  activeSince: number | null
  /** When the server last switched to enforce (kv `enforceSince:<guildId>`); a final reminder older than this does not count. */
  enforceSince?: number | null
  /** When the plugin last came back from a pause / config error / off (kv `resumedAt:<guildId>`); same rule. */
  resumedAt?: number | null
  /** Managed server id; used only for rows policy has to create (`newMemberRecord`). Appended in K3; missing = ''. */
  guildId?: string
}

export interface HoldState {
  since: number
  /** `since + breakerCooldownMs`. */
  until: number
  /** Which action the hold blocks. */
  blocks: 'kick' | 'revoke' | 'both'
  /** The people that were blocked when the hold started (kookIds), for the "still the same people?" check. */
  blocked: string[]
  note: string
}

export interface PlanInput {
  now: number
  source: PlanSource
  config: PolicyConfig
  people: PersonInput[]
  guild: GuildContext
}

export type ReminderKind = 'new' | 'denied' | 'last'

/** Why an action that the rules wanted was held back. */
export type Withheld =
  | 'mode'            // report / sync mode
  | 'breaker-kick'
  | 'breaker-revoke'
  | 'kick-per-hour'
  | 'unknown-heavy'
  | 'no-final-reminder'

export type Outcome =
  | 'allowed'     // member group allow
  | 'denied'      // member group deny (linked)
  | 'unlinked'    // no link
  | 'unknown'     // AA could not tell: nothing touched
  | 'protected'   // bot / server owner / admin role / whitelist (id, role or QQ): no kick, no reminder
  | 'absent'      // not in the server

/** What to do for one person. Guard executes it; none of it has happened yet when policy returns. */
export interface PersonPlan {
  kookId: string
  outcome: Outcome
  /** Role ids to grant / revoke (only member role and roleMap roles ever appear). */
  grant: string[]
  revoke: string[]
  /** New server nickname, or null for no change. */
  nickname: string | null
  /** What happens to the countdown. */
  countdown: 'none' | 'started' | 'cleared' | 'extended'
  remind: ReminderKind | null
  kick: boolean
  /** The row to store after executing (guard still sets `finalRemindedAt` / `newRemindedAt` on delivery, `kickedByBot` on kick). */
  record: MemberRecord
  /** Actions the rules wanted but could not do now. */
  withheld: Withheld[]
  /** One line for the report when the person needs a human (empty = nothing to say). */
  note: string
}

export interface PlanAlert {
  kind: 'breaker-kick' | 'breaker-revoke' | 'breaker-ended' | 'unknown-heavy' | 'released'
  /** `⚠️ 结论（关键数字）` style text, no QQ numbers. */
  text: string
  kookIds: string[]
}

export interface PlanCounts {
  /** People looked at. */
  people: number
  linked: number
  qualified: number
  grants: number
  revokes: number
  nicknames: number
  counting: number
  kicks: number
}

export interface PlanResult {
  people: PersonPlan[]
  /** New hold state to persist (null = no hold). Always returned, even if unchanged. */
  hold: HoldState | null
  alerts: PlanAlert[]
  /** Non-null: the whole round was set aside (no writes for anyone) and why (one line). */
  roundSkipped: string | null
  counts: PlanCounts
}

// ================================================================ link (K2)

/** Something about a link changed; guard must re-judge these people right away (not rate limited). */
export interface LinkChange {
  kind: 'created' | 'qq-changed' | 'removed' | 'transferred-away'
  kookId: string
  /** QQ before / after (null = none). */
  oldQq: string | null
  newQq: string | null
  /** Who caused it: `self`, `qq`, or `operator:<platform>:<id>`. */
  actor: string
}

/** Everything `new LinkService(deps)` gets. */
export interface LinkDeps {
  ctx: Context
  config: Config
  store: Store
  /** The KOOK API, or null while the KOOK bot is offline. */
  kook: () => KookApi | null
  hooks: LinkHooks
  now: () => number
}

/** What link.ts needs from the rest of the plugin. */
export interface LinkHooks {
  /** Called after the database has been updated. Resolve when the re-judgement is done (or queued). */
  onLinkChange(change: LinkChange): Promise<void>
  /** Is this user inside the managed guild (member cache or API)? Used for private-chat commands. */
  isInGuild(kookId: string): Promise<boolean>
  /** Latest names for messages, e.g. `name#1234`. Falls back to the id. */
  displayName(kookId: string): Promise<string>
  /** Operator alert (goes to reportTo). */
  alert(text: string): void
}

// ================================================================ guard / commands (K6, K7)

/** What commands.ts may ask the guard to do. */
export interface GuardControl {
  readonly paused: boolean
  /** Config error text lines; empty when fine. */
  configErrors(): string[]
  statusReport(): Promise<string>
  patrolNow(): Promise<string>
  /** Read only: link, per-role judgement, countdown. The full QQ is shown only when `full` (a private chat); in a group it is masked. */
  inspect(target: { kind: 'kook' | 'qq'; id: string }, options?: { full?: boolean }): Promise<string>
  pause(actor: string): Promise<string>
  resume(actor: string): Promise<string>
  /** Release the current hold: the people it held are not extended again and go by `kickPerHour` (kicks) or are revoked at once. */
  kickNow(actor: string): Promise<string>
  /** Remove a link on behalf of an operator (after confirmation in commands.ts). */
  unlink(target: { kind: 'kook' | 'qq'; id: string }, actor: string): Promise<string>
  /** Echo line for the unlink confirmation, e.g. `名字#1234 ↔ QQ 12****89`; null if no such link. */
  describeLink(target: { kind: 'kook' | 'qq'; id: string }): Promise<string | null>
  /** Post the bind card (buttons) into the verify channel (kookaa.card). Returns the text to answer with. */
  postCard(actor: string): Promise<string>
}

/** Audit actions written to `aakook_audit.action` (the breaker counts `kick` and `revoke-member`). */
export type AuditAction =
  | 'link' | 'unlink' | 'relink' | 'transfer'
  | 'grant' | 'revoke' | 'revoke-member' | 'nickname'
  | 'countdown-start' | 'countdown-clear' | 'countdown-extend'
  | 'corp-create' | 'corp-channel' | 'remind' | 'kick' | 'kick-released' | 'revoke-member-released' | 'hold' | 'release' | 'pause' | 'resume' | 'mode'

/** The function policy.ts must export. Pure: no clock, no database, no network. */
export type PlanBatchFn = (input: PlanInput) => PlanResult
