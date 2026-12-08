// Knowledge tests: reading a small website, notes, search, refresh, delete, and refusing private addresses.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 20000 + Math.floor(Math.random() * 20000), SITE_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`, SITE = `http://127.0.0.1:${SITE_PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'cue-kn-'));
let proc, site, price = '2,500';
const page = (title, body, links = '') => `<!doctype html><html><head><title>${title}</title><meta name="description" content="${title} at Ponya Care."><script>var x="ignore me"</script><style>.a{}</style></head><body><nav><a href="/">Home</a><a href="/services">Services</a><a href="/contact">Contact</a></nav><main>${body}${links}</main><footer>Ponya Care &amp; Health</footer></body></html>`;

before(async () => {
  site = http.createServer((req, res) => {
    const pages = {
      '/': page('Ponya Care Health', '<h1>Mental health care that listens</h1><p>We offer online therapy with licensed counsellors across Kenya.</p>', '<a href="/services">Our services</a> <a href="/contact#x">Contact</a> <a href="https://elsewhere.example/">Other site</a> <a href="/brochure.pdf">PDF</a>'),
      '/services': page('Services', `<h2>Individual therapy</h2><p>One-to-one sessions cost KES ${price} and last 50 minutes.</p><ul><li>Anxiety and depression</li><li>Grief counselling</li></ul>`),
      '/contact': page('Contact', '<p>In a crisis, call our helpline on 0800 720 000, free and open 24 hours.</p>'),
    };
    if (req.url === '/guide.pdf') { res.writeHead(200, { 'content-type': 'application/pdf' }); return res.end(readFileSync(path.join(ROOT, 'test/fixtures/guide.pdf'))); }
    if (req.url === '/old') { res.writeHead(301, { location: '/services' }); return res.end(); }
    const html = pages[req.url.split('?')[0]];
    if (!html) { res.writeHead(404); return res.end('nope'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
  }).listen(SITE_PORT);
  proc = spawn(process.execPath, ['--no-warnings', 'server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), CUE_DATA: dataDir, ANTHROPIC_API_KEY: '', CUE_KNOW_ALLOW_PRIVATE: process.env.KN_PRIVATE ?? '1' }, stdio: 'pipe' });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/healthz')).ok) return; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('server did not start');
});
after(() => { proc?.kill(); site?.close(); rmSync(dataDir, { recursive: true, force: true }); });

function client() {
  let cookie = '';
  return async (p, body, method) => {
    const raw = Buffer.isBuffer(body);
    const r = await fetch(BASE + p, { method: method || (body === undefined ? 'GET' : 'POST'), headers: { cookie, 'content-type': raw ? 'application/pdf' : 'application/json', origin: BASE }, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: r.status, body: await r.json().catch(() => null) };
  };
}

test('knowledge: websites, notes, search, refresh, delete, privacy', async () => {
  const a = client(), b = client();
  assert.equal((await a('/api/knowledge')).status, 401);
  await a('/api/signup', { name: 'Amina', email: 'kn-a@example.com', password: 'correct horse' });
  await b('/api/signup', { name: 'Baraka', email: 'kn-b@example.com', password: 'correct horse' });

  const w = await a('/api/knowledge/web', { url: SITE + '/', crawl: true });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.equal(w.body.kind, 'web'); assert.equal(w.body.pages, 3, 'home, services, contact; not the other site or the PDF');

  const one = await a('/api/knowledge/web', { url: SITE + '/old', crawl: false });
  assert.equal(one.status, 200); assert.equal(one.body.pages, 1, 'follows the redirect, reads one page');

  const n = await a('/api/knowledge/text', { title: 'How to answer', text: 'Always mention that the first consultation is free.' });
  assert.equal(n.status, 200); assert.equal(n.body.kind, 'note');

  const list = await a('/api/knowledge');
  assert.equal(list.body.items.length, 3);

  let s = await a('/api/knowledge/search', { q: 'How much does a therapy session cost?' });
  const txt = s.body.passages.map((p) => p.text).join('\n');
  assert.match(txt, /KES 2,500/);
  assert.doesNotMatch(txt, /ignore me/, 'scripts are not read');
  assert.ok(!/Home\s*Services\s*Contact/.test(txt), 'menus are not read');
  s = await a('/api/knowledge/search', { q: 'I am in crisis who can I call' });
  assert.match(s.body.passages.map((p) => p.text).join('\n'), /0800 720 000/);

  // Others never see your knowledge.
  assert.equal((await b('/api/knowledge')).body.items.length, 0);
  assert.equal((await b('/api/knowledge/search', { q: 'therapy cost' })).body.passages.length, 0);
  assert.equal((await b(`/api/knowledge/${w.body.id}`, undefined, 'DELETE')).status, 404);

  // Refresh picks up changes on the site.
  price = '3,000';
  const r = await a(`/api/knowledge/${w.body.id}/refresh`, {});
  assert.equal(r.status, 200);
  s = await a('/api/knowledge/search', { q: 'therapy session cost' });
  assert.match(s.body.passages.map((p) => p.text).join('\n'), /KES 3,000/);

  assert.equal((await a(`/api/knowledge/${n.body.id}`, undefined, 'DELETE')).status, 200);
  assert.equal((await a('/api/knowledge')).body.items.length, 2);

  const bad = await a('/api/knowledge/web', { url: SITE + '/missing' });
  assert.equal(bad.status, 422); assert.match(bad.body.error, /404/);
});

test('topics: one per organisation, answers only use the chosen one plus general', async () => {
  const a = client();
  await a('/api/signup', { name: 'Topic', email: 'kn-t@example.com', password: 'correct horse' });
  const ponya = (await a('/api/knowledge/topics', { name: 'Ponya Care', brief: 'Mental health clinic. Be warm.' })).body;
  const kuwa = (await a('/api/knowledge/topics', { name: 'Kuwamatics', brief: 'Fleet tracking company.' })).body;
  assert.ok(ponya.id && kuwa.id);
  await a('/api/knowledge/text', { title: 'Ponya prices', text: 'A therapy session costs KES 2,500.', topic: ponya.id });
  await a('/api/knowledge/text', { title: 'Kuwa prices', text: 'A tracker subscription costs KES 1,200 a month.', topic: kuwa.id });
  const gen = (await a('/api/knowledge/text', { title: 'Me', text: 'My name is Amina and I speak Kiswahili and English.' })).body;
  const txt = async (topic, qq) => (await a('/api/knowledge/search', { q: qq, topic })).body;
  let r = await txt(ponya.id, 'how much does it cost');
  assert.match(r.passages.map((x) => x.text).join(), /2,500/); assert.doesNotMatch(r.passages.map((x) => x.text).join(), /1,200/);
  assert.equal(r.topic.brief, 'Mental health clinic. Be warm.');
  r = await txt(kuwa.id, 'how much does it cost');
  assert.match(r.passages.map((x) => x.text).join(), /1,200/); assert.doesNotMatch(r.passages.map((x) => x.text).join(), /2,500/);
  assert.match((await txt(kuwa.id, 'what languages do you speak')).passages.map((x) => x.text).join(), /Kiswahili/, 'general knowledge is shared by all topics');
  // Move, rename, delete (sources become general, not lost).
  assert.equal((await a(`/api/knowledge/${gen.id}/topic`, { topic: ponya.id })).body.topic, ponya.id);
  assert.equal((await a(`/api/knowledge/topics/${kuwa.id}`, { name: 'Kuwamatics Ltd' })).body.name, 'Kuwamatics Ltd');
  assert.equal((await a(`/api/knowledge/topics/${kuwa.id}`, undefined, 'DELETE')).status, 200);
  const list = (await a('/api/knowledge')).body;
  assert.equal(list.topics.length, 1); assert.equal(list.items.find((i) => i.title === 'Kuwa prices').topic, '');
  assert.equal((await a('/api/knowledge/text', { title: 'x', text: 'gone topic', topic: kuwa.id })).status, 400);
});


test('PDFs: read from a link and from an upload; evidence flag on topics', async () => {
  const a = client();
  await a('/api/signup', { name: 'Pdf', email: 'kn-p@example.com', password: 'correct horse' });
  const w = await a('/api/knowledge/web', { url: SITE + '/guide.pdf' });
  assert.equal(w.status, 200, JSON.stringify(w.body)); assert.equal(w.body.title, 'guide');
  let s = await a('/api/knowledge/search', { q: 'first-line treatment for depression' });
  assert.match(s.body.passages.map((x) => x.text).join(), /behavioural activation/);
  const up = await a('/api/knowledge/pdf?title=Uploaded%20guide', readFileSync(path.join(ROOT, 'test/fixtures/guide.pdf')));
  assert.equal(up.status, 200, JSON.stringify(up.body)); assert.equal(up.body.kind, 'file'); assert.equal(up.body.title, 'Uploaded guide');
  assert.equal((await a('/api/knowledge/pdf?title=bad', Buffer.from('not a pdf at all'))).status, 422);
  const t = (await a('/api/knowledge/topics', { name: 'Clinic' })).body;
  assert.equal(t.evidence, 0);
  assert.equal((await a(`/api/knowledge/topics/${t.id}`, { evidence: true })).body.evidence, 1);
  assert.equal((await a('/api/knowledge')).body.topics[0].evidence, 1);
});
