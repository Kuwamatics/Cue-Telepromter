// Research tests against a stand-in for Europe PMC.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 20000 + Math.floor(Math.random() * 20000), EP = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'cue-rs-'));
let proc, ep, fda; const seen = [], fdaSeen = [];
const rec = (o) => ({ id: '1', source: 'MED', pmid: '36000001', doi: '10.1056/NEJMoa000001', title: 'Esketamine versus quetiapine for treatment-resistant depression.', authorString: 'Reif A, et al.', pubYear: '2023', citedByCount: 210, isOpenAccess: 'N', journalInfo: { journal: { title: 'The New England journal of medicine', isoabbreviation: 'N Engl J Med' } }, pubTypeList: { pubType: ['Randomized Controlled Trial', 'Journal Article'] }, abstractText: '<h4>Background</h4>Esketamine nasal spray improved remission at week 8 compared with quetiapine.', ...o });

before(async () => {
  ep = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const q = u.searchParams.get('query'); seen.push(q);
    const items = /nothing/.test(q) ? [] : [rec({})];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ hitCount: items.length, resultList: { result: items } }));
  }).listen(EP);
  fda = http.createServer((req, res) => {
    fdaSeen.push(decodeURIComponent(req.url));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ results: /zyprexa/.test(decodeURIComponent(req.url)) ? [{ set_id: 'abc-123', effective_time: '20261124', openfda: { generic_name: ['OLANZAPINE'], brand_name: ['ZYPREXA'] },
      clinical_pharmacology: ['Olanzapine is metabolized by direct glucuronidation and CYP1A2. Olanzapine clearance is approximately 40% higher in smokers than in nonsmokers. Something unrelated about tablets.'],
      dosage_and_administration: ['The recommended starting dose is 5 to 10 mg once daily.'] }] : [] }));
  }).listen(EP + 1);
  proc = spawn(process.execPath, ['--no-warnings', 'server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), CUE_DATA: dataDir, ANTHROPIC_API_KEY: '', CUE_EPMC_URL: `http://127.0.0.1:${EP}`, CUE_OPENFDA_URL: `http://127.0.0.1:${EP + 1}` }, stdio: 'pipe' });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/healthz')).ok) return; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('server did not start');
});
after(() => { proc?.kill(); ep?.close(); fda?.close(); rmSync(dataDir, { recursive: true, force: true }); });

test('research: search with journal, type and years; live brief; add a paper to knowledge', async () => {
  let cookie = '';
  const call = async (p, body) => { const r = await fetch(BASE + p, { method: body ? 'POST' : 'GET', headers: { cookie, 'content-type': 'application/json', origin: BASE }, body: body ? JSON.stringify(body) : undefined }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; return { status: r.status, body: await r.json() }; };
  assert.equal((await call('/api/research?q=x')).status, 401);
  await call('/api/signup', { name: 'R', email: 'rs@example.com', password: 'correct horse' });
  const r = await call('/api/research?q=esketamine%20depression&journal=nejm&type=trials&years=5');
  assert.equal(r.status, 200);
  const q = seen.at(-1);
  assert.match(q, /\(esketamine depression\)/); assert.match(q, /ISSN:"0028-4793"/); assert.match(q, /Randomized Controlled Trial/); assert.match(q, /PUB_YEAR:\[\d{4} TO \d{4}\]/); assert.match(q, /HAS_ABSTRACT:y/);
  const it = r.body.items[0];
  assert.equal(it.journal, 'N Engl J Med'); assert.equal(it.year, '2023'); assert.deepEqual(it.types, ['Randomized Controlled Trial']);
  assert.equal(it.url, 'https://pubmed.ncbi.nlm.nih.gov/36000001/'); assert.doesNotMatch(it.abstract, /<h4>/);
  const b = await call('/api/research/brief', { q: 'Is esketamine good for treatment resistant depression?' });
  assert.match(b.body.passages[0].source, /N Engl J Med \(2023\), Randomized Controlled Trial: Esketamine/);
  assert.equal((await call('/api/research/brief', { q: 'nothing nothing nothing nothing' })).body.passages.length, 0);
  const lab = (await call('/api/research/brief', { q: 'why does smoking affect zyprexa efficacy' })).body.passages[0];
  assert.equal(lab.kind, 'label'); assert.match(lab.source, /FDA drug label: olanzapine \(ZYPREXA\), DailyMed, updated 2026-11-24/);
  assert.equal(lab.url, 'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=abc-123');
  assert.match(lab.text, /40% higher in smokers/); assert.doesNotMatch(lab.text, /unrelated about tablets/);
  const add = await call('/api/knowledge/text', { title: it.title, text: it.abstract, kind: 'paper', source: it.url });
  assert.equal(add.body.kind, 'paper'); assert.equal(add.body.source, it.url);
  const s = await call('/api/knowledge/search', { q: 'esketamine remission' });
  assert.equal(s.body.passages[0].url, it.url);
});
