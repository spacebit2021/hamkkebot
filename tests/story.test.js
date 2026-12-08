// 어르신 이야기 봇: 텔레그램 1:1 연결 → 음성·사진 → 받아쓰기(가짜 STT) → 대본 정리(가짜 AI) → 어르신 확인 버튼
// → 담당자 확인, 받아쓰기 꺼짐일 때 담당자가 글로 옮기기, 활동 기록·월별 합계·CSV, 다른 기업 격리
const path = require('path'), os = require('os'), fs = require('fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-story-'));
process.env.DATA_FILE = path.join(TMP, 'data.json');
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} });
let FAILS = 0;
const chk = (n, c) => { if (!c) FAILS++; console.log((c ? 'PASS ' : 'FAIL ') + n); };
const STORY = require(path.join(__dirname, '..', 'story.js'));

// --- 단위 ---
const d0 = STORY.parseDraft('```json\n{"title":"동부시장 이야기","summary":["a","b","c","d"],"script":"저는 동부시장에서…","checks":[]}\n```');
chk('대본 JSON 읽기 (코드 블록·요약 3줄 제한)', d0 && d0.title === '동부시장 이야기' && d0.summary.length === 3 && d0.script.startsWith('저는'));
chk('대본이 없으면 실패', STORY.parseDraft('{"title":"x"}') === null && STORY.parseDraft('그냥 글') === null);
chk('받아쓰기에 없는 숫자 찾기', STORY.newFacts({ transcript: '1970년대에 3,000원 받고', fixes: [{ text: '다섯 살 때가 아니라 7살' }], draft: { script: '1970년대에 3000원, 7살 때, 1975년에' } }).join() === '1975');
const org = { elders: [{ id: 'e1', name: '김순자' }, { id: 'e2', name: '박영수' }], storyActs: [] }, st1 = { id: 's1', n: 1 }, el = org.elders[0];
const T = Date.parse('2026-12-03T01:00:00Z');
STORY.logAct(org, el, st1, 'voice', { min: 1.5 }, T); STORY.logAct(org, el, st1, 'voice', { min: 1 }, T + 1);
STORY.logAct(org, el, st1, 'photo', { count: 1 }, T); STORY.logAct(org, el, st1, 'photo', { count: 1 }, T);
STORY.logAct(org, el, st1, 'fix', {}, T); STORY.logAct(org, el, st1, 'fix', {}, T); STORY.logAct(org, el, st1, 'confirm', {}, T);
chk('같은 이야기: 경험 제공·자료 제공은 1건 (시간·장수 누적), 고쳐 말하기는 1번마다', org.storyActs.length === 5 && org.storyActs[0].min === 2.5 && org.storyActs[1].count === 2);
let rep = STORY.monthReport(org, '2026-12');
const kim = rep.people.find(p => p.name === '김순자');
chk('단가가 없으면 금액은 "단가 미정"(null), 활동 없는 어르신은 0', kim.amount === null && kim.missingRates.length === 4 && rep.people.find(p => p.name === '박영수').amount === 0);
chk('단가 검사', STORY.cleanRates({ voice: 3000, photo: '', fix: -1 }).errors.length === 1 && STORY.cleanRates({ voice: 3000, photo: '' }).rates.photo === null);
org.storyRates = STORY.cleanRates({ voice: 3000, photo: 500, confirm: 1000, fix: 200 }).rates;
rep = STORY.monthReport(org, '2026-12');
chk('단가가 모두 있으면 금액 = 건수 × 단가', rep.people.find(p => p.name === '김순자').amount === 3000 + 500 + 1000 + 200 * 2);
chk('다른 달은 비어 있음', STORY.monthReport(org, '2026-11').acts.length === 0);
const c0 = STORY.csv(org, '2026-12');
chk('CSV: BOM·머리글·합계 줄', c0.startsWith('﻿날짜,어르신') && c0.includes('합계,김순자,1편') && c0.includes('2026-12-03,김순자,1,경험 제공,2.5'));

// --- 통합 (가짜 텔레그램 · 가짜 STT · 가짜 AI) ---
const queue = [], sent = []; let waiter = null, mid = 100, sttN = 0, sttDown = false, llmCalls = [], qCalls = [], sttText = null;
const DRAFT = n => JSON.stringify({ title: '동부시장 이야기', summary: ['젊을 때 동부시장에서 장사', '새벽 네 시에 문을 열었음', '단골손님이 많았음'], script: n === 1 ? '저는 1975년부터 동부시장에서 장사를 했어요. 새벽 4시에 문을 열었지요.' : '저는 동부시장에서 장사를 했어요. 새벽 4시에 문을 열었지요.', checks: n === 1 ? ['단골손님 실명이 나옴'] : [] });
global.fetch = async (url, opt = {}) => {
  const u = String(url), ok = x => ({ ok: true, status: 200, json: async () => x });
  if (u.includes('/v1/messages') && JSON.parse(opt.body).system.includes('인터뷰 작가')) { const b = JSON.parse(opt.body); qCalls.push(b); const chemo = b.messages[0].content.includes('항암'); return ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: (chemo ? ['1. 항암 치료 받으러 가는 날 아침은 어떻게 시작하세요?', '2. 치료받으러 갈 때 누가 곁에 있어 주나요?', '3. 치료받는 동안 마음을 편하게 해 주는 것이 있나요?', '4. 치료 뒤 집에 돌아오면 어떻게 쉬세요?', '5. 요즘 입맛이 당기는 음식 이야기를 들려주세요.', '6. 같은 치료를 받는 분들께 해 주고 싶은 말이 있나요?', '7. 젊을 때 가장 좋아하던 노래 이야기를 들려주세요.', '8. 요즘 가장 고마운 사람 이야기를 들려주세요.'] : ['손주들과 보내는 하루는 어떻게 시작되나요?', '손주가 처음 할머니라고 불렀던 날 이야기를 들려주세요.', '손주들이 좋아하는 할머니 음식은 무엇인가요?']).join('\n') }] }); }
  if (u.includes('/v1/messages')) { const b = JSON.parse(opt.body); llmCalls.push(b); return ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: DRAFT(llmCalls.length) }], usage: { input_tokens: 100, output_tokens: 50 } }); }
  if (u.includes('/v1/audio/transcriptions')) { sttN++; if (sttDown) return { ok: false, status: 503, json: async () => ({}) }; return ok({ text: sttText ? sttText : sttN === 1 ? '젊을 때 동부시장에서 장사를 했어요 새벽 4시에 문을 열었지요' : sttN === 2 ? '단골손님이 많았어요' : '시장 이름은 동부시장이 맞고 연도는 모르겠어요' }); }
  if (u.includes('/file/bot')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([79, 103, 103, 83, 1, 2, 3]).buffer };
  if (u.endsWith('/getMe')) return ok({ ok: true, result: { username: 'hbbot' } });
  if (u.includes('getUpdates')) return new Promise(res => { const f = () => { if (queue.length) res(ok({ ok: true, result: queue.splice(0) })); else waiter = f; }; f(); });
  if (u.endsWith('/getFile')) { const b = JSON.parse(opt.body); return ok({ ok: true, result: { file_path: b.file_id.startsWith('p') ? `photos/${b.file_id}.jpg` : `voice/${b.file_id}.oga`, file_size: 7 } }); }
  if (u.endsWith('/sendMessage')) { const b = JSON.parse(opt.body); mid++; sent.push({ to: b.chat_id, text: b.text, btn: b.reply_markup && b.reply_markup.inline_keyboard, kb: b.reply_markup && b.reply_markup.keyboard }); return ok({ ok: true, result: { message_id: mid } }); }
  return ok({ ok: true, result: {} });
};
const push = x => { queue.push(x); if (waiter) { const w = waiter; waiter = null; w(); } };
let uid = 1;
const pm = (chat, extra) => ({ update_id: uid++, message: { message_id: 10 + uid, chat: { id: chat, type: 'private' }, from: { id: chat, first_name: '순자' }, ...extra } });
const cb = (chat, data) => ({ update_id: uid++, callback_query: { id: 'cq' + uid, data, from: { id: chat }, message: { message_id: 1, chat: { id: chat, type: 'private' } } } });
const lastTo = c => sent.filter(s => s.to === c).pop() || {};
const btn = (m, label) => { for (const row of m.btn || []) for (const b of row) if (b.text === label) return b.callback_data; return null; };
Object.assign(process.env, { ADMIN_PASSWORD: 'adminpass', ANTHROPIC_API_KEY: 'k', PORT: '3994', TELEGRAM_BOT_TOKEN: 'x', PUBLIC_URL: 'http://localhost:3994', STT_PROVIDER: 'openai', STT_BASE_URL: 'http://stt.local', MEDIA_DIR: path.join(TMP, 'media') });
require(path.join(__dirname, '..', 'server.js'));
const http = require('http');
function mk() { let ck = ''; return (p, bd) => new Promise(res => { const q = http.request('http://localhost:3994' + p, { method: bd ? 'POST' : 'GET', headers: ck ? { cookie: ck } : {} }, rs => { const sc = rs.headers['set-cookie']; if (sc) ck = sc[0].split(';')[0]; const ch = []; rs.on('data', c => ch.push(c)); rs.on('end', () => { const buf = Buffer.concat(ch); let j; try { j = JSON.parse(buf.toString()); } catch (e) { j = buf; } res({ s: rs.statusCode, j, h: rs.headers }); }); }); if (bd) q.write(JSON.stringify(bd)); q.end(); }); }
const A = mk(), U = mk(), M = mk(), X = mk(), sl = ms => new Promise(res => setTimeout(res, ms));
const C1 = 5001, C2 = 5002;
(async () => {
  await sl(300);
  await A('/api/admin/login', { password: 'adminpass' });
  await A('/api/admin/orgs', { name: '늘봄마을', loginId: 'neulbom', password: 'password1', userName: '이대표' });
  await A('/api/admin/orgs', { name: '다른기업', loginId: 'other', password: 'password1' });
  const ad = (await A('/api/admin/state')).j, o = ad.orgs.find(x => x.name === '늘봄마을').id;
  await A(`/api/admin/orgs/${o}/charge`, { amount: 10 });
  await A(`/api/admin/orgs/${o}/users`, { loginId: 'staff', password: 'password1', userName: '최담당' });
  await U('/api/login', { loginId: 'neulbom', password: 'password1' }); await M('/api/login', { loginId: 'staff', password: 'password1' }); await X('/api/login', { loginId: 'other', password: 'password1' });
  const r0 = (await U('/api/state')).j.rooms[0].id;
  await U(`/api/rooms/${r0}/invite`, { botId: 'story' });
  let st = (await U('/api/state')).j;
  chk('이야기 봇: 요청당 1토큰 (대본 정리)', st.costs.story === 1);

  // 어르신 등록 → 연결
  let r = await M('/api/story/elders', { name: '김순자', memo: '화·목' });
  chk('구성원도 어르신 등록 → 연결 코드·딥링크', r.j.ok && /^E[0-9A-F]{9}$/.test(r.j.code) && r.j.link === `https://t.me/hbbot?start=${r.j.code}`);
  const code1 = r.j.code;
  chk('빈 이름 거부', (await M('/api/story/elders', { name: ' ' })).s === 400);
  push(pm(C1, { text: '/start E000000000' })); await sl(80);
  chk('틀린 코드 안내', lastTo(C1).text.includes('연결 코드가 맞지 않아요'));
  push(pm(C1, { text: `https://t.me/hbbot?start=${code1}` })); await sl(100);
  let m = lastTo(C1);
  chk('연결 → 환영(늘 보이는 메뉴 버튼) + [이야기 시작] 버튼, 기업방 알림', sent.some(x => x.to === C1 && x.text.includes('김순자님, 반갑습니다') && x.kb && x.kb[0][0].text === '🎤 이야기 하기') && btn(m, '이야기 시작') && (await U('/api/state')).j.rooms[0].msgs.some(x => x.from === 'story' && x.text.includes('김순자 어르신이 텔레그램과 연결')));
  push(cb(C1, btn(m, '이야기 시작'))); await sl(80);
  m = lastTo(C1);
  chk('오늘의 질문 (기본 목록 첫 질문) + [다른 질문]', m.text.includes('오늘의 질문') && m.text.includes(STORY.DEFAULT_PROMPTS[0]) && btn(m, '다른 질문'));

  // 너무 짧은 음성 → 안내만
  push(pm(C1, { voice: { file_id: 'v0', duration: 1 } })); await sl(80);
  chk('2초 미만 음성은 받지 않고 안내', lastTo(C1).text.includes('너무 짧게'));
  // 음성 2개 + 사진 1장
  push(pm(C1, { voice: { file_id: 'v1', duration: 95 } })); await sl(150);
  m = lastTo(C1);
  chk('음성 → 감사 + 사진 요청 + [사진 없어요]', m.text.includes('잘 들었습니다') && btn(m, '사진 없어요'));
  push(pm(C1, { voice: { file_id: 'v2', duration: 30 } })); await sl(150);
  chk('이어서 보낸 음성도 같은 이야기로', lastTo(C1).text.includes('이어서 말씀하신 것'));
  push(pm(C1, { photo: [{ file_id: 'p1s', width: 90 }, { file_id: 'p1', width: 1280 }] })); await sl(150);
  m = lastTo(C1);
  chk('사진 → 장수 + [다 보냈어요]', m.text.includes('사진 1장 받았어요') && btn(m, '다 보냈어요'));
  let sv = (await M('/api/story')).j, s1 = sv.stories[0];
  chk('이야기 #1: 음성 2개(125초)·사진 1장, 사진 기다림', s1.n === 1 && s1.audio === 2 && s1.audioSec === 125 && s1.photos === 1 && s1.status === 'photos' && s1.prompt === STORY.DEFAULT_PROMPTS[0]);
  push(cb(C1, btn(m, '다 보냈어요'))); await sl(100);
  m = lastTo(C1);
  chk('사진이 있으면 사진 속 사람 허락 질문 (버튼 3개)', m.text.includes('다른 분 얼굴') && m.btn.length === 3);
  push(cb(C1, btn(m, '네, 허락은 못 받았어요'))); await sl(400);
  m = lastTo(C1);
  chk('받아쓰기 2개를 이어 붙여 대본 정리 → 요약 3줄 + 확인 버튼', m.text.includes('「동부시장 이야기」') && m.text.includes('· 새벽 네 시에') && btn(m, '맞아요') && btn(m, '고칠 게 있어요') && btn(m, '대본 전체 보기'));
  chk('AI 입력: 받아쓰기 두 조각·질문·규칙(지어내지 않기)', llmCalls.length === 1 && llmCalls[0].messages[0].content.includes('새벽 4시에') && llmCalls[0].messages[0].content.includes('단골손님') && llmCalls[0].system.includes('새로 넣지 마세요'));
  chk('허락 못 받음 안내도 보냄', sent.some(s => s.to === C1 && s.text.includes('가리거나 사진을 빼고')));
  sv = (await M('/api/story')).j; s1 = sv.stories[0];
  chk('토큰 1개 사용 (10→9), 받아쓰기에 없는 숫자 1975 표시', sv.wallet === 9 && s1.facts.join() === '1975' && s1.checks === 1 && s1.people === 'no');
  push(cb(C1, btn(m, '대본 전체 보기'))); await sl(80);
  chk('대본 전체 보기', lastTo(C1).text.includes('1975년부터') && btn(lastTo(C1), '맞아요'));
  // 고치기: 글로
  push(cb(C1, btn(m, '고칠 게 있어요'))); await sl(80);
  chk('고칠 게 있어요 → 말씀이나 글로 안내', lastTo(C1).text.includes('어느 부분이 틀렸는지'));
  push(pm(C1, { text: '1975년이 아니에요. 연도는 기억이 안 나요' })); await sl(400);
  m = lastTo(C1);
  chk('고친 내용으로 다시 정리 (v2) → 다시 확인', llmCalls.length === 2 && llmCalls[1].messages[0].content.includes('[고쳐 말한 내용') && llmCalls[1].messages[0].content.includes('[앞서 정리한 대본]') && btn(m, '맞아요'));
  push(cb(C1, btn(m, '맞아요'))); await sl(150);
  chk('맞아요 → 감사 + [다음 이야기 하기]', lastTo(C1).text.includes('확인해 주셔서 고맙습니다') && btn(lastTo(C1), '다음 이야기 하기'));
  push(cb(C1, btn(m, '맞아요'))); await sl(80);
  chk('같은 버튼 두 번 → 이미 확인', lastTo(C1).text.includes('이미 확인한 이야기'));
  st = (await U('/api/state')).j;
  chk('기업방에 확인 알림 (사진 허락 없음 표시)', st.rooms[0].msgs.some(x => x.from === 'story' && x.text.includes('대본을 확인했어요') && x.text.includes('허락 못 받음')));
  sv = (await M('/api/story')).j; s1 = sv.stories[0];
  chk('담당자 확인 필요 상태, v2에는 새 숫자 없음, 토큰 2개 사용', s1.status === 'review' && s1.facts.length === 0 && sv.wallet === 8 && s1.fixes === 1);
  let det = (await M(`/api/story/s/${s1.id}`)).j;
  chk('자세히: 음성·사진 주소, 받아쓰기, 활동 5건(경험·자료·동의·고침·확인)', det.audioList.length === 2 && det.photoList.length === 1 && det.transcript.includes('단골손님') && det.acts.map(a => a.type).sort().join() === 'confirm,consent,fix,photo,voice');
  const au = await M(det.audioList[0].url), ph = await M(det.photoList[0].url);
  chk('음성·사진 파일 받기 (기업 계정만)', au.s === 200 && au.h['content-type'] === 'audio/ogg' && ph.s === 200 && ph.h['content-type'] === 'image/jpeg');
  chk('다른 기업은 이 이야기·파일에 접근 불가', (await X(`/api/story/s/${s1.id}`)).s === 404 && (await X(det.audioList[0].url)).s === 404 && (await X('/api/story')).j.stories.length === 0);
  chk('잘못된 파일 번호 404', (await M(`/api/story/media/${s1.id}/v/9`)).s === 404);
  // 담당자 확인
  chk('돌려보낼 때 이유 필수', (await M(`/api/story/s/${s1.id}`, { op: 'reject' })).s === 400);
  r = await M(`/api/story/s/${s1.id}`, { op: 'approve', note: '사진 속 얼굴 가림 처리' });
  chk('영상 제작으로 넘김 → 어르신께 알림', r.j.ok && lastTo(C1).text.includes('영상으로 만들게요') && (await M('/api/story')).j.stories[0].status === 'approved');
  chk('넘긴 이야기는 다시 넘길 수 없음', (await M(`/api/story/s/${s1.id}`, { op: 'approve' })).s === 400);

  // 글로 쓴 이야기 + 그만두기
  push(pm(C1, { text: '안녕' })); await sl(80);
  chk('진행 중인 이야기가 없을 때 짧은 글 → 다음 질문', lastTo(C1).text.includes(STORY.DEFAULT_PROMPTS[1]));
  push(pm(C1, { text: '그만' })); await sl(80);
  chk('그만 → 인사 + [이야기 시작]', lastTo(C1).text.includes('다음에 또') && btn(lastTo(C1), '이야기 시작'));

  // 받아쓰기 서버 장애 → 담당자가 글로 옮김 → 대본 → 어르신 확인
  sttDown = true;
  push(pm(C1, { voice: { file_id: 'v3', duration: 60 } })); await sl(150);
  push(cb(C1, btn(lastTo(C1), '사진 없어요'))); await sl(300);
  chk('받아쓰기 실패 → 어르신께 기다려 달라고, 기업방에 할 일 알림', lastTo(C1).text.includes('담당자가 정리한 뒤') && (await U('/api/state')).j.rooms[0].msgs.some(x => x.text.includes('말씀을 글로 옮겨 주세요')));
  sv = (await M('/api/story')).j; const s2 = sv.stories[0];
  chk('이야기 #2: 받아쓰기 필요, 토큰 쓰지 않음', s2.n === 2 && s2.status === 'needText' && sv.wallet === 8);
  chk('받아쓰기 10자 미만 거부', (await M(`/api/story/s/${s2.id}`, { op: 'transcript', text: '짧음' })).s === 400);
  r = await M(`/api/story/s/${s2.id}`, { op: 'transcript', text: '우리 동네 정자나무 아래에서 동네 사람들이 모여 이야기를 나눴어요' });
  await sl(300);
  chk('담당자가 글로 옮김 → 대본 정리 → 어르신께 확인 버튼', r.j.drafting && btn(lastTo(C1), '맞아요') && (await M('/api/story')).j.stories[0].status === 'confirm');
  // 고칠 내용을 음성으로 보냈는데 받아쓰기 안 됨 → 담당자에게
  push(cb(C1, btn(lastTo(C1), '고칠 게 있어요'))); await sl(80);
  push(pm(C1, { voice: { file_id: 'v4', duration: 12 } })); await sl(200);
  sv = (await M('/api/story')).j;
  chk('음성으로 고칠 내용 + 받아쓰기 안 됨 → 담당자 확인 (직접 연락 필요)', lastTo(C1).text.includes('담당자가 듣고 고친 뒤') && sv.stories[0].status === 'review' && sv.stories[0].needsHelp);
  det = (await M(`/api/story/s/${s2.id}`)).j;
  chk('고칠 내용 음성 파일도 담당자가 들을 수 있음', det.fixAudioList.length === 1 && (await M(det.fixAudioList[0].url)).s === 200);
  r = await M(`/api/story/s/${s2.id}`, { op: 'reject', note: '다른 이야기와 내용이 겹쳐요' });
  chk('영상으로 만들지 않기 → 어르신께 이유와 "활동은 그대로 기록" 안내', r.j.ok && lastTo(C1).text.includes('다른 이야기와 내용이 겹쳐요') && lastTo(C1).text.includes('활동은 그대로 기록'));
  sttDown = false;

  // 잔액 부족 → 멈춤 → 충전 후 다시 정리
  await A(`/api/admin/orgs/${o}/deduct`, { amount: (await M('/api/story')).j.wallet });
  push(pm(C1, { voice: { file_id: 'v5', duration: 40 } })); await sl(150);
  push(cb(C1, btn(lastTo(C1), '사진 없어요'))); await sl(300);
  sv = (await M('/api/story')).j; const s3 = sv.stories[0];
  chk('잔액 0 → 멈춤(이유 표시), 어르신께는 담당자가 살펴본다고', s3.status === 'hold' && /잔액이 부족/.test(s3.holdReason) && lastTo(C1).text.includes('담당자가 살펴볼게요'));
  await A(`/api/admin/orgs/${o}/charge`, { amount: 3 });
  r = await M(`/api/story/s/${s3.id}`, { op: 'redraft' }); await sl(300);
  chk('충전 후 다시 정리 → 어르신 확인 요청', r.j.drafting && (await M('/api/story')).j.stories[0].status === 'confirm' && btn(lastTo(C1), '맞아요'));

  // 단가·질문은 대표만
  chk('구성원은 단가를 못 바꿈 (403)', (await M('/api/story/settings', { rates: { voice: 1000 } })).s === 403);
  chk('잘못된 단가 거부', (await U('/api/story/settings', { rates: { voice: -5 } })).s === 400);
  r = await U('/api/story/settings', { rates: { voice: 3000, photo: 500, consent: 300, confirm: 1000, fix: 200 }, prompts: '우리 동네 자랑을 들려주세요\n\n처음 받은 월급 이야기' });
  chk('대표가 단가·질문 저장', r.j.ok && r.j.prompts.length === 2 && r.j.rates.voice === 3000);
  sv = (await M('/api/story')).j;
  const kimRep = sv.report.people.find(p => p.name === '김순자');
  // #1: voice·photo·consent·fix·confirm, #2: voice·fix, #3: voice
  chk('월별 합계: 이야기 3편, 활동 건수·금액', kimRep.stories === 3 && kimRep.counts.voice === 3 && kimRep.counts.fix === 2 && kimRep.counts.confirm === 1 && kimRep.amount === 3 * 3000 + 500 + 300 + 2 * 200 + 1000);
  const csvR = await M('/api/story.csv?month=' + sv.month);
  chk('CSV 내려받기', csvR.s === 200 && /어르신활동/.test(decodeURIComponent(csvR.h['content-disposition'])) && csvR.j.toString().includes('합계,김순자,3편'));
  // 새 어르신: 기관 질문 목록 사용, 연결 끊기·쉬기
  r = await U('/api/story/elders', { name: '박영수' });
  push(pm(C2, { text: r.j.code })); await sl(100);
  push(cb(C2, btn(lastTo(C2), '이야기 시작'))); await sl(80);
  chk('코드만 보내도 연결, 기관이 정한 질문을 씀', lastTo(C2).text.includes('우리 동네 자랑을 들려주세요'));
  const e2 = (await U('/api/story')).j.elders.find(e => e.name === '박영수');
  await U(`/api/story/elders/${e2.id}`, { op: 'off' });
  push(pm(C2, { voice: { file_id: 'v6', duration: 20 } })); await sl(100);
  chk('쉬는 중인 어르신 → 안내만, 이야기 안 만듦', lastTo(C2).text.includes('쓸 수 없어요') && !(await U('/api/story')).j.stories.some(s => s.elderName === '박영수'));
  r = await U(`/api/story/elders/${e2.id}`, { op: 'relink' });
  chk('다시 연결: 새 코드, 텔레그램 연결 끊김', /^E/.test(r.j.code) && !(await U('/api/story')).j.elders.find(e => e.id === e2.id).linked);
  // 기업방에서 봇 부르기 → 현황 (토큰 안 씀)
  const w0 = (await U('/api/story')).j.wallet;
  await U(`/api/rooms/${r0}/messages`, { text: '어르신 이야기 현황', to: 'story' }); await sl(100);
  st = (await U('/api/state')).j;
  chk('기업방 현황 안내 (토큰 안 씀)', st.rooms[0].msgs.some(x => x.from === 'story' && x.text.includes('어르신 1분 등록') && x.text.includes('/story')) && (await U('/api/story')).j.wallet === w0); // 쉬는 어르신은 세지 않음
  chk('화면 /story 열림', (await U('/story')).s === 200);
  chk('로그인 없이 API 막힘', (await mk()('/api/story')).s === 401);
  // 사용 내역: 어르신으로 기록
  // ===== 지금 상황 → 맞춤 질문 =====
  const kim = (await U('/api/story')).j.elders.find(e => e.name === '김순자');
  chk('지금 상황: 동의 확인 없으면 거부', (await M(`/api/story/elders/${kim.id}`, { op: 'situation', text: '췌장암으로 투병 중이고 매달 항암 치료를 받아요' })).s === 400);
  let w1 = (await M('/api/story')).j.wallet;
  r = await M(`/api/story/elders/${kim.id}`, { op: 'situation', text: '췌장암으로 투병 중이고 매달 항암 치료를 받아요', consent: true });
  sv = (await M('/api/story')).j;
  let ke = sv.elders.find(e => e.id === kim.id);
  chk('담당자가 상황 등록 → AI가 맞춤 질문 8개 (토큰 1개)', r.j.generated && r.j.questions.length === 8 && ke.questions.list[0].includes('항암') && ke.situation.source === 'web' && sv.wallet === w1 - 1);
  chk('질문 만들기 규칙: 상황만 근거, 예후·죽음·의학 판단 묻지 않기', qCalls.length === 1 && qCalls[0].messages[0].content.includes('매달 항암') && qCalls[0].system.includes('예후') && qCalls[0].system.includes('지어내서'));
  st = (await U('/api/state')).j;
  chk('상황 내용(병명)은 기업방 알림에 나가지 않음', !st.rooms[0].msgs.some(x => /췌장암|항암/.test(x.text || '')));
  { const open3 = (await M('/api/story')).j.stories.find(x => x.elderName === '김순자' && x.status === 'confirm'); push(cb(C1, 'st|ok|' + open3.id)); await sl(150); } // 진행 중이던 이야기 #3을 마침
  push(cb(C1, 'st|go|-')); await sl(100);
  m = lastTo(C1);
  chk('어르신께 맞춤 질문 1번부터 + [다른 질문] [오늘은 쉴게요] [요즘 제 상황 알려주기]', m.text.includes('항암 치료 받으러 가는 날 아침') && btn(m, '다른 질문') && btn(m, '오늘은 쉴게요') && btn(m, '요즘 제 상황 알려주기'));
  push(cb(C1, 'st|q|-')); await sl(100);
  chk('[다른 질문] → 맞춤 질문 2번', lastTo(C1).text.includes('누가 곁에 있어 주나요'));
  push(cb(C1, 'st|rest|-')); await sl(100);
  chk('[오늘은 쉴게요] → 쉬라는 인사 + [이야기 시작] (질문 지움)', lastTo(C1).text.includes('오늘은 편히 쉬세요') && btn(lastTo(C1), '이야기 시작'));
  r = await M(`/api/story/elders/${kim.id}`, { op: 'questions', text: '항암 치료 다녀온 날 저녁 이야기를 들려주세요\n요즘 마당에 핀 꽃 이야기를 들려주세요' });
  ke = (await M('/api/story')).j.elders.find(e => e.id === kim.id);
  chk('담당자가 질문을 직접 고침 → 처음부터 그 질문으로', r.j.ok && ke.questions.by === '최담당' && ke.questions.list.length === 2 && ke.questions.next === 0);
  push(cb(C1, 'st|go|-')); await sl(100);
  chk('고친 질문을 보냄', lastTo(C1).text.includes('항암 치료 다녀온 날 저녁'));
  await A(`/api/admin/orgs/${o}/charge`, { amount: 5 });
  r = await M(`/api/story/elders/${kim.id}`, { op: 'regen' });
  chk('AI로 다시 만들기', r.j.ok && qCalls.length === 2 && (await M('/api/story')).j.elders.find(e => e.id === kim.id).questions.by === 'AI');
  // 어르신이 텔레그램으로 직접 알림 (글)
  r = await U('/api/story/elders', { name: '이복례' }); const C3 = 5003;
  push(pm(C3, { text: r.j.code })); await sl(100);
  m = lastTo(C3);
  chk('연결 인사에 [요즘 제 상황 알려주기]', btn(m, '요즘 제 상황 알려주기'));
  push(cb(C3, 'st|sit|-')); await sl(80);
  chk('상황 알려주기 → 말씀이나 글로 안내', lastTo(C3).text.includes('요즘 어떻게 지내시는지'));
  push(pm(C3, { text: '손주 둘을 매일 돌보고 있어요' })); await sl(100);
  m = lastTo(C3);
  chk('들은 내용 되읽기 + [네, 맞아요] [다시 말할게요] [그냥 기본 질문으로]', m.text.includes('"손주 둘을 매일 돌보고 있어요"') && btn(m, '네, 맞아요') && btn(m, '다시 말할게요') && btn(m, '그냥 기본 질문으로'));
  push(cb(C3, 'st|sre|-')); await sl(80);
  chk('[다시 말할게요]', lastTo(C3).text.includes('다시 말씀해 주세요'));
  // 음성으로 다시 (받아쓰기 됨)
  sttText = '손주 둘을 매일 돌봐요 학교 끝나면 데리러 가요';
  push(pm(C3, { voice: { file_id: 'v9', duration: 15 } })); await sl(200);
  m = lastTo(C3);
  chk('음성으로 알린 상황도 받아쓰기 후 되읽기 (이야기는 만들지 않음)', m.text.includes('학교 끝나면 데리러') && !(await U('/api/story')).j.stories.some(x => x.elderName === '이복례'));
  push(cb(C3, 'st|sok|-')); await sl(300);
  sv = (await U('/api/story')).j; const lee = sv.elders.find(e => e.name === '이복례');
  chk('[네, 맞아요] → 상황 저장(어르신 본인) → 맞춤 질문 → 첫 질문', lee.situation.source === 'telegram' && lee.situation.text.includes('학교 끝나면') && lee.questions.list.length === 3 && lastTo(C3).text.includes('손주들과 보내는 하루'));
  sttText = null;
  // 잔액 없으면: 상황은 저장, 질문은 기본으로
  await A(`/api/admin/orgs/${o}/deduct`, { amount: (await M('/api/story')).j.wallet });
  r = await M(`/api/story/elders/${lee.id}`, { op: 'situation', text: '요즘 노인복지관에서 합창을 배워요', consent: true });
  chk('잔액 0 → 상황은 저장, 질문은 못 만듦(이유 안내), 예전 질문 지움', r.j.ok && !r.j.generated && /잔액/.test(r.j.error) && !(await U('/api/story')).j.elders.find(e => e.id === lee.id).questions);
  push(cb(C3, 'st|go|-')); await sl(100);
  chk('맞춤 질문이 없으면 기관 질문 목록으로', lastTo(C3).text.includes('우리 동네 자랑을 들려주세요') || lastTo(C3).text.includes('처음 받은 월급'));
  r = await M(`/api/story/elders/${kim.id}`, { op: 'clearSituation' });
  ke = (await M('/api/story')).j.elders.find(e => e.id === kim.id);
  chk('상황 지우기 → 상황·맞춤 질문 모두 지움', r.j.ok && !ke.situation && !ke.questions);
  // ===== 어르신이 텔레그램만으로: 메뉴·내 이야기·이번 달 활동·도움말·모집 링크 =====
  push(pm(C1, { text: '📋 내 이야기' })); await sl(150);
  m = lastTo(C1);
  chk('📋 내 이야기 → 이야기 목록과 어르신용 진행 상황', m.text.includes('김순자님의 이야기') && m.text.includes('#1 「동부시장 이야기」') && m.text.includes('영상 만드는 중') && m.text.includes('영상으로 만들지 않음'));
  push(pm(C1, { text: '📅 이번 달 활동' })); await sl(150);
  m = lastTo(C1);
  chk('📅 이번 달 활동 → 활동 종류별 횟수·말씀 시간·활동비(단가가 다 있으면)', m.text.includes('경험 제공') && m.text.includes('사실 확인') && m.text.includes('기록된 활동비') && m.text.includes('원'));
  push(pm(C1, { text: '❓ 도움말' })); await sl(100);
  chk('❓ 도움말 (메뉴 버튼 다시 붙임)', lastTo(C1).text.includes('이야기 봇 사용법') && lastTo(C1).kb);
  push(pm(C1, { text: '/start' })); await sl(100);
  chk('/start → 도움말', lastTo(C1).text.includes('이야기 봇 사용법'));
  push(pm(C1, { text: '💬 요즘 제 상황' })); await sl(100);
  chk('💬 요즘 제 상황 → 말씀이나 글로', lastTo(C1).text.includes('요즘 어떻게 지내시는지'));
  push(pm(C1, { text: '📋 내 이야기' })); await sl(100);
  push(pm(C1, { text: '요즘은 동네 복지관에 다녀요' })); await sl(100);
  chk('기다리는 중에 메뉴를 누르면 기다리던 입력은 그만둠 (상황으로 저장 안 함)', !lastTo(C1).text.includes('이렇게 들었어요'));
  push(pm(C1, { text: '🎤 이야기 하기' })); await sl(100);
  chk('🎤 이야기 하기 → 오늘의 질문', lastTo(C1).text.includes('오늘의 질문'));
  // 모집 링크
  r = await M('/api/story/join', { op: 'on' });
  chk('모집 링크 켜기 → t.me 딥링크 (J 코드)', r.j.ok && /^https:\/\/t\.me\/hbbot\?start=J[0-9A-F]{9}$/.test(r.j.link));
  const jcode = r.j.code, C4 = 5004, C5 = 5005;
  push(pm(C4, { text: '/start ' + jcode })); await sl(100);
  chk('링크로 들어오면 성함을 물음', lastTo(C4).text.includes('성함을 알려 주세요'));
  push(pm(C4, { text: '5' })); await sl(80);
  chk('이상한 이름은 다시 물음', lastTo(C4).text.includes('2~20자'));
  push(pm(C4, { text: '박말순' })); await sl(150);
  sv = (await M('/api/story')).j; const pms = sv.elders.find(e => e.name === '박말순');
  chk('성함 → 바로 등록·연결(링크로 등록) + 환영·메뉴 + 기업방 알림', pms && pms.linked && pms.joined && sent.some(x => x.to === C4 && x.text.includes('박말순님, 반갑습니다') && x.kb) && (await U('/api/state')).j.rooms[0].msgs.some(x => x.text.includes('새 어르신 박말순님이 모집 링크로')));
  push(pm(C4, { text: '/start ' + jcode })); await sl(100);
  chk('이미 연결된 분이 링크를 다시 누르면 안내', lastTo(C4).text.includes('이미 연결돼 있어요'));
  r = await M('/api/story/join', { op: 'new' });
  push(pm(C5, { text: '/start ' + jcode })); await sl(100);
  chk('새 링크로 바꾸면 예전 링크는 못 씀', r.j.code !== jcode && lastTo(C5).text.includes('쓸 수 없어요'));
  await M('/api/story/join', { op: 'off' });
  { // 메뉴를 거치지 않고 상황을 적은 경우
    const mk = async (name, chat) => { const e = (await U('/api/story/elders', { name })).j; push(pm(chat, { text: '/start ' + e.code })); await sl(100); return e.id; };
    const e7 = await mk('상황짧게', 5007); await mk('상황길게', 5008);
    push(pm(5007, { text: '안녕하세요' })); await sl(100);
    chk('인사는 상황으로 보지 않음', !lastTo(5007).text.includes('이렇게 들었어요'));
    push(pm(5007, { text: '췌장암 투병중' })); await sl(100);
    chk('상황을 그냥 적어도 되읽고 맞춤 질문을 드릴지 물음', lastTo(5007).text.includes('"췌장암 투병중"') && btn(lastTo(5007), '네, 맞아요'));
    push(cb(5007, btn(lastTo(5007), '네, 맞아요'))); await sl(150);
    chk('[네, 맞아요] → 상황 저장', (await U('/api/story')).j.elders.find(x => x.id === e7).situation.text === '췌장암 투병중');
    const long = '췌장암으로 투병 중이고 매달 항암 치료를 받고 있어요';
    push(pm(5008, { text: long })); await sl(100);
    chk('긴 문장도 투병 이야기면 한 번 물음', lastTo(5008).text.includes('이렇게 들었어요'));
    push(cb(5008, btn(lastTo(5008), '그냥 기본 질문으로'))); await sl(100); push(pm(5008, { text: long })); await sl(100);
    chk('기본 질문을 고른 뒤 같은 글은 이야기로 받음', lastTo(5008).text.includes('이야기 잘 읽었어요'));
  }
  { // 토큰이 없어 맞춤 질문을 못 만든 뒤 충전하면 다음 질문부터 맞춤 질문
    await A(`/api/admin/orgs/${o}/deduct`, { amount: (await M('/api/story')).j.wallet });
    const e9 = (await U('/api/story/elders', { name: '충전전' })).j, go = async () => { push(pm(5009, { text: '🎤 이야기 하기' })); await sl(150); return lastTo(5009).text; };
    push(pm(5009, { text: '/start ' + e9.code })); await sl(100);
    push(pm(5009, { text: '매달 항암 치료를 받아요' })); await sl(100);
    push(cb(5009, btn(lastTo(5009), '네, 맞아요'))); await sl(150);
    chk('토큰 부족 → 기관 질문', /우리 동네 자랑|처음 받은 월급/.test(lastTo(5009).text));
    await A(`/api/admin/orgs/${o}/charge`, { amount: 5 });
    chk('충전 뒤 이야기 하기 → 맞춤 질문 (토큰 1개)', (await go()).includes('항암 치료 받으러 가는 날 아침') && (await M('/api/story')).j.wallet === 4);
    await M(`/api/story/elders/${e9.id}`, { op: 'questions', text: '' });
    const t9 = await go();
    chk('담당자가 질문을 비우면 다시 만들지 않음', /우리 동네 자랑|처음 받은 월급/.test(t9) && (await M('/api/story')).j.wallet === 4);
  }
  { // 웹 채팅 명령
    const say = async (text, to) => { await U(`/api/rooms/${r0}/messages`, { text, to }); const ms = (await U('/api/state')).j.rooms.find(x => x.id === r0).msgs; return ms[ms.length - 1]; };
    const w1 = (await U('/api/story')).j.wallet, n1 = (await U('/api/story')).j.elders.length;
    let a = await say('/story 등록 최말순 화요일반'), d = (await U('/api/story')).j, el = d.elders.find(x => x.name === '최말순');
    chk('채팅 /story 등록 → 어르신 등록 + 연결 링크 (토큰 안 씀)', a.from === 'story' && el && el.memo === '화요일반' && a.text.includes(el.link) && d.wallet === w1);
    a = await say('/story 등록 최말순');
    chk('채팅 /story 등록: 연결 전인 같은 이름은 다시 만들지 않음', a.text.includes('이미') && (await U('/api/story')).j.elders.length === n1 + 1);
    chk('채팅 /story 등록: 이름 없으면 안내', (await say('/story 등록')).text.includes('성함') && (await U('/api/story')).j.elders.length === n1 + 1);
    chk('채팅 /story 목록', (await say('/story 목록')).text.includes('최말순 — 연결 전'));
    await say('어르신 등록 정복남', 'story');
    chk('이야기 봇을 고르면 /story 없이도 등록', (await U('/api/story')).j.elders.some(x => x.name === '정복남'));
    a = await say('/story 모집 켜기'); d = (await U('/api/story')).j;
    chk('채팅 /story 모집 켜기·끄기', d.join.on && a.text.includes(d.join.link) && (await say('/story 모집 끄기')) && !(await U('/api/story')).j.join.on);
    chk('채팅 /story → 현황 + 명령 안내, 모르는 명령도 안내', (await say('/story')).text.includes('/story 등록') && (await say('/story 아무거나')).text.includes('모르는 명령'));
    chk('명령은 텔레그램으로 전달하지 않음', !sent.some(x => /최말순|정복남/.test(x.text || '')));
  }
  push(pm(C5, { text: '/start ' + r.j.code })); await sl(100);
  chk('끄면 새 링크도 못 씀', lastTo(C5).text.includes('쓸 수 없어요') && !(await M('/api/story')).j.join.on);
  const us = (await U('/api/usage')).j, em = us.members.find(x => x.kind === 'elder' && x.name === '김순자');
  chk('AI 사용 내역: 어르신(elder)으로 대본 정리 호출·토큰, 받아쓰기도 기록', em && em.calls >= 4 && em.hb >= 4 && us.recent.some(x => x.purpose === '음성 받아쓰기'));
  console.log(FAILS ? `실패 ${FAILS}개` : '모두 통과');
  process.exit(FAILS ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
