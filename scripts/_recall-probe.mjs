/**
 * Why does the recall block read as "correct but useless"?
 *
 * Prints, for real prompts from this session, exactly what the hook would
 * inject: the standing block, then the recall block.
 */
import { apply } from '../index.js';
import { readStanding } from '../lib/standing.js';

const storeRoot = 'C:/Users/TGL/.dsh/archived-digest';
const prompts = [
  '工作记忆的记忆召回功能有严重bug，在我使用的会话中，我查看其召唤记忆。得出结论：其召唤的记忆属于正确的废话，与本会话正在进行的东西基本无关。',
  '继续',
  '复查',
  '调整：1、记忆功能改为使用归档提炼器的。2、归档提炼器改名为工作记忆。',
];

const registered = { tools: [], routes: [] };
const fakeCtx = {
  effect(fn) { const dispose = fn(); return dispose ?? (() => {}); },
  get(name) { return name === 'systemPrompt' ? { section: () => {} } : undefined; },
  inject(_n, fn) { fn(fakeCtx); return () => {}; },
  on() { return () => {}; },
  webServer: { register(surface) { registered.routes.push(surface); return () => {}; } },
  tools: { register(tool) { registered.tools.push(tool); return () => {}; } },
};

apply(fakeCtx, { storeDir: storeRoot });
const surface = registered.routes[0];

async function call(path, query = {}) {
  const url = `/api/dsh-archived-digest${path}?${new URLSearchParams(query)}`;
  const res = {
    statusCode: 0, body: '', writableEnded: false, destroyed: false,
    writeHead(code) { res.statusCode = code; },
    end(text) { res.body = text; res.writableEnded = true; },
  };
  const req = {
    method: 'GET',
    url,
    headers: { host: '127.0.0.1:58902', 'sec-fetch-site': 'same-origin' },
    async *[Symbol.asyncIterator]() { /* no body */ },
  };
  await surface.handler(req, res);
  return res.body;
}

const standing = await readStanding(storeRoot, { maxChars: 2400 });
console.log('=== standing block ===');
console.log(standing.text);
console.log(`(shown ${standing.shown}, dropped ${standing.dropped}, ${standing.text.length} chars)`);

for (const prompt of prompts) {
  console.log(`\n=== prompt: ${prompt.slice(0, 30)}… ===`);
  const raw = await call('/recall', { q: prompt });
  let found;
  try { found = JSON.parse(raw); } catch { console.log('non-JSON:', raw.slice(0, 200)); continue; }
  if (found.error) { console.log('error:', found.error); continue; }
  const topics = found.topics ?? found.result?.topics ?? [];
  const facts = found.facts ?? found.result?.facts ?? [];
  const memories = found.memories ?? found.result?.memories ?? [];
  console.log('topics   :', topics.map((t) => `${t.label}(${t.facts?.length ?? 0})`).join(', ') || '—');
  console.log('facts    :', facts.map((f) => String(f.text).slice(0, 44)).join(' | ') || '—');
  console.log('memories :', memories.map((m) => `${String(m.title).slice(0, 26)}`).join(' | ') || '—');
  const block = found.block ?? found.result?.block ?? '';
  console.log('block:', String(block).length, 'chars');
  console.log(String(block).split('\n').slice(0, 22).join('\n'));
}
process.exit(0);
if (false) {
}
