import { readFileSync } from 'node:fs';
import { isTextOnlySearch, ragAllowed, findRagCitations } from '../utils/searchMode.js';

const spy = (result = { citations: [{ shareLink: 'https://x/shared-app-report/' + 'a'.repeat(32) }] }) => {
  const f = async (...args) => { f.calls.push(args); return result; };
  f.calls = [];
  return f;
};

describe('searchMode (db-analyses RAG switch)', () => {
  it('only an explicit "text" is text-only', () => {
    expect(isTextOnlySearch('text')).to.equal(true);
    expect(isTextOnlySearch(' TEXT ')).to.equal(true);
    expect(isTextOnlySearch(['text', 'rag'])).to.equal(true);
    for (const v of [undefined, '', 'auto', 'rag', 'semantic', 'texty', 1, null]) expect(isTextOnlySearch(v)).to.equal(false);
  });

  it('default behaviour for the website is unchanged: RAG runs iff ENABLE_RAG=true', async () => {
    const rag = spy();
    expect(ragAllowed({ env: { ENABLE_RAG: 'true' } })).to.equal(true);
    expect(ragAllowed({ env: { ENABLE_RAG: 'false' } })).to.equal(false);
    expect(ragAllowed({ env: {} })).to.equal(false);
    const c = await findRagCitations({ search: 'tinder', env: { ENABLE_RAG: 'true' }, ragSearch: rag });
    expect(rag.calls).to.have.length(1);
    expect(c).to.have.length(1);
    expect(await findRagCitations({ search: 'tinder', env: {}, ragSearch: rag })).to.equal(null);
    expect(rag.calls).to.have.length(1);
  });

  it('searchMode=text never invokes the embedding path, even with ENABLE_RAG=true', async () => {
    const rag = spy();
    for (const mode of ['text', 'TEXT', ['text']]) {
      expect(await findRagCitations({ search: 'tinder', searchMode: mode, env: { ENABLE_RAG: 'true' }, ragSearch: rag })).to.equal(null);
    }
    expect(rag.calls).to.have.length(0);
  });

  it('a RAG path that would throw (embedding API down/billing) is never reached in text mode', async () => {
    const boom = async () => { throw new Error('embedding service must not be called'); };
    expect(await findRagCitations({ search: 'x', searchMode: 'text', env: { ENABLE_RAG: 'true' }, ragSearch: boom })).to.equal(null);
  });

  it('db-analyses handler only reaches the embedding service through findRagCitations(searchMode)', () => {
    const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const start = src.indexOf("app.get('/api/db-analyses'");
    const end = src.indexOf("app.get('/api/cached-comparisons'");
    const handler = src.slice(start, end);
    expect(handler).to.include('findRagCitations({ search, searchMode');
    expect(handler).to.not.match(/embeddingService|ENABLE_RAG/);
    expect(handler.match(/performRagSearch/g)).to.have.length(1);
  });
});
