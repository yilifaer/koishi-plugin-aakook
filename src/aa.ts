// Client for the aa-qqbot bot API (contract: API.md in the aa-qqbot repository).
// Copied from koishi-plugin-aaqqbot (same author, MIT); only groups / check / events are kept.
//
// Core rule (API.md 1.1): only "HTTP 200 + JSON + ok === true + correct shape" is an answer. Everything else
// (network error, timeout, redirect, web page, 4xx/5xx, wrong shape) means "cannot tell", and callers must
// never act on a person because of it.

import type { Context } from 'koishi'
import { signedHeaders } from './signing'
import { errorHint } from './texts'
import { AbortedError, chunk, normalizeId, sleep } from './util'

export type Decision = 'allow' | 'deny' | 'review' | 'unknown'

export interface Verdict {
  qq: string
  decision: Decision
  reason: string
  card: string | null
}

export interface ManagedGroup {
  groupId: string
  name: string
  kind: string
}

export interface AaEvent {
  id: number
  kind: string
  qq: string
}

export interface ApiFailure {
  ok: false
  /** network: cannot connect; timeout; http: non-200; invalid: 200 but wrong content; aborted: plugin stopped or paused. */
  kind: 'network' | 'timeout' | 'http' | 'invalid' | 'aborted'
  status?: number
  error?: string
  message?: string
  retryable: boolean
  /** Chinese explanation for operators. */
  hint: string
}

export type ApiResult<T> = ({ ok: true; serverTime?: string } & T) | ApiFailure

export interface CallOptions {
  signal?: AbortSignal
  /** Waits (ms) before retrying after a network error, timeout or 5xx; the length is the retry count. */
  retryDelays?: number[]
}

const DEFAULT_RETRY_DELAYS = [3_000, 15_000]
const MAX_RETRY_AFTER_MS = 120_000
/** API.md 5.3: `check` takes at most 3000 QQs per request. */
export const CHECK_BATCH_SIZE = 3000

export interface AaClientOptions {
  baseUrl: string
  keyId: string
  secret: string
  timeoutMs: number
  /** Max requests per window (every HTTP request counts, retries included); extra calls wait. 0 / undefined = unlimited. */
  perMinute?: number
  /** Length of the rate window in ms; only tests change it. */
  windowMs?: number
  now?: () => number
  /** Called once when a call has to wait for the rate limit. */
  onThrottled?: (waitMs: number) => void
}

export class AaClient {
  /** AA time minus local time (ms) from the latest successful response. */
  clockSkewMs: number | null = null
  private sentAt: number[] = []
  /** Serialises the rate-limit bookkeeping so concurrent callers cannot all slip through at once. */
  private gate: Promise<void> = Promise.resolve()

  constructor(private ctx: Context, private options: AaClientOptions) {}

  private now() {
    return this.options.now?.() ?? Date.now()
  }

  /** How many requests were sent in the current window (for `kookaa.status`). */
  callsInWindow(): number {
    const windowMs = this.options.windowMs ?? 60_000
    const now = this.now()
    return this.sentAt.filter((t) => now - t < windowMs).length
  }

  endpoint(name: string): URL {
    const base = this.options.baseUrl.trim().replace(/\/+$/, '')
    return new URL(`${base}/qqbot/api/v1/${name}/`)
  }

  /** Take a slot in the rate window, waiting if the window is full. Returns false if aborted while waiting. */
  private async acquire(signal?: AbortSignal): Promise<boolean> {
    const limit = this.options.perMinute
    if (!limit || limit <= 0) return true
    const windowMs = this.options.windowMs ?? 60_000
    const turn = this.gate.then(async () => {
      let notified = false
      while (true) {
        const now = this.now()
        this.sentAt = this.sentAt.filter((t) => now - t < windowMs)
        if (this.sentAt.length < limit) {
          this.sentAt.push(now)
          return true
        }
        const wait = this.sentAt[0] + windowMs - now + 1
        if (!notified) {
          notified = true
          this.options.onThrottled?.(wait)
        }
        try {
          await sleep(wait, signal)
        } catch {
          return false
        }
      }
    })
    this.gate = turn.then(() => undefined, () => undefined)
    return turn
  }

  /** Call one endpoint; returns the parsed JSON object or a failure description. */
  async call(name: string, payload: object, options: CallOptions = {}): Promise<ApiResult<{ data: any }>> {
    let url: URL
    try {
      url = this.endpoint(name)
    } catch {
      return failure('invalid', { hint: 'AA 网址格式不对，请检查插件配置', retryable: false })
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return failure('invalid', { hint: 'AA 网址必须以 https:// 开头', retryable: false })
    }
    const bodyText = JSON.stringify(payload) // serialised once; the signature and the request use the same string
    const delays = options.retryDelays ?? DEFAULT_RETRY_DELAYS
    let attempt = 0
    while (true) {
      if (!(await this.acquire(options.signal))) return failure('aborted', { hint: '已中止', retryable: false })
      const result = await this.once(url, bodyText, options.signal)
      if (result.ok || !result.retryable || attempt >= delays.length) return result
      let wait = delays[attempt++]
      if (result.status === 429 && (result as any).retryAfterMs) wait = (result as any).retryAfterMs
      try {
        await sleep(wait, options.signal)
      } catch {
        return failure('aborted', { hint: '已中止', retryable: false })
      }
    }
  }

  private async once(url: URL, bodyText: string, signal?: AbortSignal): Promise<ApiResult<{ data: any }>> {
    if (signal?.aborted) return failure('aborted', { hint: '已中止', retryable: false })
    // The HTTP plugin attaches listeners to the signal it is given and never removes them;
    // use a throwaway signal per request and unhook it afterwards so listeners do not pile up.
    const local = new AbortController()
    const forward = () => local.abort()
    signal?.addEventListener('abort', forward, { once: true })
    try {
      return await this.request(url, bodyText, local.signal, signal)
    } finally {
      signal?.removeEventListener('abort', forward)
    }
  }

  private async request(url: URL, bodyText: string, requestSignal: AbortSignal, signal?: AbortSignal): Promise<ApiResult<{ data: any }>> {
    // Every request (retries included) gets a fresh timestamp, nonce and signature
    const headers = signedHeaders(this.options.keyId, this.options.secret, url.pathname, bodyText, this.now())
    let response: { status: number; data: unknown; headers: Headers }
    try {
      response = await this.ctx.http(url.href, {
        method: 'POST',
        data: bodyText,
        headers: { ...headers },
        redirect: 'manual', // never follow redirects (API.md 1.1 item 3)
        validateStatus: () => true, // status codes are judged below
        responseType: 'text', // parse JSON ourselves instead of letting the HTTP lib guess from Content-Type
        timeout: this.options.timeoutMs,
        signal: requestSignal,
      }) as any
    } catch (error: any) {
      if (signal?.aborted || error instanceof AbortedError) return failure('aborted', { hint: '已中止', retryable: false })
      if (error?.code === 'ETIMEDOUT') {
        if (/disposed/.test(String(error?.message))) return failure('aborted', { hint: '插件已停用', retryable: false })
        return failure('timeout', { hint: `等待 AA 超过 ${Math.round(this.options.timeoutMs / 1000)} 秒没有回应`, retryable: true })
      }
      const cause = error?.cause?.cause?.code ?? error?.cause?.code ?? error?.cause?.message ?? error?.message
      return failure('network', { hint: `无法连接 AA（${String(cause ?? '网络错误')}）`, retryable: true })
    }

    const status = response.status
    let data: any = null
    if (typeof response.data === 'string') {
      try {
        data = JSON.parse(response.data)
      } catch {
        data = null
      }
    }
    if (status === 200) {
      if (data && typeof data === 'object' && !Array.isArray(data) && data.ok === true) {
        this.noteServerTime(data.server_time)
        return { ok: true, data, serverTime: typeof data.server_time === 'string' ? data.server_time : undefined }
      }
      return failure('invalid', { status, hint: 'AA 返回了 200，但内容不是预期的 JSON（可能是网页或代理页面）', retryable: false })
    }

    const error = data && typeof data.error === 'string' ? data.error : undefined
    const message = data && typeof data.message === 'string' ? data.message : undefined
    const location = response.headers?.get?.('location')
    const result = failure('http', {
      status,
      error,
      message,
      hint: errorHint(error, status, location),
      // Only 5xx is worth retrying; 503 misconfigured (no key on the AA side) will not fix itself
      retryable: status >= 500 && error !== 'misconfigured',
    })
    if (status === 429) {
      const seconds = Number(response.headers?.get?.('retry-after'))
      ;(result as any).retryAfterMs = Math.min(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 30_000, MAX_RETRY_AFTER_MS)
      result.retryable = true
    }
    return result
  }

  private noteServerTime(value: unknown) {
    if (typeof value !== 'string') return
    const time = Date.parse(value)
    if (Number.isFinite(time)) this.clockSkewMs = time - this.now()
  }

  // ---------------------------------------------------------------- endpoints

  async groups(options?: CallOptions): Promise<ApiResult<{ groups: ManagedGroup[] }>> {
    const result = await this.call('groups', {}, options)
    if (!result.ok) return result
    if (!Array.isArray(result.data.groups)) return invalid('groups 响应里没有 groups 列表')
    const groups: ManagedGroup[] = []
    for (const item of result.data.groups) {
      const groupId = normalizeId(item?.group_id)
      if (!groupId) continue
      groups.push({
        groupId,
        name: typeof item.name === 'string' ? item.name : groupId,
        kind: typeof item.kind === 'string' ? item.kind : 'fixed',
      })
    }
    return { ok: true, serverTime: result.serverTime, groups }
  }

  /**
   * Judge one list of QQs against one AA group. Results match the request order one to one (API.md 5.3);
   * items whose order, echoed QQ or decision value do not check out become `unknown`.
   *
   * The request body is always exactly `{ group_id, qqs }`. There is deliberately no way to pass
   * `full_roster`: it would rewrite the roster of the real QQ group in AA.
   */
  async check(groupId: string, qqs: string[], options?: CallOptions): Promise<ApiResult<{ verdicts: Map<string, Verdict> }>> {
    const result = await this.call('check', { group_id: groupId, qqs }, options)
    if (!result.ok) return result
    const results = result.data.results
    if (!Array.isArray(results) || results.length !== qqs.length) {
      return invalid('check 响应的 results 数量和请求的不一致')
    }
    const verdicts = new Map<string, Verdict>()
    qqs.forEach((qq, index) => {
      verdicts.set(qq, parseVerdict(results[index], qq))
    })
    return { ok: true, serverTime: result.serverTime, verdicts }
  }

  /**
   * `check` for any number of QQs: de-duplicated and split into batches of 3000.
   * A failed batch does not hide the batches that worked: the QQs of failed batches are listed in `failed`
   * (with the reason), the others are in `verdicts`.
   */
  async checkMany(groupId: string, qqs: string[], options?: CallOptions): Promise<{ verdicts: Map<string, Verdict>; failed: Array<{ qqs: string[]; failure: ApiFailure }> }> {
    const verdicts = new Map<string, Verdict>()
    const failed: Array<{ qqs: string[]; failure: ApiFailure }> = []
    for (const batch of chunk([...new Set(qqs)], CHECK_BATCH_SIZE)) {
      const result = await this.check(groupId, batch, options)
      if (result.ok) for (const [qq, verdict] of result.verdicts) verdicts.set(qq, verdict)
      else failed.push({ qqs: batch, failure: result })
    }
    return { verdicts, failed }
  }

  async events(after: number, limit: number, options?: CallOptions): Promise<ApiResult<{ events: AaEvent[]; lastId: number; hasMore: boolean }>> {
    const result = await this.call('events', { after, limit }, options)
    if (!result.ok) return result
    const { data } = result
    if (!Array.isArray(data.events) || !Number.isSafeInteger(data.last_id) || data.last_id < after) {
      return invalid('events 响应格式不对')
    }
    const events: AaEvent[] = []
    for (const item of data.events) {
      if (!item || !Number.isSafeInteger(item.id) || typeof item.kind !== 'string') continue
      events.push({ id: item.id, kind: item.kind, qq: normalizeId(item.qq) ?? '' })
    }
    return { ok: true, serverTime: result.serverTime, events, lastId: data.last_id, hasMore: data.has_more === true }
  }
}

function parseVerdict(item: any, requestedQq: string): Verdict {
  const unknown: Verdict = { qq: requestedQq, decision: 'unknown', reason: 'UNKNOWN', card: null }
  if (!item || typeof item !== 'object') return unknown
  // The QQ echoed by AA must match the request, otherwise this item is not trusted
  if (normalizeId(item.qq) !== requestedQq) return unknown
  const reason = typeof item.reason === 'string' ? item.reason : 'UNKNOWN'
  const decision: Decision = item.decision === 'allow' || item.decision === 'deny' || item.decision === 'review'
    ? item.decision
    : 'unknown' // an unknown decision value always means "do nothing to this person"
  const card = decision === 'allow' && typeof item.card === 'string' && item.card.trim() ? item.card : null
  return { qq: requestedQq, decision, reason, card }
}

function failure(kind: ApiFailure['kind'], rest: Omit<ApiFailure, 'ok' | 'kind'>): ApiFailure {
  return { ok: false, kind, ...rest }
}

function invalid(hint: string): ApiFailure {
  return failure('invalid', { status: 200, hint: `AA 的响应格式不对：${hint}`, retryable: false })
}

/** One line of failure description for logs and reports. */
export function describeFailure(result: ApiFailure): string {
  const parts = [result.hint]
  if (result.message && result.message !== result.hint) parts.push(`AA 说明：${result.message}`)
  return parts.join('；')
}
