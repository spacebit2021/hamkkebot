// 어르신 이야기 봇: 어르신이 텔레그램 1:1로 들려준 이야기(음성·사진)를 대본으로 정리하고,
// 어르신이 "실제로 한 활동"을 기록해 활동 보상의 근거로 남긴다. 조회수·수익과는 따로 셈한다.
//
// org.elders  = [{ id, name, memo, code, tgChatId, tgUid, active, createdAt, linkedAt, qn, cur }]
// org.stories = [{ id, n, elderId, elderName, at, prompt, status, audio:[{file,dur,at}], photos:[{file,at}],
//                  people:null|'none'|'ok'|'no', transcript, sttError, fixes:[{at,text,via}], draft:{title,summary,script,checks,at,n},
//                  drafts, history:[{at,by,what}], review:{by,at,note} }]
//   status: voice(말씀 기다림) → photos(사진 기다림) → people(사진 속 사람 확인) → drafting → confirm(어르신 확인)
//           → fixing(고칠 내용 기다림) → review(담당자 확인) → approved | rejected
//           그 밖: needText(받아쓰기가 없어 담당자가 글로 옮겨야 함), hold(토큰 부족 등으로 멈춤), dropped(어르신이 그만둠)
// org.storyActs = [{ id, at, elderId, name, storyId, storyN, type, min, count, note }]  — 활동 기록 (보상 근거)
// org.storyRates = { voice, photo, consent, confirm, fix } — 활동 1건당 원화. null이면 "단가 미정"
'use strict';

const ACT_TYPES = [
  { id: 'voice', name: '경험 제공', desc: '음성으로 이야기 (이야기 1편당 1건, 말씀한 시간 함께 기록)' },
  { id: 'photo', name: '자료 제공', desc: '사진 보내기 (이야기 1편당 1건, 장수 함께 기록)' },
  { id: 'consent', name: '동의 확인', desc: '사진 속 다른 사람의 허락 여부 답하기' },
  { id: 'confirm', name: '사실 확인', desc: '정리된 대본이 말씀과 맞는지 확인·승인' },
  { id: 'fix', name: '고쳐 말하기', desc: '틀린 부분을 다시 알려 주기 (1번당 1건)' },
];
const ACT_NAME = Object.fromEntries(ACT_TYPES.map(t => [t.id, t.name]));

const STATUS_NAME = {
  voice: '말씀 기다림', photos: '사진 기다림', people: '사진 속 사람 확인 중', drafting: '대본 정리 중', confirm: '어르신 확인 기다림',
  fixing: '고칠 내용 기다림', review: '담당자 확인 필요', approved: '영상 제작으로 넘김', rejected: '영상으로 만들지 않음',
  needText: '받아쓰기 필요 (담당자)', hold: '멈춤 (담당자 확인)', dropped: '어르신이 그만둠',
};
const OPEN = new Set(['voice', 'photos', 'people', 'drafting', 'confirm', 'fixing']); // 어르신과 주고받는 중

const MAX_PHOTOS = 3, MAX_AUDIO = 5, MAX_FIXES = 3, MIN_VOICE_SEC = 3;

const DEFAULT_PROMPTS = [
  '젊을 때 자주 가던 시장 이야기를 들려주세요.',
  '처음 일을 시작했을 때 기억나는 일을 들려주세요.',
  '우리 동네가 예전에는 어떤 모습이었는지 들려주세요.',
  '명절이면 집에서 꼭 하던 일을 들려주세요.',
  '자녀나 손주에게 꼭 해 주고 싶은 이야기를 들려주세요.',
  '가장 자신 있는 음식과 만드는 법을 들려주세요.',
  '요즘 동네에서 좋아하는 곳을 소개해 주세요.',
  '살면서 가장 고마웠던 사람 이야기를 들려주세요.',
];

const ROLE = `당신은 어르신이 음성으로 들려준 이야기를 유튜브 영상용 대본으로 다듬는 편집자입니다.
규칙:
- [받아쓰기]와 [고쳐 말한 내용]에 있는 것만 씁니다. 사실·숫자·연도·이름·장소·감정을 새로 넣지 마세요. 그럴듯하게 보태지 마세요.
- 어르신 본인의 1인칭 말투를 살립니다. 반복·군말·받아쓰기 오류로 보이는 부분만 정리하고, 순서를 알아듣기 쉽게 다듬습니다.
- 알아듣기 어렵거나 받아쓰기가 틀린 것 같은 부분은 고쳐 쓰지 말고 [확인 필요: 무엇] 으로 남깁니다.
- [고쳐 말한 내용]이 있으면 그것이 맞는 내용입니다. 앞의 대본에서 그 부분을 바꾸세요.
- 건강·약·투자·법률에 대해 조언처럼 들리는 말이 있으면 대본에서 빼고 checks에 적으세요.
- 다른 사람의 실명·연락처·주소가 나오면 checks에 적으세요.
- 대본은 1~3분 분량으로 소리 내어 읽기 좋게.
출력: 아래 형식의 JSON 하나만. 앞뒤에 다른 글이나 코드 블록 표시를 쓰지 마세요.
{"title": "20자 이내 제목", "summary": ["한 줄 요약 (40자 이내)", "...", "..."], "script": "대본", "checks": ["담당자가 확인할 것 (없으면 빈 배열)"]}`;

function draftInput(story) {
  const fixes = (story.fixes || []).map((f, i) => `${i + 1}. ${f.text}`).join('\n');
  return `[오늘의 질문]\n${story.prompt || '(자유 이야기)'}\n\n[받아쓰기]\n${story.transcript || ''}` +
    (fixes ? `\n\n[고쳐 말한 내용 — 이것이 맞는 내용]\n${fixes}` : '') +
    (story.draft && fixes ? `\n\n[앞서 정리한 대본]\n${story.draft.script}` : '') +
    `\n\n[사진] ${(story.photos || []).length}장`;
}

const cut = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
function parseDraft(text) {
  const raw = String(text || '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  let j = null;
  if (s >= 0 && e > s) { try { j = JSON.parse(raw.slice(s, e + 1)); } catch (_) { j = null; } }
  if (!j || typeof j.script !== 'string' || !j.script.trim()) return null;
  const arr = (v, n, len) => (Array.isArray(v) ? v : []).map(x => cut(x, len)).filter(Boolean).slice(0, n);
  return { title: cut(j.title, 30) || '어르신 이야기', summary: arr(j.summary, 3, 60), script: cut(j.script, 6000), checks: arr(j.checks, 6, 120) };
}

// 대본에만 있고 받아쓰기·고쳐 말한 내용에는 없는 숫자 → 지어냈을 수 있으니 담당자에게 보여 줌
function newFacts(story) {
  const src = [story.transcript || '', ...(story.fixes || []).map(f => f.text)].join(' ');
  const norm = t => t.replace(/[,\s]/g, '');
  const have = new Set((src.match(/\d[\d,]*(?:\.\d+)?/g) || []).map(norm));
  const out = [];
  for (const m of ((story.draft && story.draft.script) || '').match(/\d[\d,]*(?:\.\d+)?/g) || []) {
    const v = norm(m); if (!have.has(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

// ---------- 활동 기록 ----------
const pad = n => String(n).padStart(2, '0');
const monthOf = t => { const d = new Date(t + 9 * 36e5); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`; };
const dayOf = t => { const d = new Date(t + 9 * 36e5); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };

// 같은 이야기에서 voice·photo·consent·confirm은 1건만 (말씀 시간·사진 장수는 누적), fix는 1번마다 1건
function logAct(org, elder, story, type, extra = {}, now = Date.now()) {
  org.storyActs = org.storyActs || [];
  const once = type !== 'fix';
  let a = once && org.storyActs.find(x => x.storyId === story.id && x.type === type);
  if (a) {
    if (extra.min) a.min = Math.round(((a.min || 0) + extra.min) * 10) / 10;
    if (extra.count) a.count = (a.count || 0) + extra.count;
    if (extra.note) a.note = extra.note;
    return { act: a, added: false };
  }
  a = { id: 'sa' + now.toString(36) + Math.random().toString(36).slice(2, 6), at: now, elderId: elder.id, name: elder.name, storyId: story.id, storyN: story.n, type, ...(extra.min ? { min: Math.round(extra.min * 10) / 10 } : {}), ...(extra.count ? { count: extra.count } : {}), ...(extra.note ? { note: extra.note } : {}) };
  org.storyActs.push(a);
  if (org.storyActs.length > 50000) org.storyActs.splice(0, org.storyActs.length - 50000);
  return { act: a, added: true };
}

function cleanRates(input) {
  const out = {}, errors = [];
  for (const t of ACT_TYPES) {
    const v = input ? input[t.id] : undefined;
    if (v === undefined || v === null || v === '') { out[t.id] = null; continue; }
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 1000000) { errors.push(`${t.name}: 0~1,000,000 사이 정수(원)`); continue; }
    out[t.id] = n;
  }
  return { rates: out, errors };
}

// 월별 어르신별 활동 합계. 쓰인 활동 종류에 단가가 하나라도 없으면 금액은 null (단가 미정)
function monthReport(org, month) {
  const rates = org.storyRates || {};
  const acts = (org.storyActs || []).filter(a => monthOf(a.at) === month).sort((a, b) => a.at - b.at);
  const by = {};
  for (const e of org.elders || []) by[e.id] = { elderId: e.id, name: e.name, counts: {}, min: 0, photos: 0, stories: new Set() };
  for (const a of acts) {
    const x = by[a.elderId] || (by[a.elderId] = { elderId: a.elderId, name: a.name, counts: {}, min: 0, photos: 0, stories: new Set() });
    x.counts[a.type] = (x.counts[a.type] || 0) + 1;
    if (a.type === 'voice') x.min += a.min || 0;
    if (a.type === 'photo') x.photos += a.count || 0;
    x.stories.add(a.storyId);
  }
  const people = Object.values(by).map(x => {
    const used = Object.keys(x.counts), missing = used.filter(t => !Number.isInteger(rates[t]));
    const amount = used.length && !missing.length ? used.reduce((s, t) => s + x.counts[t] * rates[t], 0) : used.length ? null : 0;
    return { elderId: x.elderId, name: x.name, counts: x.counts, min: Math.round(x.min * 10) / 10, photos: x.photos, stories: x.stories.size, amount, missingRates: missing.map(t => ACT_NAME[t]) };
  });
  return { month, rates, people, acts };
}

function csv(org, month) {
  const q = v => { const t = String(v == null ? '' : v); return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? "'" : '') + t.replace(/"/g, '""')}"` : t; };
  const rep = monthReport(org, month), rates = rep.rates;
  const head = ['날짜', '어르신', '이야기 번호', '활동', '말씀 시간(분)', '사진 장수', '단가(원)', '메모'];
  const rows = rep.acts.map(a => [dayOf(a.at), a.name, a.storyN, ACT_NAME[a.type] || a.type, a.type === 'voice' ? a.min || '' : '', a.type === 'photo' ? a.count || '' : '', Number.isInteger(rates[a.type]) ? rates[a.type] : '단가 미정', a.note || '']);
  const sum = rep.people.filter(p => p.stories).map(p => ['합계', p.name, `${p.stories}편`, ACT_TYPES.filter(t => p.counts[t.id]).map(t => `${t.name} ${p.counts[t.id]}`).join(' / '), p.min || '', p.photos || '', p.amount == null ? '단가 미정' : p.amount, p.missingRates.length ? `단가 없음: ${p.missingRates.join(', ')}` : '']);
  return '﻿' + [head, ...rows, ...sum].map(r => r.map(q).join(',')).join('\r\n');
}

// 오늘의 질문: 기관이 정한 질문 목록(org.storyPrompts)이 있으면 그것, 없으면 기본 목록을 차례로
function nextPrompt(org, elder) {
  const list = (org.storyPrompts && org.storyPrompts.length ? org.storyPrompts : DEFAULT_PROMPTS);
  const q = list[(elder.qn || 0) % list.length]; elder.qn = (elder.qn || 0) + 1;
  return q;
}
function parsePrompts(text) {
  return String(text || '').split('\n').map(s => s.trim()).filter(Boolean).map(s => s.slice(0, 120)).slice(0, 50);
}

module.exports = { ACT_TYPES, ACT_NAME, STATUS_NAME, OPEN, MAX_PHOTOS, MAX_AUDIO, MAX_FIXES, MIN_VOICE_SEC, DEFAULT_PROMPTS, ROLE, draftInput, parseDraft, newFacts, logAct, cleanRates, monthReport, csv, nextPrompt, parsePrompts, monthOf, dayOf };
