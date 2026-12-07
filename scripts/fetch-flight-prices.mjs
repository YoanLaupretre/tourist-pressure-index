// Récupère les prix de billets observés par Aviasales (API Data Travelpayouts)
// et les enregistre dans data/flight-prices.json, lu ensuite par index.html.
// Le token vient UNIQUEMENT de la variable d'environnement TRAVELPAYOUTS_TOKEN
// (alimentée par le secret GitHub TRAVELPAYOUTS). Lancé chaque semaine par .github/workflows/flight-prices.yml.
//
// Format de sortie :
// { updated, currency, prices: { "<ville de départ>": { "<destination>": [12 prix ou null] } } }
// Prix = aller-retour éco le moins cher vu, direct ou 1 escale, hors bagage.
// Un prix déjà connu est conservé tant qu'aucun nouveau n'est trouvé : l'historique s'accumule.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const TOKEN = process.env.TRAVELPAYOUTS_TOKEN;
if (!TOKEN) { console.error('TRAVELPAYOUTS_TOKEN manquant'); process.exit(1); }
const API = 'https://api.travelpayouts.com';
const OUT = 'data/flight-prices.json';
const MAX_PAGES = 5;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- Destinations et villes de départ lues dans index.html
const html = readFileSync('index.html', 'utf8');
const cities = [...html.matchAll(/\{\s*n:"([^"]+)",\s*c:"[^"]*",\s*lat:(-?[\d.]+),\s*lon:(-?[\d.]+)/g)]
  .map(m => ({ name: m[1], lat: +m[2], lon: +m[3] }));
const depBlock = html.match(/const DEPARTURES = \{([\s\S]*?)\};/)[1];
const departures = [...depBlock.matchAll(/"([^"]+)":\[(-?[\d.]+),(-?[\d.]+)\]/g)]
  .map(m => ({ name: m[1], lat: +m[2], lon: +m[3] }));
console.log(`${cities.length} destinations, ${departures.length} villes de départ`);

async function getJSON(url) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(url, { headers: { 'X-Access-Token': TOKEN, 'Accept-Encoding': 'gzip, deflate' } });
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) { await sleep(2000 * attempt); continue; }
    throw new Error(`${res.status} sur ${url.replace(TOKEN, '***')}`);
  }
  throw new Error(`Échec répété sur ${url}`);
}

function km(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ---- Code IATA de ville : la ville avec aéroport la plus proche (≤ 150 km)
const iataCities = (await getJSON(`${API}/data/en/cities.json`))
  .filter(c => c.has_flightable_airport && c.coordinates && (c.coordinates.lat || c.coordinates.lon))
  .map(c => ({ code: c.code, lat: c.coordinates.lat, lon: c.coordinates.lon }));
function nearestCode(p) {
  let best = null, bestD = 150;
  for (const c of iataCities) { const d = km(p, c); if (d < bestD) { bestD = d; best = c.code; } }
  return best;
}
const destByCode = new Map(); // code IATA → [noms de destinations]
for (const c of cities) {
  const code = nearestCode(c);
  if (!code) continue;
  if (!destByCode.has(code)) destByCode.set(code, []);
  destByCode.get(code).push(c.name);
}
console.log(`${destByCode.size} codes IATA de destination`);

// ---- Mois courant + 11 suivants : index de mois 0-11 → YYYY-MM-01
const now = new Date();
const months = Array.from({ length: 12 }, (_, i) => {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
  return { idx: d.getUTCMonth(), start: d.toISOString().slice(0, 10) };
});

const out = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : { prices: {} };
out.prices ||= {};
let found = 0;

for (const dep of departures) {
  const origin = nearestCode(dep);
  if (!origin) { console.warn(`Pas de code IATA pour ${dep.name}`); continue; }
  const table = (out.prices[dep.name] ||= {});
  for (const { idx, start } of months) {
    const best = new Map(); // code destination → prix min
    for (let page = 1; page <= MAX_PAGES; page++) {
      const q = new URLSearchParams({ origin, currency: 'eur', period_type: 'month', beginning_of_period: start,
        one_way: 'false', sorting: 'price', page: String(page), limit: '1000', trip_class: '0' });
      let data;
      try { data = (await getJSON(`${API}/aviasales/v3/get_latest_prices?${q}`)).data || []; }
      catch (e) { console.warn(e.message); break; }
      for (const t of data) {
        if ((t.number_of_changes ?? 0) > 1 || !(t.value > 0)) continue;
        if (!best.has(t.destination) || t.value < best.get(t.destination)) best.set(t.destination, t.value);
      }
      await sleep(250);
      if (data.length < 1000) break;
    }
    for (const [code, price] of best) {
      for (const name of destByCode.get(code) || []) {
        if (name === dep.name) continue;
        const row = (table[name] ||= Array(12).fill(null));
        row[idx] = Math.round(price);
        found++;
      }
    }
    console.log(`${dep.name} (${origin}) ${start} : ${best.size} routes`);
  }
}

out.updated = now.toISOString().slice(0, 10);
out.currency = 'EUR';
out.source = 'Aviasales Data API (Travelpayouts) : aller-retour éco le moins cher observé, direct ou 1 escale, hors bagage';
writeFileSync(OUT, JSON.stringify(out));
console.log(`${found} prix mis à jour → ${OUT}`);
