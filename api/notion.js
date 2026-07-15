// AlteMolkerei Produktportal — Notion API Proxy
// Vercel serverless function: /api/notion
// Env variables:
//   NOTION_TOKEN          – required, Notion Internal Integration Secret
//   ALLOWED_ORIGINS       – optional, comma-separated CORS whitelist (default: *)
//   MAX_BODY_BYTES        – optional (default 262144 = 256 KB)
//   NOTION_TIMEOUT_MS     – optional (default 8000 ms)
//   NOTION_MAX_RETRIES    – optional (default 2)

const DB_ID = 'f027070fe98b4eb792cfad05ff6592be'; // Produktstamm DB (AlteMolkerei)
const NOTION_VERSION = '2022-06-28';

// ── Config ──────────────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES) || 262_144; // 256 KB
const NOTION_TIMEOUT_MS = Number(process.env.NOTION_TIMEOUT_MS) || 8_000;
const NOTION_MAX_RETRIES = Number(process.env.NOTION_MAX_RETRIES) || 2;

// ── Logging ─────────────────────────────────────────────────────────────────
function jsonLog(level, reqId, event, meta = {}) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    reqId,
    event,
    ...meta,
    // never emit token
    envTokenPresent: !!process.env.NOTION_TOKEN,
  });
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
}

// ── Helpers ─────────────────────────────────────────────────────────────────
function headers(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Notion-Version': NOTION_VERSION,
    'Content-Type': 'application/json',
  };
}

const TEXT_LIMIT = 2000; // Notion rich_text / title limit
function clampText(s, limit = TEXT_LIMIT) {
  const str = String(s ?? '');
  return str.length > limit ? str.slice(0, limit) : str;
}

function isUuid(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

function isValidNumber(v) {
  if (v == null) return false;
  const n = Number(v);
  return Number.isFinite(n);
}

function buildProps(p) {
  const props = {};
  if (p.Artikelname != null) {
    props['Artikelname'] = { title: [{ text: { content: clampText(p.Artikelname) } }] };
  }
  if (p.Kategorie != null) {
    props['Kategorie'] = { select: { name: clampText(p.Kategorie, 100) } };
  }
  if (isValidNumber(p['VK Preis'])) {
    props['VK Preis'] = { number: Number(p['VK Preis']) };
  }
  if (isValidNumber(p['EK Preis'])) {
    props['EK Preis'] = { number: Number(p['EK Preis']) };
  }
  if (isValidNumber(p.Lagerstand)) {
    props['Lagerstand'] = { number: Number(p.Lagerstand) };
  }
  if (isValidNumber(p['MwSt %'])) {
    props['MwSt %'] = { number: Number(p['MwSt %']) };
  }
  if (p.SKU != null) {
    props['SKU'] = { rich_text: [{ text: { content: clampText(p.SKU, 100) } }] };
  }
  if (p.Barcode != null) {
    props['Barcode'] = { rich_text: [{ text: { content: clampText(p.Barcode, 100) } }] };
  }
  if (p.Status != null) {
    props['Status'] = { select: { name: clampText(p.Status, 100) } };
  }
  if (p.Quelle != null) {
    props['Quelle'] = { select: { name: clampText(p.Quelle, 100) } };
  }
  if (p['Sumup ID'] != null) {
    props['Sumup ID'] = { rich_text: [{ text: { content: clampText(p['Sumup ID'], 100) } }] };
  }
  return props;
}

function extractPage(p) {
  const safe = (type, key, fallback = '') => {
    const prop = p.properties?.[key];
    if (!prop) return fallback;
    if (type === 'title' || type === 'rich_text') {
      const arr = prop[type] || prop.rich_text || prop.title || [];
      return arr[0]?.plain_text ?? fallback;
    }
    if (type === 'number') return prop.number ?? fallback;
    if (type === 'select') return prop.select?.name ?? fallback;
    return fallback;
  };
  return {
    id:      p.id,
    name:    safe('title',    'Artikelname'),
    lager:   safe('number',   'Lagerstand', 0),
    sumupId: safe('rich_text','Sumup ID'),
    kat:     safe('select',   'Kategorie'),
    vk:      safe('number',   'VK Preis', 0),
    ek:      safe('number',   'EK Preis', 0),
    mwst:    safe('number',   'MwSt %', 0),
    sku:     safe('rich_text','SKU'),
    barcode: safe('rich_text','Barcode'),
    status:  safe('select',   'Status'),
    quelle:  safe('select',   'Quelle'),
  };
}

// ── parseBody ─────────────────────────────────────────────────────────────────
// Vercel sometimes delivers the body as a string — parse it safely.
// Also enforces MAX_BODY_BYTES and a parse timeout.
async function parseBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return {}; }
  }

  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    let resolved = false;

    const timer = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      req.destroy();
      reject(new Error('BODY_PARSE_TIMEOUT'));
    }, 5_000);

    const cleanup = () => {
      clearTimeout(timer);
      // best-effort unbinding
      try { req.off('data', onData); req.off('end', onEnd); req.off('error', onError); } catch {}
    };

    const onData = chunk => {
      data = Buffer.concat([data, chunk]);
      if (data.length > MAX_BODY_BYTES) {
        if (resolved) return;
        resolved = true;
        cleanup();
        req.destroy();
        reject(new Error('BODY_TOO_LARGE'));
      }
    };

    const onEnd = () => {
      if (resolved) return;
      resolved = true;
      cleanup();
      try {
        resolve(JSON.parse(data.toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    };

    const onError = () => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve({});
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

// ── Retry wrapper for idempotent fetch ────────────────────────────────────────
async function notionFetch(url, options, { retries = NOTION_MAX_RETRIES, reqId }) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), NOTION_TIMEOUT_MS);

    try {
      const r = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timeout);
      return r;
    } catch (err) {
      clearTimeout(timeout);
      lastErr = err;
      const isRetryable = err.name === 'AbortError' ||
        (err.message && /ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed/i.test(err.message));
      if (!isRetryable || attempt >= retries) throw err;
      const delay = Math.min(1000 * 2 ** attempt, 8_000);
      jsonLog('INFO', reqId, 'retry', { attempt: attempt + 1, delay, url: url.replace(DB_ID, 'DB_ID') });
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

// ── CORS ──────────────────────────────────────────────────────────────────────
function setCorsHeaders(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin || ALLOWED_ORIGINS[0] || '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

// ── Main Handler ──────────────────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  const reqId = crypto.randomUUID?.() || `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const start = Date.now();

  // CORS
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    jsonLog('WARN', reqId, 'method_not_allowed', { method: req.method });
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = process.env.NOTION_TOKEN;
  if (!token) {
    jsonLog('ERROR', reqId, 'missing_token');
    return res.status(500).json({ error: 'NOTION_TOKEN environment variable not set' });
  }

  let body;
  try {
    body = await parseBody(req);
  } catch (err) {
    jsonLog('WARN', reqId, 'body_parse_failed', { message: err.message });
    const status = err.message === 'BODY_TOO_LARGE' ? 413 : 400;
    const msg = err.message === 'BODY_TOO_LARGE' ? 'Request body too large' : 'Invalid request body';
    return res.status(status).json({ error: msg });
  }

  const { action, ...args } = body;
  const H = headers(token);

  // Whitelist
  const validActions = ['queryAll', 'update', 'create', 'search'];
  if (!action || !validActions.includes(action)) {
    jsonLog('WARN', reqId, 'unknown_action', { action });
    return res.status(400).json({ error: `Unknown action: "${action}"` });
  }

  jsonLog('INFO', reqId, 'start', { action });

  try {
    // ── queryAll ────────────────────────────────────────────────────────────
    if (action === 'queryAll') {
      const all = [];
      let cursor;
      const filter = args.filter || undefined;
      const sorts  = args.sorts  || undefined;

      do {
        const payload = { page_size: 100 };
        if (cursor) payload.start_cursor = cursor;
        if (filter) payload.filter = filter;
        if (sorts)  payload.sorts  = sorts;

        const r = await notionFetch(`https://api.notion.com/v1/databases/${DB_ID}/query`, {
          method: 'POST',
          headers: H,
          body: JSON.stringify(payload),
        }, { reqId });

        const d = await r.json();
        if (d.object === 'error') {
          // Distinguish permission errors (DB not shared) from others
          if (d.status === 404 || d.code === 'object_not_found') {
            throw Object.assign(new Error('DB_NOT_SHARED'), { notionCode: d.code, status: 404 });
          }
          throw new Error(`Notion: ${d.message} (code=${d.code})`);
        }
        all.push(...(d.results || []));
        cursor = d.has_more ? d.next_cursor : null;
      } while (cursor);

      res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
      jsonLog('INFO', reqId, 'queryAll_done', { count: all.length, ms: Date.now() - start });
      return res.json({ results: all.map(extractPage) });
    }

    // ── update ──────────────────────────────────────────────────────────────
    if (action === 'update') {
      if (!args.id) {
        jsonLog('WARN', reqId, 'update_missing_id');
        return res.status(400).json({ error: 'id required' });
      }
      if (!isUuid(args.id)) {
        jsonLog('WARN', reqId, 'update_invalid_id', { id: args.id });
        return res.status(400).json({ error: 'id must be a valid Notion page UUID' });
      }
      const props = buildProps(args.properties || {});
      const r = await notionFetch(`https://api.notion.com/v1/pages/${args.id}`, {
        method: 'PATCH',
        headers: H,
        body: JSON.stringify({ properties: props }),
      }, { reqId });

      const d = await r.json();
      if (d.object === 'error') throw new Error(`Notion: ${d.message} (code=${d.code})`);
      jsonLog('INFO', reqId, 'update_done', { id: args.id, ms: Date.now() - start });
      return res.json({ ok: true, id: d.id });
    }

    // ── create ──────────────────────────────────────────────────────────────
    if (action === 'create') {
      const props = buildProps(args.properties || {});
      const r = await notionFetch('https://api.notion.com/v1/pages', {
        method: 'POST',
        headers: H,
        body: JSON.stringify({ parent: { database_id: DB_ID }, properties: props }),
      }, { reqId });

      const d = await r.json();
      if (d.object === 'error') throw new Error(`Notion: ${d.message} (code=${d.code})`);
      jsonLog('INFO', reqId, 'create_done', { id: d.id, ms: Date.now() - start });
      return res.json({ ok: true, id: d.id });
    }

    // ── search ──────────────────────────────────────────────────────────────
    if (action === 'search') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) {
        jsonLog('WARN', reqId, 'search_empty_query');
        return res.status(400).json({ error: 'query required' });
      }

      const r = await notionFetch(`https://api.notion.com/v1/databases/${DB_ID}/query`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({
          filter: { property: 'Artikelname', title: { equals: query } },
          page_size: 3,
        }),
      }, { reqId });

      const d = await r.json();
      if (d.object === 'error') throw new Error(`Notion: ${d.message} (code=${d.code})`);
      jsonLog('INFO', reqId, 'search_done', { query, hits: (d.results || []).length, ms: Date.now() - start });
      return res.json({ results: (d.results || []).map(extractPage) });
    }

    // Should not reach here because of whitelist guard above
    return res.status(400).json({ error: `Unknown action: "${action}"` });

  } catch (err) {
    const ms = Date.now() - start;
    // Sanitize: never echo raw token or full env
    const safeMessage = String(err.message || 'Unknown error')
      .replace(new RegExp(token.slice(0, 6) + '.*', 'g'), '[REDACTED]');

    if (err.notionCode === 'object_not_found' || /DB_NOT_SHARED/.test(err.message)) {
      jsonLog('ERROR', reqId, 'notion_permission_denied', { ms });
      return res.status(404).json({
        error: 'Notion database not found or integration lacks access. Please share the database with the integration.',
      });
    }

    if (err.name === 'AbortError') {
      jsonLog('ERROR', reqId, 'notion_timeout', { ms });
      return res.status(504).json({ error: 'Request to Notion timed out' });
    }

    jsonLog('ERROR', reqId, 'handler_error', { message: safeMessage, ms });
    // Backwards-compatible 500 for generic failures
    return res.status(500).json({ error: safeMessage });
  }
};
