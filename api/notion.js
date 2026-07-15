// AlteMolkerei Produktportal — Notion API Proxy
// Vercel serverless function: /api/notion
// Env variable required: NOTION_TOKEN (Notion Internal Integration Secret)

const DB_ID = '4e63fb61-bdc0-4a59-a3b0-dee594fd7882';
const NOTION_VERSION = '2022-06-28';

function headers(token) {
  return {
    'Authorization': `Bearer ${token}`,
    'Notion-Version': NOTION_VERSION,
    'Content-Type': 'application/json',
  };
}

// Convert flat property map → Notion API property format
function buildProps(p) {
  const props = {};
  if (p.Artikelname)        props['Artikelname'] = { title: [{ text: { content: String(p.Artikelname) } }] };
  if (p.Kategorie)          props['Kategorie']   = { select: { name: p.Kategorie } };
  if (p['VK Preis']  != null) props['VK Preis']  = { number: Number(p['VK Preis']) };
  if (p['EK Preis']  != null) props['EK Preis']  = { number: Number(p['EK Preis']) };
  if (p.Lagerstand   != null) props['Lagerstand'] = { number: Number(p.Lagerstand) };
  if (p['MwSt %']    != null) props['MwSt %']    = { number: Number(p['MwSt %']) };
  if (p.SKU)                props['SKU']         = { rich_text: [{ text: { content: String(p.SKU) } }] };
  if (p.Barcode)            props['Barcode']     = { rich_text: [{ text: { content: String(p.Barcode) } }] };
  if (p.Status)             props['Status']      = { select: { name: p.Status } };
  if (p.Quelle)             props['Quelle']      = { select: { name: p.Quelle } };
  if (p['Sumup ID'])        props['Sumup ID']    = { rich_text: [{ text: { content: String(p['Sumup ID']) } }] };
  return props;
}

// Extract readable properties from a Notion page object
function extractPage(p) {
  return {
    id:      p.id,
    name:    p.properties?.Artikelname?.title?.[0]?.plain_text ?? '',
    lager:   p.properties?.Lagerstand?.number ?? 0,
    sumupId: p.properties?.['Sumup ID']?.rich_text?.[0]?.plain_text ?? '',
    kat:     p.properties?.Kategorie?.select?.name ?? '',
    vk:      p.properties?.['VK Preis']?.number ?? 0,
    status:  p.properties?.Status?.select?.name ?? '',
  };
}

// Vercel sometimes delivers the body as a string — parse it safely
async function parseBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  // Stream-based fallback (rare on Vercel but safe)
  return new Promise((resolve) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

module.exports = async function handler(req, res) {
  // CORS for local dev
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST')   return res.status(405).json({ error: 'Method not allowed' });

  const token = process.env.NOTION_TOKEN;
  if (!token) return res.status(500).json({ error: 'NOTION_TOKEN environment variable not set' });

  const H = headers(token);
  const body = await parseBody(req);
  const { action, ...args } = body;

  try {

    // ── queryAll ───────────────────────────────────────────────────────────────
    // Fetches ALL pages from the database in one go (paginated).
    // Returns: { results: [{id, name, lager, sumupId, kat, vk, status}] }
    if (action === 'queryAll') {
      let all = [], cursor;
      do {
        const body = { page_size: 100 };
        if (cursor) body.start_cursor = cursor;
        const r = await fetch(`https://api.notion.com/v1/databases/${DB_ID}/query`, {
          method: 'POST', headers: H, body: JSON.stringify(body),
        });
        const d = await r.json();
        if (d.object === 'error') throw new Error(`Notion: ${d.message}`);
        all = all.concat(d.results || []);
        cursor = d.has_more ? d.next_cursor : null;
      } while (cursor);

      return res.json({ results: all.map(extractPage) });
    }

    // ── update ─────────────────────────────────────────────────────────────────
    // Updates properties of an existing Notion page.
    // Body: { action:'update', id:'notion-page-id', properties:{Lagerstand:5,...} }
    if (action === 'update') {
      if (!args.id) return res.status(400).json({ error: 'id required' });
      const props = buildProps(args.properties || {});
      const r = await fetch(`https://api.notion.com/v1/pages/${args.id}`, {
        method: 'PATCH', headers: H, body: JSON.stringify({ properties: props }),
      });
      const d = await r.json();
      if (d.object === 'error') throw new Error(`Notion: ${d.message}`);
      return res.json({ ok: true, id: d.id });
    }

    // ── create ─────────────────────────────────────────────────────────────────
    // Creates a new page in the Produktstamm database.
    // Body: { action:'create', properties:{Artikelname:'...', Kategorie:'...', ...} }
    if (action === 'create') {
      const props = buildProps(args.properties || {});
      const r = await fetch('https://api.notion.com/v1/pages', {
        method: 'POST', headers: H,
        body: JSON.stringify({ parent: { database_id: DB_ID }, properties: props }),
      });
      const d = await r.json();
      if (d.object === 'error') throw new Error(`Notion: ${d.message}`);
      return res.json({ ok: true, id: d.id });
    }

    // ── search ─────────────────────────────────────────────────────────────────
    // Finds a page by exact title match (fallback when notionId not cached).
    // Body: { action:'search', query:'Espresso' }
    if (action === 'search') {
      const r = await fetch(`https://api.notion.com/v1/databases/${DB_ID}/query`, {
        method: 'POST', headers: H,
        body: JSON.stringify({
          filter: { property: 'Artikelname', title: { equals: args.query || '' } },
          page_size: 3,
        }),
      });
      const d = await r.json();
      if (d.object === 'error') throw new Error(`Notion: ${d.message}`);
      return res.json({ results: (d.results || []).map(extractPage) });
    }

    return res.status(400).json({ error: `Unknown action: "${action}"` });

  } catch (err) {
    console.error('[notion proxy]', err);
    return res.status(500).json({ error: err.message });
  }
};
