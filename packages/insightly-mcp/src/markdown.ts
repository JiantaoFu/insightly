/** Minimal parsing of Insightly's LLM-written markdown reports. */

export interface Section {
  title: string;
  level: number;
  lines: string[];
}

const stripMd = (s: string) => s.replace(/[*_`#]/g, '').replace(/^\d+[a-z]?[.)]\s*/i, '').trim();

/** Split into sections at headings of `level` or above (1 = '#'). */
export function sections(markdown: string, level = 1): Section[] {
  const out: Section[] = [];
  let cur: Section | null = null;
  for (const line of (markdown || '').split('\n')) {
    const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (m && m[1].length <= level) {
      cur = { title: stripMd(m[2]), level: m[1].length, lines: [] };
      out.push(cur);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  return out;
}

/** First top-level-ish section whose title matches any pattern (tries #, then ##, ###). */
export function findSection(markdown: string, patterns: RegExp[]): Section | null {
  for (const level of [1, 2, 3]) {
    const hit = sections(markdown, level).find((s) => patterns.some((p) => p.test(s.title)));
    if (hit) return hit;
  }
  return null;
}

export interface ListItem {
  label: string;
  detail: string;
  children: string[];
}

/**
 * Parse top-level list items. "**Label:** detail" -> {label, detail};
 * plain items -> {label: '', detail}. Indented sub-items become children.
 */
export function listItems(lines: string[]): ListItem[] {
  const items: ListItem[] = [];
  let baseIndent: number | null = null;
  for (const raw of lines) {
    const m = raw.match(/^(\s*)(?:\d+[.)]|[-*+•])\s+(.+?)\s*$/);
    if (!m) continue;
    const indent = m[1].replace(/\t/g, '    ').length;
    if (baseIndent === null) baseIndent = indent;
    if (indent > baseIndent && items.length) {
      items[items.length - 1].children.push(m[2]);
      continue;
    }
    if (indent < baseIndent) baseIndent = indent;
    const body = m[2];
    const lm = body.match(/^\*\*(.+?)\*\*\s*[:：—–-]?\s*(.*)$/) || body.match(/^__(.+?)__\s*[:：—–-]?\s*(.*)$/);
    if (lm) items.push({ label: lm[1].replace(/[:：]\s*$/, '').trim(), detail: lm[2].trim(), children: [] });
    else {
      const cm = body.match(/^([^:：]{2,60})[:：]\s+(.+)$/);
      if (cm) items.push({ label: cm[1].trim(), detail: cm[2].trim(), children: [] });
      else items.push({ label: '', detail: body.trim(), children: [] });
    }
  }
  return items;
}

/** Parse the first markdown table in `lines` -> array of row objects keyed by header. */
export function firstTable(lines: string[]): Record<string, string>[] {
  const rows: string[][] = [];
  for (const l of lines) {
    const t = l.trim();
    if (!t.startsWith('|')) {
      if (rows.length) break;
      continue;
    }
    rows.push(t.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()));
  }
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => stripMd(h));
  const body = rows.slice(1).filter((r) => !r.every((c) => /^:?-{2,}:?$/.test(c)));
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

/** Sub-headings (e.g. "#### 1. Title (Affects both apps)") inside a section. */
export function subHeadings(lines: string[], minLevel = 2): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const m = l.match(/^(#{2,6})\s+(.+?)\s*$/);
    if (m && m[1].length >= minLevel) out.push(stripMd(m[2]));
  }
  return out;
}
