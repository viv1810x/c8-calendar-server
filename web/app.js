// C8 Calendar for Windows, Linux and any browser.
// Talks to the same C8 Calendar Server as the iPhone, iPad, Mac and Apple Watch apps, keeps an offline copy,
// and queues changes made offline until the server is reachable again.
(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  const ACCENTS = ["#2F6FED", "#5B5BD6", "#8E4EC6", "#E93D82", "#E5484D", "#F76B15", "#E2A100", "#30A46C", "#12A594", "#0091C7", "#8D6E4F", "#5A6169"];
  const MODES = [["day", "Day"], ["week", "Week"], ["month", "Month"], ["agenda", "Agenda"]];
  const { addDays, startOfDay } = ICS;

  // ---------- state ----------
  let creds = store.get("c8.creds", null) || (() => { try { return JSON.parse(sessionStorage.getItem("c8.creds")); } catch (e) { return null; } })();
  // special: ids of the special calendars that are on (none by default); specialLoc: {lat, lon, name} for sun times.
  const settings = Object.assign({ theme: "system", mode: "month", weekStart: 0, clock: "auto", style: "tinted", length: 60, accent: "#2F6FED", dayList: true, weekend: true, special: [], specialLoc: null }, store.get("c8.settings", {}));
  let calendars = [];            // [{id,name,color,change,href,objects:[{name,etag,ics,href}]}]
  let queue = [];                // pending changes made offline
  let hidden = new Set(store.get("c8.hidden", []));
  let mode = settings.mode, selected = startOfDay(new Date()), online = true, lastSync = null, syncing = false;
  const cacheKey = () => "c8.cache." + (creds ? creds.user : "");
  const queueKey = () => "c8.queue." + (creds ? creds.user : "");

  // Inside the Windows/Linux desktop app, the screens talk to a built-in CalDAV bridge instead of a C8 server.
  const DESKTOP = window.__C8_DESKTOP || null;

  // ---------- server ----------
  const RATE_LIMITED = "Too many wrong sign-ins from this device, so the server is pausing it. Wait 10 minutes, check the password, and try again.";
  async function api(method, path, body, headers) {
    const h = Object.assign({ "Authorization": "Basic " + btoa(unescape(encodeURIComponent(creds.user + ":" + creds.pass))), "X-C8-Client": "web" }, headers || {});
    if (DESKTOP) h["X-C8-Token"] = DESKTOP.token;
    if (body !== undefined && !h["Content-Type"]) h["Content-Type"] = "application/json";
    const res = await fetch(path, { method, headers: h, body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)), cache: "no-store" });
    if (res.status === 401) { const e = new Error("unauthorized"); e.status = 401; throw e; }
    if (res.status === 429) { const e = new Error(RATE_LIMITED); e.status = 429; throw e; }
    return res;
  }

  async function sync() {
    if (!creds || syncing) return;
    syncing = true; renderSyncState();
    try {
      await flushQueue();
      const res = await api("GET", "/api/calendars");
      if (!res.ok) throw new Error("server " + res.status);
      const list = await res.json();
      const old = new Map(calendars.map(c => [c.id, c]));
      const next = [];
      for (const c of list) {
        const prev = old.get(c.id);
        if (prev && prev.change === c.change && prev.objects) { next.push(Object.assign(prev, c, { objects: prev.objects })); continue; }
        const r = await api("GET", "/api/calendars/" + encodeURIComponent(c.id) + "/objects");
        c.objects = r.ok ? await r.json() : (prev ? prev.objects : []);
        next.push(c);
      }
      calendars = next; lastSync = new Date(); setOnline(true);
      store.set(cacheKey(), { calendars, lastSync });
      render();
    } catch (e) {
      if (e.status === 401) { signOut("Your password was changed or is wrong. Please sign in again."); return; }
      if (e.status === 429) { signOut(RATE_LIMITED); return; }
      setOnline(false);
    } finally { syncing = false; renderSyncState(); }
  }

  /** Sends queued changes. A change the server rejects as stale (412) is dropped: the server's copy wins. */
  async function flushQueue() {
    while (queue.length) {
      const op = queue[0];
      let res;
      if (op.type === "put") res = await api("PUT", op.href, op.ics, Object.assign({ "Content-Type": "text/calendar; charset=utf-8" }, op.etag ? { "If-Match": op.etag } : { "If-None-Match": "*" }));
      else res = await api("DELETE", op.href, undefined, op.etag ? { "If-Match": op.etag } : {});
      if (!res.ok && res.status !== 404 && res.status !== 412) throw new Error("server " + res.status);
      queue.shift(); store.set(queueKey(), queue);
      if (res.ok && op.type === "put") { const o = findObj(op.calId, op.name); if (o) o.etag = res.headers.get("ETag") || o.etag; }
      // Later queued edits of the same event must use the new ETag.
      for (const q of queue) if (q.href === op.href) q.etag = op.type === "put" && res.ok ? (res.headers.get("ETag") || null) : null;
    }
  }

  function enqueue(op) {
    queue.push(op); store.set(queueKey(), queue); store.set(cacheKey(), { calendars, lastSync });
    render();
    sync();
  }

  const findCal = id => calendars.find(c => c.id === id);
  const findObj = (calId, name) => { const c = findCal(calId); return c && c.objects.find(o => o.name === name); };

  function putEvent(calId, name, ics, etag) {
    const c = findCal(calId); if (!c) return;
    const href = c.href + encodeURIComponent(name);
    let o = c.objects.find(x => x.name === name);
    if (o) { o.ics = ics; } else { o = { name, etag: null, ics, href }; c.objects.push(o); }
    o.pending = true;
    enqueue({ type: "put", calId, name, href, ics, etag });
  }
  function deleteEvent(calId, name) {
    const c = findCal(calId); if (!c) return;
    const o = c.objects.find(x => x.name === name); if (!o) return;
    c.objects = c.objects.filter(x => x !== o);
    enqueue({ type: "delete", calId, name, href: o.href || (c.href + encodeURIComponent(name)), etag: o.etag });
  }

  // ---------- occurrences ----------
  let occCache = new Map(), occVersion = 0;
  function occurrences(from, to) {
    const key = +from + ":" + +to + ":" + occVersion;
    if (occCache.has(key)) return occCache.get(key);
    const out = [];
    for (const c of calendars) {
      if (hidden.has(c.id)) continue;
      for (const o of c.objects || []) {
        if (!o.ics || !o.ics.includes("VEVENT")) continue;
        let inst; try { inst = ICS.instances(o.ics, from, to); } catch (e) { continue; }
        for (const i of inst) out.push({ key: c.id + "/" + o.name + "@" + +i.start, calId: c.id, name: o.name, color: c.color || "#2F6FED", calName: c.name,
          title: i.ev.title || "(No title)", location: i.ev.location, notes: i.ev.notes, start: i.start, end: i.end, allDay: i.ev.allDay, recurring: i.recurring, pending: !!o.pending });
      }
    }
    // Special calendars (moon, sky, photography…), calculated here and read-only.
    if (window.Astro && settings.special && settings.special.length) {
      for (const e of Astro.events(from, to, settings.special, settings.specialLoc)) {
        out.push({ key: e.id + "@" + +e.start, special: true, calId: "", name: "", color: e.color, calName: e.calName, title: e.title,
          location: "", notes: e.notes, start: e.start, end: e.end, allDay: e.allDay, recurring: false, pending: false });
      }
    }
    out.sort((a, b) => (a.allDay === b.allDay ? a.start - b.start : a.allDay ? -1 : 1));
    if (occCache.size > 40) occCache.clear();
    occCache.set(key, out);
    return out;
  }
  const touches = (o, day) => { const s = startOfDay(day), e = addDays(s, 1); return +o.end === +o.start ? (o.start >= s && o.start < e) : (o.start < e && o.end > s); };
  const multiDay = o => o.allDay || startOfDay(o.start).getTime() !== startOfDay(new Date(+o.end - 1)).getTime();
  const sameDay = (a, b) => startOfDay(a).getTime() === startOfDay(b).getTime();

  // ---------- formatting ----------
  const use24 = () => settings.clock === "24" || (settings.clock === "auto" && !/[ap]/i.test(new Intl.DateTimeFormat(undefined, { hour: "numeric" }).format(new Date(2000, 0, 1, 13))));
  const time = d => d.toLocaleTimeString([], { hour: "numeric", minute: d.getMinutes() ? "2-digit" : undefined, hour12: !use24() });
  const range = o => o.allDay ? "All day" : +o.end === +o.start ? time(o.start) : time(o.start) + " – " + time(o.end);
  const weekStart = d => addDays(startOfDay(d), -((d.getDay() - settings.weekStart + 7) % 7));
  const fmt = (d, opts) => d.toLocaleDateString([], opts);

  // ---------- rendering ----------
  function render() {
    occVersion++;
    applyTheme();
    $("title").textContent = mode === "day" ? fmt(selected, { weekday: "long", month: "long", day: "numeric", year: "numeric" }) : fmt(selected, { month: "long", year: "numeric" });
    $("todayBtn").textContent = new Date().getDate();
    $("modes").innerHTML = MODES.map(([k, n]) => `<button role="tab" data-mode="${k}" aria-selected="${k === mode}">${n}</button>`).join("");
    renderMini(); renderCalList();
    const v = $("view");
    v.className = "view style-" + settings.style;
    if (mode === "month") renderMonth(v); else if (mode === "agenda") renderAgenda(v); else renderTimeline(v, mode === "day" ? 1 : 7);
    const panel = settings.dayList && (mode === "month" || mode === "week");
    document.querySelector(".body").classList.toggle("nopanel", !panel);
    $("dayPanel").hidden = !panel;
    if (panel) renderDayPanel();
    renderSyncState();
  }

  function applyTheme() {
    const r = document.documentElement;
    if (settings.theme === "system") r.removeAttribute("data-theme"); else r.setAttribute("data-theme", settings.theme);
    r.style.setProperty("--accent", settings.accent);
    document.querySelector('meta[name="theme-color"]').content = settings.accent;
  }

  function chip(o) { return `<div class="chip${multiDay(o) ? " filled" : ""}${o.pending ? " pending" : ""}" style="--c:${esc(o.color)}" data-occ="${esc(o.key)}" title="${esc(o.title)}">${o.allDay ? "" : esc(time(o.start)) + " "}${esc(o.title)}</div>`; }

  function renderMonth(v) {
    const first = new Date(selected.getFullYear(), selected.getMonth(), 1), start = weekStart(first);
    const weeks = Math.ceil(((first - start) / 864e5 + new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate()) / 7);
    const end = addDays(start, weeks * 7), occ = occurrences(start, end);
    const head = [...Array(7)].map((_, i) => `<div>${esc(fmt(addDays(start, i), { weekday: "short" }))}</div>`).join("");
    let cells = "";
    for (let i = 0; i < weeks * 7; i++) {
      const d = addDays(start, i), list = occ.filter(o => touches(o, d) && !(o.special && !o.allDay)), wk = d.getDay() === 0 || d.getDay() === 6;
      const cls = ["cell", d.getMonth() !== selected.getMonth() ? "out" : "", sameDay(d, new Date()) ? "today" : "", sameDay(d, selected) ? "sel" : "", wk && settings.weekend ? "wkend" : ""].join(" ");
      cells += `<div class="${cls}" data-day="${+d}"><div class="num">${d.getDate()}</div>${list.slice(0, 4).map(chip).join("")}${list.length > 4 ? `<div class="more">+${list.length - 4} more</div>` : ""}</div>`;
    }
    v.innerHTML = `<div class="month"><div class="wk-head">${head}</div><div class="grid" style="grid-template-rows:repeat(${weeks},minmax(0,1fr))">${cells}</div></div>`;
  }

  function layoutDay(list, day) {
    const s0 = startOfDay(day), e0 = addDays(s0, 1), slots = [];
    let cluster = [], ends = [], clusterEnd = 0;
    const flush = () => { for (const s of cluster) s.cols = Math.max(1, ends.length); cluster = []; ends = []; };
    for (const o of [...list].sort((a, b) => a.start - b.start)) {
      const s = Math.max(+o.start, +s0), e = Math.min(Math.max(+o.end, +o.start + 15 * 6e4), +e0);
      if (s >= clusterEnd) flush();
      let col = ends.findIndex(x => x <= s); if (col < 0) { col = ends.length; ends.push(e); } else ends[col] = e;
      clusterEnd = Math.max(clusterEnd, e);
      const slot = { o, top: (s - s0) / 36e5, h: (e - s) / 36e5, col, cols: 1 }; slots.push(slot); cluster.push(slot);
    }
    flush();
    return slots;
  }

  function renderTimeline(v, n) {
    const start = n === 1 ? startOfDay(selected) : weekStart(selected), days = [...Array(n)].map((_, i) => addDays(start, i));
    const occ = occurrences(start, addDays(start, n)), cols = `56px repeat(${n},minmax(0,1fr))`;
    const head = n > 1 ? `<div class="tl-head" style="grid-template-columns:${cols}"><div></div>${days.map(d => `<div class="d${sameDay(d, new Date()) ? " today" : ""}${settings.dayList && sameDay(d, selected) ? " sel" : ""}" data-pick="${+d}"><small>${esc(fmt(d, { weekday: "short" }))}</small><b>${d.getDate()}</b></div>`).join("")}</div>` : "";
    const allDay = days.map(d => occ.filter(o => multiDay(o) && touches(o, d)));
    const allRow = allDay.some(x => x.length) ? `<div class="allday" style="grid-template-columns:${cols}"><div class="lbl">all-day</div>${allDay.map(l => `<div>${l.map(chip).join("")}</div>`).join("")}</div>` : "";
    const hours = [...Array(24)].map((_, h) => `<div>${h ? esc(new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric", hour12: !use24() })) : ""}</div>`).join("");
    const columns = days.map(d => {
      const blocks = layoutDay(occ.filter(o => !multiDay(o) && touches(o, d)), d).map(s => {
        const w = 100 / s.cols;
        return `<div class="blk${s.o.pending ? " pending" : ""}" style="--c:${esc(s.o.color)};top:calc(var(--hour)*${s.top});height:calc(var(--hour)*${s.h} - 2px);left:calc(${w * s.col}% + 2px);width:calc(${w}% - 4px)" data-occ="${esc(s.o.key)}"><b>${esc(s.o.title)}</b>${s.h >= .75 ? `<small>${esc(time(s.o.start))}${s.o.location ? " · " + esc(s.o.location) : ""}</small>` : ""}</div>`;
      }).join("");
      const now = sameDay(d, new Date()) ? `<div class="now" style="top:calc(var(--hour)*${(Date.now() - startOfDay(d)) / 36e5})"></div>` : "";
      const wk = (d.getDay() === 0 || d.getDay() === 6) && settings.weekend && n > 1 ? " wkend" : "";
      return `<div class="col${wk}" data-col="${+d}">${blocks}${now}</div>`;
    }).join("");
    v.innerHTML = `<div class="tl">${head}${allRow}<div class="tl-scroll" id="tlScroll"><div class="tl-grid" style="grid-template-columns:${cols}"><div class="hours">${hours}</div>${columns}</div></div></div>`;
    const sc = $("tlScroll"), hourPx = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--hour")) || 52;
    sc.scrollTop = (days.some(d => sameDay(d, new Date())) ? Math.max(0, new Date().getHours() - 1) : 7) * hourPx;
  }

  function rowsHTML(list, day) {
    if (!list.length) return `<p class="muted">No events</p>`;
    return list.map(o => {
      let t = range(o);
      if (day && !o.allDay && !sameDay(o.start, day)) t = sameDay(new Date(+o.end - 1), day) ? "Until " + time(o.end) : "All day";
      return `<button class="row-ev" style="--c:${esc(o.color)}" data-occ="${esc(o.key)}"><i></i><div><b>${esc(o.title)}</b><span>${esc(t)}${o.location ? " · " + esc(o.location) : ""}</span></div>${o.pending ? `<span class="rep pending" title="Waiting to sync">●</span>` : o.recurring ? `<span class="rep">↻</span>` : ""}</button>`;
    }).join("");
  }

  function renderAgenda(v) {
    const start = startOfDay(selected), occ = occurrences(start, addDays(start, 60));
    let html = "";
    for (let i = 0; i < 60; i++) {
      const d = addDays(start, i), list = occ.filter(o => touches(o, d)), today = sameDay(d, new Date());
      if (!list.length && !today) continue;
      html += `<div class="ag-day${today ? " today" : ""}"><b>${d.getDate()}</b><span>${esc(fmt(d, { weekday: "long" }))}</span><span class="muted">${esc(fmt(d, { month: "short", year: "numeric" }))}</span></div><div class="rows">${rowsHTML(list, d)}</div>`;
    }
    v.innerHTML = `<div class="agenda">${html || `<p class="muted" style="padding:24px">Nothing in the next 60 days.</p>`}</div>`;
  }

  function renderDayPanel() {
    const list = occurrences(startOfDay(selected), addDays(startOfDay(selected), 1));
    $("dayPanel").innerHTML = `<div class="wd">${esc(fmt(selected, { weekday: "long" }))}</div><h4>${esc(fmt(selected, { month: "long", day: "numeric" }))}</h4><p class="muted small">${list.length ? list.length + " event" + (list.length > 1 ? "s" : "") : ""}</p><div class="rows" style="padding:0">${rowsHTML(list, selected)}</div>`;
  }

  function renderMini() {
    const m = new Date(selected.getFullYear(), selected.getMonth(), 1), start = weekStart(m);
    let h = `<div class="mt"><button data-mini="-1" aria-label="Previous month">‹</button>${esc(fmt(m, { month: "long", year: "numeric" }))}<button data-mini="1" aria-label="Next month">›</button></div>`;
    h += [...Array(7)].map((_, i) => `<b>${esc(fmt(addDays(start, i), { weekday: "narrow" }))}</b>`).join("");
    for (let i = 0; i < 42; i++) { const d = addDays(start, i); h += `<button data-day="${+d}" class="${d.getMonth() !== m.getMonth() ? "out" : ""}${sameDay(d, new Date()) ? " today" : sameDay(d, selected) ? " sel" : ""}">${d.getDate()}</button>`; }
    $("mini").innerHTML = h;
  }

  function renderCalList() {
    $("calList").innerHTML = calendars.map(c => `<label class="cal-item" style="--c:${esc(c.color || "#2F6FED")}"><input type="checkbox" data-cal="${esc(c.id)}" ${hidden.has(c.id) ? "" : "checked"}><span>${esc(c.name)}</span><button type="button" data-editcal="${esc(c.id)}" aria-label="Edit ${esc(c.name)}">✎</button></label>`).join("") || `<p class="muted small">No calendars yet.</p>`;
  }

  function renderSyncState() {
    const pending = queue.length;
    $("syncState").textContent = syncing ? "Syncing…" : !online ? `Offline${pending ? " · " + pending + " change" + (pending > 1 ? "s" : "") + " waiting" : ""}` : lastSync ? "Synced " + lastSync.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
    $("offline").hidden = online;
    $("offline").textContent = `You're offline. Showing your saved copy${pending ? `; ${pending} change${pending > 1 ? "s" : ""} will be sent when you're back online` : ""}.`;
  }
  function setOnline(v) { online = v; renderSyncState(); }

  // ---------- editor ----------
  let editing = null; // {calId,name,occ} or null for new
  const toInput = (d, allDay) => { const p = n => String(n).padStart(2, "0"); const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; return allDay ? day : `${day}T${p(d.getHours())}:${p(d.getMinutes())}`; };
  const fromInput = (v) => { if (!v) return null; const [d, t] = v.split("T"); const [y, m, dd] = d.split("-").map(Number); const [h, mi] = (t || "0:0").split(":").map(Number); return new Date(y, m - 1, dd, h, mi); };
  function setAllDay(on) {
    for (const id of ["fStart", "fEnd"]) { const el = $(id), d = fromInput(el.value) || new Date(); el.type = on ? "date" : "datetime-local"; el.value = toInput(d, on); }
  }
  /** Special-calendar events are read-only: show them in the editor with everything locked. */
  function setReadOnly(on) {
    for (const id of ["fTitle", "fLocation", "fAllDay", "fStart", "fEnd", "fRepeat", "fCal", "fNotes"]) $(id).disabled = on;
    $("saveBtn").hidden = on;
    $("cancelBtn").textContent = on ? "Close" : "Cancel";
  }
  function showSpecial(occ) {
    editing = null;
    $("eventDlgTitle").textContent = occ.calName + " · special calendar";
    $("fTitle").value = occ.title; $("fLocation").value = ""; $("fNotes").value = occ.notes || "";
    $("fAllDay").checked = occ.allDay;
    $("fStart").type = $("fEnd").type = occ.allDay ? "date" : "datetime-local";
    $("fStart").value = toInput(occ.start, occ.allDay); $("fEnd").value = toInput(occ.allDay ? addDays(occ.end, -1) : occ.end, occ.allDay);
    $("fRepeat").value = ""; $("fCal").innerHTML = `<option>${esc(occ.calName)}</option>`;
    $("deleteBtn").hidden = true; $("eventError").hidden = true;
    setReadOnly(true);
    $("eventDlg").showModal();
  }
  function openEditor(occ, start) {
    if (occ && occ.special) return showSpecial(occ);
    setReadOnly(false);
    editing = occ ? { calId: occ.calId, name: occ.name, occ } : null;
    const writable = calendars.filter(c => !c.readOnly && (c.components || ["VEVENT"]).includes("VEVENT"));
    if (!writable.length) { alertBox("Create a calendar first (sidebar → New calendar)."); return; }
    $("fCal").innerHTML = writable.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("");
    let ev = null, rule = "";
    if (occ) {
      const o = findObj(occ.calId, occ.name); ev = o && ICS.series(o.ics).master;
      const r = ev && ev.rrule;
      if (r) rule = (r.freq === "WEEKLY" && r.byDay.length === 5 && r.interval === 1) ? "WEEKDAYS" : (r.freq === "WEEKLY" && r.interval === 2 && !r.byDay.length) ? "BIWEEKLY" : (r.interval === 1 && !r.byDay.length && !r.count && !r.until) ? r.freq : "KEEP";
    }
    const s = ev ? ev.start : start, e = ev ? ev.end : new Date(+start + settings.length * 6e4), allDay = ev ? ev.allDay : false;
    $("eventDlgTitle").textContent = occ ? "Edit Event" : "New Event";
    $("fTitle").value = ev ? ev.title : ""; $("fLocation").value = ev ? ev.location : ""; $("fNotes").value = ev ? ev.notes : "";
    $("fAllDay").checked = allDay;
    $("fStart").type = $("fEnd").type = allDay ? "date" : "datetime-local";
    $("fStart").value = toInput(s, allDay); $("fEnd").value = toInput(allDay ? addDays(e, -1) : e, allDay);
    $("fRepeat").value = rule; $("fRepeat").querySelector('[value="KEEP"]').hidden = rule !== "KEEP";
    $("fCal").value = occ ? occ.calId : (store.get("c8.lastCal", "") && findCal(store.get("c8.lastCal", "")) ? store.get("c8.lastCal", "") : writable[0].id);
    $("deleteBtn").hidden = !occ; $("eventError").hidden = true;
    $("eventDlg").showModal(); $("fTitle").focus();
  }
  function saveEditor() {
    const allDay = $("fAllDay").checked;
    let start = fromInput($("fStart").value), end = fromInput($("fEnd").value);
    if (!start) { showErr("Pick a start time."); return false; }
    if (allDay) { start = startOfDay(start); end = addDays(startOfDay(end || start), 1); }
    if (!end || end < start) end = allDay ? addDays(start, 1) : new Date(+start + settings.length * 6e4);
    const rep = $("fRepeat").value, calId = $("fCal").value;
    let rrule = null;
    const prevObj = editing && findObj(editing.calId, editing.name), prevMaster = prevObj && ICS.series(prevObj.ics).master;
    if (rep === "KEEP") rrule = prevMaster && prevMaster.rrule;
    else if (rep === "WEEKDAYS") rrule = { freq: "WEEKLY", interval: 1, byDay: [1, 2, 3, 4, 5].map(wd => ({ ord: null, wd })) };
    else if (rep === "BIWEEKLY") rrule = { freq: "WEEKLY", interval: 2, byDay: [] };
    else if (rep) rrule = { freq: rep, interval: 1, byDay: [] };
    const data = { uid: prevMaster ? prevMaster.uid : (crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(16).slice(2)), title: $("fTitle").value.trim(), location: $("fLocation").value.trim(), notes: $("fNotes").value.trim(), start, end, allDay, rrule };
    store.set("c8.lastCal", calId);
    if (editing && prevObj) {
      const ics = ICS.update(prevObj.ics, data);
      if (calId === editing.calId) putEvent(calId, editing.name, ics, prevObj.etag);
      else { deleteEvent(editing.calId, editing.name); putEvent(calId, editing.name, ics, null); }
    } else {
      const name = data.uid.replace(/[^A-Za-z0-9._@-]/g, "") + ".ics";
      putEvent(calId, name, ICS.make(data), null);
    }
    selected = startOfDay(start);
    return true;
  }
  function showErr(t) { $("eventError").textContent = t; $("eventError").hidden = false; }
  async function deleteCurrent() {
    const occ = editing && editing.occ; if (!occ) return;
    const o = findObj(occ.calId, occ.name); if (!o) return;
    let choice = "all";
    if (occ.recurring) { choice = await ask($("deleteDlg")); if (choice === "cancel" || !choice) return; }
    if (choice === "one") putEvent(occ.calId, occ.name, ICS.exclude(o.ics, occ.start), o.etag);
    else deleteEvent(occ.calId, occ.name);
    $("eventDlg").close();
  }
  function ask(dlg) { return new Promise(res => { dlg.returnValue = ""; dlg.showModal(); dlg.addEventListener("close", () => res(dlg.returnValue), { once: true }); }); }
  function alertBox(t) { $("eventError").textContent = t; }

  // ---------- calendars ----------
  async function newCalendar() {
    const name = prompt("Name for the new calendar"); if (!name) return;
    try {
      const r = await api("POST", "/api/calendars", { name, color: ACCENTS[calendars.length % ACCENTS.length] });
      if (!r.ok) throw new Error();
      for (const c of calendars) c.change = -1;
      await sync();
    } catch (e) { setOnline(false); }
  }
  async function editCalendar(id) {
    const c = findCal(id); if (!c) return;
    const name = prompt("Calendar name", c.name); if (name == null) return;
    const color = prompt("Color (hex, e.g. #30A46C)", c.color || "#2F6FED"); if (color == null) return;
    try { await api("PATCH", "/api/calendars/" + encodeURIComponent(id), { name, color }); c.change = -1; await sync(); } catch (e) { setOnline(false); }
  }

  // ---------- settings ----------
  function openSettings() {
    $("sTheme").value = settings.theme; $("sMode").value = settings.mode; $("sWeek").value = String(settings.weekStart);
    $("s24").value = settings.clock; $("sStyle").value = settings.style; $("sLen").value = String(settings.length);
    $("sDayList").checked = settings.dayList; $("sWeekend").checked = settings.weekend;
    renderSpecialSettings();
    $("sAccent").innerHTML = ACCENTS.map(a => `<button type="button" style="--c:${a}" data-accent="${a}" aria-pressed="${a === settings.accent}" aria-label="${a}"></button>`).join("");
    $("sAbout").textContent = `Signed in as ${creds.user}${DESKTOP && DESKTOP.server ? " on " + DESKTOP.server : ""}. Same account as your iPhone, iPad, Mac and Watch.` + (DESKTOP ? ` C8 Calendar ${DESKTOP.version} for ${DESKTOP.platform}.` : "");
    $("settingsDlg").showModal();
  }
  // ---------- special calendars settings ----------
  function renderSpecialSettings() {
    if (!window.Astro) return;
    const on = new Set(settings.special || []), all = on.size === Astro.KINDS.length;
    $("spAll").textContent = all ? "Deselect all" : "Select all";
    $("spCount").textContent = on.size ? `${on.size} of ${Astro.KINDS.length} on` : "All off";
    $("spList").innerHTML = Object.entries(Astro.GROUPS).map(([g, [name, color]]) =>
      `<div class="sp-group"><b style="--c:${color}">${esc(name)}</b>` +
      Astro.KINDS.filter(k => k.group === g).map(k => `<label class="check sp-item"><input type="checkbox" data-special="${k.id}" ${on.has(k.id) ? "checked" : ""}><span><span>${esc(k.title)}</span><small class="muted">${esc(k.detail)}</small></span></label>`).join("") +
      `</div>`).join("");
    const loc = settings.specialLoc;
    $("spLat").value = loc ? loc.lat : ""; $("spLon").value = loc ? loc.lon : "";
    const needs = Astro.KINDS.some(k => k.group === "photo" && on.has(k.id));
    $("spLocState").textContent = loc ? (loc.name || `${(+loc.lat).toFixed(3)}, ${(+loc.lon).toFixed(3)}`) : needs ? "Set a location to see the sun times." : "Only needed for Photography.";
  }
  function setSpecial(list) { settings.special = list; store.set("c8.settings", settings); renderSpecialSettings(); render(); }
  document.addEventListener("change", e => {
    const id = e.target.dataset && e.target.dataset.special; if (!id) return;
    const s = new Set(settings.special || []); e.target.checked ? s.add(id) : s.delete(id); setSpecial([...s]);
  });
  $("spAll").onclick = () => setSpecial((settings.special || []).length === Astro.KINDS.length ? [] : Astro.KINDS.map(k => k.id));
  $("spSetLoc").onclick = () => {
    const lat = parseFloat($("spLat").value.replace(",", ".")), lon = parseFloat($("spLon").value.replace(",", "."));
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) { settings.specialLoc = { lat, lon, name: "" }; store.set("c8.settings", settings); renderSpecialSettings(); render(); }
    else $("spLocState").textContent = "Latitude −90…90, longitude −180…180 (e.g. 40.7128, −74.0060).";
  };
  $("spHere").onclick = () => {
    if (!navigator.geolocation) { $("spLocState").textContent = "Location isn't available here; type the coordinates."; return; }
    $("spLocState").textContent = "Finding you…";
    navigator.geolocation.getCurrentPosition(p => {
      settings.specialLoc = { lat: +p.coords.latitude.toFixed(4), lon: +p.coords.longitude.toFixed(4), name: "" };
      store.set("c8.settings", settings); renderSpecialSettings(); render();
    }, () => { $("spLocState").textContent = "Couldn't get your location; type the coordinates instead."; }, { timeout: 15000 });
  };
  $("spClear").onclick = () => { settings.specialLoc = null; store.set("c8.settings", settings); renderSpecialSettings(); render(); };

  function saveSettings() {
    Object.assign(settings, { theme: $("sTheme").value, mode: $("sMode").value, weekStart: +$("sWeek").value, clock: $("s24").value, style: $("sStyle").value, length: +$("sLen").value, dayList: $("sDayList").checked, weekend: $("sWeekend").checked });
    store.set("c8.settings", settings); render();
  }

  // ---------- navigation ----------
  function step(dir) {
    if (mode === "month") selected = new Date(selected.getFullYear(), selected.getMonth() + dir, 1);
    else selected = addDays(selected, dir * (mode === "day" ? 1 : 7));
    render();
  }
  function setMode(m) { mode = m; render(); }
  function occByKey(k) {
    const [calPart, at] = [k.slice(0, k.lastIndexOf("@")), +k.slice(k.lastIndexOf("@") + 1)];
    const d = new Date(at);
    return occurrences(addDays(startOfDay(d), -1), addDays(startOfDay(d), 2)).find(o => o.key === k) || null;
  }

  // ---------- sign in / out ----------
  /** Addresses to try for what people typed, best first (same rules as the iPhone app). Without "http(s)://" we try
   *  https and then http, because home servers often run plain http on a custom port (e.g. Nextcloud on :8080). */
  function serverURLs(kind, raw) {
    const t = (raw || "").trim();
    if (kind === "icloud") return ["https://caldav.icloud.com/"];
    if (!t) return [];
    let list;
    if (/^[a-z]+:\/\//i.test(t)) list = [t];
    else if (kind === "c8") {
      let u = "http://" + t;
      if (!/^[^/]+:\d+/.test(t) && !/\.ts\.net/.test(t)) u = u.replace(/^(http:\/\/[^/]+)/, "$1:5232");
      list = [u, "https://" + t];
    } else list = ["https://" + t, "http://" + t];
    if (kind === "nextcloud") list = list.map(u => /remote\.php/.test(u) ? u : u.replace(/\/?$/, "/remote.php/dav/"));
    return list;
  }

  async function signIn(user, pass, remember) {
    creds = { user, pass };
    if (DESKTOP) {
      const kind = $("loginKind").value, urls = serverURLs(kind, $("loginUrl").value);
      if (!urls.length) { creds = null; throw new Error("Enter your server's address."); }
      let c = null, msg = "Can't reach the server.";
      for (const url of urls) {
        c = await api("POST", "/__desktop/connect", { url, allowSelfSigned: $("loginSelfSigned").checked }).catch(e => e);
        if (c instanceof Error) { if (c.status === 429) { creds = null; throw c; } continue; }
        if (c.ok || c.status === 401) break; // reached the server (401 = it answered, the login is wrong)
        try { msg = (await c.json()).error || msg; } catch (e) {}
      }
      if (c instanceof Error || !c || !c.ok) {
        creds = null;
        if (c && c.status === 401) throw new Error({
          c8: "Your C8 Calendar Server didn't accept that username or password. Both are case-sensitive; if you pasted them, check for extra spaces.",
          nextcloud: "Nextcloud didn't accept that login. If your account uses two-step login, create an app password in Nextcloud → Settings → Security.",
          icloud: "iCloud didn't accept that login. Use your Apple ID email and an app-specific password from account.apple.com.",
        }[kind] || "The server didn't accept that username or password.");
        throw new Error(msg + (urls.length > 1 ? " (tried " + urls.join(" and ") + ")" : ""));
      }
      store.set("c8.kind", kind);
    }
    const r = await api("GET", "/api/me").catch(e => e);
    if (r instanceof Error || !r.ok) { creds = null; throw new Error(r && r.status === 401 ? "Wrong username or password." : r && r.status === 429 ? RATE_LIMITED : "Can't reach the server."); }
    if (remember) store.set("c8.creds", creds); else { try { sessionStorage.setItem("c8.creds", JSON.stringify(creds)); } catch (e) {} }
    start();
  }
  function signOut(msg) {
    if (creds) { store.del(cacheKey()); store.del(queueKey()); }
    if (DESKTOP && creds) api("POST", "/__desktop/disconnect").catch(() => {});
    store.del("c8.creds"); try { sessionStorage.removeItem("c8.creds"); } catch (e) {}
    creds = null; calendars = []; queue = [];
    $("app").hidden = true; $("login").hidden = false;
    $("loginError").hidden = !msg; $("loginError").textContent = msg || "";
  }
  function start() {
    const cached = store.get(cacheKey(), null);
    if (cached) { calendars = cached.calendars || []; lastSync = cached.lastSync ? new Date(cached.lastSync) : null; }
    queue = store.get(queueKey(), []);
    $("login").hidden = true; $("app").hidden = false;
    render(); sync();
  }

  // ---------- events ----------
  document.addEventListener("click", e => {
    const t = e.target.closest("[data-occ],[data-day],[data-pick],[data-mode],[data-mini],[data-editcal],[data-accent]");
    if (!t) return;
    if (t.dataset.occ) { e.stopPropagation(); const o = occByKey(t.dataset.occ); if (o) openEditor(o); return; }
    if (t.dataset.mode) return setMode(t.dataset.mode);
    if (t.dataset.mini) { selected = new Date(selected.getFullYear(), selected.getMonth() + +t.dataset.mini, 1); return render(); }
    if (t.dataset.editcal) { e.preventDefault(); return editCalendar(t.dataset.editcal); }
    if (t.dataset.accent) { settings.accent = t.dataset.accent; store.set("c8.settings", settings); $("sAccent").querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", b.dataset.accent === settings.accent)); return applyTheme(); }
    if (t.dataset.day) { selected = new Date(+t.dataset.day); $("sidebar").classList.remove("open"); return render(); }
    if (t.dataset.pick) { selected = new Date(+t.dataset.pick); if (!settings.dayList) mode = "day"; return render(); }
  });
  document.addEventListener("dblclick", e => {
    const cell = e.target.closest(".cell[data-day]");
    if (cell) { selected = new Date(+cell.dataset.day); return setMode("day"); }
    const col = e.target.closest(".col[data-col]");
    if (col && !e.target.closest(".blk")) {
      const rect = col.getBoundingClientRect(), hourPx = rect.height / 24;
      const mins = Math.floor(((e.clientY - rect.top) / hourPx) * 2) * 30;
      openEditor(null, new Date(+col.dataset.col + mins * 6e4));
    }
  });
  document.addEventListener("change", e => {
    if (e.target.dataset.cal) { const id = e.target.dataset.cal; e.target.checked ? hidden.delete(id) : hidden.add(id); store.set("c8.hidden", [...hidden]); render(); }
  });
  $("loginForm").addEventListener("submit", async e => {
    e.preventDefault(); $("loginError").hidden = true;
    try { await signIn($("loginUser").value.trim(), $("loginPass").value.trim(), $("loginRemember").checked); }
    catch (err) { $("loginError").textContent = err.message; $("loginError").hidden = false; }
  });
  $("prevBtn").onclick = () => step(-1); $("nextBtn").onclick = () => step(1);
  $("todayBtn").onclick = () => { selected = startOfDay(new Date()); render(); };
  $("addBtn").onclick = () => { const n = new Date(); const s = sameDay(selected, n) ? new Date(n.getFullYear(), n.getMonth(), n.getDate(), Math.min(n.getHours() + 1, 23)) : new Date(selected.getFullYear(), selected.getMonth(), selected.getDate(), 9); openEditor(null, s); };
  $("syncBtn").onclick = () => sync();
  $("settingsBtn").onclick = openSettings;
  $("menuBtn").onclick = () => $("sidebar").classList.toggle("open");
  $("newCalBtn").onclick = newCalendar;
  $("fAllDay").onchange = e => setAllDay(e.target.checked);
  $("cancelBtn").onclick = () => $("eventDlg").close();
  $("deleteBtn").onclick = deleteCurrent;
  $("eventForm").addEventListener("submit", e => { e.preventDefault(); if (saveEditor()) $("eventDlg").close(); });
  $("settingsForm").addEventListener("change", saveSettings);
  $("settingsDlg").addEventListener("close", saveSettings);
  $("signOutBtn").onclick = () => { $("settingsDlg").close(); signOut(); };
  document.addEventListener("keydown", e => {
    if (e.target.closest("input,textarea,select,dialog") || !creds) return;
    if (e.key === "n") { e.preventDefault(); $("addBtn").click(); }
    else if (e.key === "t") $("todayBtn").click();
    else if (e.key === "ArrowLeft") step(-1); else if (e.key === "ArrowRight") step(1);
    else if (["1", "2", "3", "4"].includes(e.key)) setMode(MODES[+e.key - 1][0]);
  });
  window.addEventListener("online", () => sync());
  window.addEventListener("focus", () => sync());
  setInterval(() => { if (document.visibilityState === "visible") sync(); }, 60000);
  setInterval(() => { if (mode !== "month" && mode !== "agenda") { const n = document.querySelector(".now"); if (n) render(); } }, 300000);
  if (!DESKTOP && "serviceWorker" in navigator && location.protocol !== "file:") navigator.serviceWorker.register("sw.js").catch(() => {});

  // Desktop app: show the server choice on the sign-in screen.
  if (DESKTOP) {
    document.title = "C8 Calendar";
    $("serverFields").hidden = false;
    $("loginIntro").textContent = "Connect to the calendar you already use on your iPhone, iPad, Mac or Apple Watch. You need a calendar server: C8 Calendar Server (free, install it on any computer), Nextcloud with its Calendar app, iCloud or any CalDAV server.";
    const kindHelp = () => {
      const k = $("loginKind").value;
      $("loginUrlLabel").hidden = k === "icloud";
      $("selfSignedLabel").hidden = k === "icloud";
      $("loginUserLabel").textContent = k === "icloud" ? "Apple ID (email)" : "Username";
      $("loginPass").placeholder = k === "icloud" ? "App-specific password (account.apple.com)" : "";
    };
    $("loginKind").value = store.get("c8.kind", "c8");
    $("loginKind").onchange = kindHelp; kindHelp();
    if (DESKTOP.server) $("loginUrl").value = DESKTOP.server;
    if (DESKTOP.user) $("loginUser").value = DESKTOP.user;
  }

  // ---------- updates (desktop app) ----------
  async function checkUpdate(force) {
    if (!DESKTOP || !DESKTOP.updates) return null;
    try {
      const r = await fetch("/__desktop/update" + (force ? "?force=1" : ""), { headers: { "X-C8-Token": DESKTOP.token } });
      const u = await r.json();
      $("sUpdateState").textContent = u.error ? u.error : u.available ? `Version ${u.latest} is available (you have ${u.current}).` : `You have the newest version (${u.current}).`;
      const dismissed = store.get("c8.skipUpdate", "");
      if (u.available && (force || dismissed !== u.latest)) {
        $("updateText").textContent = `C8 Calendar ${u.latest} is available.` + (u.canAuto ? "" : " Download it from GitHub.");
        $("updateNowBtn").hidden = !u.canAuto;
        $("updateBanner").hidden = false;
      }
      return u;
    } catch (e) { $("sUpdateState").textContent = "Couldn't check for updates."; return null; }
  }
  async function installUpdate() {
    $("updateNowBtn").disabled = true; $("updateText").textContent = "Downloading and checking the update…";
    try {
      const r = await fetch("/__desktop/update/install", { method: "POST", headers: { "X-C8-Token": DESKTOP.token } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "Update failed");
      $("updateText").textContent = "Installing… C8 Calendar will reopen in a moment.";
      $("updateLaterBtn").hidden = true; $("updateNowBtn").hidden = true;
    } catch (e) { $("updateText").textContent = e.message; $("updateNowBtn").disabled = false; }
  }
  if (DESKTOP && DESKTOP.updates) {
    $("sUpdates").hidden = false; $("sAutoUpdateLabel").hidden = false;
    $("sAutoUpdate").checked = store.get("c8.autoUpdate", true);
    $("sAutoUpdate").onchange = e => store.set("c8.autoUpdate", e.target.checked);
    $("checkUpdateBtn").onclick = () => { $("sUpdateState").textContent = "Checking…"; checkUpdate(true); };
    $("updateNowBtn").onclick = installUpdate;
    $("updateLaterBtn").onclick = async () => { const u = await checkUpdate(false); if (u && u.latest) store.set("c8.skipUpdate", u.latest); $("updateBanner").hidden = true; };
    if (store.get("c8.autoUpdate", true)) { setTimeout(() => checkUpdate(false), 3000); setInterval(() => checkUpdate(false), 6 * 3600 * 1000); }
  }

  // Small hook for automated tests (tools/webcheck); does nothing on its own.
  window.__c8 = { putEvent, deleteEvent, sync, findObj, calendars: () => calendars, queue: () => queue, online: () => online };

  if (creds) start(); else { applyTheme(); $("login").hidden = false; }
  // Link straight to the special-calendar settings: …/#special-settings
  if (creds && location.hash === "#special-settings") { openSettings(); $("spBox").open = true; }
})();
