// gas-measure — finds addresses on the map and measures driving miles, server-side.
// Geocoding: U.S. Census geocoder (good with rural addresses), falling back to OpenStreetMap Nominatim.
// Routing: OSRM public server; falls back to straight-line × 1.25.
//
// POST { "geocode": "address" }   → { lat, lng, display }
// POST { "route_to": "address" } → { round_trip_miles, from_school_miles, display, lat, lng, options }
// POST { "measure_all": true }    → fills home/school coordinates and every saved place's
//                                   round_trip_miles (home→place→home) and
//                                   from_school_miles (extra miles beyond school→home). Returns a summary.
//   add "force": true to re-measure places that already have miles.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r1 = (n: number) => Math.round(n * 10) / 10;
type Pt = { lat: number; lng: number };

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

type Place = Pt & { display: string };

// Every distinct spot that matches. Some addresses exist twice in one town
// (2535 Adventureland Dr NE and NW in Altoona), so never just take the first.
async function census(address: string): Promise<Place[]> {
  const u = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=${encodeURIComponent(address)}`;
  try {
    const r = await fetch(u);
    if (!r.ok) return [];
    const out: Place[] = [];
    for (const m of (await r.json())?.result?.addressMatches || []) {
      const p = { lat: Number(m.coordinates.y), lng: Number(m.coordinates.x), display: m.matchedAddress };
      if (!out.some((o) => haversine(o, p) < 0.1)) out.push(p);
    }
    return out.slice(0, 4);
  } catch { return []; }
}

async function nominatim(address: string): Promise<(Pt & { display: string }) | null> {
  const u = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=us&q=${encodeURIComponent(address)}`;
  try {
    const r = await fetch(u, { headers: { "User-Agent": "gas-payback/1.0 (family app)" } });
    if (!r.ok) return null;
    const a = await r.json();
    return a?.length ? { lat: Number(a[0].lat), lng: Number(a[0].lon), display: a[0].display_name } : null;
  } catch { return null; }
}

const AMBIGUOUS = "More than one spot matches that address. Add NE, NW, SE or SW to it.";

async function geocode(address: string): Promise<(Place & { via: string; options: Place[] }) | null> {
  const c = await census(address);
  if (c.length) return { ...c[0], via: "census", options: c };
  await sleep(1100);
  const n = await nominatim(address);
  if (n) return { ...n, via: "osm", options: [n] };
  // Last try: drop the house number (rural numbers are often missing from maps)
  const noNum = address.replace(/^\s*\d+[A-Za-z]?\s+/, "");
  if (noNum !== address) {
    await sleep(1100);
    const n2 = await nominatim(noNum);
    if (n2) return { ...n2, via: "osm-street", options: [n2] };
  }
  return null;
}

function haversine(a: Pt, b: Pt) {
  const R = 3958.8, rad = (x: number) => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function drive(a: Pt, b: Pt): Promise<{ miles: number; via: string }> {
  try {
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=false`);
    if (r.ok) {
      const d = await r.json();
      if (d.code === "Ok" && d.routes?.length) return { miles: d.routes[0].distance / 1609.344, via: "osrm" };
    }
  } catch { /* fall through */ }
  return { miles: haversine(a, b) * 1.25, via: "estimate" };
}

// From home: home→place→home, each leg measured in the direction it's driven.
// From school: only the detour. The family covers school→home, so it's subtracted:
//   school→place + place→home − school→home
async function tripMiles(home: Pt, school: Pt | null, p: Pt) {
  const [out, back, fromSchool, schoolHome] = await Promise.all([
    drive(home, p), drive(p, home), school ? drive(school, p) : null, school ? drive(school, home) : null,
  ]);
  return {
    round_trip_miles: r1(out.miles + back.miles),
    from_school_miles: fromSchool && schoolHome ? r1(Math.max(0, fromSchool.miles + back.miles - schoolHome.miles)) : null,
    via: back.via,
  };
}

async function isMember(req: Request): Promise<boolean> {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  const { data } = await admin.auth.getUser(token);
  if (!data?.user) return false;
  const { data: row } = await admin.from("gas_access").select("user_id").eq("user_id", data.user.id).maybeSingle();
  return !!row;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const body = await req.json().catch(() => ({}));
  // measure_all only recomputes miles from the addresses already saved, so any valid project key may run it.
  // Free-form geocoding is limited to the family login.
  if (body.geocode) {
    if (!(await isMember(req))) return json({ error: "Not allowed" }, 403);
    const g = await geocode(String(body.geocode));
    if (g && g.options.length > 1) return json({ error: AMBIGUOUS }, 409);
    return g ? json(g) : json({ error: "Address not found. Try adding the city and state." }, 404);
  }

  // Measure a one-off address: round trip from home, and extra miles from school (family login only)
  if (body.route_to) {
    if (!(await isMember(req))) return json({ error: "Not allowed" }, 403);
    const { data: s } = await admin.from("gas_settings").select("*").eq("id", 1).single();
    if (s?.home_lat == null) return json({ error: "Home isn't set up yet" }, 400);
    const g = await geocode(String(body.route_to));
    if (!g) return json({ error: "Couldn't find that address. Try adding the city, or enter miles instead." }, 404);
    const home = { lat: s.home_lat, lng: s.home_lng };
    const school = s.school_lat != null ? { lat: s.school_lat, lng: s.school_lng } : null;
    const options = await Promise.all(g.options.map(async (o) => {
      const { round_trip_miles, from_school_miles } = await tripMiles(home, school, o);
      return { lat: o.lat, lng: o.lng, display: o.display, round_trip_miles, from_school_miles };
    }));
    // More than one option means the app must ask which spot it was
    return json({ ...options[0], options });
  }

  if (body.measure_all) {
    const log: string[] = [];
    const { data: s } = await admin.from("gas_settings").select("*").eq("id", 1).single();
    if (!s?.home_address) return json({ error: "Set the home address first" }, 400);

    let home: Pt | null = s.home_lat != null ? { lat: s.home_lat, lng: s.home_lng } : null;
    let school: Pt | null = s.school_lat != null ? { lat: s.school_lat, lng: s.school_lng } : null;
    if (!home || body.force) {
      const g = await geocode(s.home_address);
      if (!g) return json({ error: "Couldn't find the home address on the map" }, 404);
      if (g.options.length > 1) return json({ error: `Home: ${AMBIGUOUS}` }, 409);
      home = g; await admin.from("gas_settings").update({ home_lat: g.lat, home_lng: g.lng }).eq("id", 1);
      log.push(`home: ${g.display} (${g.via})`);
    }
    if (s.school_address && (!school || body.force)) {
      const g = await geocode(s.school_address);
      if (g && g.options.length > 1) log.push(`school: ${AMBIGUOUS}`);
      else if (g) { school = g; await admin.from("gas_settings").update({ school_lat: g.lat, school_lng: g.lng }).eq("id", 1); log.push(`school: ${g.display} (${g.via})`); }
      else log.push("school: not found");
    }

    const { data: places } = await admin.from("gas_destinations").select("*").eq("active", true);
    const results = [];
    for (const p of places || []) {
      const needs = body.force || p.lat == null || !(Number(p.round_trip_miles) > 0) || (school && p.from_school_miles == null);
      if (!needs) { results.push({ name: p.name, round_trip_miles: p.round_trip_miles, from_school_miles: p.from_school_miles, skipped: true }); continue; }
      let pt: Pt | null = p.lat != null && !body.force ? { lat: p.lat, lng: p.lng } : null;
      let found = "";
      if (!pt && p.address) {
        const g = await geocode(p.address);
        if (g && g.options.length > 1) { results.push({ name: p.name, error: AMBIGUOUS }); continue; }
        if (g) { pt = g; found = `${g.display} (${g.via})`; }
      }
      if (!pt) { results.push({ name: p.name, error: "address not found" }); continue; }
      const m = await tripMiles(home!, school, pt);
      const patch: Record<string, unknown> = { lat: pt.lat, lng: pt.lng, round_trip_miles: m.round_trip_miles };
      if (school) patch.from_school_miles = m.from_school_miles;
      await admin.from("gas_destinations").update(patch).eq("id", p.id);
      results.push({ name: p.name, found, route: m.via, ...patch });
    }
    return json({ ok: true, log, places: results });
  }

  return json({ error: "Nothing to do" }, 400);
});
