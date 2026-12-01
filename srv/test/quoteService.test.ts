import { addDailyQuote, addQuote, addRelation, dailyRow, freshDb, getDb, tableCounts } from './helpers.js';
import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  getQuoteForDate,
  getQuoteHistory,
  isDateInWriteWindow,
  isValidDateString,
} from '../src/services/quoteService.js';

// 13:00 UTC on 2026-11-26: 07:00 in Chicago (server), already 00:00 on
// 2026-11-27 in UTC+11. Matches when production rows are first created.
const NOW = new Date('2026-11-26T13:00:00Z');

beforeEach(() => freshDb());

describe('date helpers', () => {
  test('isValidDateString rejects malformed and impossible dates', () => {
    assert.equal(isValidDateString('2026-11-26'), true);
    assert.equal(isValidDateString('2026-02-31'), false);
    assert.equal(isValidDateString('2026-1-5'), false);
    assert.equal(isValidDateString(['2026-11-26']), false);
    assert.equal(isValidDateString(undefined), false);
  });

  test('addDays crosses month and year boundaries in UTC', () => {
    assert.equal(addDays('2026-12-01', -1), '2026-11-30');
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2024-03-01', -1), '2024-02-29');
  });

  test('write window is UTC yesterday, today and tomorrow', () => {
    assert.equal(isDateInWriteWindow('2026-11-25', NOW), true);
    assert.equal(isDateInWriteWindow('2026-11-26', NOW), true);
    assert.equal(isDateInWriteWindow('2026-11-27', NOW), true);
    assert.equal(isDateInWriteWindow('2026-11-24', NOW), false);
    assert.equal(isDateInWriteWindow('2026-11-28', NOW), false);
  });
});

describe('getQuoteForDate date window', () => {
  test('far past and far future dates with no row return no_quote_for_date and write nothing', () => {
    addQuote('A quote.');
    for (const date of ['1990-01-01', '2090-01-01', '2026-11-24', '2026-11-28']) {
      assert.deepEqual(getQuoteForDate(date, NOW), { status: 'no_quote_for_date' });
    }
    assert.deepEqual(tableCounts(), { daily: 0, served: 0 });
  });

  test('a date outside the window that has a row is still returned, read only', () => {
    const id = addQuote('Stored long ago.');
    addDailyQuote('2026-01-01', id);
    const before = tableCounts();

    const lookup = getQuoteForDate('2026-01-01', NOW);
    assert.equal(lookup.status, 'ok');
    assert.equal(lookup.status === 'ok' && lookup.quote.quote, 'Stored long ago.');
    assert.deepEqual(tableCounts(), before);
  });

  test('dates inside the window create one row and then return it', () => {
    addQuote('One.');
    addQuote('Two.');
    const first = getQuoteForDate('2026-11-27', NOW);
    const second = getQuoteForDate('2026-11-27', NOW);
    assert.equal(first.status, 'ok');
    assert.deepEqual(second, first);
    assert.deepEqual(tableCounts(), { daily: 1, served: 1 });
  });

  test('no date falls back to the server UTC date', () => {
    addQuote('One.');
    const lookup = getQuoteForDate(undefined, NOW);
    assert.equal(lookup.status === 'ok' && lookup.quote.date, '2026-11-26');
  });

  test('empty quote table returns no_quotes', () => {
    assert.deepEqual(getQuoteForDate('2026-11-26', NOW), { status: 'no_quotes' });
  });

  test('quote_html is escaped', () => {
    addQuote('Use <b>tags</b> & *emphasis*.');
    const lookup = getQuoteForDate('2026-11-26', NOW);
    assert.equal(
      lookup.status === 'ok' && lookup.quote.quoteHtml,
      'Use &lt;b&gt;tags&lt;/b&gt; &amp; <em>emphasis</em>.'
    );
  });
});

describe('Related: chains', () => {
  test('a chain starts the day after its parent when the new day is first requested from ahead of UTC', () => {
    const parent = addQuote('Parent quote.');
    const related1 = addQuote('Related: first.');
    const related2 = addQuote('Related: second.');
    addQuote('Unrelated filler.');
    addRelation(parent, related1, 1);
    addRelation(parent, related2, 2);

    // The parent was the pick for 2026-11-26
    addDailyQuote('2026-11-26', parent);

    // 2026-11-27 is first requested at 13:00 UTC on 11-26 (UTC+11 midnight)
    const day2 = getQuoteForDate('2026-11-27', NOW);
    assert.equal(day2.status === 'ok' && day2.quote.quote, 'Related: first.');
    assert.equal(day2.status === 'ok' && day2.quote.isRelated, true);
    assert.deepEqual(day2.status === 'ok' && day2.quote.chainInfo, {
      parentQuote: 'Parent quote.',
      position: 1,
      totalInChain: 2,
    });

    // And the chain continues the following day, again requested early
    const day3 = getQuoteForDate('2026-11-28', new Date('2026-11-27T13:00:00Z'));
    assert.equal(day3.status === 'ok' && day3.quote.quote, 'Related: second.');
    assert.equal(dailyRow('2026-11-28')?.chain_position, 2);

    // Chain finished: next day is a fresh random pick, not a related quote
    const day4 = getQuoteForDate('2026-11-29', new Date('2026-11-28T13:00:00Z'));
    assert.equal(day4.status === 'ok' && day4.quote.isRelated, false);
  });

  test('inactive related quotes are skipped', () => {
    const parent = addQuote('Parent quote.');
    const gone = addQuote('Related: removed upstream.');
    const kept = addQuote('Related: still here.');
    addRelation(parent, gone, 1);
    addRelation(parent, kept, 2);
    addDailyQuote('2026-11-26', parent);
    getDb().prepare('UPDATE quotes SET is_active = FALSE WHERE id = ?').run(gone);

    const day2 = getQuoteForDate('2026-11-27', NOW);
    assert.equal(day2.status === 'ok' && day2.quote.quote, 'Related: still here.');
  });
});

describe('getQuoteHistory', () => {
  test('returns stored days before the date, newest first, leaving out gaps and the date itself', () => {
    const ids = [1, 2, 3, 4].map((n) => addQuote(`Quote ${n}.`));
    addDailyQuote('2026-11-26', ids[0]); // the date itself: excluded
    addDailyQuote('2026-11-25', ids[1]);
    addDailyQuote('2026-11-23', ids[2]); // 11-24 is a gap
    addDailyQuote('2026-11-18', ids[3]); // 8 days back: outside days=7
    const before = tableCounts();

    const history = getQuoteHistory('2026-11-26', 7);
    assert.deepEqual(history.map((h) => [h.date, h.quote]), [
      ['2026-11-25', 'Quote 2.'],
      ['2026-11-23', 'Quote 3.'],
    ]);
    assert.deepEqual(tableCounts(), before);
  });
});
