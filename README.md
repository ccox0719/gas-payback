# Gas Payback

Single-file PWA for tracking Jaden's personal driving so he pays back gas.

- `index.html` — the whole app (Supabase JS from CDN). Uses the shared personal Supabase project; tables are prefixed `gas_`.
- Access: one shared family passcode (password of the family login). Each phone picks Jaden's view or the parent view once.
- `supabase/schema.sql` — tables, trigger, view, row-level security. Run once in a new project.
- `supabase/functions/gas-price` — edge function: monthly average of EIA weekly Midwest regular gas (FRED series GASREGMWW).
- `netlify.toml` — static publish of this folder.

Owed for a month = personal round-trip miles ÷ MPG × (EIA Midwest monthly average + Ankeny adjustment, default −$0.30/gal).
