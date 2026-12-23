// プラン選択 → Stripe Checkout（§11）。サインアップ後にここへ来る。
// チャネル割引は ?code=<チャネルコード> のように埋め込まれたコードを引き継ぐ。
import { redirect } from 'next/navigation';
import { isSubscriptionUsable, channelDef, SUBSCRIPTION_ACCESS_COLUMNS } from '@osarai/shared';
import { createServerSupabase } from '@/lib/supabase/server';
import { getStripe } from '@/lib/stripe';
import { PlanPicker } from './PlanPicker';

// checkout route(A4対策)と同じ検証: コードは特定プラン向け(Coupon.metadata.plan)。
// ここではphase1のLight固定表示のためlight向けクーポンのみ解決する。
async function resolveAmountOff(code: string): Promise<number | null> {
  try {
    const stripe = getStripe();
    const found = await stripe.promotionCodes.list({ code, active: true, limit: 1 });
    const pc = found.data[0];
    if (!pc || pc.coupon.metadata?.plan !== 'light') return null;
    return pc.coupon.amount_off ?? null;
  } catch {
    return null;
  }
}

export default async function SubscribePage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string }>;
}) {
  const { code } = await searchParams;
  const supabase = await createServerSupabase();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login');

  // 既に有効な契約がある場合はプラン選択を出さない（招待経由の無料memberがサインアップ後に
  // ここへ誘導されてしまい、不要なStripeトライアルを開始できてしまう問題の修正）。
  // past_dueはactive扱いにならないため従来どおりここへ来られる（再決済導線は/billing）。
  const { data: sub } = await supabase
    .from('subscriptions')
    .select(SUBSCRIPTION_ACCESS_COLUMNS)
    .eq('user_id', user.id)
    .maybeSingle<{ status: string | null; trial_end: string | null; stripe_subscription_id: string | null }>();
  // 試用の終わりを過ぎた Stripe の契約の無い「試用中」は使えないので、ここでプランを選び直せる。
  if (isSubscriptionUsable(sub)) redirect('/billing');

  const amountOff = code ? await resolveAmountOff(code) : null;
  // 割引なしの「流入元の記録だけ」のチャネルコード（例: ?code=LL）。
  // profiles.channel_code には signup 時点で保存済み。Stripe には渡さない（割引コードではない）。
  const channel = !amountOff ? channelDef(code) : null;

  return (
    <main style={{ maxWidth: 760, margin: '0 auto', padding: '48px 24px' }}>
      <h1>プランを選ぶ</h1>
      <p style={{ color: '#6b6358' }}>14日間無料。トライアル終了後に自動課金されます。</p>
      {code && channel && (
        <p style={{ color: '#6b6358' }}>{channel.label}からのご登録として記録しました（割引の適用はありません）。</p>
      )}
      {code && !channel && (
        <p style={{ color: amountOff ? 'var(--color-success)' : '#c0392b' }}>
          {amountOff
            ? `割引コード「${code}」適用中（¥${amountOff.toLocaleString()}引き）`
            : `割引コード「${code}」は無効です`}
        </p>
      )}
      <PlanPicker code={channel ? null : (code ?? null)} amountOff={amountOff} />
    </main>
  );
}
