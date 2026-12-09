// 텔레그램 GPS 출퇴근: 사무실 위치 정하기(대표), 계정 연결, 위치로 출근·퇴근, 정상·비정상 판정, 대표가 기록 화면에서 GPS 저장, 부정확·전달한 위치 거부, 좌표는 대표와 본인만
const path = require('path'), os = require('os'), fs = require('fs'), http = require('http');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-gps-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} });
let FAILS = 0; const chk = (n, c) => { if (!c) FAILS++; console.log((c ? 'PASS ' : 'FAIL ') + n); };
const ATT = require(path.join(__dirname, '..', 'attend.js')), sl = ms => new Promise(r => setTimeout(r, ms));

const HQ = { lat: 37.5665, lng: 126.978 }, NEAR = { lat: 37.56695, lng: 126.97812 }, FAR = { lat: 37.5765, lng: 126.978 }; // 약 51m, 약 1.1km
chk('거리 계산', Math.abs(ATT.distance(HQ, FAR) - 1112) < 5 && ATT.distance(HQ, NEAR) > 45 && ATT.distance(HQ, NEAR) < 60);
chk('좌표 읽기', ATT.parseLatLng('37.5665, 126.9780').lng === 126.978 && ATT.parseLatLng('(37.5665 126.978)').lat === 37.5665 && !ATT.parseLatLng('서울시청') && !ATT.parseLatLng('126.9780, 37.5665') && !ATT.parseLatLng('0,0'));
chk('거리 범위', ATT.cleanRadius('5') === 30 && ATT.cleanRadius('99999') === 2000 && ATT.cleanRadius('') === 100);

const queue = [], sent = []; let waiter = null, mid = 100, uid = 1;
global.fetch = async (url, opt = {}) => {
  const u = String(url), ok = x => ({ ok: true, status: 200, json: async () => x });
  if (u.endsWith('/getMe')) return ok({ ok: true, result: { username: 'hb' } });
  if (u.includes('getUpdates')) return new Promise(res => { const f = () => { if (queue.length) res(ok({ ok: true, result: queue.splice(0) })); else waiter = f; }; f(); });
  if (u.endsWith('/sendMessage')) { const b = JSON.parse(opt.body); if (b.chat_id === 777) return ok({ ok: false, description: 'Forbidden' }); sent.push({ to: b.chat_id, text: b.text, kb: b.reply_markup }); return ok({ ok: true, result: { message_id: ++mid } }); }
  return ok({ ok: true, result: {} });
};
const push = x => { queue.push(x); if (waiter) { const w = waiter; waiter = null; w(); } };
const dm = async (id, x) => { push({ update_id: uid++, message: { message_id: uid, date: Math.floor(Date.now() / 1000), chat: { id, type: 'private' }, from: { id, first_name: '폰' + id }, ...x } }); await sl(120); };
const loc = (id, c, acc = 12, more = {}) => dm(id, { location: { latitude: c.lat, longitude: c.lng, horizontal_accuracy: acc }, ...more });
const G = -903, gm = async (id, name, text) => { push({ update_id: uid++, message: { message_id: uid, date: Math.floor(Date.now() / 1000), chat: { id: G, type: 'group', title: '업무방' }, from: { id, first_name: name }, text } }); await sl(200); };
const last = id => sent.filter(s => s.to === id && !/^오늘 (반차나 휴가로|야근으로)/.test(s.text)).pop() || { text: '' };
const asks = m => !!(m.kb && m.kb.keyboard && m.kb.keyboard[0][0].request_location);
Object.assign(process.env, { DATA_FILE: path.join(TMP, 'data.json'), MEDIA_DIR: path.join(TMP, 'media'), ARCHIVE_DIR: path.join(TMP, 'archive'), BACKUP_DIR: path.join(TMP, 'backups'), ADMIN_PASSWORD: 'adminpass', ANTHROPIC_API_KEY: '', PORT: '3987', TELEGRAM_BOT_TOKEN: 'x', PUBLIC_URL: '', TRUST_PROXY: '' });
require(path.join(__dirname, '..', 'server.js'));
function mk() { let ck = ''; return (p, bd) => new Promise(res => { const q = http.request('http://127.0.0.1:3987' + p, { method: bd ? 'POST' : 'GET', headers: ck ? { cookie: ck } : {} }, rs => { const sc = rs.headers['set-cookie']; if (sc) ck = sc[0].split(';')[0]; let s = ''; rs.on('data', c => s += c); rs.on('end', () => { let j; try { j = JSON.parse(s); } catch (e) { j = s; } res({ s: rs.statusCode, j }); }); }); if (bd) q.write(JSON.stringify(bd)); q.end(); }); }
(async () => {
  await sl(300); const A = mk(), U1 = mk(), U2 = mk(), X = mk();
  await A('/api/admin/login', { password: 'adminpass' });
  const o = (await A('/api/admin/orgs', { name: '마을빵공방', loginId: 'bread', password: 'password1', userName: '김대표' })).j.orgId;
  await A(`/api/admin/orgs/${o}/users`, { loginId: 'staff', password: 'password1', userName: '이수진' });
  await U1('/api/login', { loginId: 'bread', password: 'password1' }); await U2('/api/login', { loginId: 'staff', password: 'password1' });
  const r0 = (await U1('/api/state')).j.rooms[0].id; await U1(`/api/rooms/${r0}/invite`, { botId: 'attend' });
  const startOf = l => '/start ' + l.split('start=')[1];

  let r = await U2('/api/att?set=site', { op: 'add', latlng: '37.5665, 126.9780' });
  chk('구성원은 사무실 위치를 정할 수 없음', r.s === 403);
  chk('잘못된 좌표 거부', (await U1('/api/att?set=site', { op: 'add', latlng: '시청' })).s === 400);
  r = await U1('/api/att?set=site', { op: 'link', name: '본사', radius: 100 });
  const sl1 = startOf(r.j.link); await dm(11, { text: sl1 });
  chk('대표: 링크 → 텔레그램에서 위치 버튼', asks(last(11)) && last(11).text.includes('본사'));
  await loc(11, HQ, 500); chk('부정확한 위치로는 정하지 않음', last(11).text.includes('정확하지 않아요') && !(await U1('/api/att')).j.geo);
  await loc(11, HQ); let a = (await U1('/api/att')).j;
  chk('위치를 보내면 사무실로 정해짐, 위치 버튼은 치움', a.geo && a.sites[0].name === '본사' && a.sites[0].radius === 100 && last(11).kb.remove_keyboard === true);
  chk('쓴 링크는 다시 못 씀', (await dm(12, { text: sl1 }), last(12).text.includes('지난 링크')));
  a = (await U2('/api/att')).j; chk('구성원에게는 사무실 좌표를 보이지 않음', a.geo && a.sites[0].lat === undefined && a.sites[0].name === '본사');

  chk('대표는 위치를 정하면서 계정도 연결됨', (await U1('/api/att')).j.tgLinked && last(11).text.includes('김대표님 계정과 연결'));
  await dm(22, { text: '/attend' }); chk('연결하지 않은 사람의 /attend → 연결 방법 안내', last(22).text.includes('텔레그램 연결'));

  r = await U2('/api/att?set=tg', {}); await dm(22, { text: startOf(r.j.link) });
  chk('직원 계정과 텔레그램 연결', (await U2('/api/att')).j.tgLinked && last(22).text.includes('이수진님'));
  await loc(22, NEAR); chk('"출근"을 먼저 보내지 않으면 기록 안 함', last(22).text.includes('먼저 "출근"') && !(await U2('/api/att')).j.me.in);
  await dm(22, { text: '출근' }); chk('"출근" → 위치 버튼 + GPS를 저장한다는 안내', asks(last(22)) && last(22).text.includes('GPS 값은 출퇴근 기록에 저장'));
  await loc(22, NEAR, 12, { forward_date: 1 }); chk('전달한 위치는 받지 않음', last(22).text.includes('지금 위치가 아니에요'));
  await loc(22, NEAR, 12, { venue: { title: '본사' } }); chk('장소로 보낸 위치는 받지 않음', last(22).text.includes('지금 위치가 아니에요'));
  await loc(22, NEAR, 12, { date: Math.floor(Date.now() / 1000) - 600 }); chk('오래된 위치는 받지 않음', last(22).text.includes('지금 위치가 아니에요'));
  await loc(22, NEAR, 900); chk('오차가 크면 다시 보내 달라고 함', last(22).text.includes('정확하지 않아요') && !(await U2('/api/att')).j.me.in);
  await loc(22, FAR); a = (await U2('/api/att')).j;
  chk('등록한 위치 밖 → 비정상으로 기록, 거리를 알려 줌', last(22).text.includes('비정상') && last(22).text.includes('1.1km') && a.me.in && a.report.records[0].inJudge === '비정상' && a.report.people.find(x => x.name === '이수진').bad === 1);
  await dm(22, { text: '출근' }); await loc(22, NEAR); a = (await U2('/api/att')).j;
  chk('사무실에서 다시 출근 → 정상으로 바뀜', a.report.records.length === 1 && a.report.records[0].inJudge === '정상' && a.denied[0].ip === '본사 1.1km');
  chk('사무실 안 → 웹 계정으로 출근 기록 + 기업방 알림', last(22).text.includes('이수진님 출근') && a.me.in && a.report.records[0].inAt.startsWith('본사 5') && (await U1('/api/state')).j.rooms[0].msgs.some(m => m.from === 'attend' && m.text.includes('이수진님 출근')));
  await dm(22, { text: '퇴근' }); await loc(22, FAR); let rr = (await U1('/api/att')).j.report.records[0];
  chk('밖에서 퇴근 → 비정상, 대표에게 GPS가 보임', rr.outJudge === '비정상' && rr.outGps === '37.576500, 126.978000' && rr.inGps === '37.566950, 126.978120');
  let cv = (await U1('/api/att.csv')).j; chk('CSV: 정상·비정상·GPS 값', cv.includes('출근 판정,출근 GPS,퇴근 판정,퇴근 GPS') && cv.includes('정상,"37.566950, 126.978120",비정상,"37.576500, 126.978000"'));
  chk('GPS 저장은 대표만', (await U2('/api/att?set=site', { op: 'save', id: rr.id, side: 'out' })).s === 403);
  const s1 = await U1('/api/att?set=site', { op: 'save', id: rr.id, side: 'out', name: '강남지점' }); a = (await U1('/api/att')).j;
  chk('[이 GPS 저장] → 사무실로 추가되고 그 기록이 정상으로', s1.s === 200 && a.sites.length === 2 && a.sites[1].name === '강남지점' && a.report.records[0].outJudge === '정상' && a.report.records[0].outAt === '강남지점 0m');
  await U1('/api/att?set=site', { op: 'save', id: rr.id, side: 'out' }); chk('다시 눌러도 또 추가하지 않음', (await U1('/api/att')).j.sites.length === 2);
  await dm(22, { text: '퇴근' }); await loc(22, FAR); chk('저장한 위치에서는 정상 퇴근', last(22).text.includes('이수진님 퇴근') && last(22).text.includes('정상 · 강남지점') && (await U2('/api/att')).j.me.out);
  await dm(11, { text: '출근' }); await loc(11, NEAR); const seen = (await U2('/api/att')).j.report.records, cm = (await U2('/api/att.csv')).j, ow = seen.find(x => x.name === '김대표');
  chk('구성원에게는 다른 사람의 GPS를 보이지 않음 (화면·CSV)', ow.inGps === undefined && seen.find(x => x.name === '이수진').inGps && cm.split('\n').find(l => l.includes('김대표')).indexOf('37.') < 0);
  await U1('/api/att?set=tg', { op: 'unlink' });
  await dm(22, { text: '출근' }); await dm(22, { text: '취소' }); await loc(22, NEAR); chk('취소하면 기록 안 함', last(22).text.includes('먼저 "출근"'));
  const csv = (await U1('/api/att.csv')).j; chk('CSV: 텔레그램 GPS와 거리', csv.includes('텔레그램 GPS') && /본사 5\dm/.test(csv));

  // 어르신으로 연결된 대화에서도 출퇴근이 되고, 다른 말은 이야기 봇이 그대로 받음
  const el = (await U1('/api/story/elders', { name: '정영희' })).j; await dm(33, { text: '/start ' + el.code });
  r = await U1('/api/att?set=tg', {}); await dm(33, { text: startOf(r.j.link) });
  await dm(33, { text: '/attend' }); const ab = (last(33).kb.inline_keyboard || [[]])[0];
  chk('어르신으로 연결된 대화에서도 /attend → 출퇴근 봇 [출근]·[퇴근]', last(33).text.includes('김대표님') && ab.map(x => x.text).join() === '출근,퇴근');
  push({ update_id: uid++, callback_query: { id: 'c1', data: ab[0].callback_data, from: { id: 33 }, message: { message_id: 1, chat: { id: 33, type: 'private' } } } }); await sl(150); chk('[출근] 버튼 → 위치 버튼', asks(last(33)));
  await dm(33, { text: '취소' }); await dm(33, { text: '/attend@hb 출근' }); chk('/attend 출근도 됨', asks(last(33))); await dm(33, { text: '취소' });
  await dm(33, { text: '출근' }); chk('어르신으로 연결된 대화에서도 출근', asks(last(33)));
  await loc(33, NEAR); chk('끝나면 어르신 메뉴를 되돌림', last(33).text.includes('출근을 기록했어요') && JSON.stringify(last(33).kb).includes('이야기 하기'));
  const n = sent.length; await dm(33, { text: '❓ 도움말' }); chk('이야기 봇은 그대로', sent.length > n && !last(33).text.includes('출근'));

  // /story end
  await dm(33, { text: '/mkt 홍보 문구' }); chk('끝내지 않아도 다른 봇 명령은 가로채지 않음', last(33).text.includes('아직 웹앱 채팅방과 연결되지'));
  await dm(33, { text: '/story end' }); chk('/story end → 끝내고 메뉴를 치움', last(33).text.includes('이야기 봇을 끝냈어요') && last(33).kb.remove_keyboard === true);
  await dm(33, { text: '옛날에 시장에서 국수 장사를 하던 이야기를 길게 적어 보냅니다.' }); chk('끝낸 뒤에는 이야기로 받지 않음', last(33).text.includes('끝낸 상태') && (await U1('/api/story')).j.stories.length === 0);
  await dm(33, { text: '퇴근' }); await loc(33, NEAR); chk('끝낸 뒤에도 출퇴근은 됨, 어르신 메뉴는 다시 안 나옴', last(33).text.includes('김대표님 퇴근') && last(33).kb.remove_keyboard === true);
  await dm(33, { text: '/story' }); chk('/story → 다시 시작 (메뉴 + 질문)', sent.slice(-2).some(x => JSON.stringify(x.kb || '').includes('이야기 하기')) && last(33).text.includes('「'));
  await dm(33, { text: '옛날에 시장에서 국수 장사를 하던 이야기를 길게 적어 보냅니다.' }); chk('다시 시작하면 이야기를 받음', (await U1('/api/story')).j.stories.length === 1);
  await dm(33, { text: '/story 끝' }); await dm(33, { text: '/story@hb' }); chk('하던 이야기를 이어서 함', last(33).text.includes('사진') && (await U1('/api/story')).j.stories.length === 1);

  // 단톡
  const code = (await U1(`/api/rooms/${r0}/link`, {})).j.code; await gm(55, '박민호', '/link ' + code);
  await gm(55, '박민호', '출근'); chk('단톡 "출근" → 1:1로 위치 버튼 (PUBLIC_URL 없이)', asks(last(55)) && last(G).text.includes('1:1 대화에서'));
  await loc(55, NEAR); chk('연결하지 않은 사람은 텔레그램 이름으로 기록, 출근은 단톡에 알리지 않음', (await U1('/api/att')).j.today.some(t => t.name === '박민호' && t.kind === 'telegram' && t.in) && !sent.some(x => x.to === G && x.text.includes('박민호님 출근')));
  await gm(777, '최지원', '출근'); chk('1:1을 연 적 없으면 안내', last(G).text.includes('1:1 메시지를 보낼 수 없어요'));

  await sl(400);
  const arch = fs.readdirSync(path.join(TMP, 'archive', o)).filter(f => f.startsWith('att')).map(f => fs.readFileSync(path.join(TMP, 'archive', o, f), 'utf8')).join('');
  chk('영구 기록(archive)에는 직원 좌표를 남기지 않음', arch.includes('telegram-gps') && !arch.includes('37.56695'));
  a = (await U1('/api/att')).j; for (const x of a.sites) await U1('/api/att?set=site', { op: 'remove', id: x.id });
  await dm(22, { text: '출근' }); chk('사무실 위치를 지우면 안내', !(await U1('/api/att')).j.geo && last(22).text.includes('아직 사무실 위치를'));
  console.log(FAILS ? `실패 ${FAILS}개` : '모두 통과'); process.exit(FAILS ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
