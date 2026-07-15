# Code Review: api/notion.js

## Übersicht
Vercel-Serverless-Function als Proxy zur Notion API. Node.js 24.x. 4 Aktionen: `queryAll`, `update`, `create`, `search`.

---

## 🔴 Kritisch / Sicherheit

### 1. CORS: Wildcard `*`
```
res.setHeader('Access-Control-Allow-Origin', '*');
```
Offen für alle Origins. Keine Referrer-Prüfung, keine Whitelist. Bei sensiblen Lagerdaten und `NOTION_TOKEN` (über Proxy indirekt geschützt, aber Endpoint ist offen) ein Risiko für CSRF / unautorisierte Frontend-Instanzen.

**Empfehlung:** `ALLOWED_ORIGINS` aus Umgebung lesen, Fallback auf `*` nur für lokalen Dev-Modus.

### 2. `NOTION_TOKEN` in Fehlermeldungen potenziell leakbar
`fetch` wirft bei Netzwerkfehlern manchmal den Request-URL/Header im Error-Stack. Zwar selten, aber `console.error(err)` ohne Sanitizierung ist unsicher.

**Empfehlung:** Error-Message filtern / striktes Redacting.

### 3. Keine Request-Body-Limit-Prüfung
`parseBody` liest den Stream ohne Größenlimit. Ein Angreifer könnte Memory-Exhaustion auf Vercel-Hobby-Instanzen provozieren.

**Empfehlung:** `MAX_BODY_BYTES` (z. B. 256 KB) erzwingen.

### 4. Keine Aktion-Whitelist
`const { action, ...args } = body` übernimmt beliebige Keys. `action` wird nur geprüft, wenn kein `if` matcht. Prototyp-Pollution oder unerwartete Keys möglich.

**Empfehlung:** Zulässige Aktionen explizit validieren.

### 5. Keine Page-ID-Validerung
`args.id` wird direkt in den URL-Pfad eingebaut. Kein UUID-Format-Check.

---

## 🟡 Mittel / Fehlerbehandlung & Logging

### 6. Unstrukturiertes Logging
```
console.error('[notion proxy]', err);
```
Kein Zeitstempel, kein Request-ID, kein JSON-Logging. In Vercel Logs schwer zu korrelieren.

**Empfehlung:** Einfacher JSON-Logger mit `reqId`.

### 7. Kein Retry bei Transient-Failures
Notion API gibt 429 (Rate Limit) oder 503. Aktueller Code wirft sofort 500.

**Empfehlung:** Idempotente Aktionen (`queryAll`, `search`) mit Exponential-Backoff retry.

### 8. Kein Timeout auf `fetch`
Node.js 24 `fetch` hat keinen Standard-Timeout. Ein hängender TCP-Stream blockiert die Function bis zum Vercel-Standard-Timeout (10 s).

**Empfehlung:** `AbortController` mit Timeout (z. B. 8 s).

### 9. `parseBody` Stream-Promise hängt bei langsamen Clients
Falls `req.on('data')` nie feuert oder `end` ausbleibt, bleibt die Promise offen.

**Empfehlung:** Timeout auf Stream-Parsing.

---

## 🟡 Mittel / Performance

### 10. `queryAll` paginiert ohne Limit
Bei 197 Produkten sind das 2 Requests (je 100). Aktueller Code hängt 2 Notion-Requests sequentiell. Das ist okay, aber:
- Keine Cache-Control-Header, kein clientseitiges Caching möglich
- Keine `filter`- oder `sort`-Weiterleitung aus dem Request → Frontend zieht immer ALLE Datensätze
- Keine ETag-/Last-Modified-Unterstützung

**Empfehlung:** Query-Parameter `filter`/`sort` vom Client optional durchreichen. Response-Caching-Header setzen (Client+CDN).

### 11. Sequenzielle Pagination statt parallel
Nur relevant bei >100 Items, hier ab 200 Produkte; akzeptabel. Nicht kritisch.

---

## 🟢 Klein / Edge-Cases & Korrektheit

### 12. `Number()` liefert `NaN` ohne Prüfung
```
if (p['VK Preis']  != null) props['VK Preis']  = { number: Number(p['VK Preis']) };
```
Wenn Client `"abc"` sendet, landet `NaN` bei Notion → API-Fehler 400, aber User bekommt 500.

**Empfehlung:** `isFinite`-Prüfung.

### 13. `extractPage` ignoriert die meisten Properties
Nur `id, name, lager, sumupId, kat, vk, status` werden zurückgegeben. `sku, barcode, ek, mwst, quelle` gehen verloren.

**Empfehlung:** Alle Properties extrahieren (für zukünftige Frontend-Features).

### 14. Keine String-Längen-Validierung
Notion hat Limits (z. B. Rich-Text 2000 Zeichen). Ohne Prüfung schlägt API nachträglich fehl.

### 15. `action === 'search'` — exact match only
`title: { equals: ... }` ist Case-Sensitive und exakt. Frontend-User erwartet typischerweise substring-Suche. Notion-API unterstützt kein `contains` auf `title`, aber es sollte dokumentiert / kommuniziert werden.

---

## Änderungsübersicht

| # | Kategorie | Maßnahme |
|---|-----------|----------|
| 1 | Sicherheit | CORS-Origin-Whitelist via Env |
| 2 | Sicherheit | Request-Body-Limit (256 KB) |
| 3 | Sicherheit | Page-ID UUID-Validierung |
| 4 | Sicherheit | Error-Sanitizierung (kein Token-Leak) |
| 5 | Logging | Strukturierte JSON-Logs mit reqId |
| 6 | Fehlerbehandlung | Retry mit Exponential-Backoff |
| 7 | Fehlerbehandlung | `fetch` Timeout via AbortController |
| 8 | Fehlerbehandlung | `parseBody` mit Timeout + Byte-Limit |
| 9 | Performance | Optional `filter`/`sort` Weiterleitung |
| 10 | Korrektheit | `isFinite`-Prüfung für Zahlen |
| 11 | Korrektheit | Vollständige `extractPage` mit allen Feldern |
| 12 | Korrektheit | String-Längen-Clamping |

---

## Verbesserter Code

Siehe `api/notion.js` im Patch (unten) oder direkt als Datei.

### Anmerkungen zum Deployment
- **Notion DB Access:** Die Integration hat aktuell keinen Zugriff auf die Datenbank. Der User muss die Notion-Integration explizit mit der DB teilen ("Share" → Integration hinzufügen). Dies ist kein Code-Fehler — wird im Log deutlich kommuniziert.
- **Rate Limiting:** Für echtes Rate-Limiting auf Vercel-Hobby ist ein externer Store (Upstash Redis etc.) nötig. Der verbesserte Code enthält einen einfachen In-Memory-Ansatz (limitiert, da Functions stateless sind).
