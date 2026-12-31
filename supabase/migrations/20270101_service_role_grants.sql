-- walking-analyzer: サーバー側API（service_role）が読めるよう権限を付ける。
-- 42501（権限不足）対策。RLSはservice_roleが迂回するが、テーブル権限（GRANT）が
-- 無いと42501になる。anon/authenticated には付けない（画面側はRLSポリシーで制御）。
grant select, insert, update on public.facility_settings to service_role;
grant select on public.staffs to service_role;
grant select on public.patients to service_role;
grant select, insert, update, delete on public.share_tokens to service_role;
