import { freshDb, getDb } from './helpers.js';
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { markdownToHtml, parseWisdomMarkdown } from '../src/services/quoteParser.js';
import { syncQuotesFromSource } from '../src/services/syncService.js';

const SOURCE = `# Wisdom

## The Wisdom so far

- First quote.
- Second quote.<!-- a hidden aside
 -->
- Related: follow-up to the second.
<!--
- Draft that must never be served.
-->
<hr id="2022-07-20_11-10-42" />
- Third quote with *emphasis*.

## Works Cited
`;

describe('quoteParser', () => {
  test('drops HTML comments and raw HTML lines', () => {
    const { quotes } = parseWisdomMarkdown(SOURCE);
    assert.deepEqual(quotes.map((q) => [q.content, q.relatedQuotes]), [
      ['First quote.', []],
      ['Second quote.', ['Related: follow-up to the second.']],
      ['Third quote with *emphasis*.', []],
    ]);
  });

  test('markdownToHtml escapes HTML before applying formatting', () => {
    assert.equal(
      markdownToHtml('<img src=x onerror=alert(1)> & "q" *em*'),
      '&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot; <em>em</em>'
    );
  });
});

describe('syncQuotesFromSource', () => {
  const realFetch = globalThis.fetch;
  let body = SOURCE;

  beforeEach(() => {
    freshDb();
    body = SOURCE;
    globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const activeCount = () =>
    (getDb().prepare('SELECT COUNT(*) AS n FROM quotes WHERE is_active = TRUE').get() as { n: number }).n;
  const maxId = () => (getDb().prepare('SELECT MAX(id) AS n FROM quotes').get() as { n: number }).n;

  test('counts additions correctly and does not use up ids on re-sync', async () => {
    const first = await syncQuotesFromSource();
    assert.equal(first.success, true);
    assert.equal(first.quotesAdded, 3);
    const idAfterFirst = maxId();

    const second = await syncQuotesFromSource();
    assert.equal(second.quotesAdded, 0);
    assert.equal(second.quotesUpdated, 3);
    assert.equal(maxId(), idAfterFirst);
    assert.equal(activeCount(), 4);
  });

  test('refuses a source that parses to no quotes and keeps quotes active', async () => {
    await syncQuotesFromSource();
    body = '<html>Something went wrong</html>';
    const result = await syncQuotesFromSource();
    assert.equal(result.success, false);
    assert.equal(activeCount(), 4);
  });

  test('refuses a sync that would deactivate more than half the quotes', async () => {
    await syncQuotesFromSource();
    body = '## The Wisdom so far\n\n- Only one left.\n';
    const result = await syncQuotesFromSource();
    assert.equal(result.success, false);
    assert.equal(activeCount(), 4);
  });
});
