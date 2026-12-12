// gas-measure — finds addresses on the map and measures driving miles, server-side.
// Geocoding: U.S. Census geocoder (good with rural addresses), falling back to OpenStreetMap Nominatim.
// Routing: OSRM public server; falls back to straight-line × 1.25.
//
// POST { "geocode": "address" }   → { lat, lng, display }
// POST { "route_to": "address" } → { round_trip_miles, from_school_miles, display, lat, lng }
// POST { "measure_all": true }    → fills home/school coordinates and every saved place's
//                                   round_trip_miles (home→place→home) and
//                                   from_school_miles (school→place→home). Returns a summary.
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

async function census(address: string): Promise<(Pt & { display: string }) | null> {
  const u = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=${encodeURIComponent(address)}`;
  try {
    const r = await fetch(u);
    if (!r.ok) return null;
    const m = (await r.json())?.result?.addressMatches?.[0];
    return m ? { lat: Number(m.coordinates.y), lng: Number(m.coordinates.x), display: m.matchedAddress } : null;
  } catch { return null; }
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

async function geocode(address: string) {
  const c = await census(address);
  if (c) return { ...c, via: "census" };
  await sleep(1100);
  const n = await nominatim(address);
  if (n) return { ...n, via: "osm" };
  // Last try: drop the house number (rural numbers are often missing from maps)
  const noNum = address.replace(/^\s*\d+[A-Za-z]?\s+/, "");
  if (noNum !== address) {
    await sleep(1100);
    const n2 = await nominatim(noNum);
    if (n2) return { ...n2, via: "osm-street" };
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
    return g ? json(g) : json({ error: "Address not found. Try adding the city and state." }, 404);
  }

  // Measure a one-off address: home→place→home and school→place→home (family login only)
  if (body.route_to) {
    if (!(await isMember(req))) return json({ error: "Not allowed" }, 403);
    const { data: s } = await admin.from("gas_settings").select("*").eq("id", 1).single();
    if (s?.home_lat == null) return json({ error: "Home isn't set up yet" }, 400);
    const g = await geocode(String(body.route_to));
    if (!g) return json({ error: "Couldn't find that address. Try adding the city, or enter miles instead." }, 404);
    const home = { lat: s.home_lat, lng: s.home_lng };
    const back = await drive(g, home);
    const out: Record<string, unknown> = { lat: g.lat, lng: g.lng, display: g.display, round_trip_miles: r1(back.miles * 2), from_school_miles: null };
    if (s.school_lat != null) out.from_school_miles = r1((await drive({ lat: s.school_lat, lng: s.school_lng }, g)).miles + back.miles);
    return json(out);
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
      home = g; await admin.from("gas_settings").update({ home_lat: g.lat, home_lng: g.lng }).eq("id", 1);
      log.push(`home: ${g.display} (${g.via})`);
    }
    if (s.school_address && (!school || body.force)) {
      const g = await geocode(s.school_address);
      if (g) { school = g; await admin.from("gas_settings").update({ school_lat: g.lat, school_lng: g.lng }).eq("id", 1); log.push(`school: ${g.display} (${g.via})`); }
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
        if (g) { pt = g; found = `${g.display} (${g.via})`; }
      }
      if (!pt) { results.push({ name: p.name, error: "address not found" }); continue; }
      const back = await drive(pt, home!);
      const patch: Record<string, unknown> = { lat: pt.lat, lng: pt.lng, round_trip_miles: r1(back.miles * 2) };
      if (school) { const fromSchool = await drive(school, pt); patch.from_school_miles = r1(fromSchool.miles + back.miles); }
      await admin.from("gas_destinations").update(patch).eq("id", p.id);
      results.push({ name: p.name, found, route: back.via, ...patch });
    }
    return json({ ok: true, log, places: results });
  }

  return json({ error: "Nothing to do" }, 400);
});
