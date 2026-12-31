-- walking-analyzer: facility_settings の plan / approved / 回数を
-- ブラウザ（ログイン済みユーザー）から書き換えられないようにする。
--
-- 実行順序:
--   1. 先にこのSQLを Supabase SQL Editor で実行する（1回貼って Run するだけ）
--   2. その後に新しいコード（api/analyze.js 等）を本番に反映する
-- 理由: 新コードは承認済みでない施設の解析を止めるため、先にSQLで
--       運営者（清水さん）の施設を承認済みにしておく必要がある。
--
-- 注意:
--   - 既存のRLSポリシーが別にある場合、このSQLで追加するポリシーと
--     「どちらか通れば許可」になる。列の保護はトリガーが担うので、
--     plan/approved/回数の書き換えは既存ポリシーに関係なく止まる。
--   - 運営者の施設IDは src/App.jsx の SUPER_ADMIN_FACILITY_ID と同じ値。

-- 運営者（清水さん）の施設が承認済みであることを保証する
insert into public.facility_settings (facility_id, approved, plan, monthly_analysis_count)
values ('2744c7ec-3675-4f02-817d-2024de2c5173', true, 'pro', 0)
on conflict (facility_id) do update set approved = true;

-- 列保護トリガー
create or replace function public.protect_facility_settings()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text := coalesce(auth.role(), '');
  v_uid uuid := auth.uid();
begin
  -- サーバー側（service_role）とSQL Editor（postgres等）は制限しない
  if v_role = 'service_role' or v_role = '' then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- 新規登録は必ず未承認・free・回数0から始める
    new.approved := false;
    new.plan := 'free';
    new.monthly_analysis_count := 0;
    new.analysis_month := null;
    return new;
  end if;

  -- UPDATE: plan / 回数はブラウザから変更不可（元の値に戻す）
  new.plan := old.plan;
  new.monthly_analysis_count := old.monthly_analysis_count;
  new.analysis_month := old.analysis_month;

  -- approved は運営者だけが変更できる（承認画面の操作を残すため）
  if v_uid is distinct from '2744c7ec-3675-4f02-817d-2024de2c5173'::uuid then
    new.approved := old.approved;
  end if;

  return new;
end;
$$;

drop trigger if exists protect_facility_settings_trigger on public.facility_settings;
create trigger protect_facility_settings_trigger
  before insert or update on public.facility_settings
  for each row execute function public.protect_facility_settings();

-- RLS（行の見える範囲）。自施設・自施設スタッフ・運営者だけに絞る。
alter table public.facility_settings enable row level security;

drop policy if exists facility_settings_select on public.facility_settings;
create policy facility_settings_select on public.facility_settings
  for select to authenticated
  using (
    facility_id = auth.uid()
    or auth.uid() = '2744c7ec-3675-4f02-817d-2024de2c5173'::uuid
    or exists (
      select 1 from public.staffs s
      where s.facility_id = facility_settings.facility_id
        and s.email = (auth.jwt() ->> 'email')
    )
  );

drop policy if exists facility_settings_insert on public.facility_settings;
create policy facility_settings_insert on public.facility_settings
  for insert to authenticated
  with check (facility_id = auth.uid());

drop policy if exists facility_settings_update on public.facility_settings;
create policy facility_settings_update on public.facility_settings
  for update to authenticated
  using (
    facility_id = auth.uid()
    or auth.uid() = '2744c7ec-3675-4f02-817d-2024de2c5173'::uuid
    or exists (
      select 1 from public.staffs s
      where s.facility_id = facility_settings.facility_id
        and s.email = (auth.jwt() ->> 'email')
    )
  )
  with check (
    facility_id = auth.uid()
    or auth.uid() = '2744c7ec-3675-4f02-817d-2024de2c5173'::uuid
    or exists (
      select 1 from public.staffs s
      where s.facility_id = facility_settings.facility_id
        and s.email = (auth.jwt() ->> 'email')
    )
  );
