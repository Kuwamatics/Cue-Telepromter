// Published research: searches Europe PMC, which covers all of PubMed (NEJM, The Lancet, JAMA, BMJ,
// Cochrane and thousands more) plus open-access full text. Free, no key needed.
const FDA = (process.env.CUE_OPENFDA_URL || 'https://api.fda.gov').replace(/\/$/, '');
const EPMC = (process.env.CUE_EPMC_URL || 'https://www.ebi.ac.uk/europepmc/webservices/rest').replace(/\/$/, '');

export const JOURNALS = {
  nejm: ['New England Journal of Medicine', '0028-4793', 'N Engl J Med'],
  lancet: ['The Lancet', '0140-6736', 'Lancet'],
  jama: ['JAMA', '0098-7484', 'JAMA'],
  bmj: ['BMJ', '0959-8138', 'BMJ'],
  lancetpsy: ['The Lancet Psychiatry', '2215-0366', 'Lancet Psychiatry'],
  jamapsy: ['JAMA Psychiatry', '2168-622X', 'JAMA Psychiatry'],
  worldpsy: ['World Psychiatry', '1723-8617', 'World Psychiatry'],
  ajp: ['American Journal of Psychiatry', '0002-953X', 'Am J Psychiatry'],
  cochrane: ['Cochrane reviews', '1469-493X', 'Cochrane Database Syst Rev'],
  plosmed: ['PLOS Medicine', '1549-1277', 'PLoS Med'],
};
const TYPES = {
  best: '(PUB_TYPE:"Systematic Review" OR PUB_TYPE:"Meta-Analysis" OR PUB_TYPE:"Practice Guideline" OR PUB_TYPE:"Guideline" OR PUB_TYPE:"Randomized Controlled Trial" OR PUB_TYPE:"Review")',
  reviews: '(PUB_TYPE:"Systematic Review" OR PUB_TYPE:"Meta-Analysis")',
  trials: '(PUB_TYPE:"Randomized Controlled Trial" OR PUB_TYPE:"Clinical Trial")',
  guidelines: '(PUB_TYPE:"Practice Guideline" OR PUB_TYPE:"Guideline")',
  any: '',
};
const STOP = new Set('the and for are but not you your with this that these those from have has had was were will would could should can our their they them what when where which who how about into over than then there here been being also just only very more most some any all each other such does did its his her him she we me my tell say like know think really well okay please thank thanks get got make way want need use lot best good bad new treatment treat help people person'.split(' '));

const cache = new Map();
async function epmc(query, size) {
  const key = size + '|' + query;
  const hit = cache.get(key);
  if (hit && hit.t > Date.now() - 3600e3) return hit.v;
  const u = `${EPMC}/search?format=json&resultType=core&pageSize=${size}&query=${encodeURIComponent(query)}`;
  const r = await fetch(u, { signal: AbortSignal.timeout(12000), headers: { 'user-agent': 'SomaPrompt/1.0 (teleprompter research lookup)' } });
  if (!r.ok) throw Object.assign(new Error(`Europe PMC answered ${r.status}`), { status: 502 });
  const j = await r.json();
  const v = { total: j.hitCount || 0, items: (j.resultList?.result || []).map(item) };
  cache.set(key, { t: Date.now(), v });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return v;
}
const clean = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
function item(r) {
  const types = [].concat(r.pubTypeList?.pubType || []).filter((t) => !/^(journal article|research-article|research support)/i.test(t));
  const journal = r.journalInfo?.journal?.isoabbreviation || r.journalInfo?.journal?.title || r.journalTitle || r.bookOrReportDetails?.publisher || '';
  return {
    id: `${r.source || 'MED'}:${r.id}`, pmid: r.pmid || '', doi: r.doi || '',
    title: clean(r.title).replace(/\.$/, ''), authors: clean(r.authorString).slice(0, 160),
    journal: clean(journal), year: r.pubYear || '', types: types.slice(0, 3), cited: r.citedByCount || 0, oa: r.isOpenAccess === 'Y',
    abstract: clean(r.abstractText).slice(0, 6000),
    url: r.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${r.pmid}/` : r.doi ? `https://doi.org/${r.doi}` : `https://europepmc.org/article/${r.source}/${r.id}`,
  };
}
function build({ q, journal, type = 'best', years = 10, words }) {
  const parts = [words ? words : `(${q})`, 'HAS_ABSTRACT:y'];
  if (TYPES[type]) parts.push(TYPES[type]);
  const j = JOURNALS[journal]; if (j) parts.push(`(ISSN:"${j[1]}" OR JOURNAL:"${j[2]}")`);
  const y = +years; if (y > 0) { const now = new Date().getFullYear(); parts.push(`PUB_YEAR:[${now - y} TO ${now}]`); }
  return parts.join(' AND ');
}
export const cite = (p) => `${p.journal || 'Journal'}${p.year ? ' (' + p.year + ')' : ''}${p.types.length ? ', ' + p.types.join(', ') : ''}: ${p.title}${p.cited ? ` [cited ${p.cited} times]` : ''}`;

/* ---------- FDA drug labels (openFDA; the same labels DailyMed shows) ---------- */
const SECTIONS = [['boxed_warning', 'Boxed warning'], ['indications_and_usage', 'Uses'], ['dosage_and_administration', 'Dosage'], ['warnings_and_cautions', 'Warnings'], ['drug_interactions', 'Drug interactions'], ['clinical_pharmacology', 'Clinical pharmacology'], ['pharmacokinetics', 'Pharmacokinetics'], ['use_in_specific_populations', 'Specific populations'], ['adverse_reactions', 'Side effects'], ['overdosage', 'Overdose']];
const labelCache = new Map();
async function labels(words) {
  const cand = [...new Set(words.filter((w) => /^[a-z][a-z-]{3,}$/.test(w)))].slice(0, 10);
  if (!cand.length) return [];
  const key = cand.join(' ');
  const hit = labelCache.get(key); if (hit && hit.t > Date.now() - 864e5) return hit.v;
  const or = cand.map((w) => `openfda.generic_name:"${w}"+openfda.brand_name:"${w}"`).join('+');
  let v = [];
  try {
    const r = await fetch(`${FDA}/drug/label.json?search=${encodeURI(or)}&limit=6`, { signal: AbortSignal.timeout(6000) });
    if (r.ok) {
      const seen = new Set();
      for (const l of (await r.json()).results || []) {
        const name = (l.openfda?.generic_name?.[0] || l.openfda?.brand_name?.[0] || '').toLowerCase();
        if (!name || seen.has(name) || seen.size >= 2) continue; seen.add(name);
        v.push({ name, brand: l.openfda?.brand_name?.[0] || '', set: l.set_id || '', updated: String(l.effective_time || '').replace(/^(\d{4})(\d\d)(\d\d).*/, '$1-$2-$3'), sections: SECTIONS.filter(([k]) => l[k]).map(([k, t]) => [t, [].concat(l[k]).join(' ').replace(/\s+/g, ' ')]) });
      }
    }
  } catch { v = []; }
  labelCache.set(key, { t: Date.now(), v }); if (labelCache.size > 300) labelCache.delete(labelCache.keys().next().value);
  return v;
}
// The sentences of a label most related to the question, in label order, within a budget.
function excerpt(label, words, budget = 2600) {
  const stems = words.filter((w) => w !== label.name && w !== label.brand.toLowerCase()).map((w) => w.slice(0, Math.max(4, Math.min(w.length - 3, 7))));
  const scored = [];
  for (const [title, text] of label.sections) {
    const sents = text.match(/[^.!?]+[.!?]+/g) || [text];
    sents.forEach((x, i) => { const lx = x.toLowerCase(); const sc = stems.reduce((a, st) => a + (lx.includes(st) ? 1 : 0), 0); if (sc) scored.push({ title, i, x: x.trim(), sc }); });
  }
  scored.sort((a, b) => b.sc - a.sc);
  let used = 0; const keep = [];
  for (const s of scored) { if (used + s.x.length > budget) continue; keep.push(s); used += s.x.length; }
  const by = new Map(); for (const s of keep) { if (!by.has(s.title)) by.set(s.title, []); by.get(s.title).push(s); }
  return [...by].map(([t, xs]) => `${t}: ${xs.sort((a, b) => a.i - b.i).map((s) => s.x).join(' ')}`).join('\n');
}

export function research() {
  return async function handle(req, res, url, u, { send, readJson, allow }) {
    try {
      if (url.pathname === '/api/research' && req.method === 'GET') {
        if (!allow('rs:' + u.id, 300, 3600e3)) return send(res, 429, { error: 'Too many research searches this hour. Try again later.' });
        const q = (url.searchParams.get('q') || '').trim().slice(0, 300);
        if (!q) return send(res, 400, { error: 'Type what to search for.' });
        const r = await epmc(build({ q, journal: url.searchParams.get('journal'), type: url.searchParams.get('type') || 'best', years: url.searchParams.get('years') ?? 10 }), 15);
        return send(res, 200, r);
      }
      // Live lookup while answering: a few of the most relevant high-quality studies for what was asked.
      if (url.pathname === '/api/research/brief' && req.method === 'POST') {
        if (!allow('rsb:' + u.id, 600, 3600e3)) return send(res, 429, { error: 'rate_limited' });
        const b = await readJson(req);
        const all = [...new Set(String(b.q || '').toLowerCase().match(/[\p{L}\p{N}-]{3,}/gu) || [])].filter((w) => !STOP.has(w));
        const words = all.slice(0, 7);
        if (!words.length) return send(res, 200, { passages: [] });
        const papers = (async () => {
          let r = await epmc(build({ words: words.join(' '), type: 'best', years: 12 }), 4).catch(() => ({ items: [] }));
          if (!r.items.length && words.length > 3) r = await epmc(build({ words: words.slice(0, 3).join(' '), type: 'best', years: 12 }), 4).catch(() => ({ items: [] }));
          return r.items;
        })();
        const [labs, items] = await Promise.all([b.labels === false ? [] : labels(all), papers]);
        const passages = [
          ...labs.map((l) => ({ kind: 'label', source: `FDA drug label: ${l.name}${l.brand ? ' (' + l.brand + ')' : ''}, DailyMed${l.updated ? ', updated ' + l.updated : ''}`, url: l.set ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${l.set}` : '', text: excerpt(l, all) })).filter((p) => p.text),
          ...items.map((p) => ({ kind: 'paper', source: cite(p), url: p.url, text: p.abstract.slice(0, 1800) })),
        ];
        return send(res, 200, { passages });
      }
      return send(res, 404, { error: 'Not found.' });
    } catch (e) {
      return send(res, e.status || 502, { error: e.name === 'TimeoutError' ? 'Europe PMC took too long to answer. Try again.' : e.status ? e.message : 'Could not search research right now: ' + e.message });
    }
  };
}
