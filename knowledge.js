// Knowledge: each person can teach SomaPrompt with websites, notes and files. Text is split into
// passages and indexed with SQLite full-text search; when answering, the most relevant passages
// are looked up and given to the assistant.
import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_SOURCES = 300;
const MAX_CHARS_USER = 12_000_000;
const MAX_CHARS_SOURCE = 1_500_000;
const MAX_PAGES = 25;
const PAGE_BYTES = 3_000_000;
const PDF_BYTES = 30_000_000;
const ALLOW_PRIVATE = process.env.CUE_KNOW_ALLOW_PRIVATE === '1'; // tests only

export function knowledge(db, rid) {
  db.exec(`
CREATE TABLE IF NOT EXISTS knowledge(id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, title TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', crawl INTEGER NOT NULL DEFAULT 0,
  pages INTEGER NOT NULL DEFAULT 1, chars INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS knowledge_owner ON knowledge(owner);
CREATE TABLE IF NOT EXISTS ktopics(id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, brief TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, updated INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ktopics_owner ON ktopics(owner);
CREATE VIRTUAL TABLE IF NOT EXISTS kchunks USING fts5(text, title, url UNINDEXED, kid UNINDEXED, owner UNINDEXED, tokenize='unicode61 remove_diacritics 2');
`);
  // Sources belong to a topic (an organisation or subject), or to none: general knowledge used for every topic.
  if (!db.prepare('PRAGMA table_info(ktopics)').all().some((c) => c.name === 'evidence')) db.exec('ALTER TABLE ktopics ADD COLUMN evidence INTEGER NOT NULL DEFAULT 0');
  if (!db.prepare('PRAGMA table_info(knowledge)').all().some((c) => c.name === 'topic')) db.exec("ALTER TABLE knowledge ADD COLUMN topic TEXT NOT NULL DEFAULT ''");
  const q = {
    list: db.prepare('SELECT id, kind, title, source, crawl, pages, chars, created, updated, topic FROM knowledge WHERE owner = ? ORDER BY created DESC'),
    get: db.prepare('SELECT * FROM knowledge WHERE id = ? AND owner = ?'),
    count: db.prepare('SELECT COUNT(*) n, COALESCE(SUM(chars), 0) c FROM knowledge WHERE owner = ?'),
    ins: db.prepare('INSERT INTO knowledge(id, owner, kind, title, source, crawl, pages, chars, created, updated, topic) VALUES(?,?,?,?,?,?,?,?,?,?,?)'),
    upd: db.prepare('UPDATE knowledge SET title = ?, pages = ?, chars = ?, updated = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM knowledge WHERE id = ? AND owner = ?'),
    delChunks: db.prepare('DELETE FROM kchunks WHERE kid = ?'),
    delOwnerChunks: db.prepare('DELETE FROM kchunks WHERE owner = ? AND kid NOT IN (SELECT id FROM knowledge WHERE owner = ?)'),
    chunk: db.prepare('INSERT INTO kchunks(text, title, url, kid, owner) VALUES(?,?,?,?,?)'),
    search: db.prepare("SELECT text, title, url, kid, bm25(kchunks, 1.0, 2.0) s FROM kchunks WHERE kchunks MATCH ? AND owner = ? AND kid IN (SELECT id FROM knowledge WHERE owner = ? AND (topic = '' OR topic = ? OR ? = '*')) ORDER BY s LIMIT 12"),
    all: db.prepare("SELECT text, title, url, kid FROM kchunks WHERE owner = ? AND kid IN (SELECT id FROM knowledge WHERE owner = ? AND (topic = '' OR topic = ? OR ? = '*')) LIMIT 40"),
    scopeChars: db.prepare("SELECT COALESCE(SUM(chars), 0) c FROM knowledge WHERE owner = ? AND (topic = '' OR topic = ? OR ? = '*')"),
    topics: db.prepare('SELECT id, name, brief, evidence, created, updated FROM ktopics WHERE owner = ? ORDER BY name COLLATE NOCASE'),
    topic: db.prepare('SELECT * FROM ktopics WHERE id = ? AND owner = ?'),
    topicIns: db.prepare('INSERT INTO ktopics(id, owner, name, brief, created, updated) VALUES(?,?,?,?,?,?)'),
    topicUpd: db.prepare('UPDATE ktopics SET name = ?, brief = ?, evidence = ?, updated = ? WHERE id = ? AND owner = ?'),
    topicDel: db.prepare('DELETE FROM ktopics WHERE id = ? AND owner = ?'),
    topicCount: db.prepare('SELECT COUNT(*) n FROM ktopics WHERE owner = ?'),
    unassign: db.prepare("UPDATE knowledge SET topic = '' WHERE topic = ? AND owner = ?"),
    move: db.prepare('UPDATE knowledge SET topic = ? WHERE id = ? AND owner = ?'),
  };

  function store(id, pages) {
    q.delChunks.run(id);
    let chars = 0;
    for (const pg of pages) for (const c of chunks(pg.text)) { q.chunk.run(c, pg.title || '', pg.url || '', id, pg.owner); chars += c.length; }
    return chars;
  }
  function room(u, extra) {
    const { n, c } = q.count.get(u.id);
    if (n >= MAX_SOURCES) return `You can keep up to ${MAX_SOURCES} sources. Delete some first.`;
    if (c + extra > MAX_CHARS_USER) return 'That would go over your knowledge limit (about 3 million characters). Delete something first.';
    return '';
  }
  const out = (r) => ({ id: r.id, kind: r.kind, title: r.title, source: r.source, crawl: !!r.crawl, pages: r.pages, chars: r.chars, created: r.created, updated: r.updated, topic: r.topic || '' });
  const topicOf = (u, t) => { t = String(t || ''); if (!t) return ''; if (!q.topic.get(t, u.id)) throw httpErr(400, 'That topic no longer exists. Pick another.'); return t; };

  async function addWeb(u, raw, crawl, existing, topic = '') {
    let start;
    try { start = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch { throw httpErr(400, 'That does not look like a web address.'); }
    if (!/^https?:$/.test(start.protocol)) throw httpErr(400, 'Only http and https addresses can be read.');
    start.hash = '';
    const got = await crawlSite(start, crawl ? MAX_PAGES : 1);
    if (!got.pages.length) throw httpErr(422, got.error || 'No readable text was found on that page.');
    let total = 0; const pages = [];
    for (const p of got.pages) { if (total >= MAX_CHARS_SOURCE) break; const t = p.text.slice(0, MAX_CHARS_SOURCE - total); total += t.length; pages.push({ ...p, text: t, owner: u.id }); }
    const title = got.pages[0].site || got.pages[0].title || start.hostname;
    const now = Date.now();
    if (existing) {
      const chars = store(existing.id, pages);
      q.upd.run(title, pages.length, chars, now, existing.id);
      return out(q.get.get(existing.id, u.id));
    }
    const msg = room(u, total); if (msg) throw httpErr(413, msg);
    const id = rid(12);
    db.exec('BEGIN');
    try { q.ins.run(id, u.id, 'web', title.slice(0, 160), start.href, crawl ? 1 : 0, pages.length, 0, now, now, topic); const chars = store(id, pages); q.upd.run(title.slice(0, 160), pages.length, chars, now, id); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw e; }
    return { ...out(q.get.get(id, u.id)), failed: got.failed };
  }

  function addText(u, title, text, kind, topic = '', source = '') {
    text = String(text || '').replace(/\r\n?/g, '\n').trim();
    title = String(title || '').trim().slice(0, 160) || text.split('\n')[0].slice(0, 60) || 'Notes';
    if (text.length < 2) throw httpErr(400, 'Add some text first.');
    if (text.length > MAX_CHARS_SOURCE) throw httpErr(413, `That is too long for one source (over ${MAX_CHARS_SOURCE.toLocaleString('en')} characters). Split it into parts.`);
    const msg = room(u, text.length); if (msg) throw httpErr(413, msg);
    const id = rid(12), now = Date.now();
    db.exec('BEGIN');
    try { q.ins.run(id, u.id, ['file', 'paper'].includes(kind) ? kind : 'note', title, /^https?:\/\//.test(source) ? String(source).slice(0, 500) : '', 0, 1, 0, now, now, topic); const chars = store(id, [{ title, url: /^https?:\/\//.test(source) ? String(source).slice(0, 500) : '', text, owner: u.id }]); q.upd.run(title, 1, chars, now, id); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw e; }
    return out(q.get.get(id, u.id));
  }

  function search(u, text, budget = 6000, topic = '*') {
    const words = [...new Set(String(text || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[\p{L}\p{N}]{3,}/gu) || [])].filter((w) => !STOP.has(w)).slice(0, 24);
    let rows = [];
    if (words.length) { try { rows = q.search.all(words.map((w) => `"${w}"*`).join(' OR '), u.id, u.id, topic, topic); } catch { rows = []; } }
    // Very small knowledge bases: send everything, so short notes are never missed.
    const { c } = q.scopeChars.get(u.id, topic, topic);
    if (c && c <= budget && rows.length < 3) rows = q.all.all(u.id, u.id, topic, topic);
    const titles = new Map(q.list.all(u.id).map((r) => [r.id, r.title]));
    const res = []; let used = 0; const seen = new Set();
    for (const r of rows) {
      if (seen.has(r.text) || used + r.text.length > budget) continue;
      seen.add(r.text); used += r.text.length;
      res.push({ source: titles.get(r.kid) || '', title: r.title, url: r.url, text: r.text });
      if (res.length >= 8) break;
    }
    return res;
  }

  return async function handle(req, res, url, u, { send, readJson, allow }) {
    const p = url.pathname;
    try {
      if (p === '/api/knowledge' && req.method === 'GET') { const { n, c } = q.count.get(u.id); return send(res, 200, { items: q.list.all(u.id).map(out), topics: q.topics.all(u.id), count: n, chars: c, limit: MAX_CHARS_USER }); }
      if (p === '/api/knowledge/topics' && req.method === 'POST') {
        const b = await readJson(req); const name = String(b.name || '').trim().slice(0, 80);
        if (!name) return send(res, 400, { error: 'Give the topic a name.' });
        if (q.topicCount.get(u.id).n >= 100) return send(res, 413, { error: 'You can have up to 100 topics.' });
        const id = rid(10), now = Date.now(); q.topicIns.run(id, u.id, name, String(b.brief || '').slice(0, 8000), now, now);
        return send(res, 200, q.topic.get(id, u.id));
      }
      const tm = p.match(/^\/api\/knowledge\/topics\/([\w-]{6,40})$/);
      if (tm) {
        const t = q.topic.get(tm[1], u.id); if (!t) return send(res, 404, { error: 'Not found.' });
        if (req.method === 'POST') { const b = await readJson(req); const name = b.name === undefined ? t.name : String(b.name).trim().slice(0, 80) || t.name; q.topicUpd.run(name, b.brief === undefined ? t.brief : String(b.brief).slice(0, 8000), b.evidence === undefined ? t.evidence : b.evidence ? 1 : 0, Date.now(), t.id, u.id); return send(res, 200, q.topic.get(t.id, u.id)); }
        if (req.method === 'DELETE') { q.unassign.run(t.id, u.id); q.topicDel.run(t.id, u.id); return send(res, 200, { ok: true }); }
      }
      if (p === '/api/knowledge/web' && req.method === 'POST') {
        if (!allow('kweb:' + u.id, 120, 3600e3)) return send(res, 429, { error: 'Too many websites added in the last hour. Try again later.' });
        const b = await readJson(req);
        return send(res, 200, await addWeb(u, String(b.url || '').trim(), !!b.crawl, null, topicOf(u, b.topic)));
      }
      if (p === '/api/knowledge/pdf' && req.method === 'POST') {
        let size = 0; const parts = [];
        for await (const c of req) { size += c.length; if (size > PDF_BYTES) return send(res, 413, { error: 'That PDF is larger than 30 MB.' }); parts.push(c); }
        const text = await pdfText(Buffer.concat(parts));
        if (text.length < 20) return send(res, 422, { error: 'No text could be read from that PDF. It may be a scan; save it as text or Word first.' });
        return send(res, 200, addText(u, url.searchParams.get('title') || 'PDF', text.slice(0, MAX_CHARS_SOURCE), 'file', topicOf(u, url.searchParams.get('topic'))));
      }
      if (p === '/api/knowledge/text' && req.method === 'POST') { const b = await readJson(req, 2 << 20); return send(res, 200, addText(u, b.title, b.text, b.kind, topicOf(u, b.topic), b.source)); }
      if (p === '/api/knowledge/search' && req.method === 'POST') {
        if (!allow('ks:' + u.id, 1200, 3600e3)) return send(res, 429, { error: 'rate_limited' });
        const b = await readJson(req);
        const topic = b.topic === undefined || b.topic === '*' ? '*' : String(b.topic || '');
        const t = topic && topic !== '*' ? q.topic.get(topic, u.id) : null;
        return send(res, 200, { passages: search(u, String(b.q || '').slice(0, 4000), Math.min(+b.budget || 6000, 12000), topic), topic: t ? { id: t.id, name: t.name, brief: t.brief } : null });
      }
      const m = p.match(/^\/api\/knowledge\/([\w-]{6,40})(\/refresh|\/topic)?$/);
      if (m) {
        const r = q.get.get(m[1], u.id);
        if (!r) return send(res, 404, { error: 'Not found.' });
        if (m[2] === '/topic' && req.method === 'POST') { const b = await readJson(req); q.move.run(topicOf(u, b.topic), r.id, u.id); return send(res, 200, out(q.get.get(r.id, u.id))); }
        if (m[2] && req.method === 'POST') {
          if (r.kind !== 'web') return send(res, 400, { error: 'Only websites can be refreshed.' });
          if (!allow('kweb:' + u.id, 120, 3600e3)) return send(res, 429, { error: 'Too many refreshes in the last hour. Try again later.' });
          return send(res, 200, await addWeb(u, r.source, !!r.crawl, r));
        }
        if (!m[2] && req.method === 'DELETE') { q.delChunks.run(r.id); q.del.run(r.id, u.id); return send(res, 200, { ok: true }); }
      }
      return send(res, 404, { error: 'Not found.' });
    } catch (e) {
      return send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong: ' + e.message });
    }
  };
}

// Text of a PDF, page by page. Scanned PDFs have no text and come back nearly empty.
export async function pdfText(buf) {
  const { getDocumentProxy, extractText } = await import('unpdf');
  let doc;
  try { doc = await getDocumentProxy(new Uint8Array(buf)); } catch { throw httpErr(422, 'That file could not be opened as a PDF.'); }
  const { text } = await extractText(doc, { mergePages: false });
  return (Array.isArray(text) ? text : [text]).map((t, i) => (t || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() ? `Page ${i + 1}\n${t.replace(/[ \t]+/g, ' ').trim()}` : '').filter(Boolean).join('\n\n');
}

function httpErr(status, message) { return Object.assign(new Error(message), { status }); }

/* ---------- reading websites ---------- */
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}
async function safeHost(host) {
  if (ALLOW_PRIVATE) return true;
  const h = host.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(h)) return false;
  const addrs = net.isIP(h) ? [{ address: h }] : await dns.lookup(h, { all: true }).catch(() => []);
  return addrs.length > 0 && addrs.every((a) => !privateIp(a.address));
}
async function fetchPage(u0) {
  let u = new URL(u0);
  for (let hop = 0; hop < 5; hop++) {
    if (!/^https?:$/.test(u.protocol)) throw new Error('unsupported link');
    if (!(await safeHost(u.hostname))) throw new Error('that address is not on the public internet');
    const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'SomaPromptBot/1.0 (+teleprompter knowledge reader)', accept: 'text/html,text/plain;q=0.9,*/*;q=0.1' } });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { u = new URL(r.headers.get('location'), u); continue; }
    if (!r.ok) throw new Error(`the site answered ${r.status}`);
    const type = r.headers.get('content-type') || '';
    const pdf = /application\/pdf/.test(type) || (/octet-stream/.test(type) && /\.pdf$/i.test(u.pathname));
    if (!pdf && !/text\/html|text\/plain|application\/xhtml/.test(type)) { r.body?.cancel().catch(() => {}); throw new Error('not a web page'); }
    const limit = pdf ? PDF_BYTES : PAGE_BYTES;
    const reader = r.body.getReader(); const parts = []; let n = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.length; parts.push(value); if (n > limit) { reader.cancel().catch(() => {}); if (pdf) throw new Error('the PDF is larger than 30 MB'); break; } }
    if (pdf) return { url: u, pdf: await pdfText(Buffer.concat(parts)) };
    return { url: u, html: Buffer.concat(parts).toString('utf8'), plain: /text\/plain/.test(type) };
  }
  throw new Error('too many redirects');
}
const sameSite = (a, b) => a.hostname.replace(/^www\./, '') === b.hostname.replace(/^www\./, '');
const SKIP = /\.(pdf|jpe?g|png|gif|webp|svg|ico|mp4|mp3|webm|zip|docx?|xlsx?|pptx?|css|js|json|xml|rss)$/i;
async function crawlSite(start, max) {
  const queue = [start.href], seen = new Set([norm(start)]), pages = []; let failed = 0, error = '';
  const deadline = Date.now() + 60000;
  while (queue.length && pages.length < max && Date.now() < deadline) {
    const batch = queue.splice(0, 4);
    await Promise.all(batch.map(async (href) => {
      try {
        const got = await fetchPage(href);
        const page = got.pdf !== undefined ? { title: decodeURIComponent(got.url.pathname.split('/').pop() || 'PDF').replace(/\.pdf$/i, ''), text: got.pdf, links: [] } : got.plain ? { title: got.url.pathname, text: got.html.slice(0, 200000), links: [] } : readHtml(got.html, got.url);
        if (page.text.length >= 40 && pages.length < max) pages.push({ url: got.url.href, title: page.title, site: page.site, text: page.text });
        for (const l of page.links) {
          let v; try { v = new URL(l, got.url); } catch { continue; }
          v.hash = '';
          if (!/^https?:$/.test(v.protocol) || !sameSite(v, start) || SKIP.test(v.pathname)) continue;
          const k = norm(v); if (seen.has(k) || seen.size > 400) continue;
          seen.add(k); queue.push(v.href);
        }
      } catch (e) { failed++; if (!error) error = `Could not read ${href}: ${e.cause?.code === 'ENOTFOUND' ? 'that website was not found' : e.name === 'TimeoutError' ? 'it took too long to answer' : e.message}.`; }
    }));
  }
  return { pages, failed, error };
}
const norm = (u) => (u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '') + u.search).toLowerCase();

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', copy: '©', reg: '®' };
const decode = (s) => s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) => e[0] === '#' ? (() => { try { return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)); } catch { return m; } })() : ENT[e.toLowerCase()] ?? m);
export function readHtml(html, base) {
  const meta = (n) => (html.match(new RegExp(`<meta[^>]+(?:name|property)=["']${n}["'][^>]*content=["']([^"']*)["']`, 'i')) || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${n}["']`, 'i')) || [])[1];
  const title = decode(((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || meta('og:title') || '').replace(/\s+/g, ' ').trim()).slice(0, 160);
  const site = decode(meta('og:site_name') || '').trim().slice(0, 80);
  const desc = decode(meta('description') || meta('og:description') || '').trim();
  const links = [...html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#][^"']*)["']/gi)].map((m) => decode(m[1]));
  let body = html.replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|form|select)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|header)\b[\s\S]*?<\/\1>/gi, ' ');
  body = body.replace(/<(br|hr)\b[^>]*>/gi, '\n').replace(/<\/(p|div|section|article|li|h[1-6]|tr|table|ul|ol|blockquote|footer|main|dd|dt)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n• ').replace(/<h[1-6]\b[^>]*>/gi, '\n\n').replace(/<\/t[dh]>/gi, ' | ').replace(/<[^>]+>/g, ' ');
  let text = decode(body).replace(/[ \t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n');
  // Drop lines repeated many times on a page (menus, cookie banners).
  const lines = text.split('\n'), freq = new Map();
  for (const l of lines) if (l.trim()) freq.set(l.trim(), (freq.get(l.trim()) || 0) + 1);
  text = lines.filter((l) => !l.trim() || freq.get(l.trim()) < 4 || l.trim().length > 80).join('\n').trim();
  if (desc && !text.includes(desc)) text = desc + '\n\n' + text;
  return { title: title || (base ? base.pathname : ''), site, text, links };
}

/* ---------- passages ---------- */
function chunks(text, size = 900) {
  const paras = String(text).split(/\n\s*\n/).map((p) => p.replace(/\s+\n/g, '\n').trim()).filter(Boolean);
  const out = []; let cur = '';
  for (let p of paras) {
    while (p.length > size * 1.5) { const cut = p.lastIndexOf('. ', size) > size / 2 ? p.lastIndexOf('. ', size) + 1 : size; if (cur) { out.push(cur); cur = ''; } out.push(p.slice(0, cut).trim()); p = p.slice(cut).trim(); }
    if (cur && cur.length + p.length + 2 > size) { out.push(cur); cur = ''; }
    cur = cur ? cur + '\n\n' + p : p;
  }
  if (cur) out.push(cur);
  return out.filter((c) => c.length >= 3);
}

const STOP = new Set(('the and for are but not you your yours with this that these those from have has had was were will would could should can our ours their they them what when where which who whom why how about into over under than then there here been being also just only very much more most some any all each other such own same too out off again once does did doing done its it\'s his her hers him she he i\'m we\'re you\'re let me my mine tell say said like know think really well yes okay please thank thanks one two get got make made way want need use used many lot lots'
  + ' na ya wa za kwa ni la cha vya kama hii hiyo huo ile yake yako yangu sisi wewe mimi nini gani je').split(/\s+/));
