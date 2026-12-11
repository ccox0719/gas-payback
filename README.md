# Gas Payback

Family PWA for tracking Jaden's personal driving so he pays back gas.

- `index.html` — the app (Supabase JS from CDN). Tables in the shared personal Supabase project, prefixed `gas_`.
- `manifest.webmanifest`, `icon-*.png` — iPhone/Android install icon.
- `supabase/schema.sql` — reference schema; `supabase/functions/gas-price` — monthly EIA Midwest gas average.
- `netlify.toml` — static publish of this folder.

How it works
- One shared family passcode; each phone picks Jaden's view or the parent view once.
- Jaden taps a saved place (one tap = one trip). Trips start from home, or from school if he flips the switch.
- Miles per place are measured once from the saved addresses (home ↔ place, school → place → home).
- Owed = personal miles ÷ MPG × (EIA Midwest monthly average + Ankeny adjustment, default −$0.30/gal).
