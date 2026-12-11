-- =====================================================================
-- Gas Payback — Supabase schema (shared personal project, gas_ prefix)
-- Access model: ONE shared family login (passcode = password). Every row is
-- readable/writable only by accounts listed in gas_access. Jaden vs parent
-- view is chosen per device in the app (minimal protection by design).
-- Owed per month = personal miles ÷ MPG × that month's average gas price
-- =====================================================================

create table if not exists public.gas_access (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.gas_profiles (
  id           uuid primary key default gen_random_uuid(),
  display_name text not null,
  role         text not null check (role in ('parent','teen')),
  created_at   timestamptz not null default now()
);

create table if not exists public.gas_settings (
  id            int primary key default 1 check (id = 1),
  home_address  text,
  home_lat      double precision,
  home_lng      double precision,
  mpg           numeric(5,1) not null default 25 check (mpg > 0),
  default_miles numeric(6,1) not null default 10 check (default_miles >= 0),
  price_adjust  numeric(4,2) not null default -0.30 check (price_adjust between -2 and 2), -- $/gal vs Midwest avg (Ankeny)
  updated_at    timestamptz not null default now()
);
insert into public.gas_settings (id) values (1) on conflict (id) do nothing;

create table if not exists public.gas_destinations (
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

-- miles = round trip. source: saved | gps | default | manual
create table if not exists public.gas_trips (
  id                uuid primary key default gen_random_uuid(),
  driver_id         uuid not null references public.gas_profiles(id) on delete cascade,
  kind              text not null check (kind in ('personal','errand')),
  destination_id    uuid references public.gas_destinations(id) on delete set null,
  destination_label text,
  miles             numeric(6,1) check (miles >= 0),
  lat               double precision,
  lng               double precision,
  source            text check (source in ('saved','gps','default','manual')),
  note              text check (note is null or length(note) <= 200),
  trip_at           timestamptz not null default now(),
  month             date not null,
  created_at        timestamptz not null default now()
);
create index if not exists gas_trips_driver_month_idx on public.gas_trips (driver_id, month);

create table if not exists public.gas_months (
  teen_id      uuid not null references public.gas_profiles(id) on delete cascade,
  month        date not null,
  gas_price    numeric(5,3),
  price_source text not null default 'auto' check (price_source in ('auto','manual')),
  price_weeks  int not null default 0,
  mpg          numeric(5,1),
  paid         boolean not null default false,
  paid_amount  numeric(8,2),
  paid_at      timestamptz,
  updated_at   timestamptz not null default now(),
  primary key (teen_id, month)
);

create or replace function public.gas_is_member()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.gas_access where user_id = auth.uid());
$$;
revoke all on function public.gas_is_member() from public, anon;
grant execute on function public.gas_is_member() to authenticated;

-- Fill miles + month; cap GPS miles
create or replace function public.gas_trips_before_write()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_dest    public.gas_destinations%rowtype;
  v_default numeric(6,1);
begin
  if new.destination_id is not null then
    select * into v_dest from public.gas_destinations where id = new.destination_id;
  end if;

  if tg_op = 'INSERT' then
    if new.miles is null then
      if v_dest.id is not null then
        new.miles := v_dest.round_trip_miles; new.source := coalesce(new.source, 'saved');
      else
        select default_miles into v_default from public.gas_settings where id = 1;
        new.miles := coalesce(v_default, 0); new.source := 'default';
      end if;
    else
      new.source := coalesce(new.source, 'gps');
      if new.source = 'gps' then new.miles := least(new.miles, 300); end if;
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
revoke all on function public.gas_trips_before_write() from public, anon;

drop trigger if exists gas_trips_before_write on public.gas_trips;
create trigger gas_trips_before_write before insert or update on public.gas_trips
for each row execute function public.gas_trips_before_write();

create or replace view public.gas_monthly_summary with (security_invoker = true) as
select
  t.driver_id,
  t.month,
  count(*) filter (where t.kind = 'personal')                 as personal_trips,
  count(*) filter (where t.kind = 'errand')                   as family_errands,
  coalesce(sum(t.miles) filter (where t.kind = 'personal'),0) as personal_miles,
  coalesce(sum(t.miles) filter (where t.kind = 'errand'),0)   as errand_miles,
  m.gas_price, m.price_source, m.price_weeks, m.mpg,
  coalesce(m.paid, false) as paid, m.paid_amount, m.paid_at
from public.gas_trips t
left join public.gas_months m on m.teen_id = t.driver_id and m.month = t.month
group by t.driver_id, t.month, m.gas_price, m.price_source, m.price_weeks, m.mpg,
         m.paid, m.paid_amount, m.paid_at;

-- RLS: family account only
alter table public.gas_access       enable row level security;
alter table public.gas_profiles     enable row level security;
alter table public.gas_settings     enable row level security;
alter table public.gas_destinations enable row level security;
alter table public.gas_trips        enable row level security;
alter table public.gas_months       enable row level security;

drop policy if exists gas_access_self on public.gas_access;
create policy gas_access_self on public.gas_access for select to authenticated using (user_id = auth.uid());

drop policy if exists gas_family on public.gas_profiles;
create policy gas_family on public.gas_profiles for all to authenticated
  using (public.gas_is_member()) with check (public.gas_is_member());
drop policy if exists gas_family on public.gas_settings;
create policy gas_family on public.gas_settings for all to authenticated
  using (public.gas_is_member()) with check (public.gas_is_member());
drop policy if exists gas_family on public.gas_destinations;
create policy gas_family on public.gas_destinations for all to authenticated
  using (public.gas_is_member()) with check (public.gas_is_member());
drop policy if exists gas_family on public.gas_trips;
create policy gas_family on public.gas_trips for all to authenticated
  using (public.gas_is_member()) with check (public.gas_is_member());
drop policy if exists gas_family on public.gas_months;
create policy gas_family on public.gas_months for all to authenticated
  using (public.gas_is_member()) with check (public.gas_is_member());

grant select                         on public.gas_access          to authenticated;
grant select                         on public.gas_profiles        to authenticated;
grant select, update                 on public.gas_settings        to authenticated;
grant select, insert, update, delete on public.gas_destinations    to authenticated;
grant select, insert, update, delete on public.gas_trips           to authenticated;
grant select, insert, update, delete on public.gas_months          to authenticated;
grant select                         on public.gas_monthly_summary to authenticated;
revoke all on public.gas_access, public.gas_profiles, public.gas_settings, public.gas_destinations,
              public.gas_trips, public.gas_months, public.gas_monthly_summary from anon;

comment on table public.gas_access       is 'Owner: Gas Payback. Source: ccox0719/bones (gas-payback). Auth accounts allowed into the app. Other applications must not modify this resource.';
comment on table public.gas_profiles     is 'Owner: Gas Payback. Source: ccox0719/bones (gas-payback). People (not logins). Other applications must not modify this resource.';
comment on table public.gas_settings     is 'Owner: Gas Payback. Source: ccox0719/bones (gas-payback). Other applications must not modify this resource.';
comment on table public.gas_destinations is 'Owner: Gas Payback. Source: ccox0719/bones (gas-payback). Other applications must not modify this resource.';
comment on table public.gas_trips        is 'Owner: Gas Payback. Source: ccox0719/bones (gas-payback). Teen driving log. Other applications must not modify this resource.';
comment on table public.gas_months       is 'Owner: Gas Payback. Source: ccox0719/bones (gas-payback). Monthly gas price + paid status. Other applications must not modify this resource.';

insert into public.gas_profiles (display_name, role)
select * from (values ('Jaden','teen'), ('Chris','parent'), ('Annie','parent')) v(display_name, role)
where not exists (select 1 from public.gas_profiles);
