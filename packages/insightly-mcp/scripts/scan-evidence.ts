// Scans transcript files for any fixture review text (6-word runs), reviewer names or review ids.
// Usage: node --import tsx scripts/scan-evidence.ts <files...>
import { readFileSync } from 'node:fs';
import { sensitiveStrings } from '../test/helpers.js';

const norm = (s: string) => s.toLowerCase().replace(/\\n/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const { texts, ids } = sensitiveStrings();
let bad = 0;
for (const f of process.argv.slice(2)) {
  const n = ` ${norm(readFileSync(f, 'utf8'))} `;
  const hits: string[] = [];
  for (const t of texts) {
    const w = norm(t).split(' ');
    for (let i = 0; i + 6 <= w.length; i++) if (n.includes(` ${w.slice(i, i + 6).join(' ')} `)) { hits.push(`text:${w.slice(i, i + 6).join(' ')}`); break; }
  }
  for (const id of ids) if (n.includes(` ${norm(id)} `)) hits.push(`id:${id}`);
  console.log(`${hits.length ? 'LEAK' : 'clean'}  ${f}${hits.length ? '  ' + [...new Set(hits)].slice(0, 5).join(' | ') : ''}`);
  bad += hits.length;
}
process.exit(bad ? 1 : 0);
