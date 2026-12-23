import { test, expect } from '@playwright/test';
import { isSubscriptionUsable } from '@osarai/shared';

// 試用が終わったのに「試用中」のまま使えていた契約の恒久回帰（2026-12-23）。
// Stripe の契約が無い行は Stripe からの通知で状態が変わらないので、
// 試用の終わり(trial_end)を過ぎたら使えないものとして扱う。
// 正しく試用中の人・有効な人・招待された member は止めない。

const NOW = new Date('2026-12-23T03:00:00.000Z');
const PAST = '2026-09-13T00:00:00.000Z';
const FUTURE = '2027-01-05T00:00:00.000Z';

test.describe('試用の終わりを見る契約判定', () => {
  test('Stripe の契約が無く、試用の終わりを過ぎた試用中は使えない', () => {
    expect(isSubscriptionUsable({ status: 'trialing', trial_end: PAST, stripe_subscription_id: null }, NOW)).toBe(false);
  });

  test('試用の終わりちょうどの時刻で使えなくなる', () => {
    expect(
      isSubscriptionUsable({ status: 'trialing', trial_end: NOW.toISOString(), stripe_subscription_id: null }, NOW),
    ).toBe(false);
  });

  test('Stripe の契約が無くても、試用の終わり前なら使える', () => {
    expect(isSubscriptionUsable({ status: 'trialing', trial_end: FUTURE, stripe_subscription_id: null }, NOW)).toBe(true);
  });

  test('Stripe の契約がある試用中は、試用の終わりを過ぎても Stripe の状態を正とする（通知の遅れで止めない）', () => {
    expect(
      isSubscriptionUsable({ status: 'trialing', trial_end: PAST, stripe_subscription_id: 'sub_test_123' }, NOW),
    ).toBe(true);
  });

  test('試用の終わりが無い試用中は状態だけで判定する', () => {
    expect(isSubscriptionUsable({ status: 'trialing', trial_end: null, stripe_subscription_id: null }, NOW)).toBe(true);
    expect(isSubscriptionUsable({ status: 'trialing' }, NOW)).toBe(true);
  });

  test('有効な契約は試用の終わりの日に関係なく使える', () => {
    expect(isSubscriptionUsable({ status: 'active', trial_end: PAST, stripe_subscription_id: 'sub_test_123' }, NOW)).toBe(true);
    // 招待された member（Stripe を通らない・trial_end 無し）
    expect(isSubscriptionUsable({ status: 'active', trial_end: null, stripe_subscription_id: null }, NOW)).toBe(true);
  });

  test('契約が無い・解約・支払い失敗は使えない（従来どおり）', () => {
    expect(isSubscriptionUsable(null, NOW)).toBe(false);
    expect(isSubscriptionUsable({ status: 'canceled', trial_end: FUTURE }, NOW)).toBe(false);
    expect(isSubscriptionUsable({ status: 'past_due' }, NOW)).toBe(false);
  });

  test('trial_end が読めない値なら止めない（状態で判定）', () => {
    expect(isSubscriptionUsable({ status: 'trialing', trial_end: 'not-a-date', stripe_subscription_id: null }, NOW)).toBe(true);
  });
});
