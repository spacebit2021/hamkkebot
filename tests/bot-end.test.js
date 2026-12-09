// 봇 끝내기: /end(모두, 출퇴근 봇 제외) · /봇이름 end(하나) · /봇이름(다시 시작) — 단톡·1:1·웹 채팅, 끝낸 봇은 토큰을 쓰지 않음
const path = require('path'), os = require('os'), fs = require('fs'), http = require('http');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-end-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} });
let FAILS = 0; const chk = (n, c) => { if (!c) FAILS++; console.log((c ? 'PASS ' : 'FAIL ') + n); }, sl = ms => new Promise(r => setTimeout(r, ms));
const queue = [], sent = []; let waiter = null, mid = 100, uid = 1, ai = 0;
global.fetch = async (url, opt = {}) => {
  const u = String(url), ok = x => ({ ok: true, status: 200, json: async () => x });
  if (u.includes('/v1/messages')) { ai++; return ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'AI 답변' }] }); }
  if (u.endsWith('/getMe')) return ok({ ok: true, result: { username: 'hb' } });
  if (u.includes('getUpdates')) return new Promise(res => { const f = () => { if (queue.length) res(ok({ ok: true, result: queue.splice(0) })); else waiter = f; }; f(); });
  if (u.endsWith('/sendMessage')) { const b = JSON.parse(opt.body); sent.push({ to: b.chat_id, text: b.text }); return ok({ ok: true, result: { message_id: ++mid } }); }
  return ok({ ok: true, result: {} });
};
const say = async (chat, text) => { queue.push({ update_id: uid++, message: { message_id: uid, date: Math.floor(Date.now() / 1000), chat: { id: chat, type: chat < 0 ? 'group' : 'private', title: '방' }, from: { id: chat < 0 ? 50 : chat, first_name: '민호' }, text } }); if (waiter) { const w = waiter; waiter = null; w(); } await sl(200); };
const last = id => (sent.filter(s => s.to === id).pop() || { text: '' }).text;
Object.assign(process.env, { DATA_FILE: path.join(TMP, 'data.json'), MEDIA_DIR: path.join(TMP, 'media'), ARCHIVE_DIR: path.join(TMP, 'archive'), BACKUP_DIR: path.join(TMP, 'backups'), ADMIN_PASSWORD: 'adminpass', ANTHROPIC_API_KEY: 'k', PORT: '3986', TELEGRAM_BOT_TOKEN: 'x' });
require(path.join(__dirname, '..', 'server.js'));
function mk() { let ck = ''; return (p, bd) => new Promise(res => { const q = http.request('http://127.0.0.1:3986' + p, { method: bd ? 'POST' : 'GET', headers: ck ? { cookie: ck } : {} }, rs => { const sc = rs.headers['set-cookie']; if (sc) ck = sc[0].split(';')[0]; let s = ''; rs.on('data', c => s += c); rs.on('end', () => res({ s: rs.statusCode, j: JSON.parse(s) })); }); if (bd) q.write(JSON.stringify(bd)); q.end(); }); }
(async () => {
  await sl(300); const A = mk(), U = mk(), P = 71, G = -72;
  await A('/api/admin/login', { password: 'adminpass' });
  const o = (await A('/api/admin/orgs', { name: '빵집', loginId: 'bread', password: 'password1', userName: '김대표' })).j.orgId; await A(`/api/admin/orgs/${o}/charge`, { amount: 100 });
  await U('/api/login', { loginId: 'bread', password: 'password1' });
  const r = (await U('/api/state')).j.rooms[0].id, link = async chat => say(chat, '/link ' + (await U(`/api/rooms/${r}/link`, {})).j.code);

  await say(P, '/end'); chk('쓰는 봇이 없으면 안내', last(P).includes('쓰고 있는 봇이 없어요'));
  await say(P, '/mkt end'); chk('연결 안 된 대화의 /mkt end', last(P).includes('쓰고 있는 봇이 없어요') && ai === 0);
  for (const b of ['mkt', 'attend', 'sched']) await U(`/api/rooms/${r}/invite`, { botId: b });

  // 1:1 (기본 봇이 모든 말에 답하는 대화)
  await link(P); await say(P, '홍보 문구 부탁해요'); chk('끝내기 전: 기본 봇이 답함', ai === 1);
  await say(P, '/mkt end'); chk('/mkt end → 그 봇만 끝내고 AI를 부르지 않음', ai === 1 && last(P).includes('끝냈어요') && last(P).includes('/mkt') && !last(P).includes('/sched'));
  await say(P, '/mkt 끝'); chk('이미 끝낸 봇', last(P).includes('지금 쓰고 있지 않아요'));
  await say(P, '/mkt'); chk('/mkt → 다시 시작 (토큰 안 씀)', last(P).includes('다시 시작했어요') && ai === 1);
  await say(P, '/end'); chk('/end → 출퇴근 봇만 빼고 모두 끝냄', last(P).includes('/mkt') && last(P).includes('/sched') && !last(P).includes('/attend'));
  await say(P, '/attend end'); chk('출퇴근 봇은 끝낼 수 없음', last(P).includes('끝낼 수 없어요')); const n = ai; await say(P, '아무 말이나 해 봅니다'); chk('모두 끝낸 뒤에는 AI를 부르지 않고 안내', ai === n && last(P).includes('모두 끝낸 상태'));
  await say(P, '출근'); chk('다른 봇을 모두 끝내도 "출근"은 출퇴근 봇이 받음', !last(P).includes('모두 끝낸 상태') && ai === n);
  await say(P, '/mkt 짧은 문구'); chk('/mkt 요청 → 다시 시작하면서 바로 답함', ai === n + 1);
  await say(P, '하나 더'); chk('다시 시작한 봇이 이어서 답함', ai === n + 2);

  // 단톡 (일정 봇이 알아서 반영하는 대화)
  await link(G); await say(G, '/sched'); await say(G, '/end'); const m = ai;
  await say(G, '12월 20일까지 포스터 시안 마감 일정 추가해 주세요'); chk('단톡: 끝낸 일정 봇은 알아서 반영하지 않음', ai === m);
  await say(G, '/sched'); await say(G, '12월 20일까지 포스터 시안 마감 일정 추가해 주세요'); chk('단톡: 다시 시작하면 알아서 반영', ai > m);
  await say(G, '/attend'); await say(G, '출근'); chk('/attend → 출퇴근 다시 시작', !last(G).includes('기록하지 않았어요'));

  const k = ai; await U(`/api/rooms/${r}/messages`, { text: '/sched end', to: 'mkt' }); await sl(200);
  chk('웹 채팅의 /sched end도 봇 요청으로 보내지 않음', ai === k && (await U('/api/state')).j.rooms[0].msgs.slice(-1)[0].text.includes('끝냈어요'));
  console.log(FAILS ? `실패 ${FAILS}개` : '모두 통과'); process.exit(FAILS ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
