# SPEC 3 – Fem frågor på tio sekunder (kontrakt mellan agenterna)

Ägare av detta dokument: orkestratorn (/root). Ingen annan ändrar det. Hittar du ett fel i kontraktet: rapportera till /root, gissa inte.

## Filägarskap (hårt)
| Agent | Får ändra | Får INTE ändra |
|---|---|---|
| analytics | `js/analytics.js`, `test/*.mjs` (testerna av den egna koden) | allt annat |
| ui | `js/ui.js` | allt annat |
| design | `css/style.css` | allt annat |
| qa | inget i våg 1; `css/style.css` först efter uttryckligt ja från /root | allt annat |
| /root | `js/main.js`, `index.html`, `js/mock.js`, `js/feeds.js`, `SPEC*.md`, git, dist, deploy | – |

Ingen agent kör `git commit`, `git push`, `git stash`, `git checkout` eller deploy. Ingen agent startar om dev-servern på port 8765.

## Absoluta regler (gäller alla)
1. Inga ordrar skickas någonstans. Appen visar och kopierar.
2. Ingen localStorage, sessionStorage eller cookie.
3. Hitta aldrig på likviditet. Väggar = riktiga ordrar. Likvidationszoner och OI = estimat, märks ESTIMAT.
4. All synlig text på svenska med decimalkomma. Inga engelska etiketter (LONG, SHORT, Entry, Stop, TP, SL, R:R, POC, OI, candle, whale, limit som fristående etikett). Ersättningsord: KÖP, SÄLJ, Ingång, Stopp, Mål 1, Mål 2, "vinst mot risk", "mest handlade pris", "öppna positioner", "ljus", "val/valar", "limitorder" (svenskt ord, ok).
5. Mobil 390 px först. `#briefPanel.scrollHeight` i enkel vy ≤ 950 px på 390 px bredd.
6. Varje block har en bevisetikett: VERIFIERAT, SANNOLIKT, EXPERIMENTELLT eller OKÄNT. Hellre "kan inte avgöras" än en gissning.
7. Inga nya beroenden, ramverk eller byggsteg. Vanilla ES-moduler.
8. Färg är aldrig enda informationsbärare: riktning syns också som ord eller pil.
9. Max två iterationsvarv per fel, sedan rapporteras det som blockerare till /root.

## Panelens nya ordning (enkel vy) = de fem frågorna
| Nr | Rubrik i panelen | Datakälla i Brief | Etikettnyckel |
|---|---|---|---|
| 1 | Var väntar ordrarna? | `brief.waiting` | `evidence.waiting` |
| 2 | Vem köper? | `brief.who.rows`, `brief.who.verdict` | `evidence.who` |
| 3 | Vilket håll lutar det? | `brief.bias` (+ `bias.short`, `bias.certainty`) | `evidence.bias` |
| 4 | Så handlar du | `brief.plan` (två kort) + `brief.trade` som en rad | `evidence.plan` |
| 5 | Din basposition | `brief.who.sizing` + växlingslogg | `evidence.sizing` |

Avancerat visar därefter som i dag: Scenarier, Konfidens/historik, Signaler, Nivåer, anteckningar, "Så läser du panelen".

## Nya fält i Brief (analytics levererar, alla ADDITIVA – inget befintligt fält tas bort eller byter typ)

```js
brief.price            // number – priset som Briefen räknades på

brief.waiting = {      // fråga 1
  sell: { price, usd, distPct, ex, owner, ageSec } | null,  // största säljvägg över priset inom 1,5 %
  buy:  { price, usd, distPct, ex, owner, ageSec } | null,  // största köpvägg under priset inom 1,5 %
  sellTotalUsd, buyTotalUsd,   // summa vilande vägg-USD per sida inom 1,5 % (0 om inga)
  bandPct: 1.5,
  text,                // en mening, svensk form: "Köpare väntar på 48 200 ($6,7M). Säljare väntar på 48 340 ($2,8M)."
}
// owner: 'inst' | 'val' | null (samma heuristik som participants). distPct har tecken (sälj > 0, köp < 0).
// Väggar med status 'dragen' räknas inte. Finns ingen vägg på en sida: null + texten säger det rakt ut.

brief.bias.short       // max ~45 tecken: "Lutar svagt ner – 2 av 5 signaler."
brief.bias.certainty   // 'svag' | 'måttlig' | 'stark'  (härledd ur conviction + antal signaler som håller med)

brief.plan.orders[i].reach = {   // chansen att priset NÅR limitpriset inom horisonten
  pct,        // heltal 0–100, eller null när underlaget är för tunt
  hits,       // antal historiska fall där priset nådde lika långt
  samples,    // antal fall som räknades
  bars,       // horisont i ljus
  text,       // "Nåddes 41 av 288 gånger senaste dygnet." / "Kan inte avgöras – för lite historik."
}
// Metod: empirisk träfffrekvens ur brief-indatans candles. För varje historiskt ljus i: nådde
// low (köp) / high (sälj) inom de följande `bars` ljusen ett avstånd ≥ |distPct| från close_i?
// samples < 30 → pct = null. Överlappande fönster är inte oberoende – säg det i evidence-texten.
// Det gamla fältet orders[i].prob lämnas orört.

brief.plan.idle = { low, high, text } | null
// low = högsta köp-limit, high = lägsta sälj-limit. text: "Mellan 47 997,4 och 49 016,6 gör du inget."

brief.evidence = {
  waiting: { label, text },
  who:     { label, text },
  bias:    { label, text },
  plan:    { label, text },
  sizing:  { label, text },
}
// label ∈ 'VERIFIERAT' | 'SANNOLIKT' | 'EXPERIMENTELLT' | 'OKÄNT'. text = en rad om källa/underlag, max ~110 tecken.
// Riktlinje (inte överdriva):
//   waiting: VERIFIERAT när minst en vägg finns ("Riktiga ordrar i OKX/Bybit/Kraken:s öppna orderbok. Kan dras tillbaka."), annars OKÄNT.
//   who:     EXPERIMENTELLT (volymen är riktig, gruppindelningen är en tumregel på orderstorlek och ålder).
//   bias:    EXPERIMENTELLT när backtest.samples ≥ 20 (ange träffprocent och antal), annars OKÄNT.
//   plan:    EXPERIMENTELLT (nivåerna är riktiga ordrar, chansen är historik över ett dygn), OKÄNT om inga ordrar.
//   sizing:  EXPERIMENTELLT (väger fyra delar, inte testad mot utfall). Aldrig SANNOLIKT/VERIFIERAT.
```

### Ändrad logik i orderPlan (analytics)
- Mål 1 (`tp1`) får ligga högst 1,2 % från limit. Finns ingen nivå inom det: scenario-målet om det ligger inom 1,2 %, annars `clamp(max(0,45, expectedMovePct), 0,45, 1,2)` %.
- Mål 2 (`tp2`) högst 2,0 % från limit.
- `orderPlan` tar ett nytt valfritt indata `candles` (och `horizonBars`, default 12) för `reach`. Utan candles: `reach.pct = null`.
- Alla svenska strängar som analytics genererar ska följa regel 4 (inga "long där", "short där", "candle", "R:R", "POC", "SL", "TP"). Datafälten `dir: 'long' | 'short'`, `tp1`, `sl` osv. behåller sina namn – bara synlig text ändras.

## Nya klassnamn (ui skriver markup, design skriver CSS – ändra inte namnen)
| Klass | Var | Innehåll |
|---|---|---|
| `.q-num` | i varje blocks rubrikrad | siffran 1–5 |
| `.ev-tag` + `.ev-verifierat` / `.ev-sannolikt` / `.ev-experimentellt` / `.ev-okant` | i rubrikraden, till höger | etiketten som text, `title` = evidence.text |
| `.ev-src` | under blocket, har `data-simple-hide` | evidence.text i klartext (bara Avancerat) |
| `.wait-card` | block 1 | behållare |
| `.wait-row` + `.is-sell` / `.is-now` / `.is-buy` | block 1, tre rader uppifrån och ner | sälj över, pris nu, köp under |
| `.wait-side` | i raden | "SÄLJARE väntar ▲" / "Pris nu" / "KÖPARE väntar ▼" |
| `.wait-px` | i raden | pris, mono, `data-price` för kopiering |
| `.wait-usd` | i raden | "$6,7M" + ev. "val"/"institution" |
| `.wait-dist` | i raden | "0,19 % över" / "0,10 % under" |
| `.wait-empty` | i raden när sidan saknas | "Ingen stor säljorder inom 1,5 %" |
| `.bias-short` | block 3 | `bias.short`; `.brief-sentence` får `data-simple-hide` |
| `.bias-cert` | block 3 | "svag" / "måttlig" / "stark" som ord bredvid procenten |
| `.bp-big-prob` (finns) + `.bp-big-basis` | orderkorten | reach-raden + underlaget ("41 av 288") |
| `.now-line` | block 4, enkel vy | en rad för `brief.trade` ("Läge direkt: KÖP nu 48 185 · stopp 48 016 · mål 48 470") eller inget alls |
| `.brief-stamp` | panelhuvudet (`#briefStamp`, finns i index.html) | "Uppdaterad 07:52:31" |

Befintliga klasser som ska finnas kvar oförändrade: `.pos-card`, `.pos-log`, `.who-card`, `.who-rows`, `.brief-bias`, `.brief-dir`, `.brief-pct`, `.brief-conv`, `.brief-plan`, `.bp-bigs`, `.bp-big`, `.bp-big-k`, `.bp-big-px`, `.bp-big-sub`, `.bp-big-rows`, `.bp-big-copy`, `.bp-gap`, `.bp-list`, `.bp-card`, `.lad-row`, `[data-plan-copy]`, `[data-brief-copy]`, `[data-simple-hide]`.

## Nya publika UI-metoder (ui levererar, /root anropar från main.js)
- `ui.touchBrief(ts)` – skriver "Uppdaterad HH:MM:SS" i `#briefStamp`. Ritar inte om panelen.
- `ui.setSizingLog(list)` – finns redan.

## Mätpunkter som /root lägger i main.js
`window.__liq.timing = { bookAt, briefAt, renderAt, lastMs }` – `lastMs` = ms från senaste orderbok till att panelen ritats/stämplats. `window.__liq.fireSizingAlert(ev, sizing)` finns för larmtest.

## Definition av klart
| Krav | Gräns | Mäts av |
|---|---|---|
| Två `.bp-big` i enkel vy | ja | qa |
| `#briefPanel.scrollHeight` enkel vy, 390 px | ≤ 950 | qa |
| `scrollWidth ≤ clientWidth + 1` per block | 0 avvikelser | qa |
| Kontrast brödtext | ≥ 4,5:1 | qa |
| pageerror | 0 | qa |
| `node --test test/` | ≥ 94 pass, 0 fail | analytics + /root |
| Orderbok → panel | < 1 000 ms (`__liq.timing.lastMs`) | qa |
| Varje block har `.ev-tag` | 5 av 5 | qa |
| Engelska etiketter i enkel vy | 0 | qa |
| Touch-mål (knappar, kopierbara rader) | ≥ 36 px | qa |

## Överlämning till bot (tillägg)

Panelen får lämna över ett orderunderlag till en bot. Appen skickar aldrig en order till en börs och håller inga nycklar.

- **Knapp:** "Skicka till bot" i varje orderkort, `data-plan-send="<index>"`, samma index som `data-plan-copy` för samma kort. Statusrad `[data-plan-note="<index>"]`.
- **Underlaget:** `analytics.orderTicket(brief, idx, { now })` returnerar `{ ok, text, json, … }` där `text` är svensk läsbar text och `json.kind = "liqmonitor.order.v1"`. Alla siffror kommer från samma orderobjekt som panelen visar.
- **Vägar, i ordning:** 1) `?bot=https://…` i adressen → `POST` med `Content-Type: text/plain` och JSON-kroppen till den adressen. 2) `navigator.share({ text })` → telefonens delningsmeny (Grok, Telegram, meddelanden). 3) urklipp.
- **Kontrakt för mottagaren:** svara 2xx inom 10 s och skicka `Access-Control-Allow-Origin` för appens domän. Utan CORS-huvud kan appen inte bekräfta leveransen och visar då "Boten svarade inte — kopierade i stället". Appen försöker aldrig igen automatiskt, eftersom ett dubbelt underlag kan bli två ordrar.
- **Gräns:** boten kan bara lägga en order om den själv har åtkomst till börsens order-API. Appen har det aldrig.

## Grok i panelen (tillägg)

Knappen "Skicka till bot" öppnar en chattpanel i appen. Panelen bygger underlaget med `analytics.orderTicket` och skickar det till `https://api.x.ai/v1/chat/completions` (modell `grok-4.7`) med användarens egen xAI-nyckel.

- **Nyckeln:** skrivs in i panelen, ligger bara i minnet, hamnar aldrig i adress eller storage och skickas bara till api.x.ai. Stängs fliken försvinner den.
- **Systemprompt:** Grok ska bara bekräfta siffror som står i underlaget, aldrig hitta på nivåer eller chanser, aldrig påstå att en order är lagd, och avsluta med en `KONTROLL:`-rad.
- **Utan nyckel:** panelen visar ett fast exempelsvar byggt ur underlagets egna siffror, märkt "Exempel". Det är text, inte ett modellsvar, och får aldrig se ut som ett riktigt svar.
- **Fel:** 401 "Nyckeln fungerar inte", 402 "Kontot har ingen kredit kvar", 403, 429 respektive "Inget svar från Grok" visas som en egen felbubbla. Inga automatiska omförsök.
- **Gräns:** Grok kan inte lägga ordrar. Appen skickar aldrig en order till en börs.
- **Övriga vägar finns kvar i panelen:** "Kopiera underlaget" och "Dela i annan app". `?bot=https://…` används bara när ingen nyckel är inlagd.
