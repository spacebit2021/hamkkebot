// 어르신 이야기 영상: 실제 ffmpeg로 영상 만들기(가로·쇼츠, 사진·자막) → 어르신 텔레그램 확인(가짜 텔레그램)
// → 유튜브 채널 연결(가짜 Google OAuth) → 올리기(가짜 YouTube 재개 가능 업로드). ffmpeg가 없으면 영상 부분은 건너뜀
const path = require('path'), os = require('os'), fs = require('fs'), { spawnSync } = require('child_process');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-video-'));
process.env.DATA_FILE = path.join(TMP, 'data.json');
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} });
let FAILS = 0;
const chk = (n, c) => { if (!c) FAILS++; console.log((c ? 'PASS ' : 'FAIL ') + n); };
const VIDEO = require(path.join(__dirname, '..', 'video.js'));

// --- 단위: 자막 ---
const sub = VIDEO.splitSentences('젊을 때 동부시장에서 장사를 했어요. 새벽 4시에 문을 열었지요 그때는 다들 그렇게 살았어요, 아주 고생스러웠지만 재미도 있었고 사람들이 정이 많았어요');
chk('문장 나누기 (32자 넘으면 쉼표·띄어쓰기에서)', sub.length >= 3 && sub.every(x => x.length <= 32) && sub[0] === '젊을 때 동부시장에서 장사를 했어요.');
const st0 = { audio: [{ text: '가나다라. 마바사아.', segments: [{ start: 0.5, end: 2, text: '가나다라.' }, { start: 2, end: 3.5, text: '마바사아.' }] }, { text: '자차카타파하' }], transcript: '' };
let subs = VIDEO.buildSubs(st0, [4, 2]);
chk('받아쓰기 시간 구간 그대로 + 두 번째 음성은 4초 뒤로', subs.length === 3 && subs[0].start === 0.5 && subs[1].end === 3.5 && subs[2].start === 4 && subs[2].end === 6);
chk('담당자가 받아쓰기를 고치면 전체 길이에 글자 수대로', VIDEO.buildSubs({ ...st0, transcriptEdited: true, transcript: '하나. 둘셋넷.' }, [4, 2]).map(x => x.text).join('|') === '하나.|둘셋넷.');
chk('자막 고침: 줄 수 같으면 시간 유지, 다르면 다시 나눔', VIDEO.retime(subs, 'A\nB\nC', 6)[2].start === 4 && VIDEO.retime(subs, 'A\nB', 6)[1].end === 6);
const ass = VIDEO.assText({ fmt: 'shorts', tpl: VIDEO.TEMPLATES[1], font: 'Noto Sans CJK KR', title: '제목{위험}', elderName: '김순자', orgName: '늘봄', subs, body: 6, hasPhotos: false });
chk('ASS: 세로 해상도·글꼴·중괄호 무력화·아웃트로 안내', ass.includes('PlayResX: 1080') && ass.includes('PlayResY: 1920') && ass.includes('Noto Sans CJK KR') && ass.includes('제목(위험)') && ass.includes('AI 도구를 썼습니다') && ass.includes('들려주신 분'));
const args = VIDEO.ffmpegArgs({ fmt: 'landscape', tpl: VIDEO.TEMPLATES[0], photos: ['/x/p.jpg'], audio: ['/x/a.oga', '/x/b.oga'], body: 6, assFile: "/x/it's:sub.ass", out: '/x/o.mp4' });
chk('ffmpeg 명령: H.264 veryfast·AAC·faststart, 자막 경로 이스케이프, 음성 2개 이어 붙임', args.includes('veryfast') && args.includes('+faststart') && args.join(' ').includes("it\\'s\\:sub.ass") && args.join(' ').includes('concat=n=2:v=0:a=1'));

const HAS_FF = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const FIX = path.join(TMP, 'fx'); fs.mkdirSync(FIX);
let VOICE = Buffer.from('OggS'), PHOTO = Buffer.from([0xff, 0xd8, 0xff]), CLIP = Buffer.from('notmp4');
if (HAS_FF) {
  spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-c:a', 'libopus', path.join(FIX, 'v.oga')]);
  spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x480:d=1', '-frames:v', '1', path.join(FIX, 'p.jpg')]);
  spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=640x360:r=24:d=3', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', path.join(FIX, 'c.mp4')]);
  VOICE = fs.readFileSync(path.join(FIX, 'v.oga')); PHOTO = fs.readFileSync(path.join(FIX, 'p.jpg')); CLIP = fs.readFileSync(path.join(FIX, 'c.mp4'));
}

// --- 통합 ---
const queue = [], sent = [], videos = [], ytCalls = [], gem = [], plans = []; let waiter = null, mid = 100, quotaFail = false, gemFail = false;
const hdr = h => ({ get: k => h[k.toLowerCase()] || null });
global.fetch = async (url, opt = {}) => {
  const u = String(url), ok = (x, h = {}) => ({ ok: true, status: 200, headers: hdr(h), json: async () => x });
  if (u.includes('/v1/messages') && JSON.parse(opt.body).system.includes('재현 장면')) { plans.push(JSON.parse(opt.body)); return ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ scenes: [{ ko: '새벽 시장 골목에 불이 켜짐', en: 'A narrow traditional market alley before dawn, lamps turning on, slow dolly, 1970s Korean film look, soft grain.' }, { ko: '좌판 위 채소를 정리하는 손', en: 'Close-up of weathered hands arranging vegetables on a wooden stall at dawn, 1970s film look.' }] }) }] }); }
  if (u === 'https://gen.example/v1beta/interactions') { const b = JSON.parse(opt.body); gem.push({ body: b, key: opt.headers['x-goog-api-key'] }); return gemFail ? ok({ id: 'i0', status: 'failed' }) : ok({ id: 'int1', status: 'in_progress' }); }
  if (u === 'https://gen.example/v1beta/interactions/int1') return ok({ id: 'int1', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: CLIP.toString('base64') }] }] });
  if (u.includes('/v1/messages')) return ok({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ title: '동부시장 새벽 장사', summary: ['동부시장에서 장사', '새벽 4시에 문을 엶', '단골이 많았음'], script: '저는 동부시장에서 장사를 했어요.', checks: [] }) }] });
  if (u.includes('/v1/audio/transcriptions')) return ok({ text: '동부시장에서 장사를 했어요. 새벽 4시에 문을 열었지요.', segments: [{ start: 0.2, end: 2, text: '동부시장에서 장사를 했어요.' }, { start: 2, end: 3.8, text: '새벽 4시에 문을 열었지요.' }] });
  if (u.includes('/file/bot')) { const b = u.endsWith('.jpg') ? PHOTO : VOICE; return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }; }
  if (u === 'https://oauth2.googleapis.com/token') { const p = new URLSearchParams(opt.body); ytCalls.push({ token: p.get('grant_type') }); if (p.get('grant_type') === 'authorization_code') return p.get('code') === 'GOOD' ? ok({ access_token: 'at1', refresh_token: 'rt1', expires_in: 3600 }) : { ok: false, status: 400, headers: hdr({}), json: async () => ({ error: 'invalid_grant' }) }; return ok({ access_token: 'at2', expires_in: 3600 }); }
  if (u.startsWith('https://www.googleapis.com/youtube/v3/channels')) return ok({ items: [{ id: 'UC123', snippet: { title: '늘봄마을 이야기' } }] });
  if (u.startsWith('https://oauth2.googleapis.com/revoke')) { ytCalls.push({ revoke: u }); return ok({}); }
  if (u.startsWith('https://www.googleapis.com/upload/youtube/v3/videos')) { const b = JSON.parse(opt.body); ytCalls.push({ init: b, auth: opt.headers.authorization, len: opt.headers['x-upload-content-length'] }); if (quotaFail) return { ok: false, status: 403, headers: hdr({}), json: async () => ({ error: { errors: [{ reason: 'quotaExceeded' }] } }) }; return ok({}, { location: 'https://upload.example/session1' }); }
  if (u === 'https://upload.example/session1') { ytCalls.push({ put: opt.body.length }); return ok({ id: 'VID123', status: { privacyStatus: JSON.parse(JSON.stringify(ytCalls.filter(x => x.init).pop().init.status.privacyStatus)), uploadStatus: 'uploaded' } }); }
  if (u.endsWith('/getMe')) return ok({ ok: true, result: { username: 'hbbot' } });
  if (u.includes('getUpdates')) return new Promise(res => { const f = () => { if (queue.length) res(ok({ ok: true, result: queue.splice(0) })); else waiter = f; }; f(); });
  if (u.endsWith('/getFile')) { const b = JSON.parse(opt.body); return ok({ ok: true, result: { file_path: b.file_id.startsWith('p') ? `photos/${b.file_id}.jpg` : `voice/${b.file_id}.oga`, file_size: 100 } }); }
  if (u.endsWith('/sendVideo')) { const fd = opt.body; videos.push({ to: fd.get('chat_id'), caption: fd.get('caption'), markup: fd.get('reply_markup'), size: fd.get('video').size }); return ok({ ok: true, result: { message_id: ++mid } }); }
  if (u.endsWith('/sendMessage')) { const b = JSON.parse(opt.body); mid++; sent.push({ to: b.chat_id, text: b.text, btn: b.reply_markup && b.reply_markup.inline_keyboard }); return ok({ ok: true, result: { message_id: mid } }); }
  return ok({ ok: true, result: {} });
};
const push = x => { queue.push(x); if (waiter) { const w = waiter; waiter = null; w(); } };
let uid = 1;
const pm = (chat, extra) => ({ update_id: uid++, message: { message_id: 10 + uid, chat: { id: chat, type: 'private' }, from: { id: chat, first_name: '순자' }, ...extra } });
const cb = (chat, data) => ({ update_id: uid++, callback_query: { id: 'cq' + uid, data, from: { id: chat }, message: { message_id: 1, chat: { id: chat, type: 'private' } } } });
const lastTo = c => sent.filter(s => s.to === c).pop() || {};
Object.assign(process.env, { ADMIN_PASSWORD: 'adminpass', ANTHROPIC_API_KEY: 'k', PORT: '3993', TELEGRAM_BOT_TOKEN: 'x', PUBLIC_URL: 'http://localhost:3993', STT_PROVIDER: 'openai', STT_BASE_URL: 'http://stt.local', MEDIA_DIR: path.join(TMP, 'media'), YT_CLIENT_ID: 'cid', YT_CLIENT_SECRET: 'csec', SCENE_PROVIDER: 'gemini', GEMINI_API_KEY: 'gk', SCENE_BASE_URL: 'https://gen.example/v1beta', SCENE_POLL_MS: '50' });
require(path.join(__dirname, '..', 'server.js'));
const http = require('http');
function mk() { let ck = ''; return (p, bd) => new Promise(res => { const q = http.request('http://localhost:3993' + p, { method: bd ? 'POST' : 'GET', headers: ck ? { cookie: ck } : {} }, rs => { const sc = rs.headers['set-cookie']; if (sc) ck = sc[0].split(';')[0]; const ch = []; rs.on('data', c => ch.push(c)); rs.on('end', () => { const buf = Buffer.concat(ch); let j; try { j = JSON.parse(buf.toString()); } catch (e) { j = buf; } res({ s: rs.statusCode, j, h: rs.headers }); }); }); if (bd) q.write(JSON.stringify(bd)); q.end(); }); }
const A = mk(), U = mk(), M = mk(), X = mk(), sl = ms => new Promise(res => setTimeout(res, ms));
const C1 = 6001;
async function until(fn, ms = 120000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await sl(300); } }
(async () => {
  await sl(500);
  await A('/api/admin/login', { password: 'adminpass' });
  await A('/api/admin/orgs', { name: '늘봄마을', loginId: 'neulbom', password: 'password1', userName: '이대표' });
  await A('/api/admin/orgs', { name: '다른기업', loginId: 'other', password: 'password1' });
  const o = (await A('/api/admin/state')).j.orgs.find(x => x.name === '늘봄마을').id;
  await A(`/api/admin/orgs/${o}/charge`, { amount: 20 });
  await A(`/api/admin/orgs/${o}/users`, { loginId: 'staff', password: 'password1', userName: '최담당' });
  await U('/api/login', { loginId: 'neulbom', password: 'password1' }); await M('/api/login', { loginId: 'staff', password: 'password1' }); await X('/api/login', { loginId: 'other', password: 'password1' });
  const r0 = (await U('/api/state')).j.rooms[0].id; await U(`/api/rooms/${r0}/invite`, { botId: 'story' });
  // 이야기 하나: 음성 + 사진(허락 못 받음) → 확인 → 담당자가 넘김
  const code = (await M('/api/story/elders', { name: '김순자' })).j.code;
  push(pm(C1, { text: code })); await sl(100);
  push(pm(C1, { voice: { file_id: 'v1', duration: 4 } })); await sl(200);
  push(pm(C1, { photo: [{ file_id: 'p1' }] })); await sl(200);
  let sv = (await M('/api/story')).j, st = sv.stories[0];
  push(cb(C1, 'st|done|' + st.id)); await sl(100); push(cb(C1, 'st|px|' + st.id)); await sl(400); push(cb(C1, 'st|ok|' + st.id)); await sl(200);
  chk('준비: 어르신 확인 → 담당자 확인 필요', (await M('/api/story')).j.stories[0].status === 'review');
  let r = await M(`/api/story/s/${st.id}`, { op: 'render' });
  chk('넘기기 전에는 영상 못 만듦', r.s === 400 && r.j.error.includes('영상 제작으로 넘기기'));
  await M(`/api/story/s/${st.id}`, { op: 'approve' });
  let det = (await M(`/api/story/s/${st.id}`)).j;
  chk('자막 초안: 받아쓰기 시간 구간대로 2줄, 제목·설명 기본값(비공개, AI 사용 안내)', det.subsDraft === '동부시장에서 장사를 했어요.\n새벽 4시에 문을 열었지요.' && det.videoMeta.privacy === 'private' && det.videoMeta.title.includes('김순자 어르신 이야기') && det.videoMeta.description.includes('AI 도구'));
  sv = (await M('/api/story')).j;
  chk('화면 정보: 템플릿 3·형식 2·공개 범위·유튜브 연결 설정', sv.templates.length === 3 && sv.formats.length === 2 && sv.privacy.unlisted && sv.youtube.ready && !sv.youtube.connected && sv.youtube.redirect === 'http://localhost:3993/api/story/youtube/callback');
  if (!HAS_FF) { console.log('PASS (건너뜀) ffmpeg가 없어 영상 만들기·올리기 시험을 건너뜀'); }
  else {
    await until(async () => (await M('/api/story')).j.ready.video);
    r = await M(`/api/story/s/${st.id}`, { op: 'render', photos: [0] });
    chk('사진 속 사람 허락 없음 + 사진 넣기 → 확인 체크 없으면 거부', r.s === 400 && r.j.error.includes('허락'));
    r = await M(`/api/story/s/${st.id}`, { op: 'render', fmt: 'shorts', tpl: 'forest', photos: [0], facesHandled: true, subs: '동부시장에서 장사했어요.\n새벽 네 시에 문을 열었지요.' });
    chk('영상 만들기 요청 (쇼츠·숲 초록·사진 1장·자막 고침)', r.j.ok && r.j.n === 1);
    chk('만드는 중에는 다시 요청 못 함', (await M(`/api/story/s/${st.id}`, { op: 'render' })).s === 400);
    det = await until(async () => { const d = (await M(`/api/story/s/${st.id}`)).j; return d.videoFull && d.videoFull.status !== 'queued' && d.videoFull.status !== 'rendering' ? d : null; });
    chk('영상 완성 (ready)', det && det.videoFull.status === 'ready' && det.videoFull.dur > 10);
    const mp4 = await M(det.videoFull.url);
    const f = path.join(TMP, 'out.mp4'); fs.writeFileSync(f, mp4.j);
    const pr = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'csv=p=0', f]).stdout.toString();
    chk('mp4: H.264 1080x1920 + AAC, 기업 계정으로 받기', mp4.s === 200 && mp4.h['content-type'] === 'video/mp4' && pr.includes('h264,1080,1920') && pr.includes('aac'));
    chk('내려받기 이름', /attachment/.test((await M(det.videoFull.url + '&dl=1')).h['content-disposition'] || ''));
    chk('다른 기업은 영상 못 받음', (await X(det.videoFull.url)).s === 404);
    chk('자막 고친 글 보관', det.videoFull.subsText.includes('새벽 네 시'));
    chk('기업방 알림: 영상 완성', (await U('/api/state')).j.rooms[0].msgs.some(x => x.text.includes('영상 v1을 만들었어요')));
    // 올리기는 동의·연결이 있어야
    r = await M(`/api/story/s/${st.id}`, { op: 'upload', privacy: 'unlisted' });
    chk('채널 연결 전 → 올리기 거부', r.s === 400 && r.j.error.includes('채널 연결'));
    // 유튜브 연결: 구성원은 못 함, 대표는 Google로
    r = await M('/api/story/youtube/connect');
    chk('구성원이 연결 → 설정 화면으로 돌아가며 안내', r.s === 302 && new URLSearchParams(r.h.location.split('?')[1].split('#')[0]).get('msg').includes('대표 계정만'));
    r = await U('/api/story/youtube/connect');
    const loc = new URL(r.h.location), state = loc.searchParams.get('state');
    chk('대표 → Google 동의 화면 (업로드 권한·오프라인·리디렉션 주소)', r.s === 302 && loc.origin === 'https://accounts.google.com' && loc.searchParams.get('scope').includes('youtube.upload') && loc.searchParams.get('access_type') === 'offline' && loc.searchParams.get('redirect_uri') === 'http://localhost:3993/api/story/youtube/callback');
    r = await U(`/api/story/youtube/callback?state=WRONG&code=GOOD`);
    chk('state가 틀리면 거절', r.s === 302 && decodeURIComponent(r.h.location).includes('만료'));
    r = await U(`/api/story/youtube/callback?state=${state}&code=GOOD`);
    sv = (await U('/api/story')).j;
    chk('콜백 → 채널 연결 (채널 이름)', r.s === 302 && r.h.location.includes('yt=ok') && sv.youtube.connected && sv.youtube.channelTitle === '늘봄마을 이야기');
    chk('같은 state는 다시 못 씀', (await U(`/api/story/youtube/callback?state=${state}&code=GOOD`)).h.location.includes('yt=err'));
    r = await M(`/api/story/s/${st.id}`, { op: 'upload', privacy: 'unlisted' });
    chk('어르신 동의 전 → 올리기 거부', r.s === 400 && r.j.error.includes('동의'));
    // 어르신께 보내 확인
    r = await M(`/api/story/s/${st.id}`, { op: 'sendElder' });
    chk('어르신께 텔레그램 영상 전송 + [올려도 돼요] [올리지 말아 주세요]', r.j.ok && videos.length === 1 && +videos[0].to === C1 && videos[0].size > 1000 && videos[0].markup.includes(`st|yok|${st.id}`) && videos[0].caption.includes('유튜브에 올려도 되는지'));
    push(pm(C1, { text: '📋 내 이야기' })); await sl(150);
    let mm = lastTo(C1);
    chk('어르신 📋 내 이야기: "영상을 보고 답해 주실 차례" + [▶ 영상 보기]', mm.text.includes('영상을 보고 답해 주실 차례') && mm.btn.some(row => row[0].callback_data === `st|vw|${st.id}`));
    push(cb(C1, `st|vw|${st.id}`)); await sl(300);
    chk('[▶ 영상 보기] → 영상을 다시 보내고 답 버튼도 다시', videos.length === 2 && videos[1].markup.includes(`st|yok|${st.id}`));
    push(cb(C1, `st|yok|${st.id}`)); await sl(150);
    det = (await M(`/api/story/s/${st.id}`)).j;
    chk('어르신 [올려도 돼요] → 동의 기록 + 영상 확인 활동', det.videoFull.elder === 'ok' && det.videoFull.consent.kind === 'elder' && det.acts.some(a => a.type === 'review') && lastTo(C1).text.includes('담당자가 유튜브에 올리고'));
    push(cb(C1, `st|yok|${st.id}`)); await sl(100);
    chk('두 번 누르면 이미 답함', lastTo(C1).text.includes('이미 답해 주셨어요'));
    chk('공개로 올리기는 대표만 (403)', (await M(`/api/story/s/${st.id}`, { op: 'upload', privacy: 'public' })).s === 403);
    r = await M(`/api/story/s/${st.id}`, { op: 'upload', privacy: 'unlisted', title: '동부시장 새벽 장사 | 김순자 어르신 이야기' });
    det = await until(async () => { const d = (await M(`/api/story/s/${st.id}`)).j; return d.videoFull.up !== 'uploading' ? d : null; }, 10000);
    const init = ytCalls.find(x => x.init);
    chk('유튜브 재개 가능 업로드: 갱신 토큰으로 접근 토큰 → 메타데이터(일부 공개·아동용 아님·합성 아님·한국어) → 파일', init && init.auth === 'Bearer at2' && init.init.status.privacyStatus === 'unlisted' && init.init.status.selfDeclaredMadeForKids === false && init.init.status.containsSyntheticMedia === false && init.init.snippet.defaultAudioLanguage === 'ko' && ytCalls.some(x => x.put > 1000) && +init.len === ytCalls.find(x => x.put).put);
    chk('올림 완료 → 링크 저장, 기업방·어르신께 링크', det.videoFull.up === 'done' && det.videoFull.youtube.url === 'https://www.youtube.com/watch?v=VID123' && (await U('/api/state')).j.rooms[0].msgs.some(x => x.text.includes('watch?v=VID123')) && lastTo(C1).text.includes('watch?v=VID123'));
    chk('이미 올린 영상은 again 없이 다시 못 올림', (await M(`/api/story/s/${st.id}`, { op: 'upload', privacy: 'unlisted' })).s === 400);
    quotaFail = true;
    await M(`/api/story/s/${st.id}`, { op: 'upload', privacy: 'private', again: true });
    det = await until(async () => { const d = (await M(`/api/story/s/${st.id}`)).j; return d.videoFull.up !== 'uploading' ? d : null; }, 10000);
    chk('한도 초과 → 실패 안내 (예전 링크는 남음)', det.videoFull.up === 'failed' && det.videoFull.upError.includes('한도') && det.videoFull.youtube.id === 'VID123');
    quotaFail = false;
    // 다시 만든 영상 → 어르신이 거절 → 올리기·보호자 확인 막힘
    await M(`/api/story/s/${st.id}`, { op: 'render', fmt: 'landscape', photos: [] });
    det = await until(async () => { const d = (await M(`/api/story/s/${st.id}`)).j; return d.videoFull.status === 'ready' ? d : null; });
    chk('다시 만든 영상 v2: 동의는 새로 받아야 함, 예전 링크는 "예전 영상"으로 표시', det.videoFull.n === 2 && det.videoFull.elder === null && !det.videoFull.consent && det.videoFull.youtubeOld);
    await M(`/api/story/s/${st.id}`, { op: 'sendElder' }); push(cb(C1, `st|yno|${st.id}`)); await sl(150);
    chk('어르신 [올리지 말아 주세요] → 올리기·보호자 확인 모두 거부', (await M(`/api/story/s/${st.id}`, { op: 'upload' })).j.error.includes('올리지 말라고') && (await M(`/api/story/s/${st.id}`, { op: 'guardian', note: '방문 동의' })).s === 400 && lastTo(C1).text.includes('올리지 않을게요'));
    chk('예전 영상 파일은 지움 (최신만 보관)', fs.readdirSync(path.join(TMP, 'media', o, st.id)).filter(x => x.endsWith('.mp4')).join() === 'video-2.mp4');
    // 보호자·담당자 확인 경로 (텔레그램 못 쓰는 어르신)
    await M(`/api/story/s/${st.id}`, { op: 'render', fmt: 'landscape', photos: [] });
    await until(async () => (await M(`/api/story/s/${st.id}`)).j.videoFull.status === 'ready');
    chk('보호자·담당자 확인은 누가·언제·어떻게 필수', (await M(`/api/story/s/${st.id}`, { op: 'guardian' })).s === 400);
    r = await M(`/api/story/s/${st.id}`, { op: 'guardian', note: '12/7 방문해 함께 보고 본인 동의' });
    chk('보호자·담당자 확인 기록 → 올리기 가능', r.j.ok && (await M(`/api/story/s/${st.id}`, { op: 'upload', privacy: 'private' })).j.uploading);
    await until(async () => (await M(`/api/story/s/${st.id}`)).j.videoFull.up === 'done', 10000);

    // ===== AI 재현 장면 =====
    await A(`/api/admin/orgs/${o}/charge`, { amount: 30 });
    let w0 = (await M('/api/story')).j.wallet;
    r = await M(`/api/story/s/${st.id}`, { op: 'scenePlan' });
    det = (await M(`/api/story/s/${st.id}`)).j;
    chk('AI 장면 제안 2개 (1토큰) — 대본만 근거, 실제 인물 금지·병원 장면은 존엄하게', r.j.ok && det.scenes.length === 2 && det.scenes.every(x => x.status === 'draft') && plans[0].messages[0].content.includes('[대본]') && plans[0].system.includes('실제 인물') && plans[0].system.includes('병원') && (await M('/api/story')).j.wallet === w0 - 1);
    const s1 = det.scenes[0].id;
    r = await M(`/api/story/s/${st.id}`, { op: 'sceneSave', id: s1, ko: '새벽 시장 골목', en: 'A quiet traditional market alley before dawn, warm lamps, slow push-in, 1970s film grain.' });
    chk('담당자가 장면 설명 고침', r.j.ok && (await M(`/api/story/s/${st.id}`)).j.scenes[0].ko === '새벽 시장 골목');
    chk('영어 설명이 너무 짧으면 거부', (await M(`/api/story/s/${st.id}`, { op: 'sceneSave', ko: '짧음', en: 'x' })).s === 400);
    gemFail = true; w0 = (await M('/api/story')).j.wallet;
    await M(`/api/story/s/${st.id}`, { op: 'sceneGen', id: s1 });
    det = await until(async () => { const d = (await M(`/api/story/s/${st.id}`)).j; return d.scenes[0].status !== 'generating' ? d : null; }, 10000);
    chk('AI가 만들지 않음(안전 기준 등) → 실패 안내, 토큰 돌려줌', det.scenes[0].status === 'failed' && /장면 설명을 바꿔/.test(det.scenes[0].error) && (await M('/api/story')).j.wallet === w0);
    gemFail = false;
    r = await M(`/api/story/s/${st.id}`, { op: 'sceneGen', id: s1, fmt: 'landscape' });
    det = await until(async () => { const d = (await M(`/api/story/s/${st.id}`)).j; return d.scenes[0].status !== 'generating' ? d : null; }, 20000);
    const g = gem[gem.length - 1];
    chk('Gemini Omni Flash 요청: API 키 헤더·모델·16:9·안전 문구 자동으로 붙임', g.key === 'gk' && g.body.model === 'gemini-omni-1.2-flash' && g.body.response_format.duration === '8s' && g.body.response_format.type === 'video' && g.body.response_format.aspect_ratio === '16:9' && g.body.input.startsWith('A quiet traditional market') && g.body.input.includes('Do not depict real, identifiable people'));
    chk('진행 중 → 끝날 때까지 확인 → 장면 완성(길이)·10토큰', det.scenes[0].status === 'ready' && det.scenes[0].dur >= 2.5 && (await M('/api/story')).j.wallet === w0 - 10);
    chk('장면 파일 받기 (다른 기업 불가)', (await M(det.scenes[0].url)).h['content-type'] === 'video/mp4' && (await X(det.scenes[0].url)).s === 404);
    r = await M(`/api/story/s/${st.id}`, { op: 'render', fmt: 'landscape', photos: [], scenes: [s1, det.scenes[1].id] });
    det = await until(async () => { const d = (await M(`/api/story/s/${st.id}`)).j; return d.videoFull.status === 'ready' ? d : null; });
    chk('AI 장면 넣은 영상 (완성된 장면만 1개, AI 구간 초 기록)', det.videoFull.scenes.length === 1 && det.videoFull.aiSeconds > 0 && det.history.some(h => h.what.includes('AI 재현 장면 1개')));
    await M(`/api/story/s/${st.id}`, { op: 'sendElder' });
    chk('어르신께 보낼 때 "AI로 만든 재현 장면" 안내', videos[videos.length - 1].caption.includes('AI로 만든 재현 장면'));
    push(cb(C1, `st|yok|${st.id}`)); await sl(150);
    await M(`/api/story/s/${st.id}`, { op: 'upload', privacy: 'private', description: '담당자가 쓴 설명' });
    await until(async () => (await M(`/api/story/s/${st.id}`)).j.videoFull.up === 'done', 10000);
    const ini = ytCalls.filter(x => x.init).pop().init;
    chk('유튜브: 합성 콘텐츠로 표시 + 설명에서 AI 안내를 지워도 다시 붙임', ini.status.containsSyntheticMedia === true && ini.snippet.description.includes('담당자가 쓴 설명') && ini.snippet.description.includes('AI로 재현'));
    chk('실제 목소리·사진만 쓴 앞선 업로드는 합성 아님', ytCalls.filter(x => x.init)[0].init.status.containsSyntheticMedia === false);
    r = await M(`/api/story/s/${st.id}`, { op: 'sceneDelete', id: s1 });
    chk('장면 지우기 → 파일도 지움', r.j.ok && !fs.readdirSync(path.join(TMP, 'media', o, st.id)).some(x => x.startsWith('scene-' + s1)));
  }
  // 연결 끊기
  chk('구성원은 연결 끊기 못 함', (await M('/api/story/youtube/disconnect', {})).s === 403);
  if (HAS_FF) {
    r = await U('/api/story/youtube/disconnect', {});
    chk('대표가 연결 끊기 → Google 토큰 폐기', r.j.ok && !(await U('/api/story')).j.youtube.connected && ytCalls.some(x => x.revoke && x.revoke.includes('rt1')));
  }
  console.log(FAILS ? `실패 ${FAILS}개` : '모두 통과');
  process.exit(FAILS ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
