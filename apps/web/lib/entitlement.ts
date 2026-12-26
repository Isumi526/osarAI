// 契約に基づく機能アクセス判定（サーバー側の砦・§11/§16）。
// クライアントのゲートは体験用。実際のアクセス制限はここ（API）で担保する。
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@osarai/shared/database.types';
import { isSubscriptionUsable, planDef, SUBSCRIPTION_ACCESS_COLUMNS, type PlanDef } from '@osarai/shared';

export interface Entitlement {
  active: boolean;
  status: string | null;
  plan: string | null;
  def: PlanDef | null;
}

export async function getEntitlement(
  supabase: SupabaseClient<Database>,
  userId: string,
): Promise<Entitlement> {
  const { data } = await supabase
    .from('subscriptions')
    .select(`${SUBSCRIPTION_ACCESS_COLUMNS}, plan`)
    .eq('user_id', userId)
    .maybeSingle();
  const status = data?.status ?? null;
  const plan = data?.plan ?? null;
  return { active: isSubscriptionUsable(data), status, plan, def: planDef(plan) };
}
