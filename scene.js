// AI 재현 장면 — 어르신 이야기 속 장면(예: "1970년대 새벽 시장 골목")을 AI 영상 생성으로 짧게 만들어 영상 사이사이에 넣음.
// 실제 기록 영상이 아니므로: 영상 화면에 "AI로 재현한 장면" 표시, 아웃트로·설명에 안내, YouTube에는 합성 콘텐츠로 표시.
//
// 생성: Google Gemini API의 Gemini Omni Flash (Interactions API, 문서 확인 2026-12)
//   SCENE_PROVIDER=gemini, GEMINI_API_KEY, SCENE_MODEL(기본 gemini-omni-1.2-flash), SCENE_RESOLUTION(기본 720p)
//   SCENE_BASE_URL(기본 https://generativelanguage.googleapis.com/v1beta), SCENE_TIMEOUT_MS(기본 600000)
// 실제 서버와의 연결 시험은 아직 하지 않았음 (가짜 서버로만). 요금은 Google 요금표에서 확인 필요.
'use strict';

// 장면 기획 (대본 → 장면 설명). 영어 프롬프트는 생성 모델용(문서상 영어가 가장 잘 지원됨), 한국어 설명은 담당자 확인용
// n: 장면 수를 정해 둘 때 (이야기 길이만큼 — [장면별 문장]의 번호마다 하나씩)
const planRole = n => `당신은 어르신이 들려준 이야기 영상에 넣을 "재현 장면"을 기획하는 연출가입니다. [대본]을 읽고, AI 영상 생성으로 만들 짧은 장면(각 6~8초)을 ${n ? `정확히 ${n}개` : '2~3개'} 제안하세요.${n ? ' [장면별 문장]의 번호마다 그 문장에 맞는 장면을 하나씩, 빠뜨리거나 합치지 말고 번호 순서대로 만드세요. say에는 그 번호의 문장을 그대로 옮기세요.' : ''} 장면은 차례로 이어 한 편의 영상이 되니 이야기 순서대로 놓으세요.
규칙:
- [대본]에 나온 시대·장소·계절·시간대·사물·사람만 씁니다. 대본에 없는 사건·이름·간판 글자·숫자를 지어내지 마세요. 시대가 대본에 없으면 지금(현대 한국)으로 하세요.
- 사람을 보여 줘도 됩니다. 어르신, 가족, 이웃의 얼굴과 표정이 나와도 됩니다. 다만 가상의 배우처럼 쓰고, 이름이나 유명인·실제 인물을 닮게 하라는 말은 쓰지 마세요.
- 장면은 따로따로 만들어집니다. 같은 인물이 또 나오면 나이대·머리·옷차림 묘사를 모든 en에 똑같이 되풀이하세요.
- 병원·병실·항암 치료 같은 장면도 대본에 있으면 그대로 보여 주세요. 존엄하고 따뜻하게: 곁을 지키는 사람, 맞잡은 손, 창가의 빛. 피·상처·시술 자세히·고통스러운 모습·죽음은 넣지 마세요.
- 약·민간요법·건강식품이 나와도 병이 낫거나 효과가 있는 것처럼 연출하지 마세요.
- 화면에 글자·간판·로고가 나오지 않게.
- en 프롬프트는 영어로 1~3문장: 장면, 인물, 카메라 움직임(천천히), 빛, 질감(옛이야기면 "1970s Korean film look, soft film grain", 요즘 이야기면 "natural cinematic look"). 대사는 쓰지 마세요.
- say는 그 장면에 깔릴 내레이션: [대본]의 문장을 그대로 하나만 옮기세요 (45자 이내, 고치거나 보태지 않기). 장면마다 다른 문장으로. 병이 나았다거나 무엇이 병에 좋다는 문장은 고르지 마세요.
- 출력: JSON 하나만. 앞뒤 다른 글 없이.
{"scenes": [{"ko": "담당자가 볼 한국어 장면 설명 (40자 이내)", "en": "English prompt", "say": "대본의 한 문장"}]}`;
const PLAN_ROLE = planRole(0);
const planInput = (st, segs) => `[오늘의 질문]\n${st.prompt || '(자유 이야기)'}\n\n[대본]\n${(st.draft && st.draft.script) || st.transcript || ''}${segs && segs.length ? `\n\n[장면별 문장]\n${segs.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : ''}`;
function parsePlan(text, max = 4) {
  const raw = String(text || ''), s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  let j = null; if (s >= 0 && e > s) { try { j = JSON.parse(raw.slice(s, e + 1)); } catch (_) { j = null; } }
  const list = (j && Array.isArray(j.scenes) ? j.scenes : []).map(x => cleanScene(x)).filter(Boolean).slice(0, max);
  return list.length ? list : null;
}
// 생성 모델에 보내기 전에 늘 붙이는 안전 문구 (담당자가 프롬프트를 고쳐도 빠지지 않게)
const SAFE_TAIL = ' No on-screen text, signs, or logos. All people are fictional actors. Do not depict real, identifiable people. No blood, wounds, or graphic medical detail.';
function cleanScene(x) {
  const ko = String((x && x.ko) || '').trim().slice(0, 80), en = String((x && x.en) || '').replace(/\s+/g, ' ').trim().slice(0, 900);
  const say = String((x && x.say) || '').replace(/["“”\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 70);
  return ko && en.length >= 10 ? { ko, en, ...(say ? { say } : {}) } : null;
}
// say: 글로 보낸 이야기에 넣는 AI 내레이션 (특정인의 목소리를 본뜬 것이 아님). 없으면 말소리 없이
const finalPrompt = (en, say) => en.replace(/\s*No dialogue\.[\s\S]*$/i, '').trim().slice(0, 900) + SAFE_TAIL +
  (say ? ` Off-screen voice-over in Korean by a warm, calm elderly narrator, speaking slowly, saying exactly: "${say}" No other speech.` : ' No dialogue.');
// 내레이션은 어르신이 확인한 대본에 있는 문장만: AI가 바꿔 썼으면 대본에서 알맞은 길이의 첫 문장
// 병이 나았다·병에 좋다는 문장은 내레이션으로 쓰지 않음 (영상에서는 앞뒤 말이 빠져 권하는 것처럼 들림). used: 이미 쓴 문장
const CURE = /나았|나았다|낫(는|게|고|더)|완치|병에 좋|암에 좋|효과가? ?(있|좋|봤)/;
// 대본 속 [확인 필요: …] 같은 담당자용 메모는 영상에서 읽지 않음
const noMemo = t => String(t || '').replace(/\[[^\]]*\]?/g, ' ');
function narration(say, script, used = []) {
  script = noMemo(script);
  const n = s => String(s || '').replace(/[\s.,!?…"'“”]/g, ''), ok = s => n(s) && !CURE.test(s) && !used.some(u => n(u) === n(s));
  if (say && n(script).includes(n(say)) && ok(say)) return say;
  return String(script || '').split(/(?<=[.!?])\s+/).map(s => s.trim()).find(s => s.length >= 6 && s.length <= 60 && ok(s)) || '';
}

// 이야기 길이만큼 장면 나누기: 대본 전체를 순서대로, 장면 하나(약 10초)에 천천히 읽을 수 있는 만큼씩
// secs가 있으면(어르신 음성) 그 길이를 8초씩 채울 만큼의 묶음으로. 없으면 AI 내레이션이라 병이 나았다는 문장은 뺌
const SAY_MAX = 45;
function segments(script, secs = 0) {
  const parts = [];
  for (const s of noMemo(script).replace(/["“”]/g, '').split(/(?<=[.!?…])\s+|\n+/).map(x => x.replace(/\s+/g, ' ').trim()).filter(x => /[가-힣A-Za-z0-9]/.test(x))) {
    if (!secs && CURE.test(s)) continue;
    let r = s;
    while (r.length > SAY_MAX) { // 긴 문장은 쉼표나 띄어쓰기에서 나눔
      let cut = r.lastIndexOf(', ', SAY_MAX - 1) + 1; if (cut < 15) cut = r.lastIndexOf(' ', SAY_MAX); if (cut < 15) cut = SAY_MAX;
      parts.push(r.slice(0, cut).trim()); r = r.slice(cut).trim();
    }
    if (r) parts.push(r);
  }
  if (secs) {
    const n = Math.min(parts.length, Math.max(1, Math.ceil(secs / 8)));
    return Array.from({ length: n }, (_, i) => parts.slice(Math.floor(i * parts.length / n), Math.floor((i + 1) * parts.length / n)).join(' '));
  }
  const out = [];
  for (const p of parts) { const l = out.length - 1; if (l >= 0 && out[l].length + 1 + p.length <= SAY_MAX) out[l] += ' ' + p; else out.push(p); }
  return out;
}

// 장면 길이(초): 요금이 초 단위라 문장을 천천히 읽을 만큼만 (1초에 5글자 + 앞뒤 1.5초, 5~12초). 내레이션이 없으면 8초 (영상에 넣는 최대 길이)
// 모델이 받는 값은 3~15초 정수, 정하지 않으면 10초
const sceneSecs = say => { const n = String(say || '').replace(/[^가-힣A-Za-z0-9]/g, '').length; return n ? Math.min(12, Math.max(5, Math.ceil(n / 5 + 1.5))) : 8; };

function create(env = process.env, opts = {}) {
  const c = {
    provider: String(env.SCENE_PROVIDER || '').trim().toLowerCase(), key: env.GEMINI_API_KEY || '',
    model: env.SCENE_MODEL || 'gemini-omni-1.2-flash', resolution: env.SCENE_RESOLUTION || '720p',
    base: (env.SCENE_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, ''), timeoutMs: +env.SCENE_TIMEOUT_MS || 600000,
  };
  const miss = !c.provider ? 'SCENE_PROVIDER' : c.provider !== 'gemini' ? 'SCENE_PROVIDER(gemini만 지원)' : !c.key ? 'GEMINI_API_KEY' : '';
  const report = u => { try { opts.onUsage && opts.onUsage({ provider: 'scene', model: c.model, in: 0, out: 0, est: false, purpose: 'scene', ...u }); } catch (_) {} };
  const H = { 'x-goog-api-key': c.key, 'content-type': 'application/json' };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // prompt(영어) → { buf: mp4 Buffer } 또는 { error, blocked }
  async function generate(enPrompt, aspect = '16:9', say = '') {
    if (miss) return { error: `서버에 AI 장면 설정(${miss})이 없어요.` };
    const t0 = Date.now(), deadline = t0 + c.timeoutMs;
    const done = (r) => { report({ ms: Date.now() - t0, ok: !!r.buf }); return r; };
    try {
      let r = await fetch(`${c.base}/interactions`, { method: 'POST', headers: H, body: JSON.stringify({ model: c.model, input: finalPrompt(enPrompt, say), response_format: { type: 'video', aspect_ratio: aspect === '9:16' ? '9:16' : '16:9', resolution: c.resolution, duration: `${sceneSecs(say)}s` } }) });
      let j = await r.json().catch(() => ({}));
      if (!r.ok) return done({ error: errMsg(r.status, j), blocked: isBlocked(r.status, j), refused: true }); // refused: 만들기를 시작하지도 않음 → 하루 장면 수에 세지 않음
      // 바로 끝나지 않으면(진행 중) 끝날 때까지 확인
      while (j && j.status && !['completed', 'failed', 'cancelled'].includes(j.status) && j.id) {
        if (Date.now() > deadline) return done({ error: 'AI 장면 만들기 시간이 초과됐어요.' });
        await sleep(+env.SCENE_POLL_MS || 5000);
        r = await fetch(`${c.base}/interactions/${encodeURIComponent(j.id)}`, { headers: H });
        j = await r.json().catch(() => ({}));
        if (!r.ok) return done({ error: errMsg(r.status, j) });
      }
      if (j.status && j.status !== 'completed') return done({ error: 'AI가 장면을 만들지 않았어요 (안전 기준에 걸렸거나 실패). 장면 설명을 바꿔 보세요.', blocked: true });
      const out = (j.steps || []).filter(s => s.type === 'model_output').flatMap(s => s.content || []).find(x => x.type === 'video');
      if (!out) return done({ error: 'AI가 장면을 만들지 않았어요 (안전 기준에 걸렸을 수 있어요). 장면 설명을 바꿔 보세요.', blocked: true });
      if (out.data) return done({ buf: Buffer.from(out.data, 'base64') });
      if (out.uri) {
        const d = await fetch(out.uri, { headers: { 'x-goog-api-key': c.key } });
        if (!d.ok) return done({ error: `만든 장면을 내려받지 못했어요 (${d.status})` });
        return done({ buf: Buffer.from(await d.arrayBuffer()) });
      }
      return done({ error: '만든 장면을 받지 못했어요.' });
    } catch (e) { return done({ error: 'AI 장면 서버에 연결하지 못했어요.' }); }
  }
  const isBlocked = (status, j) => status === 400 && /safety|block|policy/i.test(JSON.stringify(j || {}));
  const errMsg = (status, j) => {
    const m = j && j.error && (j.error.status || j.error.message) || '';
    if (/prepay|credits? (are|is) depleted|insufficient (credit|balance|fund)/i.test(JSON.stringify(j || {}))) return 'Gemini에 충전해 둔 금액을 다 썼어요. Google AI Studio(ai.studio)의 결제 화면에서 충전한 뒤 다시 눌러 주세요.';
    if (status === 429 && /free tier|limit: 0/i.test(JSON.stringify(j || {}))) return 'Gemini 무료 등급에서는 영상을 만들 수 없어요. Google 프로젝트에 결제를 등록해 주세요.';
    if (status === 429) return '요청이 많아 잠시 뒤 다시 해 주세요 (한도).';
    if (isBlocked(status, j)) return 'AI가 이 장면 설명을 안전 기준상 거절했어요. 설명을 바꿔 보세요.';
    return `AI 장면 서버 오류 (${String(m).slice(0, 80) || status})`;
  };
  return { ready: () => !miss, missing: miss, generate, info: () => ({ provider: c.provider || '끔', model: c.model, resolution: c.resolution }) };
}

module.exports = { create, sceneSecs, segments, planRole, PLAN_ROLE, planInput, parsePlan, cleanScene, finalPrompt, narration, SAFE_TAIL };
