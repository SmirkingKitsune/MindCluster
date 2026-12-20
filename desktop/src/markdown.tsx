import { useMemo, type ReactNode } from "react";

// Markdown for model output: paragraphs, headings, lists, quotes, code, tables
// and inline emphasis, code and links. It builds React elements, so any HTML in
// a reply shows as text. Links show their address, because the app opens no
// pages. A code fence still open renders as code, so a reply reads well while
// it streams.

type Align = "left" | "center" | "right" | null;
export type Block =
  | { kind: "p"; text: string }
  | { kind: "h"; level: number; text: string }
  | { kind: "code"; lang: string; text: string }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "list"; ordered: boolean; start: number; items: Block[][] }
  | { kind: "table"; align: Align[]; head: string[]; rows: string[][] }
  | { kind: "hr" };

const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const DELIMITER =
  /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

const indent = (line: string) => line.length - line.trimStart().length;

function cells(line: string) {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const out = [""];
  for (let i = 0; i < row.length; i++) {
    if (row[i] === "\\" && row[i + 1] === "|") {
      out[out.length - 1] += "|";
      i++;
    } else if (row[i] === "|") out.push("");
    else out[out.length - 1] += row[i];
  }
  return out.map((cell) => cell.trim());
}

function isTable(lines: string[], i: number) {
  return (
    lines[i].includes("|") &&
    i + 1 < lines.length &&
    DELIMITER.test(lines[i + 1]) &&
    lines[i + 1].includes("-") &&
    cells(lines[i]).length === cells(lines[i + 1]).length
  );
}

// A backtick fence's info string can't hold a backtick: ```x``` is inline code.
function fence(line: string) {
  const m = FENCE.exec(line);
  return m && !(m[2][0] === "`" && m[3].includes("`")) ? m : null;
}

// A line that ends a paragraph without a blank line before it.
function interrupts(lines: string[], i: number) {
  const line = lines[i];
  const item = ITEM.exec(line);
  return (
    !!fence(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    isTable(lines, i) ||
    (!!item &&
      !!item[4]?.trim() &&
      (!/\d/.test(item[2]) || /^1\D/.test(item[2])))
  );
}

export function parse(source: string): Block[] {
  const lines = source
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) =>
      line.replace(/^[ \t]+/, (lead) => lead.replace(/\t/g, "    ")),
    );
  return blocks(lines);
}

function blocks(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    if (!line.trim()) {
      i++;
    } else if ((m = fence(line))) {
      const [, lead, marks, info] = m;
      const close = new RegExp(`^ {0,3}${marks[0]}{${marks.length},}[ \\t]*$`);
      const body: string[] = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++)
        body.push(lines[i].slice(Math.min(lead.length, indent(lines[i]))));
      i++;
      const lang = info.trim().split(/\s+/)[0];
      out.push({ kind: "code", lang, text: body.join("\n") });
    } else if ((m = HEADING.exec(line))) {
      out.push({ kind: "h", level: m[1].length, text: m[2] ?? "" });
      i++;
    } else if (RULE.test(line)) {
      out.push({ kind: "hr" });
      i++;
    } else if (QUOTE.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++)
        body.push(lines[i].replace(QUOTE, ""));
      out.push({ kind: "quote", blocks: blocks(body) });
    } else if (isTable(lines, i)) {
      const head = cells(line);
      const align = cells(lines[i + 1]).map(
        (cell): Align =>
          cell.startsWith(":") && cell.endsWith(":")
            ? "center"
            : cell.endsWith(":")
              ? "right"
              : cell.startsWith(":")
                ? "left"
                : null,
      );
      const rows: string[][] = [];
      for (
        i += 2;
        i < lines.length && lines[i].trim() && lines[i].includes("|");
        i++
      ) {
        const row = cells(lines[i]).slice(0, head.length);
        while (row.length < head.length) row.push("");
        rows.push(row);
      }
      out.push({ kind: "table", align, head, rows });
    } else if ((m = ITEM.exec(line))) {
      const ordered = /\d/.test(m[2]);
      const list = {
        kind: "list" as const,
        ordered,
        start: ordered ? parseInt(m[2], 10) : 1,
        items: [] as Block[][],
      };
      while (i < lines.length) {
        // Blank lines between items of the same list don't end it.
        let next = i;
        while (next < lines.length && !lines[next].trim()) next++;
        const item = next < lines.length ? ITEM.exec(lines[next]) : null;
        if (!item || /\d/.test(item[2]) !== ordered) break;
        if (list.items.length && RULE.test(lines[next])) break;
        i = next;
        // Content lines line up after the marker. Model output often indents
        // nested lists by two spaces, so that counts too.
        const gap = item[3]?.length ?? 1;
        const width = item[1].length + item[2].length + (gap > 4 ? 1 : gap);
        const nested = Math.min(width, item[1].length + 2);
        const body = [item[4] ?? ""];
        for (i++; i < lines.length; i++) {
          const text = lines[i];
          if (!text.trim()) {
            let after = i;
            while (after < lines.length && !lines[after].trim()) after++;
            if (after < lines.length && indent(lines[after]) >= nested) {
              body.push("");
              continue;
            }
            break;
          }
          if (indent(text) >= nested)
            body.push(text.slice(Math.min(width, indent(text))));
          else if (ITEM.test(text) || interrupts(lines, i)) break;
          // A paragraph inside the item continues on a line that isn't indented.
          else if (body[body.length - 1]?.trim()) body.push(text.trim());
          else break;
        }
        list.items.push(blocks(body));
      }
      out.push(list);
    } else {
      const body = [line.trim()];
      for (
        i++;
        i < lines.length && lines[i].trim() && !interrupts(lines, i);
        i++
      )
        body.push(lines[i].trim());
      out.push({ kind: "p", text: body.join("\n") });
    }
  }
  return out;
}

const PUNCTUATION = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;
const SPACE = /\s/;

// The end of a run of exactly `n` `mark` characters that closes emphasis
// opened at `from`, or -1.
function closing(text: string, mark: string, n: number, from: number) {
  for (
    let j = text.indexOf(mark.repeat(n), from);
    j >= 0;
    j = text.indexOf(mark.repeat(n), j + 1)
  ) {
    if (text[j - 1] === mark || text[j + n] === mark) continue;
    if (SPACE.test(text[j - 1] ?? " ")) continue;
    if (mark === "_" && WORD.test(text[j + n] ?? "")) continue;
    if (text[j - 1] === "\\") continue;
    return j;
  }
  return -1;
}

// The index after the `]` matching the `[` at `from`, or -1.
function bracket(text: string, from: number) {
  let depth = 0;
  for (let j = from; j < text.length; j++) {
    if (text[j] === "\\") j++;
    else if (text[j] === "`") {
      const run = /^`+/.exec(text.slice(j))![0];
      const end = text.indexOf(run, j + run.length);
      if (end > 0) j = end + run.length - 1;
    } else if (text[j] === "[") depth++;
    else if (text[j] === "]" && --depth === 0) return j + 1;
  }
  return -1;
}

const SPECIAL = /[\\\n<`[*_~]/g;
const BREAK = /<br\s*\/?>/iy;
const AUTOLINK = /<((?:https?|mailto):[^\s<>]+)>/iy;
const TARGET =
  /\((?:<([^<>\n]*)>|([^\s()]*(?:\([^\s()]*\)[^\s()]*)*))(?:\s+"[^"\n]*")?\)/y;

function run(text: string, at: number) {
  let end = at;
  while (text[end] === text[at]) end++;
  return end - at;
}

function sticky(pattern: RegExp, text: string, at: number) {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let plain = "";
  const push = (node: ReactNode) => {
    if (plain) out.push(plain);
    plain = "";
    out.push(node);
  };
  for (let i = 0; i < text.length; ) {
    SPECIAL.lastIndex = i;
    const next = SPECIAL.exec(text)?.index ?? text.length;
    if (next > i) {
      plain += text.slice(i, next);
      i = next;
      continue;
    }
    const c = text[i];
    let m: RegExpExecArray | null;
    if (c === "\\" && PUNCTUATION.test(text[i + 1] ?? "")) {
      plain += text[i + 1];
      i += 2;
    } else if (c === "\n") {
      push(<br key={out.length} />);
      i++;
    } else if ((m = sticky(BREAK, text, i))) {
      push(<br key={out.length} />);
      i += m[0].length;
    } else if ((m = sticky(AUTOLINK, text, i))) {
      push(
        <span key={out.length} className="md-url">
          {m[1]}
        </span>,
      );
      i += m[0].length;
    } else if (c === "`") {
      const n = run(text, i);
      let end = text.indexOf("`".repeat(n), i + n);
      while (end >= 0 && run(text, end) !== n)
        end = text.indexOf("`".repeat(n), end + run(text, end));
      if (end < 0) {
        plain += "`".repeat(n);
        i += n;
        continue;
      }
      let code = text.slice(i + n, end).replace(/\n/g, " ");
      if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
      push(<code key={out.length}>{code}</code>);
      i = end + n;
    } else if (c === "[") {
      const end = bracket(text, i);
      const target = end > 0 ? sticky(TARGET, text, end) : null;
      if (!target) {
        plain += c;
        i++;
        continue;
      }
      const label = text.slice(i + 1, end - 1);
      const address = target[1] ?? target[2];
      push(
        <span key={out.length}>
          <span className="md-link">{inline(label)}</span>
          {address && address !== label && (
            <span className="md-url"> ({address})</span>
          )}
        </span>,
      );
      i = end + target[0].length;
    } else if (c === "*" || c === "_" || c === "~") {
      const length = run(text, i);
      const n = c === "~" ? 2 : Math.min(length, 3);
      const opens =
        length === n &&
        !SPACE.test(text[i + n] ?? " ") &&
        !(c === "_" && WORD.test(text[i - 1] ?? ""));
      const end = opens ? closing(text, c, n, i + n + 1) : -1;
      if (end < 0) {
        plain += c.repeat(length);
        i += length;
        continue;
      }
      const inner = inline(text.slice(i + n, end));
      push(
        c === "~" ? (
          <del key={out.length}>{inner}</del>
        ) : n === 1 ? (
          <em key={out.length}>{inner}</em>
        ) : n === 2 ? (
          <strong key={out.length}>{inner}</strong>
        ) : (
          <strong key={out.length}>
            <em>{inner}</em>
          </strong>
        ),
      );
      i = end + n;
    } else {
      plain += c;
      i++;
    }
  }
  if (plain) out.push(plain);
  return out;
}

function render(block: Block, key: number, tail?: ReactNode): ReactNode {
  switch (block.kind) {
    case "p":
      return (
        <p key={key}>
          {inline(block.text)}
          {tail}
        </p>
      );
    case "h": {
      const Heading = `h${block.level}` as "h1";
      return (
        <Heading key={key}>
          {inline(block.text)}
          {tail}
        </Heading>
      );
    }
    case "code":
      return (
        <pre key={key} className="md-code" data-lang={block.lang || undefined}>
          <code>
            {block.text}
            {tail}
          </code>
        </pre>
      );
    case "quote":
      return <blockquote key={key}>{view(block.blocks, tail)}</blockquote>;
    case "list": {
      const items = block.items.map((item, i) => (
        <li key={i}>
          {view(item, i === block.items.length - 1 ? tail : undefined)}
        </li>
      ));
      return block.ordered ? (
        <ol key={key} start={block.start === 1 ? undefined : block.start}>
          {items}
        </ol>
      ) : (
        <ul key={key}>{items}</ul>
      );
    }
    case "table":
      return (
        <div key={key} className="md-table">
          <table>
            <thead>
              <tr>
                {block.head.map((cell, i) => (
                  <th
                    key={i}
                    style={{ textAlign: block.align[i] ?? undefined }}
                  >
                    {inline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, i) => (
                    <td
                      key={i}
                      style={{ textAlign: block.align[i] ?? undefined }}
                    >
                      {inline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {tail}
        </div>
      );
    case "hr":
      return (
        <div key={key}>
          <hr />
          {tail}
        </div>
      );
  }
}

// `tail` goes at the end of the last block, for a streaming caret.
function view(list: Block[], tail?: ReactNode): ReactNode[] {
  if (!list.length) return tail ? [tail] : [];
  return list.map((block, i) =>
    render(block, i, i === list.length - 1 ? tail : undefined),
  );
}

export function Markdown({ text, tail }: { text: string; tail?: ReactNode }) {
  const parsed = useMemo(() => parse(text), [text]);
  return <div className="md">{view(parsed, tail)}</div>;
}
