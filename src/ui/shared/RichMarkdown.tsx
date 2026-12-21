import React from "react";

interface RichMarkdownProps {
  content: string;
  privacyBlur?: boolean;
  className?: string;
  testId?: string;
}

const MONEY_TOKEN_RE = /([+-]?\$[\d,]+(?:\.\d{1,2})?)/g;

function renderTextWithMoney(text: string, keyPrefix: string, privacyBlur: boolean): React.ReactNode[] {
  const parts = text.split(MONEY_TOKEN_RE);
  if (parts.length === 1) return [text];
  return parts.map((part, idx) => {
    if (idx % 2 === 1) {
      return (
        <span
          key={`${keyPrefix}-m-${idx}`}
          className={`rich-md-money tabular-nums ${privacyBlur ? "privacy-blur" : ""}`}
        >
          {part}
        </span>
      );
    }
    return part;
  });
}

function renderInline(raw: string, keyPrefix: string, privacyBlur: boolean): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  let last = 0;
  let idx = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > last) {
      nodes.push(...renderTextWithMoney(raw.slice(last, match.index), `${keyPrefix}-t-${idx++}`, privacyBlur));
    }
    const key = `${keyPrefix}-${idx++}`;
    if (match[1] !== undefined) {
      nodes.push(
        <code key={key} className="rich-md-code">
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined && match[3] !== undefined) {
      nodes.push(
        <a key={key} href={match[3]} target="_blank" rel="noreferrer" className="rich-md-link">
          {match[2]}
        </a>,
      );
    } else if (match[4] !== undefined) {
      nodes.push(
        <strong key={key} className="rich-md-strong">
          {renderTextWithMoney(match[4], `${key}-b`, privacyBlur)}
        </strong>,
      );
    } else if (match[5] !== undefined) {
      nodes.push(
        <em key={key}>
          {renderTextWithMoney(match[5], `${key}-i`, privacyBlur)}
        </em>,
      );
    }
    last = tokenRe.lastIndex;
  }

  if (last < raw.length) {
    nodes.push(...renderTextWithMoney(raw.slice(last), `${keyPrefix}-end`, privacyBlur));
  }
  return nodes;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseTableAlignments(sepLine: string): Array<"left" | "right" | "center"> {
  return splitTableRow(sepLine).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

function looksNumericCell(cell: string): boolean {
  const stripped = cell.replace(/\*\*/g, "").trim();
  return /^[+-]?\$?[\d,]+(?:\.\d+)?%?$/.test(stripped);
}

/**
 * Lightweight, zero-dependency, XSS-safe Markdown renderer for Ask Hearth
 * responses and structured summaries. Supports headings, paragraphs, unordered
 * and ordered lists, blockquotes, pipe tables, fenced code blocks, inline code,
 * bold/italic, safe https:// links, and tabular money highlighting.
 */
export const RichMarkdown: React.FC<RichMarkdownProps> = ({
  content,
  privacyBlur = false,
  className = "",
  testId = "rich-markdown",
}) => {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let ulItems: string[] = [];
  let olItems: string[] = [];
  let quoteLines: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];
  let keyIdx = 0;

  const flushListsAndQuotes = () => {
    if (ulItems.length > 0) {
      const items = ulItems;
      ulItems = [];
      const listKey = `ul-${keyIdx++}`;
      blocks.push(
        <ul key={listKey} className="rich-md-list">
          {items.map((item, i) => (
            <li key={`${listKey}-${i}`}>{renderInline(item, `${listKey}-${i}`, privacyBlur)}</li>
          ))}
        </ul>,
      );
    }
    if (olItems.length > 0) {
      const items = olItems;
      olItems = [];
      const listKey = `ol-${keyIdx++}`;
      blocks.push(
        <ol key={listKey} className="rich-md-list rich-md-ol">
          {items.map((item, i) => (
            <li key={`${listKey}-${i}`}>{renderInline(item, `${listKey}-${i}`, privacyBlur)}</li>
          ))}
        </ol>,
      );
    }
    if (quoteLines.length > 0) {
      const qLines = quoteLines;
      quoteLines = [];
      const qKey = `bq-${keyIdx++}`;
      blocks.push(
        <blockquote key={qKey} className="rich-md-quote">
          {qLines.map((ql, i) => (
            <p key={`${qKey}-${i}`}>{renderInline(ql, `${qKey}-${i}`, privacyBlur)}</p>
          ))}
        </blockquote>,
      );
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      flushListsAndQuotes();
      if (inCode) {
        blocks.push(
          <pre key={`pre-${keyIdx++}`} className="rich-md-pre">
            <code>{codeLines.join("\n")}</code>
          </pre>,
        );
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    if (!trimmed) {
      flushListsAndQuotes();
      continue;
    }

    // Pipe table: header line followed by separator line
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushListsAndQuotes();
      const headers = splitTableRow(trimmed);
      const alignments = parseTableAlignments(lines[i + 1]);
      const bodyRows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim().includes("|")) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      i -= 1; // outer loop will increment

      const tKey = `tbl-${keyIdx++}`;
      const colIsNumeric = headers.map((_, colIdx) => {
        if (alignments[colIdx] === "right") return true;
        return bodyRows.length > 0 && bodyRows.every((r) => looksNumericCell(r[colIdx] ?? ""));
      });

      blocks.push(
        <div key={tKey} className="rich-md-table-wrap">
          <table className="rich-md-table">
            <thead>
              <tr>
                {headers.map((h, colIdx) => (
                  <th
                    key={`${tKey}-h-${colIdx}`}
                    className={colIsNumeric[colIdx] ? "num" : undefined}
                    style={alignments[colIdx] === "center" ? { textAlign: "center" } : undefined}
                  >
                    {renderInline(h, `${tKey}-h-${colIdx}`, privacyBlur)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, rowIdx) => (
                <tr key={`${tKey}-r-${rowIdx}`}>
                  {headers.map((_, colIdx) => (
                    <td
                      key={`${tKey}-c-${rowIdx}-${colIdx}`}
                      className={colIsNumeric[colIdx] ? "num tabular-nums" : undefined}
                      style={alignments[colIdx] === "center" ? { textAlign: "center" } : undefined}
                    >
                      {renderInline(row[colIdx] ?? "", `${tKey}-c-${rowIdx}-${colIdx}`, privacyBlur)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
      flushListsAndQuotes();
      blocks.push(<hr key={`hr-${keyIdx++}`} className="rich-md-hr" />);
      continue;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      flushListsAndQuotes();
      const k = `h-${keyIdx++}`;
      const level = heading[1].length;
      blocks.push(
        <div key={k} className={`rich-md-heading rich-md-h${level}`}>
          {renderInline(heading[2], k, privacyBlur)}
        </div>,
      );
      continue;
    }

    const bq = trimmed.match(/^>\s?(.*)$/);
    if (bq) {
      if (ulItems.length > 0 || olItems.length > 0) flushListsAndQuotes();
      quoteLines.push(bq[1]);
      continue;
    }

    const ul = trimmed.match(/^[-*•]\s+(.+)$/);
    if (ul) {
      if (olItems.length > 0 || quoteLines.length > 0) flushListsAndQuotes();
      ulItems.push(ul[1]);
      continue;
    }

    const ol = trimmed.match(/^\d+\.\s+(.+)$/);
    if (ol) {
      if (ulItems.length > 0 || quoteLines.length > 0) flushListsAndQuotes();
      olItems.push(ol[1]);
      continue;
    }

    flushListsAndQuotes();
    const k = `p-${keyIdx++}`;
    blocks.push(
      <p key={k} className="rich-md-p">
        {renderInline(trimmed, k, privacyBlur)}
      </p>,
    );
  }

  if (inCode && codeLines.length > 0) {
    blocks.push(
      <pre key={`pre-${keyIdx++}`} className="rich-md-pre">
        <code>{codeLines.join("\n")}</code>
      </pre>,
    );
  }
  flushListsAndQuotes();

  return (
    <div data-testid={testId} className={`rich-md ${className}`.trim()}>
      {blocks}
    </div>
  );
};
