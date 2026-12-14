#!/usr/bin/env node
// ============================================================
//  scripts/rls-audit.mjs
//  決定的 RLS / anon 露出監査 — LLM レビューゲートの機械的二重化。
//  pg_catalog / information_schema を SELECT するだけ（書込・DDL 一切なし）。
//
//  使い方:
//    node scripts/rls-audit.mjs                 # 既定=ローカル/shadow(migration適用済) の report
//    node scripts/rls-audit.mjs --assert        # 違反1件でも非ゼロ終了
//    node scripts/rls-audit.mjs --json          # 機械可読
//    node scripts/rls-audit.mjs --prod-readonly # 本番を読取専用接続で監査(SELECTのみ)
//    node scripts/rls-audit.mjs --db-url=<url>  # 接続先を明示上書き
//
//  接続:
//    既定          = ローカル supabase（postgresql://postgres:postgres@127.0.0.1:54322/postgres）
//    --prod-readonly = .env の SUPABASE_PROD_DB_URL（read-only セッション・SELECTのみ）
//    URL は PG* env に分解して psql に渡す（argv/ログに残さない）。
//
//  判定その1 — anon（allowlist=.kody/accepted.yml の rls-multitenant 系 target を「RLSオフ許容」）:
//    🔴 LEAK（--assert 失敗対象）: allowlist外で「anon/public から到達可能」かつ「RLS無効」
//        → anon キーで PostgREST 越しに全行（＝全テナント）読める実害ライン。
//    🟡 WARN（report のみ・assert は失敗させない）:
//        - allowlist外で RLS無効だが anon 到達不可（service_role等のみ）
//        - allowlist外で anon到達可だが RLS有効＝ポリシーで行フィルタ済（supabaseの通常形）
//    ※ supabase は public 表へ anon に既定 grant を撒くため「anon grant有」単独は実害でない。
//      実害は「anon到達可 × RLS無効」。よって assert はこの積で判定し、両次元は report に必ず出す。
//
//  判定その2 — authenticated（allowlist=rls-authenticated-crosstenant 系 target）:
//    🟠 XTENANT（--assert 失敗対象）: allowlist外で「authenticated に INSERT/UPDATE/DELETE」かつ「RLS無効」
//        → ★ログイン済みの利用者なら誰でも、他テナントの行を書き換え・削除できる実害ライン。
//
//    🟠 XTENANT（同上・2026-10-14 追加）: RLS は有効だが、policy が using(true) / with check(true)
//        （書き込み、または account_id を持つ表の読み取り）や is_admin(auth.uid()) で素通しになっている
//        → 2026-10-13 に本番で schedule_group_shares / subcontractor_edit_logs / dev_updates を見逃した形。
//
//    ★なぜこの次元を足したか（2026-08-15）:
//     この監査は長らく anon と PUBLIC しか見ておらず、authenticated を見る行が1つも無かった。
//     その盲点の下で「RLS無効 × authenticated に書き込み権限」が本番で32表に溜まっていた
//     （accounts / workers / users / settings / daily_reports を含む＝実質アプリ全体）。
//     実証: demo テナントのアカウントで overtime_requests を絞り込み無しに読むと sido の行が全部見え、
//     別テナントのJWTでの PATCH が 204 で通り status=approved に書き換わった。
//     anon が「インターネットの誰でも」なのに対し authenticated は「ログイン中の顧客」で、
//     露出範囲は狭いが原因は同じ（RLSを入れずロール単位で権限を撒いている）。
//     32表は accepted.yml にベースライン登録し、assert は**新規流入だけ**で落とす（anon と同じラチェット）。
// ============================================================

import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const getOpt = (k) => { const a = argv.find((x) => x.startsWith(`${k}=`)); return a ? a.slice(k.length + 1) : null }

const ASSERT = has('--assert')
const JSON_ONLY = has('--json')
const PROD = has('--prod-readonly')
const DB_URL_OVERRIDE = getOpt('--db-url')
// ローカル Supabase の既定DB接続。標準ポートは 54322。
// 別ポートで隔離起動するプロジェクト（例: garage は DB 55322）は .env の LOCAL_DB_URL で上書きする
// （config.toml のポート変更はローカル作業ツリーのみでコミットしない方針＝接続値は gitignore の .env 側に置く）。
const LOCAL_DEFAULT = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'

// ---- .env 読み（値はログに出さない）----
function loadEnv() {
  const env = {}
  try {
    for (const line of readFileSync(join(ROOT, '.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  } catch { /* .env 無しでも override/local/CI で動く */ }
  // ★CI には .env が無い（gitignore対象）。GitHub Actions の secrets は環境変数で来るので、
  //  .env に無ければ process.env から拾う。これが無いと prod-health から呼んだ時に
  //  「.env に SUPABASE_PROD_DB_URL が無い」で即死する（2026-08-15 に CI へ載せる時に判明）。
  for (const k of ['SUPABASE_PROD_DB_URL', 'LOCAL_DB_URL']) {
    if (!env[k] && process.env[k]) env[k] = process.env[k]
  }
  return env
}

// ---- 接続先決定（URL は PG* env に分解＝argv に出さない）----
function resolveConn(env) {
  let url, label, readOnly
  if (DB_URL_OVERRIDE) { url = DB_URL_OVERRIDE; label = 'override'; readOnly = PROD }
  else if (PROD) {
    url = env.SUPABASE_PROD_DB_URL
    if (!url) { console.error('✗ --prod-readonly だが .env に SUPABASE_PROD_DB_URL が無い'); process.exit(2) }
    label = 'PROD(read-only)'; readOnly = true
  } else { url = (env.LOCAL_DB_URL || '').trim() || LOCAL_DEFAULT; label = `local(${new URL(url).port || '5432'})`; readOnly = false }

  let u
  try { u = new URL(url) } catch { console.error('✗ DB URL の形式が不正'); process.exit(2) }
  const pgEnv = {
    PGHOST: u.hostname,
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username || 'postgres'),
    PGPASSWORD: decodeURIComponent(u.password || ''),
    PGDATABASE: (u.pathname || '/postgres').replace(/^\//, '') || 'postgres',
    PGCONNECT_TIMEOUT: '10',
    // read-only は二重防御：セッションを read-only に固定（万一の書込を物理拒否）
    ...(readOnly ? { PGOPTIONS: '-c default_transaction_read_only=on' } : {}),
  }
  if (u.searchParams.get('sslmode')) pgEnv.PGSSLMODE = u.searchParams.get('sslmode')
  return { pgEnv, label, readOnly }
}

function psqlJson(pgEnv, sql) {
  let out
  try {
    out = execFileSync('psql', ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
      env: { ...process.env, ...pgEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e) {
    const msg = (e.stderr || e.message || '').toString().split('\n').filter(Boolean).slice(-3).join(' ')
    console.error(`✗ psql 失敗: ${msg}`)
    process.exit(2)
  }
  try { return JSON.parse(out.trim() || '[]') } catch { console.error('✗ 監査クエリの JSON 解析失敗'); process.exit(2) }
}

// ---- allowlist（既存 accepted.yml を流用＝判定源を共有）----
function loadAllowlist() {
  // rls-multitenant 系      → anon 次元の「RLSオフ許容」テーブル
  // rls-authenticated-crosstenant 系 → authenticated 次元の「越境書き込み許容」テーブル
  // accepted.yml の素朴パース（entries: - rule / target / reason / ticket）。
  const set = new Map()     // target -> {reason, ticket}   … anon 次元
  const authSet = new Map() // target -> {reason, ticket}   … authenticated 次元
  let text
  try { text = readFileSync(join(ROOT, '.kody', 'accepted.yml'), 'utf8') } catch { return { set, authSet } }
  const lines = text.split('\n')
  let cur = null
  for (const raw of lines) {
    const line = raw.replace(/\t/g, '  ')
    const mItem = line.match(/^\s*-\s*rule:\s*(.+?)\s*$/)
    if (mItem) { cur = { rule: strip(mItem[1]) }; continue }
    if (!cur) continue
    const mt = line.match(/^\s*target:\s*(.+?)\s*$/); if (mt) cur.target = strip(mt[1])
    const mr = line.match(/^\s*reason:\s*(.+?)\s*$/); if (mr) cur.reason = strip(mr[1])
    const mk = line.match(/^\s*ticket:\s*(.+?)\s*$/); if (mk) cur.ticket = strip(mk[1])
    if (!cur.rule || !cur.target) continue
    const entry = { reason: cur.reason || '', ticket: cur.ticket || '' }
    // ★先に authenticated を判定する。rls-authenticated-crosstenant は
    //  /rls-multitenant/ に部分一致しないが、順序を明示しておかないと将来ルール名を
    //  変えた時に静かに両方へ入る（＝越境ベースラインが anon 側も免除してしまう）。
    if (/rls-authenticated-crosstenant/.test(cur.rule)) authSet.set(cur.target, entry)
    else if (/rls-multitenant/.test(cur.rule)) set.set(cur.target, entry)
  }
  return { set, authSet }
  function strip(s) { return s.replace(/^["']|["']$/g, '').trim() }
}

const AUDIT_SQL = `
with tbls as (
  select c.oid, c.relname, c.relrowsecurity
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r'
),
pol as ( select polrelid, count(*) n from pg_policy group by polrelid ),
g as (
  select table_name, grantee, string_agg(distinct privilege_type, ',' order by privilege_type) privs
  from information_schema.role_table_grants
  where table_schema = 'public' and grantee in ('anon','PUBLIC','authenticated')
  group by table_name, grantee
),
-- authenticated の「書き込み」権限だけを別に取る。SELECT だけなら越境で読めるにとどまり、
-- 書き換え・削除ができるかどうかが実害の段違いなので分けて判定する。
gw as (
  select table_name, string_agg(distinct privilege_type, ',' order by privilege_type) privs
  from information_schema.role_table_grants
  where table_schema = 'public' and grantee = 'authenticated'
    and privilege_type in ('INSERT','UPDATE','DELETE')
  group by table_name
),
-- ★素通しの policy（2026-10-14 追加）: RLS が有効でも、policy が using(true) / with check(true) や
--  is_admin(auth.uid())（＝auth.users に居れば真）なら、ログインした他社の人がそのまま読める・書ける。
--  2026-10-13 に本番で schedule_group_shares / subcontractor_edit_logs / dev_updates がこれだった。
--  - 書き込み（INSERT/UPDATE/DELETE/ALL）で true … 表を問わず違反
--  - 読み取り（SELECT）で true … account_id を持つ表（＝会社ごとのデータ）だけ違反。
--    account_id の無い全社共通の表は、全員に見せるのが仕様のことがあるので許す（2026-10-14 時点で該当なし）
--  - is_admin(auth.uid()) … どの操作でも違反（名前に反して「ログインしていれば真」）
--  ※拾うのはこの決まった形だけ。auth.uid() is not null のような同じ意味の書き方や、
--    「会社を見ていない EXISTS」（2026-10-13 の attendance_logs の INSERT）は拾えない＝これで素通しが0とは言えない
openpol as (
  select p.tablename,
         string_agg(p.policyname || '(' || p.cmd || ')', ',' order by p.policyname) names
  from pg_policies p
  where p.schemaname = 'public'
    and p.permissive = 'PERMISSIVE'
    and p.roles && array['authenticated','public']::name[]
    and (
      (p.cmd <> 'SELECT' and (p.qual = 'true' or p.with_check = 'true'))
      or (p.cmd in ('SELECT','ALL') and p.qual = 'true' and exists (
            select 1 from information_schema.columns c
            where c.table_schema = 'public' and c.table_name = p.tablename and c.column_name = 'account_id'))
      or coalesce(p.qual, '') ilike '%is_admin(auth.uid())%'
      or coalesce(p.with_check, '') ilike '%is_admin(auth.uid())%'
    )
  group by p.tablename
)
select coalesce(json_agg(json_build_object(
  'table', t.relname,
  'rls', t.relrowsecurity,
  'policies', coalesce(p.n, 0),
  'anon', (select privs from g where g.table_name = t.relname and g.grantee = 'anon'),
  'pub',  (select privs from g where g.table_name = t.relname and g.grantee = 'PUBLIC'),
  'auth', (select privs from g where g.table_name = t.relname and g.grantee = 'authenticated'),
  'authWrite', (select privs from gw where gw.table_name = t.relname),
  'openPolicies', (select names from openpol where openpol.tablename = t.relname)
) order by t.relname), '[]'::json)
from tbls t left join pol p on p.polrelid = t.oid;
`

function classify(rows, allow, authAllow) {
  const out = []
  for (const r of rows) {
    const anonReachable = !!(r.anon || r.pub)
    const allowed = allow.has(r.table)
    let level = 'ok', reason = ''
    if (!r.rls && anonReachable) { level = 'leak'; reason = 'anon到達可 × RLS無効（全テナント読取の恐れ）' }
    else if (!r.rls) { level = 'warn'; reason = 'RLS無効（anon到達不可・service_role等のみ）' }
    else if (anonReachable && r.policies === 0) { level = 'warn'; reason = 'RLS有効だがポリシー0件（実質deny-all／要確認）' }
    if (allowed && level !== 'ok') { reason = `allowlist許容: ${allow.get(r.table).reason || ''}`.trim() }

    // ── authenticated 次元（anon とは独立に判定する）──
    //  RLS が無ければ account_id の絞り込みが一切かからない＝他テナントの行まで書ける。
    const authAllowed = authAllow.has(r.table)
    let authLevel = 'ok', authReason = ''
    if (!r.rls && r.authWrite) {
      authLevel = 'xtenant'
      authReason = `authenticated:${r.authWrite} × RLS無効（ログイン中の他テナント利用者が書換・削除できる）`
    } else if (r.rls && r.openPolicies) {
      authLevel = 'xtenant'
      authReason = `素通しの policy: ${r.openPolicies}（RLS有効でも、ログイン中の他テナント利用者が読める・書ける）`
    }
    if (authAllowed && authLevel !== 'ok') {
      authReason = `allowlist許容: ${authAllow.get(r.table).reason || ''}`.trim()
    }
    out.push({ ...r, anonReachable, allowed, level, reason, authAllowed, authLevel, authReason })
  }
  return out
}

// ---- 実行 ----
const env = loadEnv()
const { pgEnv, label } = resolveConn(env)
const { set: allow, authSet: authAllow } = loadAllowlist()
const rows = psqlJson(pgEnv, AUDIT_SQL)
const classified = classify(rows, allow, authAllow)

const leaks = classified.filter((r) => r.level === 'leak' && !r.allowed)
const warns = classified.filter((r) => r.level === 'warn' && !r.allowed)
const allowedHits = classified.filter((r) => r.allowed && r.level !== 'ok')
const xtenants = classified.filter((r) => r.authLevel === 'xtenant' && !r.authAllowed)
const authAllowedHits = classified.filter((r) => r.authAllowed && r.authLevel !== 'ok')

const summary = {
  target: label,
  total: classified.length,
  violations: leaks.length + xtenants.length,
  anon_violations: leaks.length,
  authenticated_violations: xtenants.length,
  warnings: warns.length,
  allowlisted: allowedHits.length + authAllowedHits.length,
  verdict: (leaks.length + xtenants.length) === 0 ? 'pass' : 'block',
  leaks: leaks.map((r) => ({ table: r.table, rls: r.rls, anon: r.anon, pub: r.pub, reason: r.reason })),
  xtenant: xtenants.map((r) => ({ table: r.table, rls: r.rls, authWrite: r.authWrite, reason: r.authReason })),
  warns: warns.map((r) => ({ table: r.table, rls: r.rls, anon: r.anon, reason: r.reason })),
  allowlisted_hits: allowedHits.map((r) => ({ table: r.table, reason: r.reason })),
  authenticated_allowlisted_hits: authAllowedHits.map((r) => ({ table: r.table, reason: r.authReason })),
  tables: classified.map((r) => ({
    table: r.table, rls: r.rls, policies: r.policies,
    anon: r.anon || null, pub: r.pub || null, authWrite: r.authWrite || null,
    level: r.allowed ? 'allow' : r.level,
    authLevel: r.authAllowed ? 'allow' : r.authLevel,
  })),
}

if (JSON_ONLY) {
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
} else {
  const mark = (r) => r.allowed ? '⚪allow' : r.level === 'leak' ? '🔴LEAK' : r.level === 'warn' ? '🟡warn' : '🟢ok'
  const authMark = (r) => r.authAllowed ? '⚪' : r.authLevel === 'xtenant' ? '🟠' : '・'
  console.log(`\n📋 RLS 監査（anon / authenticated） — ${label}  (public 表 ${summary.total}件)`)
  console.log('─'.repeat(96))
  console.log(['  状態', 'テーブル'.padEnd(28), 'RLS', 'pol', '越', 'grant'].join(' '))
  for (const r of classified) {
    const grant = [
      r.anon ? `anon:${r.anon}` : null,
      r.pub ? `PUBLIC:${r.pub}` : null,
      r.authWrite ? `auth-w:${r.authWrite}` : null,
    ].filter(Boolean).join(' ') || '—'
    console.log(['  ' + mark(r).padEnd(7), r.table.padEnd(28), (r.rls ? 'on ' : 'OFF'), String(r.policies).padStart(2) + ' ', authMark(r) + ' ', grant].join(' '))
  }
  console.log('─'.repeat(96))
  console.log(`🔴 LEAK(anon違反): ${leaks.length}　🟠 XTENANT(authenticated越境違反): ${xtenants.length}　🟡 warn: ${warns.length}　⚪ allowlist許容: ${allowedHits.length + authAllowedHits.length}`)
  if (leaks.length) {
    console.log('\n🔴 違反（allowlist外・anon到達可×RLS無効）:')
    for (const r of leaks) console.log(`   - ${r.table} … ${r.reason}`)
  }
  if (xtenants.length) {
    console.log('\n🟠 違反（allowlist外・authenticated書込可×RLS無効＝他テナントの行を書換・削除できる）:')
    for (const r of xtenants) console.log(`   - ${r.table} … ${r.authReason}`)
  }
  if (warns.length) {
    console.log('\n🟡 warn（report のみ・assert非対象）:')
    for (const r of warns) console.log(`   - ${r.table} … ${r.reason}`)
  }
  if (allowedHits.length) {
    console.log('\n⚪ allowlist で許容中（anon次元・accepted.yml で追跡）:')
    for (const r of allowedHits) console.log(`   - ${r.table} … ${r.reason}`)
  }
  if (authAllowedHits.length) {
    console.log(`\n⚪ allowlist で許容中（authenticated越境・${authAllowedHits.length}件・accepted.yml で追跡）`)
    console.log('   ※ ベースライン。1件ずつRLS化していく対象で、ここが0になるのがゴール。')
  }
  console.log(`\nverdict: ${summary.verdict}\n`)
}

// ★anon と authenticated の**どちらか**に allowlist 外の違反があれば落とす。
//  片方だけ見ていたのが 2026-08-15 に32表の越境書き込みを見逃した原因なので、両方で assert する。
if (ASSERT && (leaks.length + xtenants.length) > 0) process.exit(1)
process.exit(0)
