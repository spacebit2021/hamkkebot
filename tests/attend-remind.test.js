// 출퇴근 봇 매일 알림: 9:00 출근 → 10:00 오전 반차 → 13:00 급휴가 → 18:00 무단 결근, 18:00 퇴근·야근 → 21:00 야근 퇴근 — 1:1 버튼, 단톡 링크, 하루 한 번, 이미 기록한 사람·끝낸 사람 제외
const path = require('path'), os = require('os'), fs = require('fs'), http = require('http');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-rem-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} });
let FAILS = 0; const chk = (n, c) => { if (!c) FAILS++; console.log((c ? 'PASS ' : 'FAIL ') + n); }, sl = ms => new Promise(r => setTimeout(r, ms));
const ATT = require(path.join(__dirname, '..', 'attend.js'));
const queue = [], sent = []; let waiter = null, mid = 100, uid = 1;
global.fetch = async (url, opt = {}) => {
  const u = String(url), ok = x => ({ ok: true, status: 200, json: async () => x });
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
Object.assign(process.env, { DATA_FILE: path.join(TMP, 'data.json'), MEDIA_DIR: path.join(TMP, 'media'), ARCHIVE_DIR: path.join(TMP, 'archive'), BACKUP_DIR: path.join(TMP, 'backups'), ADMIN_PASSWORD: 'adminpass', ANTHROPIC_API_KEY: '', PORT: '3985', TELEGRAM_BOT_TOKEN: 'x', PUBLIC_URL: '', ATT_TICK_MS: '30' });
require(path.join(__dirname, '..', 'server.js'));
function mk() { let ck = ''; return (p, bd) => new Promise(res => { const q = http.request('http://127.0.0.1:3985' + p, { method: bd ? 'POST' : 'GET', headers: ck ? { cookie: ck } : {} }, rs => { const sc = rs.headers['set-cookie']; if (sc) ck = sc[0].split(';')[0]; let s = ''; rs.on('data', c => s += c); rs.on('end', () => res({ s: rs.statusCode, j: JSON.parse(s) })); }); if (bd) q.write(JSON.stringify(bd)); q.end(); }); }
(async () => {
  await sl(300); const A = mk(), U1 = mk(), U2 = mk(), G = -90, loc = { location: { latitude: 37.5665, longitude: 126.978, horizontal_accuracy: 10 } };
  await A('/api/admin/login', { password: 'adminpass' });
  const o = (await A('/api/admin/orgs', { name: '빵집', loginId: 'bread', password: 'password1', userName: '김대표' })).j.orgId;
  await A(`/api/admin/orgs/${o}/users`, { loginId: 'staff', password: 'password1', userName: '이수진' });
  await U1('/api/login', { loginId: 'bread', password: 'password1' }); await U2('/api/login', { loginId: 'staff', password: 'password1' });
  const r = (await U1('/api/state')).j.rooms[0].id; await U1(`/api/rooms/${r}/invite`, { botId: 'attend' });
  chk('새 방에 일정 봇이 기본으로', (await U1('/api/state')).j.rooms[0].bots.includes('sched') && (await U1('/api/rooms', { name: '둘째 방' })).j.bots.includes('sched'));
  await U1('/api/att?set=site', { op: 'add', name: '본사', latlng: '37.5665, 126.9780' });
  for (const [U, id] of [[U1, 11], [U2, 22]]) await say(id, id, { text: '/start ' + (await U('/api/att?set=tg', {})).j.link.split('start=')[1] });
  await say(G, 11, { text: '/link ' + (await U1(`/api/rooms/${r}/link`, {})).j.code });

  await say(22, 22, { text: '/attend' }); await tap(22, last(22).kb.inline_keyboard[1].find(x => x.text === '휴가').callback_data); chk('9시 전 /attend의 [휴가] → 단톡에 알림', last(G).text.includes('이수진님 오늘 휴가'));
  const sch = async () => (await U1('/api/sched')).j.items.map(x => `${x.title}/${x.start}/${x.end}/${x.owner}`).join(); chk('휴가를 일정표에 적음', await sch() === `이수진 휴가/${day0}/${day0}/이수진`);
  chk('한 사람의 휴가는 회사 휴무가 아님', !require(path.join(__dirname, '..', 'sched.js')).holidayOn({ items: (await U1('/api/sched')).j.items }, day0) || !!require(path.join(__dirname, '..', 'sched.js')).HOLIDAYS[day0]);
  await at('08:59'); chk('9시 전에는 보내지 않음', !rem(11).length && !rem(G).length);
  await at('09:00'); chk('9:00 → 직원 1:1에 [출근하기]와 [오전 반차]·[오후 반차]·[휴가], 휴가인 사람은 빼고', rem(11).length === 1 && rem(22).length === 0 && rem(11)[0].kb.inline_keyboard.flat().map(x => x.text).join() === '출근하기,오전 반차,오후 반차,휴가');
  chk('9:00 단톡 출근 링크에 오늘 휴가인 사람', rem(G)[0].text.includes('오늘 휴가: 이수진'));
  chk('9:00 → 단톡에 링크', rem(G).length === 1 && /^https:\/\/t\.me\/hb\?start=A[0-9A-F]{9}$/.test(btns(rem(G)[0])[0].url));
  await at('09:10'); chk('하루에 한 번만', rem(11).length === 1 && rem(G).length === 1);
  await tap(22, 'at|in'); chk('버튼 → 위치 버튼', asks(last(22))); await say(22, 22, loc); chk('위치 → 출근 기록 (휴가는 지워짐)', !!(await U2('/api/att')).j.me.in && (await U2('/api/att')).j.me.tag === '');
  chk('출근하면 일정표의 휴가도 지움', await sch() === '');
  await tap(22, 'at|pm|' + day0); chk('오후 반차를 일정표에 적음', (await sch()).startsWith('이수진 오후 반차/')); chk('출근한 뒤 오후 반차 → 단톡 알림 + [퇴근하기]', (await U2('/api/att')).j.me.tag === '오후 반차' && last(G).text.includes('이수진님 오늘 오후 반차') && btns(last(22))[0].text === '퇴근하기');
  chk('오후 반차 집계', (await U1('/api/att')).j.report.people.find(x => x.name === '이수진').pm === 1);
  await tap(22, 'at|xl|' + day0); chk('반차 취소도 단톡에 알림', last(G).text.includes('오후 반차 취소') && await sch() === '' && (await U2('/api/att')).j.me.tag === '');
  const code = '/start ' + btns(rem(G)[0])[0].url.split('start=')[1];
  await say(55, 55, { text: code }); chk('단톡 링크 → 누른 사람의 1:1에서 위치 버튼', asks(last(55)));
  await say(55, 55, loc); await say(66, 66, { text: code }); chk('단톡 링크는 여러 사람이 씀', last(55).text.includes('출근') && asks(last(66)) && (await U1('/api/att')).j.today.some(t => t.name === '폰55' && t.in));

  const B = (id, t) => (btns(rem(id).slice(-1)[0]).find(x => x.text === t) || {}).callback_data, me = async U => (await U('/api/att')).j.me;
  await at('10:00'); chk('10:00 → 출근 안 한 사람에게만 오전 반차, 단톡에는 안 보냄', !!B(11, '오전 반차') && rem(22).length === 0 && rem(G).length === 1);
  await at('13:00'); chk('13:00 → 반차도 안 누르면 급휴가', !!B(11, '급휴가') && rem(11).length === 3 && rem(22).length === 0);
  const dayBtn = B(11, '급휴가'); await tap(11, dayBtn); chk('급휴가 기록 + 단톡 알림', (await me(U1)).tag === '급휴가' && last(G).text.includes('김대표님 오늘 급휴가'));
  await tap(11, btns(last(11))[0].callback_data); chk('휴가 취소', (await me(U1)).tag === '' && last(11).text.includes('취소했어요'));
  await tap(11, dayBtn.replace('day', 'am')); chk('오전 반차 → 단톡 알림, 오후에 [출근하기], 일정표', await sch() === `김대표 오전 반차/${day0}/${day0}/김대표` && last(G).text.includes('김대표님 오늘 오전 반차') && (await me(U1)).tag === '오전 반차' && btns(last(11))[0].text === '출근하기');
  await tap(11, 'at|in'); await say(11, 11, loc); const ch = sent.filter(s => s.to === 11).pop();
  chk('출근 뒤에 바꿀 수 있는 버튼', ch.text.startsWith('오늘 반차나 휴가로') && btns(ch).map(x => x.text).join() === '오후 반차,휴가,반차 취소' && (await me(U1)).in && (await me(U1)).tag === '오전 반차');
  await tap(11, btns(ch)[1].callback_data); chk('출근 뒤 휴가로 바꿈: 출근 기록은 남고 단톡·일정표도 바뀜', (await me(U1)).in && (await me(U1)).tag === '휴가' && last(G).text.includes('김대표님 오늘 휴가') && (await sch()).startsWith('김대표 휴가/'));
  await at('17:00'); chk('18:00 전에는 퇴근 링크를 보내지 않음', rem(22).length === 0 && rem(G).length === 1);
  await say(22, 22, { text: '/attend' }); chk('18:00 전에는 /attend의 [퇴근]으로', last(22).kb.inline_keyboard[0][1].callback_data === 'at|out');
  await at('18:00'); chk('18:00 → 출근한 사람에게만 퇴근·야근 링크', !!B(22, '야근') && rem(22).length === 1 && B(22, '퇴근하기') === 'at|out' && rem(11).length === 3 && rem(G).length === 2);
  await tap(22, dayBtn); chk('다른 사람도 출근 뒤 급휴가', (await me(U2)).tag === '급휴가' && last(22).text.includes('기록은 남아 있어요')); await tap(22, 'at|xl|' + day0); chk('취소하면 출근으로 돌아옴', (await me(U2)).in && (await me(U2)).tag === '');
  await tap(22, B(22, '야근')); chk('야근 기록', (await me(U2)).tag === '야근' && last(22).text.includes('오후 9시'));
  await at('21:00'); chk('21:00 → 야근 누른 사람에게만 야근 퇴근 링크', B(22, '야근 퇴근하기') === 'at|out' && rem(22).length === 2 && rem(11).length === 3);
  await tap(22, 'at|out'); await say(22, 22, loc); chk('야근 퇴근 기록', !!(await me(U2)).out && (await me(U2)).tag === '야근');
  // 퇴근한 뒤 야근으로
  const oc = sent.filter(s => s.to === 22).pop(); chk('야근 퇴근 뒤 [야근 취소]', btns(oc)[0].text === '야근 취소'); await tap(22, btns(oc)[0].callback_data); chk('야근 취소: 퇴근 기록은 남음', (await me(U2)).out && (await me(U2)).tag === '');
  await tap(22, 'at|ot|' + day0); chk('퇴근한 뒤에도 야근으로 바꿈, 퇴근 기록은 남음', (await me(U2)).out && (await me(U2)).tag === '야근' && last(22).text.includes('퇴근 시각이 그때로'));
  const o1 = (await me(U2)).out; await tap(22, 'at|out'); await say(22, 22, loc); chk('다시 퇴근하면 퇴근 시각이 바뀌고 야근은 그대로', (await me(U2)).out > o1 && (await me(U2)).tag === '야근');
  const AT = { records: [], sites: [{ name: 'x', lat: 37, lng: 127, radius: 100 }] }, W = { key: 'u:9', name: '가' }, L9 = { lat: 37, lng: 127, acc: 1 }, T9 = Date.parse(day0 + 'T09:00:00+09:00');
  ATT.actGeo(AT, W, 'in', L9, T9); ATT.actGeo(AT, W, 'out', L9, T9 + 8 * 36e5); ATT.setOvertime(AT, W, T9 + 9 * 36e5); const af = AT.records[0].ot.after; ATT.actGeo(AT, W, 'out', L9, T9 + 12 * 36e5);
  chk('퇴근 뒤 야근이면 21:00 링크 대상, 다시 퇴근하면 아님', af === true && !AT.records[0].ot.after && AT.records[0].out.at === T9 + 12 * 36e5);
  const r0 = (await U1('/api/att')).j.report.people.find(x => x.name === '김대표'); chk('휴가로 바꾼 날은 출근한 날로 세지 않음', r0.days === 0 && r0.leave === 1 && r0.noOut === 0);
  await tap(11, 'at|am|' + day0); const rp = (await U1('/api/att')).j.report; chk('월 집계: 반차·야근', rp.people.find(x => x.name === '김대표').am === 1 && rp.people.find(x => x.name === '이수진').ot === 1 && rp.records.some(x => x.tag === '오전 반차' && x.in));
  await sl(700); const ct = ATT.csv(JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8')).orgs[0].att, day0.slice(0, 7)); chk('CSV 구분', ct.includes(',구분') && /김대표,텔레그램 GPS.*오전 반차/.test(ct) && /이수진.*야근/.test(ct));

  await say(11, 11, { text: '/attend end' }); chk('/attend end는 없음 (1:1)', last(11).text.includes('끝낼 수 없어요')); await say(G, 22, { text: '/attend end' }); chk('/attend end는 없음 (단톡)', last(G).text.includes('끝낼 수 없어요'));
  await at('09:40', 1); chk('30분 넘게 지났으면 보내지 않음', rem(22).length === 2);
  await tap(22, dayBtn); chk('지난 날의 버튼은 기록하지 않음', last(22).text.includes('보낸 버튼이라'));
  await at('09:05', 2); chk('다음 날 다시 보냄', rem(22).length === 3 && rem(11).length === 4 && rem(G).length === 3); await U1('/api/att?set=tg', { op: 'unlink' });

  chk('단톡에는 출근·퇴근·야근을 알리지 않음', !sent.some(x => x.to === G && /님 (출근|퇴근|야근) /.test(x.text)));

  // 방과 연결된 1:1 대화에서도 버튼이 됨
  await say(22, 22, { text: '/link ' + (await U1(`/api/rooms/${r}/link`, {})).j.code }); await say(22, 22, { text: '/attend' });
  await at('09:00', 3); chk('방과 연결된 1:1에는 한 번만', rem(22).length === 4); await tap(22, 'at|out'); chk('방과 연결된 1:1에서도 버튼이 됨', asks(last(22)));
  // 무단 결근
  const wd = d => new Date(Date.parse(day0) + d * 864e5).getUTCDay(), next = (from, f) => { while (!f(wd(from))) from++; return from; }, dk = d => new Date(Date.parse(day0) + d * 864e5).toISOString().slice(0, 10);
  const saved = async () => { await sl(700); return JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8')).orgs[0].att.leaves.filter(l => l.type === 'absent'); }, work = x => x > 0 && x < 6;
  const d1 = next(5, work); await at('18:00', d1); chk('13:00 알림을 못 받은 날은 결근으로 하지 않음', (await saved()).length === 0);
  const d2 = next(d1 + 1, work), g0 = sent.filter(s => s.to === G).length; await at('13:00', d2); chk('13:00에 무단 결근을 미리 알림', last(22).text.includes('무단 결근으로 기록돼요')); const b2 = B(22, '급휴가');
  await at('18:00', d2); let ab = await saved(); chk('18:00 → 무단 결근 기록, 본인에게만 알림', ab.length === 1 && ab[0].name === '이수진' && ab[0].date === dk(d2) && last(22).text.includes('무단 결근으로 기록했어요') && sent.filter(s => s.to === G).length === g0);
  chk('무단 결근은 일정표에 적지 않음', !(await sch()).includes('결근'));
  await tap(22, b2); chk('결근이 된 뒤에는 본인이 휴가로 못 바꿈', last(22).text.includes('대표에게') && (await saved()).length === 1);
  chk('무단 결근 취소는 대표만', (await U2('/api/att?set=absent', { key: ab[0].key, date: ab[0].date })).s === 403 && (await U1('/api/att?set=absent', { key: ab[0].key, date: ab[0].date })).s === 200 && (await saved()).length === 0);
  const d3 = next(d2 + 1, x => x === 6); await at('13:00', d3); await at('18:00', d3); chk('주말은 결근으로 하지 않음', (await saved()).length === 0);
  const d4 = next(d3 + 1, work); await at('13:00', d4); await tap(22, B(22, '급휴가')); await at('18:00', d4); chk('급휴가를 누르면 결근이 아님', (await saved()).length === 0);

  // 쉬는 날: 일정표를 봄
  const SC = require(path.join(__dirname, '..', 'sched.js')), it = (title, o = {}) => ({ items: [{ title, start: '2027-03-02', end: '2027-03-03', status: 'active', owner: '', ...o }] });
  chk('일정표의 휴무', ['회사 휴무', '임시공휴일', '창립기념일 휴무', '공휴일', '전 직원 휴무 (이사)'].every(t => SC.holidayOn(it(t), '2027-03-03')) && !SC.holidayOn(it('회사 휴무'), '2027-03-04'));
  chk('한 사람의 휴무·취소한 휴무·공휴일 준비는 아님', !SC.holidayOn(it('이수진 휴무'), '2027-03-02') && !SC.holidayOn(it('휴무', { owner: '이수진' }), '2027-03-02') && !SC.holidayOn(it('회사 휴무', { status: 'cancelled' }), '2027-03-02') && !SC.holidayOn(it('공휴일 행사 준비'), '2027-03-02'));
  chk('법정 공휴일은 기본, "정상 근무"를 올리면 근무일', SC.holidayOn(null, '2026-12-25') === '성탄절' && !SC.holidayOn(it('정상 근무', { start: '2027-03-01' }), '2027-03-01'));
  const hd = Object.keys(SC.HOLIDAYS).find(x => x > dk(d4 + 1) && work(new Date(Date.parse(x)).getUTCDay())), hn = hd && Math.round((Date.parse(hd) - Date.parse(day0)) / 864e5);
  if (hd) { const h0 = rem(22).length; for (const t of ['09:00', '10:00', '13:00', '18:00']) await at(t, hn); chk('공휴일에는 링크도 결근도 없음', rem(22).length === h0 && (await saved()).length === 0); await at('09:00', next(hn + 1, work)); }

  const n6 = rem(22).length; await U1('/api/att?set=site', { op: 'remove', id: (await U1('/api/att')).j.sites[0].id });
  await at('09:00', (hn || d4) + 30); chk('사무실을 정하지 않은 기업에는 보내지 않음', rem(22).length === n6);
  console.log(FAILS ? `실패 ${FAILS}개` : '모두 통과'); process.exit(FAILS ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
