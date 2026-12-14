import{n as e,t}from"./index-DESdTIC7.js";import{CopyBox as n}from"./PushSetup-DyrYclb4.js";var r=e(),i=`// 公開版のAI窓口（Supabase Edge Function / Deno）。1ファイルで完結（ダッシュボードの Editor に貼ってデプロイできる）。
// 画面から {prompt, images:[{media_type,data(base64)}]} を受け取り、Claude API に渡して {text} を返す。
//
// 料金を勝手に使われないための確かめ（すべてこの中で行う。「Verify JWT」はオフにする）：
//   1. ログインしている人か（Authorization のトークンを Supabase Auth に問い合わせる。公開の鍵だけでは使えない）
//   2. 使ってよい人か（シークレット AI_ALLOWED_EMAILS にメールアドレスがあるか。未設定なら誰も使えない）
//   3. 今日の回数（1人1日 AI_DAILY_LIMIT 回まで。既定30。数えるのは表 ai_usage と関数 ai_take）
//
// シークレット（Edge Functions → Secrets）：
//   ANTHROPIC_API_KEY  … Claude Console で作るAPIキー（画面やチャットには出さない）
//   AI_ALLOWED_EMAILS  … 使える人のメールアドレス（カンマ区切り）
//   AI_DAILY_LIMIT     … 1人1日の回数（任意）
//   AI_MODEL           … claude-opus-5-5（既定）/ claude-sonnet-5-5 / claude-haiku-5-5（任意）
// 自動で入るもの：SUPABASE_URL、SUPABASE_SECRET_KEYS（または SUPABASE_SERVICE_ROLE_KEY）

export const MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] as const;
export type Model = (typeof MODELS)[number];
const MAX_IMAGES = 4;
const MAX_IMAGE_BASE64 = 7_000_000; // 1枚あたり約5MB
const MAX_PROMPT = 60_000;
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export interface Env { get(name: string): string | undefined }
/** Claude API に渡す中身（SDK の beta.messages.create の引数） */
export type ClaudeParams = Record<string, unknown>;
export interface ClaudeResult { stop_reason: string | null; content: { type: string; text?: string }[] }
export interface Deps {
  fetch: typeof fetch;
  /** Claude API を呼ぶ（本番は SDK、テストは偽物）。失敗は status 付きの例外 */
  claude: (params: ClaudeParams) => Promise<ClaudeResult>;
}

const cors = (env: Env) => ({
  'Access-Control-Allow-Origin': env.get('ALLOWED_ORIGIN') ?? '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
});

/** このプロジェクトのサーバー鍵（secret key）。新しい形式と古い形式の両方に対応 */
export function serverKey(env: Env): string | null {
  try {
    const obj = JSON.parse(env.get('SUPABASE_SECRET_KEYS') ?? '{}');
    for (const v of Object.values(obj ?? {})) if (typeof v === 'string' && v) return v;
  } catch { /* 無視 */ }
  return env.get('SUPABASE_SECRET_KEY') || env.get('SUPABASE_SERVICE_ROLE_KEY') || null;
}

export const allowedEmails = (env: Env) =>
  new Set((env.get('AI_ALLOWED_EMAILS') ?? '').split(/[,\\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean));
export const dailyLimit = (env: Env) => {
  const n = Number(env.get('AI_DAILY_LIMIT') ?? '30');
  return Number.isInteger(n) && n > 0 && n <= 1000 ? n : 30;
};
export const modelOf = (env: Env): Model => (MODELS.includes(env.get('AI_MODEL') as Model) ? (env.get('AI_MODEL') as Model) : 'claude-opus-5-5');

/** Claude API への依頼の中身。拒否されたときは別のモデルが自動で引き継ぐ（Haiku は対象外） */
export function claudeParams(model: Model, prompt: string, images: { media_type: string; data: string }[]): ClaudeParams {
  return {
    model,
    max_tokens: 16000,
    output_config: { effort: 'medium' },
    ...(model === 'claude-haiku-5-5' ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }),
    messages: [{
      role: 'user',
      content: [
        ...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } })),
        { type: 'text', text: prompt },
      ],
    }],
  };
}

export async function handle(req: Request, env: Env, deps: Deps): Promise<Response> {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors(env), 'content-type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(env) });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const base = (env.get('SUPABASE_URL') ?? '').replace(/\\/$/, '');
  const key = serverKey(env);
  if (!base || !key) return json({ error: 'not_configured' }, 503);
  if (!env.get('ANTHROPIC_API_KEY')) return json({ error: 'not_configured' }, 503);

  // 1. ログインしている人か
  const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer\\s+/i, '');
  if (!bearer) return json({ error: 'unauthorized' }, 401);
  const u = await deps.fetch(\`\${base}/auth/v1/user\`, { headers: { apikey: key, Authorization: \`Bearer \${bearer}\` } }).catch(() => null);
  if (!u || !u.ok) return json({ error: 'unauthorized' }, 401);
  const user = (await u.json().catch(() => ({}))) as { id?: string; email?: string };
  if (!user.id) return json({ error: 'unauthorized' }, 401);

  // 2. 使ってよい人か
  if (!allowedEmails(env).has((user.email ?? '').toLowerCase())) return json({ error: 'not_allowed' }, 403);

  // 中身の確かめ（回数を数える前に、おかしな依頼は断る）
  let body: { prompt?: unknown; images?: unknown };
  try { body = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt || prompt.length > MAX_PROMPT) return json({ error: 'bad_prompt' }, 400);
  const raw = Array.isArray(body.images) ? body.images : [];
  if (raw.length > MAX_IMAGES) return json({ error: 'too_many_images' }, 400);
  const images: { media_type: string; data: string }[] = [];
  for (const im of raw) {
    const media = (im as { media_type?: unknown })?.media_type;
    const data = (im as { data?: unknown })?.data;
    if (typeof media !== 'string' || !TYPES.has(media) || typeof data !== 'string' || data.length > MAX_IMAGE_BASE64) return json({ error: 'bad_image' }, 400);
    images.push({ media_type: media, data });
  }

  // 3. 今日の回数（数えてから呼ぶ。上限を超えていれば呼ばない）
  const t = await deps.fetch(\`\${base}/rest/v1/rpc/ai_take\`, {
    method: 'POST',
    headers: { apikey: key, Authorization: \`Bearer \${key}\`, 'content-type': 'application/json' },
    body: JSON.stringify({ p_user: user.id, p_limit: dailyLimit(env) }),
  }).catch(() => null);
  if (!t || !t.ok) return json({ error: 'not_configured' }, 503);
  const used = Number(await t.json().catch(() => -1));
  if (!(used > 0)) return json({ error: 'daily_limit', limit: dailyLimit(env) }, 429);

  try {
    const res = await deps.claude(claudeParams(modelOf(env), prompt, images));
    if (res.stop_reason === 'refusal') return json({ error: 'refused' }, 422);
    const text = res.content.flatMap((b) => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : [])).join('');
    return json({ text, truncated: res.stop_reason === 'max_tokens', remaining: Math.max(0, dailyLimit(env) - used) });
  } catch (e) {
    const status = (e as { status?: unknown })?.status;
    if (status === 429) return json({ error: 'rate_limited' }, 429);
    console.error('Claude API error', status, (e as Error)?.message);
    return json({ error: typeof status === 'number' ? 'upstream_error' : 'internal_error' }, typeof status === 'number' ? 502 : 500);
  }
}

// Deno（Supabase）で動くときだけサーバーとして起動する。テスト（Node）では handle だけを使う
const D = (globalThis as { Deno?: { serve(h: (r: Request) => Promise<Response>): void; env: Env } }).Deno;
if (D) {
  let sdk: { beta: { messages: { create(p: ClaudeParams): Promise<ClaudeResult> } } } | null = null;
  const claude = async (p: ClaudeParams) => {
    if (!sdk) {
      // @ts-ignore: npm: の指定は Deno だけが読める（画面側の型チェックでは見つからない）
      const { default: Anthropic } = await import('npm:@anthropic-ai/sdk@1.20.0');
      sdk = new Anthropic() as never; // ANTHROPIC_API_KEY を環境変数から読む
    }
    return sdk!.beta.messages.create(p);
  };
  D.serve((req) => handle(req, D.env, { fetch, claude }));
}
`,a=`-- 公開版のAI（有料）の回数を、1人1日ずつ数える。何度実行しても同じ結果になる。
-- 画面からは読めも書けもしない（AIの窓口の関数が secret key で ai_take を呼ぶだけ）
create table if not exists public.ai_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  day date not null,
  count int not null default 0,
  primary key (user_id, day)
);
alter table public.ai_usage enable row level security;
-- ポリシーは作らない＝ログインした人も含めて誰も直接は触れない

-- 1回分を数える。上限以内なら数えたあとの回数、超えていれば 0 を返す（数えない）
-- 日付は日本時間で区切る
create or replace function public.ai_take(p_user uuid, p_limit int) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into public.ai_usage as u (user_id, day, count)
  values (p_user, (now() at time zone 'Asia/Tokyo')::date, 1)
  on conflict (user_id, day) do update set count = u.count + 1
    where u.count < p_limit
  returning count into n;
  delete from public.ai_usage where day < (now() at time zone 'Asia/Tokyo')::date - 60;
  return coalesce(n, 0);
end $$;
revoke all on function public.ai_take(uuid, int) from public, anon, authenticated;
grant execute on function public.ai_take(uuid, int) to service_role;
`,o=t();function s(e){let t=[...new Set(e.split(/[,\s、，]+/).map(e=>e.trim().toLowerCase()).filter(Boolean))],n=t.filter(e=>/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));return{value:n.join(`,`),bad:t.filter(e=>!n.includes(e))}}function c(){let[e,t]=(0,r.useState)(``),{value:c,bad:l}=s(e);return(0,o.jsxs)(`div`,{className:`setup`,children:[(0,o.jsx)(`h1`,{children:`🤖 公開版のAIの準備（最初に1回だけ）`}),(0,o.jsx)(`p`,{children:`Claude API は使った分だけかかる後払いです。手順の詳しい説明は SHARING_SETUP.md の「9」にあります。`}),(0,o.jsx)(`h2`,{children:`1. Claude Console でAPIキーを作る`}),(0,o.jsxs)(`ol`,{children:[(0,o.jsxs)(`li`,{children:[(0,o.jsx)(`a`,{href:`https://console.anthropic.com/`,target:`_blank`,rel:`noreferrer`,children:`Claude Console`}),` に登録し、「Billing」で支払い方法を登録してクレジットを購入`]}),(0,o.jsxs)(`li`,{children:[`「Settings」→「Limits」で`,(0,o.jsx)(`b`,{children:`月の上限金額`}),`を決める（使いすぎ防止）`]}),(0,o.jsx)(`li`,{children:`「API Keys」→「Create Key」で作り、表示されたキー（sk-ant- で始まる）をコピー`})]}),(0,o.jsx)(`p`,{className:`warn-box`,children:`⚠ APIキーは秘密です。Supabase の画面にだけ貼り付けてください（チャットやメールに貼らない）。`}),(0,o.jsx)(`h2`,{children:`2. Supabase に設定を登録する`}),(0,o.jsx)(`p`,{children:`Supabase の左のメニュー「Edge Functions」→「Secrets」で、次の名前と値を追加して「Save」。`}),(0,o.jsxs)(`ul`,{children:[(0,o.jsxs)(`li`,{children:[(0,o.jsx)(`code`,{children:`ANTHROPIC_API_KEY`}),`：1 でコピーしたAPIキー`]}),(0,o.jsxs)(`li`,{children:[(0,o.jsx)(`code`,{children:`AI_ALLOWED_EMAILS`}),`：AIを使ってよい人のメールアドレス（下で作れます）`]}),(0,o.jsxs)(`li`,{children:[(0,o.jsx)(`code`,{children:`AI_DAILY_LIMIT`}),`（なくてもよい）：1人1日の回数。入れなければ 30`]}),(0,o.jsxs)(`li`,{children:[(0,o.jsx)(`code`,{children:`AI_MODEL`}),`（なくてもよい）：`,(0,o.jsx)(`code`,{children:`claude-opus-5-5`}),`（入れなければこれ）／`,(0,o.jsx)(`code`,{children:`claude-sonnet-5-5`}),`（約半額）／`,(0,o.jsx)(`code`,{children:`claude-haiku-5-5`}),`（とても安い）。あとから書き換えればすぐ切り替わります`]})]}),(0,o.jsxs)(`label`,{className:`field`,children:[`使ってよい人のメールアドレス（1行に1人）`,(0,o.jsx)(`textarea`,{"aria-label":`使ってよい人のメールアドレス`,rows:3,value:e,onChange:e=>t(e.target.value),placeholder:`例：mama@example.com
papa@example.com`})]}),l.length>0&&(0,o.jsxs)(`p`,{className:`warn-box`,role:`alert`,children:[`メールアドレスの形ではないもの：`,l.join(`、`)]}),c&&(0,o.jsx)(n,{label:`AI_ALLOWED_EMAILS の値`,value:c,rows:2}),(0,o.jsx)(`h2`,{children:`3. 回数を数える表を作る`}),(0,o.jsx)(`p`,{children:`「SQL Editor」に貼り付けて「Run」。`}),(0,o.jsx)(n,{label:`回数の表のSQL`,value:a,rows:8}),(0,o.jsx)(`h2`,{children:`4. AIの窓口の関数を作る`}),(0,o.jsxs)(`ol`,{children:[(0,o.jsx)(`li`,{children:`「Edge Functions」→「Deploy a new function」→「Via Editor」`}),(0,o.jsxs)(`li`,{children:[`下の「Function name」を `,(0,o.jsx)(`code`,{children:`ai-schedule`}),` にする（左のファイル名は `,(0,o.jsx)(`code`,{children:`index.ts`}),` のまま）`]}),(0,o.jsx)(`li`,{children:`エディタの中身を全部消して、下のコードを貼り付け →「Deploy function」`}),(0,o.jsxs)(`li`,{children:[`できた関数の設定（Details）で、Verify JWT を`,(0,o.jsx)(`b`,{children:`オフ`}),`にして「Save changes」（確かめは関数の中で行います）`]})]}),(0,o.jsx)(n,{label:`AIの関数のコード`,value:i,rows:8}),(0,o.jsx)(`h2`,{children:`5. 確かめる`}),(0,o.jsx)(`p`,{children:`アプリでログインし、「🤖 AI」→ 文章を入れて「AIで読み取る」。結果が出れば完了です。「このアカウントでは使えません」と出たら 2 のメールアドレスを確認してください。`}),(0,o.jsx)(`p`,{children:(0,o.jsx)(`a`,{href:`./`,children:`← アプリに戻る`})})]})}export{s as allowedValue,c as default};