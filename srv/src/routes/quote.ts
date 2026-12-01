import { Router, type Response } from 'express';
import { requireApiKey } from '../middleware/auth.js';
import { publicRateLimiter } from '../middleware/rateLimit.js';
import {
  getQuoteForDate,
  getQuoteHistory,
  getRandomQuote,
  isDateInWriteWindow,
  isValidDateString,
  type QuoteLookup,
} from '../services/quoteService.js';
import { config } from '../config.js';

const router = Router();

function sendError(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({
    success: false,
    error: { code, message },
  });
}

// Shared error handling for the daily quote endpoints. Returns the quote when
// the lookup succeeded, otherwise sends the error response.
function unwrapLookup(res: Response, lookup: QuoteLookup, noQuotesMessage: string) {
  if (lookup.status === 'no_quote_for_date') {
    sendError(res, 404, 'NO_QUOTE_FOR_DATE', 'No quote was served for that date.');
    return null;
  }
  if (lookup.status === 'no_quotes') {
    sendError(res, 503, 'NO_QUOTES_AVAILABLE', noQuotesMessage);
    return null;
  }
  return lookup.quote;
}

// GET /api/v1/quote/public - Public endpoint (no API key required)
// Optional query param: ?date=YYYY-MM-DD (client's local date)
router.get('/quote/public', publicRateLimiter, (req, res) => {
  try {
    const quote = unwrapLookup(
      res,
      getQuoteForDate(req.query.date),
      'No quotes are currently available.'
    );
    if (!quote) return;

    // Cache for 10 minutes
    res.set('Cache-Control', 'public, max-age=600');

    // Simplified response for public endpoint (no cycle_progress)
    res.json({
      success: true,
      data: {
        quote: quote.quote,
        quote_html: quote.quoteHtml,
        date: quote.date,
      },
      meta: {
        timestamp: new Date().toISOString(),
        cache_until: getNextMidnight().toISOString(),
      },
    });
  } catch (error) {
    console.error('Error getting public quote:', error);
    sendError(res, 500, 'INTERNAL_ERROR', 'An internal error occurred.');
  }
});

// GET /api/v1/quotes/public/history?date=YYYY-MM-DD&days=7
// Stored quotes for the days before `date` (the client's local today), newest
// first. Read only. `date` is required and must be within one day of the
// server's UTC date. `days` defaults to 7 (or the configured maximum if lower),
// must be a whole number, and is clamped to 1..PUBLIC_HISTORY_MAX_DAYS.
router.get('/quotes/public/history', publicRateLimiter, (req, res) => {
  try {
    const date = req.query.date;
    if (!isValidDateString(date) || !isDateInWriteWindow(date)) {
      sendError(res, 400, 'INVALID_DATE', 'date must be today\'s date as YYYY-MM-DD.');
      return;
    }

    const maxDays = config.publicHistoryMaxDays;
    let days = Math.min(7, maxDays);
    if (req.query.days !== undefined) {
      if (typeof req.query.days !== 'string' || !/^\d+$/.test(req.query.days)) {
        sendError(res, 400, 'INVALID_DAYS', 'days must be a whole number.');
        return;
      }
      days = Math.min(Math.max(parseInt(req.query.days, 10), 1), maxDays);
    }

    const history = getQuoteHistory(date, days);

    // Past days never change
    res.set('Cache-Control', 'public, max-age=3600');

    res.json({
      success: true,
      data: {
        quotes: history.map((entry) => ({
          date: entry.date,
          quote: entry.quote,
          quote_html: entry.quoteHtml,
        })),
      },
      meta: {
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error('Error getting quote history:', error);
    sendError(res, 500, 'INTERNAL_ERROR', 'An internal error occurred.');
  }
});

// GET /api/v1/quote - Get today's quote (authenticated)
// Optional query param: ?date=YYYY-MM-DD (client's local date)
router.get('/quote', requireApiKey, (req, res) => {
  try {
    const quote = unwrapLookup(
      res,
      getQuoteForDate(req.query.date),
      'No quotes are currently available. The server may need to sync.'
    );
    if (!quote) return;

    res.json({
      success: true,
      data: {
        quote: quote.quote,
        quote_html: quote.quoteHtml,
        id: quote.id,
        date: quote.date,
        is_related: quote.isRelated,
        chain_info: quote.chainInfo,
        cycle_progress: quote.cycleProgress,
      },
      meta: {
        timestamp: new Date().toISOString(),
        cache_until: getNextMidnight().toISOString(),
      },
    });
  } catch (error) {
    console.error('Error getting today\'s quote:', error);
    sendError(res, 500, 'INTERNAL_ERROR', 'An internal error occurred.');
  }
});

// GET /api/v1/quote/random - Get a random quote (doesn't affect daily tracking)
router.get('/quote/random', requireApiKey, (req, res) => {
  try {
    const quote = getRandomQuote();

    if (!quote) {
      sendError(res, 503, 'NO_QUOTES_AVAILABLE', 'No quotes are currently available.');
      return;
    }

    res.json({
      success: true,
      data: {
        quote: quote.quote,
        quote_html: quote.quoteHtml,
        id: quote.id,
        date: quote.date,
        is_related: false,
        chain_info: null,
        cycle_progress: quote.cycleProgress,
      },
    });
  } catch (error) {
    console.error('Error getting random quote:', error);
    sendError(res, 500, 'INTERNAL_ERROR', 'An internal error occurred.');
  }
});

function getNextMidnight(): Date {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(0, 0, 0, 0);
  return tomorrow;
}

export default router;
