// 어르신이 [맞아요] → AI 영상 미리보기 자동 생성 (ffmpeg가 없을 때는 장면 1개 그대로). 잇기·자막은 맨 뒤에서 실제 ffmpeg로
const path = require('path'), os = require('os'), fs = require('fs'), http = require('http');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-auto-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} });
let FAILS = 0; const chk = (n, c) => { if (!c) FAILS++; console.log((c ? 'PASS ' : 'FAIL ') + n); };
const sl = ms => new Promise(r => setTimeout(r, ms));
const queue = [], sent = [], videos = []; let waiter = null, mid = 100, uid = 1, gem = 0, gemFail = false, prompt = '';
global.fetch = async (url, opt = {}) => {
  const u = String(url), ok = x => ({ ok: true, status: 200, json: async () => x }), ai = t => ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }] });
  if (u.includes('/v1/messages')) return JSON.parse(opt.body).system.includes('재현 장면')
    ? ai(JSON.stringify({ scenes: [{ ko: '햇살 드는 방', en: 'A quiet sunlit room, slow pan.', say: '지금도 생각이 나요.' }, { ko: '마당', en: 'A calm courtyard in spring.' }] }))
    : ai(JSON.stringify({ title: '고마운 마음', summary: ['하나', '둘', '셋'], script: '챙겨 주는 마음이 고마웠어요. 지금도 생각이 나요.', checks: [] }));
  if (u.endsWith('/interactions')) { gem++; prompt = JSON.parse(opt.body).input; return ok(gemFail ? { id: 'x', status: 'failed' } : { id: 'x', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', data: Buffer.from('fake-mp4').toString('base64') }] }] }); }
  if (u.endsWith('/getMe')) return ok({ ok: true, result: { username: 'hbbot' } });
  if (u.includes('getUpdates')) return new Promise(res => { const f = () => { if (queue.length) res(ok({ ok: true, result: queue.splice(0) })); else waiter = f; }; f(); });
  if (u.endsWith('/sendVideo')) { videos.push({ to: opt.body.get('chat_id'), caption: opt.body.get('caption'), markup: opt.body.get('reply_markup') }); return ok({ ok: true, result: { message_id: ++mid } }); }
  if (u.endsWith('/sendMessage')) { const b = JSON.parse(opt.body); sent.push({ to: b.chat_id, text: b.text, btn: (b.reply_markup && b.reply_markup.inline_keyboard || []).flat() }); return ok({ ok: true, result: { message_id: ++mid } }); }
  return ok({ ok: true, result: {} });
};
const push = x => { queue.push(x); if (waiter) { const w = waiter; waiter = null; w(); } };
const C = 7001, msg = text => push({ update_id: uid++, message: { message_id: uid, chat: { id: C, type: 'private' }, from: { id: C, first_name: '영희' }, text } });
const last = () => sent.filter(x => x.to === C).pop();
const tap = async label => { const b = last().btn.find(x => x.text === label); if (!b) throw Error('버튼 없음: ' + label + ' / ' + last().text); push({ update_id: uid++, callback_query: { id: 'c' + uid, data: b.callback_data, from: { id: C }, message: { message_id: 1, chat: { id: C, type: 'private' } } } }); await sl(250); };
Object.assign(process.env, { DATA_FILE: path.join(TMP, 'data.json'), MEDIA_DIR: path.join(TMP, 'media'), ADMIN_PASSWORD: 'adminpass', ANTHROPIC_API_KEY: 'k', PORT: '3989', TELEGRAM_BOT_TOKEN: 'x', SCENE_PROVIDER: 'gemini', GEMINI_API_KEY: 'g', SCENE_BASE_URL: 'https://gen.example/v1beta',
  STORY_AUTO_SCENE: '3', STORY_AUTO_SCENE_DAILY: '2', FFMPEG_PATH: 'no-such-ffmpeg', FFPROBE_PATH: 'no-such-ffprobe' });
require(path.join(__dirname, '..', 'server.js'));
function mk() { let ck = ''; return (p, bd) => new Promise(res => { const q = http.request('http://localhost:3989' + p, { method: bd ? 'POST' : 'GET', headers: ck ? { cookie: ck } : {} }, rs => { const sc = rs.headers['set-cookie']; if (sc) ck = sc[0].split(';')[0]; let s = ''; rs.on('data', c => s += c); rs.on('end', () => res({ s: rs.statusCode, j: JSON.parse(s) })); }); if (bd) q.write(JSON.stringify(bd)); q.end(); }); }
const tell = async () => { msg('옆 사람이 챙겨 주는 마음이 참 고마웠어요. 지금도 생각이 나요.'); await sl(150); await tap('사진 없어요'); await tap('맞아요'); };
(async () => {
  await sl(300); const A = mk(), U = mk();
  await A('/api/admin/login', { password: 'adminpass' });
  const o = (await A('/api/admin/orgs', { name: '늘봄', loginId: 'neulbom', password: 'password1' })).j.orgId;
  await A(`/api/admin/orgs/${o}/charge`, { amount: 100 });
  await U('/api/login', { loginId: 'neulbom', password: 'password1' });
  msg('/start ' + (await U('/api/story/elders', { name: '정영희' })).j.code); await sl(150);
  await tell();
  let d = (await U('/api/story')).j;
  chk('[맞아요] → AI 장면 1개만 만들어 어르신께 보냄', gem === 1 && videos.length === 1 && videos[0].to === String(C));
  chk('AI로 만든 장면이라고 알림, 유튜브 동의 버튼은 없음', videos[0].caption.includes('AI로 재현한 장면') && !videos[0].markup);
  chk('글 이야기: 대본 문장을 AI 목소리로 + AI 목소리라고 알림', prompt.includes('saying exactly: "지금도 생각이 나요."') && videos[0].caption.includes('AI가 만든 목소리'));
  { const SC = require(path.join(__dirname, '..', 'scene.js')); chk('대본에 없는 내레이션은 대본 문장으로 바꿈', SC.narration('암이 나았어요.', '마음이 고마웠어요. 지금도 생각나요.') === '마음이 고마웠어요.'); chk('병이 나았다는 문장·이미 쓴 문장은 내레이션에서 뺌', SC.narration('먹고 암이 나았대요.', '먹고 암이 나았대요. 효과는 잘 모르겠어요. 고마웠어요, 참.', ['효과는 잘 모르겠어요.']) === '고마웠어요, 참.'); chk('안전 문구는 늘 붙음', /real, identifiable people/.test(prompt) && /No dialogue/.test(SC.finalPrompt('A calm room.'))); }
  chk('이야기는 담당자 확인 필요 그대로', d.stories[0].status === 'review' && !d.stories[0].video);
  chk('토큰: 대본 1 + 장면 제안 1 + 장면 10', d.wallet === 88);
  gemFail = true; await tell(); d = (await U('/api/story')).j;
  chk('실패하면 어르신께 안내, 장면 토큰은 돌려줌', videos.length === 1 && last().text.includes('영상을 만들지 못했어요') && d.wallet === 86);
  gemFail = false; await tell();
  chk('하루 개수를 넘으면 만들지 않고 평소처럼 담당자 확인', gem === 2 && videos.length === 1 && last().text.includes('담당자가 살펴본 뒤'));
  { // 이야기 삭제
    const id = d.stories.find(s => s.n === 1).id, dir = path.join(TMP, 'media', o, id), acts = async () => JSON.stringify((await U('/api/story')).j.report.people.map(p => p.counts));
    const before = await acts(), had = fs.existsSync(dir), r = await U('/api/story/s/' + id, { op: 'delete' }); d = (await U('/api/story')).j;
    chk('삭제: 목록과 파일에서 지움, 활동 기록은 남음', r.s === 200 && had && !fs.existsSync(dir) && !d.stories.some(s => s.id === id) && before === await acts() && before.length > 4);
    chk('지운 이야기를 다시 지우면 404', (await U('/api/story/s/' + id, { op: 'delete' })).s === 404);
    chk('로그인하지 않으면 지울 수 없음', (await mk()('/api/story/s/' + d.stories[0].id, { op: 'delete' })).s === 401);
    const g0 = gem; await tell(); chk('지워도 하루 장면 한도는 늘지 않음', gem === g0);
  }
  { // 실제 ffmpeg로 장면 잇기 (소리 있는 장면 + 없는 장면)
    const { spawnSync } = require('child_process'), V = require(path.join(__dirname, '..', 'video.js')), env = { STORY_FONT: process.env.STORY_FONT };
    if (spawnSync('ffmpeg', ['-version']).status !== 0) console.log('PASS (건너뜀) ffmpeg가 없어 장면 잇기 시험을 건너뜀');
    else {
      const f = n => path.join(TMP, n), q = ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=1280x720:r=24:d=2'];
      spawnSync('ffmpeg', [...q, '-f', 'lavfi', '-i', 'sine=d=2', '-pix_fmt', 'yuv420p', f('a.mp4')]); spawnSync('ffmpeg', [...q, '-pix_fmt', 'yuv420p', f('b.mp4')]);
      const r = await V.renderClips({ clips: [{ path: f('a.mp4'), sub: '마음이 고마웠어요.' }, { path: f('b.mp4'), sub: '' }], title: '제목', elderName: '정영희', orgName: '늘봄', out: f('o.mp4'), workDir: TMP }, env);
      const st = String(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'csv=p=0', f('o.mp4')]).stdout);
      chk('장면 2개 잇기: 제목 3초 + 장면 4초 + 끝맺음 4초, 영상·소리 모두', r.ok && Math.abs((await V.probe(f('o.mp4'), env)) - 11) < 0.4 && st.includes('video') && st.includes('audio'));
      if (!r.ok) console.log(r.error, r.log);
    }
  }
  console.log(FAILS ? `실패 ${FAILS}개` : '모두 통과'); process.exit(FAILS ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
