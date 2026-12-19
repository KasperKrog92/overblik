"use strict";
/* Afgangsoverblik · Aarhus H — offentlig, statisk afgangstavle.

   Eneste datakilde er Rejseplanens HAFAS-endpoint, kaldt direkte fra browseren
   (CORS er åben). AR-DEP-tavlen er facit for afgangene; AR-ARR fanger
   indadgående aflysninger; JourneyGeoPos + JourneyDetails giver kørende togs
   forsinkelser og delvise aflysninger.

   Løb, MS, vagter, førernumre, depotkørsler og vendetid kom fra OnlinePlan,
   som lukkede 20-12-2026. Den gamle udgave ligger i hovedprojektets
   arkiv/onlineplan-sites/overblik-site/. */

/* ---------- små hjælpere ---------- */
const $ = (s) => document.querySelector(s);
/* Escaper også ' — alle title-attributter står i enkelte anførselstegn og får
   tekst fra Rejseplanen (retninger, stationsnavne). */
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const localISO = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const driftsdatoISO = (nu = new Date()) => { const d = new Date(nu.getTime()); d.setHours(d.getHours() - 4); return localISO(d); };
const nowMin = () => { const n = new Date(); let t = n.getHours() * 60 + n.getMinutes(); if (n.getHours() < 4) t += 1440; return t; };
const fmtHM = (t) => t == null ? "—" : String(Math.floor((t % 1440) / 60)).padStart(2, "0") + ":" + String(t % 1440 % 60).padStart(2, "0");

/* Rejseplanens retningsnavne: "Odder (Letbane)" -> "Odder" osv. */
const rpNavn = (n) => String(n || "").replace(/\s*\(Letbane\)\s*$/i, "")
  .replace(/^Aarhus Universitetshospital.*/i, "Universitetshospitalet");
/* Tognr.-kolonnen er skjult (Kasper 27-08-2026) men koden er bevaret —
   sæt VIS_TOGNR = true for at vise den igen. */
const VIS_TOGNR = false;

/* ---------- state ---------- */
const S = {
  tavle: [],           // flettede tavle-poster (AR-DEP facit for afgange)
  tog: [],             // JourneyGeoPos: kørende tog {jid, tognr?, forsinkelse_min, aflyst}
  him: [],             // driftsbeskeder fra Rejseplanen {key, head, text, start}
  detaljer: {},        // jid -> {ts, d: JourneyDetails {tognr, aflyst, aflyste_stop}} (cache)
  rtOk: false, rtSidst: null, rtFejl: null,
  sidsteDrift: driftsdatoISO(),
};

/* Netværkskald må aldrig hænge: et kald uden svar ville ellers blokere
   opdateringen for altid, mens timerne blev ved med at starte nye. */
const NET_TIMEOUT_MS = 10 * 1000;
function medTimeout(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), NET_TIMEOUT_MS);
  return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(t));
}
/* Højst én kørsel ad gangen: kaldes fn mens den kører, deles det igangværende
   løfte, så langsomme svar ikke kan overlappe og overskrive nyere data. */
function enAdGangen(fn) {
  let igang = null;
  return () => igang || (igang = fn().finally(() => { igang = null; }));
}

/* Realtid ældre end dette ignoreres helt (fx ved netværksudfald), så gamle
   forsinkelser og aflysninger ikke bliver hængende på skærmen. Korte udfald
   dækkes af de seneste data. */
const RT_MAX_ALDER_MS = 3 * 60 * 1000;
const rtFrisk = () => !!S.rtSidst && Date.now() - S.rtSidst.getTime() < RT_MAX_ALDER_MS;
const rtNu = () => (rtFrisk() ? { tavle: S.tavle, tog: S.tog } : { tavle: [], tog: [] });

/* ---------- Rejseplanen (HAFAS mgate, uofficielt — fejl håndteres blødt) ---------- */
const MGATE = "https://www.rejseplanen.dk/bin/iphone.exe";
const LID_AR = "A=1@L=860005301@";
const PROD_LETBANE = [{ type: "PROD", mode: "INC", value: 2048 }];

async function mgate(meth, req) {
  const body = {
    ver: "1.24", ext: "DK.11", lang: "dan",
    auth: { type: "AID", aid: "irkmpm9mdznstenr-android" },
    client: { id: "DK", type: "AND", name: "rejseplan", v: 100 },
    formatted: false,
    svcReqL: [{ meth, req }],
  };
  const r = await medTimeout(MGATE, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j = await r.json();
  const svc = (j.svcResL || [])[0] || {};
  if (j.err && j.err !== "OK") throw new Error("mgate: " + j.err);
  if (svc.err && svc.err !== "OK") throw new Error(meth + ": " + svc.err);
  return svc.res || {};
}

/* HAFAS-tid 'hhmmss' evt. med dagsoffset foran -> driftsminutter. */
function hafasMin(s) {
  if (!s || s.length < 6) return null;
  const dage = parseInt(s.slice(0, -6) || "0", 10);
  let m = dage * 1440 + parseInt(s.slice(-6, -4), 10) * 60 + parseInt(s.slice(-4, -2), 10);
  if (m < 240) m += 1440;      // efter midnat uden dagsoffset: hører til driftsdøgnet
  return m;
}

/* heleDoegn: hele driftsdøgnet fra kl. 04 (også kørte afgange) — bruges kun
   til at spore aflyst/tillyst, så en tillysning ≥ 1 time ude (D&G R5) også
   fanges, før afgangen når de næste 90 min. */
const TAVLE_DUR = 90;   // live-tavlens horisont i minutter
/* Perron fra tavlesvaret: feltet hedder dPltfS/aPltfS (planlagt) og
   dPltfR/aPltfR (ændret) og er et objekt {type:"PL", txt:"1"} — målt
   10-11-2026. Spor 0 på Aarhus H står som bogstavet "O". De ældre navne
   dPlatf* (ren tekst) læses også, hvis Rejseplanen skulle skifte tilbage. */
function perron(st, suffiks) {
  for (const felt of ["dPltf", "aPltf", "dPlatf", "aPlatf"]) {
    const p = st[felt + suffiks];
    const txt = p && typeof p === "object" ? p.txt : p;
    if (txt != null && String(txt).trim() !== "") {
      const s = String(txt).trim();
      return s.toUpperCase() === "O" ? "0" : s;
    }
  }
  return null;
}
async function hentTavle(typ, heleDoegn = false) {
  const res = await mgate("StationBoard", heleDoegn
    ? { type: typ, stbLoc: { lid: LID_AR }, jnyFltrL: PROD_LETBANE, maxJny: 500, dur: 1439,
        date: driftsdatoISO().replace(/-/g, ""), time: "040000" }
    : { type: typ, stbLoc: { lid: LID_AR }, jnyFltrL: PROD_LETBANE, maxJny: 60, dur: TAVLE_DUR });
  const prodL = (res.common || {}).prodL || [];
  const tavle = (res.jnyL || []).map((jny) => {
    const st = jny.stbStop || {};
    const prod = prodL[jny.prodX] || {};
    const plan = hafasMin(st.dTimeS || st.aTimeS);
    const rt = hafasMin(st.dTimeR || st.aTimeR);
    return {
      tognr: (prod.prodCtx || {}).num || null,
      jid: jny.jid || null,
      retning: rpNavn(jny.dirTxt),
      afg_plan: plan, afg_rt: rt,
      forsinkelse_min: plan != null && rt != null ? rt - plan : null,
      spor_plan: perron(st, "S"),
      spor_rt: perron(st, "R"),
      aflyst: !!(st.dCncl || st.aCncl || jny.isCncl),
      tavle: "AR-" + typ,
    };
  });
  tavle.him = (res.common || {}).himL || [];   // driftsbeskeder for turene på tavlen
  return tavle;
}

/* Driftsbeskeder (HIM): samme tekster som Rejseplanens egen infoskærm viser
   nederst. Følger med i StationBoard-svaret, så de koster ingen ekstra kald.
   Samme besked kommer igen for hver tur og kan have flere id'er, så der
   dedupliceres på teksten. Poster uden tekst er knyttet til enkelte afgange og
   udelades. Nyeste besked først: en aktuel driftsforstyrrelse går forud for en
   varslet ændring, der har ligget i ugevis. */
const rensHim = (s) => {
  const doc = new DOMParser().parseFromString(String(s || "").replace(/<br\s*\/?>/gi, " "), "text/html");
  return (doc.body.textContent || "").replace(/\s+/g, " ").trim();
};
function samlHim(raa) {
  const set = new Map();
  for (const h of raa) {
    if (h.act === false) continue;
    const head = rensHim(h.head), text = rensHim(h.text);
    if (!head && !text) continue;
    const start = String(h.sDate || "") + String(h.sTime || "").padStart(6, "0");
    const key = head + "|" + text;
    const eks = set.get(key);
    if (!eks || start > eks.start) set.set(key, { key, head, text, start });
  }
  return [...set.values()].sort((a, b) => (a.start < b.start ? 1 : a.start > b.start ? -1 : 0));
}

/* Fletning DEP+ARR — porteret fra rejseplanen._hent_tavler: afgangstavlen er
   facit for om AFGANGEN kører, ankomsttavlen for ANKOMSTEN. Uenige ender =
   delaflysning: afgangen kører, men entryet får ind_aflyst (+ ind_retning). */
function fletTavler(dep, arr) {
  const flet = new Map();
  for (const [typ, liste] of [["DEP", dep], ["ARR", arr]]) {
    for (const r of liste) {
      const key = r.tognr || r.jid || Math.random();
      const eks = flet.get(key);
      if (!eks) {
        r._dep = typ === "DEP" ? r.aflyst : null;
        r._arr = typ === "ARR" ? r.aflyst : null;
        r._arrRet = typ === "ARR" ? r.retning : null;
        flet.set(key, r);
      } else if (typ === "DEP") {
        eks._dep = !!eks._dep || r.aflyst;
      } else {
        eks._arr = !!eks._arr || r.aflyst;
        eks._arrRet = eks._arrRet || r.retning;
      }
    }
  }
  const ud = [];
  for (const r of flet.values()) {
    const { _dep, _arr, _arrRet } = r;
    delete r._dep; delete r._arr; delete r._arrRet;
    if (_dep == null) r.aflyst = !!_arr;          // kun set på ankomsttavlen
    else {
      r.aflyst = !!_dep;
      r.ind_aflyst = !!_arr && !_dep;
      if (r.ind_aflyst) r.ind_retning = _arrRet;
    }
    ud.push(r);
  }
  return ud;
}

async function hentGeoPos() {
  const res = await mgate("JourneyGeoPos", {
    maxJny: 60, onlyRT: false, jnyFltrL: PROD_LETBANE,
    rect: { llCrd: { x: 10050000, y: 55950000 }, urCrd: { x: 10950000, y: 56450000 } },
    ageOfReport: true,
  });
  return (res.jnyL || []).map((jny) => {
    let fors = null;
    const stopL = jny.stopL || [];
    for (let i = stopL.length - 1; i >= 0 && fors == null; i--) {
      for (const [p, r] of [["dTimeS", "dTimeR"], ["aTimeS", "aTimeR"]]) {
        const pm = hafasMin(stopL[i][p]), rm = hafasMin(stopL[i][r]);
        if (pm != null && rm != null) { fors = rm - pm; break; }
      }
    }
    return {
      jid: jny.jid || null,
      retning: rpNavn(jny.dirTxt),
      forsinkelse_min: fors,
      /* stopL er kun de ~4 nærmeste stop: ét aflyst stop dér er en DELVIS
         aflysning (fanges via JourneyDetails), ikke et aflyst tog. */
      aflyst: !!jny.isCncl || (stopL.length > 0 && stopL.every((s) => s.aCncl || s.dCncl)),
    };
  });
}

/* JourneyDetails pr. jid — for de kørende tog (GeoPos) OG de næste afgange på
   AR-DEP-tavlen (afkortede ture, 28-10-2026). Tognummeret ændrer sig aldrig,
   men delvise aflysninger kan komme til undervejs, så en post ældre end
   DETALJE_TTL_MS genhentes. Højst DETALJE_BUDGET kald pr. opdatering
   (parallelt); nye afgange på tavlen går forud for nye tog, og begge forud for
   genhentning. Ved fejl beholdes den gamle post. Ca. 30 ture à 5 min ≈ 6 kald
   pr. minut; budgettet giver op til 12. */
const DETALJE_TTL_MS = 5 * 60 * 1000;
const DETALJE_BUDGET = 8;
const DETALJE_TAVLE = 12;            // så mange kommende AR-afgange følges
async function hentDetaljer(geo, dep) {
  const nu = Date.now(), nm = nowMin();
  const tavle = dep.filter((r) => r.jid && !r.aflyst && r.afg_plan != null && r.afg_plan >= nm - 1)
    .sort((a, b) => a.afg_plan - b.afg_plan).slice(0, DETALJE_TAVLE).map((r) => r.jid);
  const nye = [], gamle = [];
  for (const jid of new Set(tavle.concat(geo.map((g) => g.jid)))) {
    if (!jid) continue;
    const c = S.detaljer[jid];
    if (!c) nye.push(jid);
    else if (nu - c.ts >= DETALJE_TTL_MS) gamle.push(jid);
  }
  gamle.sort((a, b) => S.detaljer[a].ts - S.detaljer[b].ts);    // ældste først
  await Promise.all(nye.concat(gamle).slice(0, DETALJE_BUDGET).map(detalje));
  const aktive = new Set(tavle.concat(geo.map((g) => g.jid)));  // afsluttede ture ud
  for (const jid of Object.keys(S.detaljer)) if (!aktive.has(jid)) delete S.detaljer[jid];
}

/* Afkortning efter Aarhus H ud fra stopforløbet: aflyste stop EFTER Aarhus H
   (dem passagererne her kan nå). Er de sidste stop aflyst, ender turen ved
   det sidste stop med ankomst — {til: "Hornslet"}; er kun mellemstop aflyst,
   er til null (springer over). Aflyste stop før Aarhus H er den indgående
   del og vises ikke her. */
function afkortning(d) {
  const stop = (d && d.stop) || [];
  const ar = stop.findIndex((s) => s.navn === "Aarhus H");
  if (ar < 0) return null;
  const efter = stop.slice(ar + 1);
  const aflyste = efter.filter((s) => s.ind).map((s) => s.navn);
  if (!aflyste.length) return null;
  let sidst = -1;
  for (let i = efter.length - 1; i >= 0; i--) if (!efter[i].ind) { sidst = i; break; }
  if (sidst < 0) return null;         // intet stop efter Aarhus H: hele afgangen er aflyst
  return { til: sidst < efter.length - 1 ? efter[sidst].navn : null, aflyste };
}

async function detalje(jid) {
  try {
    const res = await mgate("JourneyDetails", { jid, getPolyline: false });
    const jny = res.journey || {};
    const common = res.common || {};
    const prod = (common.prodL || [])[jny.prodX] || {};
    const locL = common.locL || [];
    const aflyste = [], stop = [];
    for (const s of jny.stopL || []) {
      const navn = rpNavn((locL[s.locX] || {}).name);
      stop.push({ navn, ind: !!s.aCncl, ud: !!s.dCncl });
      if ((s.aCncl || s.dCncl) && navn) aflyste.push(navn);
    }
    S.detaljer[jid] = { ts: Date.now(),
      d: { tognr: (prod.prodCtx || {}).num || null, aflyst: !!jny.isCncl, aflyste_stop: aflyste, stop } };
  } catch (e) { /* midlertidig fejl: behold evt. gammel post */ }
}

/* ---------- tillyst: aflyst → kører igen (Kasper 28-10-2026) ----------
   Rejseplanen markerer ikke en tillysning; den ses kun som at et tognummer,
   der stod aflyst, igen står som kørende. Siden husker derfor pr. driftsdøgn
   (localStorage, så det overlever genindlæsning), hvad den har set aflyst.
   Kun TOGNUMMER-skift tæller — ikke at et løb "kører igen" efter en aflyst
   periode: efter D&G aflyses i 1-timesblokke, og afgangene efter en blok står
   som kørende, selv om næste blok blot ikke er besluttet endnu.
   Aflysningen skal ses i TILLYST_BEKRAEFT opdateringer, så et enkelt
   fejlsvar fra Rejseplanen ikke giver udslag. At toget kører igen, kræver kun
   én opdatering (12-11-2026): rækken vises alligevel som kørende fra første
   svar, så mærket skal med med det samme og ikke en opdatering (~40 s) senere.
   Står toget aflyst igen i næste svar, nulstilles tælleren, og mærket
   forsvinder. Nøgle: "DEP|tognr" / "ARR|tognr". */
const TILLYST_BEKRAEFT = 2;
const TILLYST_KOERER = 1;
const SPOR_PREFIKS = "overblik.aflyst.";
const DAGSTAVLE_HVER = 3;            // hele døgnets tavler hver 3. opdatering (~2 min)
let spor = { dato: null, t: {} };    // t: nøgle -> {a: aflyst-observationer, k: kørende siden sidste aflyst}
let rtRunde = 0;

function sporNu() {
  const dato = driftsdatoISO();
  if (spor.dato === dato) return spor.t;
  spor = { dato, t: {} };
  try {
    spor.t = JSON.parse(localStorage.getItem(SPOR_PREFIKS + dato) || "{}") || {};
    for (let i = localStorage.length - 1; i >= 0; i--) {        // gamle døgn ud
      const k = localStorage.key(i);
      if (k && k.startsWith(SPOR_PREFIKS) && k !== SPOR_PREFIKS + dato) localStorage.removeItem(k);
    }
  } catch (e) { /* uden localStorage huskes kun i den kørende side */ }
  return spor.t;
}

/* Én observation pr. opdatering: alle tavler fra samme runde flettes først
   (aflyst på én af dem = aflyst), så to tavler ikke tæller som to runder. */
function noterAflysninger(lister) {
  const runde = new Map();
  for (const r of lister.flat()) {
    if (!r.tognr) continue;
    const k = r.tavle.slice(3) + "|" + r.tognr;
    runde.set(k, !!runde.get(k) || r.aflyst);
  }
  const t = sporNu();
  for (const [k, aflyst] of runde) {
    const e = t[k];
    if (aflyst) { t[k] = { a: (e ? e.a : 0) + 1, k: 0 }; }
    else if (e && e.a) e.k++;
  }
  try { localStorage.setItem(SPOR_PREFIKS + spor.dato, JSON.stringify(t)); } catch (e) {}
}

const erTillyst = (typ, tognr) => {
  const e = tognr && sporNu()[typ + "|" + tognr];
  return !!e && e.a >= TILLYST_BEKRAEFT && e.k >= TILLYST_KOERER;
};

const hentRt = enAdGangen(async () => {
  try {
    const doegn = rtRunde++ % DAGSTAVLE_HVER === 0;
    const [dep, arr, geo, dDep, dArr] = await Promise.all([hentTavle("DEP"), hentTavle("ARR"), hentGeoPos(),
      /* døgntavlerne er kun til sporingen: fejler de, kører resten videre */
      doegn ? hentTavle("DEP", true).catch(() => []) : [],
      doegn ? hentTavle("ARR", true).catch(() => []) : []]);
    noterAflysninger([dep, arr, dDep, dArr]);
    await hentDetaljer(geo, dep);
    for (const g of geo) {                          // tognr på kørende tog (cachet)
      const c = g.jid && S.detaljer[g.jid];
      if (c) { g.tognr = c.d.tognr; g.aflyste_stop = c.d.aflyste_stop; g.aflyst = g.aflyst || c.d.aflyst; }
    }
    S.him = samlHim(dep.him.concat(arr.him));
    S.tavle = fletTavler(dep, arr);
    S.tog = geo;
    S.rtOk = true; S.rtFejl = null;
    S.rtSidst = new Date();
  } catch (e) {
    S.rtOk = false;
    S.rtFejl = String(e.message || e);
  }
});

/* De næste (højst 12) afgange fra afgangstavlen, tidligste først. */
function kommendeAfgange(rt) {
  const nm = nowMin();
  return rt.tavle.filter((x) => x.tavle === "AR-DEP" && x.afg_plan != null && x.afg_plan >= nm - 1)
    .sort((a, b) => a.afg_plan - b.afg_plan).slice(0, MAKS_RAEKKER);
}

/* ---------- rendering ---------- */
/* Forsinkelses-mærkets farvetrin (Kasper 18-11-2026): små forsinkelser må ikke
   fylde lige så meget som aflysninger. Under FORSINKET_MIN = dæmpet/neutral,
   4-9 min = orange, 10+ min = rød (som AFLYST). */
const FORSINKET_MIN = 4;
const FORSINKET_STOR = 10;
const delayKlasse = (n) => n >= FORSINKET_STOR ? "d3" : n >= FORSINKET_MIN ? "d2" : "d1";
const L2_ENDER = ["Mårslet", "Odder", "Universitetshospitalet", "Lystrup", "Lisbjergskolen"];

function buildBoard() {
  renderBeskeder();                 // før rækkerne: trimRows skal kende bannerets højde
  const board = $("#board");
  const rt = rtNu();                // tom hvis realtiden er forældet
  const rtTog = new Map(rt.tog.filter((x) => x.tognr).map((x) => [String(x.tognr), x]));
  const afgange = kommendeAfgange(rt);

  let html = "<thead><tr><th class='c-linje'>Linje</th><th class='num c-afgang'>Afgang</th><th class='c-til'>Til</th>" +
    (VIS_TOGNR ? "<th class='c-tognr'>Tognr.</th>" : "") +
    "<th class='num c-spor'>Spor</th></tr></thead><tbody>";

  for (const a of afgange) {
    const linje = L2_ENDER.includes(a.retning) ? "L2" : "L1";
    const tog = a.tognr ? rtTog.get(String(a.tognr)) : null;
    /* Forsinkelse: afgangens egen prognose fra tavlen er facit; ellers det
       kørende tog med samme tognummer. */
    const kilde = a.forsinkelse_min != null ? a : tog;
    const delay = kilde && Number.isFinite(kilde.forsinkelse_min) ? kilde.forsinkelse_min : 0;
    /* Indgående aflyst, afgangen kører: afgangen er tillyst fra Aarhus H. */
    const indAflyst = !!a.ind_aflyst && !a.aflyst;
    /* Afkortning/overspringning efter Aarhus H fra afgangens egne turdetaljer.
       Findes de, er de facit; ellers bruges det kørende togs aflyste stop. */
    const det = a.jid ? S.detaljer[a.jid] : null;
    const aft = det && !a.aflyst ? afkortning(det.d) : null;
    const togStop = !det && tog && !tog.aflyst ? tog.aflyste_stop || [] : [];
    const sprunget = aft ? aft.aflyste : togStop;
    const delvist = !a.aflyst && sprunget.length > 0;
    const tillyst = !a.aflyst && erTillyst("DEP", a.tognr);
    const tid = fmtHM(a.afg_plan);

    /* Afgang-kolonnen viser ALTID den planlagte tid som det store tal (Kasper
       28-08-2026); AFLYST, TILLYST og "+N min" står som mærker ved siden af. */
    const forsinket = delay > 0 ? "<small class='" + delayKlasse(delay) + "'>+" + delay + " min</small>" : "";
    const dep = a.aflyst
      ? "<span class='cancelled-departure'><strong>AFLYST</strong><time class='planned'>" + tid + "</time></span>"
      : tillyst
        ? "<span class='reinstated-departure'><small>TILLYST</small><strong>" + tid + "</strong></span>" + forsinket
        : forsinket
          ? "<span class='delayed-departure'>" + forsinket + "<strong>" + tid + "</strong></span>"
          : "<strong>" + tid + "</strong>";
    const titel = [tillyst ? "Afgangen var aflyst og er tillyst igen." : "",
      !a.aflyst && delay > 0 ? "Forsinket " + delay + " min, forventet afgang " + fmtHM(a.afg_plan + delay) + "." : "",
    ].filter(Boolean).join(" ");

    const note = indAflyst
      ? "<small class='tillysttext' title='" + esc("Delaflysning: den indgående tur"
          + (a.ind_retning ? " fra " + a.ind_retning : "") + " er aflyst, men afgangen mod "
          + a.retning + " er tillyst.") + "'>Tillyst fra Aarhus H</small>"
      : delvist && !(aft && aft.til)      // afkortet: står som "(Hornslet)" efter endestationen
        ? "<small class='canceltext' title='" + esc("Springer over: " + sprunget.join(", ")) + "'>Delvist aflyst</small>"
        : "";
    /* Afkortet tur (Kasper 28-10-2026): "Grenaa (Hornslet)" — planlagt
       endestation først, det sted toget faktisk vender i parentes. */
    const til = esc(a.retning || "?") + (aft && aft.til
      ? " <span class='afkortet' title='" + esc("Kører kun til " + aft.til + ". Aflyst: " + aft.aflyste.join(", ")) +
        "'>(" + esc(aft.til) + ")</span>" : "");
    /* Rejseplanens perron er facit (ændret før planlagt). Mangler feltet, går
       sydgående L2 mod Mårslet/Odder fra spor 0 og øvrige fra spor 1. */
    const spor = a.spor_rt || a.spor_plan || (["Mårslet", "Odder"].includes(a.retning) ? "0" : "1");

    html += "<tr class='" + (a.aflyst ? "cancelled" : delvist ? "partial" : "") + "'>" +
      "<td><span class='infoline " + linje.toLowerCase() + "'>" + linje + "</span></td>" +
      "<td class='departure num tnum'" + (titel ? " title='" + esc(titel) + "'" : "") + ">" + dep + "</td>" +
      "<td class='destination'>" + til + note + "</td>" +
      (VIS_TOGNR ? "<td class='train tnum'>" + esc(a.tognr || "—") + "</td>" : "") +
      "<td class='track num tnum'>" + esc(spor) + "</td></tr>";
  }
  if (!afgange.length) {
    html += "<tr><td colspan='" + (VIS_TOGNR ? 5 : 4) + "' class='infoempty'>" +
      (rtFrisk() ? "Ingen afgange fra Aarhus H de næste " + TAVLE_DUR + " minutter."
        : "Afgangene kan ikke hentes fra Rejseplanen lige nu. Siden prøver igen af sig selv.") + "</td></tr>";
  }
  board.innerHTML = html + "</tbody>";
  trimRows();
  buildStatus();
}

/* Aldrig lodret scrollbar (Kasper 27-08-2026): passer alle rækker ikke i
   højden (fx ved kraftig zoom), fjernes de bagerste til tavlen går op —
   antallet af viste afgange tilpasser sig i stedet for at scrolle. */
/* Tabellen fylder højden (height:100%), så rækkerne strækkes. Med få afgange
   sidst på driftsdøgnet blev hver række flere gange så høj som normalt (Kasper
   01-12-2026). Rækkehøjden lægges derfor maks. på den højde, rækkerne har på en
   fuld tavle med MAKS_RAEKKER afgange; resten af skærmen står tom under tavlen. */
const MAKS_RAEKKER = 12;
function trimRows() {
  const scroll = $(".infoscroll"), body = $("#board tbody"), table = $("#board");
  if (!scroll || !body || !table) return;
  table.style.height = "";        // nulstil før måling (resize/genbyg)
  let vagt = 0;   // værn mod uendelig løkke hvis én række aldrig kan passe
  while (scroll.scrollHeight > scroll.clientHeight + 1 && body.rows.length > 1 && vagt++ < 20)
    body.deleteRow(body.rows.length - 1);
  /* Kun når der reelt er få afgange: er der beskåret rækker, fordi skærmen ikke
     kan rumme 12, skal tavlen fortsat fylde hele højden (ellers et tomt bånd). */
  if (!vagt && body.rows.length < MAKS_RAEKKER) {
    const head = table.tHead ? table.tHead.offsetHeight : 0;
    const maksRaekke = (scroll.clientHeight - head) / MAKS_RAEKKER;
    table.style.height = Math.min(scroll.clientHeight, head + body.rows.length * maksRaekke) + "px";
  }
}

/* ---------- driftsbeskeder nederst på tavlen (Kasper 05-11-2026) ----------
   Foldet ud: hele beskeden. Foldet sammen: én smal linje med overskriften, så
   tavlen får rækkerne tilbage. Valget gemmes pr. skærm og overlever det natlige
   reload. En ny eller ændret besked folder banneret ud af sig selv og vises
   først; sete beskeder huskes (beskedSet), så hverken et reload eller en besked,
   der forsvinder fra tavlen og kommer igen uændret, åbner det. Flere beskeder skifter på tur;
   de ligger oven i hinanden i samme gittercelle, så banneret altid er lige så
   højt som den længste, og rækkerne ikke hopper ved hvert skift. Forældet
   realtid skjuler beskederne, så en afsluttet driftsforstyrrelse ikke hænger.
   Pilene (ved hover, kun foldet ud) skifter besked i hånden og holder den valgte
   besked i BESKED_PAUSE_MS, før det automatiske skift fortsætter. */
const BESKED_SKIFT_MS = 15 * 1000;
const BESKED_PAUSE_MS = 2 * 60 * 1000;
let beskedNoegle = null, beskedIdx = 0, beskedPauseTil = 0;

const BESKED_HUSK = 50;              // så mange sete beskeder huskes pr. skærm

const beskedFoldet = () => {
  try { return localStorage.getItem("beskedFoldet") === "1"; } catch (e) { return false; }
};

/* Returnerer de beskeder, skærmen ikke har set før, og husker dem. Første gang
   (ingen husket liste) tæller intet som nyt, så en allerede foldet skærm ikke
   springer op ved opdatering af siden. */
function noterNyeBeskeder(liste) {
  let sete = null;
  try { sete = JSON.parse(localStorage.getItem("beskedSet")); } catch (e) {}
  const foerste = !Array.isArray(sete);
  const kendte = new Set(foerste ? [] : sete);
  const nye = liste.filter((b) => !kendte.has(b.key));
  if (nye.length) {
    const ny = [...kendte, ...nye.map((b) => b.key)].slice(-BESKED_HUSK);
    try { localStorage.setItem("beskedSet", JSON.stringify(ny)); } catch (e) {}
  }
  return foerste ? [] : nye;
}

function renderBeskeder() {
  const el = $("#besked"), liste = rtFrisk() ? S.him : [];
  const noegle = liste.map((b) => b.key).join("\n");
  if (noegle !== beskedNoegle) {
    /* Samme besked bliver stående, hvis listen ændrer sig omkring den. Er den
       væk, starter visningen forfra, og en evt. pause ophæves. */
    const forrige = beskedNoegle ? beskedNoegle.split("\n")[beskedIdx] : null;
    beskedIdx = liste.findIndex((b) => b.key === forrige);
    if (beskedIdx < 0) { beskedIdx = 0; beskedPauseTil = 0; }
    const nye = noterNyeBeskeder(liste);
    if (nye.length && beskedFoldet()) {
      try { localStorage.setItem("beskedFoldet", "0"); } catch (e) {}
      beskedIdx = liste.indexOf(nye[0]);     // listen er sorteret med nyeste først
      beskedPauseTil = Date.now() + BESKED_SKIFT_MS;   // vises mindst ét helt skift
    }
    beskedNoegle = noegle;
    $("#beskedTekst").innerHTML = liste.map((b) => "<div class='infomsg-item'>" +
      (b.head ? "<strong>" + esc(b.head) + "</strong>" : "") +
      (b.text ? "<p>" + esc(b.text) + "</p>" : "") + "</div>").join("");
  }
  el.hidden = !liste.length;
  el.classList.toggle("collapsed", beskedFoldet());
  const knap = $("#beskedKnap"), foldet = beskedFoldet();
  knap.textContent = foldet ? "▴" : "▾";
  knap.setAttribute("aria-expanded", String(!foldet));
  knap.title = foldet ? "Vis hele beskeden" : "Fold beskeden sammen";
  knap.setAttribute("aria-label", knap.title);
  visBesked();
}

function visBesked() {
  const dele = $("#beskedTekst").children;
  for (let i = 0; i < dele.length; i++) dele[i].classList.toggle("active", i === beskedIdx);
  $("#beskedSide").textContent = dele.length > 1 ? (beskedIdx + 1) + "/" + dele.length : "";
  $("#beskedForrige").hidden = $("#beskedNaeste").hidden = dele.length < 2;
}

function skiftBesked(retning) {
  const n = $("#beskedTekst").children.length;
  if (n < 2) return;
  beskedIdx = (beskedIdx + retning + n) % n;
  visBesked();
}

function initBeskeder() {
  $("#besked").addEventListener("click", () => {
    if (String(getSelection())) return;      // markering af tekst er ikke et klik
    try { localStorage.setItem("beskedFoldet", beskedFoldet() ? "0" : "1"); } catch (e) {}
    buildBoard();                            // rækkeantallet følger bannerets højde
  });
  for (const [id, retning] of [["#beskedForrige", -1], ["#beskedNaeste", 1]]) {
    $(id).addEventListener("click", (e) => {
      e.stopPropagation();                   // pilen må ikke folde banneret sammen
      beskedPauseTil = Date.now() + BESKED_PAUSE_MS;
      skiftBesked(retning);
    });
  }
  setInterval(() => {
    if (Date.now() >= beskedPauseTil) skiftBesked(1);
  }, BESKED_SKIFT_MS);
}

/* Ingen synlig statuslinje (fjernet 27-08-2026) — status ligger i stedet som
   tooltip på uret, så den stadig kan findes ved hover uden at fylde noget. */
function buildStatus() {
  const sidst = S.rtSidst ? S.rtSidst.toLocaleTimeString("da-DK") : null;
  $("#clock").title = S.rtOk && sidst
    ? "Realtid: Rejseplanen · opdateret " + sidst
    : rtFrisk()
      ? "OBS: seneste realtidsopdatering fejlede. Viser realtid fra " + sidst
      : "OBS: realtid utilgængelig" + (sidst ? " (sidst " + sidst + ")" : "");
}

const DATO_FMT = new Intl.DateTimeFormat("da-DK", { weekday: "long", day: "numeric", month: "long" });
let visKlokke = null;
function tickClock() {
  const n = new Date();
  const klokke = String(n.getHours()).padStart(2, "0") + ":" + String(n.getMinutes()).padStart(2, "0");
  if (klokke !== visKlokke) {
    visKlokke = klokke;
    $("#clock").textContent = klokke;
    $("#date").textContent = DATO_FMT.format(n);
  }
  if (driftsdatoISO() !== S.sidsteDrift) nytDriftsdoegn();
}

/* Nyt driftsdøgn (kl. 04): genindlæs siden, så et evt. nyt deploy samles op — kiosk-skærmen kører i ugevis uden betjening. Genindlæs KUN når
   siden kan nås: et reload uden net giver browserens fejlside, hvor intet
   script kører, og skærmen står død. Uden net forsøges igen om et minut.

   REGEL (Kasper 10-11-2026): siden må ALDRIG kræve, at nogen rører den, for at
   blive opdateret. Et nyt deploy samles derfor altid op ved døgnskiftet.

   ⛶-fuldskærm (browserens Fullscreen API) overlever ikke et reload, og siden
   kan ikke selv gå i fuldskærm igen uden et klik. Den eneste undtagelse fra
   genindlæsningen er derfor: siden står i ⛶-fuldskærm, OG sidens HTML er
   bevist uændret siden indlæsningen (css/js skifter altid ?v= i HTML'en, så
   uændret HTML = intet nyt deploy). Så er der intet at samle op, døgnet
   skiftes i den kørende side (sporingen nulstiller sig selv pr. driftsdato), og fuldskærmen bevares. Er der deployet nyt, genindlæses der —
   også i fuldskærm, som så forlades. Kan det ikke afgøres, genindlæses der.
   F11/kiosk-tilstand er browserens egen fuldskærm: den overlever reload. */
async function hentSide() {
  const r = await medTimeout(location.href, { cache: "no-store" });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return { tekst: await r.text(), aendret: Date.parse(r.headers.get("last-modified") || "") };
}
/* Sidens HTML, som den så ud ved indlæsningen — kun gemt, når svaret har samme
   Last-Modified som det indlæste dokument. Ellers kan et deploy være landet
   mellem indlæsningen og denne hentning, og så er sammenligningsgrundlaget
   ukendt (null = genindlæs altid ved døgnskiftet). */
let sideVedStart = null;
hentSide().then((s) => {
  if (s.aendret === new Date(document.lastModified).getTime()) sideVedStart = s.tekst;
}).catch(() => {});

let naesteGenindlaes = 0;
async function nytDriftsdoegn() {
  if (Date.now() < naesteGenindlaes) return;
  naesteGenindlaes = Date.now() + 60 * 1000;
  try {
    const side = await hentSide();
    const uaendret = sideVedStart != null && side.tekst === sideVedStart;
    if (document.fullscreenElement && uaendret) {
      S.sidsteDrift = driftsdatoISO();
      opdater();
      return;
    }
    location.reload();
    return;
  } catch (e) { /* offline: prøv igen om et minut */ }
}

/* ---------- opstart & timere ---------- */
async function opdater() {
  await hentRt();
  buildBoard();
}

/* ---------- udseende: lys/mørk efter klokken + sol/måne-toggle ----------
   Skema (Kasper 28-08-2026): mørk tilstand fra kl. 20:00, lys fra kl. 05:40.
   Skiftet er ØJEBLIKKELIGT (05-09-2026: den gradvise 10 min-overgang med
   interpolerede farve-tokens er fjernet — den så ikke godt ud på skærmen).
   data-theme på :root styrer alle tokens i overblik.css (inkl. logoet via
   --moerk). Head-scriptet i index.html sætter samme klokke-tema før første
   maling mod blink. Et klik på sol/måne gælder til næste planlagte skifte;
   ?tema=moerk|lys fastlåser valget og slår skemaet fra (gemmes som "temaFast"
   i localStorage; ?tema=auto fjerner låsen igen). */
const TEMA_MOERK_FRA = 20 * 60;     // mørk fra 20:00
const TEMA_LYS_FRA = 5 * 60 + 40;   // lys fra 05:40
const temaFast = () => {
  try { const t = localStorage.getItem("temaFast"); return t === "light" || t === "dark" ? t : null; }
  catch (e) { return null; }
};
const moerkNu = () => {
  const t = document.documentElement.getAttribute("data-theme");
  return t ? t === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
};
const klokkeMin = () => { const n = new Date(); return n.getHours() * 60 + n.getMinutes(); };

/* Planlagt fase efter klokken: "dark" 20:00–05:40, ellers "light". */
const temaFase = (min) => (min >= TEMA_MOERK_FRA || min < TEMA_LYS_FRA ? "dark" : "light");

let temaManuel = null;   // fasen da der blev klikket — valget gælder til fasen skifter
function tickTema() {
  if (temaFast()) return;
  const fase = temaFase(klokkeMin());
  if (temaManuel != null) {
    if (fase === temaManuel) return;   // planlagt skifte ikke nået endnu
    temaManuel = null;
  }
  if (document.documentElement.getAttribute("data-theme") !== fase) {
    document.documentElement.setAttribute("data-theme", fase);
    opdaterTemaIkon();
  }
}

function opdaterTemaIkon() {
  const btn = $("#themeBtn");
  btn.textContent = moerkNu() ? "☀" : "☾";
  const til = moerkNu() ? "lys" : "mørk";
  btn.title = "Skift til " + til + " tilstand";
  btn.setAttribute("aria-label", "Skift til " + til + " tilstand");
}
function initTheme() {
  const p = new URLSearchParams(location.search).get("tema");
  const valg = { moerk: "dark", dark: "dark", lys: "light", light: "light" }[p];
  try {
    if (valg) localStorage.setItem("temaFast", valg);
    else if (p === "auto") localStorage.removeItem("temaFast");
    localStorage.removeItem("tema");   // nøglen fra før skemaet (28-08-2026)
  } catch (e) {}
  const fast = temaFast();
  if (fast) document.documentElement.setAttribute("data-theme", fast);
  else document.documentElement.setAttribute("data-theme", temaFase(klokkeMin()));
  opdaterTemaIkon();
  $("#themeBtn").addEventListener("click", () => {
    temaManuel = temaFase(klokkeMin());
    document.documentElement.setAttribute("data-theme", moerkNu() ? "light" : "dark");
    try { if (temaFast()) localStorage.setItem("temaFast", moerkNu() ? "dark" : "light"); } catch (e) {}
    opdaterTemaIkon();
  });
}

/* Fuldskærms- og temaknappen fader væk i ro og vises ved musebevægelse —
   porteret fra view-tabel.js' showInfoFullscreenControl (1,6 s), men aktiv
   hele tiden, så kioskskærmen står helt ren. */
let uiFadeTimer = null;
function visUiKnapper() {
  const board = $(".infoboard");
  board.classList.add("ui-visible");
  clearTimeout(uiFadeTimer);
  uiFadeTimer = setTimeout(() => board.classList.remove("ui-visible"), 1600);
}

function initFullscreen() {
  const btn = $("#fullscreen");
  btn.addEventListener("click", () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  });
  document.addEventListener("fullscreenchange", () => {
    btn.textContent = document.fullscreenElement ? "↙" : "⛶";
  });
}

initTheme();
initFullscreen();
initBeskeder();
for (const ev of ["mousemove", "pointerdown", "touchstart"])
  document.addEventListener(ev, visUiKnapper, { passive: true });
/* Skrifter kan lande efter første render og ændre rækkehøjderne — efterbeskær. */
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => trimRows());
tickClock();
opdater();
setInterval(tickClock, 1000);
setInterval(tickTema, 5 * 1000);                       // planlagt lys/mørk-skifte (øjeblikkeligt)
let resizeTimer = null;   // zoom udløser resize: genbyg så rækkeantallet passer
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(buildBoard, 200); });
/* Realtid. En skjult fane (minimeret, i baggrunden) henter ikke: ellers bliver
   den ved med at kalde Rejseplanen ca. én gang i minuttet. Når fanen vises
   igen, henter visibilitychange-lytteren nedenfor straks friske data. */
setInterval(() => { if (!document.hidden) opdater(); }, 40 * 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) opdater(); });
