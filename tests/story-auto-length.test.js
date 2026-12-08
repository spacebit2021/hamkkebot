// STORY_AUTO_SCENE=auto: 이야기 길이만큼 장면을 만들어 대본 전체를 순서대로 잇기 (가짜 Gemini + 실제 ffmpeg)
const path = require('path'), os = require('os'), fs = require('fs'), http = require('http');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-autolen-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} });
let FAILS = 0; const chk = (n, c) => { if (!c) FAILS++; console.log((c ? 'PASS ' : 'FAIL ') + n); };
const sl = ms => new Promise(r => setTimeout(r, ms));
const queue = [], sent = [], videos = []; let waiter = null, mid = 100, uid = 1, gem = 0, gemFail = false, busy = 0, peak = 0; const plans = [], prompts = [];
const { spawnSync } = require('child_process'), CLIP = path.join(TMP, 'clip.mp4');
if (spawnSync('ffmpeg', ['-version']).status !== 0) { console.log('PASS (건너뜀) ffmpeg가 없어 건너뜀'); process.exit(0); }
spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=24:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-pix_fmt', 'yuv420p', CLIP]);
const SENT = ['딸이 아침 일찍 차를 몰고 우리 집 앞으로 와요.', '가는 길에는 창밖 풍경을 보며 오래 이야기를 나눠요.', '간호사 선생님이 웃으면서 담요를 덮어 주세요.', '옆자리 아주머니는 귤을 까서 저한테 나눠 주세요.', '집에 오면 남편이 따뜻한 죽을 끓여 놓고 기다려요.'], SCRIPT = SENT.join('\n\n');
global.fetch = async (url, opt = {}) => {
  const u = String(url), ok = x => ({ ok: true, status: 200, json: async () => x }), ai = t => ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }] });
  if (u.includes('/v1/messages')) return JSON.parse(opt.body).system.includes('재현 장면')
    ? (plans.push(JSON.parse(opt.body)), ai(JSON.stringify({ scenes: Array.from({ length: +(JSON.parse(opt.body).system.match(/정확히 (\d+)개/) || [])[1] || 2 }, (_, i) => ({ ko: '장면 ' + i, en: 'A calm scene number ' + i + '.', say: '바꿔 쓴 문장' })) })))
    : ai(JSON.stringify({ title: '고마운 마음', summary: ['하나', '둘', '셋'], script: SCRIPT, checks: [] }));
  if (u.endsWith('/interactions')) { gem++; prompts.push(JSON.parse(opt.body).input); busy++; peak = Math.max(peak, busy); await sl(60); busy--; return ok(gemFail ? { id: 'x', status: 'failed' } : { id: 'x', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', data: fs.readFileSync(CLIP).toString('base64') }] }] }); }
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
  STORY_AUTO_SCENE: 'auto', STORY_AUTO_SCENE_DAILY: '8' });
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
  chk('한 번에 3개까지만 만듦', peak === 3);
  chk('토큰: 대본 1 + 제안 1 + 장면 5×10', d.wallet === 48);
  await tell(); await sl(300); d = (await U('/api/story')).j;
  chk('하루 한도가 모자라면 자르지 않고 만들지 않음 (남은 3개 < 5개)', gem === 5 && videos.length === 1 && plans.length === 1 && d.wallet === 47 && last().text.includes('담당자가 살펴본 뒤'));
  console.log(FAILS ? `실패 ${FAILS}개` : '모두 통과'); process.exit(FAILS ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
