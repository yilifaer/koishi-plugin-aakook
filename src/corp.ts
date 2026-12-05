// Corp roles (军团身份组), pure part: reading the corp ticker from an AA name card and deciding, per person, which
// corp role to give and which to take back. No clock, no database, no network (guard.ts carries the plan out).
// Rules are written out in docs/DESIGN.md ("军团身份组").

/** `[KR.S] ggbomb - 小七` -> `KR.S`. The ticker is whatever sits in the first square brackets at the very start. */
const TICKER = /^\s*\[([^[\]\r\n\t]{1,16})\]/

export function parseTicker(card: string | null | undefined): string | null {
  const match = TICKER.exec(card ?? '')
  const ticker = match?.[1].trim()
  return ticker ? ticker : null
}

/** Mapping key of a ticker: `kr.s` and `KR.S` are one corp. */
export const tickerKey = (ticker: string): string => ticker.toUpperCase()

/** `[{ticker}]` + `KR.S` -> `[KR.S]`. */
export function renderCorpRoleName(template: string, ticker: string): string {
  return template.split('{ticker}').join(ticker)
}

/** What the member judgement says about one person (the member group only; roleMap groups do not matter here). */
export interface CorpPerson {
  kookId: string
  /** Role ids the person holds now, as strings. */
  roles: string[]
  decision: 'allow' | 'deny' | 'unknown'
  /** AA name card (only meaningful for `allow`). */
  card: string | null
}

export interface CorpAction {
  kookId: string
  /** The corp the person belongs to now (allow + parsable card), else null. */
  ticker: string | null
  /** Ticker whose role must be given (it may not exist yet); null = nothing to give. */
  grant: string | null
  /** Role ids (from the mapping) to take back. */
  revoke: string[]
}

export interface CorpPlan {
  /** Only people with something to do. */
  actions: CorpAction[]
  /** People judged `allow`, and how many of them have no readable ticker (for the "card format changed?" check). */
  allowCount: number
  unparsedCount: number
}

/**
 * `mapping` is ticker -> role id of the roles the plugin made or claimed; it is the only set of roles ever given or taken.
 * allow + ticker -> exactly that corp's role (others from the mapping go); deny -> every mapped corp role goes;
 * unknown, or allow without a readable ticker -> nothing is touched.
 */
export function planCorp(people: CorpPerson[], mapping: Readonly<Record<string, string>>): CorpPlan {
  const mapped = new Set(Object.values(mapping))
  const actions: CorpAction[] = []
  let allowCount = 0
  let unparsedCount = 0
  for (const person of people) {
    const held = person.roles.filter((id) => mapped.has(id))
    if (person.decision === 'deny') {
      if (held.length) actions.push({ kookId: person.kookId, ticker: null, grant: null, revoke: held })
      continue
    }
    if (person.decision !== 'allow') continue
    allowCount++
    const raw = parseTicker(person.card)
    const ticker = raw === null ? null : tickerKey(raw)
    if (!ticker) {
      unparsedCount++
      continue
    }
    const want = mapping[ticker]
    const revoke = held.filter((id) => id !== want)
    const grant = want !== undefined && person.roles.includes(want) ? null : ticker
    if (grant !== null || revoke.length) actions.push({ kookId: person.kookId, ticker, grant, revoke })
  }
  return { actions, allowCount, unparsedCount }
}

// ---------------------------------------------------------------- channel groups (军团分组)

/** What is stored per corp in kv `corpChannels:<guildId>` (key = ticker, upper case). */
export interface CorpChannelEntry {
  categoryId: string
  /** Template item (`type:name`) -> channel id. */
  channelIds: Record<string, string>
  /** Channel ids (category included) whose permissions are set and read back. */
  secured: string[]
  createdAt: number
  /** Nothing left to make or secure. */
  done: boolean
  /** Rounds spent finishing a half-made group. */
  attempts?: number
  /** An existing category with the same name was taken over; its permissions were not touched. */
  adopted?: boolean
  /** The category is gone from KOOK (the owner deleted it): never made again. */
  deleted?: boolean
  /** Finishing failed too often: left as it is, the owner has been told. */
  stopped?: boolean
  /** The corp role the permissions were set for (the role was made again under a new id -> they are set again). */
  roleId?: string
  /** The category was not in the channel list in the last patrol (written off only when it is missing twice in a row). */
  missing?: boolean
  /** Written before the category is asked for (`categoryId` is '' until it is known): a lost answer is found again by name. */
  pending?: { name: string; at: number }
}

export interface CorpChannelInput {
  /** Ticker -> number of linked members who hold (or are about to hold) the corp role. */
  holders: Readonly<Record<string, number>>
  /** Ticker -> role id, only roles that are safe to use. */
  mapping: Readonly<Record<string, string>>
  entries: Readonly<Record<string, CorpChannelEntry>>
  /** The channel list as read now (must be a complete, trusted list). */
  channels: ReadonlyArray<{ id: string; name: string; isCategory: boolean }>
  categoryName: (ticker: string) => string
  minMembers: number
  /** Tickers (upper case) that get no group. */
  exclude: ReadonlySet<string>
  /** New groups per run. */
  limit: number
}

export interface CorpChannelPlan {
  /** Entries whose category is not in the list any more: marked deleted, never made again. */
  deleted: string[]
  /** Half-made groups to finish. */
  repair: string[]
  /** A category of the same name exists and no entry has it: take it over, touch nothing. */
  adopt: Array<{ ticker: string; categoryId: string }>
  /** Groups to make this run (at most `limit`). */
  create: string[]
  /** Groups that qualify but wait for the next run. */
  deferred: string[]
  /** Finished groups whose corp has nobody now (kept, only mentioned). */
  empty: string[]
}

/** Pure: which groups to make, finish, take over or write off. Never decides to delete anything. */
export function planCorpChannels(input: CorpChannelInput): CorpChannelPlan {
  const plan: CorpChannelPlan = { deleted: [], repair: [], adopt: [], create: [], deferred: [], empty: [] }
  const categories = input.channels.filter((c) => c.isCategory)
  const present = new Set(categories.map((c) => c.id))
  const claimed = new Set(Object.values(input.entries).map((e) => e.categoryId))
  for (const [ticker, entry] of Object.entries(input.entries)) {
    if (entry.deleted) continue
    if (!present.has(entry.categoryId)) plan.deleted.push(ticker)
    else if (!entry.done && !entry.stopped && input.mapping[ticker]) plan.repair.push(ticker)
    else if (entry.done && !entry.adopted && !(input.holders[ticker] > 0)) plan.empty.push(ticker)
  }
  const candidates = Object.keys(input.mapping)
    .filter((t) => !(t in input.entries) && !input.exclude.has(t) && (input.holders[t] ?? 0) >= input.minMembers)
    .sort((a, b) => (input.holders[b] ?? 0) - (input.holders[a] ?? 0) || a.localeCompare(b))
  for (const ticker of candidates) {
    const same = categories.find((c) => c.name === input.categoryName(ticker) && !claimed.has(c.id))
    if (same) {
      claimed.add(same.id)
      plan.adopt.push({ ticker, categoryId: same.id })
    } else if (plan.create.length < input.limit) plan.create.push(ticker)
    else plan.deferred.push(ticker)
  }
  return plan
}
