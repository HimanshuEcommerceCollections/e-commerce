import { createHash } from 'node:crypto';
import { DomainError } from '../../common/errors';
import { logger } from '../../common/logger';

/**
 * Client for the CJdropshipping API 2.0 (https://developers.cjdropshipping.com/en/api/).
 *
 * - The API key buys an access token (180 days) that travels as CJ-Access-Token.
 *   Tokens are kept sealed through CjSessionStore and renewed the documented way:
 *   refresh first, a new token from the API key when the refresh token is refused.
 * - Calls are spaced to the account's requests-per-second limit.
 * - Every answer is {code, result, message, data}; 200 and 0 mean success.
 *
 * Neither the key, the tokens nor request bodies (customer addresses) are logged.
 */
const log = logger('cj');

export interface CjConnection {
  apiKey: string;
  apiBaseUrl: string;
  timeoutMs: number;
  /** Minimum gap between two requests. */
  intervalMs: number;
}

export interface CjSessionStore {
  read(): Promise<Record<string, string> | null>;
  write(session: Record<string, string>): Promise<void>;
}

const CODE = {
  BUSY: 1600000,
  BAD_TOKEN: 1600001,
  READ_TIMEOUT: 1600301,
  TOO_FAST: 1600200,
  QUOTA: 1600201,
  NO_POINTS: 16900500,
} as const;
const AUTH_CODES = [1600001, 1600002, 1600003, 1600004, 1600005, 1600006, 1600008, 1600014, 1600031, 1601000];
/** Product or variant not found / off the shelf. */
const GONE_CODES = [1602000, 1602001, 1602002, 1602003];

export type CjErrorKind = 'rejected' | 'auth' | 'quota' | 'unavailable';

export class CjApiError extends DomainError {
  constructor(
    message: string,
    readonly kind: CjErrorKind,
    readonly code: number | null = null,
    /** CJ may have carried out the request although no clear answer came back. */
    readonly uncertain = false,
    readonly body?: unknown,
  ) {
    super(502, message);
  }
  get gone() {
    return this.code !== null && GONE_CODES.includes(this.code);
  }
  /** Not about this one request: trying the next product would fail the same way. */
  get accountWide() {
    return this.kind !== 'rejected';
  }
}

interface Envelope {
  code?: number | string;
  result?: boolean;
  success?: boolean;
  message?: string;
  data?: unknown;
  pointsInfo?: { remaining?: number };
}

interface CallOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** Repeating the call can't do anything twice, so unclear failures are retried. */
  repeatable?: boolean;
}

const RETRY_DELAYS_MS = [1500, 3000, 6000];
const MAX_QUEUE_MS = 30_000;
const RENEW_BEFORE_MS = 3 * 24 * 60 * 60 * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fingerprint = (c: CjConnection) => createHash('sha256').update(`${c.apiBaseUrl}|${c.apiKey}`).digest('hex');

/** A date we can't read counts as a week, so the token is still used and still renewed. */
const expiry = (v: unknown) => {
  const at = Date.parse(String(v ?? ''));
  return new Date(Number.isNaN(at) ? Date.now() + 7 * 24 * 60 * 60 * 1000 : at).toISOString();
};

/** Shared by all clients of a process, which are built per request. */
const nextSlot = new Map<string, number>();
const renewals = new Map<string, Promise<string>>();

/** CJ's 19-digit ids don't fit a JS number: keep any such integer as its digits. */
export function parseCjJson(text: string): unknown {
  const reviver = (_k: string, v: unknown, ctx?: { source?: string }) =>
    typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v) && ctx?.source ? ctx.source : v;
  return JSON.parse(text, reviver as (k: string, v: unknown) => unknown);
}

export class CjClient {
  private readonly key: string;

  constructor(
    private readonly config: CjConnection,
    private readonly sessions: CjSessionStore,
  ) {
    this.key = fingerprint(config);
  }

  get<T>(path: string, query: CallOptions['query'] = {}) {
    return this.call<T>('GET', path, { query, repeatable: true });
  }

  /** A POST that only reads or computes. */
  query<T>(path: string, body: unknown) {
    return this.call<T>('POST', path, { body, repeatable: true });
  }

  /** A POST that changes something at CJ: never repeated after an unclear answer. */
  command<T>(path: string, body: unknown) {
    return this.call<T>('POST', path, { body });
  }

  delete<T>(path: string, query: CallOptions['query']) {
    return this.call<T>('DELETE', path, { query });
  }

  /** The CJ account id; it signs webhook calls. */
  async openId(): Promise<string | null> {
    await this.token();
    return (await this.session())?.openId || null;
  }

  // ── Tokens ────────────────────────────────────────────────────────────────

  /** The stored session, unless it belongs to another API key or base URL. */
  private async session() {
    const s = await this.sessions.read();
    return s?.key === this.key ? s : null;
  }

  /** @param refused a token CJ just turned down */
  private async token(refused?: string): Promise<string> {
    const s = await this.session();
    if (s?.accessToken && s.accessToken !== refused && Date.parse(s.accessExpires) - Date.now() > RENEW_BEFORE_MS) return s.accessToken;
    let renewal = renewals.get(this.key);
    if (!renewal) {
      renewal = this.renew(s).finally(() => renewals.delete(this.key));
      renewals.set(this.key, renewal);
    }
    return renewal;
  }

  private async renew(s: Record<string, string> | null): Promise<string> {
    let data: Record<string, unknown> | null = null;
    if (s?.refreshToken && Date.parse(s.refreshExpires) > Date.now()) {
      try {
        data = await this.auth('authentication/refreshAccessToken', { refreshToken: s.refreshToken });
      } catch (err) {
        if (!(err instanceof CjApiError) || err.kind === 'unavailable') throw err;
        log.info('CJ refused the refresh token; asking for a new one with the API key');
      }
    }
    data ??= await this.auth('authentication/getAccessToken', { apiKey: this.config.apiKey });
    const accessToken = String(data.accessToken ?? '');
    if (!accessToken) throw new CjApiError('CJ answered without an access token', 'auth');
    await this.sessions.write({
      key: this.key,
      // Only getAccessToken returns it.
      openId: String(data.openId ?? s?.openId ?? ''),
      accessToken,
      accessExpires: expiry(data.accessTokenExpiryDate),
      refreshToken: String(data.refreshToken ?? ''),
      refreshExpires: expiry(data.refreshTokenExpiryDate),
    });
    log.info('CJ access token renewed');
    return accessToken;
  }

  private async auth(path: string, body: unknown) {
    return (await this.attempts('POST', path, { body, repeatable: true }, null)) as Record<string, unknown>;
  }

  // ── Requests ──────────────────────────────────────────────────────────────

  private async call<T>(method: string, path: string, options: CallOptions): Promise<T> {
    if (!this.config.apiKey) throw new DomainError(409, 'Add the API key to the CJdropshipping integration first');
    const token = await this.token();
    try {
      return (await this.attempts(method, path, options, token)) as T;
    } catch (err) {
      // Turned away before anything happened, so repeating is safe for commands too.
      if (!(err instanceof CjApiError) || err.code !== CODE.BAD_TOKEN) throw err;
      return (await this.attempts(method, path, options, await this.token(token))) as T;
    }
  }

  private async attempts(method: string, path: string, options: CallOptions, token: string | null): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once(method, path, options, token);
      } catch (err) {
        const retry =
          err instanceof CjApiError &&
          attempt < RETRY_DELAYS_MS.length &&
          (err.code === CODE.TOO_FAST || (err.kind === 'unavailable' && !!options.repeatable));
        if (!retry) throw err;
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  private async slot() {
    const now = Date.now();
    const at = Math.max(now, nextSlot.get(this.key) ?? 0);
    if (at - now > MAX_QUEUE_MS) throw new CjApiError('Too many CJ requests are waiting; try again in a minute', 'unavailable');
    nextSlot.set(this.key, at + this.config.intervalMs);
    if (at > now) await sleep(at - now);
  }

  private async once(method: string, path: string, { query, body }: CallOptions, token: string | null): Promise<unknown> {
    await this.slot();
    const url = new URL(`${this.config.apiBaseUrl}/${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const started = Date.now();
    const failed = (message: string, code: number | null = null, answer?: unknown) => {
      log.warn(`${method} ${path} failed after ${Date.now() - started} ms: ${message}`);
      return new CjApiError(message, 'unavailable', code, true, answer);
    };

    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(token ? { 'CJ-Access-Token': token } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      throw failed(err instanceof Error && err.name === 'TimeoutError' ? 'CJ did not answer in time' : 'Could not reach CJ');
    }
    let json: Envelope;
    try {
      json = parseCjJson(text) as Envelope;
      if (!json || typeof json !== 'object') throw new Error();
    } catch {
      if (res.status === 429) throw new CjApiError('CJ is limiting requests; try again shortly', 'unavailable', CODE.TOO_FAST);
      throw failed(`CJ answered HTTP ${res.status} with a body that isn't JSON`);
    }
    const code = Number(json.code);
    if (res.ok && (code === 200 || code === 0) && json.result !== false && json.success !== false) {
      log.debug(`${method} ${path} ok in ${Date.now() - started} ms, points left ${json.pointsInfo?.remaining ?? '?'}`);
      return json.data;
    }

    const reason = `${(json.message || `HTTP ${res.status}`).slice(0, 500)} (CJ code ${json.code ?? res.status})`;
    if (code === CODE.QUOTA || code === CODE.NO_POINTS || (res.status === 429 && json.pointsInfo?.remaining === 0)) {
      log.warn(`${method} ${path}: daily quota used up`);
      throw new CjApiError(`CJ's daily API quota is used up: ${reason}`, 'quota', code);
    }
    if (res.status === 429 || code === CODE.TOO_FAST) {
      throw new CjApiError(`CJ is limiting requests: ${reason}`, 'unavailable', CODE.TOO_FAST);
    }
    if (code === CODE.BUSY || code === CODE.READ_TIMEOUT || res.status >= 500) throw failed(`CJ is unavailable: ${reason}`, code);
    log.warn(`${method} ${path} refused: code ${json.code ?? res.status}`);
    if (AUTH_CODES.includes(code) || res.status === 401) throw new CjApiError(`CJ refused the credentials: ${reason}`, 'auth', code);
    throw new CjApiError(`CJ rejected the request: ${reason}`, 'rejected', code, false, json);
  }
}
