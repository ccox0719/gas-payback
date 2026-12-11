// gas-price — monthly average retail regular gasoline price, Midwest (PADD 2, includes Iowa).
// Source: U.S. EIA weekly survey, via FRED series GASREGMWW (no API key needed).
// POST { "month": "YYYY-MM-01" } → { month, price, weeks, estimate, asOf, region, series }
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SERIES = "GASREGMWW";
const REGION = "Midwest (PADD 2) regular gas, EIA weekly average";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const iso = (d: Date) => d.toISOString().slice(0, 10);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  let month = new URL(req.url).searchParams.get("month");
  if (!month && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    month = body?.month ?? null;
  }
  if (!month || !/^\d{4}-\d{2}-01$/.test(month)) return json({ error: "month must be YYYY-MM-01" }, 400);

  const start = new Date(month + "T00:00:00Z");
  const end = new Date(start); end.setUTCMonth(end.getUTCMonth() + 1);
  const from = new Date(start); from.setUTCDate(from.getUTCDate() - 42);

  const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${SERIES}&cosd=${iso(from)}&coed=${iso(end)}`;
  let text: string;
  try {
    const res = await fetch(url, { headers: { "User-Agent": "gas-payback/1.0" } });
    if (!res.ok) return json({ error: `FRED returned ${res.status}` }, 502);
    text = await res.text();
  } catch (e) {
    return json({ error: "Could not reach FRED", detail: String(e) }, 502);
  }

  const rows = text.trim().split(/\r?\n/).slice(1)
    .map((line) => line.split(","))
    .filter(([d, v]) => d && v && v !== "." && !isNaN(Number(v)))
    .map(([d, v]) => ({ date: d, value: Number(v) }));

  const inMonth = rows.filter((r) => r.date >= iso(start) && r.date < iso(end));
  const now = new Date();
  const isCurrent = now >= start && now < end;

  if (inMonth.length) {
    const avg = inMonth.reduce((a, r) => a + r.value, 0) / inMonth.length;
    return json({
      month, price: Math.round(avg * 1000) / 1000, weeks: inMonth.length,
      estimate: isCurrent, asOf: inMonth[inMonth.length - 1].date, region: REGION, series: SERIES,
    });
  }

  const before = rows.filter((r) => r.date < iso(end));
  if (!before.length) return json({ error: "No price data for that month yet" }, 404);
  const last = before[before.length - 1];
  return json({ month, price: last.value, weeks: 0, estimate: true, asOf: last.date, region: REGION, series: SERIES });
});
