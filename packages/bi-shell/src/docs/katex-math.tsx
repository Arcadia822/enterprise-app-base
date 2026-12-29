"use client";

import { Fragment, useMemo } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';

export type InlineMathSegment =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'math'; readonly value: string };

const WHITESPACE_RE = /\s/;
const ASCII_DIGIT_RE = /[0-9]/;

/**
 * Safely splits inline text into plain-text segments and `$...$` math segments.
 *
 * Parsing rules (Pandoc / GFM-aligned, O(n) linear scan, ReDoS-free):
 * - Escaped `\$` outside math renders as literal `$` plain text.
 * - Double `$$` is kept as literal text rather than an empty inline formula.
 * - Opening `$` cannot be followed immediately by whitespace or `$`.
 * - Closing `$` must be on the same line, cannot be preceded immediately by
 *   whitespace or `\`, and cannot be followed immediately by `$` or an ASCII digit
 *   (so currency phrases like "$100 to $200" or "$10-$20" stay plain text).
 * - All non-math segments stay plain strings for normal React escaping (zero raw HTML).
 */
export function parseInlineMathSegments(input: string): readonly InlineMathSegment[] {
  if (!input) return [];
  if (!input.includes('$')) {
    return [{ type: 'text', value: input }];
  }

  const segments: InlineMathSegment[] = [];
  let textBuffer = '';
  const len = input.length;
  let i = 0;

  const flushText = () => {
    if (textBuffer.length > 0) {
      segments.push({ type: 'text', value: textBuffer });
      textBuffer = '';
    }
  };

  while (i < len) {
    const ch = input[i]!;

    // Escaped dollar sign `\$` outside math -> literal `$`
    if (ch === '\\' && i + 1 < len && input[i + 1] === '$') {
      textBuffer += '$';
      i += 2;
      continue;
    }

    if (ch !== '$') {
      textBuffer += ch;
      i += 1;
      continue;
    }

    // Preserve literal `$$` runs outside inline math
    if (i + 1 < len && input[i + 1] === '$') {
      textBuffer += '$$';
      i += 2;
      continue;
    }

    // Opening `$` must have content and cannot start with whitespace or newline
    if (i + 1 >= len || WHITESPACE_RE.test(input[i + 1]!)) {
      textBuffer += '$';
      i += 1;
      continue;
    }

    // Scan forward on the same line for a valid closing `$`
    let j = i + 1;
    let closingIdx = -1;
    while (j < len) {
      const scanCh = input[j]!;
      if (scanCh === '\n' || scanCh === '\r') {
        break;
      }
      if (scanCh === '\\' && j + 1 < len && input[j + 1] === '$') {
        j += 2;
        continue;
      }
      if (scanCh === '$') {
        const prevCh = input[j - 1]!;
        const nextCh = j + 1 < len ? input[j + 1]! : '';
        const validClose =
          j > i + 1 &&
          !WHITESPACE_RE.test(prevCh) &&
          nextCh !== '$' &&
          (!nextCh || !ASCII_DIGIT_RE.test(nextCh));
        if (validClose) {
          closingIdx = j;
          break;
        }
        // Encountered an invalid `$` (e.g., currency `$200` or `$foo $`) -> abort this candidate
        break;
      }
      j += 1;
    }

    if (closingIdx !== -1) {
      const mathBody = input.slice(i + 1, closingIdx);
      flushText();
      segments.push({ type: 'math', value: mathBody });
      i = closingIdx + 1;
    } else {
      textBuffer += '$';
      i += 1;
    }
  }

  flushText();
  return segments;
}

/**
 * Renders a LaTeX expression to offline KaTeX HTML+MathML with fail-closed security:
 * - `trust: false` blocks unsafe HTML/URL commands (`\href`, `\htmlClass`, `\includegraphics`, etc.)
 * - `throwOnError: false` & `strict: 'ignore'` keep invalid/Unicode CJK formulas stable and quiet
 * - `maxSize` / `maxExpand` guard against pathological macro expansion DoS.
 */
export function renderKatexToHtml(latex: string, displayMode: boolean): string | null {
  const source = typeof latex === 'string' ? latex.trim() : '';
  if (!source) return null;
  try {
    return katex.renderToString(source, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      errorColor: 'var(--danger)',
      output: 'htmlAndMathml',
      maxSize: 100,
      maxExpand: 200,
    });
  } catch {
    return null;
  }
}

export interface DocsInlineMathTextProps {
  readonly text: string;
  readonly mathClassName?: string;
}

/**
 * Renders text with optional inline `$...$` KaTeX math segments.
 * Plain text segments are ALWAYS rendered as React text children (auto-escaped, zero XSS).
 */
export function DocsInlineMathText({ text, mathClassName }: DocsInlineMathTextProps) {
  const segments = useMemo(() => parseInlineMathSegments(text), [text]);

  if (segments.length === 0) return null;
  if (segments.length === 1 && segments[0]!.type === 'text') {
    return <>{segments[0]!.value}</>;
  }

  return (
    <>
      {segments.map((segment, idx) => {
        if (segment.type === 'text') {
          return <Fragment key={idx}>{segment.value}</Fragment>;
        }
        const html = renderKatexToHtml(segment.value, false);
        if (!html) {
          return <code key={idx}>{segment.value}</code>;
        }
        return (
          <span
            key={idx}
            className={mathClassName}
            data-docs-inline-math=""
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      })}
    </>
  );
}

export interface DocsDisplayFormulaProps {
  readonly formula: string;
  readonly className?: string;
  readonly fallbackClassName?: string;
}

/**
 * Renders a display-mode KaTeX math block with safe plain-code fallback.
 */
export function DocsDisplayFormula({
  formula,
  className,
  fallbackClassName,
}: DocsDisplayFormulaProps) {
  const html = useMemo(() => renderKatexToHtml(formula, true), [formula]);

  if (!html) {
    return (
      <pre className={fallbackClassName}>
        <code>{formula}</code>
      </pre>
    );
  }

  return (
    <div
      className={className}
      data-docs-katex-display=""
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
