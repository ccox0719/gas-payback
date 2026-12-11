# Gas Payback

Single-file PWA for tracking Jaden's personal driving so he pays back gas.

- `index.html` — the whole app (Supabase JS from CDN). Fill in `CONFIG` at the top.
- `supabase/schema.sql` — tables, trigger, view, row-level security. Run once in a new project.
- `supabase/functions/gas-price` — edge function: monthly average of EIA weekly Midwest regular gas (FRED series GASREGMWW).
- `netlify.toml` — static publish of this folder.

Owed for a month = personal round-trip miles ÷ MPG × that month's average gas price.
