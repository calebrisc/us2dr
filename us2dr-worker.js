// US2DR — Cloudflare Worker
// KV binding: US2DR
// Secret: ANTHROPIC_API_KEY

const DOP_TO_USD = 1/60; // 60 DOP per 1 USD
const SQM_TO_SQFT = 10.7639;

export default {
  async fetch(request, env) {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, x-api-key, anthropic-version' };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/api/listings') {
      const data = await env.US2DR.get('listings', 'text');
      return new Response(data || '[]', { headers: { ...cors, 'Content-Type': 'application/json' } });
    }

    if (request.method === 'GET' && url.pathname === '/api/scrape') {
      const startId = url.searchParams.get('start');
      const result = await scrapeByIds(env, startId ? parseInt(startId) : null);
      return json(result, 200, cors);
    }

    if (request.method === 'GET' && url.pathname === '/api/analyze-all') {
      const result = await analyzeUnanalyzed(env);
      return json(result, 200, cors);
    }

    if (request.method === 'GET' && url.pathname === '/fetch') {
      const target = url.searchParams.get('url');
      if (!target) return new Response('Missing url', { status: 400, headers: cors });
      try {
        const res = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; US2DR/1.0)' } });
        const body = await res.text();
        return new Response(body, { status: res.status, headers: { ...cors, 'Content-Type': res.headers.get('Content-Type') || 'text/plain' } });
      } catch (e) { return json({ error: e.message }, 500, cors); }
    }

    if (request.method === 'POST' && (url.pathname === '/' || url.pathname === '')) {
      const body = await request.text();
      const apiKey = request.headers.get('x-api-key') || env.ANTHROPIC_API_KEY;
      if (!apiKey) return json({ error: 'No API key' }, 401, cors);
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body,
      });
      const data = await res.text();
      return new Response(data, { status: res.status, headers: { ...cors, 'Content-Type': 'application/json' } });
    }

    return new Response('Not found', { status: 404, headers: cors });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(scrapeByIds(env));
  },
};

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
}

// ─────────────────────────────────────────
//  ID-probing scraper
// ─────────────────────────────────────────
async function scrapeByIds(env, overrideStart) {
  const existing = await env.US2DR.get('listings', 'json') || [];
  const knownIds = new Set(existing.map(l => l.supercasas_id));
  let lastId = overrideStart || parseInt(await env.US2DR.get('last_probed_id') || '1420000');
  const newListings = [];
  let probed = 0, found = 0, misses = 0;
  const MAX_MISSES = 40, MAX_PROBES = 300;

  for (let id = lastId + 1; probed < MAX_PROBES && misses < MAX_MISSES; id++) {
    probed++;
    if (knownIds.has(String(id))) { misses = 0; continue; }

    try {
      const listing = await probeListing(id);
      if (listing) {
        newListings.push(listing);
        knownIds.add(String(id));
        found++;
        misses = 0;
      } else {
        misses++;
      }
    } catch (e) {
      misses++;
    }
    lastId = id;
    await new Promise(r => setTimeout(r, 400));
  }

  await env.US2DR.put('last_probed_id', String(lastId));

  // Auto-analyze new listings with Claude
  let analyzed = 0;
  for (let i = 0; i < newListings.length; i++) {
    try {
      const analysis = await analyzeWithClaude(newListings[i], env);
      if (analysis) {
        Object.assign(newListings[i], analysis, { analyzed: true, analysis_timestamp: new Date().toISOString() });
        analyzed++;
      }
    } catch (e) {
      console.error(`Analysis failed for ${newListings[i].id}: ${e.message}`);
    }
    await new Promise(r => setTimeout(r, 300));
  }

  if (newListings.length > 0) {
    const all = [...newListings, ...existing];
    await env.US2DR.put('listings', JSON.stringify(all));
  }

  return { ok: true, probed, found, analyzed, new_listings: newListings.length, last_id: lastId, total: existing.length + newListings.length, misses };
}

async function analyzeUnanalyzed(env) {
  const listings = await env.US2DR.get('listings', 'json') || [];
  const unanalyzed = listings.filter(l => !l.analyzed);
  let done = 0;
  for (const l of unanalyzed) {
    try {
      const analysis = await analyzeWithClaude(l, env);
      if (analysis) {
        Object.assign(l, analysis, { analyzed: true, analysis_timestamp: new Date().toISOString() });
        done++;
      }
    } catch (e) { console.error(`Failed: ${l.id}: ${e.message}`); }
    await new Promise(r => setTimeout(r, 300));
  }
  await env.US2DR.put('listings', JSON.stringify(listings));
  return { ok: true, total: listings.length, unanalyzed: unanalyzed.length, analyzed: done };
}

async function analyzeWithClaude(l, env) {
  const apiKey = env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;

  const prompt = `You are a real estate investment analyst writing for American investors considering property in the Dominican Republic. Translate all Spanish to natural American English. Use American units (sq ft) as primary with metric in parentheses. All prices in USD.

PROPERTY:
- Type: ${l.property_type}
- Location: ${l.region}, ${l.location_full}
- Price: ${l.price_raw} ($${l.price_usd?.toLocaleString()} USD)
- Bedrooms: ${l.bedrooms}, Bathrooms: ${l.bathrooms}, Parking: ${l.parking}
- Built: ${l.construction_sqft} sq ft (${l.construction_sqm} m²)
- Lot: ${l.land_sqft} sq ft (${l.land_sqm} m²)
- Condition: ${l.condition_en || l.condition_es}
- Amenities: ${(l.amenities_es || []).join(', ')}
- Description (Spanish): ${l.description_es || 'N/A'}

Respond ONLY with valid JSON — no markdown, no backticks:
{
  "title_en": "Compelling English title highlighting key selling point",
  "description_en": "Full English translation, natural American English, sq ft not m²",
  "summary": "One compelling sentence for browse card — the hook",
  "investment_overview": "3-5 sentences. Cover what it is, rental potential with specific dollar estimates (Airbnb nightly and long-term monthly for this area), and who it suits. Be nuanced about tourism — Santo Domingo has diaspora/business demand, not just resorts.",
  "scorecard": [
    {"label": "Long-term Rental Yield", "text": "Strong/Moderate/Limited", "score": 8},
    {"label": "Short-term / Airbnb Potential", "text": "Strong/Moderate/Limited", "score": 5},
    {"label": "Appreciation Potential", "text": "Strong/Moderate/Limited", "score": 6},
    {"label": "Ease of Remote Management", "text": "High/Moderate/Challenging", "score": 7},
    {"label": "Entry Price", "text": "Very Accessible/Moderate/Premium", "score": 8}
  ],
  "opportunities": ["3-5 specific reasons this is a good investment with dollar figures"],
  "caveats": ["3-5 honest things to watch — informative not scary"],
  "amenities_en": ["English translations of amenities"]
}`;

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-sonnet-4-20250514', max_tokens: 1500, messages: [{ role: 'user', content: prompt }] }),
  });

  if (!res.ok) return null;
  const data = await res.json();
  if (!data?.content) return null;
  let raw = data.content.map(b => b.text || '').join('');
  raw = raw.replace(/```json|```/g, '').trim();
  return JSON.parse(raw);
}

async function probeListing(id) {
  const url = `https://m.supercasas.com/id/${id}/`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; US2DR/1.0)' }, redirect: 'follow' });
  if (!res.ok) return null;
  const html = await res.text();
  if (html.includes('Anuncio no disponible') || html.includes('no existe o ha sido movida')) return null;
  if (!html.includes('Venta:') && !html.includes('Precio Venta')) return null;
  return parseListing(html, String(id), res.url || url);
}

function parseListing(html, id, sourceUrl) {
  const titleM = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
  const title_es = titleM ? titleM[1].trim() : '';

  let price_raw = '', price_usd = 0, price_currency = 'USD';
  const priceM = html.match(/Venta:\s*((?:US\$|RD\$)\s*[\d,\.]+)/i);
  if (priceM) {
    price_raw = priceM[1].trim();
    const isRD = price_raw.includes('RD$');
    const num = parseFloat(price_raw.replace(/[^0-9.]/g, ''));
    if (isNaN(num) || num === 0) return null;
    price_currency = isRD ? 'DOP' : 'USD';
    price_usd = isRD ? Math.round(num * DOP_TO_USD) : Math.round(num);
  } else return null;

  const bedM = html.match(/(\d+)\s*habitacion/i);
  const bedrooms = bedM ? parseInt(bedM[1]) : 0;
  const bathM = html.match(/(\d+\.?\d*)\s*baño/i);
  const bathrooms = bathM ? parseFloat(bathM[1]) : 0;
  const parkM = html.match(/(\d+)\s*parqueo/i);
  const parking = parkM ? parseInt(parkM[1]) : 0;
  const constM = html.match(/Construcci[oó]n:\s*(?:<[^>]+>\s*)*(\d[\d,\.]*)\s*Mt2/i);
  const construction_sqm = constM ? parseFloat(constM[1].replace(/,/g, '')) : 0;
  const construction_sqft = Math.round(construction_sqm * SQM_TO_SQFT);
  const landM = html.match(/Terreno:\s*(?:<[^>]+>\s*)*(\d[\d,\.]*)\s*Mt2/i);
  const land_sqm = landM ? parseFloat(landM[1].replace(/,/g, '')) : 0;
  const land_sqft = Math.round(land_sqm * SQM_TO_SQFT);

  const condM = html.match(/Condici[oó]n:\s*(?:<[^>]+>\s*)*([\w\sáéíóú]+)/i);
  const condition_es = condM ? condM[1].trim() : '';
  const cMap = { 'Nueva': 'New Construction', 'Segundo Uso': 'Pre-owned', 'Remodelada': 'Renovated', 'A Remodelar': 'Needs Renovation', 'En Construcción': 'Under Construction', 'En Planos': 'Pre-construction' };
  const condition_en = cMap[condition_es] || condition_es;

  const locM = html.match(/Localización:\s*(?:<[^>]+>\s*)*([^<]+)/i);
  const location_full = locM ? locM[1].trim() : '';
  const region = extractRegion(title_es, location_full, sourceUrl);

  const amenities_es = [];
  const amenBlock = html.match(/Comodidades[\s\S]*?<\/ul>/i);
  if (amenBlock) {
    let am; const re = /<li[^>]*>([^<]+)<\/li>/gi;
    while ((am = re.exec(amenBlock[0])) !== null) amenities_es.push(am[1].trim());
  }

  let description_es = '';
  const descM = html.match(/Observaciones[\s\S]*?<\/div>/i);
  if (descM) description_es = descM[0].replace(/<[^>]+>/g, ' ').replace(/Observaciones/i, '').replace(/\s+/g, ' ').trim().substring(0, 2000);

  const photos = [], seenP = new Set();
  const pRe = /https:\/\/img\.supercasas\.com\/AdsPhotos\/(?:1024x768|342x228)\/\d+\/(\d+)\.jpg/g;
  let pm;
  while ((pm = pRe.exec(html)) !== null) {
    if (!seenP.has(pm[1])) { seenP.add(pm[1]); photos.push(`https://img.supercasas.com/AdsPhotos/1024x768/0/${pm[1]}.jpg`); }
  }

  let property_type = 'House';
  const tl = title_es.toLowerCase();
  if (tl.includes('villa')) property_type = 'Villa';
  if (tl.includes('apartamento')) property_type = 'Apartment';
  if (tl.includes('penthouse')) property_type = 'Penthouse';
  if (tl.includes('solar')) property_type = 'Land';

  return {
    id: `SC-${id}`, supercasas_id: id, source: 'supercasas',
    source_url: `https://www.supercasas.com/id/${id}/`,
    scraped_at: new Date().toISOString(), analyzed: false,
    title_es, description_es, condition_es, amenities_es,
    price_raw, price_currency, location_full, region,
    property_type, price_usd, price_per_sqft: construction_sqft > 0 ? Math.round(price_usd / construction_sqft) : 0,
    bedrooms, bathrooms, parking,
    construction_sqm, construction_sqft, land_sqm, land_sqft,
    condition_en, photos,
    title_en: '', description_en: '', summary: '',
    investment_overview: '', scorecard: null,
    opportunities: [], caveats: [], amenities_en: [],
    analysis_timestamp: null,
  };
}

function extractRegion(title, location, url) {
  const t = (title + ' ' + location + ' ' + url).toLowerCase();
  const m = [
    ['punta cana', 'Punta Cana'], ['bavaro', 'Bávaro'], ['bávaro', 'Bávaro'],
    ['cap cana', 'Cap Cana'], ['vista cana', 'Vista Cana'],
    ['sosua', 'Sosúa'], ['sosúa', 'Sosúa'], ['cabarete', 'Cabarete'],
    ['las terrenas', 'Las Terrenas'], ['puerto plata', 'Puerto Plata'],
    ['santiago', 'Santiago'], ['santo domingo este', 'Santo Domingo Este'],
    ['santo domingo norte', 'Santo Domingo Norte'],
    ['santo domingo oeste', 'Santo Domingo Oeste'],
    ['santo domingo', 'Santo Domingo'], ['la romana', 'La Romana'],
    ['juan dolio', 'Juan Dolio'], ['boca chica', 'Boca Chica'],
    ['samaná', 'Samaná'], ['samana', 'Samaná'],
  ];
  for (const [k, v] of m) if (t.includes(k)) return v;
  return location.split('>').pop().trim() || 'Dominican Republic';
}
