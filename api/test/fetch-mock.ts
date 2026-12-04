/**
 * Outbound-fetch interception for the API suite.
 *
 * vitest-pool-workers exported an undici `MockAgent` as `fetchMock` from
 * `cloudflare:test` until its Vitest 4 releases. Those, and its successor
 * `@cloudflare/vitest-plugin`, dropped it and point at mocking
 * `globalThis.fetch` instead. The worker under test runs in the same
 * isolate as the tests, so replacing the global is enough to reach every
 * `fetch()` the routes make.
 *
 * This keeps the MockAgent surface the suite was written against — `get(origin)
 * .intercept({ path, method, query, body, headers }).reply(...)`,
 * `replyWithError`, `disableNetConnect`, `assertNoPendingInterceptors` — with
 * undici's matching rules: an interceptor answers once, the first unconsumed
 * match wins, and a path's query string is compared with its parameters
 * sorted. Unlike MockAgent, `activate()` starts from no interceptors, so one a
 * test registered and never reached cannot answer a later test's request.
 */

type Matcher<T> = T | RegExp | ((value: T) => boolean)

interface InterceptOptions {
  path: Matcher<string>
  method?: Matcher<string>
  query?: Record<string, string | number | boolean>
  body?: Matcher<string>
  headers?: Record<string, Matcher<string>> | ((headers: Record<string, string>) => boolean)
}

interface ReplyContext {
  path: string
  method: string
  body: string
  headers: Record<string, string>
  origin: string
}

interface ResponseOptions {
  headers?: Record<string, string>
}

type ReplyData = string | Uint8Array | ArrayBuffer | object | null | undefined
type ReplyDataFn = (ctx: ReplyContext) => ReplyData

interface ReplyResult {
  statusCode: number
  data?: ReplyData
  responseOptions?: ResponseOptions
}

type Answer =
  | { kind: 'reply'; respond: (ctx: ReplyContext) => ReplyResult }
  | { kind: 'error'; error: Error }

interface Interceptor {
  origin: string
  options: InterceptOptions
  answer: Answer | null
  remaining: number
  persist: boolean
  calls: number
}

class MockScope {
  constructor(private readonly interceptor: Interceptor) {}

  times(n: number): MockScope {
    this.interceptor.remaining = n
    return this
  }

  persist(): MockScope {
    this.interceptor.persist = true
    return this
  }
}

class MockInterceptor {
  constructor(private readonly interceptor: Interceptor) {}

  reply(callback: (ctx: ReplyContext) => ReplyResult): MockScope
  reply(statusCode: number, data?: ReplyData | ReplyDataFn, options?: ResponseOptions): MockScope
  reply(
    first: number | ((ctx: ReplyContext) => ReplyResult),
    data?: ReplyData | ReplyDataFn,
    options?: ResponseOptions
  ): MockScope {
    const respond =
      typeof first === 'function'
        ? first
        : (ctx: ReplyContext): ReplyResult => ({
            statusCode: first,
            data: typeof data === 'function' ? (data as ReplyDataFn)(ctx) : data,
            responseOptions: options
          })
    this.interceptor.answer = { kind: 'reply', respond }
    return new MockScope(this.interceptor)
  }

  replyWithError(error: Error): MockScope {
    this.interceptor.answer = { kind: 'error', error }
    return new MockScope(this.interceptor)
  }
}

class MockPool {
  constructor(
    private readonly origin: string,
    private readonly registry: Interceptor[]
  ) {}

  intercept(options: InterceptOptions): MockInterceptor {
    const interceptor: Interceptor = {
      origin: this.origin,
      options,
      answer: null,
      remaining: 1,
      persist: false,
      calls: 0
    }
    this.registry.push(interceptor)
    return new MockInterceptor(interceptor)
  }
}

/** undici's `safeUrl`: a path's query parameters compare in sorted order. */
function normalizePath(path: string): string {
  const [base, query, ...rest] = path.split('?')
  if (query === undefined || rest.length > 0) return path
  const params = new URLSearchParams(query)
  params.sort()
  return `${base}?${params.toString()}`
}

function matches<T>(matcher: Matcher<T> | undefined, value: T): boolean {
  if (matcher === undefined) return true
  if (matcher instanceof RegExp) return matcher.test(String(value))
  if (typeof matcher === 'function') return (matcher as (v: T) => boolean)(value)
  return matcher === value
}

function expectedPath(options: InterceptOptions): Matcher<string> {
  if (!options.query) {
    return typeof options.path === 'string' ? normalizePath(options.path) : options.path
  }
  if (typeof options.path !== 'string') {
    throw new Error('fetchMock: `query` needs a string `path`')
  }
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(options.query)) params.append(key, String(value))
  return normalizePath(`${options.path}?${params.toString()}`)
}

function headersMatch(options: InterceptOptions, headers: Record<string, string>): boolean {
  const expected = options.headers
  if (expected === undefined) return true
  if (typeof expected === 'function') return expected(headers)
  return Object.entries(expected).every(([name, matcher]) =>
    matches(matcher, headers[name.toLowerCase()] ?? '')
  )
}

function toBody(data: ReplyData): string | Uint8Array | ArrayBuffer | null {
  if (data === null || data === undefined) return null
  if (typeof data === 'string' || data instanceof Uint8Array || data instanceof ArrayBuffer) {
    return data
  }
  return JSON.stringify(data)
}

function isAvailable(interceptor: Interceptor): boolean {
  return interceptor.persist || interceptor.remaining > 0
}

/** undici: a persisted interceptor is pending until its first call. */
function isPending(interceptor: Interceptor): boolean {
  return interceptor.persist ? interceptor.calls === 0 : interceptor.remaining > 0
}

class FetchMock {
  private registry: Interceptor[] = []
  private realFetch: typeof fetch | null = null
  private netConnect = true

  get(origin: string): MockPool {
    return new MockPool(new URL(origin).origin, this.registry)
  }

  activate(): void {
    this.registry.length = 0
    this.netConnect = true
    if (this.realFetch) return
    this.realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => this.dispatch(new Request(input, init))
  }

  deactivate(): void {
    if (this.realFetch) globalThis.fetch = this.realFetch
    this.realFetch = null
  }

  disableNetConnect(): void {
    this.netConnect = false
  }

  enableNetConnect(): void {
    this.netConnect = true
  }

  pendingInterceptors(): Interceptor[] {
    return this.registry.filter(isPending)
  }

  assertNoPendingInterceptors(): void {
    const pending = this.pendingInterceptors()
    if (pending.length === 0) return
    const list = pending
      .map(i => `  ${i.options.method ?? 'GET'} ${i.origin}${String(i.options.path)}`)
      .join('\n')
    throw new Error(`fetchMock: ${pending.length} interceptor(s) never called:\n${list}`)
  }

  private async dispatch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const path = normalizePath(`${url.pathname}${url.search}`)
    // Decoded from bytes: workerd warns on .text() over a non-text content type.
    const body = request.body ? new TextDecoder().decode(await request.clone().arrayBuffer()) : ''
    const headers: Record<string, string> = {}
    request.headers.forEach((value, name) => {
      headers[name] = value
    })

    const interceptor = this.registry.find(
      i =>
        isAvailable(i) &&
        i.answer !== null &&
        i.origin === url.origin &&
        matches(expectedPath(i.options), path) &&
        matches(i.options.method ?? 'GET', request.method) &&
        matches(i.options.body, body) &&
        headersMatch(i.options, headers)
    )

    if (!interceptor || !interceptor.answer) {
      if (this.netConnect && this.realFetch) return this.realFetch(request)
      throw new Error(
        `fetchMock: no interceptor for ${request.method} ${url.origin}${path} and net connect is disabled`
      )
    }

    interceptor.calls += 1
    if (!interceptor.persist) interceptor.remaining -= 1

    const answer = interceptor.answer
    if (answer.kind === 'error') throw answer.error

    const result = answer.respond({
      path,
      method: request.method,
      body,
      headers,
      origin: url.origin
    })
    const nullBody = [101, 204, 205, 304].includes(result.statusCode)
    return new Response(nullBody ? null : toBody(result.data), {
      status: result.statusCode,
      headers: result.responseOptions?.headers
    })
  }
}

export const fetchMock = new FetchMock()
