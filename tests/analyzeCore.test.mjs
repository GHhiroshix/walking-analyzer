import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideQuota, currentMonthKey } from '../api/_analyzeCore.mjs';

test('decideQuota: 未承認・行なしは止める（fail-closed）', () => {
  assert.equal(decideQuota(null).allowed, false);
  assert.equal(decideQuota({ approved: false, plan: 'free' }).allowed, false);
});

test('decideQuota: freeは月10回まで、月が変わればリセット', () => {
  const now = new Date('2027-01-15T12:00:00+09:00');
  const month = currentMonthKey(now);
  assert.equal(decideQuota({ approved: true, plan: 'free', analysis_month: month, monthly_analysis_count: 9 }, now).nextCount, 10);
  assert.equal(decideQuota({ approved: true, plan: 'free', analysis_month: month, monthly_analysis_count: 10 }, now).allowed, false);
  assert.equal(decideQuota({ approved: true, plan: 'free', analysis_month: '2026-12', monthly_analysis_count: 10 }, now).nextCount, 1);
});

test('decideQuota: proは無制限だが回数は数える', () => {
  const now = new Date('2027-01-15T12:00:00+09:00');
  const d = decideQuota({ approved: true, plan: 'pro', analysis_month: currentMonthKey(now), monthly_analysis_count: 999 }, now);
  assert.equal(d.allowed, true);
  assert.equal(d.nextCount, 1000);
});

import { serviceKeyKind } from '../api/_analyzeCore.mjs';
test('serviceKeyKind: キーの種類判定', () => {
  assert.equal(serviceKeyKind(''), 'missing');
  assert.equal(serviceKeyKind(undefined), 'missing');
  assert.equal(serviceKeyKind('sb_secret_abc'), 'service_role');
  assert.equal(serviceKeyKind('sb_publishable_abc'), 'anon');
  const jwt = (role) => 'h.' + Buffer.from(JSON.stringify({ role })).toString('base64url') + '.s';
  assert.equal(serviceKeyKind(jwt('service_role')), 'service_role');
  assert.equal(serviceKeyKind(jwt('anon')), 'anon');
  assert.equal(serviceKeyKind('not-a-key'), 'unknown');
});
