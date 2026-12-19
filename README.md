# Afgangsoverblik · Aarhus H — overblik.kasper-krog.dk

Offentlig, statisk afgangstavle for letbanen på Aarhus H, bygget til den store
skærm på OCC-kontoret. Ingen backend, intet datafeed og ingen persondata. Siden er
markeret `noindex`.

**Ændret 20-12-2026:** OnlinePlan er lukket ned. Løb, MS-numre, vagt, afgiver,
førernumre, "Fører forsinket", depotkørsler, "Fra CMY" og særplaner er fjernet, og
en fast linje nederst på tavlen forklarer hvorfor. Der vises bevidst ingen
standardplan. Vi venter på, at Aarhus Letbane laver en ny løsning. Den tidligere
udgave (kode, workflow, fallback-plan og README) ligger i hovedprojektets (privat)
`arkiv/onlineplan-sites/overblik-site/`.

## Sådan virker den

Alt kommer fra Rejseplanens uofficielle HAFAS-endpoint, som browseren kalder direkte
hvert 40. sekund (CORS er åben):

- **Afgange:** op til 12 fra AR-DEP-tavlen, 90 minutter frem. Afgang-kolonnen viser
  altid den planlagte tid som det store tal.
- **Forsinkelse:** "+N min" til venstre for tiden (1–3 min grå, 4–9 orange, 10+ rød).
  Tavlens egen prognose er facit, ellers det kørende tog med samme tognummer.
  Vendetid trækkes ikke længere fra, da den krævede løbene fra OnlinePlan.
- **AFLYST / TILLYST:** Rejseplanen markerer ikke tillysninger, så siden husker pr.
  driftsdøgn (`localStorage`, `overblik.aflyst.<dato>`), hvilke tognumre den har set
  aflyst i mindst 2 opdateringer. Alle tillyste afgange får mærket; før fik kun løbets
  første det. Hele døgnets tavler hentes hver 3. opdatering.
- **"Tillyst fra Aarhus H":** den indgående del er aflyst (AR-ARR), afgangen kører.
- **Afkortede ture:** "Grenaa (Hornslet)" fra JourneyDetails pr. stop. Er kun
  mellemstop aflyst, står der "Delvist aflyst".
- **Spor:** `dPltfS`/`dPltfR` (objekt `{txt}`; "O" = spor 0). Reserve: Mårslet/Odder = 0,
  ellers 1.
- **Driftsbeskeder:** HIM-beskeder i et banner nederst. Klik folder det sammen; flere
  beskeder skifter hvert 15. sekund.
- **Linje:** udledt af endestationen (`L2_ENDER`), ellers L1.

Kald har 10 s timeout. Realtid ældre end 3 minutter vises ikke; så står der, at
afgangene ikke kan hentes, og siden prøver igen af sig selv. Status ligger som tooltip
på uret. En skjult fane henter ikke.

Tavlen beskærer selv rækkerne, så der aldrig kommer lodret scrollbar, og strækker dem
ikke, når der er få afgange (`trimRows`). Tognr.-kolonnen er skjult (`VIS_TOGNR`).

**Siden må aldrig kræve betjening for at blive opdateret.** Den genindlæser sig selv
kl. 04, når den kan nås. Står den i ⛶-fuldskærm, og er HTML'en uændret, springes det
over. F11 eller kiosk-tilstand anbefales til den faste skærm.

**Tema:** mørk kl. 20:00–05:40, ellers lys. Sol/måne-knappen gælder til næste skifte;
`?tema=moerk`/`lys` fastlåser, `?tema=auto` fjerner låsen.

## Juletema (`jul.css` + `jul.js`)

Selvstændigt tema, der ikke rører `overblik.js`/`overblik.css` (bygget 25-11-2026).
Det tænder selv 1. december og slukker efter 26. december (`SAESON_SLUT` i
`jul.js`), også på en skærm der bare kører. Knappen vises i hele november og
december, så temaet kan slås til uden for sæsonen (dér er det slukket som
udgangspunkt); resten af året sker der intet, og filerne kan blive liggende.

- **Statisk pynt:** lyskæde øverst i sidehovedet, sne på kanten ned mod tavlen
  og nissehue på uret.
- **En gang imellem** (hvert 8.–22. minut, tilfældigt) laver en nisse ét af fire
  numre i sidehovedet: hopper tværs over og vinker (`loeb`), dukker op bag
  snekanten (`kig`), skubber til uret så det gynger (`vip`) eller stjæler huen
  fra uret, som falder på plads igen efter 45 s (`hue`). Hvert 10. minut
  (`SNE_HVERT`) sner det i sidehovedet i ca. 25 s.
- **Alt holder sig i sidehovedet:** afgangstavlen dækkes aldrig, og dens
  statusfarver (rød/grøn/orange) får ikke konkurrence.
- **Knap:** nissehuen til venstre for fuldskærmsknappen slår temaet fra/til;
  skjult i ro som de andre hjørneknapper. Valget huskes pr. skærm
  (`localStorage` `julValg`), men gælder kun i den fase, det blev truffet i
  (før, i eller efter sæsonen): 1. december tænder temaet selv, også hvis det
  blev slået fra i november, og 27. december slukker det selv.
- **Parametre:** `?jul=1` regner dagen som sæson, `?jul=0` slår det
  helt fra (også knappen), `?jul=demo` spiller et nummer hvert 8. sekund. I
  konsollen: `jul.spil("hue")`, `jul.sne()`.
- Ved "færre animationer" i systemet og i skjulte faner vises kun pynten.
- Egne `?v=` på `jul.css`/`jul.js` i `index.html` — bumpes ved ændringer som de
  andre.

## Drift

| Hvad | Værdi |
|---|---|
| Repo | github.com/KasperKrog92/overblik (public — krav for gratis GitHub Pages) |
| Hosting | GitHub Pages, branch `main`, rod |
| Domæne | `overblik.kasper-krog.dk` (styret af `CNAME`-filen — slet/ret ikke) |
| DNS | CNAME-record: navn `overblik` → `kasperkrog92.github.io` |
| HTTPS | Cloudflare-proxyen serverer HTTPS til besøgende. **`http://` omdirigeres ikke** (målt 10-11-2026: HTTP 200). GitHub har ikke udstedt eget certifikat og kan ikke, så længe recorden er proxied, så "Enforce HTTPS" i Pages kan ikke slås til; løsningen er "Always Use HTTPS" i Cloudflare (SSL/TLS → Edge Certificates). |

**Ved ændring af css/js: bump `?v=` på begge links i `index.html`**, ellers kan
besøgende få ny HTML med gammel JS/CSS fra cachen (4 timer).
