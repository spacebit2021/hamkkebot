// 음성 받아쓰기(STT) 어댑터 — 어르신 이야기 봇이 텔레그램 음성 메시지를 글로 옮길 때 씀.
//
// STT_PROVIDER
//   (비움)  : 끔. 어르신 음성은 저장만 하고, 담당자가 웹 화면에서 글로 옮김
//   openai  : OpenAI 호환 /v1/audio/transcriptions (multipart: file, model, language)
//             — faster-whisper-server, whisper.cpp server, vLLM 등 로컬 서버가 이 형식을 제공하는 경우가 많음
// 설정
//   STT_BASE_URL   서버 주소 (예: http://localhost:8000)
//   STT_MODEL      모델 이름 (기본 whisper-1)
//   STT_API_KEY    필요할 때만
//   STT_LANGUAGE   기본 ko
//   STT_TIMEOUT_MS 기본 120000
// 실제 서버와의 연결 시험은 아직 하지 않았음 (시험은 가짜 서버로만).
'use strict';

function create(env = process.env, opts = {}) {
  const provider = String(env.STT_PROVIDER || '').trim().toLowerCase();
  const c = {
    provider, baseUrl: String(env.STT_BASE_URL || '').replace(/\/$/, '').replace(/\/v1$/, ''),
    model: env.STT_MODEL || 'whisper-1', apiKey: env.STT_API_KEY || '', language: env.STT_LANGUAGE || 'ko',
    timeoutMs: +env.STT_TIMEOUT_MS || 120000,
  };
  const miss = !provider ? 'STT_PROVIDER' : provider !== 'openai' ? 'STT_PROVIDER(openai만 지원)' : !c.baseUrl ? 'STT_BASE_URL' : '';
  const report = u => { try { opts.onUsage && opts.onUsage({ provider: 'stt', model: c.model, in: 0, out: 0, est: false, purpose: 'stt', ...u }); } catch (e) { /* 기록 실패는 무시 */ } };

  // buf: 음성 파일 바이트, filename: 확장자로 형식을 알림(.oga/.ogg/.mp3/.m4a) → { text, segments? } 또는 { error }
  // 자막 시간을 맞추려고 verbose_json(구간별 시작·끝 시각)을 먼저 요청하고, 서버가 거절하면 json으로 다시 요청
  async function transcribe(buf, filename = 'voice.oga', mime = 'audio/ogg') {
    if (miss) return { error: 'off' };
    const t0 = Date.now();
    let r = await post(buf, filename, mime, 'verbose_json');
    if (r.status === 400 || r.status === 415 || r.status === 422) r = await post(buf, filename, mime, 'json');
    report({ ms: Date.now() - t0, ok: !!r.text });
    return r.text ? { text: r.text, ...(r.segments ? { segments: r.segments } : {}) } : { error: r.error || '받아쓰기 결과가 비어 있어요' };
  }
  async function post(buf, filename, mime, format) {
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null, tm = ac && setTimeout(() => ac.abort(), c.timeoutMs);
    try {
      const fd = new FormData();
      fd.append('file', new Blob([buf], { type: mime }), filename);
      fd.append('model', c.model);
      if (c.language) fd.append('language', c.language);
      fd.append('response_format', format);
      const r = await fetch(`${c.baseUrl}/v1/audio/transcriptions`, { method: 'POST', body: fd, signal: ac ? ac.signal : undefined, headers: c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {} });
      if (!r.ok) return { status: r.status, error: `받아쓰기 서버 오류 (${r.status})` };
      const j = await r.json().catch(() => null);
      const text = j && typeof j.text === 'string' ? j.text.trim() : '';
      const segments = j && Array.isArray(j.segments) ? j.segments.map(x => ({ start: +x.start || 0, end: +x.end || 0, text: String(x.text || '').trim() })).filter(x => x.text && x.end > x.start).slice(0, 500) : null;
      return { status: r.status, text, segments: segments && segments.length ? segments : null };
    } catch (e) {
      return { status: 0, error: e.name === 'AbortError' ? '받아쓰기 시간이 초과됐어요' : '받아쓰기 서버에 연결하지 못했어요' };
    } finally { if (tm) clearTimeout(tm); }
  }
  return { transcribe, ready: () => !miss, info: () => ({ provider: provider || '끔', model: c.model, baseUrl: c.baseUrl, ready: !miss, missing: miss }) };
}

module.exports = { create };
