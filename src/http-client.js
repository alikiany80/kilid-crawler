const crypto = require('node:crypto');
const { createLogger } = require('./logger');

const log = createLogger('http');

class HttpError extends Error {
  constructor(status, url) {
    super(`HTTP ${status} on ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
  }
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  setCookiesFromHeaders(headers) {
    const setCookies = headers.getSetCookie ? headers.getSetCookie() : [];
    for (const cookieStr of setCookies) {
      const parts = cookieStr.split(';')[0].split('=');
      if (parts.length >= 2) {
        this.cookies.set(parts[0].trim(), parts.slice(1).join('=').trim());
      }
    }
  }

  getCookieHeader() {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Polite HTTP client: per-instance throttling, request timeout, cookie jar, manual redirects,
 * retries with backoff on network errors / 5xx, and longer backoff on 429 (rate limit).
 * Only used for idempotent reads (GET, and search POSTs that do not mutate state).
 */

/**
 * ArvanCloud "browser check" used by kilid.com: a 403 HTML page embedding a proof-of-work
 * (find n so that sha256(C + n) starts with Z zeros) that the browser POSTs to /__verify, which
 * answers 302 + a 24h `kc` cookie. Returns {c, z} when the body is that page, else null.
 */
function parsePowChallenge(body) {
  if (typeof body !== 'string' || !body.includes('/__verify')) return null;
  const c = body.match(/\bC="([^"]+)"/);
  const z = body.match(/\bZ=(\d+)/);
  if (!c || !z) return null;
  return { c: c[1], z: Number(z[1]) };
}

function solvePow(c, z, maxIter = 20_000_000) {
  const prefix = '0'.repeat(z);
  for (let n = 0; n < maxIter; n++) {
    if (crypto.createHash('sha256').update(c + n).digest('hex').startsWith(prefix)) return n;
  }
  return null;
}

class HttpClient {
  constructor(options = {}) {
    this.jar = new CookieJar();
    this.userAgent = options.userAgent || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
    this.delayMs = options.delayMs ?? 300;
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.timeoutMs ?? 20000;
    this.rateLimitBackoffMs = options.rateLimitBackoffMs ?? 15000;
    this.defaultHeaders = options.headers || {};
    this.lastRequestTime = 0;
    this.sleep = options.sleep || sleep;
    this.fetchImpl = options.fetch || fetch;
  }

  async throttle() {
    if (this.delayMs <= 0) return;
    const elapsed = Date.now() - this.lastRequestTime;
    if (elapsed < this.delayMs) await this.sleep(this.delayMs - elapsed);
  }

  buildHeaders(extra) {
    const headers = {
      'User-Agent': this.userAgent,
      'Accept-Language': 'fa,en-US;q=0.9,en;q=0.8',
      ...this.defaultHeaders,
      ...(extra || {})
    };
    const cookieHeader = this.jar.getCookieHeader();
    if (cookieHeader) headers.Cookie = cookieHeader;
    return headers;
  }

  /** Single attempt following up to 5 redirects. */
  async fetchOnce(url, options) {
    let currentUrl = url;
    for (let redirects = 0; redirects <= 5; redirects++) {
      await this.throttle();
      const res = await this.fetchImpl(currentUrl, {
        method: options.method || 'GET',
        body: options.body,
        headers: this.buildHeaders(options.headers),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      this.lastRequestTime = Date.now();
      this.jar.setCookiesFromHeaders(res.headers);

      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      return res;
    }
    throw new Error(`Too many redirects for ${url}`);
  }

  retryDelay(res, attempt) {
    if (res && res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
      return this.rateLimitBackoffMs * attempt;
    }
    return 1000 * 2 ** (attempt - 1);
  }

  /** If `res` is the PoW browser-check page, solve it and obtain the `kc` cookie. Returns true when solved. */
  async solveChallenge(res, url) {
    let body;
    try { body = await res.clone().text(); } catch { return false; }
    const ch = parsePowChallenge(body);
    if (!ch) return false;
    const n = solvePow(ch.c, ch.z);
    if (n === null) return false;
    const origin = new URL(url).origin;
    const path = new URL(url).pathname + new URL(url).search;
    const verify = await this.fetchImpl(`${origin}/__verify`, {
      method: 'POST',
      headers: this.buildHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: new URLSearchParams({ n: String(n), c: ch.c, r: path }).toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    this.jar.setCookiesFromHeaders(verify.headers);
    await verify.arrayBuffer().catch(() => {});
    log.info('solved browser-check challenge', { n, status: verify.status });
    return verify.status >= 200 && verify.status < 400;
  }

  async request(url, options = {}) {
    let lastError = null;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      let res = null;
      try {
        res = await this.fetchOnce(url, options);
      } catch (err) {
        lastError = err;
      }

      if (res && res.status === 403 && !options.powSolved) {
        const solved = await this.solveChallenge(res, url);
        if (solved) {
          res = null;
          options = { ...options, powSolved: true };
          attempt--; // the challenge round-trip does not consume a retry
          continue;
        }
      }

      if (res) {
        const retryable = res.status === 429 || res.status >= 500;
        if (!retryable) return res;
        lastError = new HttpError(res.status, url);
        await res.arrayBuffer().catch(() => {});
      }

      if (attempt < this.maxRetries) {
        const wait = this.retryDelay(res, attempt);
        log.warn('retrying request', {
          url, attempt, status: res?.status, error: res ? undefined : lastError?.message, waitMs: wait
        });
        await this.sleep(wait);
      }
    }
    throw lastError || new Error(`Failed to fetch ${url}`);
  }

  async ensureOk(res, url) {
    if (!res.ok) {
      await res.arrayBuffer().catch(() => {});
      throw new HttpError(res.status, url);
    }
    return res;
  }

  async getJson(url, options = {}) {
    const res = await this.request(url, { ...options, headers: { Accept: 'application/json', ...(options.headers || {}) } });
    await this.ensureOk(res, url);
    return res.json();
  }

  async postJson(url, body, options = {}) {
    const res = await this.request(url, {
      ...options,
      method: 'POST',
      body: JSON.stringify(body),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(options.headers || {}) }
    });
    await this.ensureOk(res, url);
    return res.json();
  }

  async getText(url, options = {}) {
    const res = await this.request(url, options);
    await this.ensureOk(res, url);
    return res.text();
  }

  /** Next.js React Server Components payload. */
  async getRsc(url, options = {}) {
    return this.getText(url, { ...options, headers: { RSC: '1', ...(options.headers || {}) } });
  }
}

module.exports = { HttpClient, HttpError, CookieJar, parsePowChallenge, solvePow };
