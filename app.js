(() => {
  const api = window.API;
  const cfg = window.APP_CONFIG;
  const { runFee, minOrders } = window.PRICING;
  const $app = document.getElementById("app");
  const $modal = document.getElementById("modal");
  const $toast = document.getElementById("toast");

  const store = {
    get: (k) => { try { return localStorage.getItem("moo_" + k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem("moo_" + k, v); } catch {} },
  };

  const S = {
    user: null, profile: null, runs: [], orders: [], offers: [], messages: [], wants: [], records: [], admin: null,
    view: "home", runId: null, tab: store.get("tab") || "request",
    login: { step: "email", email: "", error: "" }, loaded: false,
  };

  // ================================================================ helpers
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (n) => "$" + Number(n || 0).toFixed(2);
  const first = (p) => ((p && p.full_name) || "Someone").split(" ")[0];
  const short = (town) => String(town || "").replace(/,.*/, "");
  const now = () => Date.now();

  function fmtTime(iso) {
    const d = new Date(iso);
    const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const day0 = new Date(); day0.setHours(0, 0, 0, 0);
    const diff = Math.floor((d - day0) / 864e5);
    if (diff === 0) return `today ${t}`;
    if (diff === 1) return `tomorrow ${t}`;
    if (diff === -1) return `yesterday ${t}`;
    return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) + ", " + t;
  }
  const cap1 = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  function localInput(ms) {
    const d = new Date(ms); d.setSeconds(0, 0);
    d.setMinutes(Math.ceil(d.getMinutes() / 15) * 15);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function toast(msg, bad = false) {
    $toast.textContent = msg;
    $toast.className = "show" + (bad ? " bad" : "");
    clearTimeout(toast.t);
    toast.t = setTimeout(() => ($toast.className = ""), 3000);
  }
  // In-page dialogs (browser confirm/prompt are blocked inside shared/embedded pages).
  function dialog(msg, { input = null, ok = "OK" } = {}) {
    return new Promise((resolve) => {
      const d = document.createElement("div");
      d.className = "overlay dlg";
      d.innerHTML = `<div class="sheet" role="dialog" aria-modal="true"><p class="dlg-msg"></p>${input !== null ? '<input id="dlg-in" type="text" inputmode="decimal">' : ""}<div class="foot"><button class="btn ghost" data-d="no">Cancel</button><button class="btn" data-d="yes"></button></div></div>`;
      d.querySelector(".dlg-msg").textContent = msg;
      d.querySelector('[data-d="yes"]').textContent = ok;
      const inp = d.querySelector("#dlg-in");
      if (inp) inp.value = input;
      const done = (v) => { d.remove(); resolve(v); };
      d.addEventListener("click", (e) => {
        e.stopPropagation();
        const b = e.target.closest("[data-d]");
        if (b) done(b.dataset.d === "yes" ? (inp ? inp.value : true) : (inp ? null : false));
        else if (e.target === d) done(inp ? null : false);
      });
      d.addEventListener("keydown", (e) => { if (e.key === "Enter" && inp) done(inp.value); if (e.key === "Escape") done(inp ? null : false); });
      document.body.appendChild(d);
      (inp || d.querySelector('[data-d="yes"]')).focus();
    });
  }
  const confirmBox = (msg) => dialog(msg);
  const promptBox = (msg, def) => dialog(msg, { input: String(def ?? "") });
  async function askMoney(msg, def) {
    const v = await promptBox(msg, def ?? "");
    if (v === null) return null;
    const n = parseFloat(String(v).replace(/[^\d.]/g, ""));
    if (!isFinite(n)) { toast("Enter a dollar amount", true); return null; }
    return Math.round(n * 4) / 4;
  }
  const mailLink = (p) => {
    if (!p || !p.email) return "<span class='muted'>no email</span>";
    return `<a href="mailto:${esc(p.email)}">${esc(p.email)}</a>`;
  };
  const mapsLink = (store, addr) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(store + " " + addr)}`;
  const runLink = (id) => `${location.origin}${location.pathname}#run/${id}`;

  // ================================================================ destinations & pricing
  const DESTS = cfg.DESTINATIONS;
  const destByName = (n) => DESTS.find((d) => d.name === n);
  const requestDests = DESTS.filter((d) => !d.driverOnly);
  const suggestedPrice = (d) => d.tripCost ?? Math.round(((d.priceRange[0] + d.priceRange[1]) / 2) * 2) / 2;

  // Fee each with n people (never below what's needed for the run to go).
  const feeWith = (r, n) => runFee(r.trip_cost, Math.max(n, r.min_orders), r.floor_fee);
  function feeShown(r) {
    if (r.final_fee != null) return { amt: r.final_fee, label: r.kind === "solo" ? "agreed price" : "each, final" };
    if (r.kind === "solo") return { amt: r.trip_cost, label: "offered" };
    return { amt: feeWith(r, r.order_count), label: r.order_count >= r.min_orders ? "each right now" : "each once it fills" };
  }
  const boostOf = (r) => (r.kind === "group" ? Number(r.boost_total || 0) : 0);
  const doorFee = (r) => Number(r.door_fee ?? cfg.DOOR_FEE);
  const doorTotal = (r) => Number(r.door_count || 0) * doorFee(r);
  const driverPay = (r) => (r.final_fee != null ? r.final_fee * (r.kind === "solo" ? 1 : r.order_count)
    : r.kind === "solo" ? r.trip_cost : feeWith(r, r.order_count) * Math.max(r.order_count, r.min_orders)) + boostOf(r) + doorTotal(r);

  // "3 people: $4.75 · 4: $3.50 · 5+: $3.00"
  function ladder(trip, cap, floor) {
    const m = minOrders(trip, cap), rows = [];
    for (let n = m; n < m + 6; n++) { const f = runFee(trip, n, floor); rows.push([n, f]); if (f <= floor) break; }
    return rows.map(([n, f], i) => `${n}${i === rows.length - 1 && f <= floor ? "+" : ""}${i === 0 ? " people" : ""}: <b>${money(f)}</b>`).join(" · ");
  }

  function runState(r) {
    const n = r.order_count;
    if (r.status === "cancelled") return { cls: "cancelled", text: "Cancelled" };
    if (r.status === "delivered") return { cls: "delivered", text: "Delivered" };
    if (r.status === "picked_up") return { cls: "accepted", text: "On the way" };
    if (r.status === "locked") return { cls: "accepted", text: r.kind === "solo" ? "Driver confirmed" : `Locked in · ${n} orders` };
    if (r.kind === "solo") return { cls: "open", text: "Waiting for a driver" };
    if (Date.parse(r.cutoff_at) <= now()) return { cls: "open", text: "Finalizing…" };
    if (r.max_orders && n >= r.max_orders) return { cls: "accepted", text: `Full · ${n} joined` };
    if (n >= r.min_orders) return { cls: "confirmed", text: `Confirmed · ${n} joined` };
    return { cls: "open", text: `${n} of ${r.min_orders} needed` };
  }
  const isOpenToJoin = (r) => r.kind === "group" && r.status === "collecting" && Date.parse(r.cutoff_at) > now() && !(r.max_orders && r.order_count >= r.max_orders);
  const myOrder = (r) => S.orders.find((o) => o.run_id === r.id && o.rider_id === S.user.id && o.status === "active");
  const runOrders = (r) => S.orders.filter((o) => o.run_id === r.id && o.status === "active");
  const owed = (r, o) => Number(r.final_fee || 0) + Number(o.boost || 0) + (o.door ? doorFee(r) : 0) + (o.prepaid ? 0 : Number(o.food_cost || 0));
  const payOpen = (r) => ["locked", "picked_up", "delivered"].includes(r.status);
  // Riders can say whether they got their order once it's delivered, or once pickup time has passed.
  const canAnswer = (r) => !!r.driver_id && (r.status === "delivered" || (["locked", "picked_up"].includes(r.status) && Date.parse(r.pickup_at) < now()));
  const dropText = (r, o) => (o.door ? `${esc(o.dropoff)} <span class="muted">(dorm, +${money(doorFee(r))})</span>` : esc(cfg.MEET_SPOT));
  // "12 runs · no problems" / "New driver"
  function recordText(id) {
    const x = S.records.find((y) => y.driver_id === id);
    if (!x || !x.runs) return `<span class="rec new">New driver</span>`;
    return `<span class="rec">${x.runs} run${x.runs === 1 ? "" : "s"} · ${x.problems ? `<span class="bad">${x.problems} problem${x.problems === 1 ? "" : "s"} reported</span>` : "no problems"}</span>`;
  }
  const canBoost = (r) => r.kind === "group" && r.status === "collecting" && !r.driver_id && Date.parse(r.cutoff_at) > now();
  function venmoLink(r, o) {
    const handle = String((r.driver && r.driver.venmo) || "").replace(/^@/, "").trim();
    if (!handle) return null;
    return `https://venmo.com/${encodeURIComponent(handle)}?txn=pay&amount=${owed(r, o).toFixed(2)}&note=${encodeURIComponent(`${cfg.APP_NAME}: ${o.store} run`)}`;
  }

  async function run(fn, okMsg) {
    try { const out = await fn(); if (okMsg) toast(okMsg); await refresh(); return out ?? true; }
    catch (e) { toast(e.message || String(e), true); return false; }
  }
  const call = (name, args, msg) => run(() => api.rpc(name, args), msg);

  // ================================================================ data
  let refreshing = null;
  async function refresh() {
    if (!S.user) return;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const d = await api.loadAll();
        Object.assign(S, { runs: d.runs, orders: d.orders, offers: d.offers, messages: d.messages || [], wants: d.wants || [], records: d.records || [] });
        S.loaded = true;
        if (F.chat) paintChat();
        if (S.openChatFor) { const r = S.runs.find((x) => x.id === S.openChatFor); S.openChatFor = null; if (r && canChat(r)) openChat(r); }
      } catch (e) { toast(e.message, true); }
      finally { refreshing = null; }
      if (S.view !== "profile") render();
    })();
    return refreshing;
  }
  let debounce;
  const liveUpdate = () => { clearTimeout(debounce); debounce = setTimeout(refresh, 300); };

  function route() {
    const m = location.hash.match(/^#run\/([\w-]+)(\/chat)?/);
    if (m) {
      S.view = "run"; S.runId = m[1];
      // Tapped a chat notification: open that chat once the run is loaded.
      if (m[2]) { history.replaceState(null, "", "#run/" + m[1]); const r = S.runs.find((x) => x.id === m[1]); if (r && canChat(r)) setTimeout(() => openChat(r)); else S.openChatFor = m[1]; }
    }
    else if (location.hash === "#admin" && S.profile && S.profile.is_admin) { S.view = "admin"; loadAdmin(); }
    else if (S.view === "run" || S.view === "admin") S.view = "home";
    render();
  }
  window.addEventListener("hashchange", route);

  // ================================================================ views
  function render() {
    if (!S.user) return renderLogin();
    if (!S.profile) { $app.innerHTML = `<div class="boot">Loading…</div>`; return; }
    if (S.view === "profile" || !S.profile.onboarded || !S.profile.full_name) return renderProfile();
    renderShell();
  }

  function demoBanner() {
    return api.demo
      ? `<div class="demo-banner"><b>Demo mode</b>: data lives only in this browser. Sign in as bob@, john@, ava@ or sam@williams.edu with code <b>123456</b>. <button data-act="reset-demo">Reset demo</button></div>`
      : "";
  }

  // ---------------------------------------------------------------- push notifications
  // Status: "on" | "off" | "blocked" | "install" (iPhone, not added to Home Screen yet) | "unsupported"
  const PUSH = {
    reg: null,
    ios: /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1 && !/Android/.test(navigator.userAgent)),
    standalone: matchMedia("(display-mode: standalone)").matches || navigator.standalone === true,
    ready: !api.demo ? !!(cfg.VAPID_PUBLIC_KEY && !cfg.VAPID_PUBLIC_KEY.startsWith("YOUR_")) : true,
    async init() {
      if ("serviceWorker" in navigator) { try { this.reg = await navigator.serviceWorker.register("sw.js"); } catch {} }
      S.push = await this.status(); if (S.user && S.view !== "profile") render();
    },
    async status() {
      if (!this.ready) return "unsupported";
      if (this.ios && !this.standalone && !("PushManager" in window)) return "install";
      if (!this.reg || !("Notification" in window) || !("PushManager" in window)) return "unsupported";
      if (Notification.permission === "denied") return "blocked";
      if (Notification.permission !== "granted") return "off";
      if (api.demo) return store.get("push_demo_" + (S.user && S.user.id)) ? "on" : "off";
      return (await this.reg.pushManager.getSubscription()) ? "on" : "off";
    },
    async enable() {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { S.push = await this.status(); return; }
      if (api.demo) store.set("push_demo_" + S.user.id, "1");
      else {
        const key = Uint8Array.from(atob(cfg.VAPID_PUBLIC_KEY.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
        const sub = (await this.reg.pushManager.getSubscription()) || (await this.reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
        await api.rpc("save_push_subscription", { p: sub.toJSON() });
      }
      S.push = "on"; toast("Push notifications are on");
    },
    // Stop push on this device (when someone switches push off or signs out).
    async unsubscribe() {
      if (api.demo) store.set("push_demo_" + S.user.id, "");
      else {
        const sub = this.reg && (await this.reg.pushManager.getSubscription());
        if (sub) { await api.rpc("remove_push_subscription", { p_endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
      }
      S.push = await this.status();
    },
    // Demo mode has no server, so it shows notifications meant for whoever is signed in right here.
    show(list) {
      if (!api.demo || !S.user) return;
      const mine = list.filter((n) => n.user_id === S.user.id);
      if (mine.some((n) => (n.kind || "update") === "update") && S.profile && S.profile.notify_email) toast(`Demo mode: emailed ${S.profile.email} "${mine[0].title}"`);
      if (S.push !== "on" || !this.reg || !(S.profile && S.profile.notify_push)) return;
      mine.filter((n) => !(n.kind === "chat" && F.chat && n.url.includes(F.chat))).forEach((n) =>
        this.reg.showNotification(n.title, { body: n.body, icon: "assets/icon-192.png", tag: n.url || undefined, data: { url: n.url } }));
    },
  };

  // Home-screen reminder: they chose push, but this device isn't set up yet.
  function pushBanner() {
    if (!S.profile.notify_push || S.push === "on" || S.push === "unsupported" || store.get("push_dismissed")) return "";
    return `<div class="callout push">
      <div class="grow"><b>Finish turning on notifications</b><br>${S.push === "blocked" ? "Notifications are blocked on this device." : "You chose push notifications, but this device isn't set up yet."}</div>
      <div class="push-btns"><button class="btn small" data-act="push-guide">Show me how</button><button class="btn small ghost" data-act="push-dismiss">Not now</button></div></div>`;
  }

  function notifyFields(p) {
    const st = S.push;
    const device = !p.notify_push ? "" : st === "on" ? `<span class="ok">On for this device.</span>`
      : st === "unsupported" ? "This browser can't show notifications. Try your phone, or use email."
      : `<span class="warn">Not set up on this device yet.</span> <button type="button" class="linkbtn" data-act="push-guide">Show me how</button>`;
    return `<fieldset class="field notify">
      <legend>How should we tell you about your runs?</legend>
      <p class="hint">Email covers the big moments: your run locks in, is delivered or cancelled, loses its driver, or gets a price offer. Push also covers every step in between and run chat.</p>
      <label class="check"><input type="checkbox" id="notify_email" name="notify_email" ${p.notify_email ? "checked" : ""}>
        <span><b>Email</b><br><span class="muted">Big moments only, to ${esc(p.email)}</span></span></label>
      <label class="check"><input type="checkbox" id="notify_push" name="notify_push" ${p.notify_push ? "checked" : ""}>
        <span><b>Push notifications</b><br><span class="muted">Every update and chat message, on your lock screen. Takes a minute to set up.</span>
        ${device ? `<br><span class="device">${device}</span>` : ""}</span></label>
      ${!firstTimeNote(p) && (p.notify_email || p.notify_push) ? `<button type="button" class="linkbtn" data-act="push-test">Send me a test notification</button>` : ""}
    </fieldset>`;
  }
  const firstTimeNote = (p) => !p.onboarded;

  // Step-by-step guide for turning on push on this device.
  function openPushGuide() {
    const st = S.push, ios = PUSH.ios;
    let body;
    if (st === "on") {
      body = `<p>Push notifications are already on for this device.</p>
        <div class="foot"><button class="btn" data-act="push-test">Send a test</button><button class="btn ghost" data-act="close-modal">Done</button></div>`;
    } else if (st === "install") {
      body = `<ol class="steps">
          <li>In Safari, tap the <b>Share</b> button <span class="muted">(the square with an arrow, at the bottom of the screen)</span>.</li>
          <li>Scroll down and tap <b>Add to Home Screen</b>, then <b>Add</b>.</li>
          <li>Close Safari and open <b>Eph Dash</b> from the new icon on your home screen.</li>
          <li>Sign in once more there. The home screen app keeps its own login, so this is the last time. Then open your profile (your name, top right) and tap <b>Show me how</b> again. You'll get a <b>Turn on</b> button.</li>
          <li>When your iPhone asks, tap <b>Allow</b>.</li>
        </ol>
        <p class="hint">Apple only lets websites send notifications after they're added to the home screen. Needs iOS 16.4 or newer.</p>
        <div class="foot"><button class="btn" data-act="close-modal">Got it</button></div>`;
    } else if (st === "blocked") {
      body = `<p>This device has blocked notifications from Eph Dash. To unblock them:</p>
        <ol class="steps">${ios
          ? `<li>Open the iPhone <b>Settings</b> app.</li><li>Tap <b>Notifications</b>, then <b>Eph Dash</b>.</li><li>Turn on <b>Allow Notifications</b>, then come back here.</li>`
          : `<li>Tap the icon to the left of the web address <span class="muted">(a lock or sliders)</span>.</li><li>Find <b>Notifications</b> and set it to <b>Allow</b>.</li><li>Reload this page and come back here.</li>`}
        </ol>
        <div class="foot"><button class="btn" data-act="close-modal">OK</button></div>`;
    } else if (st === "unsupported") {
      body = `<p>This browser can't show notifications. Open Eph Dash on your phone${ios ? "" : " or in Chrome"} to set them up, or use email instead.</p>
        <div class="foot"><button class="btn" data-act="close-modal">OK</button></div>`;
    } else {
      body = `<ol class="steps">
          <li>Tap <b>Turn on</b> below.</li>
          <li>When your ${ios ? "iPhone" : "browser"} asks, choose <b>Allow</b>.</li>
          <li>We'll send a test so you can see what they look like.</li>
        </ol>
        <div class="foot"><button class="btn" data-act="push-on-guided">Turn on</button><button class="btn ghost" data-act="close-modal">Not now</button></div>`;
    }
    sheet("Turn on push notifications", ios && st !== "install" ? "On this iPhone" : "On this device", body);
  }

  // iPhone Safari, not yet added to the home screen: suggest adding it before signing in,
  // because the home screen app has its own storage and would ask to sign in again.
  const installFirst = () => PUSH.ios && !PUSH.standalone && !store.get("skip_install");

  function renderLogin() {
    const L = S.login;
    $app.innerHTML = `${demoBanner()}
      <div class="login">
        <img class="mark" src="assets/logo.png" alt="" width="220" height="152">
        <h1>${esc(cfg.APP_NAME)}</h1>
        <p class="lede">Chipotle, Target runs and more from Bennington, Pittsfield and beyond, brought back by an Eph who's already driving.</p>
        ${L.error ? `<div class="err">${esc(L.error)}</div>` : ""}
        ${L.step === "email" && installFirst() ? `
          <div class="install-first">
            <b>Add Eph Dash to your home screen first</b>
            <p class="hint">Then you only sign in once, and you can turn on notifications. An iPhone keeps a separate login for the home screen app.</p>
            <ol class="steps">
              <li>Tap the <b>Share</b> button <span class="muted">(the square with an arrow, at the bottom of Safari)</span>.</li>
              <li>Scroll down and tap <b>Add to Home Screen</b>, then <b>Add</b>.</li>
              <li>Open <b>Eph Dash</b> from the new icon and sign in there.</li>
            </ol>
            <button type="button" class="linkbtn" data-act="skip-install">Skip, just use Safari</button>
          </div>` : L.step === "email" ? `
          ${PUSH.standalone ? `<div class="welcome-note">Welcome! Sign in once here and Eph Dash will keep you signed in.</div>` : ""}
          <form data-form="email">
            <div class="field"><label for="email">Williams email</label>
              <input id="email" name="email" type="email" required autocomplete="email" inputmode="email" placeholder="you@${esc(cfg.ALLOWED_DOMAIN)}" value="${esc(L.email)}"></div>
            <button class="btn block" type="submit">Email me a sign-in code</button>
          </form>` : `
          <form data-form="code">
            <div class="field"><label for="code">Enter the code we sent to ${esc(L.email)}</label>
              <input id="code" name="code" class="code-input" inputmode="numeric" autocomplete="one-time-code" maxlength="10" required placeholder="••••••">
              <div class="hint">Check your Williams inbox, and your spam folder just in case. The code works for an hour.</div></div>
            <button class="btn block" type="submit">Sign in</button>
            <p style="text-align:center"><button type="button" class="btn ghost" data-act="login-back">Use a different email</button></p>
          </form>`}
        <div class="how">
          <div><span class="n">1</span><span><b>Start or join a run.</b> A run is one trip to one town at one time.</span></div>
          <div><span class="n">2</span><span><b>Split the trip.</b> The more people on a run, the less everyone pays.</span></div>
          <div><span class="n">3</span><span><b>A classmate drives.</b> Pay them on Venmo with one tap.</span></div>
        </div>
        <p class="foot-note">By signing in you agree to the <a href="terms.html">Terms</a> and <a href="privacy.html">Privacy Policy</a>.</p>
      </div>`;
    const f = $app.querySelector("input"); if (f) f.focus();
  }

  function renderProfile() {
    const p = S.profile; const firstTime = !p.onboarded;
    $app.innerHTML = `${demoBanner()}
      <div class="login" style="padding-top:calc(env(safe-area-inset-top) + 5vh)">
        <h1 style="font-size:26px">${firstTime ? "Set up your profile" : "Your profile"}</h1>
        <p class="lede">${esc(p.email)}<br>Your email is only shown to the people on your runs, so you can reach each other.</p>
        <form data-form="profile">
          <div class="field"><label for="full_name">Full name</label>
            <input id="full_name" name="full_name" type="text" required maxlength="80" value="${esc(p.full_name)}" autocomplete="name"></div>
          <div class="field"><label for="dorm">Your dorm</label>
            <input id="dorm" name="dorm" type="text" maxlength="80" value="${esc(p.dorm)}" placeholder="e.g. Sage Hall">
            <div class="hint">Riders meet drivers at ${esc(cfg.MEET_SPOT)}. Some drivers also drop off at dorms for ${money(cfg.DOOR_FEE)} extra.</div></div>
          <div class="field"><label for="venmo">Venmo username</label>
            <input id="venmo" name="venmo" type="text" maxlength="40" value="${esc(p.venmo)}" placeholder="@your-venmo">
            <div class="hint">Needed if you want to drive, so people can pay you.</div></div>
          ${notifyFields(p)}
          <button class="btn block" type="submit">${firstTime ? "Continue" : "Save"}</button>
          ${firstTime ? "" : `<p style="text-align:center;margin-top:10px"><button type="button" class="btn ghost" data-act="home">Back</button></p>`}
        </form>
        <p style="text-align:center;margin-top:24px"><button class="btn danger" data-act="signout">Sign out</button></p>
      </div>`;
  }

  function renderShell() {
    const t = S.tab, detail = S.view === "run" || S.view === "admin";
    $app.innerHTML = `
      <header class="top">
        <div class="row">
          <div class="brand"><img class="logo" src="assets/logo.png" alt="" width="58" height="40">${esc(cfg.APP_NAME)}</div>
          <button class="icon-btn" data-act="profile">${esc(first(S.profile))} ▾</button>
        </div>
        <nav class="tabs">
          <button class="tab ${!detail && t === "request" ? "on" : ""}" data-act="tab" data-tab="request">Request</button>
          <button class="tab ${!detail && t === "drive" ? "on" : ""}" data-act="tab" data-tab="drive">Drive</button>
          ${S.profile.is_admin ? `<button class="tab ${S.view === "admin" ? "on" : ""}" data-act="admin">Admin</button>` : ""}
        </nav>
      </header>
      ${demoBanner()}
      <main class="wrap">${S.profile.suspended ? `<div class="callout bad" style="margin-top:16px"><b>Your account is suspended.</b> You can't post, join or drive runs. Email ephdashwilliams@gmail.com if you think this is a mistake.</div>` : ""}${!S.loaded ? `<div class="boot" style="padding-top:20vh">Loading…</div>` : S.view === "admin" ? adminView() : detail ? runDetail() : pushBanner() + ( t === "request" ? requestTab() : driveTab())}
        <p class="foot-note">${esc(cfg.APP_NAME)} only connects students. Payments happen between you on Venmo. Drive safely. <a href="privacy.html">Privacy</a> · <a href="terms.html">Terms</a></p>
      </main>`;
  }

  // ---------------------------------------------------------------- shared run card pieces
  function runTitle(r) { return r.store ? `${esc(r.store)} · ${esc(short(r.town))}` : `${esc(short(r.town))} run`; }

  function runCore(r) {
    const st = runState(r), fee = feeShown(r);
    const who = r.driver_id ? `Driver: <b>${esc(r.driver ? r.driver.full_name : "")}</b> · ${recordText(r.driver_id)}`
      : r.kind === "solo" ? `Whole trip for ${esc(first(r.creator))}` : `<span class="warn">Needs a driver</span>`;
    const collecting = r.status === "collecting";
    const pct = r.kind === "group" ? Math.min(100, (r.order_count / Math.max(r.min_orders, 1)) * 100) : 0;
    return `
      <div class="row">
        <div class="grow">
          <a class="title" href="#run/${r.id}">${runTitle(r)}</a>
          <div class="meta">Pickup ${esc(fmtTime(r.pickup_at))}${r.kind === "group" && collecting ? ` · <b>order by ${esc(fmtTime(r.cutoff_at))}</b>` : ""}${r.returns_at ? ` · back ~${esc(fmtTime(r.returns_at).replace(/^today /, ""))}` : ""}</div>
          <div class="meta">${who}</div>
        </div>
        <div class="price"><div class="fee">${money(fee.amt)}</div><div class="meta">${fee.label}</div></div>
      </div>
      <div class="statusline"><span class="pill ${st.cls}">${st.text}</span>
        ${r.kind === "group" && collecting && r.max_orders ? `<span class="meta">max ${r.max_orders} orders</span>` : ""}
        ${r.kind === "solo" ? `<span class="meta">Private, pays the whole trip</span>` : ""}
        ${r.kind === "group" && r.status !== "cancelled" ? `<span class="meta">${r.door_ok ? `Paresky or dorm drop-off (+${money(doorFee(r))})` : `Meet at ${esc(cfg.MEET_SPOT)}`}</span>` : ""}</div>
      ${r.kind === "group" && collecting ? `<div class="progress" title="${r.order_count} of ${r.min_orders} needed"><div class="bar ${r.order_count >= r.min_orders ? "ok" : ""}" style="width:${pct}%"></div></div>` : ""}
      ${r.stores && r.stores.length ? `<div class="meta stores">Ordering from: ${r.stores.map(esc).join(", ")}</div>` : ""}
      ${r.notes ? `<div class="notes">${esc(r.notes)}</div>` : ""}
      ${r.status === "cancelled" && r.cancel_reason ? `<div class="callout bad">${esc(r.cancel_reason)}.</div>` : ""}`;
  }

  const demoCutoffBtn = (r) => api.demo && r.kind === "group" && r.status === "collecting"
    ? `<button class="btn ghost small" data-act="demo-cutoff" data-id="${r.id}">Demo: skip to cutoff</button>` : "";
  const shareBtn = (r) => r.kind === "group" && r.status === "collecting" ? `<button class="btn secondary" data-act="share" data-id="${r.id}">Share link</button>` : "";

  // ---------------------------------------------------------------- Request tab
  function requestTab() {
    const mine = S.runs.filter((r) => myOrder(r));
    const finished = (r) => { const o = myOrder(r); return r.status === "delivered" && o.received !== null && !o.nonpayment && (o.paid || Date.parse(r.delivered_at) < now() - 2 * 864e5); };
    const active = mine.filter((r) => !finished(r) && !(r.status === "cancelled" && Date.parse(r.pickup_at) < now() - 12 * 3600e3));
    const past = mine.filter((r) => !active.includes(r)).slice(-5).reverse();
    const open = S.runs.filter((r) => isOpenToJoin(r) && !myOrder(r) && r.driver_id !== S.user.id);
    const byTown = DESTS.map((d) => [d.name, open.filter((r) => r.town === d.name)]).filter(([, rs]) => rs.length);

    return `
      <div class="hero">
        <div class="grow"><b style="font-size:17px">Start a run</b>
          <p>Group order with friends, or let anyone heading the same way join. More people, lower fee.</p></div>
        <button class="btn" data-act="start-run">Start</button>
      </div>

      ${active.length ? `<h2>Your runs <span class="count">${active.length}</span></h2>${active.map(myRunCard).join("")}` : ""}

      <h2>Open runs you can join <span class="count">${open.length}</span></h2>
      ${byTown.length ? byTown.map(([town, rs]) => `<h3 class="town-head">${esc(town)}</h3>${rs.map(joinCard).join("")}`).join("")
        : `<div class="empty">No open runs right now. Start one and share the link with friends.</div>`}
      ${wantCard()}

      ${past.length ? `<h2>Past</h2>${past.map(myRunCard).join("")}` : ""}`;
  }

  // ---------------------------------------------------------------- "people want a run"
  const SLOTS = { tonight: "tonight", tomorrow: "tomorrow", weekend: "this weekend" };
  const SLOT_ORDER = ["tonight", "tomorrow", "weekend"];
  const wantsSorted = () => [...S.wants].sort((a, b) => b.people - a.people || SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot));

  function wantCard() {
    const mine = S.wants.filter((w) => w.mine).sort((a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot));
    return `<div class="card want">
      <b>Not ready to order?</b>
      <p class="meta">Let drivers know you'd go. No store, no payment, nothing to commit to. Drivers only see a count (never who), and you'll get a notification if someone posts that run. Then you join it for real.</p>
      <form data-form="want" class="want-form">
        <select name="town" aria-label="Town">${DESTS.map((d) => `<option value="${esc(d.name)}">${esc(short(d.name))}</option>`).join("")}</select>
        <select name="slot" aria-label="When">${SLOT_ORDER.map((k) => `<option value="${k}">${k === "weekend" ? "This weekend" : k[0].toUpperCase() + k.slice(1)}</option>`).join("")}</select>
        <button class="btn small ghost" type="submit">Let drivers know</button>
      </form>
      ${mine.length ? `<div class="chips">${mine.map((w) => `<span class="chip">${esc(short(w.town))} ${esc(SLOTS[w.slot])}${w.people > 1 ? ` · ${w.people - 1} other${w.people > 2 ? "s" : ""} too` : ""}
        <button type="button" class="chip-x" data-act="unwant" data-town="${esc(w.town)}" data-slot="${w.slot}" aria-label="Remove">×</button></span>`).join("")}</div>` : ""}
    </div>`;
  }

  function demandEstimate(w) {
    const d = destByName(w.town);
    if (!d || d.driverOnly) return "You set the price for this trip.";
    const m = minOrders(d.tripCost, d.cap), n = w.people;
    if (n < m) return `A run there needs ${m} people. You'd earn at least <b>${money(d.tripCost)}</b> once it fills.`;
    return `About <b>${money(n * runFee(d.tripCost, n, cfg.FLOOR_FEE))}</b> if they all join.`;
  }

  function demandSection() {
    const rows = wantsSorted();
    return `<h2>People want a run <span class="count">${rows.length}</span></h2>
      ${rows.length ? rows.map((w) => `<div class="card demand">
        <div class="row"><div class="grow"><b>${esc(short(w.town))} · ${esc(SLOTS[w.slot])}</b>
          <div class="meta">${w.people} ${w.people === 1 ? "person wants" : "people want"} to go${w.mine ? " (including you)" : ""}</div></div>
          <div class="big-n">${w.people}</div></div>
        <div class="callout">${demandEstimate(w)}</div>
        <div class="actions"><button class="btn" data-act="post-for" data-town="${esc(w.town)}">Post this run</button></div>
      </div>`).join("") : `<div class="empty">Nobody's asked yet. When riders tap "Let drivers know", it shows up here.</div>`}`;
  }

  function joinCard(r) {
    const next = feeWith(r, r.order_count + 1);
    return `<div class="card">${runCore(r)}
      <div class="callout">If you join: about <b>${money(next)}</b>${r.order_count + 1 < r.min_orders ? `, once ${r.min_orders - r.order_count - 1} more ${r.min_orders - r.order_count - 1 === 1 ? "joins" : "join"}` : ""}. It drops as more people join.</div>
      <div class="actions"><button class="btn" data-act="join" data-id="${r.id}">Join this run</button>${shareBtn(r)}</div></div>`;
  }

  // ---------------------------------------------------------------- run chat
  const chatMsgs = (r) => S.messages.filter((m) => m.run_id === r.id);
  const canChat = (r) => (r.driver_id === S.user.id || !!myOrder(r)) && Date.parse(r.pickup_at) > now() - 24 * 3600e3;
  const lastRead = (r) => Number(store.get("read_" + S.user.id + "_" + r.id) || 0);
  const unread = (r) => chatMsgs(r).filter((m) => m.sender_id !== S.user.id && m.id > lastRead(r)).length;
  function chatPeople(r) {
    const ids = new Set(runOrders(r).map((o) => o.rider_id)); if (r.driver_id) ids.add(r.driver_id);
    return [...ids];
  }
  function personName(r, id) {
    if (id === S.user.id) return "You";
    const p = id === r.driver_id ? r.driver : (runOrders(r).find((o) => o.rider_id === id) || {}).rider;
    return first(p);
  }
  function chatBtn(r) {
    if (!canChat(r) || chatPeople(r).length < 2) return "";
    const n = unread(r);
    return `<button class="btn secondary" data-act="chat" data-id="${r.id}">Message ${r.driver_id === S.user.id ? "riders" : r.driver_id ? "driver" : "group"}${n ? ` <span class="badge">${n}</span>` : ""}</button>`;
  }
  function openChat(r) {
    F.chat = r.id;
    const who = chatPeople(r).filter((id) => id !== S.user.id).map((id) => esc(personName(r, id)) + (id === r.driver_id ? " (driver)" : "")).join(", ");
    $modal.innerHTML = `<div class="overlay" data-act="close-modal"><div class="sheet chat" role="dialog" aria-modal="true" aria-labelledby="mt">
      <div class="chat-head"><div class="grow"><h3 id="mt">${runTitle(r)}</h3><p class="lede">With ${who || "nobody yet"}</p></div>
        <button class="btn ghost small" data-act="close-modal">Close</button></div>
      <div class="chat-list" id="chat-list" aria-live="polite"></div>
      <form data-form="chat" class="chat-form">
        <textarea id="chat-input" name="body" rows="1" maxlength="1000" placeholder="Message" required></textarea>
        <button class="btn" type="submit">Send</button>
      </form>
      <p class="hint">Everyone on this run sees these messages.</p></div></div>`;
    paintChat();
    const t = $modal.querySelector("#chat-input");
    t.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); t.form.requestSubmit(); } });
    t.focus();
  }
  function paintChat() {
    const r = S.runs.find((x) => x.id === F.chat), list = $modal.querySelector("#chat-list");
    if (!r || !list) return;
    const msgs = chatMsgs(r);
    let lastDay = "";
    list.innerHTML = msgs.length ? msgs.map((m) => {
      const mine = m.sender_id === S.user.id, d = new Date(m.created_at);
      const day = d.toDateString(), dayLine = day !== lastDay ? `<div class="chat-day">${esc(d.toDateString() === new Date().toDateString() ? "Today" : d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }))}</div>` : "";
      lastDay = day;
      return `${dayLine}<div class="msg ${mine ? "mine" : ""}">
        ${mine ? "" : `<div class="who">${esc(personName(r, m.sender_id))}${m.sender_id === r.driver_id ? ` <span class="tag">Driver</span>` : ""}</div>`}
        <div class="bubble">${esc(m.body).replace(/\n/g, "<br>")}</div>
        <div class="when">${esc(d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}</div></div>`;
    }).join("") : `<div class="chat-empty">No messages yet. Say hi, share where you'll be, or ask about the order.</div>`;
    list.scrollTop = list.scrollHeight;
    if (msgs.length) store.set("read_" + S.user.id + "_" + r.id, String(Math.max(...msgs.map((m) => m.id))));
  }

  function myRunCard(r) {
    const o = myOrder(r);
    const n = r.order_count, need = r.min_orders - n;
    const offers = r.kind === "solo" && r.status === "collecting" ? S.offers.filter((f) => f.run_id === r.id && f.status === "pending") : [];
    const beforeCutoff = Date.parse(r.cutoff_at) > now();
    let msg = "";
    if (r.status === "collecting" && r.kind === "group" && beforeCutoff) {
      msg = need > 0 ? `Needs <b>${need} more</b> by ${esc(fmtTime(r.cutoff_at))} or it's cancelled. Share the link with friends!`
        : `Confirmed! The fee keeps dropping as people join until ${esc(fmtTime(r.cutoff_at))}.`;
      if (!r.driver_id) msg += ` Waiting for a driver to take it.${boostOf(r) ? ` Riders have added <b>${money(boostOf(r))}</b> in boosts so far.` : " A boost can help."}`;
    }
    if (r.status === "collecting" && r.kind === "solo") msg = offers.length ? "A driver made you an offer:" : "Waiting for a driver to accept or make an offer.";
    if (r.status === "locked") msg = `<b>${r.kind === "solo" ? "Driver confirmed" : "Locked in"} at ${money(r.final_fee)}.</b> ${o.paid ? "" : `<b>1.</b> Pay ${esc(first(r.driver))} <b>${money(owed(r, o))}</b> on Venmo now. <b>2.</b> `}${o.prepaid ? "Place and pay for your order online" : "Place your order (the driver pays at pickup)"} with <b>${esc(o.store)}</b> for pickup at <b>${esc(fmtTime(r.pickup_at))}</b> under <b>${esc(o.name_on_order)}</b>.`;
    if (r.status === "picked_up") msg = `${esc(first(r.driver))} picked up your order and is on the way.`;
    let pay = "";
    if (payOpen(r)) {
      if (o.nonpayment) pay = `<div class="callout bad"><b>${esc(first(r.driver))} says your payment never arrived.</b> Pay ${money(owed(r, o))} on Venmo and ask them to tap Got it. Until then you can't join new runs. If you did pay, tap Report a problem.</div>`;
      else if (o.paid) pay = `<div class="meta ok-line">✓ ${esc(first(r.driver))} got your ${money(owed(r, o))} payment.</div>`;
      else pay = `<div class="meta">${esc(first(r.driver))} taps <b>Got it</b> when your Venmo arrives.</div>`;
    }
    let got = "";
    if (canAnswer(r)) {
      if (o.received === null || o.received === undefined) got = `<div class="callout ask"><b>Did you get your order?</b> This keeps drivers' records honest.
        <div class="actions"><button class="btn green small" data-act="received" data-yes="1" data-order="${o.id}">Yes, got it</button><button class="btn danger small" data-act="received" data-yes="" data-order="${o.id}">No, I didn't</button></div></div>`;
      else got = o.received ? `<div class="meta ok-line">✓ You confirmed you got your order.</div>`
        : `<div class="callout bad">You said you didn't get your order. We'll look into it and may email you. <button class="linkbtn" data-act="received" data-yes="1" data-order="${o.id}">Actually, I got it</button></div>`;
    }

    let actions = chatBtn(r);
    if (r.status === "collecting" && (r.kind === "solo" || beforeCutoff)) {
      actions += shareBtn(r);
      if (r.kind === "group" && (r.door_ok || o.door)) actions += `<button class="btn secondary" data-act="change-drop" data-order="${o.id}">${o.door ? "Switch to Paresky" : `Dorm drop-off (+${money(doorFee(r))})`}</button>`;
      if (canBoost(r)) actions += `<button class="btn secondary" data-act="boost" data-order="${o.id}">${Number(o.boost) ? `Your boost: ${money(o.boost)}` : "Boost to find a driver"}</button>`;
      if (r.kind === "solo") actions += `<button class="btn secondary" data-act="run" data-do="set_price" data-id="${r.id}">Change price</button>`;
      actions += `<button class="btn danger" data-act="leave" data-order="${o.id}">${r.kind === "solo" ? "Cancel request" : "Leave run"}</button>`;
      actions += demoCutoffBtn(r);
    }
    if (payOpen(r) && !o.paid) {
      const link = venmoLink(r, o);
      actions = (link ? `<a class="btn venmo" href="${esc(link)}" target="_blank" rel="noopener">Pay ${money(owed(r, o))} on Venmo</a>` : "") + actions;
    }
    if (r.driver_id && r.status !== "collecting") actions += reportBtn(r);
    return `<div class="card">${runCore(r)}
      <div class="mine"><b>Your order:</b> ${esc(o.store)}${o.items ? ` · ${esc(o.items)}` : ""} · Drop-off: ${dropText(r, o)}</div>
      ${msg ? `<div class="callout">${msg}</div>` : ""}${pay}${got}
      ${offers.map((f) => `<div class="sub"><div class="row"><div class="grow"><b>${esc(f.driver ? f.driver.full_name : "A driver")}</b> will do it for</div><div class="fee">${money(f.amount)}</div></div>
        <div class="actions"><button class="btn" data-act="offer-resp" data-do="accept" data-offer="${f.id}">Accept ${money(f.amount)}</button>
        <button class="btn ghost" data-act="offer-resp" data-do="decline" data-offer="${f.id}">No thanks</button></div></div>`).join("")}
      ${r.driver_id && r.status !== "cancelled" ? `<dl class="kv"><dt>Driver</dt><dd>${esc(r.driver.full_name)}</dd><dt>Contact</dt><dd>${mailLink(r.driver)}</dd></dl>` : ""}
      ${actions ? `<div class="actions">${actions}</div>` : ""}</div>`;
  }

  // ---------------------------------------------------------------- Drive tab
  function driveTab() {
    const uid = S.user.id;
    const mine = S.runs.filter((r) => r.driver_id === uid);
    const activeMine = mine.filter((r) => !["cancelled"].includes(r.status) && !(r.status === "delivered" && runOrders(r).every((o) => o.paid)));
    const needs = S.runs.filter((r) => r.kind === "group" && r.status === "collecting" && !r.driver_id && Date.parse(r.cutoff_at) > now() && !myOrder(r));
    const solos = S.runs.filter((r) => r.kind === "solo" && r.status === "collecting" && !r.driver_id && r.created_by !== uid);
    const done = mine.filter((r) => r.status === "delivered");
    const earned = done.reduce((s, r) => s + driverPay(r), 0);
    const unpaid = mine.filter(payOpen).reduce((s, r) => s + runOrders(r).filter((o) => !o.paid).length, 0);

    return `
      ${!S.profile.venmo ? `<div class="callout" style="margin-top:18px">Add your Venmo username in your <a href="#" data-act="profile">profile</a> so people can pay you.</div>` : ""}
      <div class="stat-row">
        <div class="stat"><b>${done.length}</b><span>runs this week</span></div>
        <div class="stat"><b>${money(earned)}</b><span>earned</span></div>
        <div class="stat"><b>${unpaid}</b><span>awaiting payment</span></div>
      </div>
      <div class="hero">
        <div class="grow"><b style="font-size:17px">Heading out?</b>
          <p>Post a run ("Pittsfield at 5, order by 4") and people join it.</p></div>
        <button class="btn" data-act="post-run">Post a run</button>
      </div>
      ${demandSection()}

      ${activeMine.length ? `<h2>Your runs <span class="count">${activeMine.length}</span></h2>${activeMine.map(driverRunCard).join("")}` : ""}

      <h2>Runs that need a driver <span class="count">${needs.length}</span></h2>
      ${needs.length ? needs.map(needsDriverCard).join("") : `<div class="empty">None right now. They'll show up here live.</div>`}

      <h2>Whole-trip requests <span class="count">${solos.length}</span></h2>
      ${solos.length ? solos.map(soloCard).join("") : `<div class="empty">No one's asking for a private trip right now.</div>`}`;
  }

  function payLine(r) {
    if (r.status === "collecting" && r.kind === "group") {
      return (r.order_count >= r.min_orders
        ? `You'd get <b>${money(driverPay(r))}</b> right now (${r.order_count} × ${money(feeWith(r, r.order_count))}), more if others join.`
        : `Goes once ${r.min_orders} people order. You'd get at least <b>${money(driverPay(r))}</b>.`
        ) + (boostOf(r) ? ` That includes <b>${money(boostOf(r))}</b> riders added as a boost.` : "")
        + (doorTotal(r) ? ` Plus <b>${money(doorTotal(r))}</b> for ${r.door_count} dorm drop-off${r.door_count === 1 ? "" : "s"}.` : "");
    }
    return "";
  }

  function needsDriverCard(r) {
    return `<div class="card">${runCore(r)}<div class="callout">${payLine(r)}</div>
      <div class="actions"><button class="btn" data-act="claim" data-id="${r.id}">Take this run</button></div></div>`;
  }

  function soloCard(r) {
    const mine = S.offers.find((f) => f.run_id === r.id && f.driver_id === S.user.id);
    const pending = mine && mine.status === "pending";
    return `<div class="card">${runCore(r)}
      ${pending ? `<div class="callout">You offered <b>${money(mine.amount)}</b>. Waiting for ${esc(first(r.creator))} to answer.</div>` : ""}
      ${mine && mine.status === "declined" ? `<div class="callout">${esc(first(r.creator))} passed on your ${money(mine.amount)} offer.</div>` : ""}
      <div class="actions">
        <button class="btn" data-act="claim" data-id="${r.id}">Accept · ${money(r.trip_cost)}</button>
        <button class="btn secondary" data-act="offer" data-id="${r.id}">${pending ? "Change offer" : "Counter-offer"}</button>
        ${pending ? `<button class="btn ghost" data-act="offer-resp" data-do="withdraw" data-offer="${mine.id}">Withdraw</button>` : ""}
      </div></div>`;
  }

  function driverRunCard(r) {
    const orders = runOrders(r);
    let a = chatBtn(r);
    if (r.status === "collecting") {
      a += shareBtn(r);
      a += `<button class="btn secondary" data-act="run" data-do="set_capacity" data-id="${r.id}">${r.max_orders ? `Max orders: ${r.max_orders}` : "Set max orders"}</button>`;
      if (r.kind === "group") a += `<button class="btn secondary" data-act="run" data-do="${r.door_ok ? "door_off" : "door_on"}" data-id="${r.id}">${r.door_ok ? "Dorm drop-off: on" : `Offer dorm drop-off (+${money(doorFee(r))} each)`}</button>`;
      a += `<button class="btn danger" data-act="run" data-do="${r.created_by === S.user.id ? "cancel" : "release"}" data-id="${r.id}">${r.created_by === S.user.id ? "Cancel run" : "Drop this run"}</button>`;
      a += demoCutoffBtn(r);
    }
    if (r.status === "locked") a += `<button class="btn" data-act="run" data-do="picked_up" data-id="${r.id}">Picked everything up</button><button class="btn danger" data-act="run" data-do="cancel" data-id="${r.id}">Can't make it</button>`;
    if (r.status === "picked_up") a += `<button class="btn green" data-act="run" data-do="delivered" data-id="${r.id}">Delivered</button>`;
    if (r.status !== "collecting" && orders.length) a += reportBtn(r);
    const extras = [boostOf(r) && `${money(boostOf(r))} in boosts`, doorTotal(r) && `${money(doorTotal(r))} for dorm drop-offs`].filter(Boolean).join(" and ");
    const pay = payLine(r) || (r.final_fee != null ? `You get <b>${money(driverPay(r))}</b> (${r.kind === "solo" ? "whole trip" : `${r.order_count} × ${money(r.final_fee)}`}${extras ? `, plus ${extras}` : ""})${orders.some((o) => !o.prepaid) ? " plus food you pay for at the counter" : ""}.` : "");
    const paidN = orders.filter((o) => o.paid).length;
    const payNote = payOpen(r) && orders.length ? `<div class="meta">${paidN === orders.length ? `<span class="ok">✓ Everyone has paid.</span>` : `<b>${paidN} of ${orders.length} paid.</b> Riders pay you on Venmo now. Tap <b>Got it</b> as each one arrives.`}</div>` : "";
    const doorN = orders.filter((o) => o.door).length;
    const dropNote = orders.length && r.kind === "group" ? `<div class="meta">Drop-off: ${orders.length - doorN} at ${esc(cfg.MEET_SPOT)}${doorN ? ` · <b>${doorN} to dorms</b>` : ""}</div>` : "";
    return `<div class="card">${runCore(r)}
      ${pay ? `<div class="callout">${pay}</div>` : ""}${payNote}${dropNote}
      ${orders.length ? `<div class="members">${[...orders].sort((x, y) => x.door - y.door).map((o) => memberRow(r, o)).join("")}</div>` : `<div class="meta" style="margin-top:8px">No orders yet. Share the link!</div>`}
      ${a ? `<div class="actions">${a}</div>` : ""}</div>`;
  }

  function memberRow(r, o) {
    const locked = ["locked", "picked_up", "delivered"].includes(r.status);
    let acts = "";
    if (locked && !o.prepaid) acts += `<button class="btn ghost small" data-act="food-cost" data-order="${o.id}">${o.food_cost != null ? `Food: ${money(o.food_cost)}` : "Enter receipt total"}</button>`;
    if (payOpen(r)) {
      const late = r.status !== "locked" || Date.parse(r.pickup_at) < now();
      if (o.paid) acts += `<span class="pill delivered">✓ Paid ${money(owed(r, o))}</span><button class="linkbtn" data-act="pay" data-state="unknown" data-order="${o.id}">Undo</button>`;
      else if (o.nonpayment) acts += `<span class="pill bad">Marked unpaid</span><button class="btn green small" data-act="pay" data-state="paid" data-order="${o.id}">Got it now</button>`;
      else acts += `<button class="btn green small" data-act="pay" data-state="paid" data-order="${o.id}">Got it · ${money(owed(r, o))}</button>${late ? `<button class="btn danger small" data-act="pay" data-state="unpaid" data-order="${o.id}">Didn't pay</button>` : ""}`;
    }
    if (o.received === true) acts += `<span class="pill delivered">Rider got it</span>`;
    if (o.received === false) acts += `<span class="pill bad">Rider says not received</span>`;
    return `<div class="member">
      <div class="row"><div class="grow"><b>${esc(o.rider ? o.rider.full_name : "")}</b> · ${esc(o.store)}</div></div>
      <dl class="kv">
        ${o.items ? `<dt>Getting</dt><dd>${esc(o.items)}</dd>` : ""}
        <dt>Where</dt><dd>${esc(o.place_address || r.town)} · <a href="${esc(mapsLink(o.store, o.place_address || r.town))}" target="_blank" rel="noopener">Map</a></dd>
        <dt>Name on order</dt><dd>${esc(o.name_on_order)}</dd>
        <dt>Drop-off</dt><dd>${o.door ? `<b>${esc(o.dropoff)}</b> <span class="muted">(dorm, +${money(doorFee(r))})</span>` : esc(cfg.MEET_SPOT)}</dd>
        <dt>Food</dt><dd>${o.prepaid ? "Prepaid by customer" : "<b>You pay at pickup</b>, they pay you back"}</dd>
        <dt>Contact</dt><dd>${mailLink(o.rider)}</dd>
        ${o.notes ? `<dt>Notes</dt><dd>${esc(o.notes)}</dd>` : ""}
      </dl>${acts ? `<div class="actions">${acts}</div>` : ""}</div>`;
  }

  const reportBtn = (r) => `<button class="btn ghost small" data-act="report" data-id="${r.id}">Report a problem</button>`;
  function openReport(r) {
    F.form = "report"; F.run = r;
    const people = r.driver_id === S.user.id ? runOrders(r).map((o) => [o.rider_id, o.rider ? o.rider.full_name : "A rider"])
      : r.driver_id ? [[r.driver_id, (r.driver ? r.driver.full_name : "The driver") + " (driver)"]] : [];
    sheet("Report a problem", "Only the Eph Dash team sees this. We may email you to follow up.", `
      <form data-form="report">
        ${people.length ? `<div class="field"><label for="about">Who is this about?</label><select id="about" name="about">
          ${people.map(([id, n]) => `<option value="${esc(id)}">${esc(n)}</option>`).join("")}<option value="">Nobody in particular</option></select></div>` : ""}
        <div class="field"><label for="rbody">What happened?</label>
          <textarea id="rbody" name="body" required minlength="5" maxlength="1000" placeholder="e.g. I paid on Venmo at 5:10 but never got my food, and they stopped answering in the chat."></textarea></div>
        <p class="hint">For an emergency, call Campus Safety or 911. This isn't monitored around the clock.</p>
        <div class="foot"><button type="button" class="btn ghost" data-act="close-modal">Cancel</button><button class="btn" type="submit">Send report</button></div>
      </form>`);
    $m("#rbody").focus();
  }

  // ---------------------------------------------------------------- Run detail (shareable link)
  function runDetail() {
    const r = S.runs.find((x) => x.id === S.runId);
    const back = `<p style="margin:18px 0 0"><button class="btn ghost small" data-act="back">← All runs</button></p>`;
    if (!r) return back + `<div class="empty" style="margin-top:16px">This run doesn't exist or has ended.</div>`;
    let card;
    if (r.driver_id === S.user.id) card = driverRunCard(r);
    else if (myOrder(r)) card = myRunCard(r);
    else if (r.kind === "solo") card = r.status === "collecting" && !r.driver_id ? soloCard(r) : `<div class="card">${runCore(r)}</div>`;
    else if (isOpenToJoin(r)) card = joinCard(r);
    else card = `<div class="card">${runCore(r)}</div>`;
    const takeIt = r.kind === "group" && r.status === "collecting" && !r.driver_id && !myOrder(r) && Date.parse(r.cutoff_at) > now()
      ? `<div class="card"><b>Driving to ${esc(short(r.town))} anyway?</b><div class="callout">${payLine(r)}</div><div class="actions"><button class="btn secondary" data-act="claim" data-id="${r.id}">Drive this run</button></div></div>` : "";
    const how = r.kind === "group" ? `<p class="meta" style="margin-top:14px">How pricing works: the ${esc(short(r.town))} trip costs ${money(r.trip_cost)}, split between everyone on the run (never less than ${money(r.floor_fee)} each). ${ladder(r.trip_cost, r.cap, r.floor_fee)}. Final fees are set at the cutoff.</p>` : "";
    return `${back}<h2 style="margin-top:14px">Run details</h2>${card}${takeIt}${how}`;
  }

  // ---------------------------------------------------------------- Admin (only is_admin accounts; the database checks too)
  async function loadAdmin() {
    try {
      const q = (S.admin && S.admin.q) || "";
      const [stats, reports, users] = await Promise.all([api.rpc("admin_stats"), api.rpc("admin_reports"), api.rpc("admin_users", { p_query: q })]);
      S.admin = { stats, reports: reports || [], users: users || [], q };
    } catch (e) { toast(e.message, true); S.admin = S.admin || { error: e.message }; }
    if (S.view === "admin") render();
  }
  const REPORT_KIND = { report: "Report", not_received: "Order not received", unpaid: "Unpaid" };
  function adminView() {
    const A = S.admin;
    if (!A) return `<div class="boot" style="padding-top:12vh">Loading admin…</div>`;
    if (A.error) return `<div class="callout bad" style="margin-top:18px">${esc(A.error)}</div>`;
    const t = A.stats, maxO = Math.max(1, ...t.weeks.map((w) => w.orders));
    const tile = (n, label) => `<div class="stat"><b>${n}</b><span>${label}</span></div>`;
    const open = A.reports.filter((x) => x.status === "open");
    const wkLabel = (d) => new Date(d + "T12:00:00").toLocaleDateString([], { month: "short", day: "numeric" });
    return `
      <h2>How it's going</h2>
      <div class="stat-row admin-tiles">
        ${tile(t.runs_delivered, "runs delivered")}${tile(t.orders_delivered, "orders delivered")}${tile(t.riders_served, "riders served")}
        ${tile(t.drivers, "drivers who delivered")}${tile(money(t.fees_total), "paid to drivers")}${tile(t.signups, "people signed up")}
        ${tile(t.runs_active, "runs in progress")}${tile(t.runs_cancelled, "runs cancelled")}${tile(`${t.got_it}<small> / ${t.problems}</small>`, "got it / not received")}
      </div>
      <h2>By week</h2>
      <div class="card table-wrap"><table class="weeks">
        <thead><tr><th>Week of</th><th>Runs</th><th>Orders</th><th></th><th>Paid to drivers</th><th>Sign-ups</th></tr></thead>
        <tbody>${[...t.weeks].reverse().map((w) => `<tr><td>${esc(wkLabel(w.week))}</td><td>${w.runs}</td><td>${w.orders}</td>
          <td class="barcell">${w.orders ? `<span class="minibar" style="width:${Math.round((w.orders / maxO) * 100)}%"></span>` : ""}</td><td>${money(w.fees)}</td><td>${w.signups}</td></tr>`).join("")}</tbody>
      </table></div>
      <div class="grid2 admin-tops">
        <div class="card"><b>Top towns</b>${t.towns.length ? `<ol class="toplist">${t.towns.map((x) => `<li><span>${esc(x.name)}</span><b>${x.n}</b></li>`).join("")}</ol>` : `<p class="meta">No delivered runs yet.</p>`}</div>
        <div class="card"><b>Top stores</b>${t.stores.length ? `<ol class="toplist">${t.stores.map((x) => `<li><span>${esc(x.name)}</span><b>${x.n}</b></li>`).join("")}</ol>` : `<p class="meta">No delivered orders yet.</p>`}</div>
      </div>

      <h2>Reports <span class="count">${open.length} open</span></h2>
      ${A.reports.length ? A.reports.map((x) => `<div class="card report ${x.status}">
        <div class="statusline" style="margin-top:0"><span class="pill ${x.kind === "report" ? "open" : "bad"}">${REPORT_KIND[x.kind] || x.kind}</span>
          ${x.status === "resolved" ? `<span class="pill closed">Resolved</span>` : ""}<span class="meta">${esc(fmtTime(x.created_at))}</span></div>
        ${x.body ? `<div class="notes">${esc(x.body)}</div>` : ""}
        <dl class="kv">
          <dt>From</dt><dd>${esc(x.reporter_name || "Someone")} ${x.reporter_email ? `· ${esc(x.reporter_email)}` : ""}</dd>
          ${x.about_id ? `<dt>About</dt><dd>${esc(x.about_name || "Someone")} · ${esc(x.about_email)}${x.about_suspended ? ` <span class="pill bad">Suspended</span>` : ""}</dd>` : ""}
          ${x.run_label ? `<dt>Run</dt><dd>${x.run_id ? `<a href="#run/${esc(x.run_id)}">${esc(x.run_label)}</a>` : esc(x.run_label)}</dd>` : ""}
        </dl>
        <div class="actions">
          <button class="btn ${x.status === "open" ? "" : "ghost"} small" data-act="admin-resolve" data-rid="${x.id}" data-on="${x.status === "open" ? "1" : ""}">${x.status === "open" ? "Mark resolved" : "Reopen"}</button>
          ${x.about_id ? `<button class="btn ${x.about_suspended ? "secondary" : "danger"} small" data-act="admin-suspend" data-user="${esc(x.about_id)}" data-name="${esc(x.about_name)}" data-on="${x.about_suspended ? "" : "1"}">${x.about_suspended ? "Unsuspend" : "Suspend"} ${esc(first({ full_name: x.about_name }))}</button>` : ""}
          ${x.reporter_email ? `<a class="btn ghost small" href="mailto:${esc(x.reporter_email)}">Email reporter</a>` : ""}
        </div></div>`).join("") : `<div class="empty">No reports. 🎉</div>`}

      <h2>People</h2>
      <form data-form="admin-search" class="want-form"><input name="q" type="search" placeholder="Search name or email" value="${esc(A.q)}"><button class="btn small" type="submit">Search</button></form>
      <div class="card people">${A.users.map((u) => `<div class="person">
        <div class="grow"><b>${esc(u.full_name || "(no name yet)")}</b>${u.suspended ? ` <span class="pill bad">Suspended</span>` : ""}
          <div class="meta">${esc(u.email)} · drove ${u.runs_driven} · ordered ${u.orders}${u.problems ? ` · <span class="bad">${u.problems} not received</span>` : ""}${u.unpaid ? ` · <span class="bad">${u.unpaid} unpaid</span>` : ""}</div></div>
        ${u.id === S.user.id ? "" : `<button class="btn ${u.suspended ? "secondary" : "ghost"} small" data-act="admin-suspend" data-user="${esc(u.id)}" data-name="${esc(u.full_name || u.email)}" data-on="${u.suspended ? "" : "1"}">${u.suspended ? "Unsuspend" : "Suspend"}</button>`}
      </div>`).join("") || `<p class="meta">Nobody matches.</p>`}</div>
      <p class="meta" style="margin-top:10px">Suspended people can still sign in and see their runs, but can't post, join, drive or make offers.</p>`;
  }

  // ================================================================ modals
  const F = { map: null, layer: null, results: [], abort: null, timer: null, form: null, run: null, chat: null };

  function closeModal() {
    if (F.map) { F.map.remove(); F.map = null; F.layer = null; }
    if (F.abort) F.abort.abort();
    $modal.innerHTML = ""; F.form = null; F.run = null; F.chat = null;
    if (S.user && S.loaded && S.view !== "profile") render(); // clear unread badges
  }
  function sheet(title, lede, body) {
    $modal.innerHTML = `<div class="overlay" data-act="close-modal"><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="mt">
      <h3 id="mt">${title}</h3>${lede ? `<p class="lede">${lede}</p>` : ""}${body}</div></div>`;
  }
  const destOptions = (list, selected, placeholder) =>
    (placeholder ? `<option value="" disabled ${selected ? "" : "selected"}>${placeholder}</option>` : "") +
    list.map((d) => `<option ${d.name === selected ? "selected" : ""}>${esc(d.name)}</option>`).join("");

  // Store picker: popular dropdown, search, or manual name + address. Reads the town from #town.
  function placePicker(enabled) {
    return `
      <input type="hidden" name="store" id="f-store"><input type="hidden" name="place_address" id="f-address">
      <input type="hidden" name="place_lat" id="f-lat"><input type="hidden" name="place_lon" id="f-lon">
      <div id="place-picked" class="picked" hidden>
        <div class="grow"><b id="picked-name"></b><div class="meta" id="picked-addr"></div></div>
        <button type="button" class="btn ghost" data-act="place-change">Change</button>
      </div>
      <div id="place-search">
        <select id="popular" ${enabled ? "" : "disabled"}></select>
        <div class="or">or search for anything else</div>
        <input id="place-q" type="search" placeholder="${enabled ? "Search e.g. Target, CVS, Panera" : "Choose a town first"}" ${enabled ? "" : "disabled"} enterkeyhint="search">
        <div id="place-results" class="results"></div>
        <button type="button" class="linkbtn" data-act="manual-open">Can't find it? Enter the name and address yourself</button>
        <div id="manual" class="manual" hidden>
          <input id="m-name" type="text" maxlength="80" placeholder="Store or restaurant name (e.g. Chipotle)">
          <input id="m-addr" type="text" maxlength="200" placeholder="Street address (e.g. 106 Northside Dr)">
          <button type="button" class="btn secondary" data-act="manual-use">Use this place</button>
        </div>
      </div>
      <div id="place-map" class="map"></div>`;
  }
  const popularFor = (town) => ((window.POPULAR_PLACES || {})[town] || []);
  function popularOptions(town) {
    if (!town) return `<option value="">Popular spots (choose a town first)</option>`;
    const list = popularFor(town);
    if (!list.length) return `<option value="">No popular spots saved for ${esc(short(town))}. Search below.</option>`;
    const group = (cat, label) => {
      const items = list.map((p, i) => [p, i]).filter(([p]) => p.c === cat);
      return items.length ? `<optgroup label="${label}">${items.map(([p, i]) => `<option value="${i}">${esc(p.n)}</option>`).join("")}</optgroup>` : "";
    };
    return `<option value="">Popular in ${esc(short(town))}… (${list.length})</option>` +
      group("food", "Restaurants & cafes") + group("store", "Stores") + group("local", "Local spots");
  }
  const $m = (sel) => $modal.querySelector(sel);
  function currentTown() { const el = $m("#town"); return el ? destByName(el.value) : null; }

  function initPicker() {
    const town = currentTown();
    $m("#popular").innerHTML = popularOptions(town ? town.name : "");
    if (!window.L) { $m("#place-map").remove(); return; }
    const c = town || cfg.HOME;
    F.map = L.map("place-map", { scrollWheelZoom: false }).setView([c.lat, c.lon], town ? 12 : 10);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(F.map);
    F.layer = L.layerGroup().addTo(F.map);
    setTimeout(() => F.map && F.map.invalidateSize(), 250);
  }
  function onTownChange() {
    const town = currentTown();
    if ($m("#place-q")) {
      const q = $m("#place-q"), pop = $m("#popular");
      q.disabled = pop.disabled = !town; q.placeholder = "Search e.g. Target, CVS, Panera";
      pop.innerHTML = popularOptions(town ? town.name : "");
      clearPlace();
      if (F.map && town) { F.map.invalidateSize(); F.map.setView([town.lat, town.lon], 12); }
    }
    updatePrice();
  }
  function searchPlaces() {
    const q = $m("#place-q").value.trim(), box = $m("#place-results"), town = currentTown();
    if (F.abort) F.abort.abort();
    if (!q || !town) { box.innerHTML = ""; if (F.layer) F.layer.clearLayers(); return; }
    box.innerHTML = `<div class="result muted">Searching ${esc(short(town.name))}…</div>`;
    F.abort = new AbortController();
    window.PLACES.search(q, town, F.abort.signal).then((results) => {
      F.results = results;
      box.innerHTML = results.length ? results.map((r, i) => `<button type="button" class="result" data-act="place-pick" data-i="${i}">
          <b>${esc(r.name)}</b><span class="meta">${esc([r.address, r.kind].filter(Boolean).join(" · "))}</span></button>`).join("")
        : `<div class="result muted">Nothing found near ${esc(short(town.name))}. Try the popular list or enter it yourself below.</div>`;
      if (F.layer) {
        F.layer.clearLayers();
        results.forEach((r) => L.marker([r.lat, r.lon], { title: r.name }).on("click", () => pickPlace(r)).addTo(F.layer));
        if (results.length) F.map.fitBounds(results.map((r) => [r.lat, r.lon]), { padding: [30, 30], maxZoom: 14 });
      }
    }).catch((e) => { if (e.name !== "AbortError") box.innerHTML = `<div class="result muted">${esc(e.message)}</div>`; });
  }
  function pickPlace(r) {
    $m("#f-store").value = r.name; $m("#f-address").value = r.address || "";
    $m("#f-lat").value = r.lat ?? ""; $m("#f-lon").value = r.lon ?? "";
    $m("#picked-name").textContent = r.name;
    $m("#picked-addr").textContent = r.address || "No address. Add details in the notes.";
    $m("#place-picked").hidden = false; $m("#place-search").hidden = true;
    if (F.layer) {
      F.layer.clearLayers();
      if (r.lat != null && r.lat !== "") { L.marker([r.lat, r.lon]).addTo(F.layer); F.map.setView([r.lat, r.lon], 15); }
    }
  }
  function clearPlace() {
    ["#f-store", "#f-address", "#f-lat", "#f-lon"].forEach((id) => ($m(id).value = ""));
    $m("#place-picked").hidden = true; $m("#place-search").hidden = false;
    $m("#place-results").innerHTML = "";
    if (F.layer) F.layer.clearLayers();
  }

  // Drop-off: meet at Paresky, or the dorm (+$1) when this run's driver offers it.
  function dropFields(r) {
    const p = S.profile;
    if (!r || !r.door_ok) return `<div class="field"><label>Drop-off</label>
      <div class="drop-fixed">Meet your driver at <b>${esc(cfg.MEET_SPOT)}</b>.</div>
      <div class="hint">${r ? "This driver meets everyone there." : `If your driver offers dorm drop-off (+${money(cfg.DOOR_FEE)}), you can switch to it later.`}</div>
      <input type="hidden" name="door" value=""></div>`;
    return `<div class="field"><label>Drop-off</label>
      <div class="seg drop">
        <label><input type="radio" name="door" value="" checked><span><b>Meet at ${esc(cfg.MEET_SPOT)}</b><small>No extra cost</small></span></label>
        <label><input type="radio" name="door" value="1"><span><b>My dorm</b><small>+${money(doorFee(r))}, paid to the driver</small></span></label>
      </div>
      <input id="dropoff" name="dropoff" type="text" maxlength="120" value="${esc(p.dorm)}" placeholder="Your dorm (e.g. Sage Hall)" hidden></div>`;
  }

  // Order fields shared by "start a run" and "join a run".
  function orderFields(storeLabel, r) {
    const p = S.profile;
    return `
      <div class="field"><label>${storeLabel}</label>${placePicker(!!currentTownName())}</div>
      <div class="field"><label for="name_on_order">Name on the order</label>
        <input id="name_on_order" name="name_on_order" type="text" required maxlength="80" value="${esc(p.full_name)}"></div>
      ${dropFields(r)}
      <div class="field"><label class="check"><input type="checkbox" name="prepaid" checked>
        <span>I'll pay for my order online <span class="hint" style="display:block">Uncheck if the driver should pay at pickup and you'll pay them back.</span></span></label></div>`;
  }
  let pendingTown = "";
  const currentTownName = () => pendingTown;

  function openStartRun() {
    F.form = "start"; pendingTown = "";
    const pick = now() + 3 * 3600e3;
    sheet("Start a run", "Pick where you want food from. Friends (or anyone) can join, and the fee drops for everyone as they do.", `
      <form data-form="start" autocomplete="off">
        <div class="seg">
          <label><input type="radio" name="kind" value="group" checked><span><b>Group run</b><small>Split the trip with others</small></span></label>
          <label><input type="radio" name="kind" value="solo"><span><b>Just me</b><small>Pay the whole trip, go sooner</small></span></label>
        </div>
        <div class="field"><label for="town">Which town?</label>
          <select id="town" name="town" required>${destOptions(requestDests, "", "Choose a town…")}</select>
          <div class="hint">Albany and farther towns only happen when a driver posts a run there.</div></div>
        ${orderFields("Which store or restaurant?")}
        <div class="grid2">
          <div class="field"><label for="pickup_at">Pickup time</label>
            <input id="pickup_at" name="pickup_at" type="datetime-local" required value="${localInput(pick)}"></div>
          <div class="field" id="cutoff-wrap"><label for="cutoff_at">Others can join until</label>
            <input id="cutoff_at" name="cutoff_at" type="datetime-local" required value="${localInput(pick - cfg.DEFAULT_CUTOFF_MIN * 60e3)}"></div>
        </div>
        <div class="field" id="solo-wrap" hidden><label for="solo_price">Your offer for the whole trip ($)</label>
          <input id="solo_price" name="solo_price" type="number" min="1" max="200" step="0.25">
          <div class="hint">Drivers can accept or counter-offer.</div></div>
        <div id="price-box" class="pricebox"></div>
        <div class="field"><label for="notes">Notes <span class="hint" style="display:inline">(optional)</span></label>
          <textarea id="notes" name="notes" maxlength="500" placeholder="e.g. Order is under Bob E."></textarea></div>
        <div class="foot"><button type="button" class="btn ghost" data-act="close-modal">Cancel</button><button class="btn" type="submit">Start run</button></div>
      </form>`);
    initPicker(); updatePrice(); $m("#town").focus();
  }

  function openJoinRun(r) {
    F.form = "join"; F.run = r; pendingTown = r.town;
    sheet(`Join ${runTitle(r)}`, `Pickup ${esc(fmtTime(r.pickup_at))}. Join by ${esc(fmtTime(r.cutoff_at))}. Order from ${r.store ? esc(r.store) + " or anywhere" : "anywhere"} in ${esc(short(r.town))}.`, `
      <form data-form="join" autocomplete="off">
        <input type="hidden" id="town" value="${esc(r.town)}">
        ${orderFields(`Where in ${esc(short(r.town))}?`, r)}
        <div id="price-box" class="pricebox"></div>
        <div class="field"><label for="notes">Notes for the driver <span class="hint" style="display:inline">(optional)</span></label>
          <textarea id="notes" name="notes" maxlength="500"></textarea></div>
        <div class="foot"><button type="button" class="btn ghost" data-act="close-modal">Cancel</button><button class="btn" type="submit">Join run</button></div>
      </form>`);
    initPicker();
    if (r.store) pickPlace({ name: r.store, address: r.store_address, lat: null, lon: null });
    updatePrice();
  }

  function openPostRun(town) {
    F.form = "post"; pendingTown = "";
    const pick = now() + 2 * 3600e3;
    sheet("Post a run", "Say where you're going. People join until your cutoff and split the trip cost.", `
      <form data-form="post">
        <div class="field"><label for="town">Going to</label><select id="town" name="town" required>${destOptions(DESTS, town || DESTS[0].name)}</select></div>
        <div class="grid2">
          <div class="field"><label for="pickup_at">Picking up around</label><input id="pickup_at" name="pickup_at" type="datetime-local" required value="${localInput(pick)}"></div>
          <div class="field"><label for="cutoff_at">Orders due by</label><input id="cutoff_at" name="cutoff_at" type="datetime-local" required value="${localInput(pick - cfg.DEFAULT_CUTOFF_MIN * 60e3)}"></div>
        </div>
        <div class="grid2">
          <div class="field"><label for="returns_at">Back on campus around</label><input id="returns_at" name="returns_at" type="datetime-local" required value="${localInput(pick + 60 * 60e3)}"></div>
          <div class="field"><label for="max_orders">Max orders <span class="hint" style="display:inline">(optional)</span></label><input id="max_orders" name="max_orders" type="number" min="1" max="20" placeholder="No limit"></div>
        </div>
        <div class="field"><label class="check"><input type="checkbox" name="door_ok">
          <span>Also drop off at dorms <span class="hint" style="display:block">Everyone meets you at ${esc(cfg.MEET_SPOT)} by default. Riders who pick their dorm pay you ${money(cfg.DOOR_FEE)} extra each. You can change this until the cutoff.</span></span></label></div>
        <div class="field" id="price-wrap" hidden><label for="trip_price">Your price for the whole trip ($)</label>
          <input id="trip_price" name="trip_price" type="number" min="1" max="200" step="0.5"><div class="hint" id="price-hint"></div></div>
        <div id="price-box" class="pricebox"></div>
        <div class="field"><label for="tnotes">Notes <span class="hint" style="display:inline">(optional)</span></label>
          <textarea id="tnotes" name="notes" maxlength="500" placeholder="e.g. Going to Target, happy to hit Chipotle or Panera too."></textarea></div>
        <div class="foot"><button type="button" class="btn ghost" data-act="close-modal">Cancel</button><button class="btn" type="submit">Post run</button></div>
      </form>`);
    updatePrice();
  }

  // Live pricing preview for whichever form is open.
  function updatePrice() {
    const box = $m("#price-box"); if (!box) return;
    if (F.form === "join") {
      const r = F.run, n = r.order_count + 1;
      const door = $m("input[name=door]:checked"), dx = door && door.value ? doorFee(r) : 0;
      box.innerHTML = `You'll pay about <b>${money(feeWith(r, n) + dx)}</b> delivery${dx ? ` (including ${money(dx)} for dorm drop-off)` : ""}${n < r.min_orders ? ` once ${r.min_orders - n} more ${r.min_orders - n === 1 ? "joins" : "join"} (it needs ${r.min_orders})` : ""}. It drops as more people join. Final fee is set at ${esc(fmtTime(r.cutoff_at))}.<div class="meta">${ladder(r.trip_cost, r.cap, r.floor_fee)}</div>`;
      return;
    }
    const d = currentTown();
    if (F.form === "start") {
      const solo = $m("input[name=kind]:checked").value === "solo";
      $m("#cutoff-wrap").hidden = solo; $m("#solo-wrap").hidden = !solo;
      $m("#cutoff_at").required = !solo; $m("#solo_price").required = solo;
      if (!d) { box.innerHTML = "Choose a town to see the price."; return; }
      if (solo) {
        const sp = $m("#solo_price"); if (!sp.dataset.touched) sp.value = d.tripCost;
        box.innerHTML = `A ${esc(short(d.name))} trip normally costs <b>${money(d.tripCost)}</b> in total. Paying it all yourself means you don't wait for others to join. Drivers can accept or counter-offer.`;
      } else {
        box.innerHTML = `${esc(short(d.name))} trip: <b>${money(d.tripCost)}</b>, split between everyone. It needs <b>${minOrders(d.tripCost, d.cap)} people</b> by the cutoff.<div class="meta">${ladder(d.tripCost, d.cap, cfg.FLOOR_FEE)}</div>`;
      }
      return;
    }
    if (F.form === "post") {
      const wrap = $m("#price-wrap"), tp = $m("#trip_price");
      wrap.hidden = !d.driverOnly; tp.required = !!d.driverOnly;
      if (d.driverOnly) {
        if (!tp.dataset.touched || tp.dataset.town !== d.name) { tp.value = suggestedPrice(d); tp.dataset.town = d.name; delete tp.dataset.touched; }
        $m("#price-hint").textContent = `Suggested ${money(d.priceRange[0])} to ${money(d.priceRange[1])} for ${short(d.name)}.`;
      }
      const cost = d.driverOnly ? Number(tp.value) || suggestedPrice(d) : d.tripCost;
      box.innerHTML = `Trip cost <b>${money(cost)}</b>, split between everyone who joins. It goes once <b>${minOrders(cost, d.cap)} people</b> order, and you earn more if more join.<div class="meta">${ladder(cost, d.cap, cfg.FLOOR_FEE)}</div>`;
    }
  }

  $modal.addEventListener("input", (e) => {
    if (e.target.id === "place-q") { clearTimeout(F.timer); F.timer = setTimeout(searchPlaces, 300); }
    if (e.target.id === "solo_price" || e.target.id === "trip_price") { e.target.dataset.touched = "1"; updatePrice(); }
  });
  $modal.addEventListener("change", (e) => {
    if (e.target.id === "town") { pendingTown = e.target.value; onTownChange(); }
    if (e.target.name === "kind") updatePrice();
    if (e.target.name === "door") {
      const inp = $m("#dropoff"); if (inp) { inp.hidden = !e.target.value; inp.required = !!e.target.value; if (e.target.value) inp.focus(); }
      updatePrice();
    }
    if (e.target.id === "popular" && e.target.value !== "") {
      const t = currentTown(); const p = popularFor(t ? t.name : "")[Number(e.target.value)];
      e.target.value = "";
      if (p) pickPlace({ name: p.n, address: p.a || "", lat: p.lat, lon: p.lon });
    }
  });
  $modal.addEventListener("keydown", (e) => {
    if (e.target.id === "place-q" && e.key === "Enter") { e.preventDefault(); clearTimeout(F.timer); searchPlaces(); }
  });

  function orderFromForm(f) {
    const storeName = (f.store || ($m("#place-q") || {}).value || "").trim();
    if (!storeName) throw new Error("Pick a store or restaurant (or enter it yourself).");
    const lat = parseFloat(f.place_lat), lon = parseFloat(f.place_lon);
    return {
      store: storeName, place_address: (f.place_address || "").trim(),
      place_lat: isFinite(lat) ? lat : null, place_lon: isFinite(lon) ? lon : null,
      items: (f.items || "").trim(), name_on_order: f.name_on_order.trim(),
      door: !!f.door, dropoff: f.door ? (f.dropoff || "").trim() : cfg.MEET_SPOT,
      prepaid: !!f.prepaid, notes: (f.notes || "").trim(),
    };
  }
  async function share(r) {
    const url = runLink(r.id);
    const text = `Join my ${cfg.APP_NAME} run: ${r.store || short(r.town)}, pickup ${fmtTime(r.pickup_at)}. The more people join, the cheaper it gets.`;
    try {
      if (navigator.share) { await navigator.share({ title: cfg.APP_NAME, text, url }); return; }
      await navigator.clipboard.writeText(url); toast("Link copied. Send it to friends!");
    } catch (e) { if (e.name !== "AbortError") promptBox("Copy this link:", url); }
  }

  // ================================================================ events
  document.addEventListener("click", async (e) => {
    const el = e.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act;
    if (act === "close-modal") { if (e.target === el) closeModal(); return; }
    e.preventDefault();
    const r = el.dataset.id && S.runs.find((x) => x.id === el.dataset.id);
    const o = el.dataset.order && S.orders.find((x) => x.id === el.dataset.order);
    switch (act) {
      case "tab": S.tab = el.dataset.tab; store.set("tab", S.tab); if (location.hash) location.hash = ""; else { S.view = "home"; render(); } window.scrollTo(0, 0); break;
      case "back": location.hash = ""; break;
      case "profile": S.view = "profile"; render(); break;
      case "home": S.view = "home"; route(); break;
      case "skip-install": store.set("skip_install", "1"); render(); break;
      case "login-back": S.login = { step: "email", email: S.login.email, error: "" }; render(); break;
      case "signout": if (S.push === "on" && !api.demo) await PUSH.unsubscribe().catch(() => {}); await api.signOut(); break;
      case "push-guide": openPushGuide(); break;
      case "chat": { const r = S.runs.find((x) => x.id === el.dataset.id); if (r) openChat(r); break; }
      case "push-on-guided":
        el.disabled = true;
        try {
          await PUSH.enable();
          if (S.push === "on") {
            if (!S.profile.notify_push) { await api.saveProfile(S.user.id, { ...S.profile, notify_push: true }); S.profile.notify_push = true; }
            closeModal(); render();
            if (api.demo) PUSH.show([{ user_id: S.user.id, title: "Notifications are on", body: "This is how you'll hear about your runs on Eph Dash.", url: "" }]);
            else await api.rpc("send_test_push").catch(() => {});
          } else openPushGuide();
        } catch (err) { toast(err.message || "Couldn't turn on notifications", true); openPushGuide(); }
        break;
      case "push-dismiss": store.set("push_dismissed", "1"); render(); break;
      case "push-test":
        try {
          if (api.demo) {
            if (S.profile.notify_push) PUSH.show([{ user_id: S.user.id, title: "Notifications are on", body: "This is how you'll hear about your runs on Eph Dash.", url: "" }]);
            if (S.profile.notify_email) toast(`Demo mode: an email would go to ${S.profile.email}`);
          } else { await api.rpc("send_test_push"); toast("Test sent. It should arrive in a few seconds."); }
        } catch (err) { toast(err.message, true); }
        break;
      case "reset-demo": if (await confirmBox("Erase all demo data?")) api.resetDemo(); break;
      case "start-run": openStartRun(); break;
      case "post-for":
        if (!S.profile.venmo && !await confirmBox("You haven't added a Venmo username, so people won't have an easy way to pay you. Post anyway?")) return;
        openPostRun(el.dataset.town); break;
      case "unwant": await call("set_want", { p_town: el.dataset.town, p_slot: el.dataset.slot, p_on: false }); break;
      case "boost": {
        const o = S.orders.find((x) => x.id === el.dataset.order); if (!o) break;
        const amt = await askMoney("Add a boost to make this run worth a driver's trip. It goes to whoever drives, on top of your fee. Enter 0 to remove it. ($0 to $10)", Number(o.boost) || 2);
        if (amt === null) break;
        await call("set_boost", { p_order: o.id, p_amount: amt }, amt ? `Boost set to ${money(amt)}` : "Boost removed");
        break;
      }
      case "post-run":
        if (!S.profile.venmo && !await confirmBox("You haven't added a Venmo username, so people won't have an easy way to pay you. Post anyway?")) return;
        openPostRun(); break;
      case "join": if (r) openJoinRun(r); break;
      case "share": if (r) share(r); break;
      case "place-pick": pickPlace(F.results[Number(el.dataset.i)]); break;
      case "place-change": clearPlace(); $m("#popular").focus(); break;
      case "manual-open": $m("#manual").hidden = false; el.hidden = true; $m("#m-name").value = $m("#place-q").value; $m("#m-name").focus(); break;
      case "manual-use": {
        const name = $m("#m-name").value.trim(), addr = $m("#m-addr").value.trim();
        if (!name) { toast("Enter the store or restaurant name", true); return; }
        el.disabled = true;
        const town = currentTown();
        const pt = addr && town ? await window.PLACES.geocode(addr, town) : null;
        el.disabled = false;
        pickPlace({ name, address: addr ? `${addr}${/,/.test(addr) ? "" : ", " + short(town.name)}` : "", lat: pt ? pt.lat : null, lon: pt ? pt.lon : null });
        if (addr && !pt) toast("Couldn't find that address on the map, but it's saved for your driver.");
        break;
      }
      case "leave":
        if (!await confirmBox(o && S.runs.find((x) => x.id === o.run_id).kind === "solo" ? "Cancel this request?" : "Leave this run? The fee for everyone else may go up.")) return;
        el.disabled = true; await call("leave_order", { p_order: o.id }, "Done"); break;
      case "claim": {
        if (!S.profile.venmo && !await confirmBox("Add a Venmo username in your profile so people can pay you. Continue anyway?")) return;
        if (r.kind === "solo" && !await confirmBox(`Drive ${first(r.creator)}'s whole trip to ${short(r.town)} for ${money(r.trip_cost)}?`)) return;
        el.disabled = true;
        await call("claim_run", { p_run: r.id }, r.kind === "solo" ? "Accepted! They've been told to place their order." : "It's your run! People can keep joining until the cutoff.");
        break;
      }
      case "run": {
        const d = el.dataset.do; let amount = null;
        if (d === "set_capacity") {
          const v = await promptBox(`Max orders for this run (at least ${Math.max(1, r.order_count)}). Leave blank for no limit.`, r.max_orders ?? "");
          if (v === null) return;
          amount = v.trim() === "" ? null : parseInt(v, 10);
          if (amount !== null && !isFinite(amount)) { toast("Enter a number", true); return; }
        }
        if (d === "set_price") { amount = await askMoney("Your new offer for the whole trip ($):", r.trip_cost); if (amount === null) return; }
        if (d === "release" && !await confirmBox("Drop this run? It goes back to the list for other drivers.")) return;
        if (d === "cancel" && !await confirmBox(r.status === "locked" ? "Cancel a locked-in run? People may already have ordered. Email them!" : "Cancel this run for everyone on it?")) return;
        el.disabled = true;
        const msg = { set_capacity: "Max orders updated", set_price: "Price updated", release: "Run dropped", cancel: "Run cancelled", picked_up: "Marked picked up", delivered: "Delivered! 🎉",
          door_on: `Riders can now pick dorm drop-off (+${money(doorFee(r))} each)`, door_off: `Everyone meets you at ${cfg.MEET_SPOT}` }[d];
        await call("run_action", { p_run: r.id, p_action: d, p_amount: amount }, msg);
        break;
      }
      case "pay": {
        const st = el.dataset.state, who = first(o.rider);
        if (st === "unpaid" && !await confirmBox(`Mark ${who} as not paid? They'll be told, they can't join new runs until you tap Got it, and the Eph Dash team gets a report.`)) return;
        el.disabled = true;
        await call("set_payment", { p_order: o.id, p_state: st }, { paid: `Marked ${who} as paid`, unpaid: `Marked ${who} as not paid`, unknown: "Undone" }[st]);
        break;
      }
      case "received": {
        const yes = !!el.dataset.yes; let note = "";
        if (!yes) { note = await promptBox("Sorry! What happened? (Optional. Only the Eph Dash team sees this.)", ""); if (note === null) return; }
        el.disabled = true;
        await call("confirm_received", { p_order: o.id, p_got: yes, p_note: note }, yes ? "Thanks for confirming!" : "Thanks. We'll look into it.");
        break;
      }
      case "change-drop": {
        const rr = S.runs.find((x) => x.id === o.run_id);
        if (o.door) { if (!await confirmBox(`Meet your driver at ${cfg.MEET_SPOT} instead?`)) return; await call("set_dropoff", { p_order: o.id, p_door: false, p_spot: "" }, `Drop-off: ${cfg.MEET_SPOT}`); }
        else {
          const spot = await promptBox(`Your dorm for drop-off. Adds ${money(doorFee(rr))} for the driver.`, o.dropoff !== cfg.MEET_SPOT ? o.dropoff : S.profile.dorm || "");
          if (spot === null) return;
          await call("set_dropoff", { p_order: o.id, p_door: true, p_spot: spot }, "Dorm drop-off set");
        }
        break;
      }
      case "report": if (r) openReport(r); break;
      case "admin": location.hash = "#admin"; break;
      case "admin-resolve": el.disabled = true; try { await api.rpc("admin_resolve_report", { p_id: Number(el.dataset.rid), p_resolved: !!el.dataset.on }); } catch (err) { toast(err.message, true); } await loadAdmin(); break;
      case "admin-suspend": {
        const on = !!el.dataset.on;
        if (on && !await confirmBox(`Suspend ${el.dataset.name}? They won't be able to post, join, drive or make offers until you unsuspend them.`)) return;
        el.disabled = true;
        try { await api.rpc("admin_set_suspended", { p_user: el.dataset.user, p_on: on }); toast(on ? "Suspended" : "Unsuspended"); } catch (err) { toast(err.message, true); }
        await loadAdmin(); break;
      }
      case "food-cost": {
        const amt = await askMoney("What was the food total on the receipt? They'll pay you this plus the delivery fee.", o.food_cost ?? "");
        if (amt === null) return;
        await call("set_food_cost", { p_order: o.id, p_amount: amt }, "Saved"); break;
      }
      case "offer": {
        const mine = S.offers.find((f) => f.run_id === r.id && f.driver_id === S.user.id && f.status === "pending");
        const amt = await askMoney(`${first(r.creator)} is offering ${money(r.trip_cost)} for the whole trip. What would you do it for?`, mine ? mine.amount : Number(r.trip_cost) + 3);
        if (amt === null) return;
        el.disabled = true; await call("make_offer", { p_run: r.id, p_amount: amt }, `Offer sent: ${money(amt)}`); break;
      }
      case "offer-resp": {
        const d = el.dataset.do; el.disabled = true;
        await call("respond_offer", { p_offer: el.dataset.offer, p_response: d }, { accept: "Offer accepted. Your driver is set!", decline: "Offer declined", withdraw: "Offer withdrawn" }[d]);
        break;
      }
      case "demo-cutoff": toast("Demo: cutoff passed"); await api.skipToCutoff(r.id); await refresh(); break;
    }
  });

  document.addEventListener("submit", async (e) => {
    const form = e.target.closest("[data-form]");
    if (!form) return;
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const btn = form.querySelector("button[type=submit]");
    const kind = form.dataset.form;
    if (btn) btn.disabled = true;
    try {
      if (kind === "want") {
        await api.rpc("set_want", { p_town: f.town, p_slot: f.slot, p_on: true });
        toast(`Drivers will see you'd go. We'll tell you if someone posts a ${short(f.town)} run.`);
        await refresh();
        return;
      }
      if (kind === "report") {
        const r = F.run;
        await api.rpc("file_report", { p_run: r.id, p_about: f.about || null, p_body: f.body });
        closeModal(); toast("Report sent. Thanks for telling us."); return;
      }
      if (kind === "admin-search") { S.admin.q = (f.q || "").trim(); await loadAdmin(); return; }
      if (kind === "chat") {
        const body = (f.body || "").trim(); if (!body) return;
        const runId = F.chat;
        await api.rpc("send_message", { p_run: runId, p_body: body });
        form.reset(); form.querySelector("textarea").focus();
        await refresh();
        return;
      }
      if (kind === "email") {
        const email = f.email.trim().toLowerCase();
        S.login.email = email;
        if (!email.endsWith("@" + cfg.ALLOWED_DOMAIN)) throw new Error(`Eph Dash is only for Williams students. Use your @${cfg.ALLOWED_DOMAIN} email.`);
        await api.sendCode(email);
        S.login = { step: "code", email, error: "" }; render();
      } else if (kind === "code") {
        await api.verifyCode(S.login.email, f.code.replace(/\s/g, ""));
      } else if (kind === "profile") {
        const p = { full_name: f.full_name.trim(), dorm: f.dorm.trim(), venmo: f.venmo.trim().replace(/^@/, ""),
          notify_email: !!f.notify_email, notify_push: !!f.notify_push, onboarded: true };
        const wasPush = S.profile.notify_push;
        await api.saveProfile(S.user.id, p);
        Object.assign(S.profile, p);
        if (!p.notify_push && wasPush && S.push === "on") await PUSH.unsubscribe().catch(() => {});
        S.view = "home"; toast("Profile saved"); route(); refresh();
        // Chose push but this device isn't set up yet: walk them through it.
        if (p.notify_push && S.push !== "on") openPushGuide();
      } else if (kind === "start") {
        const d = destByName(f.town); if (!d) throw new Error("Choose a town.");
        const order = orderFromForm(f);
        const solo = f.kind === "solo";
        const pickup = new Date(f.pickup_at);
        const p = {
          kind: f.kind, town: d.name, store: order.store, store_address: order.place_address,
          pickup_at: pickup.toISOString(), cutoff_at: solo ? null : new Date(f.cutoff_at).toISOString(),
          trip_cost: solo ? Number(f.solo_price) : d.tripCost, cap: solo ? Number(f.solo_price) : d.cap,
          floor_fee: cfg.FLOOR_FEE, notes: (f.notes || "").trim(), order,
        };
        const id = await api.rpc("create_run", { p });
        closeModal(); toast(solo ? "Request posted. Drivers can accept or counter." : "Run started! Share the link so friends can join.");
        await refresh(); location.hash = "#run/" + id;
      } else if (kind === "join") {
        const r = F.run;
        await api.rpc("join_run", { p_run: r.id, o: orderFromForm(f) });
        closeModal(); toast("You're on the run!"); await refresh(); location.hash = "#run/" + r.id;
      } else if (kind === "post") {
        const d = destByName(f.town);
        const cost = d.driverOnly ? Number(f.trip_price) : d.tripCost;
        if (!(cost >= 1 && cost <= 200)) throw new Error("Enter a trip price between $1 and $200.");
        const pickup = new Date(f.pickup_at), ret = new Date(f.returns_at);
        if (!(ret > pickup)) throw new Error("Your return time should be after pickup.");
        const p = {
          kind: "group", as_driver: true, town: d.name, pickup_at: pickup.toISOString(), cutoff_at: new Date(f.cutoff_at).toISOString(),
          returns_at: ret.toISOString(), trip_cost: cost, cap: d.cap, floor_fee: cfg.FLOOR_FEE,
          max_orders: f.max_orders ? Number(f.max_orders) : null, notes: (f.notes || "").trim(), door_ok: !!f.door_ok,
        };
        const id = await api.rpc("create_run", { p });
        closeModal(); S.tab = "drive"; store.set("tab", "drive"); toast("Run posted! Share the link to fill it faster.");
        await refresh(); location.hash = "#run/" + id;
      }
    } catch (err) {
      if (kind === "email" || kind === "code") { S.login.error = err.message; render(); }
      else toast(err.message, true);
    } finally { if (btn && btn.isConnected) btn.disabled = false; }
  });

  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

  // ================================================================ boot
  async function onUser(user) {
    const changed = (user && user.id) !== (S.user && S.user.id);
    S.user = user;
    if (!user) { Object.assign(S, { profile: null, loaded: false, view: "home", login: { step: "email", email: "", error: "" } }); closeModal(); render(); return; }
    if (!changed && S.profile) return;
    S.profile = null; render();
    let back = null; try { back = sessionStorage.getItem("moo_return_hash"); sessionStorage.removeItem("moo_return_hash"); } catch {}
    if (location.search.includes("code=")) history.replaceState(null, "", location.pathname + (back || location.hash));
    else if (back && !location.hash) history.replaceState(null, "", location.pathname + back);
    PUSH.status().then((st) => { S.push = st; });
    try { S.profile = await api.getMyProfile(user.id); } catch (e) { toast(e.message, true); return; }
    route(); refresh();
  }

  S.push = "unsupported";
  PUSH.init();
  if (api.onNotify) api.onNotify((list) => PUSH.show(list));
  api.onAuthChange(onUser);
  api.subscribe(liveUpdate);
  setInterval(() => { if (!document.hidden) refresh(); }, 30e3);
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden) return;
    refresh();
    if (S.user) { const st = await PUSH.status(); if (st !== S.push) { S.push = st; if (S.view !== "profile") render(); } }
  });
  setInterval(() => { if (S.view !== "profile" && S.user && !$modal.innerHTML) render(); }, 60e3);
  api.getUser().then(onUser);
})();
