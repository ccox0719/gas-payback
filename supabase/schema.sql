-- =====================================================================
-- Gas Payback v2 — mileage-based. Supabase schema + row-level security
-- Fresh install: run once in a NEW project (SQL Editor → Run).
-- Owed per month = personal miles ÷ MPG × that month's average gas price
-- =====================================================================

-- ---------- Tables ----------------------------------------------------

create table if not exists public.profiles (
  id           uuid primary key references auth.users(id) on delete cascade,
  display_name text not null,
  role         text not null check (role in ('parent','teen')),
  created_at   timestamptz not null default now()
);

create table if not exists public.settings (
  id            int primary key default 1 check (id = 1),
  home_address  text,
  home_lat      double precision,
  home_lng      double precision,
  mpg           numeric(5,1) not null default 25 check (mpg > 0),
  default_miles numeric(6,1) not null default 10 check (default_miles >= 0),
  updated_at    timestamptz not null default now()
);
insert into public.settings (id) values (1) on conflict (id) do nothing;

-- Saved places with round-trip driving miles from home
create table if not exists public.destinations (
  id               uuid primary key default gen_random_uuid(),
  name             text not null check (length(trim(name)) between 1 and 40),
  address          text,
  lat              double precision,
  lng              double precision,
  round_trip_miles numeric(6,1) not null default 0 check (round_trip_miles >= 0),
  sort_order       int not null default 0,
  active           boolean not null default true,
  created_at       timestamptz not null default now()
);

-- Trips. miles = round trip. source: saved | gps | default | manual
create table if not exists public.trips (
  id                uuid primary key default gen_random_uuid(),
  driver_id         uuid not null references public.profiles(id) on delete cascade,
  kind              text not null check (kind in ('personal','errand')),
  destination_id    uuid references public.destinations(id) on delete set null,
  destination_label text,
  miles             numeric(6,1) check (miles >= 0),
  lat               double precision,
  lng               double precision,
  source            text check (source in ('saved','gps','default','manual')),
  note              text check (note is null or length(note) <= 200),
  trip_at           timestamptz not null default now(),
  month             date not null,
  created_by        uuid not null default auth.uid() references public.profiles(id),
  created_at        timestamptz not null default now()
);
create index if not exists trips_driver_month_idx on public.trips (driver_id, month);

-- One row per teen per month: gas price used + paid status
create table if not exists public.months (
  teen_id      uuid not null references public.profiles(id) on delete cascade,
  month        date not null,
  gas_price    numeric(5,3),
  price_source text not null default 'auto' check (price_source in ('auto','manual')),
  price_weeks  int not null default 0,
  mpg          numeric(5,1),
  paid         boolean not null default false,
  paid_amount  numeric(8,2),
  paid_at      timestamptz,
  paid_by      uuid references public.profiles(id),
  updated_at   timestamptz not null default now(),
  primary key (teen_id, month)
);

-- ---------- Helper -----------------------------------------------------

create or replace function public.is_parent()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'parent');
$$;
revoke all on function public.is_parent() from public;
grant execute on function public.is_parent() to authenticated;

-- ---------- Trip trigger: miles, month, teen guardrails ------------------

create or replace function public.trips_before_write()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_parent boolean := public.is_parent();
  v_dest   public.destinations%rowtype;
  v_default numeric(6,1);
begin
  select default_miles into v_default from public.settings where id = 1;

  if new.destination_id is not null then
    select * into v_dest from public.destinations where id = new.destination_id;
  end if;

  if tg_op = 'INSERT' then
    if not v_parent then
      -- Teen can't backdate or log for someone else
      new.trip_at    := now();
      new.driver_id  := auth.uid();
      new.created_by := auth.uid();
      if v_dest.id is not null then
        new.miles  := v_dest.round_trip_miles;
        new.source := 'saved';
      elsif new.miles is not null and new.miles > 0 then
        new.miles  := least(new.miles, 300);
        new.source := 'gps';
      else
        new.miles  := coalesce(v_default, 0);
        new.source := 'default';
      end if;
    else
      if new.miles is null then
        if v_dest.id is not null then
          new.miles := v_dest.round_trip_miles; new.source := coalesce(new.source, 'saved');
        else
          new.miles := coalesce(v_default, 0);  new.source := coalesce(new.source, 'default');
        end if;
      end if;
      new.source := coalesce(new.source, 'manual');
    end if;

    if v_dest.id is not null then
      new.destination_label := coalesce(nullif(trim(new.destination_label), ''), v_dest.name);
    end if;
  end if;

  new.miles := coalesce(new.miles, 0);
  new.note  := nullif(trim(new.note), '');
  new.destination_label := nullif(trim(new.destination_label), '');
  new.month := date_trunc('month', new.trip_at at time zone 'America/Chicago')::date;
  return new;
end;
$$;

drop trigger if exists trips_before_write on public.trips;
create trigger trips_before_write before insert or update on public.trips
for each row execute function public.trips_before_write();

-- ---------- Monthly summary view (caller's RLS applies) -----------------

create or replace view public.monthly_summary with (security_invoker = true) as
select
  t.driver_id,
  t.month,
  count(*) filter (where t.kind = 'personal')                 as personal_trips,
  count(*) filter (where t.kind = 'errand')                   as family_errands,
  coalesce(sum(t.miles) filter (where t.kind = 'personal'),0) as personal_miles,
  coalesce(sum(t.miles) filter (where t.kind = 'errand'),0)   as errand_miles,
  m.gas_price, m.price_source, m.price_weeks, m.mpg,
  coalesce(m.paid, false) as paid, m.paid_amount, m.paid_at
from public.trips t
left join public.months m on m.teen_id = t.driver_id and m.month = t.month
group by t.driver_id, t.month, m.gas_price, m.price_source, m.price_weeks, m.mpg,
         m.paid, m.paid_amount, m.paid_at;

-- ---------- Row-level security -----------------------------------------

alter table public.profiles     enable row level security;
alter table public.settings     enable row level security;
alter table public.destinations enable row level security;
alter table public.trips        enable row level security;
alter table public.months       enable row level security;

drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated using (true);

drop policy if exists settings_select on public.settings;
create policy settings_select on public.settings for select to authenticated using (true);
drop policy if exists settings_update on public.settings;
create policy settings_update on public.settings for update to authenticated
  using (public.is_parent()) with check (public.is_parent());

drop policy if exists destinations_select on public.destinations;
create policy destinations_select on public.destinations for select to authenticated using (true);
drop policy if exists destinations_insert on public.destinations;
create policy destinations_insert on public.destinations for insert to authenticated with check (public.is_parent());
drop policy if exists destinations_update on public.destinations;
create policy destinations_update on public.destinations for update to authenticated
  using (public.is_parent()) with check (public.is_parent());
drop policy if exists destinations_delete on public.destinations;
create policy destinations_delete on public.destinations for delete to authenticated using (public.is_parent());

drop policy if exists trips_select on public.trips;
create policy trips_select on public.trips for select to authenticated
  using (driver_id = auth.uid() or public.is_parent());
drop policy if exists trips_insert on public.trips;
create policy trips_insert on public.trips for insert to authenticated
  with check (driver_id = auth.uid() or public.is_parent());
drop policy if exists trips_update on public.trips;
create policy trips_update on public.trips for update to authenticated
  using (public.is_parent()) with check (public.is_parent());
-- Teen can undo own trip within 10 minutes; parents anytime
drop policy if exists trips_delete on public.trips;
create policy trips_delete on public.trips for delete to authenticated
  using (public.is_parent() or (driver_id = auth.uid() and created_at > now() - interval '10 minutes'));

drop policy if exists months_select on public.months;
create policy months_select on public.months for select to authenticated
  using (teen_id = auth.uid() or public.is_parent());
drop policy if exists months_insert on public.months;
create policy months_insert on public.months for insert to authenticated with check (public.is_parent());
drop policy if exists months_update on public.months;
create policy months_update on public.months for update to authenticated
  using (public.is_parent()) with check (public.is_parent());
drop policy if exists months_delete on public.months;
create policy months_delete on public.months for delete to authenticated using (public.is_parent());

-- ---------- Grants ------------------------------------------------------

grant select                         on public.profiles        to authenticated;
grant select, update                 on public.settings        to authenticated;
grant select, insert, update, delete on public.destinations    to authenticated;
grant select, insert, update, delete on public.trips           to authenticated;
grant select, insert, update, delete on public.months          to authenticated;
grant select                         on public.monthly_summary to authenticated;
revoke all on public.profiles, public.settings, public.destinations,
              public.trips, public.months, public.monthly_summary from anon;

-- =====================================================================
-- USER SETUP
-- Authentication → Sign In / Providers → Email: sign-ups OFF, confirm email OFF.
-- Authentication → Users → Add user (Auto confirm), password = 6-digit PIN:
--   jaden.gas@example.com, chris.gas@example.com, annie.gas@example.com
-- Then:
-- insert into public.profiles (id, display_name, role)
-- select id, case email when 'jaden.gas@example.com' then 'Jaden'
--                       when 'chris.gas@example.com' then 'Chris' else 'Annie' end,
--        case when email = 'jaden.gas@example.com' then 'teen' else 'parent' end
-- from auth.users where email in ('jaden.gas@example.com','chris.gas@example.com','annie.gas@example.com')
-- on conflict (id) do nothing;
-- =====================================================================
