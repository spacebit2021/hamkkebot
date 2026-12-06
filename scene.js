// AI 재현 장면 — 어르신 이야기 속 장면(예: "1970년대 새벽 시장 골목")을 AI 영상 생성으로 짧게 만들어 영상 사이사이에 넣음.
// 실제 기록 영상이 아니므로: 영상 화면에 "AI로 재현한 장면" 표시, 아웃트로·설명에 안내, YouTube에는 합성 콘텐츠로 표시.
//
// 생성: Google Gemini API의 Gemini Omni Flash (Interactions API, 문서 확인 2026-12)
//   SCENE_PROVIDER=gemini, GEMINI_API_KEY, SCENE_MODEL(기본 gemini-omni-1.1-flash), SCENE_RESOLUTION(기본 720p)
//   SCENE_BASE_URL(기본 https://generativelanguage.googleapis.com/v1beta), SCENE_TIMEOUT_MS(기본 600000)
// 실제 서버와의 연결 시험은 아직 하지 않았음 (가짜 서버로만). 요금은 Google 요금표에서 확인 필요.
'use strict';

// 장면 기획 (대본 → 장면 설명). 영어 프롬프트는 생성 모델용(문서상 영어가 가장 잘 지원됨), 한국어 설명은 담당자 확인용
const PLAN_ROLE = `당신은 어르신이 들려준 옛이야기 영상에 넣을 "재현 장면"을 기획하는 연출가입니다. [대본]을 읽고, AI 영상 생성으로 만들 짧은 장면(각 6~8초)을 2~3개 제안하세요.
규칙:
- [대본]에 나온 시대·장소·계절·시간대·사물만 씁니다. 대본에 없는 사건·인물·이름·간판 글자·숫자를 지어내지 마세요. 시대가 대본에 없으면 "옛날" 정도로만 쓰세요.
- 분위기와 배경 위주로: 골목, 시장 풍경, 부엌, 들판, 날씨, 손과 물건 클로즈업 같은 장면. 사람은 멀리 있거나 뒷모습·손만 보이게.
- 어르신 본인이나 실제 인물을 재현하지 마세요. 얼굴이 크게 나오는 장면, 특정인을 닮게 하는 장면은 안 됩니다.
- 병·치료·병원·장례·사고·폭력·정치적 장면은 만들지 마세요. 그런 이야기라면 그 시절의 평온한 일상 풍경으로 바꾸세요.
- 화면에 글자·간판·로고가 나오지 않게, 대사 없이 잔잔한 주변 소리만.
- en 프롬프트는 영어로 1~3문장: 장면, 카메라 움직임(천천히), 빛, "1970s Korean film look, soft film grain" 같은 옛 필름 질감, 그리고 끝에 "No dialogue. No on-screen text. No close-up faces."를 붙이세요.
- 출력: JSON 하나만. 앞뒤 다른 글 없이.
{"scenes": [{"ko": "담당자가 볼 한국어 장면 설명 (40자 이내)", "en": "English prompt"}]}`;
const planInput = st => `[오늘의 질문]\n${st.prompt || '(자유 이야기)'}\n\n[대본]\n${(st.draft && st.draft.script) || st.transcript || ''}`;
function parsePlan(text) {
  const raw = String(text || ''), s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  let j = null; if (s >= 0 && e > s) { try { j = JSON.parse(raw.slice(s, e + 1)); } catch (_) { j = null; } }
  const list = (j && Array.isArray(j.scenes) ? j.scenes : []).map(x => cleanScene(x)).filter(Boolean).slice(0, 4);
  return list.length ? list : null;
}
// 생성 모델에 보내기 전에 늘 붙이는 안전 문구 (담당자가 프롬프트를 고쳐도 빠지지 않게)
const SAFE_TAIL = ' No dialogue. No on-screen text, signs, or logos. No close-up faces; people only at a distance or from behind. Do not depict real, identifiable people.';
function cleanScene(x) {
  const ko = String((x && x.ko) || '').trim().slice(0, 80), en = String((x && x.en) || '').replace(/\s+/g, ' ').trim().slice(0, 900);
  return ko && en.length >= 10 ? { ko, en } : null;
}
const finalPrompt = en => (en.replace(/\s*No dialogue\.[\s\S]*$/i, '').trim() + SAFE_TAIL).slice(0, 1200);

function create(env = process.env, opts = {}) {
  const c = {
    provider: String(env.SCENE_PROVIDER || '').trim().toLowerCase(), key: env.GEMINI_API_KEY || '',
    model: env.SCENE_MODEL || 'gemini-omni-1.1-flash', resolution: env.SCENE_RESOLUTION || '720p',
    base: (env.SCENE_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, ''), timeoutMs: +env.SCENE_TIMEOUT_MS || 600000,
  };
  const miss = !c.provider ? 'SCENE_PROVIDER' : c.provider !== 'gemini' ? 'SCENE_PROVIDER(gemini만 지원)' : !c.key ? 'GEMINI_API_KEY' : '';
  const report = u => { try { opts.onUsage && opts.onUsage({ provider: 'scene', model: c.model, in: 0, out: 0, est: false, purpose: 'scene', ...u }); } catch (_) {} };
  const H = { 'x-goog-api-key': c.key, 'content-type': 'application/json' };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // prompt(영어) → { buf: mp4 Buffer } 또는 { error, blocked }
  async function generate(enPrompt, aspect = '16:9') {
    if (miss) return { error: `서버에 AI 장면 설정(${miss})이 없어요.` };
    const t0 = Date.now(), deadline = t0 + c.timeoutMs;
    const done = (r) => { report({ ms: Date.now() - t0, ok: !!r.buf }); return r; };
    try {
      let r = await fetch(`${c.base}/interactions`, { method: 'POST', headers: H, body: JSON.stringify({ model: c.model, input: finalPrompt(enPrompt), response_format: { type: 'video', aspect_ratio: aspect === '9:16' ? '9:16' : '16:9', resolution: c.resolution } }) });
      let j = await r.json().catch(() => ({}));
      if (!r.ok) return done({ error: errMsg(r.status, j), blocked: isBlocked(r.status, j) });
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
    if (status === 429) return '요청이 많아 잠시 뒤 다시 해 주세요 (한도).';
    if (isBlocked(status, j)) return 'AI가 이 장면 설명을 안전 기준상 거절했어요. 설명을 바꿔 보세요.';
    return `AI 장면 서버 오류 (${String(m).slice(0, 80) || status})`;
  };
  return { ready: () => !miss, missing: miss, generate, info: () => ({ provider: c.provider || '끔', model: c.model, resolution: c.resolution }) };
}

module.exports = { create, PLAN_ROLE, planInput, parsePlan, cleanScene, finalPrompt, SAFE_TAIL };
