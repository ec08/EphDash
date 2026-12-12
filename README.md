<p align="center"><img src="assets/logo.png" width="140" alt="Eph Dash logo"></p>

<h1 align="center">Eph Dash</h1>

<p align="center"><b>Group carryout runs for Williams College students.</b><br>
Classmates who drive bring back Chipotle, McDonald's, Target and more, and everyone on the trip splits the cost.</p>

<p align="center"><a href="https://ephdash.netlify.app"><b>ephdash.netlify.app</b></a></p>

<p align="center">
  <img src="docs/home.jpg" width="220" alt="Your runs">&nbsp;&nbsp;
  <img src="docs/start.jpg" width="220" alt="Start a run">&nbsp;&nbsp;
  <img src="docs/chat.jpg" width="220" alt="Run chat">
</p>

## Why

Williamstown has almost no food delivery. The nearest Chipotle, Target and most chains are 20 to 40 minutes away, in towns like Bennington and Pittsfield. Lots of students have cars and drive there anyway. Eph Dash turns those trips into **runs** that other students can join. The more people join a run, the less each person pays, and the driver earns money on a drive they were already making.

Launched in December 2026 with the Williams Student Union: **124 students signed up in the first two days**, and about 50 expressed interest in driving.

## Highlights

- **Fair, falling prices.** Each town has a trip cost, which riders split, with a $5 floor and a per-town cap. The fee drops as more riders join and is locked in at the cutoff. Runs that don't fill are cancelled automatically, and nobody pays.
- **Trust without star ratings.** Riders pay on Venmo when a run locks in, and drivers confirm each payment. Riders who don't pay are blocked from new runs. Drivers get a public track record built from "Did you get your order?" check-ins. Reports go privately to admins, who can suspend accounts.
- **Demand signals.** Riders can say "I'd go to Pittsfield tonight" before any run exists. Drivers see anonymous counts per town and can post the run in one tap, which notifies everyone who was interested.
- **Real-time run chat and push notifications**, delivered as an installable web app (no App Store).
- **Admin dashboard** with weekly runs, orders, money paid to drivers, sign-ups, top towns and stores, and a reports inbox.

## How it's built

- **Frontend:** plain HTML, CSS and JavaScript with no framework or build step. An installable PWA with a service worker, Web Push, and Leaflet + OpenStreetMap for store search and maps.
- **Backend:** Supabase.
  - Postgres with **row-level security**. Clients can only read; every write goes through checked `SECURITY DEFINER` functions.
  - Email one-time-code sign-in, restricted to `@williams.edu`.
  - Realtime for live updates, and `pg_cron` to process run cutoffs every minute.
- **Notifications:** a Deno Edge Function, triggered by a database webhook, sends email (Brevo) for the big moments and Web Push for everything else, to stay under the free email quota.
- **Demo mode:** with no Supabase keys, `api.js` swaps in a localStorage backend that mirrors every database function, so the whole app can be tried offline.
- **Hosting:** Netlify. Total running cost is $0/month.

---

The rest of this README is the setup guide.

Williams students without a car request chain-restaurant pickups (Chipotle in Bennington, anything in Pittsfield…).
Students with a car accept them, or post a "run" saying where they're already going. Riders pay drivers on Venmo.

## How it works

A **run** is one trip to one town at one time. Several people order on the same run and split the trip cost.
The more people join, the less each person pays, and the driver's total stays at least the trip cost.

**Pricing** (edit in `config.js` → `DESTINATIONS` and `FLOOR_FEE`)

| Destination | Trip cost | Cap (most anyone pays) | Orders needed |
|---|---|---|---|
| North Adams | $12 | $6 | 2 |
| Bennington | $24 | $10 | 3 |
| Pittsfield / Lanesborough | $30 | $12 | 3 |
| Albany | set by the driver ($60–80 suggested) | $20 | depends on price |

Trip costs cover a driver's gas, car wear (about $0.70 a mile) and time.

- Orders needed = ceil(trip cost ÷ cap)
- Fee each = max($5.00 floor, trip cost ÷ orders), rounded **up** to the nearest 25¢
- Driver pay = fee each × orders, plus any **boosts** riders add, plus **$1 per dorm drop-off** (`DOOR_FEE` in `config.js`)

Example, Bennington: 3 people pay $8 each (driver gets $24), 4 pay $6 ($24), and 5 or more pay $5 each ($25+).

**Getting enough drivers**
- **"I'd go" board:** riders say where they'd go (tonight, tomorrow or this weekend) even when no run exists. Drivers see the counts per town (never names) and what they'd earn, and can post that run in one tap. Everyone who tapped "I'd go" for that town is notified when a driver posts it.
- **Boosts:** on a run with no driver yet, each rider can add $0–10 on top of their fee. It all goes to whoever drives.

**Run lifecycle**
- *Collecting*: shows "2 of 3 needed", then "Confirmed · 4 joined". People can keep joining until the cutoff, and the fee drops for everyone.
- At the **cutoff**, the run either **locks in** (final fee fixed for everyone) or is **cancelled** if it didn't reach the minimum or no driver took it. The reason is shown on everyone's card.
- When a run **locks in**, every rider pays the driver right away with the Venmo button. The driver taps **Got it** for each payment.
- *Locked → Picked up → Delivered*. After pickup time, riders are asked **"Did you get your order?"**
- Drivers can set a max number of orders. Once a run is full, nobody else can join.

**Requesters (Request tab)**
- **Start a run**: pick a town, then a store from the *Popular in…* dropdown, search, or enter a name and address yourself. Add your items and share the link (`…/#run/<id>`) with friends. Anyone can also find it under *Open runs*.
- **Join a run**: open runs are listed by town with the current fee, orders so far, and what's being ordered.
- **Just me (pay the whole trip)**: a private request at the full trip price. Drivers accept it or counter-offer.
- Albany can't be started by requesters, only joined once a driver posts a run there.

**Drivers (Drive tab)**
- **Post a run** ("Pittsfield, picking up at 5, orders due by 4, back by 6, max 5 orders"). For Albany, set your own price within the suggested range.
- **Take a run** that requesters started and that needs a driver, or accept or counter **whole-trip requests**.
- See every order on your run (items, store address, name on order, drop-off, email) and mark it picked up, then delivered.

**Run chat**
- Every run has a chat for the driver and everyone on it ("I'm at Target now", "I'm in Sage, room 204"). Open it with **Message driver** / **Message riders** on the run card. A red badge shows unread messages.
- New messages arrive live and as push notifications (never emailed, so inboxes don't fill up). Tapping one opens that chat.
- Only the driver and people on the run can read it. It closes a day after pickup.

**Drop-off**
- Everyone meets the driver at **Paresky** by default (`MEET_SPOT` in `config.js`).
- A driver can turn on **dorm drop-off** when posting a run (or later, before the cutoff). Each rider then picks Paresky (free) or their dorm (+$1, paid to the driver). Example: 5 riders, 3 dorms and 2 Paresky earns the driver an extra $3.

**Trust and safety**
- **Payments:** after pickup time, a driver can tap **Didn't pay** on a rider. That rider is told, can't join new runs until the driver taps Got it, and you get a report. Tapping Got it later closes the report automatically.
- **Track records (no stars):** each driver shows "N runs · no problems", or how many orders riders said they didn't get. New drivers show "New driver".
- **Report a problem** on any locked-in run goes only to admins (you), by push and in the Admin page.
- **Suspended** accounts can still sign in and see their runs, but can't post, join, drive or make offers.

**Admin page** (`#admin`, only for accounts with `is_admin`; set yours with the one-line SQL below)
- Totals: runs and orders delivered, riders served, drivers, money paid to drivers, sign-ups, got-it vs. not-received.
- A week-by-week table and the top towns and stores.
- Reports inbox (resolve, reopen, suspend, email the reporter) and a people search with Suspend / Unsuspend.
- To add another admin, run in the SQL Editor: `update public.profiles set is_admin = true where email = 'them@williams.edu';`

**Rules the database enforces** (see `supabase/schema.sql`)
- Only `@williams.edu` email addresses can sign in.
- Every change goes through a checked database function. Nobody can edit someone else's order or run, join after the cutoff, or join a full run.
- Cutoffs are processed every minute (pg_cron) and whenever someone opens the app.
- People only see orders on runs they're in or driving. Everyone else sees just counts and store names. Nobody gives a phone number; people on the same run use the run chat, with Williams email as a backup. Run chats are visible only to the driver and the people on that run.

## Files

| File | What it is |
|---|---|
| `index.html`, `styles.css`, `app.js` | The website (no build step) |
| `api.js` | Talks to Supabase, or runs a local demo when no keys are set |
| `places.js` | The "Popular in <town>" lists (generated, see below) |
| `tools/data/extra.json` | Places OpenStreetMap is missing (like the Bennington Chipotle). Add more here |
| `assets/` | Logo and app icons |
| `config.js` | Your Supabase keys, towns (with map coordinates), and the fee formula |
| `supabase/schema.sql` | Database tables, security rules and notification triggers |
| `supabase/functions/notify/` | Sends each notification by email and/or push (an Edge Function) |
| `sw.js`, `manifest.webmanifest` | Make the site installable and show notifications |
| `tools/vapid-keys.html` | Makes the notification keys, once |
| `poster/` | The printable launch poster |
| `docs/` | Screenshots for this README |

## Try it locally

```bash
python3 -m http.server 8765
```
Open http://localhost:8765. With no keys in `config.js` it runs in **demo mode**: sign in as `bob@`, `john@`, `ava@` or `sam@williams.edu` with code `123456`. Runs in demo mode have a *Skip to cutoff* button so you can see them lock in or cancel.

## Put it online (about 45 minutes)

### 1. Supabase (database), free
1. Create an account at supabase.com and a **New project** (region: East US).
2. **SQL Editor → New query**: paste all of `supabase/schema.sql` and click **Run**. (If you ran an older copy, also run the `supabase/fix-*.sql` files, in order.)
3. **Project Settings → API**: copy the **Project URL** and the **anon public** key into `config.js`.

### 2. Sign-in emails (Brevo), free for 300 emails a day
Students sign in by typing their @williams.edu address and the 6-digit code emailed to them. No passwords. Supabase sends the codes through Brevo, the same account that sends notification emails.
1. Make an account at brevo.com. Under **Senders, Domains & Dedicated IPs → Senders**, add and verify the address emails come from, with `Eph Dash` as the sender name. (With a Gmail address, Brevo shows this name on every email, so it has to match.)
2. In Brevo, go to **SMTP & API → SMTP** and note the **SMTP server** (`smtp-relay.brevo.com`), **port** (`587`) and **login**, then click **Generate a new SMTP key** and copy it. (This SMTP key is different from the API key used for notifications.)
3. In Supabase, **Authentication → Emails → SMTP Settings**: turn on **Enable custom SMTP** and fill in
   - Sender email: the address from step 1. Sender name: `Eph Dash`
   - Host `smtp-relay.brevo.com`, port `587`, username: your Brevo SMTP login, password: the SMTP key
4. **Authentication → Emails → Templates**: in both **Magic Link** and **Confirm signup**, set the subject to `Your Eph Dash code: {{ .Token }}` and paste `supabase/email-templates/sign-in-code.html` as the body.
5. **Authentication → Rate Limits**: raise **emails sent per hour** to about 100 so a busy evening doesn't lock people out.
6. **Authentication → Sign In / Providers**: make sure **Email** is on. Google can be turned off.

Only `@williams.edu` addresses get in: the app checks before sending a code, and the database refuses any other address.

Tip: emails sent "from" a Gmail address through Brevo sometimes land in spam. Tell early users to check spam once and mark it "not spam". A custom domain (e.g. `ephdash.com`, about $12/year) verified in Brevo fixes this for good.

### 3. Notifications (email and push), free
Each student picks in their profile how they hear about their runs: **email**, **push notifications**, or both. Email is on by default. - **Email** covers the big moments only: a run locks in, is delivered or cancelled, loses its driver, a requester gets a price offer, or a driver posts a run somewhere you said you'd go.
- **Push** covers those plus the play-by-play: a driver takes your run, it's confirmed, it's picked up, and (for drivers) someone joins or leaves. Run chat is push-only too.

Keeping email to the big moments leaves room under Brevo's free 300 emails a day for sign-in codes, which matter most.

**Email** (uses the Brevo account from step 2)
1. Use the sender address you verified in step 2.
2. In Brevo, **SMTP & API → API Keys → Generate a new API key**. Copy it.

**Push (free)**
3. Open `tools/vapid-keys.html` in your browser and click **Make keys**. Put the **public** key in `config.js` → `VAPID_PUBLIC_KEY`. Keep the **private** key out of every file.

**Connect them in Supabase**
4. **Edge Functions → Deploy a new function → Via Editor**: name it `notify`, paste in `supabase/functions/notify/index.ts`, and deploy.
5. **Edge Functions → Secrets**: add
   - `SITE_URL`: your live site, e.g. `https://ephdash.netlify.app`
   - `BREVO_API_KEY` (step 2) and `EMAIL_FROM` (the sender you verified in step 1)
   - `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (step 3), and `VAPID_SUBJECT`: `mailto:` plus your email
   - `WEBHOOK_SECRET`: any long random string (mash the keyboard for 30+ characters)
6. **Database → Webhooks → Create a new hook**: table `notifications`, event **Insert**, type **Supabase Edge Functions**, function `notify`. Under **HTTP Headers** add `x-webhook-secret` with the same `WEBHOOK_SECRET` value.
7. On the live site, open your profile and tap **Send me a test notification**.

How students set up push: when they tick **Push notifications** and save, Eph Dash walks them through it for their device:
- **Android and computers**: tap **Turn on**, then **Allow**. A test notification arrives.
- **iPhone (iOS 16.4 or newer)**: Apple only allows notifications for sites on the home screen, so the steps are **Share → Add to Home Screen**, open Eph Dash from the new icon, then **Turn on → Allow**.
- If they blocked notifications earlier, it shows how to unblock them.
- Until it's set up, a "Finish turning on notifications" reminder sits on their home screen.

### 4. Hosting, free
Any static host works. Easiest options:
- **Netlify Drop**: go to app.netlify.com/drop and drag this folder in. Done.
- **Vercel**: push this folder to a GitHub repo, then import it at vercel.com/new (Framework: *Other*, no build command).

Then:
- Supabase **Authentication → URL Configuration**: set **Site URL** to your new site's address (for example `https://ephdash.netlify.app`) and add `https://ephdash.netlify.app/**` under **Redirect URLs**.
- Edge Function secret `SITE_URL`: the same address.

## Updating the popular-places lists
`places.js` is built from OpenStreetMap data saved in `tools/data/`. After adding a town to `config.js`, or to refresh the lists every so often, ask Claude to re-download the data for each town and run:
```bash
python3 tools/build_places.py tools/data/brands.json tools/data/local.json tools/data/extra.json > places.js
```

## Good to know
- Store search uses OpenStreetMap (free, no API key). It knows most chains but not every small business. That's why there's a "Use what I typed" option.
- Free Supabase projects pause after a week with no traffic. Unpause from the dashboard, or upgrade if it catches on.
- Notifications only reach people who chose email or push. Everyone still sees the latest status on their run cards.
- Eph Dash is an installable web app (Add to Home Screen), not an App Store app, which keeps it free.
- Prices live in `config.js`, which runs in the browser. The database checks that prices are in a sane range but not that they match your config exactly. Drivers always see what they'd earn before taking a run.
- Consider a short "drive safely / we're just a bulletin board" note in your launch post. The app never handles money.
