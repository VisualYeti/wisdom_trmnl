import { addDailyQuote, addQuote, freshDb, tableCounts, todayUtc } from './helpers.js';
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import app from '../src/app.js';
import { apiKeyStore, publicIpStore } from '../src/services/rateLimitStore.js';

let server: Server;
let base: string;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(() => {
  server.close();
});

beforeEach(() => freshDb());

async function get(path: string) {
  const response = await fetch(base + path);
  return { status: response.status, headers: response.headers, body: await response.json() };
}

describe('GET /quote/public', () => {
  test('far past and far future dates with no row return 404 NO_QUOTE_FOR_DATE and write nothing', async () => {
    addQuote('A quote.');
    for (const date of ['1990-01-01', '2090-01-01']) {
      const res = await get(`/quote/public?date=${date}`);
      assert.equal(res.status, 404);
      assert.equal(res.body.success, false);
      assert.equal(res.body.error.code, 'NO_QUOTE_FOR_DATE');
      assert.equal(typeof res.body.error.message, 'string');
    }
    assert.deepEqual(tableCounts(), { daily: 0, served: 0 });
  });

  test('today keeps the existing response shape', async () => {
    addQuote('Keep *it* simple.');
    const res = await get(`/quote/public?date=${todayUtc()}`);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body), ['success', 'data', 'meta']);
    assert.deepEqual(res.body.data, {
      quote: 'Keep *it* simple.',
      quote_html: 'Keep <em>it</em> simple.',
      date: todayUtc(),
    });
    assert.equal(res.headers.get('cache-control'), 'public, max-age=600');
  });
});

describe('GET /quote (authenticated)', () => {
  test('requires an API key', async () => {
    const res = await get(`/quote?date=${todayUtc()}`);
    assert.equal(res.status, 401);
  });
});

describe('GET /quotes/public/history', () => {
  test('returns stored days newest first and never writes', async () => {
    const ids = [1, 2, 3].map((n) => addQuote(`Quote ${n}.`));
    addDailyQuote(todayUtc(), ids[0]);
    addDailyQuote(todayUtc(-1), ids[1]);
    addDailyQuote(todayUtc(-3), ids[2]);
    const beforeCounts = tableCounts();

    const res = await get(`/quotes/public/history?date=${todayUtc()}&days=7`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
    assert.deepEqual(res.body.data, {
      quotes: [
        { date: todayUtc(-1), quote: 'Quote 2.', quote_html: 'Quote 2.' },
        { date: todayUtc(-3), quote: 'Quote 3.', quote_html: 'Quote 3.' },
      ],
    });
    assert.equal(typeof res.body.meta.timestamp, 'string');
    assert.deepEqual(tableCounts(), beforeCounts);
  });

  test('days defaults to 7 and is clamped to 1..max', async () => {
    const ids = Array.from({ length: 10 }, (_, n) => addQuote(`Quote ${n}.`));
    ids.forEach((id, n) => addDailyQuote(todayUtc(-(n + 1)), id));

    assert.equal((await get(`/quotes/public/history?date=${todayUtc()}`)).body.data.quotes.length, 7);
    assert.equal((await get(`/quotes/public/history?date=${todayUtc()}&days=30`)).body.data.quotes.length, 7);
    assert.equal((await get(`/quotes/public/history?date=${todayUtc()}&days=0`)).body.data.quotes.length, 1);
    assert.equal((await get(`/quotes/public/history?date=${todayUtc()}&days=2`)).body.data.quotes.length, 2);
  });

  test('non-integer days is 400 INVALID_DAYS', async () => {
    for (const days of ['abc', '-1', '2.5']) {
      const res = await get(`/quotes/public/history?date=${todayUtc()}&days=${days}`);
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'INVALID_DAYS');
    }
  });

  test('missing, malformed or out-of-window date is 400 INVALID_DATE', async () => {
    for (const query of ['', '?date=nope', `?date=${todayUtc(-2)}`, `?date=${todayUtc(2)}`, '?date=2026-02-31']) {
      const res = await get(`/quotes/public/history${query}`);
      assert.equal(res.status, 400, query);
      assert.equal(res.body.error.code, 'INVALID_DATE');
    }
  });

  test('uses only the public rate limiter', async () => {
    await apiKeyStore.resetAll();
    await publicIpStore.resetAll();

    await fetch(`${base}/quotes/public/history?date=${todayUtc()}`);
    await fetch(`${base}/quotes/public/history/?date=${todayUtc()}`);
    assert.equal(apiKeyStore.getStatus().length, 0);
    assert.equal(publicIpStore.getStatus()[0]?.hits, 2);

    // Other API paths still go through the API limiter
    await fetch(`${base}/health`);
    assert.equal(apiKeyStore.getStatus().length, 1);
  });
});
