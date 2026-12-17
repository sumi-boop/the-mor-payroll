-- ロールバック: 従業員本人の個人情報・振込口座・年末調整基礎情報(employee_private_profiles)を取り除く。
-- 順序: 本ファイル → 20261217000200 の down → 20261217000100 の down → 20261216000400 の down → 0300 → 0200 → 0100 の down(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217000300_employee_private_profile` で履歴を戻す。
-- 注意: 本人が登録した暗号化済みの個人情報はすべて失われる(元の平文は保存していないため復元できない)。
--       実行前にバックアップと、本人への再入力依頼の段取りが必要。暗号鍵(TALMO_PII_ENCRYPTION_KEY_Vn)は別途安全に保管したまま消さないこと。
DROP TABLE IF EXISTS public.employee_private_profiles;
DROP FUNCTION IF EXISTS app_guard.private_profile_guard();

-- 利用者証明の追加を元に戻す: enter_tenant / enter_tenant_system を 20261216000200 の定義へ戻し(権限は CREATE OR REPLACE で維持される)、
-- current_user_id / user_proof を削除する。表(とそのポリシー)は上で削除済みなので依存は残らない。
CREATE OR REPLACE FUNCTION app_auth.enter_tenant(p_company_id text, p_user_id text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  cur text;
BEGIN
  IF p_company_id IS NULL OR p_company_id = '' OR p_user_id IS NULL OR p_user_id = '' THEN
    RAISE EXCEPTION 'tenant and user are required' USING ERRCODE = '42501';
  END IF;
  cur := app_auth.current_company_id();
  IF cur IS NOT NULL AND cur <> p_company_id THEN
    RAISE EXCEPTION 'tenant switch inside a transaction is not allowed' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.companies WHERE id = p_company_id) THEN
    RAISE EXCEPTION 'unknown tenant' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.users WHERE id = p_user_id AND "companyId" = p_company_id AND "isActive"
  ) THEN
    RAISE EXCEPTION 'user does not belong to tenant' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.company_id', p_company_id, true);
  PERFORM set_config('app.user_id', p_user_id, true);
  PERFORM set_config('app.tenant_proof', app_auth.tenant_proof(p_company_id), true);
  RETURN p_company_id;
END
$$;

CREATE OR REPLACE FUNCTION app_auth.enter_tenant_system(p_company_id text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  cur text;
BEGIN
  IF p_company_id IS NULL OR p_company_id = '' THEN
    RAISE EXCEPTION 'tenant is required' USING ERRCODE = '42501';
  END IF;
  cur := app_auth.current_company_id();
  IF cur IS NOT NULL AND cur <> p_company_id THEN
    RAISE EXCEPTION 'tenant switch inside a transaction is not allowed' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.companies WHERE id = p_company_id) THEN
    RAISE EXCEPTION 'unknown tenant' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.company_id', p_company_id, true);
  PERFORM set_config('app.user_id', '', true);
  PERFORM set_config('app.tenant_proof', app_auth.tenant_proof(p_company_id), true);
  RETURN p_company_id;
END
$$;
DROP FUNCTION IF EXISTS app_auth.current_user_id();
DROP FUNCTION IF EXISTS app_auth.user_proof(text, text);
