// 일정표에 정한 출근 시간에 링크 보내기 + 본인이 출근 링크 켜고 끄기 + 기업 로그
const path = require('path'), os = require('os'), fs = require('fs'), http = require('http');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-rem-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} });
let FAILS = 0; const chk = (n, c) => { if (!c) FAILS++; console.log((c ? 'PASS ' : 'FAIL ') + n); }, sl = ms => new Promise(r => setTimeout(r, ms));
const ATT = require(path.join(__dirname, '..', 'attend.js'));
let ops = [], prompt = '';
const queue = [], sent = []; let waiter = null, mid = 100, uid = 1;
global.fetch = async (url, opt = {}) => {
  const u = String(url), ok = x => ({ ok: true, status: 200, json: async () => x });
  if (u.includes('/v1/messages')) { prompt = opt.body; return ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ops }) }] }); }
  if (u.endsWith('/getMe')) return ok({ ok: true, result: { username: 'hb' } });
  if (u.includes('getUpdates')) return new Promise(res => { const f = () => { if (queue.length) res(ok({ ok: true, result: queue.splice(0) })); else waiter = f; }; f(); });
  if (u.endsWith('/sendMessage')) { const b = JSON.parse(opt.body); sent.push({ to: b.chat_id, text: b.text, kb: b.reply_markup }); return ok({ ok: true, result: { message_id: ++mid } }); }
  return ok({ ok: true, result: {} });
};
const push = async x => { queue.push({ update_id: uid++, ...x }); if (waiter) { const w = waiter; waiter = null; w(); } await sl(150); };
const say = (chat, from, x) => push({ message: { message_id: uid, date: Math.floor(Date.now() / 1000), chat: { id: chat, type: chat < 0 ? 'group' : 'private', title: '방' }, from: { id: from, first_name: '폰' + from }, ...x } });
const tap = (id, data) => push({ callback_query: { id: 'c', data, from: { id, first_name: '폰' + id }, message: { message_id: 1, chat: { id, type: 'private' } } } });
const day0 = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10), at = (hm, d = 0) => { process.env.HB_NOW = String(Date.parse(`${day0}T${hm}:00+09:00`) + d * 864e5); return sl(200); };
const rem = id => sent.filter(s => s.to === id && /^\[출퇴근 봇\]\n.*(시간이에요|아직 (출근|퇴근) 기록이 없어요)/.test(s.text)), last = id => sent.filter(s => s.to === id && !/^오늘 (반차나 휴가로|야근으로)/.test(s.text)).pop() || { text: '' };
const asks = m => !!(m.kb && m.kb.keyboard && m.kb.keyboard[0][0].request_location), btns = m => m.kb.inline_keyboard[0];
process.env.HB_NOW = String(Date.parse(`${day0}T08:00:00+09:00`));
Object.assign(process.env, { DATA_FILE: path.join(TMP, 'data.json'), MEDIA_DIR: path.join(TMP, 'media'), ARCHIVE_DIR: path.join(TMP, 'archive'), BACKUP_DIR: path.join(TMP, 'backups'), ADMIN_PASSWORD: 'adminpass', ANTHROPIC_API_KEY: 'k', PORT: '3984', TELEGRAM_BOT_TOKEN: 'x', PUBLIC_URL: '', ATT_TICK_MS: '30' });
require(path.join(__dirname, '..', 'server.js'));
function mk() { let ck = ''; return (p, bd) => new Promise(res => { const q = http.request('http://127.0.0.1:3984' + p, { method: bd ? 'POST' : 'GET', headers: ck ? { cookie: ck } : {} }, rs => { const sc = rs.headers['set-cookie']; if (sc) ck = sc[0].split(';')[0]; let s = ''; rs.on('data', c => s += c); rs.on('end', () => res({ s: rs.statusCode, j: JSON.parse(s) })); }); if (bd) q.write(JSON.stringify(bd)); q.end(); }); }
(async () => {
  await sl(300); const A = mk(), U1 = mk(), U2 = mk(), G = -90, loc = { location: { latitude: 37.5665, longitude: 126.978, horizontal_accuracy: 10 } };
  await A('/api/admin/login', { password: 'adminpass' });
  const o = (await A('/api/admin/orgs', { name: '빵집', loginId: 'bread', password: 'password1', userName: '김대표' })).j.orgId;
  await A(`/api/admin/orgs/${o}/users`, { loginId: 'staff', password: 'password1', userName: '이수진' });
  await U1('/api/login', { loginId: 'bread', password: 'password1' }); await U2('/api/login', { loginId: 'staff', password: 'password1' });
  const r = (await U1('/api/state')).j.rooms[0].id; await U1(`/api/rooms/${r}/invite`, { botId: 'attend' });
  const SC = require(path.join(__dirname, '..', 'sched.js')), me = async U => (await U('/api/att')).j;
  chk('시간 읽기', SC.parseTime('출근 10:30') === 630 && SC.parseTime('오후 2시') === 840 && SC.parseTime('10시 반') === 630 && SC.parseTime('오전 8시 5분') === 485 && SC.parseTime('출근') === null && SC.parseTime('2시간 교육') === null);
  const it = (title, owner = '') => ({ items: [{ title, owner, start: day0, end: day0, status: 'active' }] });
  chk('누구의 출근 시간인지', SC.workTime(it('이수진 출근 10:30', '이수진'), '이수진', day0) === 630 && SC.workTime(it('이수진 출근 10:30'), '이수진', day0) === 630 && SC.workTime(it('이수진 출근 10:30', '이수진'), '김대표', day0) === null && SC.workTime(it('전 직원 출근 10:00'), '김대표', day0) === 600);
  await A(`/api/admin/orgs/${o}/charge`, { amount: 50 });
  await U1('/api/att?set=site', { op: 'add', name: '본사', latlng: '37.5665, 126.9780' });
  for (const [U, id] of [[U1, 11], [U2, 22]]) await say(id, id, { text: '/start ' + (await U('/api/att?set=tg', {})).j.link.split('start=')[1] });
  ops = [{ op: 'add', title: '이수진 출근 10:30', start: day0, end: day0, owner: '이수진' }]; await U2(`/api/rooms/${r}/messages`, { text: '오늘 10시 반 출근', to: 'sched' }); await sl(300);
  chk('일정 봇으로 출근 시간을 올림', (await U1('/api/sched')).j.items.some(x => x.title === '이수진 출근 10:30') && prompt.includes('이름 출근 HH:MM'));
  await at('09:00'); const hol = !!SC.HOLIDAYS[day0]; chk('9:00에는 시간을 정한 사람에게 보내지 않음', rem(22).length === 0 && (hol || rem(11).length === 1));
  await at('10:00'); chk('정한 시간 전의 반차 링크도 보내지 않음', rem(22).length === 0);
  await at('10:30'); chk('정한 시간에 출근 링크', rem(22).length === 1 && rem(22)[0].text.includes('10:30') && btns(rem(22)[0])[0].text === '출근하기');
  await at('10:40'); chk('한 번만', rem(22).length === 1);

  await say(22, 22, { text: '/attend' }); const lb = last(22).kb.inline_keyboard.flat().find(x => x.text === '출근 링크 끄기'); await tap(22, lb.callback_data); let a = await me(U2);
  chk('/attend의 [출근 링크 끄기] → 무단 결근 안내 + 기업 로그', last(22).text.includes('무단 결근으로 기록돼요') && a.linkOn === false && a.log[0].text === '출근 링크 끔' && a.log[0].name === '이수진' && (await me(U1)).log.length === 1);
  await tap(22, lb.callback_data); chk('이미 끈 것은 로그에 또 남기지 않음', (await me(U1)).log.length === 1);
  await at('13:00'); chk('끄면 급휴가 링크도 안 보냄, 다른 사람은 그대로', rem(22).length === 1 && (hol || rem(11).length === 2 || rem(11).length === 3));
  await at('09:00', 1); chk('다음 날 출근 링크도 안 보냄', rem(22).length === 1);
  await say(22, 22, { text: '출근' }); chk('꺼도 직접 출근은 됨', asks(last(22))); await say(22, 22, { text: '취소' });
  await U2('/api/att?set=link', { on: true }); a = await me(U1); chk('웹에서 켜기 → 기업 로그', (await me(U2)).linkOn && a.log[0].text === '출근 링크 켬' && a.log[0].via === 'web');
  let d = 2; while (SC.HOLIDAYS[new Date(Date.parse(day0) + d * 864e5).toISOString().slice(0, 10)]) d++; await at('09:00', d); chk('켜면 다시 보냄', rem(22).length === 2);
  await U1('/api/att?set=link', { on: false }); chk('구성원은 자기 로그만 봄', (await me(U2)).log.every(x => x.name === '이수진') && (await me(U1)).log.some(x => x.name === '김대표'));
  // 김대표는 출근 링크를 끈 상태
  let w = d + 1; const dd = x => new Date(Date.parse(day0) + x * 864e5).toISOString().slice(0, 10), wk = x => ![0, 6].includes(new Date(Date.parse(dd(x))).getUTCDay()) && !SC.HOLIDAYS[dd(x)], nx = x => { while (!wk(x)) x++; return x; }, ab = async () => { await sl(700); return (JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8')).orgs[0].att.leaves || []).filter(l => l.type === 'absent' && l.name === '김대표').map(l => l.date); };
  w = nx(w); await at('18:00', w); chk('17:00 알림을 못 받은 날은 결근으로 하지 않음', (await ab()).length === 0);
  w = nx(w + 1); const k0 = rem(11).length; await at('13:00', w); await at('17:00', w); chk('17:00 → 링크를 끈 사람에게 다시 켜야 한다고 알림', last(11).text.includes('링크가 꺼져 있어요') && last(11).text.includes('무단 결근') && last(11).kb.inline_keyboard[0][0].callback_data === 'at|link|on' && !sent.some(s => s.to === 22 && s.text.includes('꺼져 있어요')));
  await at('18:00', w); chk('링크를 끈 사람도 출근을 안 누르면 무단 결근', (await ab()).join() === dd(w) && rem(11).length === k0 && last(11).text.includes('무단 결근으로 기록했어요'));
  w = nx(w + 1); await at('13:00', w); await tap(11, 'at|off|' + dd(w)); await at('18:00', w); chk('링크를 껐어도 휴가를 누르면 결근이 아님', (await ab()).length === 1);

  // 일정표에 올린 본인 휴가
  const pl = (title, owner = '') => SC.personLeave({ items: [{ title, owner, start: day0, end: day0, status: 'active' }] }, '이수진', day0);
  chk('일정표의 본인 휴가', pl('이수진 휴가', '이수진') === 'off' && pl('휴가', '이수진') === 'off' && pl('이수진 연차') === 'off' && pl('이수진 오전 반차', '이수진') === 'am' && pl('이수진 오후 반차') === 'pm');
  chk('다른 사람 휴가·휴가 관련 업무는 아님', !pl('김대표 휴가', '김대표') && !pl('휴가 계획서 제출', '이수진') && !pl('휴가'));
  w = nx(w + 1); ops = [{ op: 'add', title: '김대표 휴가', start: dd(w), end: dd(w), owner: '김대표' }, { op: 'add', title: '이수진 휴가', start: dd(w), end: dd(w), owner: '이수진' }]; await U1(`/api/rooms/${r}/messages`, { text: '그날 휴가예요', to: 'sched' }); await sl(300);
  const q1 = sent.filter(s => s.to === 11).length, q2 = sent.filter(s => s.to === 22).length; for (const h of ['09:00', '10:00', '13:00', '17:00', '18:00']) await at(h, w);
  chk('일정표에 휴가를 올린 날은 링크도 무단 결근도 없음', (await ab()).length === 1 && sent.filter(s => s.to === 11).length === q1 && sent.filter(s => s.to === 22).length === q2);
  chk('그날은 휴가로 기록', JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8')).orgs[0].att.leaves.filter(l => l.date === dd(w) && l.type === 'off').length === 2);
  console.log(FAILS ? `실패 ${FAILS}개` : '모두 통과'); process.exit(FAILS ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
