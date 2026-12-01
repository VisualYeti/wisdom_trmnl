import crypto from 'crypto';

export interface ParsedQuote {
  content: string;
  contentHash: string;
  relatedQuotes: string[];
}

export interface ParseResult {
  quotes: ParsedQuote[];
  stats: {
    totalLines: number;
    quotesFound: number;
    relatedChains: number;
  };
}

function hashContent(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

// Lines that continue the quote above them and don't stand on their own, so
// they are served as a chain after it rather than picked at random. Upstream
// uses "Related:", "Related.", "Relatedly related:", "Related corollary:",
// "Corollary:", and a few one-offs: "Thus:", "But:", "Except:",
// "Alternatively:", "Unrelated:" (a riff on the previous line, e.g. "this also
// goes for...") and "Relatedly unrelated:". Matched case-insensitively.
const CONTINUATION_PREFIX =
  /^(related(ly related|ly unrelated)?|related corollary|unrelated|corollary|thus|but|except|alternatively)[:.]\s/i;

export function isRelatedLine(line: string): boolean {
  return CONTINUATION_PREFIX.test(line);
}

function cleanQuoteLine(line: string): string {
  return line
    .trim()
    .replace(/^-\s+/, ''); // Remove leading "- "
}

function shouldSkipLine(line: string): boolean {
  const trimmed = line.trim();

  if (trimmed.length === 0) return true;
  if (/^[-*_]{3,}$/.test(trimmed)) return true; // Horizontal dividers
  if (trimmed.startsWith('<')) return true; // Raw HTML blocks (<hr>, <div>, ...)
  if (trimmed.startsWith('#')) return true; // Markdown headings

  return false;
}

// Remove HTML comments, including ones that span lines. Upstream uses them to
// hide drafts and asides, which must never be served as (part of) a quote.
// An unclosed comment is dropped up to the end of its line.
function stripHtmlComments(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!--.*$/gm, '');
}

export function parseWisdomMarkdown(markdown: string): ParseResult {
  const lines = stripHtmlComments(markdown).split('\n');
  const quotes: ParsedQuote[] = [];
  let totalLines = lines.length;
  let relatedChains = 0;

  // Find the "The Wisdom so far" section
  const wisdomStartIndex = lines.findIndex((line) =>
    /the wisdom so far/i.test(line)
  );

  if (wisdomStartIndex === -1) {
    return {
      quotes: [],
      stats: { totalLines, quotesFound: 0, relatedChains: 0 },
    };
  }

  // Find the "Works Cited" section (end of quotes)
  let wisdomEndIndex = lines.findIndex(
    (line, idx) => idx > wisdomStartIndex && /works cited/i.test(line)
  );

  if (wisdomEndIndex === -1) {
    wisdomEndIndex = lines.length;
  }

  // Extract wisdom lines
  const wisdomLines = lines.slice(wisdomStartIndex + 1, wisdomEndIndex);

  let currentQuote: ParsedQuote | null = null;

  for (const line of wisdomLines) {
    if (shouldSkipLine(line)) {
      continue;
    }

    const cleaned = cleanQuoteLine(line);

    if (cleaned.length === 0) {
      continue;
    }

    if (isRelatedLine(cleaned)) {
      // This is a "Related:" line - store separately, don't append to parent
      if (currentQuote) {
        // Store the full line (with "Related:" prefix) as a separate quote
        currentQuote.relatedQuotes.push(cleaned);
      }
    } else {
      // This is a new main quote
      // Save the previous quote if exists
      if (currentQuote) {
        quotes.push(currentQuote);
        if (currentQuote.relatedQuotes.length > 0) {
          relatedChains++;
        }
      }

      currentQuote = {
        content: cleaned,
        contentHash: hashContent(cleaned),
        relatedQuotes: [],
      };
    }
  }

  // Don't forget the last quote
  if (currentQuote) {
    quotes.push(currentQuote);
    if (currentQuote.relatedQuotes.length > 0) {
      relatedChains++;
    }
  }

  return {
    quotes,
    stats: {
      totalLines,
      quotesFound: quotes.length,
      relatedChains,
    },
  };
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

// Convert markdown inline formatting to HTML (matching client-side logic).
// The source text comes from a third-party file and clients insert the result
// as HTML, so escape it first; only the tags generated below are ever emitted.
export function markdownToHtml(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>') // Bold
    .replace(/\*(.*?)\*/g, '<em>$1</em>') // Italic
    .replace(/`([^`]+)`/g, '<code>$1</code>') // Inline code
    .replace(/~~(.*?)~~/g, '<s>$1</s>'); // Strikethrough
}
