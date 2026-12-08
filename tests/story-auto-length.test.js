// STORY_AUTO_SCENE=auto: 이야기 길이만큼 장면을 만들어 대본 전체를 순서대로 잇기 (가짜 Gemini + 실제 ffmpeg)
const path = require('path'), os = require('os'), fs = require('fs'), http = require('http');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-autolen-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} });
let FAILS = 0; const chk = (n, c) => { if (!c) FAILS++; console.log((c ? 'PASS ' : 'FAIL ') + n); };
const sl = ms => new Promise(r => setTimeout(r, ms));
const queue = [], sent = [], videos = []; let waiter = null, mid = 100, uid = 1, gem = 0, gemFail = false, busy = 0, peak = 0, noCredit = false; const plans = [], prompts = [], durs = [];
const { spawnSync } = require('child_process'), CLIP = path.join(TMP, 'clip.mp4');
if (spawnSync('ffmpeg', ['-version']).status !== 0) { console.log('PASS (건너뜀) ffmpeg가 없어 건너뜀'); process.exit(0); }
spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=24:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-pix_fmt', 'yuv420p', CLIP]);
const SENT = ['딸이 아침 일찍 차를 몰고 우리 집 앞으로 와요.', '가는 길에는 창밖 풍경을 보며 오래 이야기를 나눠요.', '간호사 선생님이 웃으면서 담요를 덮어 주세요.', '옆자리 아주머니는 귤을 까서 저한테 나눠 주세요.', '집에 오면 남편이 따뜻한 죽을 끓여 놓고 기다려요.'], SCRIPT = SENT.join('\n\n');
global.fetch = async (url, opt = {}) => {
  const u = String(url), ok = x => ({ ok: true, status: 200, json: async () => x }), ai = t => ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }] });
  if (u.includes('/v1/messages')) return JSON.parse(opt.body).system.includes('재현 장면')
    ? (plans.push(JSON.parse(opt.body)), ai(JSON.stringify({ scenes: Array.from({ length: +(JSON.parse(opt.body).system.match(/정확히 (\d+)개/) || [])[1] || 2 }, (_, i) => ({ ko: '장면 ' + i, en: 'A calm scene number ' + i + '.', say: '바꿔 쓴 문장' })) })))
    : ai(JSON.stringify({ title: '고마운 마음', summary: ['하나', '둘', '셋'], script: SCRIPT, checks: [] }));
  if (u.endsWith('/interactions') && noCredit) return { ok: false, status: 429, json: async () => ({ error: { message: 'Your prepayment credits are depleted. Please go to AI Studio' } }) };
  if (u.endsWith('/interactions')) { gem++; prompts.push(JSON.parse(opt.body).input); durs.push(JSON.parse(opt.body).response_format.duration); busy++; peak = Math.max(peak, busy); await sl(60); busy--; return ok(gemFail ? { id: 'x', status: 'failed' } : { id: 'x', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', data: fs.readFileSync(CLIP).toString('base64') }] }] }); }
  if (u.endsWith('/getMe')) return ok({ ok: true, result: { username: 'hbbot' } });
  if (u.includes('getUpdates')) return new Promise(res => { const f = () => { if (queue.length) res(ok({ ok: true, result: queue.splice(0) })); else waiter = f; }; f(); });
  if (u.endsWith('/sendVideo')) { fs.writeFileSync(path.join(TMP, 'sent.mp4'), Buffer.from(await opt.body.get('video').arrayBuffer())); videos.push({ to: opt.body.get('chat_id'), caption: opt.body.get('caption'), markup: opt.body.get('reply_markup') }); return ok({ ok: true, result: { message_id: ++mid } }); }
  if (u.endsWith('/sendMessage')) { const b = JSON.parse(opt.body); sent.push({ to: b.chat_id, text: b.text, btn: (b.reply_markup && b.reply_markup.inline_keyboard || []).flat() }); return ok({ ok: true, result: { message_id: ++mid } }); }
  return ok({ ok: true, result: {} });
};
const push = x => { queue.push(x); if (waiter) { const w = waiter; waiter = null; w(); } };
const C = 7001, msg = text => push({ update_id: uid++, message: { message_id: uid, chat: { id: C, type: 'private' }, from: { id: C, first_name: '영희' }, text } });
const last = () => sent.filter(x => x.to === C).pop();
const tap = async label => { const b = last().btn.find(x => x.text === label); if (!b) throw Error('버튼 없음: ' + label + ' / ' + last().text); push({ update_id: uid++, callback_query: { id: 'c' + uid, data: b.callback_data, from: { id: C }, message: { message_id: 1, chat: { id: C, type: 'private' } } } }); await sl(250); };
Object.assign(process.env, { DATA_FILE: path.join(TMP, 'data.json'), MEDIA_DIR: path.join(TMP, 'media'), ADMIN_PASSWORD: 'adminpass', ANTHROPIC_API_KEY: 'k', PORT: '3988', TELEGRAM_BOT_TOKEN: 'x', SCENE_PROVIDER: 'gemini', GEMINI_API_KEY: 'g', SCENE_BASE_URL: 'https://gen.example/v1beta',
  STORY_AUTO_SCENE: 'auto', STORY_AUTO_SCENE_DAILY: '13' });
require(path.join(__dirname, '..', 'server.js'));
function mk() { let ck = ''; return (p, bd) => new Promise(res => { const q = http.request('http://localhost:3988' + p, { method: bd ? 'POST' : 'GET', headers: ck ? { cookie: ck } : {} }, rs => { const sc = rs.headers['set-cookie']; if (sc) ck = sc[0].split(';')[0]; let s = ''; rs.on('data', c => s += c); rs.on('end', () => res({ s: rs.statusCode, j: JSON.parse(s) })); }); if (bd) q.write(JSON.stringify(bd)); q.end(); }); }
const tell = async () => { msg('옆 사람이 챙겨 주는 마음이 참 고마웠어요. 지금도 생각이 나요.'); await sl(150); await tap('사진 없어요'); await tap('맞아요'); };
const until = async (f, ms = 60000) => { for (const t = Date.now(); Date.now() - t < ms && !f();) await sl(100); };
(async () => {
  const SC = require(path.join(__dirname, '..', 'scene.js'));
  chk('대본 전체를 빠짐없이 순서대로 나눔 (장면마다 45자까지)', (x => x.join(' ') === SENT.join(' ') && x.length === 5 && x.every(y => y.length <= 45))(SC.segments(SCRIPT)));
  chk('짧은 문장은 묶고, 긴 문장은 나눔', SC.segments('좋았어요. 참 고마웠어요.').length === 1 && (x => x.length > 1 && x.join(' ') === '가'.repeat(30) + ', ' + '나'.repeat(30) + '.')(SC.segments('가'.repeat(30) + ', ' + '나'.repeat(30) + '.')));
  chk('병이 나았다는 문장은 내레이션에서 뺌', SC.segments('먹고 암이 나았대요. 참 고마웠어요.').join() === '참 고마웠어요.');
  chk('[확인 필요: …] 메모는 읽지 않음', SC.segments(SCRIPT + ' [확인 필요: 질문과 달라요. 어르신께 확인이 필요합니다.]').join(' ') === SENT.join(' ') && SC.narration('확인이 필요합니다.', '참 고마웠어요. [확인이 필요합니다.]') === '참 고마웠어요.');
  chk('음성 이야기: 목소리 길이만큼 (8초에 하나)', SC.segments(SCRIPT, 24).length === 3 && SC.segments(SCRIPT, 24).join(' ') === SENT.join(' '));
  await sl(1500); const A = mk(), U = mk();
  await A('/api/admin/login', { password: 'adminpass' });
  const o = (await A('/api/admin/orgs', { name: '늘봄', loginId: 'neulbom', password: 'password1' })).j.orgId;
  await A(`/api/admin/orgs/${o}/charge`, { amount: 100 });
  await U('/api/login', { loginId: 'neulbom', password: 'password1' });
  msg('/start ' + (await U('/api/story/elders', { name: '정영희' })).j.code); await sl(150);
  await tell(); await until(() => videos.length);
  let d = (await U('/api/story')).j;
  chk('문장 5개 → 장면 5개를 이어 영상 1편 (제목 3초 + 1초×5 + 끝맺음 4초)', gem === 5 && videos.length === 1 && Math.abs((await require(path.join(__dirname, '..', 'video.js')).probe(path.join(TMP, 'sent.mp4'))) - 12) < 0.6);
  chk('AI가 문장을 바꿔 써도 내레이션은 대본 그대로', SENT.every(x => prompts.some(p => p.includes(`saying exactly: "${x}"`))));
  chk('기획 요청에 장면별 문장을 번호로 넘김', plans[0].messages[0].content.includes('5. ' + SENT[4]));
  chk('장면 길이는 문장에 맞춤 (짧으면 5초, 길어도 12초까지)', durs.length === 5 && durs.every(x => /^[5-9]s$/.test(x)) && SC.sceneSecs('좋았어요.') === 5 && SC.sceneSecs('가'.repeat(70)) === 12 && SC.sceneSecs('') === 8);
  chk('한 번에 3개까지만 만듦', peak === 3);
  chk('토큰: 대본 1 + 제안 1 + 장면 5×10', d.wallet === 48);
  { // 「영상 제작으로 넘기기」
    const id = d.stories[0].id, get = async () => (await U('/api/story/s/' + id)).j;
    let r = await U('/api/story/s/' + id, { op: 'approve' }); await until(() => videos.length > 1); await sl(200); let s = await get();
    chk('넘기기 → 이미 만든 장면으로 영상을 만들어 텔레그램으로 (장면·토큰 더 안 씀)', r.j.film && gem === 5 && plans.length === 1 && videos.length === 2 && videos[1].to === String(C) && s.videoFull.status === 'ready' && s.videoFull.scenes.length === 5 && (await U('/api/story')).j.wallet === 48);
    chk('유튜브 공개 여부를 묻고, AI 목소리라고 알림', videos[1].markup.includes('유튜브에 올려도 돼요') && videos[1].caption.includes('장면과 목소리는 AI로') && s.videoFull.elder === 'sent');
    chk('유튜브 설명에 본인 목소리라고 쓰지 않음', !s.videoMeta.description.includes('본인 목소리') && s.videoMeta.description.includes('목소리는 AI로 재현'));
    r = await U('/api/story/s/' + id, { op: 'sceneDelete', id: s.scenes[0].id }); r = await U('/api/story/s/' + id, { op: 'film' });
    chk('토큰이 모자라면 이유를 알려 줌', r.s === 400 && /51토큰이 필요한데 잔액이 48토큰/.test(r.j.error));
    await A(`/api/admin/orgs/${o}/charge`, { amount: 200 }); s = await get();
    for (const x of s.scenes) await U('/api/story/s/' + id, { op: 'sceneDelete', id: x.id });
    noCredit = true; await U('/api/story/s/' + id, { op: 'film' }); await sl(600); s = await get();
    chk('Gemini 충전금이 없으면 쉬운 말로 알려 줌', s.videoFull.status === 'failed' && s.videoFull.error.includes('충전한 뒤') && videos.length === 2);
    noCredit = false; // 거절된 5개는 하루 장면 수에 세지 않으므로 바로 다시 만들 수 있음 (기획도 다시 하지 않음)
    r = await U('/api/story/s/' + id, { op: 'film' }); chk('만드는 중에는 다시 누르거나 지울 수 없음', r.j.film && (await U('/api/story/s/' + id, { op: 'film' })).s === 400 && (await U('/api/story/s/' + id, { op: 'delete' })).s === 400);
    await until(() => videos.length > 2); await sl(200); s = await get();
    chk('장면이 없던 이야기도 버튼으로 만들어 보냄', gem === 10 && videos.length === 3 && s.videoFull.n === 3 && plans.length === 2 && s.videoFull.status === 'ready');
    for (const x of s.scenes) await U('/api/story/s/' + id, { op: 'sceneDelete', id: x.id });
    r = await U('/api/story/s/' + id, { op: 'film' }); chk('하루 한도를 넘으면 이유를 알려 주고 있던 영상은 그대로', r.s === 400 && /오늘 남은 장면은 3개/.test(r.j.error) && gem === 10 && (await get()).videoFull.status === 'ready');
  }
  await A(`/api/admin/orgs/${o}/charge`, { amount: 100 }); const w0 = (await U('/api/story')).j.wallet;
  await tell(); await sl(300); d = (await U('/api/story')).j;
  chk('하루 한도가 모자라면 자르지 않고 만들지 않음 (남은 3개 < 5개)', gem === 10 && videos.length === 3 && plans.length === 2 && d.wallet === w0 - 1 && last().text.includes('담당자가 살펴본 뒤'));
  console.log(FAILS ? `실패 ${FAILS}개` : '모두 통과'); process.exit(FAILS ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
