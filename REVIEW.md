# Code Review: AlteMolkerei Produktportal (index.html)

**Datei:** `index.html` (~53 KB, 356 Zeilen)  
**Kontext:** Single-Page Vanilla-JS Frontend, 197 Produkte im `BASE`-Array, Notion-API-Sync, localStorage-Cache v2, inline-Lagerstand-Bearbeitung.

---

## 1. Performance

### 1.1 Kritisch: Full-DOM-Rebuild bei jedem Tastenanschlag
`render()` wird auf **jedes** `input`-Event der Suche ausgeführt, ohne Debounce. Bei 197 Produkten entsteht pro Tastenanschlag:
- ein 190-Karten-String-Render
- ein kompletter `innerHTML`-Replace → alle DOM-Nodes zerstört und neu aufgebaut
- Scroll-Position geht verloren
- Inline-Edit-Zustand wird abrupt abgebrochen

**Empfohlen:**
- Debounce auf 150–250 ms einbauen
- Entweder **Virtual DOM / DocumentFragment** nutzen oder nur sichtbare Karten rendern (IntersectionObserver / Pagination)
- Für den Moment reicht aber schon ein 150-ms-Debounce + `requestAnimationFrame` vor dem `innerHTML`-Swap

### 1.2 Kritisch: O(n²)-Lookups im Sync
`syncNotion()` nutzt `products.find(...)` innerhalb einer Schleife über alle Notion-Ergebnisse. Das ist O(n × m). Bei vielen Seiten wird es langsam.

**Empfohlen:**
```js
// Vor dem Loop ein Map aufbauen
const bySid = new Map(products.map(p => [p.sid, p]));
results.forEach(r => {
  const p = bySid.get(r.sumupId) || byName.get(r.name.toLowerCase().trim());
  ...
});
```

### 1.3 35 KB Inline-JSON (`BASE`)
Das blockiert den HTML-Parser. Besser: `BASE` in `data.json` auslagern und per `fetch()` laden, damit der Browser HTML/CSS/JS priorisieren kann.

---

## 2. Memory Leaks & DOM-Lifecycle

### 2.1 `lagerTap` – Closures halten DOM-Knoten
`lagerTap` erzeugt Event-Listener (`blur`, `keydown`) auf dynamisch erzeugte `<input>`. Der `blur`-Listener nutzt `setTimeout(commit, 120)`. Wenn `render()` zwischenzeitlich den Card-Container mit `innerHTML` zerstört, bleiben Closure-Referenzen auf den alten `span`-Knoten bestehen.

**Empfohlen:**
- Vor `render()` alle Timeouts abbrechen (z. B. `clearTimeout(window._ltTimer)`)
- Oder besser: Event-Delegation statt inline-`onclick`. Ein einziger Listener auf `#grid` verarbeitet alle Klicks auf `.stk`.

### 2.2 Inline `onclick` verhindert Garbage Collection
Jede Karte hat ein Inline-`onclick="lagerTap(...)"`. Bei häufigem `render()` stapeln sich diese Handler-Strings im DOM.

**Empfohlen:** Event-Delegation:
```js
document.getElementById('grid').addEventListener('click', e => {
  const stk = e.target.closest('.stk');
  if (stk) { e.stopPropagation(); lagerTap(stk); }
  const card = e.target.closest('.card');
  if (card && !stk) openEdit(card.dataset.sid, card.dataset.new === 'true');
});
```

---

## 3. XSS / HTML-Escaping (Sicherheit)

### 3.1 Unescaped HTML in `render()`
`render()` baut HTML per Template-String mit `p.name`, `p.sku`, `p.sid`. Wenn ein Produktname `<script>` oder ein Backtick enthält, wird Code ausgeführt / das Template zerstört.

**Empfohlen:**
```js
function esc(str) {
  const d = document.createElement('div');
  d.textContent = String(str ?? '');
  return d.innerHTML;
}
// Dann im Template: ${esc(p.name)}
```

### 3.2 Fragile Quote-Escaping bei `lagerTap`-Aufruf
`p.sid.replace(/'/g, "\\'")` escaped nur einfache Anführungszeichen, aber keine Backticks oder `\` selbst. Mit Event-Delegation fällt dieses Problem komplett weg.

---

## 4. Error Handling & Resilienz

### 4.1 `fetch` ohne Timeout
`api()` hängt bei Netzwerkproblemen ewig. Besser einen `AbortController` mit Timeout (z. B. 10 s) nutzen.

### 4.2 Keine Offline-Erkennung
Es gibt keine `navigator.onLine`-Prüfung. Offline-Klicks produzieren nur rote Toasts.

**Empfohlen:**
```js
function isOnline() { return navigator.onLine; }
if (!isOnline()) { showToast('📴 Offline – Änderungen werden lokal gespeichert'); deferSync(); return; }
```

### 4.3 `localStorage` – stille Fehler
`saveCache` schluckt alle Fehler (`catch {}`). Bei `QuotaExceededError` merkt der User nicht, dass sein Lagerstand nicht persistiert wird.

**Empfohlen:**
```js
function saveCache(c) {
  try {
    const s = JSON.stringify(c);
    if (s.length > 4_500_000) { /* Warnung / Kürzung */ }
    localStorage.setItem(STORE, s);
  } catch (e) {
    if (e.name === 'QuotaExceededError') console.warn('localStorage voll');
    // TODO: fallback auf IndexedDB
  }
}
```

---

## 5. UX & Interaktion

### 5.1 `maximum-scale=1.0` – Accessibility-Verstoß
```html
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">
```
Verhindert Zoom für sehbeeinträchtigte Nutzer. **Entfernen:**
```html
<meta name="viewport" content="width=device-width, initial-scale=1.0">
```

### 5.2 Suche: Keine Diakritika/Typo-Toleranz
`"Müller"` wird nicht gefunden, wenn der Nutzer `"Muller"` tippt. Eine einfache `normalize('NFD')`-Filterung oder Fuzzy-Suche (z. B. Fuse.js, 5 KB gzipped) würde helfen.

### 5.3 Keine Keyboard-Shortcuts
- `Escape` zum Schließen des Modals geht nur, wenn Input-Fokus im Modal ist; Overlay-Klick ist Backup.
- `Ctrl/Cmd + K` für "Suchen" fehlt.
- `Tab`-Navigation in Chips ist unmöglich (siehe 6.1).

### 5.4 Lagerstand-Badges: `user-select:none`
Verhindert, dass Nutzer den Wert kopieren können.

---

## 6. Accessibility (a11y)

### 6.1 Chips sind `<div>` statt `<button>`
Nicht fokussierbar, nicht per Tastatur bedienbar.

**Fix:**
```html
<button class="chip" onclick="pickCat(this,'…')">…</button>
```

### 6.2 Modal fehlt ARIA
Overlay hat kein `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, kein Focus-Trap. Screenreader-Nutzer fallen hinter das Modal.

### 6.3 Stock-Status nur per Farbe
`.sok` (grün), `.slow` (gelb), `.sno` (rot) haben keine Text-Alternative.

**Fix:**
```html
<span class="stk ${sc(p.lager)}" aria-label="Lagerstand: ${p.lager} Stück">📦 ${p.lager}</span>
```

---

## 7. Mobile & PWA

### 7.1 Kein PWA-Support
Fehlend:
- `manifest.json`
- `theme-color` Meta-Tag
- Service Worker (`sw.js`) → kein Offline-Caching
- `apple-touch-icon`

**Empfohlen:**
```html
<link rel="manifest" href="/manifest.json">
<meta name="theme-color" content="#2d6a4f">
```
Ein minimaler Service Worker (Workbox oder 30 Zeilen Vanilla) kann `index.html` + `data.json` cachen und die App auch offline lesbar machen.

### 7.2 Grid-Spaltenbreite auf Mobile
`minmax(250px,1fr)` kann auf 320px-Geräten mit Padding/Gap zu horizontalem Scroll führen.

**Fix:**
```css
@media (max-width: 360px) {
  .grid { grid-template-columns: 1fr; gap: 8px; padding: 8px; }
}
```

### 7.3 FAB überlappt unterem Inhalt
Bei langen Listen ist das letzte Listenelement vom FAB verdeckt. `padding-bottom: 80px` auf `#grid` oder auf `body` einfügen.

---

## 8. Notion-API & Datenintegrität

### 8.1 `sid` vs `nid` – Verwirrende IDs
- `sid` = Sumup ID (manchmal auch Notion-ID für neue Produkte)
- `nid` = Notion-Page-ID
In `lagerTap` gibt es den Fallback: `if (!nid && isNew) nid = p.sid;`
Das ist ein Workaround, der Wartungsschulden aufbaut.

**Empfohlen:** Explizite Felder: `sumupId`, `notionId`, `localId`.

### 8.2 `search`-Fallback bei Updates
Wenn `p.nid` fehlt, wird per `search` nach Produktname gesucht. Bei Umbenennung oder Duplikaten findet evtl. das falsche Produkt.

---

## 9. Zusammenfassung der Prioritäten

| Priorität | Thema | Aufwand |
|-----------|-------|---------|
| 🔴 Kritisch | HTML-Escaping (`esc()`) | 5 Min |
| 🔴 Kritisch | Debounce für Such-`render()` | 5 Min |
| 🔴 Kritisch | `fetch`-Timeout + Offline-Prüfung | 15 Min |
| 🟠 Hoch | Event-Delegation statt inline-`onclick` | 20 Min |
| 🟠 Hoch | `products.find()` → `Map` Lookup in `syncNotion` | 10 Min |
| 🟡 Mittel | Chips zu `<button>` + Modal ARIA | 15 Min |
| 🟡 Mittel | `manifest.json` + Service Worker | 30 Min |
| 🟢 Niedrig | Fuzzy-Suche / Diakritika | 20 Min |
| 🟢 Niedrig | `BASE` nach `data.json` auslagern | 10 Min |

---

## 10. Konkrete Snippets

### Debounce für Suche
```js
let _rd;
document.getElementById('si').addEventListener('input', () => {
  clearTimeout(_rd);
  _rd = setTimeout(render, 150);
});
```

### Escaping
```js
function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
```

### Fetch mit Timeout
```js
async function api(action, data = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch('/api/notion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...data }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } catch (e) {
    clearTimeout(t);
    if (e.name === 'AbortError') throw new Error('Timeout');
    throw e;
  }
}
```

### Grid-Mobile-Fix
```css
@media (max-width: 400px) {
  .grid { grid-template-columns: 1fr; gap: 8px; padding: 8px; }
  .card { padding: 10px 12px; }
}
```
