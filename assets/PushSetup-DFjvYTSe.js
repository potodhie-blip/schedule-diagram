import{n as e,t}from"./index-Cz33p2bi.js";var n=e(),r=`// 通知を送る関数（Supabase Edge Function / Deno）。1ファイルだけで動くので、ダッシュボードのエディタに貼り付けてデプロイできる。
//
// ・GET                      … 画面が通知の登録に使う「公開鍵」を返す（秘密ではない）
// ・POST（定時実行から）       … 予定の前（予定ごとの指定、なければ端末ごとの 5〜60分前）と朝のまとめを送る。apikey ヘッダーにプロジェクトの secret key が必要
// ・POST {test:true}（画面から）… ログイン中の人の端末に、テスト通知を1つ送る
// ・GET ?arrive=店の種類&key=合言葉（iPhone のショートカット「到着」から）… その人の準備リストで、その店で買えそうな物を通知する
//   &test=1 を付けると、買う物がなくても確認用の通知を送る。合言葉は準備タブで作る（表 arrive_keys にハッシュだけを保存）
//
// 必要な設定（Edge Functions → Secrets）
//   VAPID_KEYS … アプリの「通知の準備」画面（?setup=push）で作った値 {"publicKey","privateJWK","subject"}
// 自動で入るもの：SUPABASE_URL、SUPABASE_SECRET_KEYS（または SUPABASE_SERVICE_ROLE_KEY）
// 「Verify JWT」はオフにする（定時実行は secret key、画面はログインのトークンで、この中で確かめる）
// 暗号化（RFC 8291 aes128gcm）と送信元の署名（VAPID, RFC 8292）は標準の WebCrypto だけで行う（追加のライブラリなし）

export interface Sub {
  id: string; user_id: string; endpoint: string; p256dh: string; auth: string;
  tz: string; remind_min: number; morning: string | null;
}
export interface ItemRow {
  schedule_id: string; id: string;
  data: { date?: unknown; start?: unknown; end?: unknown; title?: unknown; cautions?: unknown; todos?: unknown; assignee?: unknown; notify?: unknown; remind?: unknown; reminds?: unknown; allDay?: unknown; morning?: unknown };
}
/** notify_name は「自分の担当名」（古いデータベースには無い） */
export interface Member { user_id: string; schedule_id: string; notify_name?: string }
/** notify_default は予定に指定がないときの扱い（古いデータベースには無い＝全員）。notify_morning は朝のまとめのきまり（null・無い＝前の通知と同じ） */
export interface ScheduleRow { id: string; name: string; notify_default?: string; notify_morning?: string | null }
export type NotifyRule = 'all' | 'assignee' | 'off';
const RULES: NotifyRule[] = ['all', 'assignee', 'off'];
const asRule = (v: unknown): NotifyRule | undefined => (RULES.includes(v as NotifyRule) ? (v as NotifyRule) : undefined);
export interface Payload { title: string; body: string; tag: string; url: string; date?: string }
export interface Note { sub: Sub; key: string; payload: Payload; ttl: number }

// ---------- 時刻の計算（その人のタイムゾーンで） ----------
const pad = (n: number) => String(n).padStart(2, '0');
export const hm = (min: number) => \`\${Math.floor(min / 60)}:\${pad(min % 60)}\`;

export function localClock(now: Date, tz: string): { date: string; min: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  } catch {
    return localClock(now, 'Asia/Tokyo');
  }
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? '0';
  return { date: \`\${g('year')}-\${g('month')}-\${g('day')}\`, min: Number(g('hour')) * 60 + Number(g('minute')) };
}

const DATE_RE = /^\\d{4}-\\d{2}-\\d{2}$/;
const dayNum = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / 86_400_000;
export const addDay = (d: string, n: number) => new Date((dayNum(d) + n) * 86_400_000).toISOString().slice(0, 10);

interface Item { scheduleId: string; id: string; date: string; start: number; end: number; title: string; cautions: string[]; todos: { text: string; done: boolean }[]; assignee: string; notify?: NotifyRule; leads?: number[]; allDay?: boolean; morning?: NotifyRule }
/** 予定ごとの「何分前」（0=ちょうど〜1日前） */
const REMINDS = [0, 5, 10, 15, 30, 60, 120, 180, 1440];
/** 予定ごとの「何分前」（いくつでも。古い形 remind も読む）。大きい順 */
function leadsOf(d: ItemRow['data']): number[] | null {
  const list = Array.isArray(d.reminds) ? d.reminds.filter((m): m is number => REMINDS.includes(m as number)) : [];
  if (list.length) return [...new Set(list)].sort((a, b) => b - a);
  return REMINDS.includes(d.remind as number) ? [d.remind as number] : null;
}
function toItem(r: ItemRow): Item | null {
  const d = r.data ?? {};
  if (typeof d.date !== 'string' || !DATE_RE.test(d.date)) return null;
  if (typeof d.start !== 'number' || typeof d.end !== 'number' || typeof d.title !== 'string') return null;
  const cautions = Array.isArray(d.cautions) ? d.cautions.filter((c): c is string => typeof c === 'string' && c.trim() !== '') : [];
  const todos = Array.isArray(d.todos)
    ? d.todos.filter((t): t is { text: string; done: boolean } => !!t && typeof (t as { text?: unknown }).text === 'string').map((t) => ({ text: t.text, done: !!t.done }))
    : [];
  const assignee = typeof d.assignee === 'string' ? d.assignee.trim() : '';
  return { scheduleId: r.schedule_id, id: r.id, date: d.date, start: d.start, end: d.end, title: d.title.trim() || '（名前なし）', cautions, todos, assignee, notify: asRule(d.notify), morning: asRule(d.morning), allDay: d.allDay === true, ...(leadsOf(d) ? { leads: leadsOf(d)! } : {}) };
}

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** 「今から」「10分後」「2時間後」「明日」 */
export function untilText(until: number): string {
  if (until <= 0) return '今から';
  if (until >= 1440 - 30) return '明日';
  if (until >= 60 && until % 60 === 0) return \`\${until / 60}時間後\`;
  if (until >= 60) return \`\${Math.floor(until / 60)}時間\${until % 60}分後\`;
  return \`\${until}分後\`;
}

/** 予定の前の通知の文面 */
export function beforePayload(it: Item, until: number, scheduleName: string | null): Payload {
  const lines = [\`\${hm(it.start)}〜\${hm(it.end)}\${scheduleName ? \`（\${scheduleName}）\` : ''}\`];
  for (const c of it.cautions.slice(0, 3)) lines.push(\`⚠ \${cut(c, 40)}\`);
  for (const t of it.todos.filter((t) => !t.done).slice(0, 3)) lines.push(\`□ \${cut(t.text, 40)}\`);
  return {
    title: cut(\`\${untilText(until)}：\${it.title}\`, 60),
    body: cut(lines.join('\\n'), 400),
    tag: \`b-\${it.scheduleId}-\${it.id}\`.slice(0, 120),
    url: \`./?date=\${it.date}\`,
    date: it.date,
  };
}

/** 朝のまとめの文面 */
export function morningPayload(date: string, items: Item[], prepLines: string[] = []): Payload {
  const cautions = items.reduce((n, i) => n + i.cautions.length, 0);
  const todos = items.flatMap((i) => i.todos);
  const head = [cautions ? \`⚠ 注意点 \${cautions}件\` : '', todos.length ? \`□ やること \${todos.filter((t) => t.done).length}/\${todos.length}\` : ''].filter(Boolean).join('・');
  const shown = items.slice(0, 6).map((i) => \`\${i.allDay ? '終日' : hm(i.start)} \${cut(i.title, 24)}\${i.cautions.length ? ' ⚠' : ''}\`);
  if (items.length > 6) shown.push(\`ほか \${items.length - 6}件\`);
  return {
    title: items.length ? \`今日の予定 \${items.length}件（\${Number(date.slice(5, 7))}/\${Number(date.slice(8, 10))}）\` : \`準備のお知らせ（\${Number(date.slice(5, 7))}/\${Number(date.slice(8, 10))}）\`,
    body: cut([head, ...shown, ...prepLines].filter(Boolean).join('\\n'), 400),
    tag: \`m-\${date}\`,
    url: \`./?date=\${date}\`,
    date,
  };
}

/** いま送るべき通知を選ぶ（送信済みは sent に \`\${購読id}|\${key}\` で入っている） */
/**
 * その予定を、この人（user）に知らせるか。
 * 予定の指定 → なければスケジュールのきまり → それも無ければ全員。
 * 「担当者だけ」は、担当欄と同じ担当名を選んだメンバーにだけ届く。担当欄が空、
 * または誰もその担当名を選んでいないときは、届かない人が出ないよう全員に知らせる。
 */
export function shouldNotify(it: Item, userId: string, members: Member[], rule: NotifyRule | undefined): boolean {
  const r = it.notify ?? rule ?? 'all';
  if (r === 'off') return false;
  if (r === 'all' || !it.assignee) return true;
  const owners = members.filter((m) => m.schedule_id === it.scheduleId && (m.notify_name ?? '').trim() === it.assignee);
  return owners.length === 0 || owners.some((m) => m.user_id === userId);
}

/** 朝のまとめのきまり：予定の指定 → スケジュールの朝のきまり → 前の通知と同じ（予定の通知 → スケジュールのきまり） */
export function morningRuleOf(it: Item, morningDefault: NotifyRule | undefined, rule: NotifyRule | undefined): NotifyRule | undefined {
  return it.morning ?? morningDefault ?? it.notify ?? rule;
}

export function planNotifications(now: Date, subs: Sub[], members: Member[], schedules: ScheduleRow[], rows: ItemRow[], sent: Set<string>, prepRows: PrepRow[] = []): Note[] {
  const items = rows.map(toItem).filter((x): x is Item => x !== null);
  const names = new Map(schedules.map((s) => [s.id, s.name]));
  const rules = new Map(schedules.map((s) => [s.id, asRule(s.notify_default)]));
  const mornings = new Map(schedules.map((s) => [s.id, asRule(s.notify_morning)]));
  const notes: Note[] = [];
  for (const sub of subs) {
    const mine = new Set(members.filter((m) => m.user_id === sub.user_id).map((m) => m.schedule_id));
    if (mine.size === 0) continue;
    const showName = mine.size > 1;
    const sorted = items.filter((i) => mine.has(i.scheduleId)).sort((a, b) => a.date.localeCompare(b.date) || a.start - b.start);
    const my = sorted.filter((i) => shouldNotify(i, sub.user_id, members, rules.get(i.scheduleId)));
    const myMorning = sorted.filter((i) => shouldNotify({ ...i, notify: morningRuleOf(i, mornings.get(i.scheduleId), undefined) }, sub.user_id, members, rules.get(i.scheduleId)));
    const clock = localClock(now, sub.tz);
    const push = (key: string, payload: Payload, ttl: number) => { if (!sent.has(\`\${sub.id}|\${key}\`)) notes.push({ sub, key, payload, ttl }); };

    // 予定ごとの「何分前」（いくつでも）があればそれを、なければこの端末の設定（0＝知らせない）を使う。終日の予定は朝のまとめだけ
    for (const it of my) {
      if (it.allDay) continue;
      const until = (dayNum(it.date) - dayNum(clock.date)) * 1440 + it.start - clock.min;
      if (until < 0) continue;
      if (!it.leads) {
        if (sub.remind_min > 0 && until <= sub.remind_min) push(\`b:\${it.scheduleId}:\${it.id}:\${it.date}:\${it.start}\`, beforePayload(it, until, showName ? names.get(it.scheduleId) ?? null : null), 30 * 60);
        continue;
      }
      // 大きい順。いまの残り時間が「この回」と「次の回」の間にある回だけ送る（後から作った予定で一度に何通も来ないように）
      it.leads.forEach((lead, k) => {
        const next = it.leads![k + 1];
        if (until > lead || (next !== undefined && until <= next)) return;
        push(\`b:\${it.scheduleId}:\${it.id}:\${it.date}:\${it.start}:\${lead}\`, beforePayload(it, until, showName ? names.get(it.scheduleId) ?? null : null), 30 * 60);
      });
    }
    if (sub.morning && /^\\d{2}:\\d{2}$/.test(sub.morning)) {
      const at = Number(sub.morning.slice(0, 2)) * 60 + Number(sub.morning.slice(3, 5));
      if (clock.min >= at && clock.min < at + 60) {
        const today = myMorning.filter((i) => i.date === clock.date);
        const preps = prepMorningLines(prepRows.filter((r) => mine.has(r.schedule_id)), clock.date);
        if (today.length > 0 || preps.length > 0) push(\`m:\${clock.date}\`, morningPayload(clock.date, today, preps), 3 * 3600);
      }
    }
    for (const n of prepAlertNotes(prepRows.filter((r) => mine.has(r.schedule_id)), clock, sub.user_id, members)) push(n.key, n.payload, 6 * 3600);
  }
  return notes;
}

/** 予定を読み込む日付（各端末の「今日」と「明日」） */
export function datesToLoad(now: Date, subs: Sub[]): string[] {
  const s = new Set<string>();
  for (const sub of subs) { const d = localClock(now, sub.tz).date; s.add(d); s.add(addDay(d, 1)); }
  return [...s].sort();
}

// ---------- 準備リスト（src/model/prep.ts と同じ対応表。テストで一致を確かめている） ----------
export type ShopKind = 'clothes' | 'shoes' | 'supermarket' | 'convenience' | 'drugstore' | 'electronics' | 'variety' | 'stationery';
export const SHOP_NAMES: Record<ShopKind, string> = {
  clothes: '衣料品店', shoes: '靴屋', supermarket: 'スーパー', convenience: 'コンビニ', drugstore: 'ドラッグストア',
  electronics: '家電量販店', variety: '100円ショップ・雑貨店', stationery: '文房具店',
};
export const CATEGORY_SHOPS: Record<string, { counter: string; shops: ShopKind[] }> = {
  clothes: { counter: '枚', shops: ['clothes', 'variety'] },
  shoes: { counter: '足', shops: ['shoes', 'clothes', 'convenience'] },
  food: { counter: '個', shops: ['supermarket', 'convenience'] },
  drink: { counter: '本', shops: ['supermarket', 'convenience'] },
  daily: { counter: '本', shops: ['drugstore', 'convenience', 'variety'] },
  medicine: { counter: '箱', shops: ['drugstore'] },
  paper: { counter: '枚', shops: ['stationery', 'convenience'] },
  device: { counter: '台', shops: ['electronics'] },
  cable: { counter: '本', shops: ['electronics', 'convenience', 'variety'] },
  money: { counter: '枚', shops: [] },
  other: { counter: '個', shops: ['variety', 'supermarket'] },
};
export interface PrepRow { schedule_id: string; id: string; data: { title?: unknown; due?: unknown; entries?: unknown; alerts?: unknown; kind?: unknown } }
interface PrepItem { id?: string; name: string; category: string; qty: number; counter?: string; state: string; assignee?: string; by?: string; fromPrep?: string }
interface PrepAlert { days: number; at: string }
interface Prep { scheduleId: string; id: string; title: string; due: string; entries: PrepItem[]; alerts: PrepAlert[]; shopping: boolean }

function toPrep(r: PrepRow): Prep | null {
  const d = r.data ?? {};
  if (typeof d.title !== 'string' || typeof d.due !== 'string' || !/^\\d{4}-\\d{2}-\\d{2}$/.test(d.due)) return null;
  const entries = (Array.isArray(d.entries) ? d.entries : []).flatMap((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    if (typeof o.name !== 'string' || !o.name.trim()) return [];
    const category = typeof o.category === 'string' && o.category in CATEGORY_SHOPS ? o.category : 'other';
    return [{
      name: o.name.trim().slice(0, 60), category, qty: typeof o.qty === 'number' && o.qty >= 1 ? Math.round(o.qty) : 1,
      counter: typeof o.counter === 'string' ? o.counter : undefined, state: typeof o.state === 'string' ? o.state : 'have',
      assignee: typeof o.assignee === 'string' && o.assignee.trim() ? o.assignee.trim() : undefined,
      by: typeof o.by === 'string' && /^\\d{4}-\\d{2}-\\d{2}$/.test(o.by) ? o.by : undefined,
      id: typeof o.id === 'string' ? o.id : undefined, fromPrep: typeof o.fromPrep === 'string' ? o.fromPrep : undefined,
    }];
  });
  const alerts = (Array.isArray(d.alerts) ? d.alerts : []).flatMap((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    return typeof o.days === 'number' && Number.isInteger(o.days) && o.days >= 0 && o.days <= 30 && typeof o.at === 'string' && /^([01]\\d|2[0-3]):[0-5]\\d$/.test(o.at)
      ? [{ days: o.days, at: o.at }] : [];
  }).slice(0, 5);
  return { scheduleId: r.schedule_id, id: r.id, title: d.title.slice(0, 60), due: d.due, entries, alerts, shopping: d.kind === 'shopping' };
}

/** 「歯ブラシ 2本」（数が1で「個」「つ」なら数を省く） */
export function prepItemLabel(e: { name: string; category: string; qty: number; counter?: string }): string {
  const c = e.counter || CATEGORY_SHOPS[e.category]?.counter || '個';
  return e.qty <= 1 && (c === '個' || c === 'つ') ? e.name : \`\${e.name} \${e.qty}\${c}\`;
}

/** 買い物リストの品（1つで数え方を指定していなければ名前だけ。src/model/prep.ts の shopLabel と同じ） */
export const shopItemLabel = (e: { name: string; category: string; qty: number; counter?: string }) => (e.qty <= 1 && !e.counter ? e.name : prepItemLabel(e));

/** 担当が自分（担当名が同じ）か、担当なしの品だけ。担当名を決めていない人には全部 */
const forMe = (e: PrepItem, scheduleId: string, userId: string, members: Member[]) => {
  if (!e.assignee) return true;
  const me = members.find((m) => m.user_id === userId && m.schedule_id === scheduleId);
  const myName = (me?.notify_name ?? '').trim();
  return !myName || myName === e.assignee;
};

/** 店に着いたときの通知（買う物がなければ null） */
export function arrivePayload(kind: ShopKind, rows: PrepRow[], userId: string, members: Member[]): Payload | null {
  const list = rows.map(toPrep).filter((x): x is Prep => x !== null).sort((a, b) => a.due.localeCompare(b.due));
  // 準備リストの「買う」はお買い物リストにも入る（fromPrep）。そちらに入っている物は二重に数えない
  const linked = new Set(list.filter((p) => p.shopping).flatMap((p) => p.entries.flatMap((e) => (e.fromPrep ? [\`\${p.scheduleId}:\${e.fromPrep}\`] : []))));
  const hits = list.flatMap((p) => p.entries.filter((e) => e.state === 'buy' && !(!p.shopping && e.id && linked.has(\`\${p.scheduleId}:\${p.id}/\${e.id}\`)) && CATEGORY_SHOPS[e.category].shops.includes(kind) && forMe(e, p.scheduleId, userId, members)).map((e) => ({ e, p })));
  if (!hits.length) return null;
  const shown = hits.slice(0, 5).map(({ e, p }) => (p.shopping ? shopItemLabel(e) : prepItemLabel(e)));
  const lists = [...new Set(hits.map((h) => h.p.title))];
  return {
    title: \`🛒 \${SHOP_NAMES[kind]}で買えそうな物（\${hits.length}件）\`,
    body: cut(\`\${shown.join('・')}\${hits.length > 5 ? \` ほか\${hits.length - 5}件\` : ''}\\n\${lists.join('・')}\`, 300),
    tag: \`arrive-\${kind}\`,
    url: hits.every((h) => h.p.shopping) ? './?view=shop' : './?view=prep',
  };
}

/** 準備リストの「何日前・何時」の通知（まだの品がなければ null） */
export function prepAlertPayload(p: { title: string; due: string }, left: PrepItem[], days: number): Payload {
  const when = days <= 0 ? '今日が期日' : days === 1 ? '明日が期日' : \`期日まであと\${days}日\`;
  const buy = left.filter((e) => e.state === 'buy').length;
  const shown = left.slice(0, 6).map((e) => \`\${e.state === 'buy' ? '🛒' : '・'}\${prepItemLabel(e)}\`);
  return {
    title: \`🧳 \${cut(p.title, 24)}：\${when}\`,
    body: cut([\`まだの物 \${left.length}件\${buy ? \`（買う物 \${buy}件）\` : ''}\`, ...shown, left.length > 6 ? \`ほか\${left.length - 6}件\` : ''].filter(Boolean).join('\\n'), 300),
    tag: \`prep-\${p.title}\`,
    url: './?view=prep',
  };
}

/** その端末で、いま送る準備リストの通知（決めた時刻から1時間のうち） */
export function prepAlertNotes(rows: PrepRow[], clock: { date: string; min: number }, userId: string, members: Member[]): { key: string; payload: Payload }[] {
  const out: { key: string; payload: Payload }[] = [];
  const nowMin = dayNum(clock.date) * 1440 + clock.min;
  for (const p of rows.map(toPrep).filter((x): x is Prep => x !== null)) {
    for (const a of p.alerts) {
      const fire = (dayNum(p.due) - a.days) * 1440 + Number(a.at.slice(0, 2)) * 60 + Number(a.at.slice(3, 5));
      if (nowMin < fire || nowMin >= fire + 60) continue;
      const left = p.entries.filter((e) => e.state !== 'done' && forMe(e, p.scheduleId, userId, members));
      if (!left.length) continue;
      out.push({ key: \`p:\${p.scheduleId}:\${p.id}:\${p.due}:\${a.days}:\${a.at}\`, payload: prepAlertPayload(p, left, a.days) });
    }
  }
  return out;
}

/** 朝のまとめに入れる準備の行（期日の7日前・3日前・前日・当日・過ぎたあと） */
export function prepMorningLines(rows: PrepRow[], today: string): string[] {
  const out: string[] = [];
  for (const p of rows.map(toPrep).filter((x): x is Prep => x !== null).sort((a, b) => a.due.localeCompare(b.due))) {
    if (p.shopping) {
      // お買い物リスト：今日中（と、過ぎた物）だけ朝に知らせる
      const urgent = p.entries.filter((e) => e.state !== 'done' && e.by && e.by <= today);
      if (urgent.length) out.push(\`🛒 今日中に買う物：\${cut(urgent.slice(0, 4).map((e) => shopItemLabel(e)).join('・'), 60)}\${urgent.length > 4 ? \` ほか\${urgent.length - 4}件\` : ''}\`);
      continue;
    }
    const left = p.entries.filter((e) => e.state !== 'done').length;
    if (!left) continue;
    const days = dayNum(p.due) - dayNum(today);
    const when = days < 0 ? '期日を過ぎています' : days === 0 ? '今日が期日' : [1, 3, 7].includes(days) ? \`期日まであと\${days}日\` : '';
    if (when) out.push(\`🧳 \${cut(p.title, 20)}：\${when}（残り\${left}件）\`);
  }
  return out;
}

// ---------- サーバーとしての処理 ----------
export interface Env { get(name: string): string | undefined }
export interface Deps { fetch: typeof fetch; now: () => Date }

// ---------- Web Push の暗号化と署名 ----------
const enc = new TextEncoder();
const b64uEncode = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
export function b64uDecode(s: string): Uint8Array {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const concat = (...xs: Uint8Array[]) => { const o = new Uint8Array(xs.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of xs) { o.set(x, i); i += x.length; } return o; };
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource }, k, len * 8));
}

/** RFC 8291：受け取る端末の鍵（p256dh・auth）で中身を暗号化した本文を作る */
export async function encryptPayload(text: string, p256dh: string, auth: string): Promise<Uint8Array> {
  const uaPublic = b64uDecode(p256dh);
  const authSecret = b64uDecode(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length !== 16) throw new Error('bad_subscription_keys');
  const ua = await crypto.subtle.importKey('raw', uaPublic as BufferSource, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ua }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek as BufferSource, 'AES-GCM', false, ['encrypt']);
  const plain = concat(enc.encode(text), new Uint8Array([2])); // 最後のレコードの区切り
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce as BufferSource }, key, plain as BufferSource));
  const rs = new Uint8Array([0, 0, 0x10, 0]); // レコードの大きさ 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

/** RFC 8292：送り主の署名（VAPID）。Authorization ヘッダーの値を返す */
export async function vapidAuth(endpoint: string, v: { publicKey: string; privateJWK: JsonWebKey; subject: string }, now: Date): Promise<string> {
  const { kty, crv, x, y, d } = v.privateJWK;
  const key = await crypto.subtle.importKey('jwk', { kty, crv, x, y, d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = (o: unknown) => b64uEncode(enc.encode(JSON.stringify(o)));
  const unsigned = \`\${part({ typ: 'JWT', alg: 'ES256' })}.\${part({ aud: new URL(endpoint).origin, exp: Math.floor(now.getTime() / 1000) + 12 * 3600, sub: v.subject })}\`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned)));
  return \`vapid t=\${unsigned}.\${b64uEncode(sig)}, k=\${v.publicKey}\`;
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } });

interface VapidKeys { publicKey: string; privateJWK: JsonWebKey; subject: string }
export function readVapid(env: Env): VapidKeys | null {
  try {
    const v = JSON.parse(env.get('VAPID_KEYS') ?? '');
    if (typeof v?.publicKey !== 'string' || typeof v?.privateJWK?.d !== 'string') return null;
    const subject = typeof v.subject === 'string' && /^(https:\\/\\/|mailto:)/.test(v.subject) ? v.subject : 'mailto:admin@localhost';
    return { publicKey: v.publicKey, privateJWK: v.privateJWK, subject };
  } catch {
    return null;
  }
}

/** このプロジェクトのサーバー鍵（secret key）。新しい形式（SUPABASE_SECRET_KEYS）と古い形式の両方に対応 */
export function serverKeys(env: Env): string[] {
  const keys: string[] = [];
  try {
    const obj = JSON.parse(env.get('SUPABASE_SECRET_KEYS') ?? '{}');
    for (const v of Object.values(obj ?? {})) if (typeof v === 'string' && v) keys.push(v);
  } catch { /* 無視 */ }
  for (const n of ['SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) { const v = env.get(n); if (v) keys.push(v); }
  return keys;
}

function sameText(a: string, b: string) {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

export async function handle(req: Request, env: Env, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const vapid = readVapid(env);
  const q = new URL(req.url).searchParams;
  const arrive = q.get('arrive');
  if (req.method === 'GET' && !arrive) return vapid ? json({ publicKey: vapid.publicKey }) : json({ error: 'not_configured' }, 503);
  if (req.method !== 'POST' && !(req.method === 'GET' && arrive)) return json({ error: 'method_not_allowed' }, 405);
  if (!vapid) return json({ error: 'not_configured' }, 503);

  const base = (env.get('SUPABASE_URL') ?? '').replace(/\\/$/, '');
  const keys = serverKeys(env);
  if (!base || keys.length === 0) return json({ error: 'not_configured' }, 503);
  const key = keys[0];
  const keyHeaders: Record<string, string> = { apikey: key };
  if (key.startsWith('eyJ')) keyHeaders.Authorization = \`Bearer \${key}\`; // 古い形式の鍵（JWT）のとき
  const rest = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const r = await deps.fetch(\`\${base}/rest/v1/\${path}\`, { ...init, headers: { ...keyHeaders, 'content-type': 'application/json', ...(init.headers ?? {}) } });
    if (!r.ok) throw new Error(\`rest \${path.split('?')[0]} \${r.status}\`);
    return (r.status === 204 || init.method === 'DELETE' || init.method === 'POST' ? null : await r.json()) as T;
  };

  let body: { test?: unknown } = {};
  if (req.method === 'POST') { try { body = await req.json(); } catch { /* 空でもよい */ } }
  const given = req.headers.get('apikey') ?? '';
  const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer\\s+/i, '');
  const isServer = keys.some((k) => sameText(k, given) || sameText(k, bearer));
  const now = deps.now();
  const subCols = 'id,user_id,endpoint,p256dh,auth,tz,remind_min,morning';
  const inList = (xs: string[]) => \`(\${xs.map((x) => \`"\${x.replace(/"/g, '')}"\`).join(',')})\`;

  let notes: Note[];
  let subs: Sub[];
  let logIt = body.test !== true;
  if (arrive) {
    // iPhone のショートカット（店に着いたら）：合言葉で本人を確かめ、その人の端末だけに送る
    if (!(arrive in SHOP_NAMES)) return json({ error: 'unknown_shop', shops: Object.keys(SHOP_NAMES) }, 400);
    const kind = arrive as ShopKind;
    const secret = q.get('key') ?? '';
    if (!/^[0-9a-f]{64}$/.test(secret)) return json({ error: 'unauthorized' }, 401);
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const owner = await rest<{ user_id: string }[]>(\`arrive_keys?select=user_id&key_hash=eq.\${hash}\`);
    const userId = owner[0]?.user_id;
    if (!userId) return json({ error: 'unauthorized' }, 401);
    subs = await rest<Sub[]>(\`push_subscriptions?select=\${subCols}&user_id=eq.\${encodeURIComponent(userId)}\`);
    if (subs.length === 0) return json({ sent: 0, reason: 'no_device' });
    let payload: Payload | null;
    if (q.get('test') === '1') {
      payload = { title: \`🛒 \${SHOP_NAMES[kind]}に着きました（テスト）\`, body: '本番では、準備リストで「買う」にした物のうち、この店で買えそうな物をお知らせします。', tag: \`arrive-\${kind}\`, url: './?view=prep' };
      logIt = false;
    } else {
      const mine = await rest<Member[]>(\`schedule_members?select=*&user_id=eq.\${encodeURIComponent(userId)}\`);
      const sids = [...new Set(mine.map((m) => m.schedule_id))];
      const rows = sids.length ? await rest<PrepRow[]>(\`schedule_entries?select=schedule_id,id,data&kind=eq.prep&deleted=eq.false&schedule_id=in.\${inList(sids)}\`) : [];
      payload = arrivePayload(kind, rows, userId, mine);
    }
    if (!payload) return json({ sent: 0, reason: 'nothing' });
    // 同じ店の種類は30分に1回まで（出入りで何度も鳴らないように）
    const key = \`a:\${kind}:\${Math.floor(now.getTime() / 1_800_000)}\`;
    const log = logIt ? await rest<{ subscription_id: string }[]>(\`push_log?select=subscription_id&key=eq.\${encodeURIComponent(key)}&subscription_id=in.\${inList(subs.map((s) => s.id))}\`) : [];
    const sentTo = new Set(log.map((l) => l.subscription_id));
    notes = subs.filter((s) => !sentTo.has(s.id)).map((sub) => ({ sub, key, ttl: 1800, payload: payload! }));
  } else if (body.test === true) {
    // 画面からのテスト：ログインのトークンで本人を確かめ、その人の端末だけに送る
    if (!bearer || isServer) return json({ error: 'unauthorized' }, 401);
    const u = await deps.fetch(\`\${base}/auth/v1/user\`, { headers: { apikey: key, Authorization: \`Bearer \${bearer}\` } });
    if (!u.ok) return json({ error: 'unauthorized' }, 401);
    const user = (await u.json()) as { id?: string };
    if (!user.id) return json({ error: 'unauthorized' }, 401);
    subs = await rest<Sub[]>(\`push_subscriptions?select=\${subCols}&user_id=eq.\${encodeURIComponent(user.id)}\`);
    const clock = localClock(now, subs[0]?.tz ?? 'Asia/Tokyo');
    notes = subs.map((sub) => ({ sub, key: \`t:\${now.getTime()}\`, ttl: 600, payload: { title: 'テスト通知', body: \`\${hm(clock.min)} 通知は届いています。予定の前と朝のまとめをお知らせします。\`, tag: 'test', url: './' } }));
  } else {
    if (!isServer) return json({ error: 'unauthorized' }, 401);
    subs = await rest<Sub[]>(\`push_subscriptions?select=\${subCols}\`);
    if (subs.length === 0) return json({ sent: 0, failed: 0, removed: 0 });
    const mineRows = await rest<Member[]>(\`schedule_members?select=user_id,schedule_id&user_id=in.\${inList([...new Set(subs.map((s) => s.user_id))])}\`);
    const sids = [...new Set(mineRows.map((m) => m.schedule_id))];
    if (sids.length === 0) return json({ sent: 0, failed: 0, removed: 0 });
    // 「担当者だけ」を決めるため、通知を受け取らない人も含めてメンバー全員の担当名を読む
    const members = await rest<Member[]>(\`schedule_members?select=*&schedule_id=in.\${inList(sids)}\`);
    const schedules = await rest<ScheduleRow[]>(\`schedules?select=*&id=in.\${inList(sids)}\`);
    const rows = await rest<ItemRow[]>(\`schedule_entries?select=schedule_id,id,data&kind=eq.item&deleted=eq.false&schedule_id=in.\${inList(sids)}&data->>date=in.\${inList(datesToLoad(now, subs))}\`);
    const since = new Date(now.getTime() - 2 * 86_400_000).toISOString();
    const log = await rest<{ subscription_id: string; key: string }[]>(\`push_log?select=subscription_id,key&subscription_id=in.\${inList(subs.map((s) => s.id))}&sent_at=gte.\${encodeURIComponent(since)}\`);
    // 準備リスト（朝のまとめと「何日前・何時」の通知に使う）。SQL がまだでも予定の通知は止めない
    const prepRows = await rest<PrepRow[]>(\`schedule_entries?select=schedule_id,id,data&kind=eq.prep&deleted=eq.false&schedule_id=in.\${inList(sids)}\`).catch(() => [] as PrepRow[]);
    notes = planNotifications(now, subs, members, schedules, rows, new Set(log.map((l) => \`\${l.subscription_id}|\${l.key}\`)), prepRows);
  }

  let sent = 0, failed = 0;
  const done: { subscription_id: string; key: string }[] = [];
  const gone = new Set<string>();
  for (const n of notes) {
    if (gone.has(n.sub.id)) continue;
    try {
      const body = await encryptPayload(JSON.stringify(n.payload), n.sub.p256dh, n.sub.auth);
      const res = await deps.fetch(n.sub.endpoint, {
        method: 'POST',
        headers: { Authorization: await vapidAuth(n.sub.endpoint, vapid, now), TTL: String(n.ttl), Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' },
        body: body as BodyInit,
      });
      if (res.status === 404 || res.status === 410) { gone.add(n.sub.id); continue; } // 端末側で通知をやめた
      if (res.ok) { sent++; done.push({ subscription_id: n.sub.id, key: n.key }); } else failed++;
    } catch {
      failed++;
    }
  }
  if (done.length && logIt) await rest('push_log', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify(done) });
  if (gone.size) await rest(\`push_subscriptions?id=in.\${inList([...gone])}\`, { method: 'DELETE' });
  if (!arrive && body.test !== true && now.getUTCMinutes() === 0) await rest('rpc/prune_push_log', { method: 'POST', body: '{}' }).catch(() => {});
  return json({ sent, failed, removed: gone.size });
}

// Supabase（Deno）で動いているときだけサーバーを起動する（テストでは handle を直接呼ぶ）
const D = (globalThis as { Deno?: { env: Env; serve: (h: (r: Request) => Promise<Response>) => void } }).Deno;
if (D && typeof D.serve === 'function') {
  D.serve((req) => handle(req, D.env, { fetch, now: () => new Date() }));
}
`,i=`-- 通知（iPhone のホーム画面アプリ・PC のブラウザへの Web Push）
-- 端末ごとの「通知の宛先」と設定を保存し、定時に動く関数（push-reminders）が予定の前・朝のまとめを送る。
-- 何度実行しても同じ結果になるように書いてある。

-- 端末ごとの宛先（ブラウザが発行する endpoint と暗号化の鍵）と、その端末での通知設定
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  endpoint text not null unique check (endpoint like 'https://%' and char_length(endpoint) < 1024),
  p256dh text not null check (char_length(p256dh) < 256),
  auth text not null check (char_length(auth) < 64),
  tz text not null default 'Asia/Tokyo' check (char_length(tz) < 64),
  remind_min int not null default 10 check (remind_min in (0, 5, 10, 15, 30, 60)), -- 0 = 予定の前の通知なし
  morning text check (morning is null or morning ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'), -- null = 朝のまとめなし
  device text not null default '' check (char_length(device) < 80),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);

-- 送った記録（同じ通知を二度送らないため）。関数だけが使う
create table if not exists public.push_log (
  subscription_id uuid not null references public.push_subscriptions (id) on delete cascade,
  key text not null check (char_length(key) < 300),
  sent_at timestamptz not null default now(),
  primary key (subscription_id, key)
);

alter table public.push_subscriptions enable row level security;
alter table public.push_log enable row level security;

drop policy if exists push_subscriptions_own_select on public.push_subscriptions;
create policy push_subscriptions_own_select on public.push_subscriptions for select to authenticated using (user_id = auth.uid());
drop policy if exists push_subscriptions_own_update on public.push_subscriptions;
create policy push_subscriptions_own_update on public.push_subscriptions for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists push_subscriptions_own_delete on public.push_subscriptions;
create policy push_subscriptions_own_delete on public.push_subscriptions for delete to authenticated using (user_id = auth.uid());
-- push_log は画面からは触れない（ポリシーなし＝関数のサーバー鍵だけが読み書き）

-- 宛先を保存する。同じ端末で別の人がログインし直したときは、その人の宛先に付け替える
create or replace function public.save_push_subscription(
  p_endpoint text, p_p256dh text, p_auth text, p_tz text, p_remind_min int, p_morning text, p_device text
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth, tz, remind_min, morning, device)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth, coalesce(nullif(p_tz, ''), 'Asia/Tokyo'), p_remind_min, nullif(p_morning, ''), coalesce(p_device, ''))
  on conflict (endpoint) do update set
    user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, tz = excluded.tz,
    remind_min = excluded.remind_min, morning = excluded.morning, device = excluded.device, updated_at = now()
  returning id into v_id;
  return v_id;
end $$;

-- 古い送信記録の掃除（関数から呼ぶ）
create or replace function public.prune_push_log() returns void language sql security definer set search_path = public as $$
  delete from public.push_log where sent_at < now() - interval '3 days';
$$;

grant usage on schema public to authenticated;
grant select, update, delete on public.push_subscriptions to authenticated;
revoke all on public.push_subscriptions from anon;
revoke all on public.push_log from anon, authenticated;
revoke execute on function public.save_push_subscription(text, text, text, text, int, text, text) from anon, public;
grant execute on function public.save_push_subscription(text, text, text, text, int, text, text) to authenticated;
revoke execute on function public.prune_push_log() from anon, authenticated, public;
grant select, insert, update, delete on public.push_subscriptions, public.push_log to service_role;
grant execute on function public.prune_push_log() to service_role;
`,a=t(),o=e=>btoa(String.fromCharCode(...new Uint8Array(e))).replace(/\+/g,`-`).replace(/\//g,`_`).replace(/=+$/,``);async function s(e){let t=await crypto.subtle.generateKey({name:`ECDSA`,namedCurve:`P-256`},!0,[`sign`,`verify`]),{kty:n,crv:r,x:i,y:a,d:s}=await crypto.subtle.exportKey(`jwk`,t.privateKey);return JSON.stringify({publicKey:o(await crypto.subtle.exportKey(`raw`,t.publicKey)),privateJWK:{kty:n,crv:r,x:i,y:a,d:s},subject:e})}function c(e){return`-- 通知を1分ごとに送る準備（1回だけ実行）
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ↓ '…' の中を、Settings → API Keys の secret key（sb_secret_ で始まる）に置き換えてから実行
select vault.create_secret('ここに secret key を貼る', 'push_cron_key');

select cron.schedule('push-reminders', '* * * * *', $job$
  select net.http_post(
    url := '${e.replace(/\/$/,``)}/functions/v1/push-reminders',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'push_cron_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 20000
  );
$job$);
`}function l({label:e,value:t,rows:r=6}){let[i,o]=(0,n.useState)(!1);return(0,a.jsxs)(`div`,{className:`copybox`,children:[(0,a.jsx)(`textarea`,{"aria-label":e,readOnly:!0,value:t,rows:r,onFocus:e=>e.currentTarget.select()}),(0,a.jsx)(`button`,{className:`primary`,onClick:async()=>{try{await navigator.clipboard.writeText(t),o(!0),setTimeout(()=>o(!1),2e3)}catch{}},children:i?`✓ コピーしました`:`📋 ${e}をコピー`})]})}function u(){let[e,t]=(0,n.useState)(``),o=`${location.origin}${location.pathname}`.startsWith(`https://`)?`${location.origin}${location.pathname}`:`mailto:admin@localhost`;return(0,a.jsxs)(`div`,{className:`setup`,children:[(0,a.jsx)(`h1`,{children:`🔔 通知の準備（最初に1回だけ）`}),(0,a.jsx)(`p`,{children:`Supabase の画面で次の4つを行います。手順の詳しい説明は SHARING_SETUP.md の「通知」にあります。`}),(0,a.jsx)(`h2`,{children:`1. 通知の鍵を作り、Supabase に登録する`}),(0,a.jsx)(`button`,{className:`primary`,onClick:async()=>t(await s(o)),children:e?`作り直す`:`鍵を作る`}),e&&(0,a.jsxs)(a.Fragment,{children:[(0,a.jsx)(`p`,{className:`warn-box`,children:`⚠ この値は秘密です。Supabase の画面にだけ貼り付けてください（チャットやメールに貼らない）。この画面を閉じると消えます。`}),(0,a.jsx)(l,{label:`鍵（VAPID_KEYS の値）`,value:e,rows:3}),(0,a.jsxs)(`ol`,{children:[(0,a.jsx)(`li`,{children:`Supabase の左のメニュー「Edge Functions」→「Secrets」`}),(0,a.jsxs)(`li`,{children:[`Name に `,(0,a.jsx)(`code`,{children:`VAPID_KEYS`}),`、Value に上の値を貼り付けて「Save」`]})]})]}),(0,a.jsx)(`h2`,{children:`2. 通知を送る関数を作る`}),(0,a.jsxs)(`ol`,{children:[(0,a.jsx)(`li`,{children:`「Edge Functions」→「Deploy a new function」→「Via Editor」`}),(0,a.jsxs)(`li`,{children:[`関数の名前を `,(0,a.jsx)(`code`,{children:`push-reminders`}),` にする`]}),(0,a.jsx)(`li`,{children:`エディタの中身を全部消して、下のコードを貼り付け →「Deploy function」`}),(0,a.jsxs)(`li`,{children:[`できた関数の詳細画面で、JWT の確認（Verify JWT）を`,(0,a.jsx)(`b`,{children:`オフ`}),`にする`]})]}),(0,a.jsx)(l,{label:`関数のコード`,value:r,rows:8}),(0,a.jsx)(`h2`,{children:`3. 通知の宛先を保存する表を作る`}),(0,a.jsx)(`p`,{children:`「SQL Editor」に貼り付けて「Run」。`}),(0,a.jsx)(l,{label:`表を作るSQL`,value:i,rows:8}),(0,a.jsx)(`h2`,{children:`4. 1分ごとに通知を確認する設定`}),(0,a.jsxs)(`p`,{children:[`「SQL Editor」に貼り付け、`,(0,a.jsx)(`b`,{children:`secret key の所だけ置き換えて`}),`「Run」。`]}),(0,a.jsx)(l,{label:`定時実行のSQL`,value:c(`https://nsqcwzcowuyaenvkuvds.supabase.co`),rows:10}),(0,a.jsx)(`h2`,{children:`5. 確かめる`}),(0,a.jsx)(`p`,{children:`iPhone の Safari でアプリを開き「ホーム画面に追加」→ホーム画面のアイコンから開いてログイン →右上の ⚙️ 設定 →「通知の設定」→「この端末で通知を受け取る」→「テスト通知」。`}),(0,a.jsx)(`p`,{children:(0,a.jsx)(`a`,{href:`./`,children:`← アプリに戻る`})})]})}export{l as CopyBox,c as cronSql,u as default,s as makeVapidKeys};