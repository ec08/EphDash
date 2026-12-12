// Eph Dash settings.
// Leave SUPABASE_URL as-is to run in demo mode (data stays in your browser).
// After creating your Supabase project, paste its Project URL and anon/public key here.
// The anon key is meant to be public; all security is enforced by supabase/schema.sql.
window.APP_CONFIG = {
  APP_NAME: "Eph Dash",
  SUPABASE_URL: "https://poopyqvakkchzsuoampx.supabase.co",
  // The "Publishable key" (sb_publishable_...) from Supabase → Project Settings → API Keys. Safe to be public.
  SUPABASE_ANON_KEY: "sb_publishable_IppE5UDQlxrcPe1-uDuPzw_KTa1h4IN",
  // Push notifications: the public key from tools/vapid-keys.html (the private key goes only in Supabase secrets).
  VAPID_PUBLIC_KEY: "BBCgQaSuL6p_LolkcnWSqIyTxAg_lH8rSvytUUFpQWoj_-Jdaxqu9SvfR-E9a2mtZvsJRGS-7hna5P4UBh1vfrQ",
  ALLOWED_DOMAIN: "williams.edu",

  // Where deliveries end up (Williams campus). Used to work out distances.
  HOME: { name: "Williamstown", lat: 42.7128, lon: -73.2032 },

  // ---------------------------------------------------------------- PRICING
  // A run is one trip to one town. Everyone on the run splits the trip cost:
  //   fee each      = max(FLOOR_FEE, tripCost / number of orders), rounded UP to the nearest 25 cents
  //   orders needed = ceil(tripCost / cap)   (cap = the most anyone should pay for a run to go)
  //   driver pay    = fee each x number of orders, plus any boosts riders add (so more people means more than the trip cost)
  // Trip costs cover gas, wear (~$0.70/mile) and the driver's time.
  FLOOR_FEE: 5.0,

  // Default order cutoff for new runs, in minutes before pickup.
  DEFAULT_CUTOFF_MIN: 60,
  // Drop-off: everyone meets the driver here, unless the driver offers dorm drop-off,
  // which costs riders who pick it DOOR_FEE extra (it all goes to the driver).
  MEET_SPOT: "Paresky",
  DOOR_FEE: 1.0,

  // Destinations. radiusKm = how far around the town the store search looks.
  // driverOnly: requesters can't start runs here; drivers post them and set their own
  // trip price (priceRange is the suggested range shown to them). Splitting still applies.
  DESTINATIONS: [
    { name: "North Adams, MA",  lat: 42.7009, lon: -73.1087, radiusKm: 6,  tripCost: 12.0, cap: 6 },
    { name: "Bennington, VT",   lat: 42.8781, lon: -73.1968, radiusKm: 8,  tripCost: 24.0, cap: 10 },
    { name: "Pittsfield, MA",   lat: 42.4501, lon: -73.2454, radiusKm: 10, tripCost: 30.0, cap: 12 },
    { name: "Lanesborough, MA", lat: 42.5176, lon: -73.2287, radiusKm: 6,  tripCost: 30.0, cap: 12 },

    { name: "Albany, NY",           lat: 42.6526, lon: -73.7562, radiusKm: 15, driverOnly: true, priceRange: [60, 80], cap: 20 },
  ],
};
