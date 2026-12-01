// Special calendars (moon, sky, photography…) for the web and desktop apps.
// Same formulas as the iPhone app (C8Calendar/Model/Astronomy.swift + SpecialCalendars.swift), after Meeus,
// "Astronomical Algorithms". Calculated locally; events are read-only and never uploaded.
(function (global) {
  "use strict";
  const R = Math.PI / 180, sinD = x => Math.sin(x * R), cosD = x => Math.cos(x * R);
  const dateFromJDE = jde => new Date((jde - 2440587.5) * 864e5 - 69000);
  const jdOf = d => +d / 864e5 + 2440587.5;

  // ---------- moon phases (ch. 49) ----------
  const PHASES = [["New Moon", "🌑"], ["First Quarter", "🌓"], ["Full Moon", "🌕"], ["Last Quarter", "🌗"]];
  function args(k) {
    const T = k / 1236.85, T2 = T * T, T3 = T2 * T, T4 = T3 * T;
    return { T, E: 1 - 0.002516 * T - 0.0000074 * T2,
      M: 2.5534 + 29.10535670 * k - 0.0000014 * T2 - 0.00000011 * T3,
      Mp: 201.5643 + 385.81693528 * k + 0.0107582 * T2 + 0.00001238 * T3 - 0.000000058 * T4,
      F: 160.7108 + 390.67050284 * k - 0.0016118 * T2 - 0.00000227 * T3 + 0.000000011 * T4,
      Om: 124.7746 - 1.56375588 * k + 0.0020672 * T2 + 0.00000215 * T3 };
  }
  function meanPhase(k) { const T = k / 1236.85, T2 = T * T; return 2451550.09766 + 29.530588861 * k + 0.00015437 * T2 - 0.000000150 * T2 * T + 0.00000000073 * T2 * T2; }
  function phaseJDE(k, p) {
    const { E, M, Mp, F, Om } = args(k);
    let c;
    if (p === 0 || p === 2) {
      const n = p === 0;
      c = (n ? -0.40720 : -0.40614) * sinD(Mp) + (n ? 0.17241 : 0.17302) * E * sinD(M) + (n ? 0.01608 : 0.01614) * sinD(2 * Mp)
        + (n ? 0.01039 : 0.01043) * sinD(2 * F) + (n ? 0.00739 : 0.00734) * E * sinD(Mp - M) - (n ? 0.00514 : 0.00515) * E * sinD(Mp + M)
        + (n ? 0.00208 : 0.00209) * E * E * sinD(2 * M) - 0.00111 * sinD(Mp - 2 * F) - 0.00057 * sinD(Mp + 2 * F) + 0.00056 * E * sinD(2 * Mp + M)
        - 0.00042 * sinD(3 * Mp) + 0.00042 * E * sinD(M + 2 * F) + 0.00038 * E * sinD(M - 2 * F) - 0.00024 * E * sinD(2 * Mp - M) - 0.00017 * sinD(Om)
        - 0.00007 * sinD(Mp + 2 * M) + 0.00004 * sinD(2 * Mp - 2 * F) + 0.00004 * sinD(3 * M) + 0.00003 * sinD(Mp + M - 2 * F)
        + 0.00003 * sinD(2 * Mp + 2 * F) - 0.00003 * sinD(Mp + M + 2 * F) + 0.00003 * sinD(Mp - M + 2 * F) - 0.00002 * sinD(Mp - M - 2 * F)
        - 0.00002 * sinD(3 * Mp + M) + 0.00002 * sinD(4 * Mp);
    } else {
      c = -0.62801 * sinD(Mp) + 0.17172 * E * sinD(M) - 0.01183 * E * sinD(Mp + M) + 0.00862 * sinD(2 * Mp) + 0.00804 * sinD(2 * F)
        + 0.00454 * E * sinD(Mp - M) + 0.00204 * E * E * sinD(2 * M) - 0.00180 * sinD(Mp - 2 * F) - 0.00070 * sinD(Mp + 2 * F) - 0.00040 * sinD(3 * Mp)
        - 0.00034 * E * sinD(2 * Mp - M) + 0.00032 * E * sinD(M + 2 * F) + 0.00032 * E * sinD(M - 2 * F) - 0.00028 * E * E * sinD(Mp + 2 * M)
        + 0.00027 * E * sinD(2 * Mp + M) - 0.00017 * sinD(Om) - 0.00005 * sinD(Mp - M - 2 * F) + 0.00004 * sinD(2 * Mp + 2 * F)
        - 0.00004 * sinD(Mp + M + 2 * F) + 0.00004 * sinD(Mp - 2 * M) + 0.00003 * sinD(Mp + M - 2 * F) + 0.00003 * sinD(3 * M)
        + 0.00002 * sinD(2 * Mp - 2 * F) + 0.00002 * sinD(Mp - M + 2 * F) - 0.00002 * sinD(3 * Mp + M);
      const W = 0.00306 - 0.00038 * E * cosD(M) + 0.00026 * cosD(Mp) - 0.00002 * cosD(Mp - M) + 0.00002 * cosD(Mp + M) + 0.00002 * cosD(2 * F);
      c += p === 1 ? W : -W;
    }
    return meanPhase(k) + c;
  }
  function phases(from, to) {
    let k = Math.floor((jdOf(from) - 2451545) / 365.25 * 12.3685) - 1;
    const out = [];
    for (;;) {
      for (let p = 0; p < 4; p++) {
        const kk = k + p * 0.25, d = dateFromJDE(phaseJDE(kk, p));
        if (d >= to) return out;
        if (d >= from) out.push({ phase: p, date: d, k: kk });
      }
      k++;
    }
  }

  // ---------- eclipses (ch. 54) ----------
  function eclipse(k) {
    const { T, E, M, Mp, F, Om } = args(k);
    if (Math.abs(sinD(F)) > 0.36) return null;
    const solar = Math.abs(k - Math.round(k)) < 1e-9;
    const F1 = F - 0.02665 * sinD(Om), A1 = 299.77 + 0.107408 * k - 0.009173 * T * T;
    let t = solar ? -0.4075 * sinD(Mp) + 0.1721 * E * sinD(M) : -0.4065 * sinD(Mp) + 0.1727 * E * sinD(M);
    t += 0.0161 * sinD(2 * Mp) - 0.0097 * sinD(2 * F1) + 0.0073 * E * sinD(Mp - M) - 0.0050 * E * sinD(Mp + M) - 0.0023 * sinD(Mp - 2 * F1)
      + 0.0021 * E * sinD(2 * M) + 0.0012 * sinD(Mp + 2 * F1) + 0.0006 * E * sinD(2 * Mp + M) - 0.0004 * sinD(3 * Mp) - 0.0003 * E * sinD(M + 2 * F1)
      + 0.0003 * sinD(A1) - 0.0002 * E * sinD(M - 2 * F1) - 0.0002 * E * sinD(2 * Mp - M) - 0.0002 * sinD(Om);
    const P = 0.2070 * E * sinD(M) + 0.0024 * E * sinD(2 * M) - 0.0392 * sinD(Mp) + 0.0116 * sinD(2 * Mp) - 0.0073 * E * sinD(Mp + M) + 0.0067 * E * sinD(Mp - M) + 0.0118 * sinD(2 * F1);
    const Q = 5.2207 - 0.0048 * E * cosD(M) + 0.0020 * E * cosD(2 * M) - 0.3299 * cosD(Mp) - 0.0060 * E * cosD(Mp + M) + 0.0041 * E * cosD(Mp - M);
    const W = Math.abs(cosD(F1)), g = (P * cosD(F1) + Q * sinD(F1)) * (1 - 0.0048 * W);
    const u = 0.0059 + 0.0046 * E * cosD(M) - 0.0182 * cosD(Mp) + 0.0004 * cosD(2 * Mp) - 0.0005 * cosD(M + Mp);
    const when = dateFromJDE(meanPhase(k) + t), ag = Math.abs(g);
    if (solar) {
      if (ag > 1.5433 + u) return null;
      if (ag < 0.9972) return { kind: u < 0 ? "Total Solar Eclipse" : u > 0.0047 ? "Annular Solar Eclipse" : (u < 0.00464 * Math.sqrt(1 - g * g) ? "Hybrid Solar Eclipse" : "Annular Solar Eclipse"), date: when };
      return { kind: "Partial Solar Eclipse", date: when };
    }
    const umbral = (1.0128 - u - ag) / 0.5450, pen = (1.5573 + u - ag) / 0.5450;
    if (umbral >= 1) return { kind: "Total Lunar Eclipse", date: when };
    if (umbral > 0) return { kind: "Partial Lunar Eclipse", date: when };
    if (pen > 0) return { kind: "Penumbral Lunar Eclipse", date: when };
    return null;
  }

  // ---------- moon distance (ch. 47, main terms) ----------
  function moonDistanceKm(d) {
    const T = (jdOf(d) + 69 / 86400 - 2451545) / 36525, T2 = T * T, T3 = T2 * T, T4 = T3 * T;
    const D = 297.8501921 + 445267.1114034 * T - 0.0018819 * T2 + T3 / 545868 - T4 / 113065000;
    const M = 357.5291092 + 35999.0502909 * T - 0.0001536 * T2 + T3 / 24490000;
    const Mp = 134.9633964 + 477198.8675055 * T + 0.0087414 * T2 + T3 / 69699 - T4 / 14712000;
    const F = 93.2720950 + 483202.0175233 * T - 0.0036539 * T2 - T3 / 3526000 + T4 / 863310000;
    const E = 1 - 0.002516 * T - 0.0000074 * T2;
    const s = -20905355 * cosD(Mp) - 3699111 * cosD(2 * D - Mp) - 2955968 * cosD(2 * D) - 569925 * cosD(2 * Mp) + 48888 * E * cosD(M)
      - 3149 * cosD(2 * F) + 246158 * cosD(2 * D - 2 * Mp) - 152138 * E * cosD(2 * D - M - Mp) - 170733 * cosD(2 * D + Mp) - 204586 * E * cosD(2 * D - M)
      - 129620 * E * cosD(M - Mp) + 108743 * cosD(D) + 104755 * E * cosD(M + Mp) + 10321 * cosD(2 * D - 2 * F) + 79661 * cosD(Mp - 2 * F)
      - 34782 * cosD(4 * D - Mp) - 23210 * cosD(3 * Mp) - 21636 * cosD(4 * D - 2 * Mp) + 24208 * E * cosD(2 * D + M - Mp) + 30824 * E * cosD(2 * D + M)
      - 8379 * cosD(D - Mp) - 16675 * E * cosD(D + M) - 12831 * E * cosD(2 * D - M + Mp) - 10445 * cosD(2 * D + 2 * Mp) - 11650 * cosD(4 * D)
      + 14403 * cosD(2 * D - 3 * Mp) - 7003 * E * cosD(M - 2 * Mp) + 10056 * E * cosD(2 * D - M - 2 * Mp) + 6322 * cosD(D + Mp) - 9884 * E * E * cosD(2 * D - 2 * M);
    return 385000.56 + s / 1000;
  }

  // ---------- seasons (ch. 27) ----------
  const SEASONS = ["March Equinox", "June Solstice", "September Equinox", "December Solstice"];
  const ST = [[485, 324.96, 1934.136], [203, 337.23, 32964.467], [199, 342.08, 20.186], [182, 27.85, 445267.112], [156, 73.14, 45036.886], [136, 171.52, 22518.443],
    [77, 222.54, 65928.934], [74, 296.72, 3034.906], [70, 243.58, 9037.513], [58, 119.81, 33718.147], [52, 297.17, 150.678], [50, 21.02, 2281.226],
    [45, 247.54, 29929.562], [44, 325.15, 31555.956], [29, 60.93, 4443.417], [18, 155.12, 67555.328], [17, 288.79, 4562.452], [16, 198.04, 62894.029],
    [14, 199.76, 31436.921], [12, 95.39, 14577.848], [12, 287.11, 31931.756], [12, 320.81, 34777.259], [9, 227.73, 1222.114], [8, 15.45, 16859.074]];
  function season(i, year) {
    const Y = (year - 2000) / 1000, Y2 = Y * Y, Y3 = Y2 * Y, Y4 = Y3 * Y;
    const j0 = [2451623.80984 + 365242.37404 * Y + 0.05169 * Y2 - 0.00411 * Y3 - 0.00057 * Y4,
      2451716.56767 + 365241.62603 * Y + 0.00325 * Y2 + 0.00888 * Y3 - 0.00030 * Y4,
      2451810.21715 + 365242.01767 * Y - 0.11575 * Y2 + 0.00337 * Y3 + 0.00078 * Y4,
      2451900.05952 + 365242.74049 * Y - 0.06223 * Y2 - 0.00823 * Y3 + 0.00032 * Y4][i];
    const T = (j0 - 2451545) / 36525, W = 35999.373 * T - 2.47, dl = 1 + 0.0334 * cosD(W) + 0.0007 * cosD(2 * W);
    const S = ST.reduce((a, [A, B, C]) => a + A * cosD(B + C * T), 0);
    return dateFromJDE(j0 + 0.00001 * S / dl);
  }

  // ---------- perihelion / aphelion (ch. 38) ----------
  function perihelion(year, aph) {
    let k = Math.round(0.99997 * (year - 2000.01)); if (aph) k += 0.5;
    let jde = 2451547.507 + 365.2596358 * k + 0.0000000156 * k * k;
    const A1 = 328.41 + 132.788585 * k, A2 = 316.13 + 584.903153 * k, A3 = 346.20 + 450.380738 * k, A4 = 136.95 + 659.306737 * k, A5 = 249.52 + 329.653368 * k;
    jde += aph ? -1.352 * sinD(A1) + 0.061 * sinD(A2) + 0.062 * sinD(A3) + 0.029 * sinD(A4) + 0.031 * sinD(A5)
      : 1.278 * sinD(A1) - 0.055 * sinD(A2) - 0.091 * sinD(A3) - 0.056 * sinD(A4) - 0.045 * sinD(A5);
    return dateFromJDE(jde);
  }

  // ---------- sun ----------
  /** Rising and setting moments when the sun is at `alt` degrees on the local calendar day of `day`. */
  function sunCrossings(day, lat, lon, alt) {
    const midnight = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
    let noonMin = 720 - 4 * lon, decl = 0;
    for (let i = 0; i < 3; i++) {
      const n = jdOf(new Date(midnight + noonMin * 6e4)) - 2451545;
      const g = (357.529 + 0.98560028 * n) % 360, q = (280.459 + 0.98564736 * n) % 360;
      const L = q + 1.915 * sinD(g) + 0.020 * sinD(2 * g), e = 23.439 - 0.00000036 * n;
      const ra = Math.atan2(cosD(e) * sinD(L), cosD(L)) / R;
      decl = Math.asin(sinD(e) * sinD(L)) / R;
      let eq = (q - ra) % 360; if (eq > 180) eq -= 360; else if (eq < -180) eq += 360;
      noonMin = 720 - 4 * lon - eq * 4;
    }
    const cosH = (sinD(alt) - sinD(lat) * sinD(decl)) / (cosD(lat) * cosD(decl));
    if (cosH < -1 || cosH > 1) return null;
    const H = Math.acos(cosH) / R, noon = midnight + noonMin * 6e4;
    return { rise: new Date(noon - H * 240e3), set: new Date(noon + H * 240e3) };
  }

  // ---------- catalog ----------
  const GROUPS = { moon: ["Moon", "#7C7F9E"], sky: ["Sky & Seasons", "#5B5BD6"], photo: ["Photography", "#E2A100"], other: ["Other", "#687076"] };
  const KINDS = [
    ["moonPhases", "moon", "Moon phases", "New moon, first quarter, full moon, last quarter."],
    ["fullMoonNames", "moon", "Full moon names", "Wolf, Snow, Worm, Pink, Flower, Strawberry, Buck, Sturgeon, Harvest, Hunter's, Beaver, Cold and Blue moons."],
    ["supermoons", "moon", "Supermoons & micromoons", "Full moons when the Moon is closest to (or farthest from) Earth."],
    ["eclipses", "moon", "Solar & lunar eclipses", "Total, annular, hybrid and partial solar; total, partial and penumbral lunar."],
    ["seasons", "sky", "Equinoxes & solstices", "The start of each astronomical season."],
    ["meteorShowers", "sky", "Meteor shower peaks", "Quadrantids, Lyrids, Perseids, Geminids and more (approximate)."],
    ["perihelion", "sky", "Earth closest & farthest from the Sun", "Perihelion in early January, aphelion in early July."],
    ["darkSky", "sky", "Dark-sky windows (astrophotography)", "Moonless nights around each new moon."],
    ["sunriseSunset", "photo", "Sunrise & sunset", "For your location."],
    ["goldenHour", "photo", "Golden hour", "Warm, soft light (sun between −4° and 6°)."],
    ["blueHour", "photo", "Blue hour", "Deep blue twilight (sun between −6° and −4°)."],
    ["astroNight", "photo", "Astronomical night (true dark)", "Sun more than 18° below the horizon."],
    ["daylightSaving", "other", "Daylight saving time changes", "When the clocks change in your time zone."],
  ].map(([id, group, title, detail]) => ({ id, group, title, detail }));
  const METEORS = [[1, 3, "Quadrantids", 110], [4, 22, "Lyrids", 18], [5, 6, "Eta Aquariids", 50], [7, 30, "Southern Delta Aquariids", 25], [8, 12, "Perseids", 100],
    [10, 8, "Draconids", 10], [10, 21, "Orionids", 20], [11, 17, "Leonids", 15], [12, 14, "Geminids", 150], [12, 22, "Ursids", 10]];
  const MOON_NAMES = ["Wolf Moon", "Snow Moon", "Worm Moon", "Pink Moon", "Flower Moon", "Strawberry Moon", "Buck Moon", "Sturgeon Moon", "Corn Moon", "Hunter's Moon", "Beaver Moon", "Cold Moon"];

  const sod = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const tfmt = d => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  function fullMoonName(p, fulls) {
    const prev = fulls.filter(f => f.date < p.date).pop();
    if (prev && prev.date.getMonth() === p.date.getMonth() && prev.date.getFullYear() === p.date.getFullYear()) return "Blue Moon";
    const y = p.date.getFullYear(), eq = season(2, y);
    const nearest = fulls.filter(f => f.date.getFullYear() === y).sort((a, b) => Math.abs(a.date - eq) - Math.abs(b.date - eq))[0];
    if (nearest && Math.abs(nearest.date - p.date) < 36e5) return "Harvest Moon";
    if (nearest && p.date > nearest.date && p.date - nearest.date < 32 * 864e5) return "Hunter's Moon";
    return MOON_NAMES[p.date.getMonth()];
  }

  /** Read-only events for the enabled kinds (array of ids) in [from, to). location = {lat, lon} or null. */
  function events(from, to, enabled, location) {
    const on = new Set(enabled || []), out = [];
    if (!on.size) return out;
    const allDay = (id, kind, title, at, notes, days = 1) => { const s = sod(at); out.push({ id: "special:" + id, kind, title, notes, start: s, end: addDays(s, days), allDay: true }); };
    const inRange = d => d >= from && d < to;
    if (["moonPhases", "fullMoonNames", "supermoons", "eclipses", "darkSky"].some(k => on.has(k))) {
      const ph = phases(new Date(+from - 40 * 864e5), new Date(+to + 40 * 864e5)), fulls = ph.filter(p => p.phase === 2);
      for (const p of ph) {
        const key = Math.floor(+p.date / 1000);
        if (p.phase === 2) {
          const labels = []; let notes = "Exact time: " + tfmt(p.date) + ".";
          if (on.has("fullMoonNames")) labels.push(fullMoonName(p, fulls));
          if (on.has("supermoons")) {
            const km = moonDistanceKm(p.date);
            if (km <= 362000) { labels.push("Supermoon"); notes += ` The Moon is about ${Math.floor(km / 1000) * 1000} km away, near its closest.`; }
            else if (km >= 405000) { labels.push("Micromoon"); notes += ` The Moon is about ${Math.floor(km / 1000) * 1000} km away, near its farthest.`; }
          }
          if ((on.has("moonPhases") || labels.length) && inRange(p.date)) allDay("moon:" + key, "moonPhases", ["🌕 Full Moon", ...labels].join(" · "), p.date, notes);
        } else if (on.has("moonPhases") && inRange(p.date)) allDay("moon:" + key, "moonPhases", PHASES[p.phase][1] + " " + PHASES[p.phase][0], p.date, "Exact time: " + tfmt(p.date) + ".");
        if (on.has("eclipses") && (p.phase === 0 || p.phase === 2)) {
          const e = eclipse(p.k);
          if (e && inRange(e.date)) allDay("eclipse:" + Math.floor(+e.date / 1000), "eclipses", e.kind, e.date, `Greatest eclipse at ${tfmt(e.date)}. Visible only from parts of the world; check an eclipse map for your area.`);
        }
        if (on.has("darkSky") && p.phase === 0) {
          const s = addDays(sod(p.date), -2), e = addDays(sod(p.date), 3);
          if (s < to && e > from) out.push({ id: "special:dark:" + key, kind: "darkSky", title: "✨ Dark-sky window", notes: `New moon ${sod(p.date).toLocaleDateString()} at ${tfmt(p.date)}. Moonless nights: best for the Milky Way and deep-sky photography.`, start: s, end: e, allDay: true });
        }
      }
    }
    for (let y = from.getFullYear(); y <= to.getFullYear(); y++) {
      if (on.has("seasons")) for (let i = 0; i < 4; i++) { const d = season(i, y); if (inRange(d)) allDay(`season:${y}:${i}`, "seasons", SEASONS[i], d, "Exact time: " + tfmt(d) + "."); }
      if (on.has("perihelion")) {
        const p = perihelion(y, false), a = perihelion(y, true);
        if (inRange(p)) allDay("peri:" + y, "perihelion", "Earth at perihelion", p, "Earth is closest to the Sun today, about 147.1 million km away.");
        if (inRange(a)) allDay("aph:" + y, "perihelion", "Earth at aphelion", a, "Earth is farthest from the Sun today, about 152.1 million km away.");
      }
      if (on.has("meteorShowers")) for (const [m, d, name, rate] of METEORS) { const dt = new Date(y, m - 1, d); if (inRange(dt)) allDay(`meteor:${y}:${name}`, "meteorShowers", `☄️ ${name} peak`, dt, `Up to about ${rate} meteors an hour under dark skies. Best after midnight; the peak can shift by a day.`); }
    }
    if (on.has("daylightSaving")) {
      // Find clock changes by comparing UTC offsets day by day, then narrowing to the hour.
      let prev = new Date(from).getTimezoneOffset();
      for (let d = sod(from); d < to; d = addDays(d, 1)) {
        const off = addDays(d, 1).getTimezoneOffset();
        if (off !== prev) {
          let t = +d; while (new Date(t).getTimezoneOffset() === prev && t < +addDays(d, 1)) t += 36e5;
          const forward = off < prev, mins = Math.abs(off - prev), amount = mins % 60 ? mins + " minutes" : (mins / 60) + " hour" + (mins === 60 ? "" : "s");
          allDay("dst:" + Math.floor(t / 1000), "daylightSaving", forward ? "Daylight saving time begins" : "Daylight saving time ends", new Date(t), `Clocks go ${forward ? "forward" : "back"} ${amount}.`);
          prev = off;
        }
      }
    }
    if (location && ["sunriseSunset", "goldenHour", "blueHour", "astroNight"].some(k => on.has(k))) {
      let n = 0;
      for (let day = sod(from); day < to && n < 800; day = addDays(day, 1), n++) {
        const cross = (alt, d = day) => sunCrossings(d, location.lat, location.lon, alt), key = Math.floor(+day / 1000);
        const timed = (id, kind, title, s, e, notes) => { if (s < to && e >= from) out.push({ id: `special:${id}:${key}`, kind, title, notes, start: s, end: e, allDay: false }); };
        if (on.has("sunriseSunset")) { const r = cross(-0.833); if (r) { timed("sunrise", "sunriseSunset", "🌅 Sunrise", r.rise, r.rise, "Sunrise at " + tfmt(r.rise) + "."); timed("sunset", "sunriseSunset", "🌇 Sunset", r.set, r.set, "Sunset at " + tfmt(r.set) + "."); } }
        if (on.has("goldenHour")) { const lo = cross(-4), hi = cross(6); if (lo) { timed("golden-am", "goldenHour", "Golden hour", lo.rise, hi ? hi.rise : new Date(+lo.rise + 36e5), "Soft, warm light after sunrise."); timed("golden-pm", "goldenHour", "Golden hour", hi ? hi.set : new Date(+lo.set - 36e5), lo.set, "Soft, warm light before sunset."); } }
        if (on.has("blueHour")) { const lo = cross(-6), hi = cross(-4); if (lo && hi) { timed("blue-am", "blueHour", "Blue hour", lo.rise, hi.rise, "Deep blue twilight before sunrise."); timed("blue-pm", "blueHour", "Blue hour", hi.set, lo.set, "Deep blue twilight after sunset."); } }
        if (on.has("astroNight")) { const a = cross(-18), b = cross(-18, addDays(day, 1)); if (a && b) timed("astronight", "astroNight", "Astronomical night", a.set, b.rise, "The sky is fully dark until " + tfmt(b.rise) + "."); }
      }
    }
    const groupOf = Object.fromEntries(KINDS.map(k => [k.id, k.group]));
    for (const e of out) { const g = GROUPS[groupOf[e.kind] || "other"]; e.color = g[1]; e.calName = g[0]; }
    return out;
  }

  global.Astro = { phases, eclipse, moonDistanceKm, season, perihelion, sunCrossings, events, KINDS, GROUPS };
})(typeof window !== "undefined" ? window : globalThis);
