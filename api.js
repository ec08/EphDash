// Data layer. Two interchangeable backends with the same methods:
//   - supabaseBackend: the real, shared, online database (rules live in supabase/schema.sql)
//   - demoBackend: everything in localStorage, for trying the app with no setup.
//     Its rpc() handlers mirror the SQL functions one-for-one.
(function () {
  const cfg = window.APP_CONFIG;
  const DEMO = [cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY].some((v) => !v || v.startsWith("YOUR_"));
  const PROFILE_COLS = "id,email,full_name,dorm,venmo";
  const HOUR = 3600e3;

  // Same formula as public.run_fee() in schema.sql.
  const runFee = (trip, n, floor) => Math.max(Number(floor), Math.ceil((Number(trip) / Math.max(n, 1)) * 4 - 1e-9) / 4);
  const minOrders = (trip, cap) => Math.max(1, Math.ceil(Number(trip) / Number(cap) - 1e-9));

  function friendly(error) {
    const m = (error && (error.message || error.error_description)) || "Something went wrong";
    if (/rate limit/i.test(m)) return "Too many emails sent. Wait a minute and try again.";
    if (/Database error saving new user|williams/i.test(m)) return `Eph Dash is only for Williams students. Use your @${cfg.ALLOWED_DOMAIN} email.`;
    if (/Token has expired|invalid/i.test(m) && /token|otp/i.test(m)) return "That code is wrong or expired. Request a new one.";
    return m;
  }

  // ------------------------------------------------------------------ Supabase
  function supabaseBackend() {
    const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true },
    });
    const unwrap = ({ data, error }) => { if (error) throw new Error(friendly(error)); return data; };
    const toUser = (u) => (u ? { id: u.id, email: u.email } : null);

    return {
      demo: false,
      async getUser() { const { data } = await sb.auth.getSession(); return toUser(data.session && data.session.user); },
      // Defer: calling Supabase from inside this callback can deadlock the auth lock.
      onAuthChange(cb) { sb.auth.onAuthStateChange((_e, s) => setTimeout(() => cb(toUser(s && s.user)), 0)); },
      // Sign in with a 6-digit code emailed to their Williams address.
      async sendCode(email) { unwrap(await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: true } })); },
      async verifyCode(email, token) { unwrap(await sb.auth.verifyOtp({ email, token, type: "email" })); },
      async signOut() { await sb.auth.signOut(); },
      async getMyProfile(uid) {
        return unwrap(await sb.from("profiles").select("*").eq("id", uid).single());
      },
      async saveProfile(uid, p) {
        unwrap(await sb.from("profiles").update({ full_name: p.full_name, dorm: p.dorm, venmo: p.venmo,
          notify_email: !!p.notify_email, notify_push: !!p.notify_push, onboarded: true }).eq("id", uid));
      },
      async loadAll() {
        await sb.rpc("finalize_runs"); // lock in / cancel anything past its cutoff
        const since = new Date(Date.now() - 7 * 24 * HOUR).toISOString();
        const [runs, orders, offers] = await Promise.all([
          sb.from("runs").select(`*, driver:profiles!runs_driver_id_fkey(${PROFILE_COLS}), creator:profiles!runs_created_by_fkey(${PROFILE_COLS})`)
            .gte("pickup_at", since).order("pickup_at"),
          sb.from("orders").select(`*, rider:profiles!orders_rider_id_fkey(${PROFILE_COLS})`).gte("created_at", since),
          sb.from("offers").select(`*, driver:profiles!offers_driver_id_fkey(${PROFILE_COLS})`).gte("created_at", since),
        ]);
        const messages = unwrap(await sb.from("messages").select("*").gte("created_at", since).order("created_at"));
        const [wants, records] = await Promise.all([sb.rpc("want_board"), sb.rpc("driver_records")]);
        return { runs: unwrap(runs), orders: unwrap(orders), offers: unwrap(offers), messages, wants: unwrap(wants) || [], records: unwrap(records) || [] };
      },
      async rpc(name, args) { return unwrap(await sb.rpc(name, args)); },
      subscribe(cb) {
        const ch = sb.channel("live");
        ["runs", "orders", "offers", "messages"].forEach((t) => ch.on("postgres_changes", { event: "*", schema: "public", table: t }, cb));
        ch.subscribe();
      },
    };
  }

  // ------------------------------------------------------------------ Demo
  function demoBackend() {
    const KEY = "moo_demo_v5";
    const SESSION = "moo_demo_session";
    const authListeners = [], listeners = [], notifyListeners = [];
    let outbox = []; // demo stand-in for public.notifications, flushed after each save
    const short = (t) => String(t || "").split(",")[0];
    const firstName = (db, id) => ((db.profiles.find((p) => p.id === id) || {}).full_name || "Someone").split(" ")[0];
    const money = (n) => "$" + Number(n || 0).toFixed(2);
    function notifyRun(db, r, title, body, alsoDriver = true) {
      const to = new Set(db.orders.filter((o) => o.run_id === r.id && o.status === "active").map((o) => o.rider_id));
      if (alsoDriver && r.driver_id) to.add(r.driver_id);
      to.forEach((u) => outbox.push({ user_id: u, title, body, url: "#run/" + r.id }));
    }
    const uid = () => Math.random().toString(36).slice(2, 10);
    const iso = (ms) => new Date(ms).toISOString();
    // Mirrors want_expiry() in schema.sql (uses this device's time zone).
    function wantExpiry(slot) {
      const d = new Date(); d.setHours(0, 0, 0, 0);
      const dow = d.getDay() || 7; // 1 = Monday ... 7 = Sunday
      d.setDate(d.getDate() + (slot === "tonight" ? 1 : slot === "tomorrow" ? 2 : 8 - dow));
      return d.toISOString();
    }
    const nowIso = () => iso(Date.now());
    const fail = (m) => { throw new Error(m); };
    const delay = () => new Promise((r) => setTimeout(r, 100));
    const dest = (n) => cfg.DESTINATIONS.find((d) => d.name === n);

    function seed() {
      const now = Date.now();
      const at = (h) => { const d = new Date(now + h * HOUR); d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0); return d.toISOString(); };
      const db = {
        profiles: [
          { id: "u_bob", email: "bob@williams.edu", full_name: "Bob Ephman", dorm: "Mission Park", venmo: "bob-eph", notify_email: true, notify_push: false, onboarded: true, is_admin: true },
          { id: "u_john", email: "john@williams.edu", full_name: "John Purple", dorm: "Morgan Hall", venmo: "john-purple", notify_email: true, notify_push: false, onboarded: true },
          { id: "u_ava", email: "ava@williams.edu", full_name: "Ava Gold", dorm: "Sage Hall", venmo: "ava-gold", notify_email: true, notify_push: false, onboarded: true },
          { id: "u_sam", email: "sam@williams.edu", full_name: "Sam Cow", dorm: "Williams Hall", venmo: "sam-cow", notify_email: true, notify_push: false, onboarded: true },
        ],
        runs: [], orders: [], offers: [], messages: [], wants: [], reports: [],
      };
      const run = (o) => {
        const d = dest(o.town);
        const r = { id: "r_" + uid(), kind: "group", driver_id: null, store: "", store_address: "", returns_at: null,
          trip_cost: d.tripCost, cap: d.cap, floor_fee: cfg.FLOOR_FEE, max_orders: null, notes: "", status: "collecting",
          cancel_reason: "", final_fee: null, created_at: nowIso(), locked_at: null, delivered_at: null, door_ok: false, door_fee: cfg.DOOR_FEE, ...o };
        db.runs.push(r); return r;
      };
      const order = (r, rider, o) => db.orders.push({ id: "o_" + uid(), run_id: r.id, rider_id: rider, place_address: "",
        place_lat: null, place_lon: null, prepaid: true, food_cost: null, notes: "", status: "active", paid: false,
        nonpayment: false, received: null, received_note: "", boost: 0, door: false,
        created_at: nowIso(), name_on_order: prof(db, rider).full_name, dropoff: "Paresky", ...o });

      const r1 = run({ created_by: "u_john", driver_id: "u_john", town: "Pittsfield, MA", pickup_at: at(3), cutoff_at: at(2),
        returns_at: at(4), max_orders: 6, door_ok: true, notes: "Heading to Target anyway. Happy to grab food from anywhere nearby." });
      order(r1, "u_ava", { store: "Target", place_address: "655 Cheshire Road, Lanesborough", door: true, dropoff: "Sage Hall" });
      // A finished run from last week, so the admin page and driver records have something to show.
      const past = run({ created_by: "u_john", driver_id: "u_john", town: "Bennington, VT", store: "Chipotle", pickup_at: at(-150), cutoff_at: at(-151),
        status: "delivered", final_fee: 8, door_ok: true, locked_at: at(-151), delivered_at: at(-149) });
      order(past, "u_sam", { store: "Chipotle", paid: true, received: true });
      order(past, "u_bob", { store: "Chipotle", paid: true, received: true });
      order(past, "u_ava", { store: "Chipotle", paid: true, received: true, door: true, dropoff: "Sage Hall" });

      const r2 = run({ created_by: "u_sam", town: "Bennington, VT", store: "Chipotle", store_address: "106 Northside Drive, Bennington",
        pickup_at: at(4), cutoff_at: at(3) });
      order(r2, "u_sam", { store: "Chipotle", place_address: "106 Northside Drive, Bennington" });
      order(r2, "u_ava", { store: "Chipotle", place_address: "106 Northside Drive, Bennington" });

      const r3 = run({ kind: "solo", created_by: "u_sam", town: "North Adams, MA", store: "Walmart", pickup_at: at(2), cutoff_at: at(2), trip_cost: 8, cap: 8 });
      order(r3, "u_sam", { store: "Walmart" });
      const msg = (r, from, body, minsAgo) => db.messages.push({ id: db.messages.length + 1, run_id: r.id, sender_id: from, body, created_at: iso(now - minsAgo * 60e3) });
      msg(r1, "u_john", "Hey! I'm leaving around 3 and can grab anything from Target. Pickup orders are easiest.", 40);
      msg(r1, "u_ava", "Perfect, mine's under Ava Gold. Thank you!!", 32);
      msg(r2, "u_sam", "Anyone else want Chipotle? We need one more person for this to go.", 25);
      // People who'd go somewhere even though no run exists yet (counts only are ever shown).
      const want = (u, town, slot) => db.wants.push({ user_id: u, town, slot, expires_at: wantExpiry(slot) });
      ["u_bob", "u_x1", "u_x2", "u_x3"].forEach((u) => want(u, "Bennington, VT", "tonight"));
      ["u_bob", "u_x4", "u_x5"].forEach((u) => want(u, "Pittsfield, MA", "weekend"));
      ["u_x6", "u_x7"].forEach((u) => want(u, "North Adams, MA", "tomorrow"));
      db.runs.forEach((r) => summarize(db, r.id));
      localStorage.setItem(KEY, JSON.stringify(db));
      return db;
    }
    function prof(db, id) { const p = db.profiles.find((x) => x.id === id); return p ? { id: p.id, email: p.email, full_name: p.full_name, dorm: p.dorm, venmo: p.venmo } : null; }
    const profOf = (db, id) => db.profiles.find((x) => x.id === id) || {};
    // Mirrors assert_can_act() in schema.sql.
    function canAct(db, asRider) {
      const u = me();
      if (profOf(db, u).suspended) fail("Your account is suspended. Email ephdashwilliams@gmail.com if you think this is a mistake.");
      if (asRider && db.orders.some((o) => o.rider_id === u && o.status === "active" && o.nonpayment))
        fail("A driver marked an earlier run as unpaid. Pay them on Venmo and ask them to tap Got it, then you can join new runs.");
    }
    const isAdmin = (db) => !!profOf(db, me()).is_admin;
    function notifyAdmins(db, title, body) { db.profiles.filter((p) => p.is_admin).forEach((p) => outbox.push({ user_id: p.id, title, body, url: "#admin" })); }
    function addReport(db, x) { db.reports = db.reports || []; const id = db.reports.reduce((m, r) => Math.max(m, r.id), 0) + 1; db.reports.push({ id, status: "open", created_at: nowIso(), ...x }); return id; }
    // Mirrors refresh_run_summary(): run.order_count, run.stores, and the generated min_orders.
    function summarize(db, runId) {
      const r = db.runs.find((x) => x.id === runId);
      const act = db.orders.filter((o) => o.run_id === runId && o.status === "active");
      r.order_count = act.length;
      r.stores = [...new Set(act.map((o) => o.store))].sort();
      r.boost_total = act.reduce((t, o) => t + Number(o.boost || 0), 0);
      r.door_count = act.filter((o) => o.door).length;
      r.min_orders = minOrders(r.trip_cost, r.cap);
    }
    const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || seed(); } catch { return seed(); } };
    const save = (db) => {
      db.runs.forEach((r) => summarize(db, r.id)); localStorage.setItem(KEY, JSON.stringify(db)); listeners.forEach((cb) => cb());
      if (outbox.length) { const list = outbox; outbox = []; notifyListeners.forEach((cb) => cb(list)); }
    };
    const me = () => localStorage.getItem(SESSION);
    const isMember = (db, runId, u) => db.orders.some((o) => o.run_id === runId && o.rider_id === u && o.status === "active");

    window.addEventListener("storage", (e) => {
      if (e.key === KEY) listeners.forEach((cb) => cb());
      if (e.key === SESSION) authListeners.forEach((cb) => cb(currentUser()));
    });
    function currentUser() { const p = load().profiles.find((x) => x.id === me()); return p ? { id: p.id, email: p.email } : null; }

    function finalize(db) {
      const t = Date.now(); let changed = false;
      for (const r of db.runs) {
        if (r.kind === "group" && r.status === "collecting" && Date.parse(r.cutoff_at) <= t) {
          changed = true;
          if (r.order_count < r.min_orders) Object.assign(r, { status: "cancelled", cancel_reason: `Only ${r.order_count} of the ${r.min_orders} orders needed by the cutoff` });
          else if (!r.driver_id) Object.assign(r, { status: "cancelled", cancel_reason: "No driver took this run before the cutoff" });
          else Object.assign(r, { status: "locked", locked_at: nowIso(), final_fee: runFee(r.trip_cost, r.order_count, r.floor_fee) });
          // Same wording as notify_run_change() in schema.sql
          if (r.status === "cancelled") notifyRun(db, r, `${short(r.town)} run cancelled`, r.cancel_reason);
          else {
            notifyRun(db, r, `${short(r.town)} run locked in`, `Final fee: ${money(r.final_fee)}. Pay ${firstName(db, r.driver_id)} on Venmo now (the exact amount is on your run), then place your order.`, false);
            if (r.driver_id) outbox.push({ user_id: r.driver_id, title: `${short(r.town)} run locked in`, body: `${r.order_count} orders, you earn ${money(r.final_fee * r.order_count + (r.boost_total || 0) + (r.door_count || 0) * r.door_fee)}. Tap Got it as each Venmo arrives.`, url: "#run/" + r.id });
          }
        }
        if (r.kind === "solo" && r.status === "collecting" && Date.parse(r.pickup_at) <= t) {
          changed = true; Object.assign(r, { status: "cancelled", cancel_reason: "No driver accepted before the pickup time" });
        }
      }
      db.offers.forEach((f) => { const r = db.runs.find((x) => x.id === f.run_id); if (r.status === "cancelled" && f.status === "pending") f.status = "declined"; });
      return changed;
    }
    function addOrder(db, runId, rider, o) {
      if (!o) fail("Add your order details");
      if (!o.store) fail("Pick a store or restaurant");
      const door = !!o.door, r = db.runs.find((x) => x.id === runId);
      if (door && !r.door_ok) fail("This driver isn't doing dorm drop-offs, so pick Paresky");
      if (door && !String(o.dropoff || "").trim()) fail("Enter your dorm for drop-off");
      const id = "o_" + uid();
      db.orders.push({ id, run_id: runId, rider_id: rider, store: o.store, place_address: o.place_address || "",
        place_lat: o.place_lat ?? null, place_lon: o.place_lon ?? null, items: o.items || "", name_on_order: o.name_on_order,
        dropoff: door ? String(o.dropoff).trim() : "Paresky", door, prepaid: o.prepaid !== false, food_cost: null, boost: 0, notes: o.notes || "",
        status: "active", paid: false, nonpayment: false, received: null, received_note: "", created_at: nowIso() });
      return id;
    }

    // One handler per SQL function in schema.sql.
    const RPC = {
      finalize_runs(db) { finalize(db); },
      create_run(db, { p }) {
        const u = me(); canAct(db, !p.as_driver);
        let kind = p.kind || "group", cutoff = p.cutoff_at || p.pickup_at, cap = p.cap;
        if (!["group", "solo"].includes(kind)) fail("Unknown run type");
        if (p.as_driver && kind !== "group") fail("Drivers post group runs");
        if (!p.pickup_at || Date.parse(p.pickup_at) < Date.now()) fail("Pickup time has to be in the future");
        if (kind === "solo") { cutoff = p.pickup_at; cap = p.trip_cost; }
        else if (Date.parse(cutoff) <= Date.now() || Date.parse(cutoff) > Date.parse(p.pickup_at)) fail("The order cutoff has to be between now and the pickup time");
        const id = "r_" + uid();
        db.runs.push({ id, kind, created_by: u, driver_id: p.as_driver ? u : null, town: p.town, store: p.store || "",
          store_address: p.store_address || "", pickup_at: p.pickup_at, cutoff_at: cutoff, returns_at: p.returns_at || null,
          trip_cost: Number(p.trip_cost), cap: Number(cap), floor_fee: Number(p.floor_fee ?? 3), max_orders: p.max_orders ?? null,
          notes: p.notes || "", status: "collecting", cancel_reason: "", final_fee: null, created_at: nowIso(), locked_at: null, delivered_at: null,
          door_ok: !!(p.as_driver && p.door_ok), door_fee: cfg.DOOR_FEE });
        summarize(db, id);
        if (!p.as_driver) addOrder(db, id, u, p.order);
        return id;
      },
      set_boost(db, { p_order, p_amount }) {
        const o = db.orders.find((x) => x.id === p_order);
        if (!o || o.rider_id !== me() || o.status !== "active") fail("Not your order");
        const r = db.runs.find((x) => x.id === o.run_id);
        if (r.kind !== "group" || r.status !== "collecting" || Date.parse(r.cutoff_at) <= Date.now()) fail("You can only boost before the cutoff");
        if (r.driver_id) fail("This run already has a driver");
        if (!(p_amount >= 0 && p_amount <= 10)) fail("Boost between $0 and $10");
        o.boost = Math.round(p_amount * 4) / 4;
      },
      set_want(db, { p_town, p_slot, p_on }) {
        const u = me(); db.wants = db.wants || [];
        if (!["tonight", "tomorrow", "weekend"].includes(p_slot)) fail("Pick tonight, tomorrow or this weekend");
        db.wants = db.wants.filter((w) => !(w.user_id === u && w.town === p_town && w.slot === p_slot));
        if (p_on) {
          if (db.wants.filter((w) => w.user_id === u && Date.parse(w.expires_at) > Date.now()).length >= 6) fail("You can save up to 6 at a time");
          db.wants.push({ user_id: u, town: p_town, slot: p_slot, expires_at: wantExpiry(p_slot) });
        }
      },
      send_message(db, { p_run, p_body }) {
        const u = me(); const r = db.runs.find((x) => x.id === p_run);
        if (!r) fail("Run not found");
        if (!(isMember(db, r.id, u) || r.driver_id === u)) fail("Only the driver and people on this run can chat here");
        const body = String(p_body || "").trim();
        if (!body) fail("Type a message");
        if (body.length > 1000) fail("Keep messages under 1,000 characters");
        const id = (db.messages.reduce((m, x) => Math.max(m, x.id), 0)) + 1;
        db.messages.push({ id, run_id: r.id, sender_id: u, body, created_at: nowIso() });
        // Demo only: someone else on the run answers, so the chat feels alive.
        const others = [r.driver_id, ...db.orders.filter((o) => o.run_id === r.id && o.status === "active").map((o) => o.rider_id)].filter((x) => x && x !== u);
        if (others.length) setTimeout(() => {
          const d = load(); const who = others[0];
          const reply = who === r.driver_id ? "Got it! I'll post here when I'm at the store." : "Sounds good, thanks!";
          d.messages.push({ id: d.messages.reduce((m, x) => Math.max(m, x.id), 0) + 1, run_id: r.id, sender_id: who, body: reply, created_at: nowIso() });
          outbox.push({ user_id: u, title: `${firstName(d, who)} · ${short(r.town)} run`, body: reply, url: "#run/" + r.id + "/chat", kind: "chat" });
          save(d);
        }, 2500);
        return id;
      },
      join_run(db, { p_run, o }) {
        const u = me(); canAct(db, true); finalize(db);
        const r = db.runs.find((x) => x.id === p_run) || fail("Run not found");
        summarize(db, r.id);
        if (r.kind !== "group") fail("That's a private request");
        if (r.status !== "collecting" || Date.parse(r.cutoff_at) <= Date.now()) fail("This run is closed to new orders");
        if (r.driver_id === u) fail("You're driving this run");
        if (r.max_orders && r.order_count >= r.max_orders) fail("This run is full");
        if (isMember(db, r.id, u)) fail("You're already on this run");
        return addOrder(db, r.id, u, o);
      },
      leave_order(db, { p_order }) {
        const u = me();
        const o = db.orders.find((x) => x.id === p_order);
        if (!o || o.rider_id !== u || o.status !== "active") fail("Not your order");
        const r = db.runs.find((x) => x.id === o.run_id);
        if (r.kind === "solo") {
          if (r.status !== "collecting") fail("A driver already accepted. Email them to cancel.");
          Object.assign(r, { status: "cancelled", cancel_reason: "Cancelled by the requester" });
        } else if (r.status !== "collecting" || Date.parse(r.cutoff_at) <= Date.now()) {
          fail("The cutoff has passed, so your fee is locked in. Email your driver.");
        }
        o.status = "left";
        if (r.kind === "group" && !r.driver_id && !db.orders.some((x) => x.run_id === r.id && x.status === "active"))
          Object.assign(r, { status: "cancelled", cancel_reason: "Everyone left" });
      },
      claim_run(db, { p_run }) {
        const u = me(); canAct(db, false);
        const r = db.runs.find((x) => x.id === p_run);
        if (!r || r.status !== "collecting") fail("This run isn't available");
        if (r.driver_id) fail("Another driver already took this run");
        if (isMember(db, r.id, u)) fail("You have an order on this run");
        if (r.kind === "group") {
          if (Date.parse(r.cutoff_at) <= Date.now()) fail("This run's cutoff has passed");
          r.driver_id = u;
        } else {
          Object.assign(r, { driver_id: u, status: "locked", locked_at: nowIso(), final_fee: r.trip_cost });
          db.offers.forEach((f) => { if (f.run_id === r.id && f.status === "pending") f.status = f.driver_id === u ? "withdrawn" : "declined"; });
        }
      },
      run_action(db, { p_run, p_action, p_amount }) {
        const u = me();
        const r = db.runs.find((x) => x.id === p_run) || fail("Run not found");
        if (p_action === "release") {
          if (r.driver_id !== u || r.kind !== "group" || r.status !== "collecting") fail("You can only drop a run before its cutoff");
          r.driver_id = null;
        } else if (p_action === "set_capacity") {
          if (r.driver_id !== u || r.status !== "collecting") fail("Not allowed");
          const lo = Math.max(1, r.order_count);
          if (p_amount != null && (p_amount < lo || p_amount > 20)) fail(`Max orders has to be between ${lo} and 20`);
          r.max_orders = p_amount == null ? null : Math.floor(p_amount);
        } else if (p_action === "door_on" || p_action === "door_off") {
          if (r.driver_id !== u || r.kind !== "group" || r.status !== "collecting" || Date.parse(r.cutoff_at) <= Date.now()) fail("You can change dorm drop-off until the cutoff");
          if (p_action === "door_off" && db.orders.some((o) => o.run_id === r.id && o.status === "active" && o.door)) fail("Some riders picked dorm drop-off. Ask them in the run chat to switch to Paresky first.");
          r.door_ok = p_action === "door_on";
        } else if (p_action === "picked_up") {
          if (r.driver_id !== u || r.status !== "locked") fail("Not allowed");
          r.status = "picked_up";
        } else if (p_action === "delivered") {
          if (r.driver_id !== u || !["locked", "picked_up"].includes(r.status)) fail("Not allowed");
          Object.assign(r, { status: "delivered", delivered_at: nowIso() });
        } else if (p_action === "cancel") {
          if (!["collecting", "locked"].includes(r.status)) fail("Too late to cancel");
          if (r.driver_id === u) Object.assign(r, { status: "cancelled", cancel_reason: "The driver cancelled this run" });
          else if (r.created_by === u && !r.driver_id && !db.orders.some((o) => o.run_id === r.id && o.status === "active" && o.rider_id !== u))
            Object.assign(r, { status: "cancelled", cancel_reason: "Cancelled by the organizer" });
          else fail("Others have joined, so you can leave the run but not cancel it");
          db.offers.forEach((f) => { if (f.run_id === r.id && f.status === "pending") f.status = "declined"; });
        } else if (p_action === "set_price") {
          if (r.kind !== "solo" || r.created_by !== u || r.status !== "collecting") fail("Not allowed");
          if (p_amount == null || p_amount < 1 || p_amount > 200) fail("Enter a price between $1 and $200");
          Object.assign(r, { trip_cost: p_amount, cap: p_amount });
          db.offers.forEach((f) => { if (f.run_id === r.id && f.status === "pending" && f.amount <= p_amount) f.status = "declined"; });
        } else fail("Unknown action");
      },
      set_payment(db, { p_order, p_state }) {
        const u = me(); const o = db.orders.find((x) => x.id === p_order && x.status === "active") || fail("Order not found");
        const r = db.runs.find((x) => x.id === o.run_id);
        if (r.driver_id !== u) fail("Only the driver can mark payments");
        if (!["locked", "picked_up", "delivered"].includes(r.status)) fail("Payments open once the run locks in");
        if (p_state === "paid") {
          if (!o.paid) outbox.push({ user_id: o.rider_id, title: `${firstName(db, u)} got your payment`, body: `You're all set for the ${short(r.town)} run.`, url: "#run/" + r.id, kind: "minor" });
          Object.assign(o, { paid: true, nonpayment: false });
        } else if (p_state === "unpaid") {
          if (r.status === "locked" && Date.parse(r.pickup_at) > Date.now()) fail("You can flag a missing payment after pickup time");
          if (!o.nonpayment) {
            addReport(db, { reporter_id: u, run_id: r.id, about_id: o.rider_id, kind: "unpaid", body: `${firstName(db, u)} says ${firstName(db, o.rider_id)} never paid for the ${short(r.town)} run.` });
            outbox.push({ user_id: o.rider_id, title: "Your driver hasn't received your payment", body: `${firstName(db, u)} says your payment never arrived. Pay on Venmo and ask them to tap Got it.`, url: "#run/" + r.id });
            notifyAdmins(db, "Unpaid order reported", `${firstName(db, u)} says ${firstName(db, o.rider_id)} didn't pay.`);
          }
          Object.assign(o, { paid: false, nonpayment: true });
        } else if (p_state === "unknown") Object.assign(o, { paid: false, nonpayment: false });
        else fail("Unknown payment state");
        if (p_state !== "unpaid") (db.reports || []).forEach((x) => { if (x.kind === "unpaid" && x.run_id === r.id && x.about_id === o.rider_id && x.status === "open") Object.assign(x, { status: "resolved", resolved_at: nowIso() }); });
      },
      confirm_received(db, { p_order, p_got, p_note }) {
        const u = me(); const o = db.orders.find((x) => x.id === p_order);
        if (!o || o.rider_id !== u || o.status !== "active") fail("Not your order");
        const r = db.runs.find((x) => x.id === o.run_id);
        if (!r.driver_id || !(r.status === "delivered" || (["locked", "picked_up"].includes(r.status) && Date.parse(r.pickup_at) < Date.now()))) fail("You can answer this once your pickup time has passed");
        const before = o.received;
        Object.assign(o, { received: !!p_got, received_note: String(p_note || "").trim().slice(0, 1000) });
        if (!p_got && before !== false) {
          addReport(db, { reporter_id: u, run_id: r.id, about_id: r.driver_id, kind: "not_received", body: o.received_note });
          notifyAdmins(db, "Order not received", `${firstName(db, u)} says they didn't get their order from ${firstName(db, r.driver_id)}'s ${short(r.town)} run.`);
        }
      },
      file_report(db, { p_run, p_about, p_body }) {
        const u = me(); const body = String(p_body || "").trim();
        if (body.length < 5) fail("Tell us a little about what happened");
        if (body.length > 1000) fail("Keep it under 1,000 characters");
        if (p_run) {
          const r = db.runs.find((x) => x.id === p_run) || fail("Run not found");
          if (!(r.driver_id === u || r.created_by === u || db.orders.some((o) => o.run_id === r.id && o.rider_id === u))) fail("You can only report runs you were on");
          if (p_about && !(p_about === r.driver_id || db.orders.some((o) => o.run_id === r.id && o.rider_id === p_about))) fail("That person wasn't on this run");
        }
        if ((db.reports || []).filter((x) => x.reporter_id === u && Date.parse(x.created_at) > Date.now() - 864e5).length >= 5) fail("You've sent several reports today. Email ephdashwilliams@gmail.com for anything else.");
        const id = addReport(db, { reporter_id: u, run_id: p_run || null, about_id: p_about || null, kind: "report", body });
        notifyAdmins(db, "New report", `From ${firstName(db, u)}: ${body.slice(0, 120)}`);
        return id;
      },
      set_dropoff(db, { p_order, p_door, p_spot }) {
        const o = db.orders.find((x) => x.id === p_order);
        if (!o || o.rider_id !== me() || o.status !== "active") fail("Not your order");
        const r = db.runs.find((x) => x.id === o.run_id);
        if (r.status !== "collecting" || Date.parse(r.cutoff_at) <= Date.now()) fail("Drop-off is set once the run locks in. Message your driver.");
        if (p_door && !r.door_ok) fail("This driver isn't doing dorm drop-offs");
        if (p_door && !String(p_spot || "").trim()) fail("Enter your dorm for drop-off");
        Object.assign(o, { door: !!p_door, dropoff: p_door ? String(p_spot).trim().slice(0, 120) : "Paresky" });
      },
      // ---- admin (mirrors admin_* in schema.sql)
      admin_stats(db) {
        if (!isAdmin(db)) fail("Admins only");
        const d = db.runs.filter((r) => r.status === "delivered");
        const o = db.orders.filter((x) => x.status === "active" && d.some((r) => r.id === x.run_id)).map((x) => {
          const r = d.find((y) => y.id === x.run_id);
          return { ...x, town: r.town, delivered_at: r.delivered_at, fee_paid: Number(r.final_fee) + Number(x.boost || 0) + (x.door ? Number(r.door_fee) : 0) };
        });
        const wk0 = new Date(); wk0.setHours(0, 0, 0, 0); wk0.setDate(wk0.getDate() - ((wk0.getDay() + 6) % 7));
        const weeks = [...Array(12)].map((_, i) => {
          const a = new Date(wk0); a.setDate(a.getDate() - 7 * (11 - i)); const b = new Date(a); b.setDate(b.getDate() + 7);
          const inW = (t) => t && Date.parse(t) >= a && Date.parse(t) < b;
          const oo = o.filter((x) => inW(x.delivered_at));
          return { week: a.toISOString().slice(0, 10), runs: d.filter((r) => inW(r.delivered_at)).length, orders: oo.length,
            fees: oo.reduce((t, x) => t + x.fee_paid, 0), signups: db.profiles.filter((p) => p.onboarded && inW(p.created_at || nowIso())).length };
        });
        const top = (arr, key) => Object.entries(arr.reduce((m, x) => ((m[key(x)] = (m[key(x)] || 0) + 1), m), {})).map(([name, n]) => ({ name, n })).sort((x, y) => y.n - x.n);
        return {
          runs_delivered: d.length, orders_delivered: o.length, riders_served: new Set(o.map((x) => x.rider_id)).size,
          drivers: new Set(d.map((r) => r.driver_id)).size, fees_total: o.reduce((t, x) => t + x.fee_paid, 0),
          runs_cancelled: db.runs.filter((r) => r.status === "cancelled").length,
          runs_active: db.runs.filter((r) => ["collecting", "locked", "picked_up"].includes(r.status)).length,
          signups: db.profiles.filter((p) => p.onboarded).length, got_it: db.orders.filter((x) => x.received === true).length,
          problems: db.orders.filter((x) => x.received === false).length,
          open_reports: (db.reports || []).filter((x) => x.status === "open").length,
          weeks, towns: top(d, (r) => short(r.town)).slice(0, 6), stores: top(o, (x) => x.store).slice(0, 8),
        };
      },
      admin_reports(db) {
        if (!isAdmin(db)) fail("Admins only");
        return [...(db.reports || [])].sort((a, b) => (a.status === "open") === (b.status === "open") ? Date.parse(b.created_at) - Date.parse(a.created_at) : a.status === "open" ? -1 : 1)
          .map((x) => {
            const r = db.runs.find((y) => y.id === x.run_id), a = profOf(db, x.reporter_id), b = profOf(db, x.about_id);
            return { ...x, run_label: r ? `${r.store || short(r.town) + " run"} · ${new Date(r.pickup_at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "",
              reporter_name: a.full_name || "", reporter_email: a.email || "", about_name: b.full_name || "", about_email: b.email || "", about_suspended: !!b.suspended };
          });
      },
      admin_resolve_report(db, { p_id, p_resolved }) {
        if (!isAdmin(db)) fail("Admins only");
        const x = (db.reports || []).find((y) => y.id === p_id); if (x) Object.assign(x, { status: p_resolved ? "resolved" : "open", resolved_at: p_resolved ? nowIso() : null });
      },
      admin_set_suspended(db, { p_user, p_on }) {
        if (!isAdmin(db)) fail("Admins only");
        if (p_user === me()) fail("You can't suspend yourself");
        const p = db.profiles.find((x) => x.id === p_user); if (p) p.suspended = !!p_on;
      },
      admin_users(db, { p_query }) {
        if (!isAdmin(db)) fail("Admins only");
        const q = String(p_query || "").toLowerCase();
        return db.profiles.filter((p) => !q || p.email.includes(q) || (p.full_name || "").toLowerCase().includes(q))
          .sort((a, b) => (b.suspended ? 1 : 0) - (a.suspended ? 1 : 0)).slice(0, 50).map((p) => ({
            id: p.id, full_name: p.full_name, email: p.email, suspended: !!p.suspended, created_at: p.created_at || null,
            runs_driven: db.runs.filter((r) => r.driver_id === p.id && r.status === "delivered").length,
            orders: db.orders.filter((o) => o.rider_id === p.id && o.status === "active").length,
            problems: db.orders.filter((o) => o.received === false && db.runs.some((r) => r.id === o.run_id && r.driver_id === p.id)).length,
            unpaid: db.orders.filter((o) => o.rider_id === p.id && o.nonpayment).length,
          }));
      },
      set_food_cost(db, { p_order, p_amount }) {
        const o = db.orders.find((x) => x.id === p_order); const r = db.runs.find((x) => x.id === o.run_id);
        if (r.driver_id !== me() || o.prepaid || !["locked", "picked_up", "delivered"].includes(r.status)) fail("Not allowed");
        if (p_amount == null || p_amount < 0 || p_amount > 500) fail("Enter a total between $0 and $500");
        o.food_cost = p_amount;
      },
      make_offer(db, { p_run, p_amount }) {
        const u = me(); const r = db.runs.find((x) => x.id === p_run);
        if (!r || r.kind !== "solo" || r.status !== "collecting" || r.driver_id) fail("This request already has a driver");
        if (r.created_by === u) fail("That's your own request");
        canAct(db, false);
        if (p_amount == null || p_amount < 1 || p_amount > 200) fail("Enter an amount between $1 and $200");
        if (p_amount <= r.trip_cost) fail("That's not more than they're offering. Just accept it!");
        const f = db.offers.find((x) => x.run_id === r.id && x.driver_id === u);
        if (f) Object.assign(f, { amount: p_amount, status: "pending", created_at: nowIso() });
        else db.offers.push({ id: "f_" + uid(), run_id: r.id, driver_id: u, amount: p_amount, status: "pending", created_at: nowIso() });
      },
      respond_offer(db, { p_offer, p_response }) {
        const u = me(); const f = db.offers.find((x) => x.id === p_offer);
        if (!f || f.status !== "pending") fail("That offer is no longer open");
        const r = db.runs.find((x) => x.id === f.run_id);
        if (p_response === "withdraw") { if (f.driver_id !== u) fail("Not your offer"); f.status = "withdrawn"; }
        else if (p_response === "decline") { if (r.created_by !== u) fail("Not your request"); f.status = "declined"; }
        else if (p_response === "accept") {
          if (r.created_by !== u) fail("Not your request");
          if (r.status !== "collecting" || r.driver_id) fail("This request already has a driver");
          Object.assign(r, { driver_id: f.driver_id, trip_cost: f.amount, cap: f.amount, final_fee: f.amount, status: "locked", locked_at: nowIso() });
          db.offers.forEach((x) => { if (x.run_id === r.id && x.status === "pending") x.status = x.id === f.id ? "accepted" : "declined"; });
        } else fail("Unknown response");
      },
    };

    return {
      demo: true,
      async getUser() { return currentUser(); },
      onAuthChange(cb) { authListeners.push(cb); },
      async sendCode() { await delay(); },
      async verifyCode(email, token) {
        await delay();
        if (token !== "123456") fail("In demo mode the code is always 123456.");
        const db = load();
        let p = db.profiles.find((x) => x.email === email);
        if (!p) { p = { id: "u_" + uid(), email, full_name: "", dorm: "", venmo: "", notify_email: true, notify_push: false, onboarded: false }; db.profiles.push(p); save(db); }
        localStorage.setItem(SESSION, p.id);
        authListeners.forEach((cb) => cb(currentUser()));
      },
      async signOut() { localStorage.removeItem(SESSION); authListeners.forEach((cb) => cb(null)); },
      async getMyProfile(id) { const db = load(); return { ...db.profiles.find((x) => x.id === id) }; },
      async saveProfile(id, p) {
        await delay(); const db = load();
        Object.assign(db.profiles.find((x) => x.id === id), { full_name: p.full_name, dorm: p.dorm, venmo: p.venmo,
          notify_email: !!p.notify_email, notify_push: !!p.notify_push, onboarded: true });
        save(db);
      },
      async loadAll() {
        const db = load(); if (finalize(db)) save(db);
        const u = me();
        return {
          runs: db.runs.map((r) => ({ ...r, driver: prof(db, r.driver_id), creator: prof(db, r.created_by) })),
          orders: db.orders.filter((o) => o.rider_id === u || db.runs.some((r) => r.id === o.run_id && r.driver_id === u) || isMember(db, o.run_id, u))
            .map((o) => ({ ...o, rider: prof(db, o.rider_id) })),
          offers: db.offers.filter((f) => f.driver_id === u || db.runs.some((r) => r.id === f.run_id && r.created_by === u))
            .map((f) => ({ ...f, driver: prof(db, f.driver_id) })),
          wants: Object.values((db.wants || []).filter((w) => Date.parse(w.expires_at) > Date.now()).reduce((acc, w) => {
            const k = w.town + "|" + w.slot;
            acc[k] = acc[k] || { town: w.town, slot: w.slot, people: 0, mine: false };
            acc[k].people++; if (w.user_id === u) acc[k].mine = true;
            return acc;
          }, {})),
          messages: (db.messages || []).filter((m) => isMember(db, m.run_id, u) || db.runs.some((r) => r.id === m.run_id && r.driver_id === u)),
          // Mirrors driver_records() in schema.sql.
          records: [...new Set(db.runs.filter((r) => r.driver_id).map((r) => r.driver_id))].map((d) => {
            const rs = db.runs.filter((r) => r.driver_id === d), os = db.orders.filter((o) => o.status === "active" && rs.some((r) => r.id === o.run_id));
            return { driver_id: d, runs: rs.filter((r) => r.status === "delivered").length, confirmed: os.filter((o) => o.received === true).length, problems: os.filter((o) => o.received === false).length };
          }),
        };
      },
      async rpc(name, args) {
        await delay();
        const db = load();
        const out = RPC[name](db, args || {});
        save(db);
        return out;
      },
      subscribe(cb) { listeners.push(cb); },
      onNotify(cb) { notifyListeners.push(cb); },
      resetDemo() { localStorage.removeItem(KEY); localStorage.removeItem(SESSION); location.reload(); },
      // Demo-only: pretend the cutoff on a run has passed, to see locking/cancelling.
      async skipToCutoff(runId) {
        const db = load(); const r = db.runs.find((x) => x.id === runId);
        if (r) { r.cutoff_at = iso(Date.now() - 1000); finalize(db); save(db); }
      },
    };
  }

  // ------------------------------------------------------------------ Places
  // Store/restaurant search using Photon (free OpenStreetMap search, no API key).
  const KEEP = new Set(["shop", "amenity", "craft", "tourism", "leisure", "office"]);
  const SKIP = new Set(["parking", "parking_space", "bench", "bicycle_parking", "waste_basket", "toilets", "atm", "post_box", "recycling"]);
  function bboxFor(town) {
    const r = town.radiusKm || 8;
    const dLat = r / 111, dLon = r / (111 * Math.cos((town.lat * Math.PI) / 180));
    return [town.lon - dLon, town.lat - dLat, town.lon + dLon, town.lat + dLat].map((n) => n.toFixed(4)).join(",");
  }
  function toPlace(f) {
    const p = f.properties;
    const street = [p.housenumber, p.street].filter(Boolean).join(" ");
    return { name: p.name, address: [street, p.city || p.town || p.village].filter(Boolean).join(", "),
      kind: (p.osm_value || "").replace(/_/g, " "), lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] };
  }
  window.PLACES = {
    async search(query, town, signal) {
      const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&lat=${town.lat}&lon=${town.lon}&bbox=${bboxFor(town)}&limit=15&lang=en`;
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error("Place search is unavailable right now. Enter it manually instead.");
      const seen = new Set();
      return (await res.json()).features
        .filter((f) => f.properties.name && KEEP.has(f.properties.osm_key) && !SKIP.has(f.properties.osm_value))
        .map(toPlace)
        .filter((x) => { const k = x.name + "|" + x.address; if (seen.has(k)) return false; seen.add(k); return true; })
        .slice(0, 8);
    },
    // Turn a typed street address into map coordinates (best effort; null if not found).
    async geocode(address, town) {
      try {
        const q = `${address}, ${town.name}`;
        const res = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lat=${town.lat}&lon=${town.lon}&limit=1&lang=en`);
        const f = (await res.json()).features[0];
        return f ? { lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] } : null;
      } catch { return null; }
    },
  };

  window.PRICING = { runFee, minOrders };
  window.API = DEMO ? demoBackend() : supabaseBackend();
})();
