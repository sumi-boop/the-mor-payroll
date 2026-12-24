-- 店舗ごとのシフト表のスタッフ表示順(従業員IDの配列)と、同時保存を検出する版。
-- 空配列は未設定(所属の登録順で表示)なので、既存データの移行は不要。
-- 追加のみ。stores の法人RLSと talmo_app の UPDATE 権限はそのまま使う。
ALTER TABLE public.stores
  ADD COLUMN "staffOrder" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "staffOrderVersion" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT stores_staff_order_check CHECK (jsonb_typeof("staffOrder") = 'array');
