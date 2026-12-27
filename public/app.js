// Sous kitchen board. Plain JS, no build step.

import { behindBy, behindText, byPlan, dishTag, hasPlan, OFFER_SHIFT, planView, several } from "./plan.js";
import { convertText } from "./units.js";

const $ = (id) => document.getElementById(id);
const KEY_STORE = "sous.key";
const UNITS_STORE = "sous.units";
let units = localStorage.getItem(UNITS_STORE) === "imperial" ? "imperial" : "metric";
/** Quantities in the chosen units (metric or imperial). */
const u = (text) => convertText(text, units);
const EYE_STORE = "sous.eye";

let ws;
let state = null;
let kitchenTz; // time zone for every clock time, so the board and Claude agree
let clockSkew = 0; // serverNow - Date.now()
let reconnectDelay = 500;
let eye = null; // { stream, name, deviceId, label, photo, front, withBoard }
/** Whether this device is only a camera, showing nothing but the eye screen. */
const eyeOnly = () => Boolean(eye && !eye.withBoard);
let editingTimer = null;
let lastHeard = 0; // when the server last sent anything
let resendAcks = false; // set on (re)connect
/** "Got it" taps the server hasn't confirmed yet, as "timerId@endsAt" or an alert id. Silences this screen even offline. */
const gotItTaps = new Set();

// ---------------------------------------------------------------------------
// Sign in

function takeKeyFromUrl() {
  // The key can be shared as https://host/#k=KEY (e.g. in a QR code). The
  // fragment never reaches the server; we store it and clean the URL.
  const m = /(?:^#|&)k=([^&]+)/.exec(location.hash);
  if (m) {
    localStorage.setItem(KEY_STORE, decodeURIComponent(m[1]));
    history.replaceState(null, "", location.pathname);
  }
}

function loginMessage(text, isError = true) {
  const el = $("login-error");
  el.textContent = text;
  el.classList.toggle("error", isError);
  el.hidden = !text;
}

function key() {
  return localStorage.getItem(KEY_STORE);
}

function showScreen(id) {
  for (const s of ["login", "board", "eye", "recipes"]) $(s).hidden = s !== id;
  placeEyeVideo();
}

$("login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  localStorage.setItem(KEY_STORE, $("login-token").value.trim());
  loginMessage("Checking…", false);
  ws?.close();
  connect();
});

// ---------------------------------------------------------------------------
// Connection

function connect() {
  if (!key()) {
    showScreen("login");
    return;
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const sock = new WebSocket(`${proto}://${location.host}/ws`);
  ws = sock;
  lastHeard = Date.now();
  let opened = false;
  // The first message is the key. The server answers with the board's state.
  ws.onopen = () => sock.send(JSON.stringify({ type: "auth", token: key() }));
  const signedIn = () => {
    opened = true;
    resendAcks = true;
    reconnectDelay = 500;
    loginMessage("");
    $("status").classList.add("on");
    if (eye) becomeEye(eye.name);
  };
  ws.onmessage = (ev) => {
    if (ws !== sock) return;
    lastHeard = Date.now();
    if (!opened) signedIn();
    handle(JSON.parse(ev.data));
  };
  ws.onclose = (ev) => {
    if (ws !== sock) return; // already replaced by a newer connection
    $("status").classList.remove("on");
    if (ev.code === 4029) {
      showScreen("login");
      loginMessage("Too many wrong keys. Wait 15 minutes and try again.");
      return;
    }
    if (ev.code === 4001) {
      localStorage.removeItem(KEY_STORE);
      loginMessage("That key didn't work. Check SOUS_TOKEN.");
      stopEye(false);
      showScreen("login");
      return;
    }
    $("eye-status").textContent = "Reconnecting…";
    if (!opened && !state) {
      // Never got in: say so instead of leaving the sign-in screen silent.
      showScreen("login");
      loginMessage("Can't reach Sous right now. Retrying…");
    }
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 5000);
  };
}

// The server sends a heartbeat every 10 s. If it goes quiet (Wi-Fi drop, device
// slept) the socket can look open but be dead, so start a new one.
function checkConnection() {
  // An eye waits until the server has dropped the old socket too, or it would
  // come back as "Stove 2".
  const patience = eye ? 45_000 : 25_000;
  if (!ws || ws.readyState !== WebSocket.OPEN || Date.now() - lastHeard < patience) return;
  const dead = ws;
  $("status").classList.remove("on");
  connect();
  dead.close();
}
setInterval(checkConnection, 5000);

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  else toast("Not connected");
}

function act(action, args = {}) {
  send({ type: "action", action, ...args });
}

function handle(msg) {
  switch (msg.type) {
    case "state": {
      const prev = state;
      state = msg.board;
      state.cameras = msg.cameras;
      state.watches = msg.watches ?? [];
      state.lowTokenReady = msg.lowTokenReady === true;
      clockSkew = msg.serverNow - Date.now();
      kitchenTz = msg.timeZone;
      if (!eyeOnly() && $("recipes").hidden) showScreen("board");
      syncGotIt();
      keepAwake();
      render();
      if (!prev || msg.board.version !== prev.version) chefReact(prev, state);
      if (!$("recipes").hidden) {
        renderRecipeList();
        updateCookButton();
      }
      break;
    }
    case "closePanels":
      if (eyeOnly()) break;
      closeSheets();
      closePhoto();
      if (!$("recipes").hidden) closeRecipes();
      break;
    case "watchPhoto":
      watchPhotos.set(msg.watch, { at: msg.at, data: msg.data });
      showWatchPhotos();
      break;
    case "capture":
      captureFrame(msg.reqId, msg.region, msg.light === true, msg.small === true);
      break;
    case "eye":
      if (eye) {
        eye.name = msg.name;
        saveEye();
        $("eye-name").textContent = msg.name;
        $("eye-status").textContent = "Ready";
        renderEyeSheet();
      }
      break;
    case "error":
      toast(msg.message);
      break;
    case "recipes":
    case "recipe":
    case "recipeError":
      handleRecipeMessage(msg);
      break;
  }
}

// ---------------------------------------------------------------------------
// Board rendering

const SECTION_NAME = { prep: "Mise en place", cook: "Cook" };

function orderedSteps() {
  if (!state) return [];
  return inOrder(state);
}

/** Prep, then cook. With several dishes, by planned start. */
function inOrder(board) {
  const steps = [...board.steps.filter((s) => s.section === "prep"), ...board.steps.filter((s) => s.section === "cook")];
  return several(board) ? byPlan(steps) : steps;
}

function render() {
  if (!state) return;
  const steps = orderedSteps();
  const remaining = steps.filter((s) => !s.done);
  const current = remaining[0];

  $("recipe-title").textContent = state.title ?? "";
  $("plan-btn").hidden = !hasPlan(state);
  if (current && several(state)) {
    $("progress").textContent = `${steps.filter((s) => s.done).length}/${steps.length} steps`;
  } else if (current) {
    const inSection = steps.filter((s) => s.section === current.section);
    const pos = inSection.filter((s) => s.done).length + 1;
    $("progress").textContent = `${SECTION_NAME[current.section]} ${pos}/${inSection.length}`;
  } else {
    $("progress").textContent = steps.length ? `${steps.length}/${steps.length} done` : "";
  }

  const card = $("current");
  card.classList.toggle("empty", !steps.length && !state.picked);
  card.classList.toggle("picked", !steps.length && !!state.picked);
  card.classList.toggle("finished", steps.length > 0 && !current);
  $("current-dish").replaceChildren(...stepTags(current));
  if (current) {
    // With several dishes, the dish and its time say more than the section.
    $("current-section").textContent = several(state) && current.dish ? "" : SECTION_NAME[current.section];
    $("current-text").textContent = u(current.text);
    $("current-detail").textContent = u(current.detail ?? "");
  } else if (steps.length) {
    $("current-section").textContent = "All done";
    $("current-text").textContent = "Time to eat!";
    $("current-detail").textContent = "";
  } else if (state.picked) {
    $("current-section").textContent = "Picked";
    $("current-text").textContent = state.picked.title;
    $("current-detail").textContent = "Tell Claude: “I picked a recipe, let's cook.”";
  } else {
    $("current-section").textContent = "";
    $("current-text").textContent = "What are we cooking? Ask Claude, or pick something from Recipes.";
    const cams = state.cameras?.length ? `Eyes connected: ${state.cameras.join(", ")}` : "";
    $("current-detail").textContent = cams;
  }

  const next = $("next");
  next.replaceChildren(
    ...remaining.slice(1, 5).map((s) => {
      const li = document.createElement("li");
      li.dataset.id = s.id;
      const tags = stepTags(s);
      if (tags.length) {
        const line = document.createElement("span");
        line.className = "n-tags";
        line.append(...tags);
        li.append(line);
      } else if (s.section !== current?.section) {
        const sec = document.createElement("span");
        sec.className = "n-section";
        sec.textContent = `Then: ${SECTION_NAME[s.section]}`;
        li.append(sec);
      }
      const t = document.createElement("span");
      t.className = "n-text";
      t.textContent = u(s.text);
      li.append(t);
      if (s.detail) {
        const d = document.createElement("span");
        d.className = "n-detail";
        d.textContent = u(s.detail);
        li.append(d);
      }
      return li;
    }),
  );

  renderSegments(steps, current);
  document.body.classList.toggle("all-done", steps.length > 0 && !current);

  $("done-btn").disabled = !current;
  $("done-btn").dataset.step = current?.id ?? "";
  $("undo-btn").disabled = !steps.some((s) => s.done);

  fitCurrent();
  if (!$("steps-sheet").hidden) renderStepsList();
  if (!$("watch-sheet").hidden) renderWatchSheet();
  renderLowToken();
  renderNotices();
  renderLate();
  renderTimers();
  fitNext();
}

/** The dish as a coloured tag, and the planned start. Nothing for a plain recipe. */
function stepTags(step) {
  if (!step) return [];
  const tags = [dishTag(state, step)];
  if (step.startAt !== undefined) {
    const time = document.createElement("span");
    time.className = "step-time";
    time.textContent = clock(step.startAt);
    tags.push(time);
  }
  return tags.filter(Boolean);
}

// ---- Running late: how much, and one button that moves the plan ----

let lateWaved = 0; // minutes behind when someone tapped it away; back after 5 more

function shiftButton(minutes) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn shift";
  b.textContent = `Shift everything by ${minutes} min`;
  b.addEventListener("click", () => act("shiftPlan", { minutes }));
  return b;
}

function renderLate() {
  const behind = state ? behindBy(state.steps, serverNow()) : 0;
  const minutes = Math.round(behind / 60_000);
  if (behind <= OFFER_SHIFT) lateWaved = 0;
  const show = behind > OFFER_SHIFT && (!lateWaved || minutes >= lateWaved + 5);
  const box = $("late");
  if (box.dataset.minutes === String(show ? minutes : "")) return;
  box.dataset.minutes = show ? minutes : "";
  if (!show) return box.replaceChildren();
  const el = document.createElement("div");
  el.className = "notice late";
  const text = document.createElement("span");
  text.textContent = behindText(behind);
  const away = document.createElement("button");
  away.type = "button";
  away.className = "btn";
  away.textContent = "✕";
  away.setAttribute("aria-label", "Not now");
  away.addEventListener("click", () => {
    lateWaved = minutes;
    renderLate();
  });
  el.append(text, shiftButton(minutes), away);
  box.replaceChildren(el);
}

function renderPlan(list) {
  const now = serverNow();
  const behind = behindBy(state.steps, now);
  const status = document.createElement("div");
  status.className = `plan-status${behind > OFFER_SHIFT ? " late" : ""}`;
  const text = document.createElement("b");
  text.textContent = behindText(behind);
  status.append(text);
  if (behind > OFFER_SHIFT) status.append(shiftButton(Math.round(behind / 60_000)));
  list.replaceChildren(status, planView(state, { now, clock, text: u, width: list.clientWidth || 600 }));
}

setInterval(() => {
  if (!state) return;
  renderLate();
  if (!$("steps-sheet").hidden && stepsTab === "plan") renderStepsList();
}, 5000);
window.addEventListener("resize", () => {
  if (!$("steps-sheet").hidden && stepsTab === "plan") renderStepsList();
});

// ---- Camera notices: a quiet bar, gone when solved or tapped away ----

let seenNotices = null;

function renderNotices() {
  const list = state?.notices ?? [];
  const fresh = seenNotices && list.some((n) => !seenNotices.has(n.id));
  seenNotices = new Set(list.map((n) => n.id));
  $("notices").replaceChildren(
    ...list.map((n) => {
      const el = document.createElement("div");
      el.className = "notice";
      const text = document.createElement("span");
      text.textContent = `${{ battery: "🪫", gemini: "⚠️" }[n.kind] ?? "📷"} ${n.text}`;
      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = "btn";
      ok.textContent = "OK";
      ok.addEventListener("click", () => act("dismissNotice", { notice: n.id }));
      el.append(text, ok);
      return el;
    }),
  );
  // One soft "bing bing", unless something louder is going on.
  if (fresh && !eyeOnly() && !alarmSound) {
    chime(true);
    setTimeout(() => {
      if (!alarmLoop) audioMode("ambient");
    }, 1500);
  }
}

// A thin segmented bar on the step card: one segment per step.
function renderSegments(steps, current) {
  const seg = $("seg");
  if (!steps.length || steps.length > 24) {
    seg.replaceChildren();
    return;
  }
  seg.replaceChildren(
    ...steps.map((s) => {
      const i = document.createElement("i");
      if (s.done) i.className = "done";
      else if (s === current) i.className = "now";
      return i;
    }),
  );
}

// Long steps shrink until they fit the card, so nothing needs scrolling.
function fitCurrent() {
  const card = $("current");
  const text = $("current-text");
  const detail = $("current-detail");
  card.classList.remove("tight");
  if (shrinkToFit(card, text, detail, 0.55)) return;
  // Really short of room: cut the detail to one line rather than shrink the step further.
  card.classList.add("tight");
  shrinkToFit(card, text, detail, 0.4);
}

function shrinkToFit(card, text, detail, min) {
  text.style.fontSize = "";
  detail.style.fontSize = "";
  const base = parseFloat(getComputedStyle(text).fontSize);
  const baseDetail = parseFloat(getComputedStyle(detail).fontSize);
  const fits = () => card.scrollHeight <= card.clientHeight + 1;
  for (let scale = 0.95; !fits() && scale >= min; scale -= 0.05) {
    text.style.fontSize = `${base * scale}px`;
    detail.style.fontSize = `${Math.max(16, baseDetail * scale)}px`;
  }
  return fits();
}

/** Upcoming steps show whole or not at all. */
function fitNext() {
  const list = $("next");
  const items = [...list.children];
  // offsetTop ignores the entrance animation; both share the same offset parent.
  const bottom = list.offsetTop + list.offsetHeight + 1;
  for (const li of items) li.classList.toggle("no-room", li.offsetTop + li.offsetHeight > bottom);
}

window.addEventListener("resize", fitCurrent);
// Timers appearing or the chef's bubble growing also change the card's room.
new ResizeObserver(() => fitCurrent()).observe($("current"));
new ResizeObserver(() => fitNext()).observe($("next"));

let stepsTab = "steps"; // "plan" | "steps" | "ingredients" | "tools"

function renderStepsList() {
  const steps = orderedSteps();
  if (stepsTab === "plan" && !hasPlan(state)) stepsTab = "steps";
  $("steps-sheet").classList.toggle("plan-open", stepsTab === "plan");
  document.querySelector('#steps-sheet [data-tab="plan"]').hidden = !hasPlan(state);
  const items = { ingredients: state?.ingredients ?? [], tools: state?.tools ?? [] };
  for (const b of document.querySelectorAll("#steps-sheet [data-tab]")) {
    const tab = b.dataset.tab;
    const list = tab === "plan" ? [] : tab === "steps" ? steps : items[tab];
    const left = tab === "steps" ? list.filter((x) => !x.done).length : list.filter((x) => !x.have).length;
    b.setAttribute("aria-selected", String(tab === stepsTab));
    b.classList.toggle("active", tab === stepsTab);
    b.dataset.count = list.length ? String(left || "✓") : "";
  }
  $("steps-title").textContent = state?.title || "All steps";
  $("sheet-hint").textContent = stepsTab === "steps" ? "Tap a step to tick it off." : "Tap each one as you get it out.";
  for (const b of document.querySelectorAll("#units [data-units]")) b.classList.toggle("active", b.dataset.units === units);
  $("full-recipe").hidden = !state?.recipePath;
  const list = $("steps-list");
  if (stepsTab === "plan") return renderPlan(list);
  list.replaceChildren();
  if (stepsTab !== "steps") return renderItems(list, stepsTab, items[stepsTab]);
  if (!steps.length) {
    list.innerHTML = '<p class="hint">No steps yet.</p>';
    return;
  }
  const current = steps.find((s) => !s.done);
  const groups = several(state)
    ? [["All dishes, in order", steps]]
    : ["prep", "cook"].map((section) => [SECTION_NAME[section], steps.filter((s) => s.section === section)]);
  for (const [name, group] of groups) {
    if (!group.length) continue;
    const h = document.createElement("h3");
    h.textContent = name;
    list.append(h);
    for (const s of group) {
      const row = checkRow(s.text, s.detail, s.done, s === current);
      const tags = stepTags(s);
      if (tags.length) {
        const line = document.createElement("span");
        line.className = "n-tags";
        line.append(...tags);
        row.querySelector(".s-body").prepend(line);
      }
      row.addEventListener("click", () => act(s.done ? "reopen" : "done", { step: s.id }));
      list.append(row);
    }
  }
}

function renderItems(list, kind, items) {
  if (!items.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = state?.title
      ? `No ${kind} listed yet. Ask Claude: "put the ${kind} on the board".`
      : "No recipe on the board yet.";
    list.append(p);
    return;
  }
  let group;
  const dishes = several(state) ? state.dishes : [];
  for (const it of items) {
    const name = [dishes.find((d) => d.id === it.dish)?.title, it.group].filter(Boolean).join(": ");
    if (name !== group) {
      group = name;
      if (group) {
        const h = document.createElement("h3");
        h.textContent = group;
        list.append(h);
      }
    }
    const row = checkRow(it.text, null, it.have, false, it.amount);
    row.classList.add("item-row");
    row.addEventListener("click", () => act("have", { kind, item: it.id, have: !it.have }));
    list.append(row);
  }
}

function checkRow(text, detail, done, now, amount) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = `step-row${done ? " done" : ""}${now ? " now" : ""}`;
  const box = document.createElement("span");
  box.className = "box";
  box.textContent = done ? "✓" : "";
  const body = document.createElement("span");
  body.className = "s-body";
  const t = document.createElement("span");
  t.className = "s-text";
  t.textContent = u(text);
  body.append(t);
  if (detail) {
    const d = document.createElement("span");
    d.className = "s-detail";
    d.textContent = u(detail);
    body.append(d);
  }
  row.append(box, body);
  if (amount) {
    const a = document.createElement("span");
    a.className = "s-amount";
    a.textContent = u(amount);
    row.append(a);
  }
  return row;
}

for (const b of document.querySelectorAll("#units [data-units]")) {
  b.addEventListener("click", () => {
    units = b.dataset.units;
    localStorage.setItem(UNITS_STORE, units);
    render();
    renderStepsList();
  });
}

for (const b of document.querySelectorAll("#steps-sheet [data-tab]")) {
  b.addEventListener("click", () => {
    stepsTab = b.dataset.tab;
    renderStepsList();
    $("steps-sheet").scrollTop = 0;
  });
}

// ---------------------------------------------------------------------------
// Timers

function fmt(sec) {
  const s = Math.max(0, Math.ceil(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

function serverNow() {
  return Date.now() + clockSkew;
}

function ringingTimers() {
  if (!state) return [];
  const now = serverNow();
  return state.timers.filter((t) => t.endsAt <= now && !t.dismissed && !gotItTaps.has(tapKey(t)));
}

const tapKey = (t) => `${t.id}@${t.endsAt}`;

const WATCH_TITLE = { done: "it's done", warn: "take a look", ended: "watch finished", lost: "can't see", temp: "target reached" };

/** Everything ringing right now: ended timers, temperatures at their target and camera watch alerts. */
function ringing() {
  if (!state) return [];
  const timers = ringingTimers().map((t) => ({
    key: tapKey(t),
    kind: "timer",
    title: t.label,
    detail: t.then ? thenText(t) : "",
    startsSec: t.then?.[0].durationSec,
    when: "Time's up",
    at: t.endsAt,
    ack: () => act("dismissTimer", { timer: t.id }),
    lengthSec: t.setSec ?? t.durationSec,
    extend: (seconds) => act("extendTimer", { timer: t.id, seconds }),
  }));
  const alerts = (state.alerts ?? [])
    .filter((a) => !gotItTaps.has(a.id))
    .map((a) => ({
      key: a.id,
      kind: a.kind,
      watchId: a.watchId,
      title: `${a.label}: ${WATCH_TITLE[a.kind] ?? a.kind}`,
      detail: a.detail ?? "",
      when: a.kind === "temp" ? "Read" : "Seen",
      at: a.firedAt,
      ack: () => act("ackAlert", { alert: a.id }),
      ...(a.kind === "done" || a.kind === "ended" ? watchExtension(a.watchId) : {}),
    }));
  return [...timers, ...alerts];
}

/** A finished watch can carry on; after a warning it is still running anyway. */
function watchExtension(id) {
  const w = state.watches?.find((x) => x.id === id);
  return w ? { lengthSec: watchLength(w), extend: (seconds) => act("extendWatch", { watch: id, seconds }) } : {};
}

const watchLength = (w) => w.lengthSec ?? Math.round((w.endsAt - w.startsAt) / 1000);

/** "45 sec", "1 min 30 sec", "5 min" or "1 h 30 min". */
function lengthText(sec) {
  if (sec < 60) return `${Math.round(sec)} sec`;
  if (sec < 600 && Math.round(sec % 60)) return `${Math.floor(sec / 60)} min ${Math.round(sec % 60)} sec`;
  const min = Math.round(sec / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
}

/** "then: Smelts out, 3 min" */
function thenText(t) {
  const [next, ...rest] = t.then;
  return `then: ${next.label}, ${lengthText(next.durationSec)}${rest.length ? ` (+${rest.length} more)` : ""}`;
}

/** Ways to give more time: 1 minute, 5 minutes, the same again, or a time of your own. */
function moreTimeButtons(lengthSec, extend) {
  const box = document.createElement("div");
  box.className = "more-time";
  box.addEventListener("click", (e) => e.stopPropagation()); // on an alarm, the card behind it means "Got it"
  const button = (label, onClick) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn";
    b.textContent = label;
    b.addEventListener("click", onClick);
    return b;
  };
  let minutes = 10;
  const own = document.createElement("div");
  own.className = "own-time";
  own.hidden = true;
  const input = document.createElement("input");
  input.className = "input";
  input.type = "number";
  input.inputMode = "decimal";
  input.min = "0.5";
  input.max = "240";
  input.step = "any";
  input.setAttribute("aria-label", "Minutes to add");
  const show = (n) => {
    minutes = Math.min(240, Math.max(1, n));
    input.value = minutes;
  };
  const add = () => {
    const sec = Math.round(Number(input.value) * 60);
    if (sec >= 1 && sec <= 240 * 60) extend(sec);
    else toast("Pick between 1 and 240 minutes");
  };
  input.addEventListener("input", () => (minutes = Number(input.value) || minutes));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") add();
  });
  show(minutes);
  own.append(
    button("−", () => show(Math.ceil(minutes) - 1)),
    input,
    button("+", () => show(Math.floor(minutes) + 1)),
    button("Add minutes", add),
  );
  own.lastChild.classList.add("own-add");
  const quick = document.createElement("div");
  quick.className = "quick-time";
  quick.append(
    button("+1 min", () => extend(60)),
    button("+5 min", () => extend(300)),
    button(`Same again (${lengthText(lengthSec)})`, () => extend()),
    button("Pick a time", () => (own.hidden = !own.hidden)),
  );
  box.append(quick, own);
  return box;
}

function gotIt(key) {
  const item = ringing().find((x) => x.key === key);
  if (!item) return;
  gotItTaps.add(key);
  // Offline, it goes out on the next connection.
  if (ws?.readyState === WebSocket.OPEN) item.ack();
  renderTimers();
}

/** Forget taps the server has confirmed; after a reconnect, send the others again. */
function syncGotIt() {
  for (const k of gotItTaps) {
    const t = state.timers.find((x) => tapKey(x) === k);
    const a = (state.alerts ?? []).find((x) => x.id === k);
    if (!a && (!t || t.dismissed)) gotItTaps.delete(k);
    else if (resendAcks && a) act("ackAlert", { alert: a.id });
    else if (resendAcks) act("dismissTimer", { timer: t.id });
  }
  resendAcks = false;
}

function renderTimers() {
  if (!state) return;
  const now = serverNow();
  const wrap = $("timers");
  const timers = state.timers
    .filter((t) => !(t.endsAt <= now && (t.dismissed || gotItTaps.has(tapKey(t)))))
    .sort((a, b) => a.endsAt - b.endsAt);
  // Reuse buttons so taps aren't lost when the countdown redraws.
  const existing = new Map([...wrap.children].map((el) => [el.dataset.id, el]));
  const keep = new Set();
  for (const t of timers) {
    let el = existing.get(t.id);
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.className = "timer";
      el.dataset.id = t.id;
      el.innerHTML = '<span class="t-label"></span><span class="t-left"></span><span class="t-sub"><span class="t-at"></span><span class="t-then"></span></span><span class="t-bar"></span>';
      el.addEventListener("click", () => onTimerTap(el.dataset.id));
    }
    const left = (t.endsAt - now) / 1000;
    const ringing = left <= 0;
    el.classList.toggle("ringing", ringing);
    el.classList.toggle("long", left >= 3600);
    el.classList.toggle("soon", !ringing && left <= 60);
    el.querySelector(".t-label").textContent = ringing ? t.label : t.label;
    el.querySelector(".t-left").textContent = ringing ? "DONE" : fmt(left);
    el.querySelector(".t-at").textContent = `${ringing ? "rang" : "rings"} ${clock(t.endsAt)}`;
    el.querySelector(".t-then").textContent = t.then ? thenText(t) : "";
    const frac = t.durationSec > 0 ? Math.min(1, Math.max(0, left / t.durationSec)) : 0;
    el.querySelector(".t-bar").style.transform = `scaleX(${frac})`;
    // Keep sorted order, but only move a tile when needed: re-inserting it
    // would restart its entrance animation on every tick.
    const want = wrap.children[keep.size];
    if (want !== el) wrap.insertBefore(el, want ?? null);
    keep.add(t.id);
  }
  for (const p of state.temps ?? []) {
    const el = existing.get(p.id) ?? tempTile(p.id);
    renderTemp(el, p, now);
    const want = wrap.children[keep.size];
    if (want !== el) wrap.insertBefore(el, want ?? null);
    keep.add(p.id);
  }
  for (const [id, el] of existing) if (!keep.has(id)) el.remove();
  renderWatches();
  updateAlarm();
  renderAlarm();
  chefWatchAlarms();
  document.body.classList.toggle("alarming", ringing().some((x) => x.kind !== "done"));
}

function onTimerTap(id) {
  const t = state?.timers.find((x) => x.id === id);
  if (!t) return;
  if (t.endsAt <= serverNow()) {
    gotIt(tapKey(t));
    return;
  }
  editingTimer = id;
  $("timer-edit-title").textContent = t.label;
  $("timer-more").replaceChildren(
    moreTimeButtons(t.setSec ?? t.durationSec, (seconds) => {
      act("extendTimer", { timer: id, seconds });
      closeSheets();
    }),
  );
  $("timer-next").hidden = !t.then;
  $("timer-next-what").textContent = t.then ? thenText(t) : "";
  openSheet("timer-edit");
}

setInterval(renderTimers, 250);

// ---- Temperatures: a card beside the timers, tap to enter a reading ----

const TEMP_STALE_MS = 5 * 60_000;
let editingTemp = null;
let typed = "";

function tempTile(id) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "timer temp";
  el.dataset.id = id;
  el.innerHTML =
    '<span class="t-label"></span><span class="t-left"><b></b><small></small></span><span class="t-sub"><span class="t-then"></span><span class="t-at"></span></span><span class="t-bar"></span>';
  el.addEventListener("click", () => openTemp(id));
  return el;
}

/** "~20:30–20:32" */
function etaText(eta) {
  const [from, to] = [clock(eta.from), clock(eta.to)];
  return from === to ? `~${to}` : `~${from}–${to}`;
}

function renderTemp(el, p, now) {
  const ago = now - p.at;
  const status = p.reached ? "target reached" : p.eta && p.eta.to > now ? etaText(p.eta) : p.near ? "almost there" : "";
  el.classList.toggle("stale", ago > TEMP_STALE_MS);
  el.classList.toggle("soon", p.near && ago <= TEMP_STALE_MS);
  el.classList.toggle("reached", p.reached);
  el.querySelector(".t-label").textContent = p.label;
  el.querySelector("b").textContent = `${p.value}°`;
  el.querySelector("small").textContent = p.target === undefined ? p.unit : `/ ${p.target}°${p.unit}`;
  el.querySelector(".t-then").textContent = status;
  el.querySelector(".t-at").textContent = ago < 60_000 ? "just now" : `${Math.floor(ago / 60_000)} min ago`;
  el.querySelector(".t-bar").style.transform = `scaleX(${p.progress ?? 0})`;
}

function openTemp(id) {
  const p = state?.temps?.find((x) => x.id === id);
  if (!p) return;
  editingTemp = id;
  typed = "";
  $("temp-title").textContent = p.label;
  $("temp-last").textContent = `Last ${p.value}°${p.unit} at ${clock(p.at)}${p.target === undefined ? "" : ` · target ${p.target}°${p.unit}`}`;
  $("temp-unit").textContent = `°${p.unit}`;
  typeTemp("");
  openSheet("temp-sheet");
}

function typeTemp(key) {
  if (key === "⌫") typed = typed.slice(0, -1);
  else if (key === "." ? !typed.includes(".") : typed.replace(".", "").length < 4) typed += key;
  $("temp-typed").textContent = typed || "–";
  $("temp-save").disabled = !(Number(typed) > 0);
}

function saveTemp() {
  if (!editingTemp || !(Number(typed) > 0)) return;
  act("logTemp", { temp: editingTemp, value: Number(typed) });
  closeSheets();
}

$("temp-pad").replaceChildren(
  ..."123456789.0⌫".split("").map((key) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = key;
    if (key === "⌫") b.setAttribute("aria-label", "Delete");
    b.addEventListener("click", () => typeTemp(key));
    return b;
  }),
);
$("temp-save").addEventListener("click", saveTemp);
$("temp-clear").addEventListener("click", () => {
  if (editingTemp) act("clearTemp", { temp: editingTemp });
  closeSheets();
});
document.addEventListener("keydown", (e) => {
  if ($("temp-sheet").hidden || e.metaKey || e.ctrlKey || e.altKey) return;
  if (/^[0-9.]$/.test(e.key)) typeTemp(e.key);
  else if (e.key === "Backspace") typeTemp("⌫");
  else if (e.key === "Enter" && Number(typed) > 0) saveTemp();
  else return;
  e.preventDefault();
});

// ---- Camera watches: the latest note from each, on the board ----

const VERDICT_ICON = { keep_watching: "👁", warn: "⚠️", done: "✅", unclear: "❔", failed: "📵" };
const seenNotes = new Map();

function watchTiming(w) {
  const now = serverNow();
  if (w.status !== "active") return w.status === "done" ? "done" : "time's up";
  if (now < w.startsAt) return `starts in ${fmt((w.startsAt - now) / 1000)}`;
  return now >= w.nextAt ? "looking…" : `next look ${fmt((w.nextAt - now) / 1000)}`;
}

/** Kitchen clock time, e.g. "19:45". */
function clock(at, withSeconds = false) {
  const second = withSeconds ? "2-digit" : undefined;
  return new Date(at).toLocaleTimeString("en-GB", { timeZone: kitchenTz, hour: "2-digit", minute: "2-digit", second });
}

function renderWatches() {
  const wrap = $("watches");
  const rows = new Map([...wrap.children].map((el) => [el.dataset.id, el]));
  for (const w of state.watches ?? []) {
    let el = rows.get(w.id);
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.dataset.id = w.id;
      el.innerHTML =
        '<span class="w-icon"></span><span class="w-body"><span class="w-head"></span><span class="w-note"></span></span><span class="w-next"></span>';
      el.addEventListener("click", () => {
        openWatch = el.dataset.id;
        openSheet("watch-sheet");
      });
      wrap.append(el);
    }
    const note = w.notes.at(-1);
    el.className = `watch ${w.status} ${note?.verdict ?? ""}`;
    el.querySelector(".w-icon").textContent = VERDICT_ICON[note?.verdict] ?? "👁";
    el.querySelector(".w-head").textContent = note ? `${w.camera} · ${clock(note.at)} · look ${w.notes.length}` : w.camera;
    el.querySelector(".w-note").textContent = note?.text ?? w.brief;
    el.querySelector(".w-next").textContent = watchTiming(w);
    // A new note pops, so you notice it without a sound.
    if (seenNotes.has(w.id) && seenNotes.get(w.id) !== w.notes.length) {
      el.animate?.(
        [{ transform: "scale(1)" }, { transform: "scale(1.025)", boxShadow: "0 0 0 3px #ffb547" }, { transform: "scale(1)" }],
        { duration: 1200, easing: "ease-out" },
      );
    }
    seenNotes.set(w.id, w.notes.length);
    rows.delete(w.id);
  }
  for (const el of rows.values()) el.remove();
}

let openWatch = null;

const noStop = (s) => s.replace(/[.\s]+$/, "");

function renderWatchSheet() {
  const w = state?.watches?.find((x) => x.id === openWatch);
  if (!w) return closeSheets();
  $("watch-title").textContent = `${w.camera}: ${w.brief}`;
  $("watch-goal").textContent = `Done when: ${noStop(w.doneWhen)}. Warn when: ${noStop(w.warnWhen)}.`;
  $("watch-stop").hidden = w.status !== "active";
  $("watch-photo").hidden = !w.photoAt;
  if ($("watch-photo").dataset.id !== w.id) {
    $("watch-photo").dataset.id = w.id;
    $("watch-photo").replaceChildren(photoButton(w.id));
  }
  showWatchPhotos();
  if ($("watch-more").dataset.id !== w.id) {
    $("watch-more").dataset.id = w.id;
    $("watch-more").replaceChildren(moreTimeButtons(watchLength(w), (seconds) => act("extendWatch", { watch: w.id, seconds })));
  }
  $("watch-ends").textContent = w.status === "active" ? `Watching for another ${lengthText(Math.max(1, Math.ceil((w.endsAt - serverNow()) / 60_000)) * 60)}.` : "";
  $("watch-notes").replaceChildren(
    ...[...w.notes].reverse().map((n) => {
      const li = document.createElement("li");
      li.className = n.verdict;
      const at = document.createElement("span");
      at.className = "wn-at";
      at.textContent = `${VERDICT_ICON[n.verdict] ?? ""} ${clock(n.at)}`;
      const text = document.createElement("span");
      text.textContent = n.text;
      li.append(at, text);
      return li;
    }),
  );
  if (!w.notes.length) $("watch-notes").textContent = "No looks yet.";
}

// ---- The last photo a watch took. Only the latest is ever kept, and only while the watch is on the board. ----

const watchPhotos = new Map(); // watch id -> { at, data }
const photoAsked = new Map(); // watch id -> photoAt last asked for

/** A picture box of fixed size, so nothing moves when the photo arrives. Tap to enlarge. */
function photoButton(id) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "watch-photo";
  b.dataset.watch = id;
  b.setAttribute("aria-label", "Last photo, tap to enlarge");
  b.innerHTML = '<img alt="" hidden><span></span>';
  b.addEventListener("click", (e) => {
    e.stopPropagation(); // on an alarm, the card behind it means "Got it"
    if (!watchPhotos.has(id)) return;
    $("photo-view").dataset.watch = id;
    $("photo-view").hidden = false;
    showWatchPhotos();
  });
  return b;
}

function closePhoto() {
  $("photo-view").hidden = true;
  $("photo-view").querySelector("img").removeAttribute("src");
}

/** Fill every picture box on screen, asking the server for photos that are missing or old. */
function showWatchPhotos() {
  const watches = new Map((state?.watches ?? []).map((w) => [w.id, w]));
  for (const id of watchPhotos.keys()) if (!watches.has(id)) watchPhotos.delete(id);
  for (const id of photoAsked.keys()) if (!watches.has(id)) photoAsked.delete(id);
  const view = $("photo-view");
  if (!view.hidden && !watches.has(view.dataset.watch)) closePhoto();
  for (const box of document.querySelectorAll("#alarm-list .watch-photo, #watch-sheet:not([hidden]) .watch-photo, #photo-view:not([hidden])")) {
    const id = box.dataset.watch;
    const photoAt = watches.get(id)?.photoAt;
    if (photoAt && photoAt !== photoAsked.get(id) && ws?.readyState === WebSocket.OPEN) {
      photoAsked.set(id, photoAt);
      send({ type: "getWatchPhoto", watch: id });
    }
    const photo = watchPhotos.get(id);
    if (!photo) continue;
    const img = box.querySelector("img");
    if (img.getAttribute("src") !== photo.data) img.src = photo.data;
    img.hidden = false;
    box.querySelector("span").textContent = `Photo from ${clock(photo.at, true)}`;
  }
}

$("photo-view").addEventListener("click", closePhoto);

// ---- Alarm card: covers whatever is on screen until someone taps "Got it" ----

function renderAlarm() {
  const items = eyeOnly() ? [] : ringing();
  const list = $("alarm-list");
  const rows = new Map([...list.children].map((el) => [el.dataset.key, el]));
  for (const x of items) {
    let row = rows.get(x.key);
    if (!row) {
      row = document.createElement("div");
      row.className = `alarm-row${x.kind === "done" ? " good" : ""}`;
      row.dataset.key = x.key;
      row.innerHTML =
        '<div class="alarm-label"></div><div class="alarm-detail"></div><div class="alarm-ago"></div><button type="button" class="btn alarm-got">Got it</button><div class="alarm-more"><span>Not done yet?</span></div>';
      if (state.watches?.find((w) => w.id === x.watchId)?.photoAt) {
        row.classList.add("with-photo");
        row.prepend(photoButton(x.watchId));
      }
      if (x.extend) row.querySelector(".alarm-more").append(moreTimeButtons(x.lengthSec, x.extend));
      else row.querySelector(".alarm-more").remove();
      // The whole card is the button. Ignore the first moment, so a tap meant
      // for whatever was underneath doesn't silence an alarm nobody has seen.
      const shownAt = performance.now();
      row.addEventListener("click", () => {
        if (performance.now() - shownAt > 600) gotIt(row.dataset.key);
      });
      list.append(row);
    }
    row.querySelector(".alarm-label").textContent = x.title;
    row.querySelector(".alarm-detail").textContent = x.detail;
    row.querySelector(".alarm-got").classList.toggle("starts", !!x.startsSec);
    row.querySelector(".alarm-got").textContent = x.startsSec ? `Got it, start ${lengthText(x.startsSec)}` : "Got it";
    row.querySelector(".alarm-ago").textContent = `${x.when} · ${fmt(Math.floor((serverNow() - x.at) / 1000))} ago`;
    rows.delete(x.key);
  }
  for (const el of rows.values()) el.remove();
  showWatchPhotos();
  $("alarm").hidden = !items.length;
  $("alarm").classList.toggle("good", items.length > 0 && items.every((x) => x.kind === "done"));
}

// ---- Alarm sound (Web Audio). Browsers keep it off until the page is tapped. ----

let audio;
let alarmLoop;
let alarmSound = null; // "alarm", "bing" or null

const soundOn = () => audio?.state === "running";

// The first tap anywhere turns sound on, which hides the "Sound is off" bar.
// Wait until that tap is over, or the button under the finger moves away and
// the tap lands on something else.
let pressing = false;
let pressTimer;
document.addEventListener("pointerdown", () => {
  pressing = true;
  clearTimeout(pressTimer);
}, { capture: true });
for (const type of ["pointerup", "pointercancel"]) {
  document.addEventListener(type, () => {
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      pressing = false;
      renderSound();
    }, 300);
  }, { capture: true });
}

function renderSound() {
  if (pressing) return;
  $("sound-bar").hidden = soundOn();
  $("alarm-sound").hidden = soundOn();
}

/**
 * On iPhone and iPad, "playback" is heard even with the silent switch on, but
 * it pauses music. So use it only while something is ringing.
 */
function audioMode(type) {
  try {
    if (navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type;
  } catch {
    // Not supported: the silent switch may mute the alarm.
  }
}

/** Must run inside a tap the first time. */
async function unlockAudio() {
  if (!audio || audio.state === "closed") {
    audioMode("ambient");
    audio = new (window.AudioContext || window.webkitAudioContext)();
    audio.onstatechange = renderSound;
  }
  // iOS also has "interrupted", e.g. after a phone call.
  if (audio.state !== "running") await audio.resume().catch(() => {});
  renderSound();
}

/** Turn sound on and play the real alarm once, so what you hear now is what you'll hear later. */
async function testSound() {
  await unlockAudio();
  if (!soundOn()) {
    toast("The browser is still blocking sound. Tap again.");
    return;
  }
  chime();
  setTimeout(() => {
    if (!alarmLoop) audioMode("ambient");
  }, 1500);
}

function beep(at, freq) {
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = "square";
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(0.9, at + 0.01);
  gain.gain.setValueAtTime(0.9, at + 0.12);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.18);
  osc.connect(gain).connect(audio.destination);
  osc.start(at);
  osc.stop(at + 0.2);
}

/** Good news from a camera watch: a soft two-note "bing bing", nothing like the alarm. */
function bing(at, freq) {
  for (const [mult, level] of [[1, 0.7], [2.76, 0.18]]) {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = "sine";
    osc.frequency.value = freq * mult;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(level, at + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.9);
    osc.connect(gain).connect(audio.destination);
    osc.start(at);
    osc.stop(at + 0.95);
  }
}

function chime(good = false) {
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  if (!audio) return;
  if (!soundOn()) {
    unlockAudio(); // allowed without a tap once the page has been tapped
    return;
  }
  audioMode("playback");
  const t = audio.currentTime + 0.05;
  if (good) {
    bing(t, 784);
    bing(t + 0.35, 1047);
  } else [0, 0.25, 0.5].forEach((d) => beep(t + d, 1320));
}

function updateAlarm() {
  const items = eyeOnly() ? [] : ringing();
  // Trouble or a timer always wins over good news.
  const sound = !items.length ? null : items.every((x) => x.kind === "done") ? "bing" : "alarm";
  if (sound === alarmSound) return;
  alarmSound = sound;
  clearInterval(alarmLoop);
  alarmLoop = null;
  if (!sound) {
    audioMode("ambient");
    return;
  }
  const play = () => chime(sound === "bing");
  play();
  alarmLoop = setInterval(play, sound === "bing" ? 3000 : 1500);
}

// Any tap turns sound on and keeps the screen awake. The sound buttons do it
// themselves: hiding one between press and release would swallow its click.
function onAnyTap(e) {
  keepAwake(true);
  if (!e.target.closest?.("[data-sound]")) unlockAudio();
}
for (const type of ["pointerdown", "click"]) document.addEventListener(type, onAnyTap, { capture: true });
for (const b of document.querySelectorAll("[data-sound]")) b.addEventListener("click", testSound);
renderSound();

// ---- Keep the screen on while the board (or eye) is showing ----

let wakeLock;
let wakeAsked = false;
let wakeWarned = false;

async function keepAwake(tapped = false) {
  if (!state || wakeLock || wakeAsked || document.visibilityState !== "visible") return;
  wakeAsked = true;
  try {
    if (!navigator.wakeLock) throw new Error("unsupported");
    const lock = await navigator.wakeLock.request("screen");
    wakeLock = lock;
    lock.addEventListener("release", () => {
      if (wakeLock === lock) wakeLock = null;
    });
  } catch {
    // Some browsers only allow it after a tap, so warn once a tap didn't help.
    if (tapped && !wakeWarned) {
      wakeWarned = true;
      toast("Can't keep this screen on. Turn off Auto-Lock while you cook.");
    }
  } finally {
    wakeAsked = false;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  checkConnection();
  keepAwake();
  if (audio && !soundOn()) unlockAudio();
});
setInterval(keepAwake, 30_000, false);

// ---------------------------------------------------------------------------
// Sous, the sous chef: an animated character that reacts to what happens on the
// board and "writes" new steps in, so the board feels like someone is with you.

const MOODS = ["idle", "happy", "writing", "alarm"];
let moodTimer;
let typeTimer;
let quietTimer;
let ringingSeen = new Set();

function setMood(mood, ms = 0) {
  const chef = $("chef");
  for (const m of MOODS) chef.classList.toggle(m, m === mood);
  clearTimeout(moodTimer);
  if (ms) moodTimer = setTimeout(() => setMood(ringing().some((x) => x.kind !== "done") ? "alarm" : "idle"), ms);
}

/** Type text into an element character by character. */
function typeInto(el, text, cps = 40, done) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    el.textContent = text;
    done?.();
    return () => {};
  }
  let i = 0;
  el.textContent = "";
  el.classList.add("typing");
  const timer = setInterval(() => {
    i += 1;
    el.textContent = text.slice(0, i);
    if (i >= text.length) {
      clearInterval(timer);
      el.classList.remove("typing");
      done?.();
    }
  }, 1000 / cps);
  return () => {
    clearInterval(timer);
    el.classList.remove("typing");
    el.textContent = text;
  };
}

let stopBubbleTyping = () => {};
function say(text, { mood = "idle", ms = 2600, alarm = false } = {}) {
  const bubble = $("bubble");
  bubble.hidden = false;
  bubble.classList.toggle("alarm", alarm);
  bubble.classList.remove("quiet");
  // Restart the pop animation.
  bubble.style.animation = "none";
  void bubble.offsetWidth;
  bubble.style.animation = "";
  stopBubbleTyping();
  $("chef").classList.add("talking");
  stopBubbleTyping = typeInto($("bubble-text"), text, 45, () => $("chef").classList.remove("talking"));
  setMood(mood, mood === "alarm" ? 0 : ms);
  clearTimeout(quietTimer);
  if (!alarm) quietTimer = setTimeout(() => bubble.classList.add("quiet"), 15000);
}

const PRAISE = ["Nice one!", "Lovely.", "Done and dusted.", "Looking good.", "Great work.", "Ticked off."];
const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];

function typeCurrent() {
  const el = $("current-text");
  const text = el.textContent;
  clearTimeout(typeTimer);
  typeInto(el, text, 35);
}

function chefReact(prev, next) {
  const steps = orderedSteps();
  const current = steps.find((s) => !s.done);
  const card = $("current");

  if (!prev) {
    if (next.note && Date.now() - next.note.at < 120_000) say(next.note.text);
    else if (!steps.length) say("Hi, I'm Sous! Ask Claude for a recipe and I'll write it up here.", { mood: "happy" });
    else if (current) say(`Hey, it's Sous. We're on: ${current.text}`);
    else say("All done. Enjoy your meal!", { mood: "happy" });
    for (const x of ringing()) ringingSeen.add(x.key);
    return;
  }

  const before = new Map(prev.steps.map((s) => [s.id, s]));
  const after = new Map(next.steps.map((s) => [s.id, s]));
  const added = steps.filter((s) => !before.has(s.id));
  const removed = prev.steps.filter((s) => !after.has(s.id));
  const ticked = steps.filter((s) => s.done && before.get(s.id) && !before.get(s.id).done);
  const reopened = steps.filter((s) => !s.done && before.get(s.id)?.done);
  const edited = steps.filter((s) => {
    const b = before.get(s.id);
    return b && (b.text !== s.text || b.detail !== s.detail);
  });
  const newDish = next.dishes?.find((d) => added.some((s) => s.dish === d.id) && !prev.steps.some((s) => s.dish === d.id));
  const newTimers = next.timers.filter((t) => !prev.timers.some((p) => p.id === t.id));
  const newNote = next.note && next.note.at !== prev.note?.at;
  const prevCurrent = prev.steps.find((s) => s.id === prevCurrentId(prev));

  // A whole new recipe.
  if (steps.length && added.length === steps.length) {
    say(`Let's make ${next.title ?? "this"}! ${steps.length} steps, mise en place first.`, { mood: "writing", ms: 3000 });
    animateCurrent(true);
    markNew(added);
    return;
  }
  if (!steps.length && prev.steps.length) {
    say("Board's clear. What are we cooking next?");
    return;
  }

  if (ticked.length) {
    const leftOver = steps.filter((s) => !s.done).length;
    if (prevCurrent && ticked.some((s) => s.id === prevCurrent.id)) {
      card.classList.remove("ticked", "enter");
      void card.offsetWidth;
      card.classList.add("ticked", "enter");
      setTimeout(() => card.classList.remove("ticked", "enter"), 1200);
    }
    if (!current) say("That's everything. Enjoy your meal! 🍽", { mood: "happy", ms: 4000 });
    else if (leftOver <= 2) say(`${pick(PRAISE)} Nearly there, ${leftOver} to go.`, { mood: "happy" });
    else say(`${pick(PRAISE)} Next up: ${current.text}`, { mood: "happy" });
  } else if (reopened.length) {
    say(`No problem, back to: ${reopened[0].text}`);
    animateCurrent(false);
  } else if (added.length && newDish) {
    say(`${newDish.title} is on the plan too.`, { mood: "writing", ms: 2800 });
    if (added.some((s) => s.id === current?.id)) animateCurrent(true);
  } else if (added.length) {
    say(added.length === 1 ? `Added a step: ${added[0].text}` : `Added ${added.length} steps.`, { mood: "writing", ms: 2800 });
    if (added.some((s) => s.id === current?.id)) animateCurrent(true);
    markNew(added);
  } else if (removed.length) {
    say(`Took off: ${removed[0].text}`, { mood: "writing" });
  } else if (edited.length) {
    say(`Updated: ${edited[0].text}`, { mood: "writing" });
    if (edited.some((s) => s.id === current?.id)) animateCurrent(true);
  }

  if (newTimers.length) {
    const t = newTimers[0];
    say(`Timer on: ${t.label}, ${fmt(t.durationSec)}. I'll shout when it's done.`);
  }
  if (newNote) say(next.note.text, { ms: 3000 });
  if (next.picked && next.picked.at !== prev.picked?.at) {
    say("Good choice! Tell Claude “let's cook” when you're ready.", { mood: "happy", ms: 3000 });
  }
}

function prevCurrentId(board) {
  return inOrder(board).find((s) => !s.done)?.id;
}

function animateCurrent(type) {
  const card = $("current");
  card.classList.remove("enter");
  void card.offsetWidth;
  card.classList.add("enter");
  setTimeout(() => card.classList.remove("enter"), 600);
  if (type) typeCurrent();
}

function markNew(added) {
  const ids = new Set(added.map((s) => s.id));
  for (const li of $("next").children) {
    if (!ids.has(li.dataset.id)) continue;
    li.classList.add("new");
    const t = li.querySelector(".n-text");
    if (t) typeInto(t, t.textContent, 40);
    setTimeout(() => li.classList.remove("new"), 2300);
  }
}

function chefWatchAlarms() {
  const items = ringing();
  const fresh = items.filter((x) => !ringingSeen.has(x.key));
  const stopped = [...ringingSeen].filter((key) => !items.some((x) => x.key === key));
  ringingSeen = new Set(items.map((x) => x.key));
  if (fresh.length) {
    const x = fresh[0];
    if (x.kind === "done") say(x.detail || x.title, { mood: "happy", ms: 6000 });
    else say(x.kind === "timer" ? `${x.title} is done! Tap “Got it” to stop the alarm.` : `${x.title}! ${x.detail}`, { mood: "alarm", alarm: true });
  } else if (stopped.length && items.length) {
    // One alarm stopped, another still ringing: talk about that one instead.
    say(`${items[0].title} is still going off!`, { mood: "alarm", alarm: true });
  } else if (stopped.length || (!items.length && $("chef").classList.contains("alarm"))) {
    // The alarm was stopped (here or on another screen).
    $("bubble").classList.remove("alarm");
    const current = orderedSteps().find((s) => !s.done);
    say(current ? `Alarm off. Back to: ${current.text}` : "Alarm off. 👍");
  }
}

// ---------------------------------------------------------------------------
// Sheets

function openSheet(id) {
  for (const s of document.querySelectorAll(".sheet")) s.hidden = s.id !== id;
  $("sheet-backdrop").hidden = false;
  if (id === "steps-sheet") {
    // Before anything is ticked, start on what to gather; once cooking, on the steps.
    const started = orderedSteps().some((x) => x.done);
    stepsTab = !started && state?.ingredients?.length ? "ingredients" : "steps";
    renderStepsList();
    $("steps-sheet").scrollTop = 0;
  }
  if (id === "watch-sheet") renderWatchSheet();
  if (id === "eye-sheet") {
    const cams = state?.cameras ?? [];
    $("eye-cams").textContent = cams.length ? `Already connected: ${cams.join(", ")}` : "";
    renderEyeSheet();
  }
  placeEyeVideo();
}

function closeSheets() {
  for (const s of document.querySelectorAll(".sheet")) s.hidden = true;
  $("sheet-backdrop").hidden = true;
  editingTimer = null;
  editingTemp = null;
  placeEyeVideo();
}

$("sheet-backdrop").addEventListener("click", closeSheets);
for (const b of document.querySelectorAll("[data-close]")) b.addEventListener("click", closeSheets);

$("done-btn").addEventListener("click", (e) => {
  const step = e.currentTarget.dataset.step;
  if (step) act("done", { step });
});
$("undo-btn").addEventListener("click", () => act("undo"));
$("all-btn").addEventListener("click", () => openSheet("steps-sheet"));
$("plan-btn").addEventListener("click", () => {
  openSheet("steps-sheet");
  stepsTab = "plan";
  renderStepsList();
});
$("timer-btn").addEventListener("click", () => {
  $("timer-label").value = "";
  $("timer-min").value = "";
  openSheet("timer-sheet");
});
$("eye-btn").addEventListener("click", () => openSheet("eye-sheet"));

function startTimer(minutes) {
  const seconds = Math.round(minutes * 60);
  if (!(seconds >= 1)) return;
  const label = $("timer-label").value.trim() || `${minutes} min`;
  act("addTimer", { label, seconds });
  closeSheets();
}

for (const b of document.querySelectorAll("[data-min]")) {
  b.addEventListener("click", () => startTimer(Number(b.dataset.min)));
}
$("timer-custom").addEventListener("submit", (e) => {
  e.preventDefault();
  startTimer(Number($("timer-min").value));
});
for (const b of document.querySelectorAll("[data-adj]")) {
  b.addEventListener("click", () => {
    if (editingTimer) act("adjustTimer", { timer: editingTimer, seconds: Number(b.dataset.adj) });
  });
}
$("watch-stop").addEventListener("click", () => {
  if (openWatch) act("stopWatch", { watch: openWatch });
  closeSheets();
});
$("timer-next").addEventListener("click", () => {
  if (editingTimer) act("nextTimer", { timer: editingTimer });
  closeSheets();
});
$("timer-cancel").addEventListener("click", () => {
  if (editingTimer) act("cancelTimer", { timer: editingTimer });
  closeSheets();
});

// ---------------------------------------------------------------------------
// Eye mode: this device becomes a camera Claude can look through.

// The largest picture Claude takes in without shrinking it: 2576px on the long
// edge and at most 4784 tiles of 28x28px. Anything bigger is downscaled anyway.
const CLAUDE_MAX_EDGE = 2576;
const CLAUDE_MAX_TILES = 4784;

function fitForClaude(w, h) {
  let s = Math.min(1, CLAUDE_MAX_EDGE / Math.max(w, h));
  for (;;) {
    const W = Math.max(1, Math.round(w * s));
    const H = Math.max(1, Math.round(h * s));
    if (Math.ceil(W / 28) * Math.ceil(H / 28) <= CLAUDE_MAX_TILES) return [W, H];
    s *= 0.98;
  }
}

function saveEye() {
  if (eye) localStorage.setItem(EYE_STORE, JSON.stringify({ name: eye.name, deviceId: eye.deviceId, withBoard: eye.withBoard }));
}

async function openCamera(deviceId, facingMode = "environment") {
  // Ask for the sensor's full 4:3 size; the browser gives the closest it can.
  const size = { width: { ideal: 4032 }, height: { ideal: 3024 } };
  const video = deviceId ? { deviceId: { exact: deviceId }, ...size } : { facingMode: { ideal: facingMode }, ...size };
  try {
    return await navigator.mediaDevices.getUserMedia({ video, audio: false });
  } catch (err) {
    if (!deviceId) throw err;
    return openCamera(undefined, facingMode); // that lens is gone; fall back to the default one
  }
}

/**
 * withBoard keeps the board on screen and the camera running behind it. A
 * device you read the board on faces you, so that starts on the front camera.
 */
async function startEye(name, deviceId, withBoard = false) {
  if (!eye?.withBoard) closeSheets();
  let stream;
  try {
    stream = await openCamera(deviceId, withBoard ? "user" : "environment");
  } catch (err) {
    toast(`Camera unavailable: ${err.message || err.name}`);
    localStorage.removeItem(EYE_STORE);
    return;
  }
  eye?.stream.getTracks().forEach((t) => t.stop());
  const track = stream.getVideoTracks()[0];
  const settings = track.getSettings?.() ?? {};
  eye = { stream, name, deviceId: settings.deviceId || deviceId, label: track.label, photo: null, withBoard };
  eye.front = settings.facingMode === "user" || /front/i.test(track.label);
  const video = $("eye-video");
  video.classList.toggle("mirrored", eye.front);
  video.srcObject = stream;
  await video.play().catch(() => {});
  $("eye-name").textContent = name || "Connecting…";
  $("eye-status").textContent = "Connecting…";
  if (!withBoard) showScreen("eye");
  else if (!$("eye").hidden) showScreen("board");
  placeEyeVideo();
  renderEyeSheet();
  updateAlarm();
  renderAlarm();
  keepAwake();
  saveEye();
  // If the socket isn't open yet, onopen registers the eye.
  if (ws?.readyState === WebSocket.OPEN) becomeEye(name);
  await setupPhoto(track);
  showQuality();
}

/**
 * Prefer the phone's real still-photo pipeline (ImageCapture.takePhoto, Safari
 * 18.4+) over a frame of the live video: full sensor resolution, and focus and
 * exposure set for a still. Falls back to video frames where it is missing.
 */
async function setupPhoto(track) {
  if (!eye || !("ImageCapture" in window)) return;
  try {
    const capture = new ImageCapture(track);
    const caps = await capture.getPhotoCapabilities().catch(() => ({}));
    eye.photo = {
      capture,
      width: caps.imageWidth?.max,
      height: caps.imageHeight?.max,
      flash: Array.isArray(caps.fillLightMode) && caps.fillLightMode.includes("flash"),
    };
  } catch {
    eye.photo = null;
  }
}

/**
 * Beside the board, the live picture sits in the toolbar's Eye button, or
 * large in the Eye sheet to aim it. It stays on screen everywhere, because
 * browsers may stop updating a hidden video.
 */
function placeEyeVideo() {
  const video = $("eye-video");
  const withBoard = Boolean(eye?.withBoard);
  document.body.classList.toggle("eye-with-board", withBoard);
  const home = !withBoard ? $("eye") : !$("eye-sheet").hidden ? $("eye-preview") : !$("board").hidden ? $("eye-thumb") : $("eye-corner");
  if (video.parentElement === home) return;
  home.prepend(video);
  if (eye) video.play().catch(() => {}); // moving a video pauses it
}

/** The Eye sheet either starts a camera or, beside the board, controls it. */
function renderEyeSheet() {
  const on = Boolean(eye?.withBoard);
  $("eye-setup").hidden = on;
  $("eye-running").hidden = !on;
  $("eye-title").textContent = on ? `Camera: ${eye.name || "connecting…"}` : "Use this camera";
}

/** The switch shows only when the server has a Gemini key to describe photos with. */
function renderLowToken() {
  $("low-token").hidden = !state?.lowTokenReady;
  $("low-token").setAttribute("aria-checked", String(state?.lowToken === true));
}
$("low-token").addEventListener("click", () => act("lowToken", { on: state?.lowToken !== true }));

function showQuality() {
  if (!eye) return;
  const video = $("eye-video");
  const p = eye.photo;
  const mp = (w, h) => `${Math.round((w * h) / 1e5) / 10} MP`;
  const what = p
    ? `Photo${p.width && p.height ? ` ${mp(p.width, p.height)}` : ""}`
    : video.videoWidth
      ? `Video frame ${video.videoWidth}×${video.videoHeight}`
      : "Video frame";
  setQuality(`${eye.label || "Camera"} · ${what}`);
}

/** One per page load: lets the server replace a dead connection from this same page. */
const DEVICE = crypto.randomUUID?.() ?? String(Math.random());

function becomeEye(name) {
  send({ type: "becomeEye", name, device: DEVICE });
  reportBattery();
}

// Android's Chrome can read the battery; iPhones and iPads need a Shortcut (see the README).
let battery;
navigator.getBattery?.().then(
  (b) => {
    battery = b;
    b.addEventListener("levelchange", reportBattery);
    b.addEventListener("chargingchange", reportBattery);
    reportBattery();
  },
  () => {},
);

function reportBattery() {
  if (!battery || !eye || ws?.readyState !== WebSocket.OPEN) return;
  send({ type: "battery", level: battery.level * 100, charging: battery.charging });
}

function setQuality(text) {
  $("eye-quality").textContent = text;
  $("eye-running-info").textContent = text;
}

function stopEye(notify = true) {
  if (!eye) return;
  const wasOnly = eyeOnly();
  eye.stream.getTracks().forEach((t) => t.stop());
  eye = null;
  localStorage.removeItem(EYE_STORE);
  if (notify) send({ type: "stopEye" });
  $("eye-video").srcObject = null;
  if (wasOnly) showScreen("board");
  closeSheets();
  render();
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);
}

function hasTorch() {
  const track = eye?.stream.getVideoTracks()[0];
  return Boolean(track?.getCapabilities?.().torch);
}

async function setTorch(on) {
  const track = eye?.stream.getVideoTracks()[0];
  await track.applyConstraints({ advanced: [{ torch: on }] });
}

/**
 * Light for one picture. Prefers the torch (steady light the camera can meter
 * for, and it works for video frames too), else the photo flash.
 * Returns how the picture was lit: "torch", "flash" or "" (no light).
 */
async function lightUp() {
  if (hasTorch()) {
    try {
      await setTorch(true);
      await new Promise((r) => setTimeout(r, 800)); // let exposure and focus settle
      return "torch";
    } catch {
      // fall through to the flash
    }
  }
  return eye.photo?.flash ? "flash" : "";
}

/**
 * An iPad can hand over photos turned on their side, while its video is
 * upright. So compare the photo with the video and turn it to match.
 */
function upright(image, video) {
  const still = { image, source: "photo", width: image.width, height: image.height };
  if (!video.videoWidth) return still;
  const target = thumbnail(video, video.videoWidth, video.videoHeight, 0, video.videoWidth / video.videoHeight);
  const scores = [0, 1, 2, 3].map((turns) =>
    similarity(target, thumbnail(image, image.width, image.height, turns, video.videoWidth / video.videoHeight)),
  );
  const sideways = image.width !== image.height && image.width > image.height !== video.videoWidth > video.videoHeight;
  let turns = 0;
  if (sideways) {
    // Too alike to tell (a blank wall)? Go with what the last clear picture needed.
    turns = Math.abs(scores[1] - scores[3]) < 0.05 && eye.turns ? eye.turns : scores[1] >= scores[3] ? 1 : 3;
  } else if (scores[2] > scores[0] + 0.3) turns = 2;
  if (sideways) eye.turns = turns;
  if (!turns) return still;
  const canvas = document.createElement("canvas");
  canvas.width = turns % 2 ? image.height : image.width;
  canvas.height = turns % 2 ? image.width : image.height;
  drawTurned(canvas.getContext("2d"), image, image.width, image.height, turns, canvas.width, canvas.height);
  image.close();
  return { image: canvas, source: `photo turned ${turns * 90}°`, width: canvas.width, height: canvas.height };
}

/** Draw a picture turned clockwise by quarter turns, filling w x h (cropping what doesn't fit). */
function drawTurned(ctx, source, sw, sh, turns, w, h) {
  const [tw, th] = turns % 2 ? [sh, sw] : [sw, sh];
  const scale = Math.max(w / tw, h / th);
  ctx.translate(w / 2, h / 2);
  ctx.rotate((turns * Math.PI) / 2);
  ctx.drawImage(source, (-sw * scale) / 2, (-sh * scale) / 2, sw * scale, sh * scale);
}

/** Tiny grey version of a picture, for comparing. */
function thumbnail(source, sw, sh, turns, aspect) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(32 * Math.max(1, aspect));
  canvas.height = Math.round(32 * Math.max(1, 1 / aspect));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  drawTurned(ctx, source, sw, sh, turns, canvas.width, canvas.height);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return Array.from({ length: data.length / 4 }, (_, i) => data[i * 4] + data[i * 4 + 1] + data[i * 4 + 2]);
}

/** Correlation of two equally sized pictures: 1 is the same, 0 unrelated. */
function similarity(a, b) {
  const mean = (x) => x.reduce((sum, v) => sum + v, 0) / x.length;
  const [ma, mb] = [mean(a), mean(b)];
  let [ab, aa, bb] = [0, 0, 0];
  for (let i = 0; i < a.length; i++) {
    ab += (a[i] - ma) * (b[i] - mb);
    aa += (a[i] - ma) ** 2;
    bb += (b[i] - mb) ** 2;
  }
  return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
}

/** Best still the camera can give: a full-resolution photo, else a video frame. */
async function grabStill(light) {
  const p = eye.photo;
  if (p) {
    try {
      const settings = p.width && p.height ? { imageWidth: p.width, imageHeight: p.height } : {};
      if (p.flash) settings.fillLightMode = light === "flash" ? "flash" : "off";
      const blob = await withTimeout(p.capture.takePhoto(settings), 6000);
      const image = await createImageBitmap(blob); // honours EXIF rotation
      const video = $("eye-video");
      // Some lenses only give small photos; then a video frame can be sharper.
      if (video.videoWidth * video.videoHeight <= image.width * image.height * 1.1) return upright(image, video);
      image.close();
    } catch (err) {
      console.warn("takePhoto failed, using a video frame", err);
    }
  }
  const video = $("eye-video");
  if (!video.videoWidth) throw new Error("camera not ready");
  return { image: video, source: "video frame", width: video.videoWidth, height: video.videoHeight };
}

function clamp01(n) {
  return Math.min(1, Math.max(0, Number(n) || 0));
}

async function captureFrame(reqId, region, wantLight, wantSmall) {
  if (!eye) {
    send({ type: "frame", reqId, error: "camera not ready" });
    return;
  }
  const flash = eye.withBoard ? $("eye-btn") : $("eye-flash");
  flash.classList.add("on");
  let unlit = false;
  try {
    let light = "";
    if (wantLight) {
      light = await lightUp();
      if (!light) unlit = true;
    }
    let still;
    try {
      still = await grabStill(light);
    } finally {
      if (light === "torch") setTorch(false).catch(() => {});
    }
    const fullW = still.width;
    const fullH = still.height;
    // Optional crop, as fractions of the full picture, so Claude can zoom in
    // on detail at the sensor's native resolution.
    let [sx, sy, sw, sh] = [0, 0, fullW, fullH];
    if (region) {
      sx = Math.min(fullW - 16, Math.round(clamp01(region.x) * fullW));
      sy = Math.min(fullH - 16, Math.round(clamp01(region.y) * fullH));
      sw = Math.min(fullW - sx, Math.max(16, Math.round(clamp01(region.width) * fullW)));
      sh = Math.min(fullH - sy, Math.max(16, Math.round(clamp01(region.height) * fullH)));
    }
    const [w, h] = fitForClaude(sw, sh);
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(still.image, sx, sy, sw, sh, 0, 0, w, h);
    still.image.close?.();
    const data = canvas.toDataURL("image/jpeg", 0.92);
    const small = wantSmall ? smallCopy(canvas) : undefined;
    const lit = light ? ` with the ${light}` : unlit ? " (no flash or torch on this camera)" : "";
    send({ type: "frame", reqId, data, small, width: w, height: h, source: `${still.source} ${fullW}x${fullH}${lit}, video ${$("eye-video").videoWidth}x${$("eye-video").videoHeight}`, lens: eye.label });
    setQuality(`${eye.label || "Camera"} · ${still.source.startsWith("photo") ? "Photo" : "Video frame"} ${fullW}×${fullH}`);
    $("eye-status").textContent = `Claude looked at ${clock(serverNow())}`;
  } catch (err) {
    send({ type: "frame", reqId, error: err.message || "capture failed" });
  } finally {
    setTimeout(() => flash.classList.remove("on"), 400);
  }
}

/** Reduced copy a camera watch keeps to compare later photos with. */
function smallCopy(canvas) {
  const s = Math.min(1, 1024 / Math.max(canvas.width, canvas.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(canvas.width * s));
  c.height = Math.max(1, Math.round(canvas.height * s));
  const ctx = c.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.88);
}

/** Cycle through the device's cameras (wide, ultra wide, telephoto, front…). */
async function nextLens() {
  if (!eye) return;
  const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
  if (cams.length < 2) {
    toast("This device has only one camera");
    return;
  }
  const i = cams.findIndex((d) => d.deviceId === eye.deviceId);
  const next = cams[(i + 1) % cams.length];
  await startEye(eye.name, next.deviceId, eye.withBoard);
  toast(eye?.label || next.label || "Switched camera");
}

$("eye-form").addEventListener("submit", (e) => {
  e.preventDefault();
  unlockAudio();
  startEye($("eye-name-input").value.trim());
});
$("eye-with-board").addEventListener("click", () => {
  unlockAudio();
  startEye($("eye-name-input").value.trim() || "Counter", undefined, true);
});
for (const id of ["eye-stop", "eye-off"]) $(id).addEventListener("click", () => stopEye());
for (const id of ["eye-flip", "eye-switch"]) $(id).addEventListener("click", nextLens);
for (const id of ["eye-rename", "eye-rename-here"]) {
  $(id).addEventListener("click", () => {
    const name = prompt("Name this eye", eye?.name ?? "");
    if (name?.trim()) send({ type: "renameEye", name: name.trim() });
  });
}

// Switching apps can pause the camera or end it for good.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !eye) return;
  if (eye.stream.getVideoTracks()[0]?.readyState === "ended") startEye(eye.name, eye.deviceId, eye.withBoard);
  else $("eye-video").play().catch(() => {});
});

// ---------------------------------------------------------------------------
// Recipe browser: read what's in the recipes repo and pick one to cook.

let catalog = null; // [{ path, title, wip, lastMade, verdict }]
let reading = null; // { path, title }

function openRecipes() {
  closeSheets();
  showScreen("recipes");
  renderRecipeList();
  send({ type: "listRecipes" }); // always refresh: Claude may have saved new ones
}

function closeRecipes() {
  showScreen("board");
  render();
}

function renderRecipeList() {
  const list = $("r-list");
  list.replaceChildren();
  if (!catalog) {
    list.innerHTML = '<p class="hint">Loading recipes…</p>';
    return;
  }
  const q = fold($("r-search").value.trim());
  const shown = catalog.filter((r) => !q || q.split(/\s+/).every((w) => fold(`${r.title} ${r.path} ${r.verdict ?? ""}`).includes(w)));
  if (!shown.length) {
    list.innerHTML = `<p class="hint">${catalog.length ? "Nothing matches." : "No recipes in the repo yet."}</p>`;
    return;
  }
  let group;
  for (const r of shown) {
    const g = r.wip ? "Drafts" : r.lastMade ? "Recipes" : "Notes and others";
    if (g !== group) {
      group = g;
      const h = document.createElement("div");
      h.className = "r-group";
      h.textContent = g;
      list.append(h);
    }
    const b = document.createElement("button");
    b.type = "button";
    b.className = "r-item";
    b.classList.toggle("active", reading?.path === r.path);
    b.classList.toggle("picked", state?.picked?.path === r.path);
    const t = document.createElement("span");
    t.className = "r-title";
    t.textContent = r.title;
    if (state?.picked?.path === r.path) t.append(badge("Picked", "ok"));
    else if (r.wip) t.append(badge("Draft"));
    b.append(t);
    const meta = [r.lastMade && `Made ${r.lastMade}`, r.verdict].filter(Boolean).join(" · ");
    if (meta) {
      const m = document.createElement("span");
      m.className = "r-meta";
      m.textContent = meta;
      b.append(m);
    }
    b.addEventListener("click", () => openRecipe(r));
    list.append(b);
  }
}

function badge(text, cls = "") {
  const s = document.createElement("span");
  s.className = `r-badge ${cls}`;
  s.textContent = text;
  return s;
}

function fold(s) {
  return s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/ł/g, "l");
}

function openRecipe(r) {
  reading = { path: r.path, title: r.title };
  $("recipes").classList.add("reading");
  $("r-empty").hidden = true;
  $("r-doc").hidden = false;
  $("r-content").innerHTML = '<p class="hint">Loading…</p>';
  $("r-content").scrollTop = 0;
  updateCookButton();
  renderRecipeList();
  send({ type: "getRecipe", path: r.path });
}

function closeRecipe() {
  reading = null;
  $("recipes").classList.remove("reading");
  $("r-doc").hidden = true;
  $("r-empty").hidden = false;
  renderRecipeList();
}

function updateCookButton() {
  const picked = reading && state?.picked?.path === reading.path;
  const btn = $("r-cook");
  btn.textContent = picked ? "Picked ✓ · tap to undo" : "Cook this";
  btn.classList.toggle("r-cook-done", !!picked);
}

$("recipes-btn").addEventListener("click", openRecipes);
$("full-recipe").addEventListener("click", () => {
  const path = state?.recipePath;
  if (!path) return;
  openRecipes();
  openRecipe({ path, title: state.title ?? path });
});
$("r-back").addEventListener("click", closeRecipes);
$("r-close").addEventListener("click", closeRecipe);
$("r-search").addEventListener("input", renderRecipeList);
$("r-cook").addEventListener("click", () => {
  if (!reading) return;
  if (state?.picked?.path === reading.path) act("unpick");
  else {
    act("pick", { path: reading.path, title: reading.title });
    setTimeout(closeRecipes, 400);
  }
});

function handleRecipeMessage(msg) {
  if (msg.type === "recipes") {
    catalog = msg.list;
    renderRecipeList();
  } else if (msg.type === "recipe") {
    if (reading?.path !== msg.path) return;
    $("r-content").innerHTML = markdown(msg.content);
  } else if (msg.type === "recipeError") {
    if (!catalog) $("r-list").innerHTML = "";
    toast(msg.message);
    if (reading) $("r-content").innerHTML = "";
  }
}

// A small Markdown renderer for recipe files. Everything is escaped first, so
// recipe text can never inject markup.
function esc(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/(^|\W)_([^_\s][^_]*)_(?=\W|$)/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
}

function markdown(src) {
  const out = [];
  const lists = []; // stack of { tag, indent }
  let para = [];
  const flushPara = () => {
    if (para.length) out.push(`<p>${inline(para.join(" "))}</p>`);
    para = [];
  };
  const closeLists = (indent = -1) => {
    while (lists.length && lists[lists.length - 1].indent > indent) out.push(`</li></${lists.pop().tag}>`);
  };
  const lines = src.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      flushPara();
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (h) {
      flushPara();
      closeLists();
      const level = Math.min(h[1].length, 3);
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
    } else if (li) {
      flushPara();
      const indent = li[1].replace(/\t/g, "    ").length;
      const tag = /\d/.test(li[2]) ? "ol" : "ul";
      const top = lists[lists.length - 1];
      if (!top || indent > top.indent) {
        lists.push({ tag, indent });
        out.push(`<${tag}><li>`);
      } else {
        closeLists(indent);
        const cur = lists[lists.length - 1];
        if (cur && cur.tag === tag) out.push("</li><li>");
        else {
          if (cur) out.push(`</li></${lists.pop().tag}>`);
          lists.push({ tag, indent });
          out.push(`<${tag}><li>`);
        }
      }
      out.push(inline(li[3]));
    } else if (/^\s*\|/.test(line)) {
      flushPara();
      closeLists();
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++]);
      i--;
      const cells = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const body = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r));
      const [head, ...rest] = body;
      if (!head) continue; // only a separator line
      out.push(
        `<table><thead><tr>${cells(head).map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>` +
          rest.map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("") +
          "</tbody></table>",
      );
    } else if (/^>\s?/.test(line)) {
      flushPara();
      closeLists();
      out.push(`<blockquote>${inline(line.replace(/^>\s?/, ""))}</blockquote>`);
    } else if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
      flushPara();
      closeLists();
      out.push("<hr />");
    } else if (lists.length && /^\s+/.test(line)) {
      out.push(` ${inline(line.trim())}`); // continuation of a list item
    } else {
      closeLists();
      para.push(line.trim());
    }
  }
  flushPara();
  closeLists();
  return out.join("");
}

// ---------------------------------------------------------------------------

let toastTimer;
function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}

takeKeyFromUrl();
connect();
const savedEye = localStorage.getItem(EYE_STORE);
if (savedEye && key()) {
  // Resume as an eye after a reload.
  try {
    const { name, deviceId, withBoard } = JSON.parse(savedEye);
    startEye(name, deviceId, withBoard === true);
  } catch {
    localStorage.removeItem(EYE_STORE);
  }
}
