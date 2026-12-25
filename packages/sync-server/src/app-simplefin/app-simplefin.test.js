import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SecretName, secretsService } from '#services/secrets-service';
import { assertUrlAllowed } from '#util/ssrf';

import { handlers as app } from './app-simplefin';

vi.mock('#util/ssrf', () => ({
  assertUrlAllowed: vi.fn().mockResolvedValue(undefined),
}));

const VALID_ACCESS_KEY = 'https://user:pass@bridge.example.com/simplefin';
const SETUP_TOKEN = Buffer.from(
  'https://bridge.example.com/claim/abc',
).toString('base64');

// The bridge caps a request's date range at 90 days and this module pages
// anything longer. Most tests here are about transport failures, so they ask
// for a range that stays a single request whatever date the suite runs on.
// The app sends local calendar days, so the tests do too: a date read back from
// the suite's own clock would be a day off wherever the server is ahead of UTC.
const localDay = date =>
  [
    date.getFullYear(),
    `${date.getMonth() + 1}`.padStart(2, '0'),
    `${date.getDate()}`.padStart(2, '0'),
  ].join('-');
const DAY_SECONDS = 24 * 60 * 60;
const daysAgo = days => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return localDay(date);
};
const RECENT_START = daysAgo(30);

const statusResponse = (status, body = '') => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  text: () => Promise.resolve(body),
});

const okResponse = body => statusResponse(200, body);

// A looping bridge answers with another redirect rather than a body.
const redirectResponse = (location, status = 302) => ({
  ok: false,
  status,
  headers: {
    get: name => (name.toLowerCase() === 'location' ? location : null),
  },
  text: () => Promise.resolve(''),
});

// One pass over a redirect loop costs MAX_REDIRECTS (5) followed hops plus the
// hop that gives up, and each pass is retried RETRY_ATTEMPTS (3) times.
const LOOP_HOPS_PER_ATTEMPT = 6;
const RETRY_ATTEMPTS = 3;

const BRIDGE_ACCOUNTS = {
  accounts: [
    {
      id: 'account-1',
      balance: '12.34',
      'balance-date': 1767139200,
      currency: 'USD',
      transactions: [],
      org: { name: 'Example Bank', domain: 'example.com' },
    },
  ],
  errors: [],
};

// Everything the module wrote to the log, flattened into one string. Errors are
// rendered with their stack, so a logged stack trace is visible here.
const logged = () =>
  console.log.mock.calls
    .flat()
    .map(value =>
      value instanceof Error
        ? `${value.name}: ${value.stack ?? value.message}`
        : String(value),
    )
    .join('\n');

// The claim is a POST to the bridge; listing accounts is a GET. Route the mock
// by method so a test can stub one or both.
function mockFetch({ claim, accounts }) {
  global.fetch = vi
    .fn()
    .mockImplementation((url, options) =>
      Promise.resolve(options?.method === 'POST' ? claim : accounts),
    );
}

const post = path =>
  request(app).post(path).set('x-actual-token', 'valid-token');

// A Cloudflare 524 page, as served by the CDN in front of the hosted bridge
// when the bank connection stalls. The marker sits past the 200 characters the
// server is allowed to log, so a test can assert the body was clipped.
const CLOUDFLARE_524_PAGE = `<!DOCTYPE html><html lang="en-US"><head><title>beta-bridge.simplefin.org | Error 524: A timeout occurred</title><link rel="stylesheet"/></head><body class="cf-error-524"><div class="cf-wrapper"><div id="cf-error-details" class="cf-error-details-wrapper"><h1>Error 524</h1><p>A timeout occurred</p><p>The origin web server did not respond to Cloudflare within the allotted time.</p><p>Ray ID: 8f2c1d3b0a9e1234 &middot; Your IP: 203.0.113.42</p><p-marker-beyond-the-snippet>Version Error 1021</p-marker-beyond-the-snippet></div></div></body></html>`;

const bridgeResponse = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {
    get: name => {
      const key = String(name).toLowerCase();
      if (key in headers) {
        return headers[key];
      }
      return key === 'content-type' ? 'text/html; charset=utf-8' : null;
    },
  },
  text: () => Promise.resolve(body),
});

const jsonResponse = (status, body) =>
  bridgeResponse(status, body, { 'content-type': 'application/json' });

// Queue the GET responses for a single request. The last entry repeats, so a
// test can say "fail once, then succeed" or "keep failing".
function mockAccountsResponses(...responses) {
  const queue = [...responses];
  global.fetch = vi.fn().mockImplementation(() => {
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return typeof next === 'function' ? next() : Promise.resolve(next);
  });
}

describe('app-simplefin', () => {
  beforeEach(() => {
    secretsService.set(SecretName.simplefin_token, null);
    secretsService.set(SecretName.simplefin_accessKey, null);
    vi.spyOn(console, 'log').mockImplementation(vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('/status', () => {
    it('reports configured when a real token is stored', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);

      const res = await post('/status');

      expect(res.body.data.configured).toBe(true);
    });

    it('reports not configured when the stored token is a Forbidden message', async () => {
      secretsService.set(
        SecretName.simplefin_token,
        'Forbidden (was it already claimed?)',
      );

      const res = await post('/status');

      expect(res.body.data.configured).toBe(false);
    });
  });

  describe('/accounts', () => {
    it('claims the token, trims the access key and returns accounts', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      mockFetch({
        claim: okResponse(`${VALID_ACCESS_KEY}\n`),
        accounts: okResponse(
          JSON.stringify({ accounts: [{ id: 'account-1' }] }),
        ),
      });

      const res = await post('/accounts');

      expect(res.body.data.accounts).toEqual([{ id: 'account-1' }]);
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBe(
        VALID_ACCESS_KEY,
      );
    });

    it('treats a "Forbidden (was it already claimed?)" claim response as invalid and does not persist it', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      mockFetch({ claim: okResponse('Forbidden (was it already claimed?)') });

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('INVALID_ACCESS_TOKEN');
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBeNull();
    });

    it('treats a blank claim response as invalid and does not persist it', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      mockFetch({ claim: okResponse('   \n') });

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('INVALID_ACCESS_TOKEN');
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBeNull();
    });

    it('re-claims when a stale Forbidden access key is cached', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      secretsService.set(
        SecretName.simplefin_accessKey,
        'Forbidden (was it already claimed?)',
      );
      mockFetch({
        claim: okResponse(VALID_ACCESS_KEY),
        accounts: okResponse(
          JSON.stringify({ accounts: [{ id: 'account-1' }] }),
        ),
      });

      const res = await post('/accounts');

      expect(res.body.data.accounts).toEqual([{ id: 'account-1' }]);
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBe(
        VALID_ACCESS_KEY,
      );
    });

    it('re-claims when a stale empty access key is cached', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      secretsService.set(SecretName.simplefin_accessKey, '');
      mockFetch({
        claim: okResponse(VALID_ACCESS_KEY),
        accounts: okResponse(
          JSON.stringify({ accounts: [{ id: 'account-1' }] }),
        ),
      });

      const res = await post('/accounts');

      expect(res.body.data.accounts).toEqual([{ id: 'account-1' }]);
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBe(
        VALID_ACCESS_KEY,
      );
    });

    it('re-claims when a stale non-URL access key is cached', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      secretsService.set(
        SecretName.simplefin_accessKey,
        '<html>Bad Gateway</html>',
      );
      mockFetch({
        claim: okResponse(VALID_ACCESS_KEY),
        accounts: okResponse(
          JSON.stringify({ accounts: [{ id: 'account-1' }] }),
        ),
      });

      const res = await post('/accounts');

      expect(res.body.data.accounts).toEqual([{ id: 'account-1' }]);
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBe(
        VALID_ACCESS_KEY,
      );
    });

    it('treats a claim response that is not an access URL as invalid and does not persist it', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      mockFetch({ claim: okResponse('<html>Service unavailable</html>') });

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('INVALID_ACCESS_TOKEN');
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBeNull();
    });

    it('rejects a token that does not decode to a claim URL without contacting SimpleFIN', async () => {
      secretsService.set(
        SecretName.simplefin_token,
        Buffer.from('not a claim url').toString('base64'),
      );
      global.fetch = vi.fn();

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('INVALID_ACCESS_TOKEN');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('treats a 403 Forbidden claim as an invalid token and does not persist it', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      mockFetch({
        claim: statusResponse(403, 'Forbidden (was it already claimed?)'),
      });

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('INVALID_ACCESS_TOKEN');
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBeNull();
    });

    it('reports SERVER_DOWN when the claim response is a redirect', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      mockFetch({ claim: statusResponse(302) });

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBeNull();
    });

    it('reports SERVER_DOWN when the claim fails with a server error', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      mockFetch({
        claim: statusResponse(502, '<html>Bad Gateway</html>'),
      });

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBeNull();
    });

    it('reports SERVER_DOWN when the claim request fails at the network level', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      global.fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBeNull();
    });

    it('reports SERVER_DOWN when the claim URL fails the SSRF preflight', async () => {
      secretsService.set(SecretName.simplefin_token, SETUP_TOKEN);
      assertUrlAllowed.mockRejectedValueOnce(
        new Error('Unable to resolve host: bridge.example.com'),
      );
      global.fetch = vi.fn();

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      expect(global.fetch).not.toHaveBeenCalled();
      expect(secretsService.get(SecretName.simplefin_accessKey)).toBeNull();
    });

    it('reports TOO_MANY_REDIRECTS naming the looping bridge once the retries run out', async () => {
      secretsService.set(SecretName.simplefin_accessKey, VALID_ACCESS_KEY);
      global.fetch = vi
        .fn()
        .mockResolvedValue(
          redirectResponse('https://bridge.example.com/simplefin/accounts'),
        );

      const res = await post('/accounts');

      expect(global.fetch).toHaveBeenCalledTimes(
        LOOP_HOPS_PER_ATTEMPT * RETRY_ATTEMPTS,
      );
      expect(res.body.data.error_code).toBe('TOO_MANY_REDIRECTS');
      expect(res.body.data.error_type).toBe('TOO_MANY_REDIRECTS');
      expect(res.body.data.reason).toContain('bridge.example.com');

      // The loop is an expected upstream failure: one line naming the host, no
      // stack trace pointing back at our own redirect follower.
      const output = logged();
      expect(output).toContain(
        'SimpleFIN bridge at bridge.example.com redirected 5 times',
      );
      expect(output).toContain('Giving up on SimpleFIN after 3 attempts');
      expect(output).not.toContain('    at ');
    });

    it('drops bridge credentials on a cross-origin redirect and rebuilds them for each retry', async () => {
      secretsService.set(SecretName.simplefin_accessKey, VALID_ACCESS_KEY);
      const seen = [];
      global.fetch = vi.fn().mockImplementation((url, options) => {
        seen.push({ url, authorization: options?.headers?.Authorization });
        // The bridge bounces to another origin, which then loops forever.
        return Promise.resolve(
          new URL(url).hostname === 'other.example.com'
            ? redirectResponse('/simplefin/accounts')
            : redirectResponse('https://other.example.com/simplefin/accounts'),
        );
      });

      const res = await post('/accounts');

      const basic = `Basic ${Buffer.from('user:pass').toString('base64')}`;
      expect(res.body.data.error_code).toBe('TOO_MANY_REDIRECTS');
      // The credential reaches the bridge it belongs to and no further.
      expect(seen[0].authorization).toBe(basic);
      const loopedHops = seen.filter(s =>
        s.url.startsWith('https://other.example.com'),
      );
      expect(loopedHops.length).toBeGreaterThan(0);
      expect(loopedHops.every(s => s.authorization === undefined)).toBe(true);
      // Retrying must not reuse the header state of the attempt that gave up.
      const firstHops = seen.filter(s =>
        s.url.startsWith('https://bridge.example.com'),
      );
      expect(firstHops).toHaveLength(RETRY_ATTEMPTS);
      expect(firstHops.every(s => s.authorization === basic)).toBe(true);
    });
  });

  describe('/transactions', () => {
    it('reports an invalid token when the cached access key is not an access URL', async () => {
      secretsService.set(
        SecretName.simplefin_accessKey,
        '<html>Bad Gateway</html>',
      );
      global.fetch = vi.fn();

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: RECENT_START,
      });

      expect(res.body.data.error_code).toBe('INVALID_ACCESS_TOKEN');
      expect(global.fetch).not.toHaveBeenCalled();
    });
    it('retries a redirect loop and finishes the sync when the bridge recovers', async () => {
      secretsService.set(SecretName.simplefin_accessKey, VALID_ACCESS_KEY);
      let hops = 0;
      global.fetch = vi.fn().mockImplementation(() => {
        hops += 1;
        if (hops <= LOOP_HOPS_PER_ATTEMPT) {
          return Promise.resolve(
            redirectResponse('https://bridge.example.com/simplefin/accounts'),
          );
        }
        return Promise.resolve(okResponse(JSON.stringify(BRIDGE_ACCOUNTS)));
      });

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: RECENT_START,
      });

      expect(global.fetch).toHaveBeenCalledTimes(LOOP_HOPS_PER_ATTEMPT + 1);
      expect(res.body.data.error_code).toBeUndefined();
      expect(res.body.data.startingBalance).toBe(1234);
      expect(logged()).toContain('Retrying SimpleFIN request in');
    });

    it('reports TOO_MANY_REDIRECTS for a looping bridge instead of failing the sync outright', async () => {
      secretsService.set(SecretName.simplefin_accessKey, VALID_ACCESS_KEY);
      global.fetch = vi
        .fn()
        .mockResolvedValue(
          redirectResponse('https://bridge.example.com/simplefin/accounts'),
        );

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: RECENT_START,
      });

      expect(global.fetch).toHaveBeenCalledTimes(
        LOOP_HOPS_PER_ATTEMPT * RETRY_ATTEMPTS,
      );
      expect(res.body.data.error_code).toBe('TOO_MANY_REDIRECTS');
      expect(res.body.data.reason).toContain('bridge.example.com');
      // The reason travels to the app, which shows it when linking accounts.
      expect(res.body.data.reason).toContain('usually temporary');
    });

    it('does not retry a 403 and reports the access token as invalid', async () => {
      secretsService.set(SecretName.simplefin_accessKey, VALID_ACCESS_KEY);
      mockAccountsResponses(bridgeResponse(403, 'Forbidden'));

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: RECENT_START,
      });

      expect(res.body.data.error_code).toBe('INVALID_ACCESS_TOKEN');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });

  // The bridge sits behind Cloudflare, which answers with HTML error pages
  // (524 and friends) or empty bodies when a bank connection stalls. None of
  // that is JSON, and it is transient, so it must not surface as a parse error.
  describe('non-JSON bridge responses', () => {
    beforeEach(() => {
      secretsService.set(SecretName.simplefin_accessKey, VALID_ACCESS_KEY);
    });

    it('reports a Cloudflare 524 page as SERVER_DOWN after retrying, without a parse stack trace', async () => {
      mockAccountsResponses(bridgeResponse(524, CLOUDFLARE_524_PAGE));

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      // Three attempts: the initial call plus two retries.
      expect(global.fetch).toHaveBeenCalledTimes(3);

      const output = logged();
      expect(output).toContain('HTTP 524');
      expect(output).toContain('<!DOCTYPE html>');
      expect(output).not.toContain('marker-beyond-the-snippet');
      expect(output).not.toContain('SyntaxError');
      expect(output).not.toContain('Unexpected token');
      expect(output).not.toContain('    at ');
    });

    it('recovers when the bridge answers the retry with JSON', async () => {
      mockAccountsResponses(
        bridgeResponse(503, '<html>Service Unavailable</html>'),
        jsonResponse(200, JSON.stringify(BRIDGE_ACCOUNTS)),
      );

      const res = await post('/accounts');

      expect(res.body.data.accounts).toEqual(BRIDGE_ACCOUNTS.accounts);
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(logged()).toContain('Retrying SimpleFIN request');
    });

    it('treats an empty 200 body as a retryable upstream error', async () => {
      mockAccountsResponses(jsonResponse(200, ''));

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      expect(global.fetch).toHaveBeenCalledTimes(3);
      expect(logged()).toContain('empty body');
      expect(logged()).not.toContain('Unexpected end of JSON input');
    });

    it('treats a JSON response of the wrong shape as a non-JSON failure', async () => {
      mockAccountsResponses(jsonResponse(200, '[]'));

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      expect(global.fetch).toHaveBeenCalledTimes(3);
      expect(logged()).toContain('unexpected JSON response');
    });

    it('does not retry a non-transient HTTP error', async () => {
      mockAccountsResponses(bridgeResponse(404, '<html>Not Found</html>'));

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(logged()).not.toContain('Retrying');
    });

    it('retries a connection failure and reports SERVER_DOWN when the bridge stays unreachable', async () => {
      mockAccountsResponses(() =>
        Promise.reject(
          Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(
              new Error('connect ECONNREFUSED 127.0.0.1:8901'),
              {
                code: 'ECONNREFUSED',
              },
            ),
          }),
        ),
      );

      const res = await post('/accounts');

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      expect(global.fetch).toHaveBeenCalledTimes(3);
      expect(logged()).toContain('could not reach the bridge');
      expect(logged()).toContain('ECONNREFUSED');
    });

    it('waits for Retry-After before retrying a rate limited request', async () => {
      mockAccountsResponses(
        bridgeResponse(429, '<html>Too Many Requests</html>', {
          'retry-after': '1',
        }),
        jsonResponse(200, JSON.stringify(BRIDGE_ACCOUNTS)),
      );

      const res = await post('/accounts');

      expect(res.body.data.accounts).toEqual(BRIDGE_ACCOUNTS.accounts);
      expect(logged()).toContain('Retrying SimpleFIN request in 1000ms');
    });

    it('retries a 524 during a transaction sync', async () => {
      mockAccountsResponses(bridgeResponse(524, CLOUDFLARE_524_PAGE));

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: RECENT_START,
      });

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('accepts a payload that omits the bridge errors array', async () => {
      const { errors, ...withoutErrors } = BRIDGE_ACCOUNTS;
      expect(errors).toBeDefined();
      mockAccountsResponses(jsonResponse(200, JSON.stringify(withoutErrors)));

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: RECENT_START,
      });

      expect(res.body.data.error_code).toBeUndefined();
      expect(res.body.data.startingBalance).toBe(1234);
    });
  });

  // The bridge documents the difference between start-date and end-date as
  // limited to 90 days at a time and answers a longer request with HTTP 402 and
  // an empty account list, so a sync whose range ran past the limit (the range
  // runs to the start of next month) came back with nothing, every time.
  describe('date range limit', () => {
    const MAX_RANGE_SECONDS = 90 * DAY_SECONDS;

    // Day-granular assertions on the timestamps the bridge was sent, whatever
    // timezone the suite runs in.
    const sentDay = timestamp =>
      new Date(timestamp * 1000).toISOString().split('T')[0];
    const today = () => localDay(new Date());

    const windows = () =>
      global.fetch.mock.calls.map(([url]) => {
        const params = new URL(url).searchParams;
        return {
          start: Number(params.get('start-date')),
          end: Number(params.get('end-date')),
        };
      });

    const bridgeTransaction = (id, daysBack) => ({
      id,
      posted: Math.floor(Date.now() / 1000) - daysBack * DAY_SECONDS,
      amount: '-1.00',
      payee: `Payee ${id}`,
      description: `Description ${id}`,
    });

    const accountPayload = (id, balance, transactions) => ({
      id,
      balance,
      'balance-date': 1767139200,
      currency: 'USD',
      transactions,
      org: { name: 'Example Bank', domain: 'example.com' },
    });

    const accountsPayload = (accounts, errors = []) =>
      jsonResponse(200, JSON.stringify({ accounts, errors }));

    const windowPayload = (balance, transactions, errors = []) =>
      accountsPayload(
        [accountPayload('account-1', balance, transactions)],
        errors,
      );

    // Answers each window of a paged range from its own slot (newest first).
    // A window already seen gets the same answer again, so a retry cannot be
    // mistaken for the next page. The last slot repeats.
    function mockWindowedResponses(...responders) {
      const ends = [];
      global.fetch = vi.fn().mockImplementation(url => {
        const end = Number(new URL(url).searchParams.get('end-date'));
        if (!ends.includes(end)) {
          ends.push(end);
        }
        const responder =
          responders[Math.min(ends.indexOf(end), responders.length - 1)];
        return Promise.resolve(
          typeof responder === 'function' ? responder() : responder,
        );
      });
    }

    const importedIds = data => data.transactions.all.map(t => t.transactionId);

    beforeEach(() => {
      secretsService.set(SecretName.simplefin_accessKey, VALID_ACCESS_KEY);
    });

    it('keeps the request inside the limit by trimming the padding past today', async () => {
      // The app asks for the last 90 days inclusive, and the module pads the end
      // to the start of next month: that range is over the limit, so it has to
      // come back inside it without waiting for a second request.
      mockWindowedResponses(jsonResponse(200, JSON.stringify(BRIDGE_ACCOUNTS)));

      await post('/transactions').send({
        accountId: 'account-1',
        startDate: daysAgo(89),
      });

      const requested = windows();
      expect(requested).toHaveLength(1);
      expect(requested[0].end - requested[0].start).toBeLessThanOrEqual(
        MAX_RANGE_SECONDS,
      );
      // The trim only gives up the padding past today: the lookback the app
      // asked for stays whole, and the transactions that arrive during the day
      // are never left behind.
      expect(requested[0].end - requested[0].start).toBeGreaterThanOrEqual(
        89 * DAY_SECONDS,
      );
      expect(sentDay(requested[0].end) >= today()).toBe(true);
      expect(logged()).toContain('Capping the SimpleFIN request to 90 days');
    });

    it('leaves a range that already fits untouched', async () => {
      mockWindowedResponses(jsonResponse(200, JSON.stringify(BRIDGE_ACCOUNTS)));

      await post('/transactions').send({
        accountId: 'account-1',
        startDate: RECENT_START,
      });

      expect(windows()).toHaveLength(1);
      expect(logged()).not.toContain('Capping the SimpleFIN request');
    });

    it('pages a history longer than the limit and merges it back together', async () => {
      const shared = bridgeTransaction('shared', 100);
      mockWindowedResponses(
        windowPayload('99.99', [bridgeTransaction('recent', 5), shared]),
        windowPayload('12.34', [shared, bridgeTransaction('middle', 150)]),
        windowPayload('5.00', [bridgeTransaction('oldest', 195)]),
      );

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: daysAgo(200),
      });

      const requested = windows();
      // A ~200-day history plus the padding to the start of next month does not
      // fit in one request, and three windows of 90 days or less cover it.
      expect(requested.length).toBe(3);
      for (const window of requested) {
        expect(window.end - window.start).toBeLessThanOrEqual(
          MAX_RANGE_SECONDS,
        );
      }
      // Newest first, contiguous, and reaching back to the date the app asked
      // for instead of silently dropping the oldest part of it.
      for (let i = 1; i < requested.length; i++) {
        expect(requested[i].end).toBe(requested[i - 1].start);
      }
      const oldest = sentDay(requested[requested.length - 1].start);
      expect(oldest <= daysAgo(200)).toBe(true);
      expect(oldest >= daysAgo(201)).toBe(true);

      // Every window's transactions arrive once, and the balance comes from the
      // newest window that reported the account.
      expect(importedIds(res.body.data).sort()).toEqual([
        'middle',
        'oldest',
        'recent',
        'shared',
      ]);
      expect(res.body.data.startingBalance).toBe(9999);
      expect(res.body.data.error_code).toBeUndefined();
      expect(logged()).toContain('requesting it in 3 windows');
    });

    it('caps how many requests one sync may page through', async () => {
      mockWindowedResponses(jsonResponse(200, JSON.stringify(BRIDGE_ACCOUNTS)));

      await post('/transactions').send({
        accountId: 'account-1',
        startDate: daysAgo(2000),
      });

      const requested = windows();
      expect(requested).toHaveLength(6);
      for (const window of requested) {
        expect(window.end - window.start).toBeLessThanOrEqual(
          MAX_RANGE_SECONDS,
        );
      }
      // The history older than those windows is left for a later sync, and the
      // log says so instead of failing the sync.
      expect(
        sentDay(requested[requested.length - 1].start) > daysAgo(2000),
      ).toBe(true);
      expect(logged()).toContain('left for a later sync');
      expect(logged()).not.toContain('failed with HTTP');
    });

    it('fails the sync when the newest window fails', async () => {
      mockWindowedResponses(
        () => bridgeResponse(524, CLOUDFLARE_524_PAGE),
        () => jsonResponse(200, JSON.stringify(BRIDGE_ACCOUNTS)),
      );

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: daysAgo(200),
      });

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
    });

    it('keeps the newer history when an older window fails', async () => {
      mockWindowedResponses(
        () => windowPayload('99.99', [bridgeTransaction('recent', 5)]),
        () => bridgeResponse(524, CLOUDFLARE_524_PAGE),
        () => windowPayload('5.00', [bridgeTransaction('oldest', 190)]),
      );

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: daysAgo(200),
      });

      // The window the sync exists for succeeded, so the round is not failed
      // over a page of older history that the next sync can try again. Only the
      // transactions of the window that failed are missing.
      expect(res.body.data.error_code).toBeUndefined();
      expect(importedIds(res.body.data)).toEqual(['recent', 'oldest']);
      expect(logged()).toContain('failed and is skipped');
    });

    it('merges the bridge errors reported by each window', async () => {
      const attention = 'Connection to Example Bank may need attention';
      mockWindowedResponses(
        () => windowPayload('99.99', [], [attention]),
        () => windowPayload('12.34', [], [attention, 'Bank is slow today']),
      );

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: daysAgo(200),
      });

      expect(res.body.data.error_code).toBe('ACCOUNT_NEEDS_ATTENTION');
      expect(res.body.data.reason).toContain('bridge.simplefin.org');
    });

    it('serves a batch sync out of the merged windows', async () => {
      // The scheduled sync is a batch: several accounts in one request, and the
      // windows are per request, so each account has to be assembled from
      // whichever windows reported it - and an account only an older window
      // reported is not missing.
      mockWindowedResponses(
        () =>
          accountsPayload([
            accountPayload('account-1', '99.99', [bridgeTransaction('new', 4)]),
          ]),
        () =>
          accountsPayload([
            accountPayload('account-1', '12.34', []),
            accountPayload('account-2', '20.00', [
              bridgeTransaction('older', 150),
            ]),
          ]),
      );

      const res = await post('/transactions').send({
        accountId: ['account-1', 'account-2'],
        startDate: [daysAgo(200), daysAgo(200)],
      });

      expect(res.body.data.errors).toBeUndefined();
      expect(
        res.body.data['account-1'].transactions.all.map(t => t.transactionId),
      ).toEqual(['new']);
      expect(
        res.body.data['account-2'].transactions.all.map(t => t.transactionId),
      ).toEqual(['older']);
      expect(res.body.data['account-2'].startingBalance).toBe(2000);
      expect(windows().length).toBe(3);
    });

    it('still reports an account no window returned', async () => {
      mockWindowedResponses(() =>
        accountsPayload([
          accountPayload('account-1', '99.99', [bridgeTransaction('new', 4)]),
        ]),
      );

      const res = await post('/transactions').send({
        accountId: ['account-1', 'gone-account'],
        startDate: [daysAgo(200), daysAgo(200)],
      });

      expect(res.body.data.errors['gone-account'][0].error_code).toBe(
        'ACCOUNT_MISSING',
      );
      expect(
        res.body.data['account-1'].transactions.all.map(t => t.transactionId),
      ).toEqual(['new']);
    });

    it('reports a bridge that caps the range lower than 90 days by name', async () => {
      mockWindowedResponses(() =>
        jsonResponse(
          402,
          JSON.stringify({
            errors: [
              'Requested date range exceeds limit of 30 days and was capped.',
              'Payment required.',
            ],
            accounts: [],
          }),
        ),
      );

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: RECENT_START,
      });

      // Actual asked for less than the documented limit, so this is the bridge's
      // own cap: say so, and pass on what the bridge reported, instead of
      // blaming a server that is answering just fine.
      expect(res.body.data.error_code).toBe('DATE_RANGE_EXCEEDED');
      expect(res.body.data.reason).toContain('limit of 30 days');
      expect(res.body.data.reason).toContain('more recent starting date');
      expect(logged()).toContain('HTTP 402');
      // Refusing a range is not a transient failure, so it is not retried.
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('still reports a 402 that does not blame the range as SERVER_DOWN', async () => {
      mockWindowedResponses(() =>
        jsonResponse(
          402,
          JSON.stringify({ errors: ['Payment required.'], accounts: [] }),
        ),
      );

      const res = await post('/transactions').send({
        accountId: 'account-1',
        startDate: RECENT_START,
      });

      expect(res.body.data.error_code).toBe('SERVER_DOWN');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });
});
