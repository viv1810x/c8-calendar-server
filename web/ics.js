// iCalendar (RFC 5545) parsing, recurrence expansion and writing for the C8 Calendar web app.
// Same rules as the iPhone app (C8Calendar/Sync/ICS.swift, RRule.swift, EventData.swift) so every device agrees.
(function (global) {
  "use strict";

  // ---------- parse / serialize (round-trip safe) ----------
  function unfold(text) {
    const lines = [];
    for (const l of text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
      if ((l[0] === " " || l[0] === "\t") && lines.length) lines[lines.length - 1] += l.slice(1);
      else if (l) lines.push(l);
    }
    return lines;
  }
  function parseLine(line) {
    let q = false, colon = -1;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') q = !q; else if (c === ":" && !q) { colon = i; break; }
    }
    if (colon < 0) return null;
    const head = line.slice(0, colon), value = line.slice(colon + 1);
    const parts = []; let cur = ""; q = false;
    for (const c of head) { if (c === '"') { q = !q; continue; } if (c === ";" && !q) { parts.push(cur); cur = ""; } else cur += c; }
    parts.push(cur);
    const params = [];
    for (const p of parts.slice(1)) { const i = p.indexOf("="); if (i > 0) params.push([p.slice(0, i).toUpperCase(), p.slice(i + 1)]); }
    return { name: parts[0].toUpperCase(), params, value };
  }
  function parse(text) {
    const roots = [], stack = [];
    for (const line of unfold(text)) {
      const p = parseLine(line); if (!p) continue;
      if (p.name === "BEGIN") stack.push({ name: p.value.toUpperCase(), props: [], children: [] });
      else if (p.name === "END") { const done = stack.pop(); if (!done) continue; if (stack.length) stack[stack.length - 1].children.push(done); else roots.push(done); }
      else if (stack.length) stack[stack.length - 1].props.push(p);
    }
    return roots;
  }
  const param = (p, k) => (p.params.find(x => x[0] === k) || [])[1];
  const first = (c, n) => c.props.find(p => p.name === n);
  const unescape = s => s.replace(/\\([nN,;\\])/g, (_, c) => (c === "n" || c === "N") ? "\n" : c);
  const escape = s => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  const text = (c, n) => { const p = first(c, n); return p ? unescape(p.value) : ""; };

  function fold(line) {
    const enc = new TextEncoder(); let out = "", cur = "", bytes = 0, limit = 75;
    for (const ch of line) {
      const n = enc.encode(ch).length;
      if (bytes + n > limit) { out += cur + "\r\n "; cur = ""; bytes = 0; limit = 74; }
      cur += ch; bytes += n;
    }
    return out + cur + "\r\n";
  }
  function propLine(p) {
    let s = p.name;
    for (const [k, v] of p.params) s += ";" + k + "=" + (/[:;,]/.test(v) ? '"' + v + '"' : v);
    return s + ":" + p.value;
  }
  function serialize(c) {
    let out = "BEGIN:" + c.name + "\r\n";
    for (const p of c.props) out += fold(propLine(p));
    for (const ch of c.children) out += serialize(ch);
    return out + "END:" + c.name + "\r\n";
  }
  function setProp(c, prop) {
    const i = c.props.findIndex(p => p.name === prop.name);
    c.props = c.props.filter((p, j) => p.name !== prop.name || j === i);
    if (i >= 0) c.props[c.props.findIndex(p => p.name === prop.name)] = prop; else c.props.push(prop);
  }
  const removeProp = (c, n) => { c.props = c.props.filter(p => p.name !== n); };

  // ---------- dates & time zones ----------
  const WINDOWS_TZ = { "Eastern Standard Time": "America/New_York", "Central Standard Time": "America/Chicago", "Mountain Standard Time": "America/Denver",
    "Pacific Standard Time": "America/Los_Angeles", "US Mountain Standard Time": "America/Phoenix", "GMT Standard Time": "Europe/London",
    "W. Europe Standard Time": "Europe/Berlin", "Romance Standard Time": "Europe/Paris", "India Standard Time": "Asia/Kolkata",
    "China Standard Time": "Asia/Shanghai", "Tokyo Standard Time": "Asia/Tokyo", "AUS Eastern Standard Time": "Australia/Sydney" };
  const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
  function validTZ(id) {
    if (!id) return null;
    id = id.replace(/^\//, "");
    const tries = [id, WINDOWS_TZ[id], id.split("/").slice(-2).join("/")];
    for (const t of tries) { if (!t) continue; try { new Intl.DateTimeFormat("en", { timeZone: t }); return t; } catch (e) {} }
    return null;
  }
  const dtfCache = {};
  function tzOffset(ms, tz) {
    const f = dtfCache[tz] || (dtfCache[tz] = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }));
    const p = {}; for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
    return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - ms;
  }
  function zoned(y, mo, d, h, mi, s, tz) {
    const guess = Date.UTC(y, mo - 1, d, h, mi, s);
    let ms = guess - tzOffset(guess, tz);
    ms = guess - tzOffset(ms, tz);
    return new Date(ms);
  }
  /** -> {date, allDay} or null */
  function parseDate(raw, tzid, isDate) {
    const v = (raw || "").trim().split(",")[0];
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/.exec(v);
    if (!m) return null;
    const [, y, mo, d, h, mi, s, z] = m;
    if (isDate || h === undefined) return { date: new Date(+y, mo - 1, +d), allDay: true };
    if (z) return { date: new Date(Date.UTC(+y, mo - 1, +d, +h, +mi, +s)), allDay: false };
    const tz = validTZ(tzid);
    if (tz && tz !== LOCAL_TZ) return { date: zoned(+y, +mo, +d, +h, +mi, +s, tz), allDay: false, tz };
    return { date: new Date(+y, mo - 1, +d, +h, +mi, +s), allDay: false };
  }
  const dateOf = p => p ? parseDate(p.value, param(p, "TZID"), (param(p, "VALUE") || "").toUpperCase() === "DATE") : null;
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const fmtUTC = d => d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + "T" + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + "Z";
  const fmtDay = d => d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate());
  const fmtLocal = d => fmtDay(d) + "T" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  function duration(s) {
    const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec((s || "").toUpperCase());
    if (!m) return null;
    const sec = (+m[2] || 0) * 604800 + (+m[3] || 0) * 86400 + (+m[4] || 0) * 3600 + (+m[5] || 0) * 60 + (+m[6] || 0);
    return (m[1] === "-" ? -1 : 1) * sec * 1000;
  }
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());

  // ---------- recurrence ----------
  const DAYS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
  const DAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  function parseRRule(s) {
    const r = { freq: null, interval: 1, count: null, until: null, byDay: [], byMonthDay: [], byMonth: [], bySetPos: [], wkst: 1, raw: s };
    for (const part of s.split(";")) {
      const [k, v] = part.split("="); if (!v) continue;
      switch (k.toUpperCase()) {
        case "FREQ": r.freq = v.toUpperCase(); break;
        case "INTERVAL": r.interval = Math.max(1, +v || 1); break;
        case "COUNT": r.count = +v; break;
        case "UNTIL": { const d = parseDate(v, null, v.length === 8); if (d) r.until = d.allDay ? new Date(addDays(d.date, 1) - 1) : d.date; break; }
        case "BYDAY": r.byDay = v.split(",").map(t => { const m = /^([+-]?\d+)?([A-Z]{2})$/.exec(t.trim().toUpperCase()); return m && DAYS[m[2]] !== undefined ? { ord: m[1] ? +m[1] : null, wd: DAYS[m[2]] } : null; }).filter(Boolean); break;
        case "BYMONTHDAY": r.byMonthDay = v.split(",").map(Number).filter(Boolean); break;
        case "BYMONTH": r.byMonth = v.split(",").map(Number).filter(Boolean); break;
        case "BYSETPOS": r.bySetPos = v.split(",").map(Number).filter(Boolean); break;
        case "WKST": r.wkst = DAYS[v.toUpperCase()] ?? 1; break;
      }
    }
    return r.freq ? r : null;
  }
  function daysInMonth(y, m) { return new Date(y, m + 1, 0).getDate(); }
  /** Occurrence start dates of rule r from dtstart that fall in [from, to). */
  function occurrences(r, dtstart, from, to) {
    const out = [], H = dtstart.getHours(), M = dtstart.getMinutes(), S = dtstart.getSeconds();
    const stop = r.until && r.until < to ? r.until : to;
    let produced = 0, empty = 0;
    const at = d => new Date(d.getFullYear(), d.getMonth(), d.getDate(), H, M, S);
    const mdMatch = d => { const len = daysInMonth(d.getFullYear(), d.getMonth()), day = d.getDate(); return r.byMonthDay.some(x => x > 0 ? x === day : len + x + 1 === day); };
    function monthDays(y, m) {
      const len = daysInMonth(y, m), all = []; for (let i = 1; i <= len; i++) all.push(new Date(y, m, i));
      if (r.byMonthDay.length) { let p = all.filter(mdMatch); if (r.byDay.length) p = p.filter(d => r.byDay.some(b => b.wd === d.getDay())); return p; }
      if (r.byDay.length) {
        const picked = [];
        for (const b of r.byDay) {
          const match = all.filter(d => d.getDay() === b.wd);
          if (b.ord) { const i = b.ord > 0 ? b.ord - 1 : match.length + b.ord; if (match[i]) picked.push(match[i]); } else picked.push(...match);
        }
        return picked;
      }
      const dd = dtstart.getDate(); return dd <= len ? [new Date(y, m, dd)] : [];
    }
    function candidates(n) {
      let days = [];
      if (r.freq === "DAILY") {
        const d = addDays(startOfDay(dtstart), n * r.interval);
        if (r.byDay.length && !r.byDay.some(b => b.wd === d.getDay())) return [];
        if (r.byMonth.length && !r.byMonth.includes(d.getMonth() + 1)) return [];
        if (r.byMonthDay.length && !mdMatch(d)) return [];
        return [d];
      } else if (r.freq === "WEEKLY") {
        const anchor = addDays(startOfDay(dtstart), n * r.interval * 7);
        const ws = addDays(anchor, -((anchor.getDay() - r.wkst + 7) % 7));
        const wds = r.byDay.length ? r.byDay.map(b => b.wd) : [dtstart.getDay()];
        for (let i = 0; i < 7; i++) { const d = addDays(ws, i); if (wds.includes(d.getDay())) days.push(d); }
        if (r.byMonth.length) days = days.filter(d => r.byMonth.includes(d.getMonth() + 1));
      } else if (r.freq === "MONTHLY") {
        const t = dtstart.getMonth() + n * r.interval, y = dtstart.getFullYear() + Math.floor(t / 12), m = ((t % 12) + 12) % 12;
        if (r.byMonth.length && !r.byMonth.includes(m + 1)) return [];
        days = monthDays(y, m);
      } else if (r.freq === "YEARLY") {
        const y = dtstart.getFullYear() + n * r.interval;
        for (const mm of (r.byMonth.length ? r.byMonth : [dtstart.getMonth() + 1]).sort((a, b) => a - b)) days.push(...monthDays(y, mm - 1));
      }
      days.sort((a, b) => a - b);
      if (r.bySetPos.length) { const len = days.length; days = r.bySetPos.map(p => days[p > 0 ? p - 1 : len + p]).filter(Boolean).sort((a, b) => a - b); }
      return days;
    }
    for (let n = 0; n < 50000; n++) {
      const list = candidates(n);
      empty = list.length ? 0 : empty + 1; if (empty > 2000) break;
      for (const day of list) {
        const d = at(day);
        if (d < dtstart) continue;
        if (d > stop) return out;
        produced++; if (r.count && produced > r.count) return out;
        if (d >= from) out.push(d);
      }
      if (r.count && produced >= r.count) break;
    }
    return out;
  }
  function ruleString(r) {
    const parts = ["FREQ=" + r.freq];
    if (r.interval > 1) parts.push("INTERVAL=" + r.interval);
    if (r.count) parts.push("COUNT=" + r.count);
    if (r.until) parts.push("UNTIL=" + fmtUTC(r.until));
    if (r.byDay && r.byDay.length) parts.push("BYDAY=" + r.byDay.map(b => (b.ord || "") + DAY_CODES[b.wd]).join(","));
    return parts.join(";");
  }

  // ---------- events ----------
  function eventFrom(c) {
    if (c.name !== "VEVENT") return null;
    const s = dateOf(first(c, "DTSTART")); if (!s) return null;
    let end = null; const e = dateOf(first(c, "DTEND"));
    if (e && e.date > s.date) end = e.date;
    else { const d = first(c, "DURATION") && duration(first(c, "DURATION").value); end = d > 0 ? new Date(+s.date + d) : (s.allDay ? addDays(s.date, 1) : s.date); }
    const rr = first(c, "RRULE");
    const ex = c.props.filter(p => p.name === "EXDATE").flatMap(p => p.value.split(",").map(v => parseDate(v, param(p, "TZID"), (param(p, "VALUE") || "").toUpperCase() === "DATE")).filter(Boolean).map(x => x.date));
    const rid = dateOf(first(c, "RECURRENCE-ID"));
    return { uid: text(c, "UID"), title: text(c, "SUMMARY"), location: text(c, "LOCATION"), notes: text(c, "DESCRIPTION"),
      start: s.date, end, allDay: s.allDay, rrule: rr ? parseRRule(rr.value) : null, exdates: ex, recurrenceId: rid ? rid.date : null,
      status: (first(c, "STATUS") || {}).value };
  }
  function series(ics) {
    const evs = parse(ics).flatMap(r => r.name === "VCALENDAR" ? r.children : [r]).map(eventFrom).filter(Boolean);
    let master = evs.find(e => !e.recurrenceId) || null;
    let overrides = evs.filter(e => e.recurrenceId);
    if (!master && overrides.length === 1) { master = overrides[0]; overrides = []; }
    return { master, overrides };
  }
  const overlaps = (s, e, from, to) => +e === +s ? (s >= from && s < to) : (s < to && e > from);
  /** Expanded instances of one .ics resource inside [from, to). */
  function instances(ics, from, to) {
    const { master, overrides } = series(ics), out = [];
    if (!master) return overrides.filter(o => overlaps(o.start, o.end, from, to)).map(o => ({ ev: o, start: o.start, end: o.end, recurring: true }));
    if (master.rrule) {
      const dur = master.end - master.start;
      const key = d => master.allDay ? fmtDay(d) : String(+d);
      const skip = new Set([...master.exdates.map(key), ...overrides.map(o => key(o.recurrenceId))]);
      const dayCount = Math.max(1, Math.round((startOfDay(master.end) - startOfDay(master.start)) / 864e5));
      for (const s of occurrences(master.rrule, master.start, new Date(from - Math.max(dur, 0)), to)) {
        if (skip.has(key(s))) continue;
        const e = master.allDay ? addDays(s, dayCount) : new Date(+s + dur);
        if (overlaps(s, e, from, to)) out.push({ ev: master, start: s, end: e, recurring: true });
      }
      for (const o of overrides) if (o.status !== "CANCELLED" && overlaps(o.start, o.end, from, to)) out.push({ ev: o, start: o.start, end: o.end, recurring: true });
    } else if (overlaps(master.start, master.end, from, to)) out.push({ ev: master, start: master.start, end: master.end, recurring: false });
    return out.sort((a, b) => a.start - b.start);
  }

  // ---------- writing ----------
  const PRODID = "-//C8 Server//C8 Calendar Web//EN";
  function dateProp(name, d, allDay, zoned) {
    if (allDay) return { name, params: [["VALUE", "DATE"]], value: fmtDay(d) };
    if (zoned) return { name, params: [["TZID", LOCAL_TZ]], value: fmtLocal(d) };
    return { name, params: [], value: fmtUTC(d) };
  }
  function applyFields(ev, e) {
    const set = (n, v) => v ? setProp(ev, { name: n, params: [], value: escape(v) }) : removeProp(ev, n);
    setProp(ev, { name: "SUMMARY", params: [], value: escape(e.title || "New Event") });
    set("LOCATION", e.location); set("DESCRIPTION", e.notes);
    const zonedTimes = !!e.rrule; // repeating events keep wall-clock time across DST
    setProp(ev, dateProp("DTSTART", e.start, e.allDay, zonedTimes));
    setProp(ev, dateProp("DTEND", e.end, e.allDay, zonedTimes));
    removeProp(ev, "DURATION");
    if (e.rrule) setProp(ev, { name: "RRULE", params: [], value: ruleString(e.rrule) });
    else { removeProp(ev, "RRULE"); removeProp(ev, "EXDATE"); removeProp(ev, "RDATE"); }
    setProp(ev, { name: "LAST-MODIFIED", params: [], value: fmtUTC(new Date()) });
    setProp(ev, { name: "DTSTAMP", params: [], value: fmtUTC(new Date()) });
  }
  function make(e) {
    const ev = { name: "VEVENT", props: [{ name: "UID", params: [], value: e.uid }, { name: "CREATED", params: [], value: fmtUTC(new Date()) }], children: [] };
    applyFields(ev, e);
    return serialize({ name: "VCALENDAR", props: [{ name: "VERSION", params: [], value: "2.0" }, { name: "PRODID", params: [], value: PRODID }, { name: "CALSCALE", params: [], value: "GREGORIAN" }], children: [ev] });
  }
  function update(ics, e) {
    const roots = parse(ics), cal = roots.find(r => r.name === "VCALENDAR");
    if (!cal) return make(e);
    const ev = cal.children.find(c => c.name === "VEVENT" && !first(c, "RECURRENCE-ID")) || cal.children.find(c => c.name === "VEVENT");
    if (!ev) return make(e);
    applyFields(ev, e);
    const seq = first(ev, "SEQUENCE"); setProp(ev, { name: "SEQUENCE", params: [], value: String((seq ? +seq.value : 0) + 1) });
    return serialize(cal);
  }
  /** Removes one occurrence of a repeating event (EXDATE in the same form as DTSTART). */
  function exclude(ics, occStart) {
    const roots = parse(ics), cal = roots.find(r => r.name === "VCALENDAR"); if (!cal) return ics;
    const ev = cal.children.find(c => c.name === "VEVENT" && !first(c, "RECURRENCE-ID")); if (!ev) return ics;
    const m = eventFrom(ev);
    cal.children = cal.children.filter(c => { if (c.name !== "VEVENT") return true; const r = dateOf(first(c, "RECURRENCE-ID")); return !r || (m.allDay ? fmtDay(r.date) !== fmtDay(occStart) : Math.abs(r.date - occStart) > 999); });
    const ds = first(ev, "DTSTART"), tzid = param(ds, "TZID");
    let prop;
    if (m.allDay) prop = { name: "EXDATE", params: [["VALUE", "DATE"]], value: fmtDay(occStart) };
    else if (tzid) { const tz = validTZ(tzid) || LOCAL_TZ; prop = { name: "EXDATE", params: [["TZID", tzid]], value: wallIn(occStart, tz) }; }
    else prop = { name: "EXDATE", params: [], value: fmtUTC(occStart) };
    ev.props.push(prop);
    setProp(ev, { name: "DTSTAMP", params: [], value: fmtUTC(new Date()) });
    return serialize(cal);
  }
  function wallIn(d, tz) { const x = new Date(+d + tzOffset(+d, tz)); return x.getUTCFullYear() + pad(x.getUTCMonth() + 1) + pad(x.getUTCDate()) + "T" + pad(x.getUTCHours()) + pad(x.getUTCMinutes()) + pad(x.getUTCSeconds()); }

  global.ICS = { parse, serialize, series, instances, occurrences, parseRRule, ruleString, make, update, exclude, parseDate, startOfDay, addDays, LOCAL_TZ };
})(typeof window !== "undefined" ? window : globalThis);
