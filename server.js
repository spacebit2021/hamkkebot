// 함께봇 서버 — 기업별 계정 + Claude 전문가 봇 + 텔레그램 중계 + 사람 전문가 + 상담 토큰
// Node.js 18 이상. 처음 한 번 `npm ci` 후 `node server.js` 로 실행합니다 (PPT용 pptxgenjs·jszip).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- .env 읽기 ----------
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (_) { /* .env 없음 */ }

const PORT = +process.env.PORT || 3000;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const ANTHROPIC_BASE_URL = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
// AI 생성은 어댑터(llm.js)를 거침 — LLM_PROVIDER=openai 로 로컬 추론 서버 전환. 웹 검색(VC 찾기)만 Anthropic API 직접 호출
const { AsyncLocalStorage } = require('async_hooks');
const ACT = new AsyncLocalStorage(); // 지금 AI를 부른 기업·구성원·봇 (사용량 기록용)
const LLM = require('./llm').create(process.env, { onUsage: u => recordUsage(u) });
const AI_READY = LLM.ready();
// 웹 검색: SEARCH_ENGINE을 정하면 브릿지(서버가 검색 → AI 생성이 결과로 답함, 로컬 LLM 가능), 비우면 Claude API web_search
const SEARCH = require('./search').create();
const SEARCH_READY = SEARCH.enabled ? SEARCH.ready() : !!ANTHROPIC_API_KEY;
// 음성 받아쓰기(어르신 이야기 봇) — STT_PROVIDER를 비우면 끔 (담당자가 웹에서 글로 옮김)
const STT = require('./stt').create(process.env, { onUsage: u => recordUsage(u) });
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const PUBLIC_URL = process.env.PUBLIC_URL || '';
const CHARGE_PORTAL_URL = (process.env.CHARGE_PORTAL_URL || '').replace(/\/$/, ''); // 원격 충전·환전 페이지 주소
const CHAIN = require('./chain');
const ATT = require('./attend');
// 실제 접속 IP: 기본은 소켓 주소. 리버스 프록시 뒤면 TRUST_PROXY=프록시 수(보통 1) → 프록시가 덧붙인 X-Forwarded-For 뒤쪽 값 (맨 앞 값은 사용자가 꾸밀 수 있어 믿지 않음)
const TRUST_PROXY = Math.max(0, Math.min(5, +process.env.TRUST_PROXY || 0));
const clientIp = req => { const sock = ATT.normIp(req.socket.remoteAddress); if (!TRUST_PROXY) return sock; const xs = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean); return ATT.normIp(xs[xs.length - TRUST_PROXY] || sock); };
const SESSION_DAYS = 14;
const BOTS = require('./bots');
const DOC = require('./doc');
const DECK = require('./deck');
const SCHED = require('./sched');
const TODO = require('./todo');
const SEC = require('./security');
const MARKET = require('./market');
const STORY = require('./story');
const VIDEO = require('./video');
const YT = require('./youtube').create(process.env);
const SCENE = require('./scene');
const SCENES = SCENE.create(process.env, { onUsage: u => recordUsage(u) });
// 기본 봇 + 기업이 직접 만든 봇(S.customBots). 직접 만든 봇은 승인된 정의(def)가 있을 때만 쓸 수 있음
const BUILTIN_ROLE = kind => (BOTS.find(b => b.kind === kind) || {}).role || '';
const COMMON_RULES = `\n\n[함께봇 공통 규칙]\n- 기업 정보와 대화에 있는 사실만 쓰세요. 수치·인증·수상·후기·연락처를 지어내지 말고, 모르면 [확인 필요]로 남기세요.\n- 한국어로 답하세요.`;
function customBotObj(c) {
  const d = c.def; if (!d) return null;
  const role = d.role + COMMON_RULES + (d.kind !== 'chat' ? `\n\n[이 종류 봇의 기본 규칙]\n${BUILTIN_ROLE(d.kind)}` : '');
  return { id: c.id, name: d.name, short: d.short, color: d.color, tag: d.tag, desc: d.desc, hello: d.hello, quick: d.quick, kind: d.kind === 'chat' ? undefined : d.kind, ppt: d.ppt, role, custom: true, ownerOrgId: c.orgId, pricing: c.pricing || {}, board: d.board || null };
}
const botById = id => BOTS.find(b => b.id === id && !b.soon) || (S.customBots && (c => c ? customBotObj(c) : null)(S.customBots.find(x => x.id === id)));
// 이 기업이 쓸 수 있는 봇인지: 기본 봇, 우리 기업이 만든(승인된) 봇, 관리자가 공개한 봇
const canUseBot = (org, id) => { if (BOTS.some(b => b.id === id && !b.soon)) return true; const c = (S.customBots || []).find(x => x.id === id); return !!(c && c.def && !c.discarded && (c.orgId === org.id || c.publicStatus === 'public')); };

// ---------- 저장소 (data.json) ----------
// orgs:    기업 [{id,name,mission,product,target,tone,wallet}]
// users:   기업 계정 [{id,orgId,loginId,name,salt,hash}]
// rooms:   채팅방 [{id,orgId,name,bots,humans,msgs,tgChatId,tgTitle,linkCode}]
// experts: 사람 전문가 (모든 기업이 함께 씀) [{id,name,field,desc,color,regCode,tgChatId,balance}]
// ledger:  토큰 거래 기록, sessions: 로그인 세션, dmMap: 전문가 답장 라우팅
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
let S;
try { S = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (_) {}
S = S || {};
// 기업 지식 보존: 대화·사용 내역 영구 기록 + 전체 백업 (kb.js)
const KBM = require('./kb');
const KB = KBM.create({
  archiveDir: process.env.ARCHIVE_DIR || DATA_FILE.replace(/\.json$/i, '') + '-archive',
  backupDir: process.env.BACKUP_DIR || DATA_FILE.replace(/\.json$/i, '') + '-backups',
  keepDaily: +process.env.BACKUP_KEEP_DAILY || 14,
  keepMonthly: process.env.BACKUP_KEEP_MONTHLY === undefined || process.env.BACKUP_KEEP_MONTHLY === '' ? 12 : +process.env.BACKUP_KEEP_MONTHLY,
  hook: process.env.BACKUP_HOOK || '',
});
const BACKUP_HOUR = process.env.BACKUP_HOUR === undefined || process.env.BACKUP_HOUR === '' ? 3 : Math.max(0, Math.min(23, +process.env.BACKUP_HOUR || 0));
// 계정 역할: 'owner'(기업 대표) | 'member'. 대표가 없는 기업은 가장 먼저 만든 계정을 대표로
for (const o of S.orgs || []) { const us = (S.users || []).filter(u => u.orgId === o.id); if (us.length && !us.some(u => u.role === 'owner')) us[0].role = 'owner'; }
for (const u of S.users || []) if (!u.role) u.role = 'member';
if (!S.usage) S.usage = [];     // 최근 AI 사용 내역 (화면용, 전체는 archive/usage-*.jsonl)
if (!S.backups) S.backups = []; // 백업 실행 기록
if (S.rooms && !S.orgs) {
  // 이전 버전(기업 하나) 데이터를 첫 기업으로 옮김. 계정은 관리자 페이지에서 만들어야 함.
  const o = S.org || {};
  S.orgs = [{ id: 'o1', name: o.name || '기존 기업', mission: o.mission || '', product: o.product || '', target: o.target || '', tone: o.tone || '', wallet: (S.wallet && S.wallet.balance) || 0 }];
  for (const r of S.rooms) r.orgId = 'o1';
  for (const l of S.ledger || []) l.orgId = 'o1';
  delete S.org; delete S.wallet;
  console.log('이전 데이터를 "' + S.orgs[0].name + '" 기업으로 옮겼어요. 관리자 페이지에서 이 기업의 계정을 만들어 주세요.');
}
for (const k of ['orgs', 'users', 'rooms', 'experts', 'ledger']) if (!Array.isArray(S[k])) S[k] = [];
if (!S.sessions) S.sessions = {};
if (!S.dmMap) S.dmMap = {};
if (!S.expertLogins) S.expertLogins = {}; // 전문가 웹 로그인용 1회용 코드
if (!S.expertGroups) S.expertGroups = {};
if (!S.botCosts) S.botCosts = {};
if (!S.posts) S.posts = [];
if (!S.talents) S.talents = [];
if (!S.secSites) S.secSites = {}; // 보안 봇 사이트 {orgId:[{site,token,verified,verifiedAt,how,hour,lastAuto,manual:{day,n},last:{ids,grade,score,at},addedBy}]}
if (!S.bposts) S.bposts = [];    // 봇 게시판 글 [{id,botId,orgId,by,at,status:'open'|'awaiting'|'closed',values,consentToken,actions:[{orgId,at,amount,fee}],hidden}]  // 인재 추천 [{id,orgId,by,at,status:'draft'|'open'|'closed',profile,private:{name,contact},consentBy,picks:[{orgId,at,amount}],hidden}]
if (S.qseq == null) S.qseq = 0;  // 질문 버튼 번호 (텔레그램 /answer 번호)     // 게시판 [{id,board:'qna'|'rec',orgId,by,at,title,body,secret,botId,rating,kind,likes:[orgId],replies:[],hidden,pinned}]
if (!S.claims) S.claims = [];   // 원작 기업의 복사 신고 [{id,at,orgId,origBotId,targetBotId,targetText,want,reason,status,note,decidedAt}]
if (!S.customBots) S.customBots = [];   // 봇 마켓: 기업이 직접 만든 봇           // 관리자가 바꾼 봇별 요청당 토큰 {botId: n}
// 요청당 토큰: 관리자 설정 > bots.js 기본값. 'summary'는 함께봇 문서 정리
const COST_ITEMS = () => [...BOTS.filter(b => !b.soon).flatMap(b => [{ id: b.id, name: b.name, def: b.cost || 0 }, ...(b.extraCosts || [])]), { id: 'summary', name: '함께봇 문서 정리', def: 1 }, { id: 'custom', name: '직접 만든 봇 (글 답변)', def: 1 }, { id: 'custom_ppt', name: '직접 만든 봇 PPT', def: 3 }, { id: 'royalty', name: '복사한 봇의 원작 기업 몫 (원작이 요청당 가격을 안 정했을 때, 요청당)', def: 1 }];
const PPT_RE = /ppt|피피티|파워\s*포인트|발표\s*자료|슬라이드|프레젠테이션|소개\s*자료|덱/i;
const costOf = id => { const v = S.botCosts[id]; if (Number.isInteger(v)) return v; const it = COST_ITEMS().find(x => x.id === id); return it ? it.def : 0; };
// 토큰 미리 잡기 → 성공하면 기록, 실패하면 돌려줌 (동시에 여러 요청이 와도 잔액을 넘지 않게)
// ---------- 기간제 무제한 토큰 (관리자 전용, 기업에는 보이지 않음) ----------
// org.unlimited = { until, refillTo, grantedAt, memo, refills, total }
// 기간 안에는 잔액이 모자라거나 0이 되면 refillTo만큼 다시 채운다. 기업 화면에는 평소처럼 잔액만 보이고,
// 채운 기록은 관리자 거래 기록에만 '무제한 자동 충전'으로 남는다.
const unlimitedActive = org => !!(org && org.unlimited && org.unlimited.until > Date.now());
function ensureFunds(org, need = 1) {
  if (!unlimitedActive(org) || (org.wallet >= need && org.wallet > 0)) return false;
  const u = org.unlimited, target = Math.max(u.refillTo, need), add = target - org.wallet;
  if (add <= 0) return false;
  ledger.mintNow(org.id, add, 'refill', '무제한(기간제) 자동 충전'); u.refills = (u.refills || 0) + 1; u.total = (u.total || 0) + add;
  S.ledger.push({ id: newId('t'), at: Date.now(), orgId: org.id, orgName: org.name, type: 'refill', amount: add, memo: '무제한(기간제) 자동 충전', walletAfter: org.wallet });
  save(); emit('room', {}, org.id);
  return true;
}
const afterSpend = org => { if (org.wallet <= 0) ensureFunds(org, 1); }; // 다 쓰면 다시 채움
// 쓰는 토큰은 먼저 운영 기관 지갑으로 옮겨 두고(보관), 실패하면 돌려주고, 나눌 몫은 거기서 받는 쪽으로 보냄
function reserveTokens(org, n) { if (n <= 0) return true; ensureFunds(org, n); if (org.wallet < n) return false; ledger.transfer(org.id, 'platform', n, 'reserve'); save(); return true; }
function refundTokens(org, n) { if (n > 0) { fromPlatform(org.id, n, 'refund'); save(); emit('room', {}, org.id); } }
// 봇 사용료가 확정되면 운영 기관이 출금(환전)할 수 있는 몫에 더함 — 실제 Claude API 요금을 운영 기관이 내므로.
// 무제한(기간제) 토큰으로 쓴 사용료는 운영 기관이 공짜로 준 토큰이라 빼 둠 (그만큼 다른 기업이 충전한 돈이 빠져나가지 않게)
function chargeRecord(org, n, info) { if (n > 0) { if (!unlimitedActive(org) && S.platform) S.platform.exchangeable = (S.platform.exchangeable || 0) + n; record(org, { type: 'bot', amount: n, ...info }); usageCharge(org, n, info); afterSpend(org); } }   // 전문가 팀방(텔레그램 그룹) {chatId: {title, members:[expertId], roomId, list:[roomId]}}
for (const e of S.experts) {
  if (typeof e.balance !== 'number') e.balance = 0;
  if (e.rate === undefined) e.rate = null;        // 시간당 토큰 (전문가가 직접 정함)
  if (e.available === undefined) e.available = true;
  for (const k of ['career', 'hours']) if (e[k] === undefined) e[k] = '';
}
const RATE_MAX = 1000;
// 상담 시간 × 시간당 단가 → 토큰 (올림, 최소 1개)
const suggestTokens = (minutes, rate) => rate ? Math.max(1, Math.ceil(rate * minutes / 60)) : null;

let saveTimer = null;
// 저장: 임시 파일에 쓰고 이름을 바꿔, 쓰는 도중 서버가 멈춰도 data.json이 반쯤 쓰인 채로 남지 않게 함
function flushSave() { clearTimeout(saveTimer); saveTimer = null; try { KBM.writeAtomic(DATA_FILE, JSON.stringify(S, null, 1)); } catch (e) { console.error('저장 실패', e.message); } }
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 300); };
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { if (saveTimer) flushSave(); process.exit(0); });
const newId = p => p + crypto.randomBytes(5).toString('hex');
const code6 = () => crypto.randomBytes(3).toString('hex').toUpperCase();
const str = (v, n) => ('' + (v == null ? '' : v)).trim().slice(0, n);
const orgById = id => S.orgs.find(o => o.id === id);
const userById = id => S.users.find(u => u.id === id);
const isOwner = u => !!u && u.role === 'owner';
const roomById = id => S.rooms.find(r => r.id === id);
const roomByChat = chatId => S.rooms.find(r => r.tgChatId === chatId);
const expertById = id => S.experts.find(e => e.id === id);
const expertByChat = chatId => S.experts.find(e => e.tgChatId === chatId);
const roomsOfExpert = ex => S.rooms.filter(r => (r.humans || []).includes(ex.id));
const toAmount = v => { const n = Number(v); return Number.isInteger(n) && n > 0 && n <= 1e7 ? n : null; };
const COLORS = ['#3a86ff', '#ef476f', '#06a77d', '#8338ec', '#fb8500', '#118ab2'];

// ---------- 비밀번호·세션 ----------
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
function setPw(u, pw) { u.salt = crypto.randomBytes(16).toString('hex'); u.hash = hashPw(pw, u.salt); }
function checkPw(u, pw) { const h = Buffer.from(hashPw(pw, u.salt), 'hex'); return crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex')); }
const pwError = pw => (typeof pw !== 'string' || pw.length < 8 || pw.length > 100) ? '비밀번호는 8자 이상으로 정해 주세요' : null;
const idError = id => /^[a-z0-9._-]{3,30}$/.test(id) ? null : '아이디는 영문 소문자·숫자·.-_ 3~30자로 정해 주세요';
function newSession(data) {
  const token = crypto.randomBytes(24).toString('hex');
  S.sessions[token] = { ...data, exp: Date.now() + SESSION_DAYS * 864e5 }; save();
  return token;
}
function getSession(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)hb_sid=([a-f0-9]+)/);
  const s = m && S.sessions[m[1]];
  if (!s) return null;
  if (s.exp < Date.now()) { delete S.sessions[m[1]]; save(); return null; }
  if (s.kind === 'user' && !userById(s.userId)) return null;
  if (s.kind === 'expert' && !expertById(s.expertId)) return null;
  return { ...s, token: m[1] };
}
const cookie = (token, maxAge) => `hb_sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${COOKIE_SECURE ? '; Secure' : ''}`;
// 로그인 실패 제한: IP당 10분에 10번
const fails = new Map();
function tooMany(ip) { const f = fails.get(ip); return f && f.n >= 10 && Date.now() - f.t < 6e5; }
function failed(ip) { const f = fails.get(ip); if (!f || Date.now() - f.t > 6e5) fails.set(ip, { n: 1, t: Date.now() }); else f.n++; }

// ---------- 실시간 알림 (SSE) ----------
// 각 연결은 자기 기업(orgId)의 소식만 받음. 관리자는 전부 받음.
const clients = new Map();
function emit(type, data, orgId) {
  const s = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const [res, c] of clients) if (c.admin || orgId === '*' || c.orgId === orgId) res.write(s);
}

function addMsg(room, m, opt = {}) {
  m.id = newId('m'); m.at = Date.now();
  room.msgs.push(m);
  KB.append(room.orgId, 'msgs', { ...m, roomId: room.id, roomName: room.name }); // 화면은 최근 500개만, 기록은 전부 보관
  if (room.msgs.length > 500) room.msgs.splice(0, room.msgs.length - 500);
  save(); emit('room', { roomId: room.id }, room.orgId);
  // 전문가 팀방이 붙어 있으면 방의 새 메시지를 팀방에도 보여 줌 (팀방에서 보낸 것은 제외)
  if (room.xg && !opt.fromTeam) tgSend(room.xg, `${msgLabel(m)}\n${m.text}`);
  return m;
}
function msgLabel(m) {
  if (m.from === 'me') return '[기업 · 웹앱]';
  if (m.from === 'tg') return `[기업 · ${m.name}]`;
  if (m.from === 'hx') return `[${m.name} 전문가]`;
  if (m.from === 'sys') return '[알림]';
  return `[${(BOTS.find(b => b.id === m.from) || {}).name || '봇'}]`;
}
// 방의 대화를 전문가들에게 1:1로 전달. 이 방에 붙은 팀방의 멤버는 팀방에서 보므로 건너뜀
function forwardToExperts(room, text) {
  const g = room.xg && S.expertGroups[room.xg];
  for (const id of room.humans || []) {
    if (g && g.members.includes(id)) continue;
    const ex = expertById(id); if (ex) dmExpert(ex, room, text);
  }
}
function record(org, entry) {
  // 환전할 수 있는 토큰(번 토큰)은 지갑보다 많을 수 없음: 쓸 때는 번 토큰이 아닌 것(충전·지급받은 것)부터 쓰는 셈
  if ((org.exchangeable || 0) > Math.max(0, org.wallet)) org.exchangeable = Math.max(0, org.wallet);
  const e = { id: newId('t'), at: Date.now(), orgId: org.id, orgName: org.name, ...entry, walletAfter: org.wallet };
  S.ledger.push(e); save(); emit('room', {}, org.id);
  return e;
}

// ---------- 운영 기관 몫: 모든 소득(봇 이용 몫·원작 몫·이용권·인재 추천 보상·전문가 상담비)의 10% ----------
const feeRate = () => S.feeRate == null ? 0.1 : S.feeRate;
const feePct = () => Math.round(feeRate() * 100);
// 1토큰 미만은 받는 쪽마다 모아 두었다가 1토큰이 되면 뗌 (작은 금액도 정확히 10%가 되게)
function takeFee(key, amount) {
  S.feeCarry = S.feeCarry || {};
  const c = (S.feeCarry[key] || 0) + amount * feeRate();
  const fee = Math.min(amount, Math.floor(c + 1e-9)); S.feeCarry[key] = c - fee;
  S.platformFees = (S.platformFees || 0) + fee;
  if (S.platform) S.platform.exchangeable = (S.platform.exchangeable || 0) + fee; // 운영 기관이 환전할 수 있는 것은 이 몫
  return { fee, net: amount - fee };
}
// 기업이 소득을 받음: 지갑에는 운영 기관 몫을 뺀 만큼, 거래 기록에 받은 것과 운영 기관 몫을 따로
function creditOrg(org, amount, entry) {
  const { fee, net } = takeFee('o:' + org.id, amount);
  fromPlatform(org.id, net, entry.type); org.exchangeable = (org.exchangeable || 0) + net; // 다른 기업에게서 번 토큰만 환전 가능 (운영 기관 몫은 운영 기관 지갑에 남음)
  record(org, { ...entry, amount: net, gross: amount, fee });
  if (fee) record(org, { type: 'fee', amount: fee, source: entry.type, gross: amount, botName: entry.botName, talentTitle: entry.talentTitle });
  return { fee, net };
}

// ---------- 기업 정보 문서 (버전 관리) ----------
// org.doc = { seq, current, versions: [{ id, n, at, by:{kind,name,id}, note, status:'approved'|'pending'|'rejected', html, basedOn }] }
function ensureDoc(org) {
  if (!org.doc) {
    org.doc = { seq: 0, current: null, versions: [] };
    addVersion(org, { html: DOC.defaultDoc(org), by: { kind: 'system', name: '함께봇' }, note: '기업 기본 정보로 처음 만든 문서', status: 'approved' }, true);
  }
  return org.doc;
}
const docCurrent = org => { const d = ensureDoc(org); return d.versions.find(v => v.id === d.current); };
const docVersion = (org, id) => ensureDoc(org).versions.find(v => v.id === id);
function addVersion(org, { html, by, note, status, basedOn }, quiet) {
  const d = org.doc;
  const v = { id: newId('v'), n: ++d.seq, at: Date.now(), by, note: str(note, 200), status, html: DOC.sanitizeHtml(html), basedOn: basedOn || d.current || null };
  d.versions.push(v);
  if (status === 'approved') d.current = v.id;
  // 오래된 기록 정리: 승인본 50개, 거절본 20개까지 보관 (현재본·대기 중인 제안은 항상 보관)
  const keep = (st, n) => { const xs = d.versions.filter(x => x.status === st && x.id !== d.current); for (const x of xs.slice(0, Math.max(0, xs.length - n))) d.versions.splice(d.versions.indexOf(x), 1); };
  keep('approved', 50); keep('rejected', 20);
  save(); if (!quiet) emit('doc', { orgId: org.id }, org.id);
  return v;
}
const docMeta = v => ({ id: v.id, n: v.n, at: v.at, by: v.by, note: v.note, status: v.status, basedOn: v.basedOn, size: v.html.length });
const docFileName = (org, v) => `${(org.name || '기업').replace(/[\\/:*?"<>|\s]+/g, '_')}_정보_v${v.n}.html`;
const byLabel = by => by.kind === 'expert' ? `${by.name} 전문가` : by.kind === 'org' ? `${by.name} (기업)` : by.name;

// 함께봇이 기업의 모든 채팅방 대화를 읽고 문서 수정안을 만듦 (기업 승인 전까지 반영 안 됨)
async function generateDocProposal(org, user) {
  const cur = docCurrent(org);
  const rooms = S.rooms.filter(r => r.orgId === org.id);
  const lines = rooms.flatMap(r => r.msgs.filter(m => m.from !== 'sys').map(m => ({ at: m.at, t: `[${r.name}] ${m.from === 'me' ? '기업(웹)' : m.from === 'tg' ? m.name + '(텔레그램)' : m.from === 'hx' ? m.name + '(사람 전문가)' : (BOTS.find(b => b.id === m.from) || {}).name || '봇'}: ${m.text.slice(0, 600)}` })))
    .sort((a, b) => a.at - b.at).slice(-80).map(x => x.t);
  if (!lines.length) return { error: '정리할 대화가 아직 없어요.' };
  let html, note;
  if (AI_READY) {
    const system = `당신은 한국 사회적기업의 '기업 정보 문서'를 관리하는 함께봇입니다. 현재 문서와 최근 대화를 읽고 문서 전체를 갱신한 HTML 조각을 만드세요.
규칙:
- 대화나 현재 문서에 실제로 나온 사실만 적으세요. 추측·과장·지어낸 수치/인증/수상은 금지. 모르는 것은 <mark>[확인 필요: 무엇]</mark>으로 표시.
- 현재 문서의 내용은 대화가 반박하지 않는 한 유지하세요. 상충하면 새 내용으로 바꾸고 <mark>(변경: 이전 내용)</mark>을 붙이세요.
- 구성: <h1>기업명</h1>, <h2>기업 개요</h2>, <h2>소셜미션</h2>, <h2>제품·서비스</h2>, <h2>주요 고객</h2>, <h2>현재 과제·요청사항</h2>, <h2>상담에서 정해진 것</h2>(날짜·전문가 이름 포함), <h2>확인이 필요한 정보</h2>.
- 쓸 수 있는 태그: h1 h2 h3 p ul ol li b strong em mark table thead tbody tr th td blockquote br. 속성·스타일·스크립트 없이.
- HTML 조각만 출력하세요. 설명 문장이나 \`\`\` 코드 블록은 붙이지 마세요.`;
    const userMsg = `[기업 기본 정보]\n${orgText(org)}\n\n[현재 문서 v${cur.n} HTML]\n${cur.html.slice(0, 20000)}\n\n[최근 대화 (오래된 순)]\n${lines.join('\n')}`;
    const r = await callClaude(system, userMsg, 4000);
    if (r.error) return { error: r.error };
    html = r.text.replace(/^\s*\`\`\`(?:html)?\s*/i, '').replace(/\s*\`\`\`\s*$/, '');
    if (r.cut) return { error: '문서가 길어 정리가 중간에 끊겼어요. 대화를 나눠 정리하거나 직접 편집해 주세요.' };
    note = `최근 대화 ${lines.length}개를 함께봇이 정리한 수정안`;
  } else {
    // AI 키가 없으면: 현재 문서 끝에 최근 대화 기록을 붙인 안
    html = `${cur.html}<h2>최근 대화 기록 (정리 전)</h2><ul>${lines.slice(-30).map(l => `<li>${DOC.escapeHtml(l)}</li>`).join('')}</ul>`;
    note = 'AI 키가 없어 최근 대화 30개를 그대로 붙인 안';
  }
  if (!DOC.sanitizeHtml(html)) return { error: '정리 결과가 비어 있어요. 다시 시도해 주세요.' };
  return { version: addVersion(org, { html, by: { kind: 'bot', name: '함께봇', id: user.id }, note, status: 'pending', basedOn: cur.id }) };
}

// ---------- Claude ----------
function orgText(o) {
  if (!o || !o.mission && !o.product) return `기업명: ${(o && o.name) || '-'}\n그 밖의 기업 정보는 아직 입력되지 않음. 필요한 정보는 [확인 필요]로 표시하거나 짧게 질문하세요.`;
  return `기업명: ${o.name}\n소셜미션: ${o.mission || '-'}\n주요 제품·서비스: ${o.product || '-'}\n주요 고객: ${o.target || '-'}\n원하는 말투: ${o.tone || '-'}`;
}
// Claude 호출 공통. 실패하면 { error } 를 돌려줌
async function callClaude(system, user, maxTokens = 2500) { return LLM.generate(system, user, maxTokens); }
// 봇·전문가 질문에 넣을 기업 정보: 입력한 기본 정보 + 승인된 기업 정보 문서
function orgContext(org) {
  const cur = org && docCurrent(org);
  const docText = cur ? DOC.htmlToText(cur.html).slice(0, 6000) : '';
  return `${orgText(org)}${docText ? `\n\n[기업 정보 문서 v${cur.n} — 기업이 승인한 내용]\n${docText}` : ''}`;
}
async function askClaude(bot, room, text) {
  const hist = room.msgs.slice(-14, -1).map(m => {
    const who = m.from === 'me' ? '사용자(웹)' : m.from === 'tg' ? `${m.name}(텔레그램)` : m.from === 'hx' ? `${m.name}(사람 전문가)` : m.from === 'sys' ? null : (BOTS.find(b => b.id === m.from) || {}).name;
    return who ? `${who}: ${m.text.slice(0, 1500)}` : null;
  }).filter(Boolean).join('\n\n');
  const system = `${bot.role}\n\n[우리 기업]\n${orgContext(orgById(room.orgId))}\n\n한국어로 답하세요. 서식은 굵게(**)와 줄바꿈만 쓰세요.`;
  const user = `[이 채팅방의 최근 대화]\n${hist || '(없음)'}\n\n[이번 요청]\n${text}`;
  const r = await callClaude(system, user);
  if (r.error) return { error: r.error };
  return { text: r.text + (r.cut ? '\n\n(답변이 길어 중간에 끊겼어요. "이어서"라고 보내 주세요.)' : '') };
}
// 다른 기업이 만든 봇의 몫을 만든 기업에 보냄 (토큰은 이미 이용 기업 잔액에서 잡아 둔 상태)
// to가 있으면 복사한 봇: 몫은 원작 기업(to.orgId)으로 감
function payShare(fromOrg, c, amount, type, room, to = null) {
  const owner = orgById(to ? to.orgId : c.orgId); if (!owner || amount <= 0) return;
  const name = c.def ? c.def.name : '봇', extra = to ? { originName: to.name || '' } : {};
  record(fromOrg, { type, amount, botId: c.id, botName: name, toOrgName: owner.name, roomId: room && room.id, roomName: room && room.name, ...extra });
  afterSpend(fromOrg);
  const { fee, net } = creditOrg(owner, amount, { type: type + '_in', botId: c.id, botName: name, fromOrgName: fromOrg.name, ...extra });
  const st = to ? to.rec : c;
  if (st) { st.stats = st.stats || { uses: 0, earned: 0, byOrg: {} }; st.stats.earned += net; }
  save();
  return { fee, net, ownerId: owner.id };
}
// ---------- 무단 복사 찾기 · 원작 기업에 몫 보내기 ----------
// 기본 봇·공통 규칙·Claude 안내문에 있는 글은 누구나 쓸 수 있으므로 비교에서 뺌
let COPY_IGNORE = null;
const copyIgnore = () => COPY_IGNORE || (COPY_IGNORE = MARKET.grams([...BOTS.map(b => b.role || ''), COMMON_RULES, MARKET.CLAUDE_PROMPT].join('\n')));
// 이 기업이 올린 역할 지시문이 다른 기업이 먼저 만든 봇을 복사한 것인지 (가장 많이 겹치는 원작, 복사의 복사는 맨 처음 원작으로)
function findOrigin(org, role, self) {
  if (self && self.noAutoOrigin) return null; // 운영 기관이 복사가 아니라고 확인한 봇
  const before = self && self.createdAt ? self.createdAt : Date.now();
  // 겹치는 봇 중 가장 먼저 만든 봇이 원작 (원작을 베낀 글이면 원작이 더 먼저라 원작이 고름)
  const cands = S.customBots.filter(c => c !== self && c.orgId !== org.id && c.createdAt < before).sort((x, y) => x.createdAt - y.createdAt);
  for (const c of cands) {
    if (c.derivedFrom && rootOf(c).orgId === org.id) continue; // 우리 것을 베낀 봇과 겹치는 것은 우리 글
    const roles = [...new Set([...(c.versions || []).map(v => v.def.role), c.def && c.def.role].filter(Boolean))];
    const score = Math.max(0, ...roles.map(r => MARKET.overlap(role, r, copyIgnore()).score));
    if (!score) continue;
    const root = rootOf(c), oorg = orgById(root.orgId); if (!oorg) continue; // 복사본과 겹치면 그 원작으로
    return { botId: root.id, orgId: root.orgId, name: root.def ? root.def.name : '', orgName: oorg.name, score };
  }
  return null;
}
// 원작 연결 (운영 기관 결정)
function linkOrigin(c, root, why) {
  c.derivedFrom = { botId: root.id, orgId: root.orgId, name: root.def ? root.def.name : '', score: null, manual: true, at: Date.now() };
  c.noAutoOrigin = true;
  const roy = royaltyOf(originOf(c)), room = S.rooms.find(r => r.orgId === c.orgId), oroom = S.rooms.find(r => r.orgId === root.orgId);
  if (room) addMsg(room, { from: 'sys', text: `운영 기관이 "${c.def ? c.def.name : '봇'}"을(를) ${(orgById(root.orgId) || {}).name}의 봇을 복사한 것으로 확인했어요${why ? ` (${why})` : ''}. 이 봇을 쓸 때마다 요청당 ${roy}토큰이 원작 기업에 가요.` });
  if (oroom) addMsg(oroom, { from: 'sys', text: `운영 기관이 ${(orgById(c.orgId) || {}).name}의 "${c.def ? c.def.name : '봇'}"을(를) 우리 "${root.def ? root.def.name : '봇'}"의 복사로 연결했어요. 쓰일 때마다 요청당 ${roy}토큰을 받아요.` });
}
// 폐기: 목록·채팅방·공개에서 빼고 다시 쓰거나 고칠 수 없게 (기록은 남김)
function discardBot(c, reason, origin) {
  c.discarded = { at: Date.now(), reason, originBotId: origin ? origin.id : null };
  refundPasses(c, '운영 기관이 폐기');
  c.publicStatus = null; c.pending = null;
  for (const r of S.rooms) if (r.bots.includes(c.id)) { r.bots = r.bots.filter(x => x !== c.id); if (r.orgId !== c.orgId) addMsg(r, { from: 'sys', text: `"${c.def ? c.def.name : '봇'}"이(가) 운영 기관 결정으로 폐기돼 이 방에서 빠졌어요.` }); }
  const room = S.rooms.find(r => r.orgId === c.orgId);
  if (room) addMsg(room, { from: 'sys', text: `운영 기관이 "${c.def ? c.def.name : '봇'}"을(를) 폐기했어요${origin ? ` (${(orgById(origin.orgId) || {}).name}의 봇을 복사한 것으로 확인)` : ''}: ${reason}. 이 봇은 더 쓸 수 없고 업데이트도 할 수 없어요.` });
  if (origin) { const oroom = S.rooms.find(r => r.orgId === origin.orgId); if (oroom) addMsg(oroom, { from: 'sys', text: `운영 기관이 ${(orgById(c.orgId) || {}).name}의 "${c.def ? c.def.name : '봇'}"을(를) 우리 "${origin.def ? origin.def.name : '봇'}"의 복사로 확인하고 폐기했어요.` }); }
}
// 이용권 자동 환불: 봇을 더 쓸 수 없게 되면(폐기·삭제·공개 중단) 남은 기간만큼 날짜 비율로 돌려줌
// 돌려주는 토큰은 이용권 대금을 받았던 기업 지갑에서 빼고, 모자라면 운영 기관이 채움
function refundPasses(c, why) {
  const now = Date.now(), name = c.def ? c.def.name : '봇', done = [];
  const log = c.passLog || [];
  for (const buyerId of Object.keys(c.passes || {})) {
    if (!(c.passes[buyerId] > now)) continue;
    const buyer = orgById(buyerId); if (!buyer) continue;
    let parts = log.filter(p => p.orgId === buyerId && p.until > now && !p.refunded);
    if (!parts.length) { // 기록이 생기기 전에 산 이용권: 지금 가격으로 계산
      const pr = c.pricing || {}, o = originOf(c);
      if (pr.passPrice && pr.passDays) parts = [{ orgId: buyerId, paidTo: o && o.orgId !== buyerId ? o.orgId : c.orgId, amount: pr.passPrice, start: c.passes[buyerId] - pr.passDays * 864e5, until: c.passes[buyerId], estimated: true }];
    }
    let total = 0, days = 0;
    for (const p of parts) {
      const len = p.until - p.start, left = p.until - Math.max(now, p.start);
      const amt = len > 0 ? Math.round(p.amount * Math.min(1, left / len)) : 0;
      p.refunded = { at: now, amount: amt };
      days += Math.ceil(left / 864e5);
      if (amt <= 0) continue;
      total += amt;
      // 받은 기업은 실제로 받았던 몫(운영 기관 몫 제외)만큼, 운영 기관은 떼었던 몫만큼 돌려줌
      const feePart = p.amount ? Math.round(amt * (p.fee || 0) / p.amount) : 0, netPart = amt - feePart;
      if (feePart) { S.platformFees = (S.platformFees || 0) - feePart; S.platform.exchangeable = Math.max(0, (S.platform.exchangeable || 0) - feePart); record(buyer, { type: 'fee_refund', amount: feePart, botId: c.id, botName: name, reason: why }); }
      const recv = orgById(p.paidTo), fromRecv = recv ? Math.max(0, Math.min(recv.wallet, netPart)) : 0;
      if (recv && fromRecv) { ledger.transfer(recv.id, buyer.id, fromRecv, 'pass_refund'); record(recv, { type: 'pass_refund_out', amount: fromRecv, botId: c.id, botName: name, toOrgName: buyer.name, reason: why }); afterSpend(recv); }
      if (netPart - fromRecv > 0) record(buyer, { type: 'pass_refund_platform', amount: netPart - fromRecv, botId: c.id, botName: name, fromOrgName: recv ? recv.name : '', reason: why });
      fromPlatform(buyer.id, amt - fromRecv, 'pass_refund'); // 운영 기관 몫 + 받은 기업이 모자란 만큼
      record(buyer, { type: 'pass_refund', amount: amt, botId: c.id, botName: name, fromOrgName: recv ? recv.name : '운영 기관', reason: why, ...(p.estimated ? { estimated: true } : {}) });
      if (recv && recv.id !== buyer.id) { const rr = S.rooms.find(r => r.orgId === recv.id); if (rr) addMsg(rr, { from: 'sys', text: `"${name}" 이용권 환불로 ${buyer.name}에 ${fromRecv}토큰을 돌려줬어요 (${why})${feePart ? ` (운영 기관 몫 ${feePart}토큰은 운영 기관이 돌려줌)` : ''}${netPart - fromRecv > 0 ? `. 잔액이 모자란 ${netPart - fromRecv}토큰은 운영 기관이 채웠어요` : ''}.` }); }
    }
    delete c.passes[buyerId];
    const br = S.rooms.find(r => r.orgId === buyer.id);
    if (br && total) addMsg(br, { from: 'sys', text: `"${name}" 봇을 더 쓸 수 없게 돼서 (${why}) 이용권 남은 ${days}일분 ${total}토큰을 자동으로 돌려받았어요.` });
    done.push({ orgId: buyer.id, amount: total });
  }
  if (done.length) save();
  return done;
}
// 관리자에게 보여 줄 겹침 비율 (복사 기준에 못 미쳐도 숫자로)
const rawOverlap = (a, b) => { if (!a || !b) return null; const o = MARKET.overlap(a.def.role, b.def.role, copyIgnore()); return Math.round(Math.max(o.cover, o.within) * 100); };
function rootOf(c) { let cur = c; for (let i = 0; i < 5 && cur.derivedFrom; i++) { const nx = S.customBots.find(x => x.id === cur.derivedFrom.botId); if (!nx) break; cur = nx; } return cur; }
const originOf = c => { if (!c.derivedFrom) return null; const rec = S.customBots.find(x => x.id === c.derivedFrom.botId); return { orgId: rec ? rec.orgId : c.derivedFrom.orgId, rec, name: rec && rec.def ? rec.def.name : c.derivedFrom.name }; };
const royaltyOf = o => { const pr = o.rec && o.rec.pricing; return pr && pr.perUse != null ? pr.perUse : costOf('royalty'); };
// 직접 만든 봇을 이 기업이 쓸 때 보낼 몫: 다른 기업 봇이면 만든 기업에, 복사한 봇이면 원작 기업에 (원작 요청당 가격, 없으면 관리자가 정한 기본 몫)
function shareFor(org, c) {
  const now = Date.now(), foreign = c.orgId !== org.id, pr = c.pricing || {}, pass = ((c.passes || {})[org.id] || 0) > now;
  let amount = 0, block = null;
  if (foreign && !pass) { if (pr.perUse == null && pr.passPrice != null) block = `${c.def.name}은(는) 기간 이용권으로만 쓸 수 있어요 (${pr.passDays}일 ${pr.passPrice}토큰). "전문가 초대" 목록에서 이용권을 사 주세요.`; else amount = pr.perUse || 0; }
  const o = originOf(c);
  if (o && orgById(o.orgId)) {
    if (o.orgId === org.id) return { amount: 0, block }; // 원작 기업은 자기 것을 쓰는 셈
    const origPass = o.rec && ((o.rec.passes || {})[org.id] || 0) > now;
    return { amount: Math.max(amount, pass || origPass ? 0 : royaltyOf(o)), type: 'royalty', origin: o, block };
  }
  return { amount, type: 'share', block };
}
// 봇 실행: 토큰을 먼저 잡고 → 답을 받으면 사용 기록, 실패하면 돌려줌
// 봇 실행 = 이 구성원의 AI 사용: 안에서 일어나는 모든 AI 호출·토큰 차감이 이 구성원·봇으로 기록됨
function runBot(room, botId, text, ctx = {}) {
  return ACT.run({ orgId: room.orgId, roomId: room.id, roomName: room.name, botId, member: memberOf(ctx) }, () => runBotInner(room, botId, text, ctx));
}
function memberOf(ctx = {}) {
  if (ctx.uid) { const u = userById(ctx.uid); return { k: 'u:' + ctx.uid, kind: 'web', name: u ? u.name : (ctx.author || '구성원') }; }
  if (ctx.tgUid) return { k: 't:' + ctx.tgUid, kind: 'telegram', name: ctx.author || '텔레그램 사용자' };
  if (ctx.auto) return { k: 'a:auto', kind: 'auto', name: '자동 실행' };
  return { k: 'r:room', kind: 'room', name: ctx.author || '기업방' };
}
async function runBotInner(room, botId, text, ctx = {}) {
  const bot = botById(botId);
  if (!bot) return;
  const org = orgById(room.orgId);
  if (bot.kind === 'attend') return attendFromRoom(room, org, bot, text, ctx); // AI·토큰을 쓰지 않음
  if (bot.kind === 'story') return storyFromRoom(room, org, bot, text, ctx); // 방에서는 현황 안내만 (대본 정리는 어르신 1:1 대화에서)
  if (!canUseBot(org, bot.id)) { addMsg(room, { from: 'sys', text: `${bot.name}은(는) 지금 쓸 수 없는 봇이에요 (공개가 중단됐거나 승인 전이에요).` }); return; }
  // 봇 종류·요청에 따라 실행할 일과 토큰 항목을 정함 (직접 만든 봇은 종류별 기본 항목을 따름)
  let costId = bot.custom ? (bot.kind === 'site' ? 'site' : 'custom') : bot.id, run;
  const isDeck = !!bot.ppt && PPT_RE.test(text);
  if (bot.kind === 'site') run = () => runSiteBot(bot, room, org, text);
  else if (bot.kind === 'sched') { const mode = schedMode(text); costId = mode === 'detail' ? 'sched_detail' : mode === 'ppt' ? 'sched_ppt' : 'sched'; run = () => runSchedBot(bot, room, org, text, mode, ctx); }
  else if (bot.kind === 'todo') { const mode = ctx.auto ? 'review' : todoMode(text); costId = mode === 'review' ? 'todo_review' : mode === 'detail' ? 'todo_detail' : mode === 'ppt' ? 'todo_ppt' : 'todo'; run = () => runSchedBot(bot, room, org, text, mode, ctx, 'todo'); }
  else if (bot.kind === 'talent') run = () => runTalentBot(bot, room, org, text, ctx);
  else if (bot.kind === 'assistant') run = () => runAssistant(bot, room, org, text);
  else if (bot.kind === 'security') { costId = ctx.site ? (ctx.deep ? 'security_deep' : 'security_scan') : 'free'; run = () => runSecurityBot(bot, room, org, text, ctx); } // 사이트 등록·인증·목록은 무료, 점검만 토큰
  else if (bot.kind === 'ir') { const mode = irMode(org, text); costId = mode === 'create' ? 'ir' : mode === 'vc' ? 'ir_vc' : 'ir_update'; run = () => runIrBot(bot, room, org, text, mode); }
  else if (isDeck) { costId = bot.custom ? 'custom_ppt' : `${bot.id}_ppt`; run = () => runDeckBot(bot, room, org, text); }
  else run = () => askClaude(bot, room, text);
  const cost = costOf(costId), costName = bot.custom ? bot.name : (COST_ITEMS().find(c => c.id === costId) || {}).name || bot.name;
  // 다른 기업이 만든 봇: 요청당 몫을 만든 기업에 보냄 (기간 이용권이 있으면 없음, 이용권 전용이면 이용권 필요)
  const cb = bot.custom ? S.customBots.find(x => x.id === bot.id) : null, sh = cb ? shareFor(org, cb) : { amount: 0 };
  if (sh.block) { addMsg(room, { from: 'sys', text: sh.block }); return; }
  const share = sh.amount, shareLabel = sh.type === 'royalty' ? '원작 기업 몫' : '만든 기업 몫';
  const say = (t, extra = {}) => { addMsg(room, { from: bot.id, text: t, ...extra }); if (room.tgChatId) tgSend(room.tgChatId, `[${bot.name}]\n${extra.tgText || t}`); };
  if (!AI_READY) return say('서버에 AI 연결이 설정되지 않아 답할 수 없어요. 관리자에게 알려 주세요.');
  if (!reserveTokens(org, cost + share)) {
    addMsg(room, { from: 'sys', text: `${costName}은(는) 요청당 ${cost + share}토큰을 써요${share ? ` (${shareLabel} ${share} 포함)` : ''}. 지금 잔액(${org.wallet}토큰)이 부족해서 요청하지 않았어요. 관리자에게 충전을 요청해 주세요.` });
    if (room.tgChatId) tgSend(room.tgChatId, `${bot.name}: 토큰 잔액이 부족해요 (필요 ${cost + share}, 잔액 ${org.wallet}).`);
    return;
  }
  if (!ctx.silent) { emit('typing', { roomId: room.id, botId }, room.orgId); if (room.tgChatId) tg('sendChatAction', { chat_id: room.tgChatId, action: 'typing' }); }
  const r = await run();
  if (r.silent) return refundTokens(org, cost + share); // 일정 이야기가 아니었음: 조용히 넘어감
  if (r.error) { refundTokens(org, cost + share); return say(`${r.error}${cost + share ? ' (토큰은 쓰지 않았어요)' : ''}`); }
  if (r.free) { org.botUse = org.botUse || {}; org.botUse[bot.id] = (org.botUse[bot.id] || 0) + 1; refundTokens(org, cost + share); return say(r.text, { ...(r.sched ? { sched: r.sched } : {}), ...(r.todo ? { todo: r.todo } : {}) }); } // 질문·링크 안내는 무료
  chargeRecord(org, cost, { botId: costId, botName: costName, roomId: room.id, roomName: room.name });
  org.botUse = org.botUse || {}; org.botUse[bot.id] = (org.botUse[bot.id] || 0) + 1; // 봇 추천 게시판: 써 본 봇만 추천
  if (bot.custom) { const c = S.customBots.find(x => x.id === bot.id); if (c) { c.stats = c.stats || { uses: 0, earned: 0, byOrg: {} }; c.stats.uses++; c.stats.byOrg[org.id] = (c.stats.byOrg[org.id] || 0) + 1; } }
  if (share) payShare(org, cb, share, sh.type, room, sh.type === 'royalty' ? sh.origin : null);
  say(r.text, { cost: cost + share, ...(r.site ? { site: r.site, tgText: r.tgText } : {}), ...(r.deck ? { deck: r.deck, tgText: r.tgText } : {}), ...(r.ir ? { ir: r.ir, tgText: r.tgText } : {}), ...(r.sched ? { sched: r.sched } : {}), ...(r.todo ? { todo: r.todo } : {}), ...(r.talent ? { talent: r.talent } : {}), ...(r.kbRefs ? { kbRefs: r.kbRefs } : {}) });
  if (r.after) r.after();
  if (r.deck && room.tgChatId) { const d = deckById(org, r.deck.id); if (d) tgSendDoc(room.tgChatId, deckFileName(org, d), await DECK.buildDeck(d.outline, org.name), `${d.title} (PPT v${d.n})`, PPTX_MIME); }
}

// ---------- 홈페이지 봇 · 랜딩페이지 ----------
// org.site = { slug, seq, published, versions: [{ id, n, at, html, note, by, request }] }
const RESERVED_SLUGS = new Set(['api', 'admin', 'expert', 's', 'site', 'static', 'public', 'login', 'logout', 'www', 'help', 'about', 'hamkkebot']);
const slugError = v => !/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/.test(v) ? '주소는 영문 소문자·숫자·하이픈 3~40자로 정해 주세요 (처음과 끝은 하이픈 불가)' : RESERVED_SLUGS.has(v) ? '쓸 수 없는 주소예요' : null;
const ensureSite = org => org.site || (org.site = { slug: null, seq: 0, published: null, versions: [] });
const siteVersion = (org, id) => ensureSite(org).versions.find(v => v.id === id);
const siteUrl = slug => `${PUBLIC_URL ? PUBLIC_URL.replace(/\/$/, '') : ''}/s/${slug}`;
const siteFileName = (org, v) => `${(org.name || '기업').replace(/[\\/:*?"<>|\s]+/g, '_')}_홈페이지_v${v.n}.html`;
// 공개·미리보기 페이지에 붙이는 보안 헤더: sandbox로 별도 출처 취급, 스크립트·외부 리소스 차단
const SITE_HEADERS = {
  'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "sandbox allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation; default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
};
async function runSiteBot(bot, room, org, text) {
  const site = ensureSite(org);
  const draft = site.versions[site.versions.length - 1];
  const docV = docCurrent(org);
  const user = `${draft ? `[지금까지 만든 페이지 v${draft.n} — 수정 요청이면 이것을 바탕으로]\n${draft.html.slice(0, 60000)}\n\n` : ''}[이번 요청]\n${text}`;
  const r = await callClaude(`${bot.role}\n\n[우리 기업]\n${orgContext(org)}`, user, 12000);
  if (r.error) return { error: r.error };
  if (r.cut) return { error: '페이지가 길어 만들다 끊겼어요. 섹션을 줄여 달라고 다시 요청해 주세요.' };
  const [rawHtml, memo = ''] = r.text.split(/^\s*-{3}\s*메모\s*-{3}\s*$/m);
  const html = DOC.sanitizePage(rawHtml.replace(/^\s*\`\`\`(?:html)?\s*/i, '').replace(/\s*\`\`\`\s*$/, ''));
  if (!html) return { error: '페이지를 만들지 못했어요 (완성된 HTML 문서가 오지 않았어요). 다시 요청해 주세요.' };
  const v = { id: newId('w'), n: ++site.seq, at: Date.now(), html, note: str(memo.trim(), 600), request: str(text, 200), docN: docV.n, by: bot.id };
  site.versions.push(v);
  if (site.versions.length > 20) site.versions.splice(0, site.versions.length - 20).forEach(x => { if (x.id === site.published) site.versions.unshift(x); });
  save();
  const title = DOC.pageTitle(html);
  return {
    text: `랜딩페이지 v${v.n}을 만들었어요${title ? ` — "${title}"` : ''}. (기업 정보 문서 v${docV.n} 기준)\n아래 "미리보기"로 확인하고, 괜찮으면 "게시하기"를 눌러야 공개돼요.${v.note ? `\n\n**확인할 것**\n${v.note}` : ''}`,
    site: { versionId: v.id, n: v.n },
    tgText: `랜딩페이지 v${v.n}을 만들었어요. 미리보기와 게시는 웹앱 채팅방에서 할 수 있어요.${v.note ? '\n확인할 것: ' + v.note : ''}`
  };
}
// ---------- 마케팅 봇 PPT ----------
// org.decks = [{ id, n, at, title, request, outline, docN }] — 파일은 내려받을 때마다 개요로 새로 만든다
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const deckById = (org, id) => (org.decks || []).find(d => d.id === id);
const deckFileName = (org, d) => {
  const clean = t => String(t || '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '');
  const title = clean(d.title || '발표자료').slice(0, 30), name = clean(org.name || '기업');
  return `${title.includes(name) ? title : `${name}_${title}`}_v${d.n}.pptx`; // 제목에 기업명이 있으면 한 번만
};
const DECK_SPEC = `
[PPT 만들기]
이번 요청은 발표자료(PPT)입니다. 아래 형식의 JSON 하나만 출력하세요. JSON 앞뒤에 다른 글이나 코드 블록 표시를 쓰지 마세요.
{"title": "발표자료 제목", "palette": "terracotta|forest|teal|berry|navy|sunflower 중 하나", "slides": [...], "checks": ["기업이 확인할 것", ...]}
- palette: 기업 분위기에 맞게. 먹거리·따뜻함 terracotta, 환경·농업 forest, 돌봄·건강·복지 teal, 문화·예술 berry, 공공·기관 대상 navy, 아동·교육 sunflower.
- 슬라이드 종류(kind)와 칸:
  title {title, subtitle} — 첫 장
  bullets {title, bullets: 2~5개, highlight: 이 장의 핵심 한마디}
  cards {title, items: 2~4개 [{head, text}]} — 제품·서비스, 강점 등 나란히 보여 줄 것
  steps {title, items: 3~5개 [{head, text}]} — 순서가 있는 과정
  message {title, message, caption} — 한 문장으로 강조할 메시지
  closing {title, message, caption} — 마지막 장 (함께하기·문의)
- 모든 슬라이드에 note(발표자 메모, 2~3문장)를 넣으세요.
- 글자 수 상한: title 24자, subtitle 45자, bullet 50자, head 12자, text 50자, highlight 18자, message 60자, caption 50자. 넘치면 잘려요.
- 5~10장. 첫 장은 title, 마지막 장은 closing. 같은 종류를 연달아 세 번 이상 쓰지 마세요.
- [우리 기업]에 있는 사실만 쓰세요. 수치·후기·수상·인증·연락처를 지어내지 말고, 필요한데 없는 정보는 슬라이드에서 빼고 checks에 적으세요(최대 3개).
- 이미 만든 PPT 개요가 있고 수정 요청이면 그 개요를 바탕으로 요청한 부분만 바꾸세요.`;
async function runDeckBot(bot, room, org, text) {
  org.decks = org.decks || [];
  const prev = org.decks[org.decks.length - 1];
  const docV = docCurrent(org);
  const user = `${prev ? `[직전 PPT 개요 v${prev.n} — 수정 요청이면 이것을 바탕으로]\n${JSON.stringify({ title: prev.outline.title, palette: prev.outline.palette, slides: prev.outline.slides })}\n\n` : ''}[이번 요청]\n${text}`;
  const r = await callClaude(`${bot.role}\n\n[우리 기업]\n${orgContext(org)}\n${DECK_SPEC}`, user, 6000);
  if (r.error) return { error: r.error };
  if (r.cut) return { error: 'PPT 개요가 길어 만들다 끊겼어요. 장 수를 줄여 다시 요청해 주세요.' };
  const n = DECK.normalizeOutline(r.text);
  if (n.error) return { error: `PPT를 만들지 못했어요 (${n.error}). 다시 요청해 주세요.` };
  try { await DECK.buildDeck(n.outline, org.name); } catch (e) { console.error('PPT 생성 오류', e); return { error: 'PPT 파일을 만들지 못했어요. 다시 요청해 주세요.' }; }
  const d = { id: newId('k'), n: (prev ? prev.n : 0) + 1, at: Date.now(), title: n.outline.title, request: str(text, 200), outline: n.outline, docN: docV.n };
  org.decks.push(d); if (org.decks.length > 20) org.decks.splice(0, org.decks.length - 20);
  save();
  const list = n.outline.slides.map((s, i) => `${i + 1}. ${s.title}`).join('\n');
  const checks = n.outline.checks.length ? `\n\n**확인할 것**\n${n.outline.checks.map(c => '· ' + c).join('\n')}` : '';
  return {
    text: `PPT v${d.n} "${d.title}" ${n.outline.slides.length}장을 만들었어요. (기업 정보 문서 v${docV.n} 기준, 발표자 메모 포함)\n\n${list}${checks}\n\n고칠 점을 말해 주면 이 PPT를 바탕으로 새 버전을 만들어요.`,
    deck: { id: d.id, n: d.n, title: d.title, count: n.outline.slides.length },
    tgText: `PPT v${d.n} "${d.title}" ${n.outline.slides.length}장을 만들었어요. 파일을 함께 보내요.${checks.replace(/\*\*/g, '')}`
  };
}

// ---------- 일정 봇 ----------
// org.sched = { items:[...], log:[...], v, token, updatedAt } — 일정표는 /g/토큰 링크로 로그인 없이 볼 수 있음
// 일정 봇은 모든 방에 기본으로 들어 있음 (내보낼 수 있음). room.schedAuto = 초대가 아니라 기본으로 들어온 것
//   → 다른 봇을 초대한 방에서는 그 봇이 먼저 답하도록, 1:1 기본 봇과 할 일 자동 반영에서 순서를 양보
// 예전 방에는 한 번만 넣음. 텔레그램과 연결된 방은 대화에 갑자기 끼어들지 않게 그대로 둠
if (!S.schedDefault) {
  for (const r of S.rooms) if (!r.tgChatId && !r.bots.includes('sched')) { r.bots.push('sched'); r.schedAuto = true; }
  S.schedDefault = true; save();
}
const ensureSched = org => org.sched || (org.sched = { items: [], log: [], v: 0, token: crypto.randomBytes(12).toString('hex'), updatedAt: null });
const schedUrl = org => `${PUBLIC_URL ? PUBLIC_URL.replace(/\/$/, '') : ''}/g/${ensureSched(org).token}`;
function schedMode(text) {
  if (PPT_RE.test(text) || /상부\s*보고|보고\s*용|보고서/.test(text)) return 'ppt';
  if (/상세|자세|세부|계획서|체크\s*리스트|준비물|할\s*일\s*목록/.test(text)) return 'detail';
  if (/링크|일정표\s*(보여|줘|어디|주소)|간트/.test(text) && !/추가|연기|미뤄|당겨|취소|변경|바꿔|완료/.test(text)) return 'link';
  return 'change';
}
const todayLine = () => { const t = SCHED.kstDate(); return `오늘은 ${t} (${SCHED.wd(t)}요일), 한국 시간입니다.`; };
const parseJson = t => { try { return JSON.parse(String(t).slice(String(t).indexOf('{'), String(t).lastIndexOf('}') + 1)); } catch (e) { return null; } };
// kind 'todo'이면 할 일 봇: 같은 기능(추가·변경·연기·취소·완료·상세 계획·보고 PPT)을 할 일표(org.todo)에 적용
async function runSchedBot(bot, room, org, text, mode, ctx, kind = 'sched') {
  const T = kind === 'todo';
  const me = !T && ctx.tgUid && userByTg(ctx.tgUid); // 텔레그램을 연결한 직원은 계정 이름으로 (출근 시간을 그 사람과 맞추기 위해)
  const sc = T ? ensureTodo(org) : ensureSched(org), url = T ? todoUrl(org) : schedUrl(org), who = (me && me.orgId === org.id && me.name) || ctx.author || '기업방', source = ctx.source || 'web';
  const W = T ? { box: '할 일표', it: '할 일', ev: 'todo' } : { box: '일정표', it: '일정', ev: 'sched' };
  const card = (u = url) => T ? { todo: { v: sc.v, url: u } } : { sched: { v: sc.v, url: u } };
  const linkNote = PUBLIC_URL ? '' : ' (서버에 PUBLIC_URL을 설정하면 전체 주소로 보여요)';
  if (mode === 'review') return runTodoReview(bot, room, org, text, ctx);
  if (mode === 'edit') return { free: true, text: `할 일표 편집 링크: ${todoEditUrl(org)}${linkNote}\n링크를 아는 사람은 누구나 고칠 수 있어요. 직원들끼리만 나눠 주세요. 기업방 웹앱의 "할 일표 링크 새로 만들기"로 바꿀 수 있어요.`, ...card() };
  if (mode === 'link') {
    if (T) { const t = todayKst(), nx = TODO.upcoming(sc, t); return { free: true, text: `할 일표: ${url}${linkNote}\n고치기: ${todoEditUrl(org)}\n진행 중 ${sc.items.filter(x => x.status === 'active').length}개 · 다음 ${sc.cycle.days}일 점검 ${SCHED.md(nx)} (${TODO.leftText(SCHED.diffDays(t, nx))})`, ...card() }; }
    return { free: true, text: `일정표 (간트차트): ${url}${linkNote}\n지금 일정 ${sc.items.filter(x => x.status === 'active').length}개 · 버전 ${sc.v}`, ...card() };
  }
  if (mode === 'change') {
    const system = `${bot.role}\n${todayLine()}\n\n[현재 ${W.it}]\n${SCHED.listForAi(sc)}\n
아래 메시지가 ${W.it} 추가·변경·연기·당김·취소·완료에 관한 것이면 변경 목록을 만드세요. ${W.it}과(와) 상관없는 대화면 ops를 비우세요.
JSON 하나만 출력: {"ops":[...], "ask":"날짜·대상이 모호할 때만 짧은 질문"}
- 추가: {"op":"add","title":"짧은 제목","start":"YYYY-MM-DD","end":"YYYY-MM-DD","owner":"말에 있을 때만","note":""}
- 날짜·기간·제목·담당 변경, 연기, 당김: {"op":"update","id":"기존 id","start":"YYYY-MM-DD","end":"YYYY-MM-DD","title":"","owner":""} (바뀌는 칸만)
- 취소: {"op":"cancel","id":"","reason":""} / 완료: {"op":"done","id":""} / 취소한 ${W.it} 다시 진행: {"op":"restore","id":""}
- "다음 주 화요일", "3일간" 같은 말은 오늘 기준으로 날짜를 계산하세요. 하루짜리면 start=end.${T ? '' : `
- 출근 시간을 정하는 말("내일 10시 반 출근", "이수진 12/15 오후 2시 출근")은 title을 "이름 출근 HH:MM"(24시간), owner를 그 사람(말에 없으면 말한 사람 "${who}")으로 하세요. 모든 직원이면 title "전 직원 출근 HH:MM", owner "". 그날 그 사람의 출근 일정이 이미 있으면 새로 만들지 말고 고치세요.\n- 직원의 휴가를 알리는 말("저 12/15~16 휴가예요", "이수진 내일 오전 반차")은 title을 "이름 휴가"·"이름 오전 반차"·"이름 오후 반차", owner를 그 사람(말에 없으면 말한 사람 "${who}")으로 하세요.`}${T ? `
[할 일 규칙] start는 시작일(말이 없으면 오늘), end는 마감일입니다. 마감을 알 수 없으면 ops를 비우고 ask로 마감을 물으세요. owner는 말에 다른 사람이 없으면 말한 사람 "${who}"입니다. "다 했어요", "끝냈어요"는 그 사람의 할 일 완료(done)입니다.` : ''}`;
    const r = await callClaude(system, `[${who}${source === 'telegram' ? ' · 텔레그램' : ' · 기업방'}] ${text}`, 1500);
    if (r.error) return ctx.silent ? { silent: true } : { error: r.error };
    const j = parseJson(r.text) || {};
    if (!Array.isArray(j.ops) || !j.ops.length) {
      if (j.ask) return { free: true, text: `${str(j.ask, 200)}` };
      return ctx.silent ? { silent: true } : { free: true, text: T ? `바꿀 할 일을 찾지 못했어요. "금요일까지 구청 보고서", "보고서 다 했어요", "견적서 다음 주 수요일로 미뤄 줘"처럼 말해 주세요.\n할 일표: ${url}` : `바꿀 일정을 찾지 못했어요. "12/3 구청 회의 추가", "납품 준비 다음 주 월요일로 연기"처럼 말해 주세요.\n일정표: ${url}` };
    }
    const res = SCHED.applyOps(sc, j.ops, who, source);
    if (!res.applied.length) return { free: true, text: `${W.it}을(를) 고치지 못했어요: ${res.errors.join(' / ')}` };
    save(); emit(W.ev, {}, org.id);
    return { text: `${W.box}를 고쳤어요 (버전 ${sc.v})\n${res.applied.map(a => '· ' + a.summary).join('\n')}${res.errors.length ? `\n(적용 못 한 것: ${res.errors.join(' / ')})` : ''}\n\n${W.box}: ${url}${linkNote}`, ...card() };
  }
  if (mode === 'detail') {
    const live = sc.items.filter(x => x.status !== 'cancelled');
    if (!live.length) return { free: true, text: `아직 ${W.it}이 없어요. 먼저 ${W.it}을 올려 주세요.` };
    const system = `${bot.role}\n${todayLine()}\n\n[우리 기업]\n${orgContext(org)}\n\n[현재 ${W.it}]\n${SCHED.listForAi(sc)}\n
요청에 맞는 ${W.it} 하나를 골라 실무자가 바로 쓸 수 있는 상세 계획을 HTML 조각으로 쓰세요.
JSON 하나만 출력: {"id":"${W.it} id","html":"<h4>목표</h4><p>…</p><h4>할 일</h4><table>…날짜·할 일·담당…</table><h4>준비물</h4><ul>…</ul><h4>확인할 것</h4><ul>…</ul>"}
- 쓸 수 있는 태그: h4 p ul ol li b table thead tbody tr th td mark. ${W.it} 기간 안의 날짜로 나누세요.
- ${W.it}·기업 정보에 없는 사실(업체명·금액·연락처)은 지어내지 말고 <mark>[확인 필요: 무엇]</mark>으로 남기세요.`;
    const r = await callClaude(system, text, 3000);
    if (r.error) return { error: r.error };
    const j = parseJson(r.text) || {}, it = sc.items.find(x => x.id === j.id);
    const html = DOC.sanitizeHtml(j.html || '');
    if (!it || !html) return { error: `어느 ${W.it}의 상세 계획인지 정하지 못했어요. 제목을 넣어 다시 요청해 주세요.` };
    it.detail = html;
    sc.v++; sc.updatedAt = Date.now();
    sc.log.unshift({ at: Date.now(), by: who, source, v: sc.v, changes: [`상세 계획 작성: "${it.title}"`] });
    it.history.push({ at: Date.now(), by: who, source, op: 'detail', summary: '상세 계획 작성' });
    save(); emit(W.ev, {}, org.id);
    return { text: `"${it.title}" (${SCHED.range(it)}) 상세 계획을 ${W.box}에 넣었어요 (버전 ${sc.v}).\n${W.box}: ${url}#d-${it.id}${linkNote}`, ...card(`${url}#d-${it.id}`) };
  }
  // 상부 보고용 PPT: 간트 슬라이드는 데이터로 직접 그리고, 나머지 보고 슬라이드는 봇이 씀
  const items = sc.items.slice().sort((a, b) => a.start.localeCompare(b.start));
  if (!items.length) return { free: true, text: `아직 ${W.it}이 없어요. 먼저 ${W.it}을 올려 주세요.` };
  const cnt = { active: items.filter(x => x.status === 'active').length, done: items.filter(x => x.status === 'done').length, cancelled: items.filter(x => x.status === 'cancelled').length };
  const changes = sc.log.slice(0, 15).map(l => `${new Date(l.at + 9 * 36e5).toISOString().slice(5, 10)} ${l.by}: ${l.changes.join('; ')}`).join('\n');
  const lastRv = T && sc.reviews[0] ? `\n\n[최근 ${sc.cycle.days}일 점검 ${sc.reviews[0].from}~${sc.reviews[0].to}]\n${sc.reviews[0].people.map(p => `${p.owner}: ${TODO.statLine(p)}${p.concern ? ' / 살펴볼 점: ' + p.concern : ''}`).join('\n')}` : '';
  const system = `${bot.role}\n${todayLine()}\n\n[우리 기업]\n${orgContext(org)}\n\n[${W.it} 현황] 진행 ${cnt.active} · 완료 ${cnt.done} · 취소 ${cnt.cancelled}\n${SCHED.listForAi(sc)}\n\n[최근 변경]\n${changes || '(없음)'}${lastRv}\n${DECK_SPEC.replace('[PPT 만들기]', '[보고 PPT 만들기]')}
- 상부 보고용입니다. 구성: 표지(title) → 현황 숫자(stats: 진행·완료·취소 — 위 숫자 그대로) → 주요 ${W.it}(table: ${W.it}·기간·담당·상태, 최대 6줄) → 최근 변경·연기 사유(bullets) → 위험·도움이 필요한 점(bullets) → 다음 단계(closing). 간트차트 장은 서버가 따로 넣으니 만들지 마세요. stats·table 종류도 쓸 수 있어요: stats {title, stats:[{value,label}]}, table {title, columns, rows}.`;
  const r = await callClaude(system, text, 5000);
  if (r.error) return { error: r.error };
  const n = DECK.normalizeOutline(r.text);
  if (n.error) return { error: `보고 PPT를 만들지 못했어요 (${n.error}). 다시 요청해 주세요.` };
  const ganttSlides = [];
  for (let i = 0; i < items.length; i += 10) ganttSlides.push({ kind: 'gantt', title: items.length > 10 ? `${W.it} 간트차트 (${i / 10 + 1})` : `${W.it} 간트차트`, items: items.slice(i, i + 10).map(x => ({ label: x.title, start: x.start, end: x.end, status: x.status, owner: x.owner })), today: SCHED.kstDate(), note: `간트차트는 ${W.box} 데이터로 그렸습니다.` });
  n.outline.slides.splice(1, 0, ...ganttSlides);
  try { await DECK.buildDeck(n.outline, org.name); } catch (e) { console.error(e); return { error: '보고 PPT 파일을 만들지 못했어요.' }; }
  org.decks = org.decks || [];
  const prev = org.decks[org.decks.length - 1];
  const d = { id: newId('k'), n: (prev ? prev.n : 0) + 1, at: Date.now(), title: n.outline.title, request: str(text, 200), outline: n.outline, docN: docCurrent(org).n, kind };
  org.decks.push(d); if (org.decks.length > 20) org.decks.splice(0, org.decks.length - 20); save();
  return { text: `상부 보고용 ${W.it} PPT "${d.title}" ${n.outline.slides.length}장을 만들었어요 (${W.box} 버전 ${sc.v} 기준, 간트차트 ${ganttSlides.length}장 포함).`, deck: { id: d.id, n: d.n, title: d.title, count: n.outline.slides.length }, tgText: `보고 PPT "${d.title}"를 만들었어요. 파일을 함께 보내요.` };
}

// ---------- 할 일 봇 ----------
// org.todo = 일정 봇과 같은 items·log·v + { token(보기), editToken(고치기), cycle:{start,days,hour,weekdays}, reviews:[], lastMorning, lastReview }
const nowMs = () => +process.env.HB_NOW || Date.now(); // 시험에서 시각을 바꿀 수 있게
const todayKst = () => SCHED.kstDate(nowMs());
const ensureTodo = org => org.todo || (org.todo = { items: [], log: [], v: 0, token: crypto.randomBytes(12).toString('hex'), editToken: crypto.randomBytes(16).toString('hex'), updatedAt: null, cycle: TODO.defaultCycle(todayKst()), reviews: [], lastMorning: null, lastReview: null });
const baseUrl = () => PUBLIC_URL ? PUBLIC_URL.replace(/\/$/, '') : '';
const todoUrl = org => `${baseUrl()}/t/${ensureTodo(org).token}`;
const todoEditUrl = org => `${baseUrl()}/te/${ensureTodo(org).editToken}`;
const REVIEW_RE = /(점검|피드백|리뷰|검사)\s*(해|좀|받|부탁|시작|돌려|줘)|^\s*(지금\s*)?(\d+\s*주\s*)?(할\s*일\s*)?(점검|피드백|리뷰|검사)\s*$/;
function todoMode(text) {
  if (/링크|보여|어디|주소/.test(text) && !/편집|고치는|수정|추가|연기|미뤄|당겨|취소|완료|바꿔|변경|까지/.test(text)) return 'link';
  if (REVIEW_RE.test(text) && !/추가|연기|미뤄|당겨|취소|완료|마감|까지/.test(text)) return 'review';
  if (/편집|고치는|수정/.test(text) && /링크|주소|페이지/.test(text)) return 'edit';
  if (PPT_RE.test(text) || /상부\s*보고|보고\s*용/.test(text)) return 'ppt';
  if (/상세|자세|세부|계획서|체크\s*리스트|준비물/.test(text) && !/까지|마감/.test(text)) return 'detail';
  return 'change';
}
async function runTodoReview(bot, room, org, text, ctx) {
  const td = ensureTodo(org), today = todayKst(), days = td.cycle.days;
  const from = addDaysK(today, -days), url = todoUrl(org);
  const stats = TODO.reviewStats(td, from, today);
  if (!stats.length) return { free: true, text: `점검할 할 일이 없어요 (${SCHED.md(from)}–${SCHED.md(today)}). 텔레그램에서 "/todo 금요일까지 구청 보고서"처럼 올려 주세요.` };
  const system = `${bot.role}\n${todayLine()}\n\n[점검 기간] ${from} ~ ${today} (${days}일)\n[사람별 할 일과 숫자 — 숫자는 서버가 계산한 것]\n${TODO.forAi(stats, today)}\n
사람별로 짧은 피드백을 쓰세요. JSON 하나만 출력: {"summary":"팀 전체 한두 문장","people":[{"owner":"위 이름 그대로","good":"잘한 점 한 문장","concern":"살펴볼 점 한 문장(마감 지남·잦은 연기·마감 없는 큰 일 등)","next":"다음 ${days}일 제안 한 문장"}]}
- 위 목록에 있는 사실만 쓰세요. 숫자를 새로 만들거나 바꾸지 마세요. 사람을 탓하는 말 대신 도울 방법을 쓰세요.
- 해당하는 내용이 없으면 그 칸은 빈 문자열로 두세요.`;
  const r = await callClaude(system, text, 2500);
  if (r.error) return { error: r.error };
  const j = parseJson(r.text) || {};
  const fb = new Map((Array.isArray(j.people) ? j.people : []).map(p => [String(p && p.owner || ''), p]));
  const people = stats.map(p => { const f = fb.get(p.owner) || {}; return { owner: p.owner, done: p.done, added: p.added, postponed: p.postponed, active: p.active, overdue: p.overdue, good: str(f.good, 200), concern: str(f.concern, 200), next: str(f.next, 200) }; });
  const rv = { id: newId('r'), at: Date.now(), from, to: today, days, next: TODO.nextReview(td.cycle, addDaysK(today, 1)), auto: !!ctx.auto, by: ctx.author || '기업방', summary: str(j.summary, 300), people };
  td.reviews.unshift(rv); td.reviews = td.reviews.slice(0, 30);
  td.lastReview = today; td.v++; td.updatedAt = Date.now();
  td.log.unshift({ at: Date.now(), by: rv.by, source: ctx.auto ? 'auto' : (ctx.source || 'web'), v: td.v, changes: [`${days}일 점검 (${SCHED.md(from)}–${SCHED.md(today)})`] });
  save(); emit('todo', {}, org.id);
  return { text: TODO.reviewText(rv, url), todo: { v: td.v, url: `${url}#rv` } };
}
const addDaysK = (d, n) => SCHED.addDays(d, n);
// 매분: 정한 시각이 지나면 하루 한 번 아침 알림, 점검일이면 점검 먼저
const todoRooms = org => S.rooms.filter(r => r.orgId === org.id && r.bots.includes('todo'));
async function todoTick() {
  const now = nowMs(), today = SCHED.kstDate(now), hour = new Date(now + 9 * 36e5).getUTCHours(), wdN = new Date(now + 9 * 36e5).getUTCDay();
  for (const org of S.orgs) {
    const td = org.todo, rooms = td ? todoRooms(org) : [];
    if (!td || !rooms.length || !td.items.length || hour < td.cycle.hour || td.lastMorning === today) continue;
    td.lastMorning = today; save();
    const reviewDay = TODO.nextReview(td.cycle, today) === today;
    if (td.cycle.weekdays && (wdN === 0 || wdN === 6) && !reviewDay) continue;
    const bot = botById('todo'), text = TODO.morningText(td, today, todoUrl(org));
    for (const room of rooms) { addMsg(room, { from: 'todo', text, todo: { v: td.v, url: todoUrl(org) } }); if (room.tgChatId) tgSend(room.tgChatId, `[${bot.name}]\n${text}`); }
    if (reviewDay && td.lastReview !== today) await runBot(rooms[0], 'todo', `${td.cycle.days}일 점검`, { auto: true, author: '할 일 봇 (자동)', source: 'auto' });
  }
}
setInterval(() => todoTick().catch(e => console.error(e)), +process.env.TODO_TICK_MS || 60000).unref();

// ---------- IR 봇 ----------
// org.ir = { versions:[{id,n,at,outline,note,request}], comments:[{id,versionN,slide,slideTitle,text,by,at,status,reply}], final:{id,n,at}|null, reviewers:[expertId], vcs:[{at,request,items,dropped,note}] }
const ensureIr = org => org.ir || (org.ir = { versions: [], comments: [], final: null, reviewers: [], vcs: [] });
const irLatest = org => { const v = ensureIr(org).versions; return v[v.length - 1]; };
const VC_RE = /\bvc\b|투자사|벤처\s*캐피|투자자|액셀러레이터|임팩트\s*투자|투자\s*기관/i;
function irMode(org, text) {
  if (VC_RE.test(text) && /찾|검색|추천|리스트|목록|알려/.test(text)) return 'vc';
  if (!irLatest(org) || /새로\s*만들|처음부터/.test(text)) return 'create';
  return 'update';
}
const IR_SPEC = `
[IR 자료 만들기]
투자자용 IR 자료(10~14장) 개요를 JSON 하나로만 출력하세요. JSON 앞뒤에 다른 글이나 코드 블록 표시를 쓰지 마세요.
{"title": "IR 자료 제목", "palette": "navy|teal|forest|terracotta|berry|sunflower", "slides": [...], "checks": ["기업이 확인할 것", ...], "resolved": [{"id": "코멘트 id", "reply": "어떻게 반영했는지 한 줄"}]}
- 권장 흐름: 표지(title) → 한 줄 요약(message) → 문제(bullets) → 해결·제품(cards) → 시장(stats 또는 bullets) → 비즈니스 모델(steps 또는 cards) → 성과·트랙션(stats) → 경쟁 비교(table) → 소셜 임팩트(cards 또는 stats) → 팀(cards) → 재무 계획(table) → 투자 유치 계획(bullets: 금액·용도·시기) → 마무리(closing). 정보가 전혀 없는 장은 빼도 됩니다.
- 슬라이드 종류(kind)와 칸:
  title {title, subtitle} / message {title, message, caption} / bullets {title, bullets: 2~5개, highlight}
  cards {title, items: 2~4개 [{head, text}]} / steps {title, items: 3~5개 [{head, text}]}
  stats {title, stats: 2~4개 [{value, label}], caption} — value는 짧은 숫자·단위 (예: "월 200개")
  table {title, columns: 2~5개, rows: 1~6줄 (각 줄은 columns 수만큼)} / closing {title, message, caption}
- 모든 슬라이드에 note(발표자 메모 2~3문장).
- 글자 수 상한: title 24자, subtitle 45자, bullet 50자, head 12자, text 50자, highlight 18자, message 60자, value 10자, label 22자, 표 칸 22자.
- 숫자(시장 규모, 매출, 고객 수, 성장률, 투자 금액, 기업가치)는 [우리 기업]이나 코멘트에 있는 것만 쓰세요. 없으면 그 자리에 "[확인 필요: 무엇]"을 그대로 쓰고 checks에도 적으세요(최대 3개). 시장 규모를 추정해서 만들지 마세요.
- [반영할 코멘트]가 있으면 반영하고, 반영한 것만 resolved에 id와 반영 내용을 한 줄로 적으세요. 사실 확인이 필요해 반영하지 못한 코멘트는 resolved에 넣지 마세요.
- [직전 IR 개요]가 있으면 그것을 바탕으로 요청·코멘트에 해당하는 부분만 바꾸세요.`;
const irAccess = (ex, org) => !!(ex && org && org.ir && (org.ir.reviewers.includes(ex.id) || S.rooms.some(r => r.orgId === org.id && (r.humans || []).includes(ex.id))));
const irOrgsFor = ex => S.orgs.filter(o => o.ir && o.ir.versions.length && irAccess(ex, o));
const emitIrx = org => { for (const e of S.experts) if (irAccess(e, org)) emit('irx', { orgId: org.id }, 'expert:' + e.id); };
const irRoom = org => S.rooms.find(r => r.orgId === org.id && r.bots.includes('ir')) || S.rooms.find(r => r.orgId === org.id);
// 전문가 페이지로 바로 들어가는 1회용 로그인 코드 (10분)
function expertLoginCode(ex) {
  const code = crypto.randomBytes(4).toString('hex').toUpperCase();
  S.expertLogins[code] = { expertId: ex.id, exp: Date.now() + 10 * 60000 }; save();
  return code;
}
const expertLink = (ex, hash) => { const code = expertLoginCode(ex); return PUBLIC_URL ? `${PUBLIC_URL.replace(/\/$/, '')}/expert?code=${code}${hash ? '#' + hash : ''}` : `웹의 /expert 페이지에서 코드 ${code} 입력 (10분 안에)`; };
async function notifyIrExperts(org, text, only) {
  if (!org.ir) return;
  const exs = S.experts.filter(e => e.tgChatId && irAccess(e, org) && (!only || only.includes(e.id)));
  for (const e of exs) {
    const j = await tg('sendMessage', { chat_id: e.tgChatId, text: `[${org.name} IR]\n${text}\n\n보기·코멘트: ${expertLink(e, 'ir-' + org.id)}\n텔레그램에서 바로 코멘트: 이 메시지에 답장으로 /irc 장번호 내용` });
    if (j && j.ok) { (S.irMap = S.irMap || {})[`${e.tgChatId}:${j.result.message_id}`] = org.id; save(); }
  }
}
function addIrComment(org, slide, text, by) {
  const ir = ensureIr(org), v = irLatest(org);
  if (!v) return { error: '아직 IR 자료가 없어요' };
  const i = Number(slide);
  if (!Number.isInteger(i) || i < 0 || i >= v.outline.slides.length) return { error: `장 번호는 1~${v.outline.slides.length} 사이로 적어 주세요` };
  const t = str(text, 500); if (!t) return { error: '코멘트 내용을 적어 주세요' };
  const c = { id: newId('c'), versionN: v.n, slide: i, slideTitle: v.outline.slides[i].title, text: t, by, at: Date.now(), status: 'open', reply: '' };
  ir.comments.push(c); if (ir.comments.length > 500) ir.comments.splice(0, ir.comments.length - 500);
  save(); emit('ir', {}, org.id); emitIrx(org);
  const room = irRoom(org);
  if (room && by.kind === 'expert') addMsg(room, { from: 'sys', text: `${by.name} 전문가가 IR ${i + 1}장 "${c.slideTitle}"에 코멘트를 남겼어요. IR 봇에게 "코멘트 반영"을 요청하면 고쳐요.` });
  return { comment: c };
}
// 텔레그램: /ir — 볼 수 있는 IR 자료 링크, /irc 장번호 내용 — 코멘트
async function handleIrCmd(ex, msg, cmd, arg, teamOrg) {
  const orgs = irOrgsFor(ex);
  const mapped = msg.reply_to_message && S.irMap && S.irMap[`${msg.chat.id}:${msg.reply_to_message.message_id}`];
  const org = (mapped && orgs.find(o => o.id === mapped)) || (teamOrg && orgs.includes(teamOrg) ? teamOrg : null) || (orgs.length === 1 ? orgs[0] : null);
  if (cmd === 'ir') {
    if (!orgs.length) return tgSend(msg.chat.id, '볼 수 있는 IR 자료가 없어요. 기업이 검토 전문가로 초대하거나 상담 중일 때 볼 수 있어요.');
    for (const o of org ? [org] : orgs) {
      const v = irLatest(o);
      const j = await tg('sendMessage', { chat_id: msg.chat.id, text: `[${o.name} IR] v${v.n} "${v.outline.title}" ${v.outline.slides.length}장${o.ir.final ? ` · v${o.ir.final.n} 최종 확정됨` : ''}\n보기·코멘트: ${expertLink(ex, 'ir-' + o.id)}\n텔레그램에서 코멘트: 이 메시지에 답장으로 /irc 장번호 내용` });
      if (j && j.ok) { (S.irMap = S.irMap || {})[`${msg.chat.id}:${j.result.message_id}`] = o.id; save(); }
    }
    return;
  }
  if (!org) return tgSend(msg.chat.id, orgs.length ? '어느 기업의 IR인지 모르겠어요. /ir 로 받은 메시지에 답장으로 /irc 장번호 내용 을 보내 주세요.' : '코멘트를 남길 수 있는 IR 자료가 없어요.');
  const m = arg.match(/^(\d+)\s+([\s\S]+)$/);
  if (!m) return tgSend(msg.chat.id, '형식: /irc 장번호 내용  (예: /irc 5 시장 규모 출처를 적어 주세요)');
  const r = addIrComment(org, Number(m[1]) - 1, m[2], { kind: 'expert', name: ex.name, id: ex.id });
  return tgSend(msg.chat.id, r.error || `${org.name} IR ${m[1]}장 "${r.comment.slideTitle}"에 코멘트를 남겼어요. 기업이 반영하면 알려 드릴게요.`);
}
async function runIrBot(bot, room, org, text, mode) {
  const ir = ensureIr(org);
  if (mode === 'vc') return runVcSearch(bot, org, text);
  const prev = mode === 'update' ? irLatest(org) : null;
  const open = prev ? ir.comments.filter(c => c.status === 'open') : [];
  const user = `${prev ? `[직전 IR 개요 v${prev.n}]\n${JSON.stringify({ title: prev.outline.title, palette: prev.outline.palette, slides: prev.outline.slides })}\n\n` : ''}${open.length ? `[반영할 코멘트]\n${open.map(c => `- id ${c.id} (v${c.versionN} ${c.slide + 1}장 "${c.slideTitle}", ${c.by.name}${c.by.kind === 'expert' ? ' 전문가' : ''}): ${c.text}`).join('\n')}\n\n` : ''}[이번 요청]\n${text}`;
  const r = await callClaude(`${bot.role}\n\n[우리 기업]\n${orgContext(org)}\n${IR_SPEC}`, user, 8000);
  if (r.error) return { error: r.error };
  if (r.cut) return { error: 'IR 개요가 길어 만들다 끊겼어요. 장 수를 줄여 다시 요청해 주세요.' };
  const nrm = DECK.normalizeOutline(r.text);
  if (nrm.error) return { error: `IR 자료를 만들지 못했어요 (${nrm.error}). 다시 요청해 주세요.` };
  let resolved = [];
  try { const raw = JSON.parse(r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1)); resolved = Array.isArray(raw.resolved) ? raw.resolved : []; } catch (e) {}
  const v = { id: newId('i'), n: ((irLatest(org) || {}).n || 0) + 1, at: Date.now(), outline: nrm.outline, request: str(text, 200), note: '' };
  const applied = [];
  for (const x of resolved) { const c = open.find(o => o.id === (x && x.id)); if (c) { c.status = 'applied'; c.reply = str(x.reply, 200); c.appliedIn = v.n; applied.push(c); } }
  v.note = applied.length ? `코멘트 ${applied.length}개 반영` : mode === 'create' ? '초안' : '수정';
  ir.versions.push(v); if (ir.versions.length > 30) ir.versions.splice(0, ir.versions.length - 30);
  save(); emit('ir', {}, org.id); emitIrx(org);
  const marks = nrm.outline.slides.reduce((a, s) => a + (JSON.stringify(s).match(/\[확인 필요/g) || []).length, 0);
  const left = ir.comments.filter(c => c.status === 'open').length;
  const checks = nrm.outline.checks.length ? `\n\n**확인할 것**\n${nrm.outline.checks.map(c => '· ' + c).join('\n')}` : '';
  const summary = `IR v${v.n} "${v.outline.title}" ${v.outline.slides.length}장을 ${mode === 'create' ? '만들었어요' : '고쳤어요'}.${applied.length ? ` 코멘트 ${applied.length}개를 반영했어요.` : ''}${left ? ` 반영하지 않은 코멘트 ${left}개는 그대로 남겨 뒀어요(사실 확인 필요 등).` : ''}${marks ? `\n[확인 필요] 표시 ${marks}곳이 있어요. 채워 넣어야 최종 확정할 때 경고가 사라져요.` : ''}`;
  return {
    text: `${summary}${checks}\n\n"IR 자료" 화면에서 웹 슬라이드로 보고, 검토 전문가를 초대해 장별 코멘트를 받을 수 있어요.`,
    ir: { n: v.n, title: v.outline.title, count: v.outline.slides.length, applied: applied.length },
    tgText: summary,
    after: () => notifyIrExperts(org, `IR v${v.n}이 올라왔어요${applied.length ? ` (코멘트 ${applied.length}개 반영: ${applied.map(c => c.by.name).filter((x, i, a) => a.indexOf(x) === i).join(', ')})` : ''}.`)
  };
}

// 웹 검색 도구를 쓰는 Claude 호출: 검색 결과 URL을 모아 두었다가, 답에 나온 출처가 실제 검색 결과인지 확인할 때 씀
async function callClaudeSearch(system, user, maxTokens = 4000) {
  if (!ANTHROPIC_API_KEY) return { error: '서버에 ANTHROPIC_API_KEY가 설정되지 않아 검색할 수 없어요.' };
  const messages = [{ role: 'user', content: user }], urls = new Set();
  let text = '', uin = 0, uout = 0, searches = 0, okRun = false;
  const t0 = Date.now();
  try {
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: maxTokens, system, messages, tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 6, user_location: { type: 'approximate', country: 'KR', timezone: 'Asia/Seoul' } }] })
      });
      const j = await r.json();
      if (!r.ok) { console.error('Claude 검색 오류', r.status, j); return { error: r.status === 429 ? '요청이 많아 잠시 쉬어야 해요. 1분 뒤 다시 시도해 주세요.' : '검색 답변을 받지 못했어요. 다시 시도해 주세요.' }; }
      if (j.usage) { uin += (j.usage.input_tokens || 0) + (j.usage.cache_read_input_tokens || 0); uout += j.usage.output_tokens || 0; searches += (j.usage.server_tool_use && j.usage.server_tool_use.web_search_requests) || 0; }
      for (const blk of j.content || []) {
        if (blk.type === 'web_search_tool_result' && Array.isArray(blk.content)) blk.content.forEach(x => x.url && urls.add(x.url));
        if (blk.type === 'text') { text += blk.text; (blk.citations || []).forEach(c => c.url && urls.add(c.url)); }
      }
      if (j.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: j.content }); continue; } // 긴 검색은 이어서 진행
      break;
    }
    okRun = true;
  } catch (e) { console.error(e); return { error: '검색 중 네트워크 오류가 났어요.' }; }
  finally { recordUsage({ provider: 'anthropic', model: CLAUDE_MODEL, in: uin, out: uout, est: false, ms: Date.now() - t0, ok: okRun, purpose: 'web_search', searches }); }
  return { text, urls };
}
// 검색이 필요한 호출의 단일 입구 — 반환 { text, urls } 또는 { error }
async function webSearch(system, user, maxTokens = 4000) {
  if (SEARCH.enabled) return SEARCH.search(LLM.generate, system, user, maxTokens);
  return callClaudeSearch(system, user, maxTokens);
}
const sameSource = (a, urls) => { if (!/^https?:\/\//.test(a || '')) return false; const n = u => u.replace(/[#?].*$/, '').replace(/\/$/, ''); return [...urls].some(u => n(u) === n(a) || n(a).startsWith(n(u)) || n(u).startsWith(n(a))); };
async function runVcSearch(bot, org, text) {
  const ir = ensureIr(org);
  const system = `${bot.role}

[VC 찾기]
웹 검색으로 이 기업에 맞는 투자사(VC·임팩트 투자사·액셀러레이터)를 찾으세요. 한국 투자사를 우선하세요.
- 검색 결과에서 실제로 확인한 곳만 쓰세요. 이름·투자 분야·단계는 출처 페이지에 나온 내용만. 연락처·담당자·투자 조건을 지어내지 마세요.
- 각 투자사마다 근거가 된 검색 결과 페이지 URL을 source에 그대로 넣으세요.
- 마지막에 JSON 하나만 출력하세요: {"vcs":[{"name":"","focus":"투자 분야 (출처 기준)","stage":"투자 단계 (출처에 없으면 빈칸)","why":"이 기업과 맞는 이유 한 줄","source":"URL"}], "note":"찾는 방법·주의할 점 한두 줄"}
- 5~8곳.`;
  const r = await webSearch(system, `[우리 기업]\n${orgContext(org)}\n\n[요청]\n${text}`);
  if (r.error) return { error: r.error };
  let raw;
  try { raw = JSON.parse(r.text.slice(r.text.lastIndexOf('{"vcs"') >= 0 ? r.text.lastIndexOf('{"vcs"') : r.text.indexOf('{'), r.text.lastIndexOf('}') + 1)); } catch (e) { return { error: 'VC 목록을 읽지 못했어요. 다시 요청해 주세요.' }; }
  const all = (Array.isArray(raw.vcs) ? raw.vcs : []).slice(0, 10).map(x => ({ name: str(x.name, 60), focus: str(x.focus, 120), stage: str(x.stage, 60), why: str(x.why, 160), source: str(x.source, 400) })).filter(x => x.name);
  const items = all.filter(x => sameSource(x.source, r.urls)); // 출처가 실제 검색 결과에 없으면 뺌
  const dropped = all.length - items.length;
  if (!items.length) return { error: `출처를 확인할 수 있는 투자사를 찾지 못했어요${dropped ? ` (출처가 확인되지 않은 ${dropped}곳은 뺐어요)` : ''}. 조건을 바꿔 다시 요청해 주세요.` };
  ir.vcs.unshift({ at: Date.now(), request: str(text, 200), items, dropped, note: str(raw.note, 300), searched: r.urls.size });
  ir.vcs = ir.vcs.slice(0, 5); save(); emit('ir', {}, org.id);
  const list = items.map((x, i) => `${i + 1}. **${x.name}** — ${x.focus}${x.stage ? ` · ${x.stage}` : ''}\n   ${x.why}\n   출처: ${x.source}`).join('\n');
  return {
    text: `웹 검색으로 찾은 투자사 ${items.length}곳이에요.${dropped ? ` (출처가 검색 결과로 확인되지 않은 ${dropped}곳은 뺐어요)` : ''}\n\n${list}\n\n투자 분야·단계는 출처 페이지 기준이고 바뀌었을 수 있어요. 연락 전에 각 투자사 홈페이지에서 직접 확인해 주세요.${raw.note ? `\n${str(raw.note, 300)}` : ''}`,
    ir: { vc: true, count: items.length },
    tgText: `투자사 ${items.length}곳을 찾았어요. 목록과 출처는 웹앱 IR 화면에서 볼 수 있어요.`
  };
}

// 게시 직후 서버가 공개 주소에 직접 접속해 보는 '등록 확인'
function selfCheck(slug) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const req = http.get({ host: '127.0.0.1', port: PORT, path: `/s/${encodeURIComponent(slug)}`, timeout: 5000 }, res => {
      let d = ''; res.setEncoding('utf8'); res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.byteLength(d), ms: Date.now() - t0, title: DOC.pageTitle(d), csp: /sandbox/.test(res.headers['content-security-policy'] || ''), noScript: !/<script/i.test(d) }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: '시간 초과' }); });
    req.on('error', e => resolve({ status: 0, error: e.message }));
  });
}

// ---------- 텔레그램 ----------
let tgUsername = '';
async function tg(method, body) {
  if (!TG_TOKEN) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {})
    });
    const j = await r.json();
    if (!j.ok) console.error('Telegram 오류', method, j.description);
    return j;
  } catch (e) { console.error('Telegram 연결 실패', method, e.message); return null; }
}
async function tgSend(chatId, text) {
  const plain = text.replace(/\*\*(.+?)\*\*/g, '$1');
  for (let i = 0; i < plain.length; i += 4000) await tg('sendMessage', { chat_id: chatId, text: plain.slice(i, i + 4000) });
}

// 텔레그램으로 파일 보내기 (multipart). 성공하면 message_id
async function tgSendDoc(chatId, filename, content, caption, mime = 'text/html') {
  if (!TG_TOKEN) return null;
  try {
    const fd = new FormData();
    fd.append('chat_id', String(chatId));
    if (caption) fd.append('caption', caption.slice(0, 1000));
    fd.append('document', new Blob([content], { type: mime }), filename);
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendDocument`, { method: 'POST', body: fd });
    const j = await r.json();
    if (!j.ok) { console.error('Telegram 오류 sendDocument', j.description); return null; }
    return j.result.message_id;
  } catch (e) { console.error('Telegram 파일 전송 실패', e.message); return null; }
}
// 텔레그램에 올라온 파일 내려받기 (최대 1MB)
async function tgDownload(fileId) {
  const j = await tg('getFile', { file_id: fileId });
  if (!j || !j.ok || !j.result.file_path) return { error: '파일을 받을 수 없어요. 다시 올려 주세요.' };
  if (j.result.file_size > 1024 * 1024) return { error: '파일이 너무 커요 (1MB까지).' };
  try {
    const r = await fetch(`https://api.telegram.org/file/bot${TG_TOKEN}/${j.result.file_path}`);
    if (!r.ok) return { error: '파일을 받을 수 없어요. 다시 올려 주세요.' };
    return { text: await r.text() };
  } catch (e) { return { error: '파일을 받을 수 없어요. 네트워크를 확인해 주세요.' }; }
}

// ---------- 전문가가 기업 정보 문서 보기·묻기·고쳐 올리기 ----------
// 상담 중인 기업의 문서만 다룰 수 있음. where: 답장할 대화(1:1 또는 팀방)의 chat id
function docTargetRoom(ex, msg, arg, teamRoom) {
  const active = roomsOfExpert(ex);
  const mapped = msg.reply_to_message && S.dmMap[`${msg.chat.id}:${msg.reply_to_message.message_id}`];
  const n = parseInt(arg, 10);
  const room = (mapped && roomById(mapped)) || (teamRoom && active.includes(teamRoom) ? teamRoom : null) || (n > 0 ? active[n - 1] : null) || (active.length === 1 ? active[0] : null);
  if (!room) return { error: active.length ? `상담이 ${active.length}개예요. /rooms 의 번호를 붙여 주세요 (예: /info 2), 또는 그 기업 메시지에 답장으로 보내 주세요.` : '진행 중인 상담이 없어요. 기업 정보 문서는 상담 중에만 볼 수 있어요.' };
  if (!active.includes(room)) return { error: '이미 종료된 상담이에요. 기업 정보 문서는 상담 중에만 다룰 수 있어요.' };
  return { room, org: orgById(room.orgId) };
}
async function sendDocToExpert(ex, msg, arg, teamRoom) {
  const t = docTargetRoom(ex, msg, arg, teamRoom); if (t.error) return tgSend(msg.chat.id, t.error);
  const cur = docCurrent(t.org);
  const caption = `${t.org.name} 기업 정보 문서 v${cur.n} (${new Date(cur.at).toLocaleDateString('ko-KR')} · ${byLabel(cur.by)})\n고칠 내용이 있으면 이 파일을 수정해서 이 대화에 다시 올려 주세요. 파일 설명(캡션)에 바꾼 이유를 적으면 기업에 함께 보여요. 기업이 확인하고 승인하면 반영돼요.`;
  const id = await tgSendDoc(msg.chat.id, docFileName(t.org, cur), DOC.wrapDocument(`${t.org.name} 기업 정보`, cur.html, `v${cur.n}`), caption);
  if (!id) return tgSend(msg.chat.id, '파일을 보내지 못했어요. 잠시 뒤 다시 시도해 주세요.');
  S.dmMap[`${msg.chat.id}:${id}`] = t.room.id;
  (S.docSent = S.docSent || {})[`${msg.chat.id}:${id}`] = cur.id; save();
}
async function receiveDocFromExpert(ex, msg, teamRoom) {
  const d = msg.document;
  if (!/\.html?$/i.test(d.file_name || '') && d.mime_type !== 'text/html') return tgSend(msg.chat.id, 'HTML 파일(.html)만 올릴 수 있어요. /info 로 받은 파일을 고쳐서 올려 주세요.');
  const t = docTargetRoom(ex, msg, (msg.caption || '').match(/^\s*(\d+)\b/)?.[1], teamRoom); if (t.error) return tgSend(msg.chat.id, t.error);
  const f = await tgDownload(d.file_id); if (f.error) return tgSend(msg.chat.id, f.error);
  const html = DOC.sanitizeHtml(f.text);
  if (!html) return tgSend(msg.chat.id, '파일에서 문서 내용을 찾지 못했어요. 내용이 <body> 안에 있는지 확인해 주세요.');
  const cur = docCurrent(t.org);
  if (html === cur.html) return tgSend(msg.chat.id, '현재 문서와 내용이 같아요. 고친 부분이 없는 것 같아요.');
  const sentKey = msg.reply_to_message && `${msg.chat.id}:${msg.reply_to_message.message_id}`;
  const basedOn = (sentKey && S.docSent && S.docSent[sentKey]) || cur.id;
  const note = str((msg.caption || '').replace(/^\s*\d+\s*/, ''), 200);
  const v = addVersion(t.org, { html, by: { kind: 'expert', name: ex.name, id: ex.id }, note: note || '전문가 수정안', status: 'pending', basedOn });
  addMsg(t.room, { from: 'sys', text: `${ex.name} 전문가가 기업 정보 문서 수정안(v${v.n})을 올렸어요. "기업 정보 문서"에서 확인하고 승인하면 반영돼요.${note ? ' 메모: ' + note : ''}` });
  const stale = basedOn !== cur.id ? ` 참고: v${(docVersion(t.org, basedOn) || {}).n || '?'}를 바탕으로 고친 안인데, 그사이 문서가 v${cur.n}으로 바뀌었어요. 기업이 비교해서 판단해요.` : '';
  return tgSend(msg.chat.id, `"${roomLabel(t.room)}"에 기업 정보 문서 수정안 v${v.n}을 올렸어요. 기업이 승인하면 알려 드릴게요.${stale}`);
}
async function answerAboutOrg(ex, msg, arg, teamRoom) {
  const tt = docTargetRoom(ex, msg, arg, teamRoom);
  if (tt.error || !tt.org) return answerAboutOrgInner(ex, msg, arg, teamRoom);
  return ACT.run({ orgId: tt.org.id, roomId: tt.room && tt.room.id, roomName: tt.room && tt.room.name, botId: 'expert_ask', member: { k: 'x:' + ex.id, kind: 'expert', name: ex.name + ' (전문가)' } }, () => answerAboutOrgInner(ex, msg, arg, teamRoom));
}
async function answerAboutOrgInner(ex, msg, arg, teamRoom) {
  const q = arg.replace(/^\d+\s*/, '').trim();
  if (!q) return tgSend(msg.chat.id, '물어볼 내용을 적어 주세요. 예: /ask 이 기업의 주요 고객은?');
  const t = docTargetRoom(ex, msg, arg, teamRoom); if (t.error) return tgSend(msg.chat.id, t.error);
  const system = `당신은 함께봇입니다. 사람 전문가가 상담 중인 기업에 대해 묻습니다. 아래 기업 정보와 이 상담방의 최근 대화에 있는 내용만으로 답하세요. 없는 내용은 "기업 정보 문서에 없어요"라고 말하고, 기업에 직접 물어보라고 권하세요. 추측하지 마세요. 짧게, 한국어로, 서식 없이.`;
  const hist = t.room.msgs.filter(m => m.from !== 'sys').slice(-20).map(m => `${m.from === 'me' ? '기업' : m.name || (BOTS.find(b => b.id === m.from) || {}).name || '봇'}: ${m.text.slice(0, 500)}`).join('\n');
  const r = await callClaude(system, `[기업 정보]\n${orgContext(t.org)}\n\n[상담방 최근 대화]\n${hist || '(없음)'}\n\n[전문가 질문]\n${q}`, 1200);
  return tgSend(msg.chat.id, r.error ? `${r.error}\n/info 로 기업 정보 문서를 받아 직접 볼 수 있어요.` : `[${t.org.name} 정보 · 함께봇]\n${r.text}`);
}

// ---------- 사람 전문가 ----------
// buttons: [[{text, callback_data}]] — 마지막 메시지 조각에 텔레그램 버튼을 붙임. 성공하면 마지막 message_id 반환
async function dmExpert(ex, room, text, buttons) {
  if (!ex.tgChatId) return false;
  const org = orgById(room.orgId) || {};
  const plain = `[${org.name || '기업'} · ${room.name}]\n${text}`.replace(/\*\*(.+?)\*\*/g, '$1');
  let ok = false;
  for (let i = 0; i < plain.length; i += 4000) {
    const last = i + 4000 >= plain.length;
    const j = await tg('sendMessage', { chat_id: ex.tgChatId, text: plain.slice(i, i + 4000), ...(last && buttons ? { reply_markup: { inline_keyboard: buttons } } : {}) });
    if (j && j.ok) { ok = j.result.message_id; S.dmMap[`${ex.tgChatId}:${j.result.message_id}`] = room.id; }
  }
  const keys = Object.keys(S.dmMap); if (keys.length > 5000) for (const k of keys.slice(0, 2000)) delete S.dmMap[k];
  save();
  return ok;
}
async function callExpert(room, ex, question, opt = {}) {
  room.humans = room.humans || [];
  const fresh = !room.humans.includes(ex.id);
  if (fresh) {
    room.humans.push(ex.id);
    room.consults = room.consults || {};
    // 단가는 상담이 시작되는 순간 고정. 잔액 부족을 알고 수락한 상담은 '잔액 소진' 경고를 다시 보내지 않음
    room.consults[ex.id] = { startAt: Date.now(), rate: opt.rate || ex.rate, warned: !!opt.accepted };
    addMsg(room, { from: 'sys', text: opt.joined ? `승인에 따라 ${ex.name} 전문가가 상담에 참여했어요 (시간당 ${opt.rate}토큰)` : opt.accepted ? `${ex.name} 전문가가 잔액이 부족한 것을 확인하고 상담을 수락했어요 (시간당 ${opt.rate || ex.rate}토큰)` : `${ex.name} 전문가를 호출했어요 (시간당 ${ex.rate}토큰)` });
  }
  if (opt.joined) {
    const org = orgById(room.orgId) || {};
    ensureFunds(org, opt.rate);
    const low = org.wallet < opt.rate ? `\n주의: 이 기업의 잔액은 ${org.wallet}토큰으로 1시간 단가보다 적어요 (약 ${fmtMin(coverMinutes(org.wallet, opt.rate))} 상담분).` : '';
    const text = `기업이 ${ex.name}님의 참여를 승인했어요. 지금부터 상담 시간이 계산돼요 (시간당 ${opt.rate}토큰).${low}\n팀방에서 /send 로 기업에 보낼 수 있어요. 마칠 때는 /end`;
    const g = room.xg && S.expertGroups[room.xg];
    if (g && g.members.includes(ex.id)) tgSend(room.xg, text); else dmExpert(ex, room, text);
    return;
  }
  if (opt.accepted) {
    const ok = await dmExpert(ex, room, `상담을 시작했어요. 위 요청 메시지나 이 메시지에 "답장"하면 기업 채팅방에 전달돼요. 상담을 마치려면 /end`);
    if (!ok) addMsg(room, { from: 'sys', text: `${ex.name} 전문가에게 텔레그램 메시지를 보내지 못했어요` });
    return;
  }
  if (question) addMsg(room, { from: 'me', text: question });
  const o = orgById(room.orgId) || {};
  const intro = fresh ? `상담 요청이 왔어요. (시간당 ${ex.rate}토큰)\n기업: ${o.name || '-'}${o.mission ? '\n소셜미션: ' + o.mission : ''}\n\n` : '';
  const ok = await dmExpert(ex, room, `${intro}${question || '상담을 요청했어요. 이 메시지에 답장해 주세요.'}\n\n— 이 메시지에 "답장"하면 기업 채팅방에 전달돼요. 상담을 마치려면 /end`);
  if (!ok) addMsg(room, { from: 'sys', text: `${ex.name} 전문가에게 텔레그램 메시지를 보내지 못했어요` });
}
// ---------- 잔액 부족 시: 전문가에게 먼저 묻기 ----------
// room.pending = [{id, expertId, at, rate, msgId}] — 전문가가 수락하면 상담 시작, 사양하면 기업에 알림
const fmtMin = m => m >= 60 ? `${Math.floor(m / 60)}시간${m % 60 ? ' ' + (m % 60) + '분' : ''}` : `${m}분`;
const coverMinutes = (wallet, rate) => rate ? Math.floor(wallet / rate * 60) : 0;
async function requestCall(room, ex, question) {
  room.pending = room.pending || [];
  if (room.pending.some(p => p.expertId === ex.id)) return '이미 이 전문가의 수락을 기다리고 있어요';
  const org = orgById(room.orgId) || {};
  const req = { id: newId('q'), expertId: ex.id, at: Date.now(), rate: ex.rate };
  room.pending.push(req);
  addMsg(room, { from: 'sys', text: `잔액(${org.wallet}토큰)이 ${ex.name} 전문가의 1시간 단가(${ex.rate}토큰)보다 적어서, 먼저 전문가에게 수락 여부를 물었어요` });
  if (question) addMsg(room, { from: 'me', text: question });
  const cover = coverMinutes(org.wallet, ex.rate);
  const msgId = await dmExpert(ex, room,
    `상담 요청 — 잔액 부족 주의\n` +
    `이 기업의 상담 토큰 잔액은 ${org.wallet}개로, 시간당 단가 ${ex.rate}토큰보다 적어요.` +
    (org.wallet > 0 ? ` 잔액으로는 약 ${fmtMin(cover)} 상담분만 보낼 수 있어요.` : ' 지금은 토큰을 받을 수 없어요.') +
    `\n상담이 끝난 뒤 토큰을 다 받지 못할 수 있어요. 기업이 충전한 뒤 나중에 보낼 수는 있어요.\n\n` +
    `기업: ${org.name || '-'}${org.mission ? '\n소셜미션: ' + org.mission : ''}\n\n${question || '(질문 없이 상담 요청)'}\n\n그래도 상담하시겠어요?`,
    [[{ text: '수락하고 상담하기', callback_data: 'a:' + req.id }, { text: '이번엔 사양', callback_data: 'd:' + req.id }]]);
  if (!msgId) { room.pending = room.pending.filter(p => p !== req); addMsg(room, { from: 'sys', text: `${ex.name} 전문가에게 텔레그램 메시지를 보내지 못했어요` }); return null; }
  req.msgId = msgId; save(); emit('room', { roomId: room.id }, room.orgId);
  return null;
}
function findRequest(reqId) {
  for (const r of S.rooms) { const q = (r.pending || []).find(p => p.id === reqId); if (q) return { room: r, req: q }; }
  return null;
}
async function answerRequest(ex, reqId, accept) {
  const f = findRequest(reqId);
  if (!f || f.req.expertId !== ex.id) return '이미 처리됐거나 취소된 요청이에요.';
  const { room, req } = f;
  room.pending = room.pending.filter(p => p !== req);
  if (req.msgId) tg('editMessageReplyMarkup', { chat_id: ex.tgChatId, message_id: req.msgId, reply_markup: { inline_keyboard: [] } });
  if (accept) { await callExpert(room, ex, '', { accepted: true, rate: req.rate }); return `"${roomLabel(room)}" 상담을 수락했어요.`; }
  addMsg(room, { from: 'sys', text: `${ex.name} 전문가가 이번 상담을 사양했어요. 토큰을 충전한 뒤 다시 호출하거나 다른 전문가를 찾아 주세요.` });
  return `"${roomLabel(room)}" 요청을 사양했어요.`;
}
async function handleCallback(cq) {
  if (String(cq.data || '').startsWith('st|')) return handleStoryCallback(cq);
  const dm = String(cq.data || '').match(/^at\|(am|pm|off|day|ot|xo|xl)\|(\d{4}-\d{2}-\d{2})$/);
  if (dm) { await tg('answerCallbackQuery', { callback_query_id: cq.id }); return attDayButton(cq, dm[1], dm[2]); }
  const lm = String(cq.data || '').match(/^at\|link\|(on|off)$/);
  if (lm) { // [출근 링크 켜기]·[끄기]
    await tg('answerCallbackQuery', { callback_query_id: cq.id });
    const u = userByTg(cq.from.id), org = u && orgById(u.orgId), on = lm[1] === 'on'; if (!org || !cq.message) return;
    setAttLink(org, u, on, 'telegram');
    return tg('sendMessage', { chat_id: cq.message.chat.id, text: on ? '출근 링크를 켰어요. 오전 9시(일정표에 출근 시간을 정했으면 그 시간)에 보내 드려요.\n켠 시각이 기업 로그에 남아요.' : '출근 링크를 껐어요. 출근·반차·급휴가 링크를 보내지 않아요. 출근할 때는 "출근"이나 /attend 를 보내 주세요.\n평일 오후 6시까지 출근·반차·휴가 기록이 없으면 무단 결근으로 기록돼요.\n끈 시각이 기업 로그에 남아요.', reply_markup: { inline_keyboard: [[linkBtn(u)]] } });
  }
  if (/^at\|(in|out)$/.test(cq.data || '')) { // /attend의 [출근]·[퇴근] 버튼
    await tg('answerCallbackQuery', { callback_query_id: cq.id });
    return cq.message && attPrivate({ chat: cq.message.chat, from: cq.from, text: '/' + cq.data.slice(3), btn: true });
  }
  const ex = expertByChat(cq.message && cq.message.chat.id);
  const [kind, id] = String(cq.data || '').split(':');
  let text = '처리할 수 없는 버튼이에요.';
  if (ex && (kind === 'a' || kind === 'd')) text = await answerRequest(ex, id, kind === 'a');
  else if (ex && kind === 'k') { // 잔액 소진 경고에서 '계속하기'
    const room = roomById(id); if (room && room.consults && room.consults[ex.id]) text = '계속 상담해요. 끝나면 /end';
    tg('editMessageReplyMarkup', { chat_id: ex.tgChatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
  } else if (ex && kind === 'e') { // 잔액 소진 경고에서 '여기서 마치기'
    const room = roomById(id);
    tg('editMessageReplyMarkup', { chat_id: ex.tgChatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
    if (room && (room.humans || []).includes(ex.id)) { await endConsult(room, ex, '전문가'); text = `"${roomLabel(room)}" 상담을 마쳤어요.`; }
    else text = '이미 종료된 상담이에요.';
  }
  await tg('answerCallbackQuery', { callback_query_id: cq.id });
  if (cq.message) tgSend(cq.message.chat.id, text);
}
// 1분마다: 상담 중 '시간 × 단가'가 기업 잔액에 닿으면 전문가에게 한 번 알리고 계속할지 고르게 함
function checkBalances() {
  for (const room of S.rooms) for (const [exId, c] of Object.entries(room.consults || {})) {
    if (c.warned) continue;
    const org = orgById(room.orgId), ex = expertById(exId); if (!org || !ex) continue;
    const minutes = Math.round((Date.now() - c.startAt) / 60000);
    if (minutes < 1 || suggestTokens(minutes, c.rate) < org.wallet) continue;
    if (unlimitedActive(org)) { ensureFunds(org, suggestTokens(minutes, c.rate) + c.rate); continue; } // 무제한이면 경고 대신 조용히 채움
    c.warned = true; save();
    addMsg(room, { from: 'sys', text: `상담 ${minutes}분이 지나 계산 토큰이 잔액(${org.wallet}개)에 닿았어요. ${ex.name} 전문가에게 알렸어요.` });
    dmExpert(ex, room, `알림: 상담 ${minutes}분이 지나 단가 기준 토큰이 이 기업의 잔액(${org.wallet}개)에 닿았어요. 이후 시간은 토큰을 받지 못할 수 있어요.\n계속할지 정해 주세요.`,
      [[{ text: '계속하기', callback_data: 'k:' + room.id }, { text: '여기서 마치기', callback_data: 'e:' + room.id }]]);
  }
}
setInterval(checkBalances, 60000).unref();
module.exports = { checkBalances }; // 테스트용

async function endConsult(room, ex, by) {
  room.humans = (room.humans || []).filter(id => id !== ex.id);
  const g = room.xg && S.expertGroups[room.xg];
  if (g && !room.humans.some(id => g.members.includes(id))) setTimeout(() => detachTeam(room, '팀방 전문가의 상담이 모두 끝나서'), 0);
  const c = (room.consults || {})[ex.id] || { startAt: Date.now(), rate: ex.rate };
  if (room.consults) delete room.consults[ex.id];
  const minutes = Math.max(1, Math.round((Date.now() - c.startAt) / 60000));
  const suggested = suggestTokens(minutes, c.rate);
  // pay: 이 메시지에 '토큰 보내기' 카드가 붙고, 한 번 처리하면 paid에 수량이 기록됨
  addMsg(room, { from: 'sys', text: `${ex.name} 전문가와의 상담이 종료됐어요${by ? ' (' + by + ')' : ''} · 상담 ${minutes}분`, pay: { expertId: ex.id, paid: null, minutes, rate: c.rate, suggested } });
  if (by !== '전문가') dmExpert(ex, room, `기업이 상담을 종료했어요. 상담 ${minutes}분 · 단가 기준 ${suggested}토큰. 기업이 토큰을 보내면 알려 드릴게요.`);
}
const roomLabel = r => `${(orgById(r.orgId) || {}).name || '기업'} · ${r.name}`;
async function handleExpertDM(ex, msg, cmd) {
  const active = roomsOfExpert(ex);
  const mapped = msg.reply_to_message && S.dmMap[`${msg.chat.id}:${msg.reply_to_message.message_id}`];
  const room = (mapped && roomById(mapped)) || (active.length === 1 ? active[0] : null);
  if (cmd === 'end') {
    if (!room) return tgSend(msg.chat.id, active.length ? '어느 상담을 마칠지 모르겠어요. 해당 기업 메시지에 답장으로 /end 를 보내 주세요.' : '진행 중인 상담이 없어요.');
    if (!active.includes(room)) return tgSend(msg.chat.id, '이미 종료된 상담이에요.');
    await endConsult(room, ex, '전문가');
    return tgSend(msg.chat.id, `"${roomLabel(room)}" 상담을 마쳤어요. 기업이 토큰을 보내면 알려 드릴게요.`);
  }
  if (cmd === 'balance') return tgSend(msg.chat.id, `받은 상담 토큰 잔액: ${ex.balance}개\n정산은 운영자에게 문의해 주세요.`);
  if (cmd === 'accept' || cmd === 'decline') {
    const mine = S.rooms.flatMap(r => (r.pending || []).filter(p => p.expertId === ex.id).map(p => ({ r, p })));
    const pick = (mapped && mine.find(x => x.r.id === mapped)) || (mine.length === 1 ? mine[0] : null);
    if (!pick) return tgSend(msg.chat.id, mine.length ? '여러 요청이 기다리고 있어요. 해당 요청 메시지의 버튼을 눌러 주세요.' : '기다리는 상담 요청이 없어요.');
    return tgSend(msg.chat.id, await answerRequest(ex, pick.p.id, cmd === 'accept'));
  }
  if (cmd === 'login') {
    const code = crypto.randomBytes(4).toString('hex').toUpperCase();
    for (const k in S.expertLogins) if (S.expertLogins[k].expertId === ex.id || S.expertLogins[k].exp < Date.now()) delete S.expertLogins[k];
    S.expertLogins[code] = { expertId: ex.id, exp: Date.now() + 10 * 60000 }; save();
    const link = PUBLIC_URL ? `\n${PUBLIC_URL.replace(/\/$/, '')}/expert?code=${code}` : '';
    return tgSend(msg.chat.id, `전문가 프로필 페이지 로그인 코드: ${code}\n10분 안에 웹의 /expert 페이지에 입력해 주세요.${link}\n(이 코드는 다른 사람에게 알려 주지 마세요)`);
  }
  if (cmd === 'rate') {
    const n = Number(msg.text.split(/\s+/)[1]);
    if (!Number.isInteger(n) || n < 1 || n > RATE_MAX) return tgSend(msg.chat.id, `시간당 토큰을 1~${RATE_MAX} 사이 정수로 적어 주세요. 예: /rate 5`);
    ex.rate = n; save(); emit('room', {}, '*');
    return tgSend(msg.chat.id, `시간당 ${n}토큰으로 정했어요. 진행 중인 상담은 호출 때 단가가 그대로 적용돼요.`);
  }
  if (cmd === 'off' || cmd === 'on') {
    ex.available = cmd === 'on'; save(); emit('room', {}, '*');
    return tgSend(msg.chat.id, ex.available ? '이제 기업이 호출할 수 있어요.' : '상담 받기를 잠시 껐어요. 기업 목록에 "지금은 상담 불가"로 보여요. 다시 켜려면 /on');
  }
  if (cmd === 'rooms') return tgSend(msg.chat.id, active.length ? '진행 중인 상담\n' + active.map((r, i) => `${i + 1}. ${roomLabel(r)}`).join('\n') + '\n\n/info 번호 로 그 기업의 정보 문서를 받을 수 있어요.' : '진행 중인 상담이 없어요.');
  if (cmd === 'info') return sendDocToExpert(ex, msg, msg.text.split(/\s+/)[1] || '');
  if (cmd === 'ir' || cmd === 'irc') return handleIrCmd(ex, msg, cmd, msg.text.replace(/^\/\w+(@\w+)?\s*/, ''), null);
  if (cmd === 'ask') return answerAboutOrg(ex, msg, msg.text.replace(/^\/ask(@\w+)?\s*/i, ''));
  if (!room) return tgSend(msg.chat.id, active.length ? `진행 중인 상담이 ${active.length}개예요. 답할 기업의 메시지를 길게 눌러 "답장"으로 보내 주세요.` : '진행 중인 상담이 없어요. 기업이 호출하면 여기로 메시지가 와요.');
  if (!active.includes(room)) {
    if ((room.pending || []).some(p => p.expertId === ex.id)) return tgSend(msg.chat.id, '아직 수락하지 않은 요청이에요. 요청 메시지의 "수락하고 상담하기" 버튼을 먼저 눌러 주세요.');
    return tgSend(msg.chat.id, '이미 종료된 상담이에요.');
  }
  addMsg(room, { from: 'hx', expertId: ex.id, name: ex.name, text: msg.text });
  if (room.tgChatId) tgSend(room.tgChatId, `[${ex.name} 전문가]\n${msg.text}`);
}

// ---------- 전문가 팀방 ----------
// 전문가 여럿이 들어 있는 텔레그램 그룹. 일반 대화는 전문가끼리만 보고(기업에 안 감), 명령으로 기업 방에 전달.
const TEAM_HELP = `전문가 팀방 사용법
이 방의 일반 대화는 전문가끼리만 보여요. 기업에는 아래 명령으로 보낸 내용만 전달돼요.
/rooms — 팀방 전문가들이 맡은 상담 목록
/use 번호 — 그 상담을 이 팀방에 연결 (기업 방의 새 메시지가 여기 보임)
/send 내용 — 연결된 상담의 기업에게 보내기 (/s 로 줄여 써도 돼요)
   다른 메시지에 "답장"으로 /send 를 보내면 그 메시지 내용을 보내요
/ir · /irc 장번호 내용 — 연결된 기업의 IR 자료 보기·코멘트
/info — 연결된 기업의 정보 문서(HTML) 받기 · 고친 파일을 여기 올리면 기업이 확인 후 반영
/ask 질문 — 기업 정보 문서를 바탕으로 함께봇에게 묻기
/join 하고 싶은 말 — 호출되지 않은 상담에 참여 요청 (기업이 승인하면 참여)
   /join 번호 하고 싶은 말 — /rooms 목록의 다른 상담에 요청
/end — 내 상담 종료
/detach — 연결 해제
기업에 보낼 수 있는 사람은 그 상담에 호출됐거나 참여 승인을 받은 전문가뿐이에요.`;
const teamRooms = g => S.rooms.filter(r => (r.humans || []).some(id => g.members.includes(id)));
function detachTeam(room, why) {
  const gid = room.xg; if (!gid) return;
  room.xg = null;
  const g = S.expertGroups[gid]; if (g && g.roomId === room.id) g.roomId = null;
  save();
  addMsg(room, { from: 'sys', text: '전문가 팀방 연결이 해제됐어요' });
  tgSend(gid, `${why ? why + ' ' : ''}"${roomLabel(room)}" 연결을 해제했어요.`);
}
async function handleTeam(msg, ex, cmd, arg) {
  const chat = msg.chat;
  const g = S.expertGroups[chat.id] || (S.expertGroups[chat.id] = { title: chat.title || '전문가 팀방', members: [], roomId: null, list: [] });
  if (!ex) { if (cmd) tgSend(chat.id, '전문가 팀방이에요. 등록된 전문가만 명령을 쓸 수 있어요.'); return; }
  if (!g.members.includes(ex.id)) { g.members.push(ex.id); save(); }
  if (!cmd) return; // 전문가끼리의 대화는 기업에 보내지 않음
  const room = g.roomId && roomById(g.roomId);
  const active = r => r && (r.humans || []).includes(ex.id);

  if (cmd === 'team' || cmd === 'help' || cmd === 'start') return tgSend(chat.id, `${ex.name}님을 팀방 멤버로 등록했어요.\n\n${TEAM_HELP}`);
  if (cmd === 'rooms') {
    const list = teamRooms(g); g.list = list.map(r => r.id); save();
    if (!list.length) return tgSend(chat.id, '팀방 전문가들이 맡은 상담이 없어요. 기업이 전문가를 호출하면 여기에 보여요.');
    return tgSend(chat.id, '진행 중인 상담\n' + list.map((r, i) => `${i + 1}. ${roomLabel(r)} — ${(r.humans || []).map(id => (expertById(id) || {}).name).filter(Boolean).join(', ')}${r.id === g.roomId ? ' (연결됨)' : ''}`).join('\n') + '\n\n/use 번호 로 연결하세요.');
  }
  if (cmd === 'use') {
    const n = parseInt(arg, 10), target = roomById(g.list[n - 1]);
    if (!target) return tgSend(chat.id, '번호가 맞지 않아요. 먼저 /rooms 로 목록을 확인해 주세요.');
    if (!active(target)) return tgSend(chat.id, '내가 호출된 상담만 연결할 수 있어요.');
    if (target.tgChatId === chat.id) return tgSend(chat.id, '이 그룹은 기업 방과 연결된 그룹이라 팀방으로 쓸 수 없어요.');
    if (room && room !== target) detachTeam(room);
    if (target.xg && target.xg !== chat.id) detachTeam(target, '다른 팀방이 이 상담을 연결해서');
    target.xg = chat.id; g.roomId = target.id; save();
    addMsg(target, { from: 'sys', text: `전문가 팀방(텔레그램 "${g.title}")이 이 상담에 연결됐어요. 팀방의 전문가들이 이 방의 대화를 함께 보고 의논한 뒤 답해요.` }, { fromTeam: true });
    const recent = target.msgs.filter(m => m.from !== 'sys').slice(-5).map(m => `${msgLabel(m)} ${m.text.slice(0, 300)}`).join('\n\n');
    return tgSend(chat.id, `"${roomLabel(target)}" 상담을 연결했어요. 이제 기업 방의 새 메시지가 여기 보여요.\n\n최근 대화\n${recent || '(없음)'}\n\n기업에 보내려면 /send 내용`);
  }
  if (cmd === 'detach') { if (!room) return tgSend(chat.id, '연결된 상담이 없어요.'); return detachTeam(room); }
  if (cmd === 'info') return sendDocToExpert(ex, msg, arg, room);
  if (cmd === 'ir' || cmd === 'irc') return handleIrCmd(ex, msg, cmd, arg, room ? orgById(room.orgId) : null);
  if (cmd === 'ask') return answerAboutOrg(ex, msg, arg, room);
  if (cmd === 'join') {
    // /join [번호] [하고 싶은 말] — 번호가 없으면 이 팀방에 연결된 상담
    const m = arg.match(/^(\d+)\s*([\s\S]*)$/);
    const target = m ? roomById(g.list[parseInt(m[1], 10) - 1]) : room;
    const note = str(m ? m[2] : arg, 300);
    if (!target) return tgSend(chat.id, m ? '번호가 맞지 않아요. 먼저 /rooms 로 목록을 확인해 주세요.' : '연결된 상담이 없어요. /rooms 로 번호를 확인한 뒤 /join 번호 로 요청해 주세요.');
    if (active(target)) return tgSend(chat.id, '이미 이 상담에 참여하고 있어요.');
    if (!ex.rate) return tgSend(chat.id, '시간당 토큰을 먼저 정해 주세요. 1:1 대화에서 /rate 숫자 또는 /login');
    if (!ex.available) return tgSend(chat.id, '상담 받기가 꺼져 있어요. 1:1 대화에서 /on 으로 켠 뒤 요청해 주세요.');
    if (target.msgs.some(x => x.join && x.join.expertId === ex.id && !x.join.status)) return tgSend(chat.id, '이미 참여 요청을 보냈어요. 기업의 답을 기다려 주세요.');
    addMsg(target, { from: 'sys', text: `${ex.name} 전문가(${ex.field})가 이 상담에 참여하고 싶어 해요. 승인하면 시간당 ${ex.rate}토큰으로 상담 시간이 따로 계산돼요.`,
      join: { expertId: ex.id, name: ex.name, field: ex.field, desc: ex.desc, career: ex.career, rate: ex.rate, note, status: null, teamId: chat.id } }, { fromTeam: true });
    return tgSend(chat.id, `"${roomLabel(target)}" 기업에 ${ex.name}님의 참여 요청을 보냈어요 (시간당 ${ex.rate}토큰). 기업이 승인하면 알려 드릴게요.`);
  }

  // 보낼 상담: 연결된 상담, 없으면 내가 맡은 상담이 하나일 때 그것
  const mine = S.rooms.filter(active);
  const target = room || (mine.length === 1 ? mine[0] : null);
  if (cmd === 'send' || cmd === 's') {
    if (!target) return tgSend(chat.id, mine.length ? '맡은 상담이 여러 개예요. /rooms 와 /use 번호 로 먼저 연결해 주세요.' : '내가 호출된 상담이 없어요.');
    if (!active(target)) return tgSend(chat.id, `${ex.name}님은 이 상담에 호출되지 않아서 보낼 수 없어요. 참여하고 싶다면 /join 으로 기업에 요청해 주세요.`);
    const rep = msg.reply_to_message;
    let text = arg, note = '';
    if (!text && rep && rep.text) {
      text = rep.text;
      const author = rep.from && expertByChat(rep.from.id);
      if (author && author !== ex) note = ` (${author.name} 전문가와 함께 정리)`;
    }
    if (!text) return tgSend(chat.id, '보낼 내용을 적어 주세요. 예: /send 서류는 통장사본과 급여대장이 필요해요');
    addMsg(target, { from: 'hx', expertId: ex.id, name: ex.name + note, text }, { fromTeam: true });
    if (target.tgChatId) tgSend(target.tgChatId, `[${ex.name} 전문가${note}]\n${text}`);
    for (const id of target.humans || []) { // 팀방에 없는 다른 담당 전문가에게도 알림
      if (id === ex.id || g.members.includes(id)) continue;
      const other = expertById(id); if (other) dmExpert(other, target, `${ex.name} 전문가: ${text}`);
    }
    return tgSend(chat.id, `"${roomLabel(target)}"에 보냈어요.`);
  }
  if (cmd === 'end') {
    if (!target || !active(target)) return tgSend(chat.id, '마칠 내 상담이 없어요.');
    await endConsult(target, ex, '전문가');
    return tgSend(chat.id, `${ex.name}님의 "${roomLabel(target)}" 상담을 마쳤어요. 기업이 토큰을 보내면 1:1 대화로 알려 드릴게요.`);
  }
  return tgSend(chat.id, `팀방에서 쓸 수 없는 명령이에요.\n\n${TEAM_HELP}`);
}

const EXPERT_CMDS = '/ir IR 자료 보기 · /irc 장번호 내용 IR 코멘트\n/info 기업 정보 문서 받기 · /ask 질문 기업 정보 묻기 · 고친 HTML 파일을 올리면 기업이 승인 후 반영\n/login 프로필 편집 · /rate 숫자 시간당 토큰 · /on /off 상담 받기 켜기·끄기\n/rooms 진행 중인 상담 · /end 상담 종료 · /balance 받은 토큰';
const HELP = () => `함께봇 사용법
/link 연결코드 — 이 대화(그룹 또는 1:1)를 웹앱 채팅방과 연결
/unlink — 연결 해제
/bots — 부를 수 있는 전문가 봇 목록
${BOTS.filter(b => !b.soon).map(b => `/${b.id} 요청내용 — ${b.name}에게 요청`).join('\n')}
@${tgUsername} 요청내용 — 이 방의 기본 봇에게 요청
봇의 메시지에 답장해도 대화가 이어집니다.
메시지에 답장으로 /kb 제목 — 그 내용을 기업 지식베이스에 저장
/end — 쓰고 있는 봇 끝내기 (출퇴근 봇은 계속 켜져 있어요) · /봇이름 end — 그 봇만 끝내기 · /봇이름 — 다시 시작
/in · /out (또는 "출근"·"퇴근") — 출퇴근 봇이 1:1 대화에서 위치(GPS)나 사무실 네트워크로 확인해요
연결코드는 웹앱 채팅방의 "텔레그램" 버튼에서 받을 수 있어요.`;

// ----- 봇 끝내기: /end(모두) · /봇이름 end(하나) -----
// room.tgOff = 이 방의 텔레그램에서 끝낸 봇 id. 끝낸 봇은 부르지 않은 말에 답하지 않고, /봇이름 으로 부르면 다시 시작
// /end는 출퇴근 봇을 빼고 끝냄 — 대화를 가로채지 않고, 모르는 사이 출근이 빠지면 안 되므로 끝낼 수 없음 (출근 링크만 각자 끔)
const END_RE = /^(end|stop|off|끝|끝내기|종료|그만)$/i;
const botOff = (room, id) => (room.tgOff || []).includes(id);
const ATT_NO_END = '출퇴근 봇은 끝낼 수 없어요. 출근 링크를 받지 않으려면 1:1 대화에서 /attend 를 보내고 [출근 링크 끄기]를 눌러 주세요.';
for (const r of S.rooms) if (r.tgOff) r.tgOff = r.tgOff.filter(x => x !== 'attend'); // 예전에 /attend end로 끝낸 것
for (const u of S.users) delete u.attOff;
function endBots(room, only) {
  if (only === 'attend') return ATT_NO_END;
  const ids = (only ? [only] : room.bots.filter(id => id !== 'attend')).filter(id => botById(id) && room.bots.includes(id) && !botOff(room, id));
  if (!ids.length) return only ? `${botById(only).name}은(는) 지금 쓰고 있지 않아요. 부르려면 /${only} 를 보내 주세요.` : '지금 쓰고 있는 봇이 없어요.';
  room.tgOff = [...(room.tgOff || []), ...ids]; save();
  return `${ids.map(id => botById(id).name).join(', ')}을(를) 끝냈어요. 부르기 전에는 이 대화에서 답하지 않아요.\n다시 쓰려면 ${ids.map(id => '/' + id).join(' · ')}`;
}
async function handleTelegram(msg) {
  if (!msg) return;
  // 어르신 이야기 봇: 연결 코드로 1:1 대화를 묶고, 묶인 어르신의 1:1 대화는 모두 이야기 봇이 받음 (음성·사진 포함)
  if (msg.chat && msg.chat.type === 'private') {
    // "/start 코드", 코드만, 링크를 누르지 않고 글로 붙여 넣은 경우(t.me/봇?start=코드) 모두 받음
    const cm = String(msg.text || '').trim().match(/^(?:\/start\s+)?(?:(?:https?:\/\/)?t\.me\/\w+\?start=)?([EJA][0-9A-F]{9})$/i), code = cm && cm[1].toUpperCase();
    if (code && code[0] === 'A') return attCode(msg, code);
    if (await attPrivate(msg)) return; // 위치 보내기·출근·퇴근 (어르신으로 연결된 대화에서도)
    if (code) return code[0] === 'E' ? bindElder(msg, code) : joinElder(msg, code);
    const el = elderByChat(msg.chat.id);
    if (/^\/end(@\w+)?$/i.test(String(msg.text || '').trim()) && !expertByChat(msg.chat.id)) { // 전문가의 /end는 상담 종료
      const room = roomByChat(msg.chat.id), waiting = S.attGeo[msg.from.id], story = el && !el.elder.paused;
      if (waiting) { delete S.attGeo[msg.from.id]; save(); }
      if (room) { addMsg(room, { from: 'tg', name: msg.from.first_name || '텔레그램 사용자', text: '/end', tgUid: msg.from.id }); const t = endBots(room); addMsg(room, { from: 'sys', text: t }); if (room.tgOff || !story) await geoDone(msg.chat.id, t); }
      if (story) return elderEnd(el.elder);
      return room ? null : geoDone(msg.chat.id, waiting ? '취소했어요.' : '지금 쓰고 있는 봇이 없어요.');
    }
    if (el) {
      const t = String(msg.text || '').trim(), sm = t.match(/^\/story(?:@\w+)?(?:\s+([\s\S]*))?$/i), linked = roomByChat(msg.chat.id);
      if (sm) return END_RE.test((sm[1] || '').trim()) ? elderEnd(el.elder) : elderResume(el.org, el.elder);
      if (el.elder.paused && menuOf(t)) el.elder.paused = false; // 예전 메뉴 버튼을 누르면 다시 시작
      // 다른 봇 명령과 (방과 연결된 대화의) 출근·퇴근은 이야기 봇이 가로채지 않음
      const other = (/^\//.test(t) && !/^\/(start|help|menu|stop|cancel)\b/i.test(t)) || (linked && ATT.actionOf(t));
      if (!el.elder.paused && !other) return handleElder(el.org, el.elder, msg);
      if (el.elder.paused && !linked && !/^\//.test(t) && !expertByChat(msg.chat.id)) return tgSend(msg.chat.id, '이야기 봇을 끝낸 상태예요. 다시 이야기하시려면 /story 를 눌러 주세요.');
    }
    if (S.elderJoins && S.elderJoins[msg.chat.id]) return joinElderName(msg);
  }
  if (msg.document) {
    // 전문가가 고친 기업 정보 문서(HTML)를 올린 경우: 1:1 대화 또는 전문가 팀방에서만
    const ex = expertByChat(msg.chat.type === 'private' ? msg.chat.id : msg.from.id);
    const g = msg.chat.type !== 'private' && S.expertGroups[msg.chat.id];
    if (ex && (msg.chat.type === 'private' || (g && g.members.includes(ex.id)))) return receiveDocFromExpert(ex, msg, g && g.roomId ? roomById(g.roomId) : null);
    if (msg.chat.type === 'private') return tgSend(msg.chat.id, '파일은 등록된 전문가만 올릴 수 있어요.');
    return;
  }
  if (!msg.text) return;
  const chat = msg.chat, isPrivate = chat.type === 'private';
  const name = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || msg.from.username || '텔레그램 사용자';
  const tgUid = msg.from.id;
  const text = msg.text.trim();

  let cmd = null, arg = text;
  const cm = text.match(/^\/([a-zA-Z0-9_]+)(?:@(\w+))?\s*([\s\S]*)$/);
  if (cm) {
    if (cm[2] && cm[2].toLowerCase() !== tgUsername.toLowerCase()) return; // 다른 봇에게 보낸 명령
    cmd = cm[1].toLowerCase(); arg = cm[3].trim();
  }

  // 관리자 답변 단톡 연결·처리
  if (cmd === 'adminlink') {
    const L = S.adminLink;
    if (isPrivate) return tgSend(chat.id, '관리자 답변 방은 그룹에서 연결해 주세요.');
    if (!L || L.code !== arg.toUpperCase() || L.exp < Date.now()) return tgSend(chat.id, '코드가 맞지 않거나 시간이 지났어요. 관리자 페이지에서 새 코드를 만들어 주세요.');
    if (roomByChat(chat.id) || S.expertGroups[chat.id]) return tgSend(chat.id, '기업 방이나 전문가 팀방으로 쓰는 그룹은 관리자 답변 방으로 쓸 수 없어요.');
    S.adminTg = { chatId: chat.id, title: chat.title || '', linkedAt: Date.now(), by: name }; S.adminLink = null; save(); emit('room', {}, '*');
    return tgSend(chat.id, `이 그룹을 관리자 답변 방으로 연결했어요. 기업이 질문 버튼으로 물으면 여기로 와요.\n${ADMIN_TG_HELP}`);
  }
  if (S.adminTg && chat.id === S.adminTg.chatId) return handleAdminGroup(msg, cmd, arg, name);
  if (cmd === 'expert') {
    if (!isPrivate) return tgSend(chat.id, '전문가 등록은 봇과의 1:1 대화에서 해 주세요.');
    const ex = S.experts.find(e => e.regCode && e.regCode === arg.toUpperCase());
    if (!ex) return tgSend(chat.id, '등록코드가 맞지 않아요. 운영자에게 코드를 다시 확인해 주세요.');
    for (const e of S.experts) if (e.tgChatId === chat.id && e !== ex) e.tgChatId = null;
    ex.tgChatId = chat.id; ex.regCode = null; save(); emit('room', {}, '*');
    return tgSend(chat.id, `${ex.name}님, 전문가로 등록됐어요 (${ex.field}).\n\n먼저 프로필과 시간당 토큰을 정해 주세요. 정하기 전에는 기업 목록에 보이지 않아요.\n· /login — 프로필 페이지 로그인 코드 받기\n· /rate 5 — 시간당 5토큰으로 바로 정하기\n\n기업이 호출하면 이 대화로 질문이 와요. 그 메시지에 "답장"하면 기업에 전달돼요.\n${EXPERT_CMDS}`);
  }
  // 기업 방과 연결되지 않은 그룹에서 전문가가 쓰면 '전문가 팀방'으로 동작
  if (!isPrivate && !roomByChat(chat.id)) {
    const sender = expertByChat(msg.from.id); // 텔레그램 1:1 chat id = 사용자 id
    const teamCmds = ['team', 'rooms', 'use', 'send', 's', 'end', 'detach', 'join', 'info', 'ask', 'ir', 'irc'];
    if (S.expertGroups[chat.id] && cmd !== 'link') return handleTeam(msg, sender, cmd, arg);
    if (sender && teamCmds.includes(cmd)) return handleTeam(msg, sender, cmd, arg);
  }
  if (cmd === 'link' && S.expertGroups[chat.id]) return tgSend(chat.id, '전문가 팀방은 기업 방과 연결할 수 없어요.');
  const ex = isPrivate && expertByChat(chat.id);
  if (ex && cmd !== 'start' && cmd !== 'help') return handleExpertDM(ex, msg, cmd);
  if (ex) return tgSend(chat.id, `${ex.name}님은 전문가로 등록돼 있어요 (시간당 ${ex.rate || '미설정'}토큰${ex.available ? '' : ' · 상담 꺼짐'}).\n기업 메시지에 "답장"하면 전달돼요.\n${EXPERT_CMDS}`);

  if (cmd === 'start' || cmd === 'help') return tgSend(chat.id, HELP());
  if (cmd === 'bots') return tgSend(chat.id, BOTS.map(b => `${b.soon ? '(준비 중) ' : '/' + b.id + ' '}${b.name} — ${b.tag}`).join('\n'));

  if (cmd === 'link') {
    const room = S.rooms.find(r => r.linkCode && r.linkCode === arg.toUpperCase());
    if (!room) return tgSend(chat.id, '연결코드가 맞지 않아요. 웹앱의 "텔레그램" 버튼에서 코드를 확인해 주세요.');
    for (const r of S.rooms) if (r.tgChatId === chat.id) { r.tgChatId = null; r.tgTitle = null; emit('room', { roomId: r.id }, r.orgId); }
    room.tgChatId = chat.id; room.tgTitle = chat.title || name; room.linkCode = null;
    addMsg(room, { from: 'sys', text: `텔레그램 "${room.tgTitle}"과(와) 연결됐어요` });
    return tgSend(chat.id, `웹앱 채팅방 "${roomLabel(room)}"과(와) 연결됐어요.\n${HELP()}`);
  }

  const room = roomByChat(chat.id);
  if (cmd === 'unlink') {
    if (!room) return tgSend(chat.id, '연결된 웹앱 채팅방이 없어요.');
    room.tgChatId = null; room.tgTitle = null;
    addMsg(room, { from: 'sys', text: '텔레그램 연결이 해제됐어요' });
    return tgSend(chat.id, '연결을 해제했어요.');
  }

  const mention = tgUsername && new RegExp('@' + tgUsername + '\\b', 'i');
  const replyToBot = msg.reply_to_message && msg.reply_to_message.from && msg.reply_to_message.from.username === tgUsername;
  if ((cmd === 'in' || cmd === 'out') && room) return runBot(room, 'attend', cmd === 'in' ? '출근' : '퇴근', { author: name, tgUid, source: 'telegram', chatId: chat.id });
  if (cmd === 'kb') {
    if (!room) return tgSend(chat.id, '이 대화는 아직 웹앱 채팅방과 연결되지 않았어요.');
    const src = msg.reply_to_message && (msg.reply_to_message.text || msg.reply_to_message.caption || '');
    if (!src) return tgSend(chat.id, '지식베이스에 저장할 메시지에 "답장"으로 /kb 제목 을 보내 주세요.');
    const body = src.replace(/^\[[^\]\n]{1,40}\]\n/, '');
    const it = kbSave(orgById(room.orgId), { title: arg || body.split('\n')[0], body, source: { roomId: room.id, via: 'telegram' } }, { name, k: 't:' + tgUid });
    return tgSend(chat.id, it.error ? it.error : `지식베이스에 저장했어요: #${it.n} ${it.title}\n웹앱 「지식베이스」에서 고치거나 찾을 수 있어요.`);
  }
  const endOne = cmd && botById(cmd) && END_RE.test(arg) ? cmd : null;
  if (cmd === 'end' || endOne) {
    if (!room) return tgSend(chat.id, '이 대화에서 쓰고 있는 봇이 없어요.');
    if (endOne === 'attend' && S.attGeo[tgUid]) delete S.attGeo[tgUid];
    addMsg(room, { from: 'tg', name, text, tgUid });
    const t = endBots(room, endOne); addMsg(room, { from: 'sys', text: t });
    return tgSend(chat.id, t);
  }
  let botId = null;
  if (cmd && botById(cmd)) {
    botId = cmd;
    if (room && botOff(room, cmd)) { // 끝낸 봇을 부르면 다시 시작. 요청 없이 부르기만 했으면 토큰을 쓰지 않음
      room.tgOff = room.tgOff.filter(x => x !== cmd); save();
      if (!arg) { const t = `${botById(cmd).name}을(를) 다시 시작했어요.`; addMsg(room, { from: 'tg', name, text, tgUid }); addMsg(room, { from: 'sys', text: t }); return tgSend(chat.id, t); }
    }
  }
  else if (cmd) return tgSend(chat.id, `"/${cmd}"는 없는 명령이에요.\n${HELP()}`);
  else if ((mention && mention.test(text)) || replyToBot || isPrivate) {
    let live = room ? room.bots.filter(id => botById(id) && !botOff(room, id)) : [];
    if (room && (room.tgOff || []).length && live.every(id => id === 'attend')) live = []; // 다른 봇을 모두 끝내면 출퇴근 봇은 "출근"·"퇴근"에만 답함
    botId = room ? live.find(id => !(id === 'sched' && room.schedAuto)) || (live.length && !SCHED.SCHED_RE.test(text) ? 'mkt' : live[0]) || (room.bots.some(id => botById(id)) ? null : 'mkt') : 'mkt';
    if (!botId && !ATT.actionOf(text)) { addMsg(room, { from: 'tg', name, text, tgUid }); forwardToExperts(room, `${name}: ${text}`); return tgSend(chat.id, `봇을 모두 끝낸 상태예요. 다시 쓰려면 ${room.bots.filter(id => botById(id)).map(id => '/' + id).join(' · ')}`); }
  }

  // 연결 안 된 대화: 어느 기업인지 알 수 없으므로 봇을 쓰지 않고 연결 방법만 안내
  if (!room) {
    if (botId) return tgSend(chat.id, `이 대화는 아직 웹앱 채팅방과 연결되지 않았어요.\n웹앱에 로그인 → 채팅방 → "텔레그램" 버튼에서 받은 코드로 /link 코드 를 보내 주세요.`);
    return;
  }

  const ask = (cmd ? arg : text.replace(mention || /$^/, '')).trim();
  addMsg(room, { from: 'tg', name, text, tgUid });
  forwardToExperts(room, `${name}: ${text}`);
  // 일정 봇이 있는 방: 일정 이야기로 보이는 메시지는 명령 없이도 알아서 반영 (아니면 조용히 넘어감)
  // 할 일 봇이 있는 방: 할 일로 보이는 말은 보낸 사람의 할 일로 반영 (일정 봇도 있으면 "할 일·todo"라고 쓴 것만)
  if (!botId && room.bots.includes('attend') && ATT.actionOf(text)) return runBot(room, 'attend', text, { author: name, tgUid, source: 'telegram', chatId: chat.id });
  const todoWord = /할\s*일|할일|todo|투두/i.test(text);
  if (!botId && room.bots.includes('todo') && !botOff(room, 'todo') && TODO.TODO_RE.test(text) && (todoWord || !room.bots.includes('sched') || room.schedAuto)) return runBot(room, 'todo', text, { author: name, tgUid, source: 'telegram', silent: true });
  if (!botId && room.bots.includes('sched') && !botOff(room, 'sched') && SCHED.SCHED_RE.test(text)) return runBot(room, 'sched', text, { author: name, tgUid, source: 'telegram', silent: true });
  if (botId) {
    if (!room.bots.includes(botId)) { room.bots.push(botId); addMsg(room, { from: 'sys', text: `${botById(botId).name}이(가) 텔레그램에서 호출돼 방에 들어왔어요` }); }
    const kind = botById(botId).kind;
    runBot(room, botId, ask || (kind === 'sched' ? '일정표 링크 보여 줘' : kind === 'todo' ? '할 일표 링크 보여 줘' : '자기소개를 해 주세요'), { author: name, tgUid, source: 'telegram' });
  }
}

async function pollTelegram() {
  const me = await tg('getMe');
  if (!me || !me.ok) { console.log('텔레그램: 토큰이 없거나 잘못돼 중계를 끕니다.'); return; }
  tgUsername = me.result.username;
  await tg('deleteWebhook', {});
  await tg('setMyCommands', { commands: [
    { command: 'help', description: '사용법' }, { command: 'bots', description: '전문가 봇 목록' }, { command: 'end', description: '쓰고 있는 봇 끝내기' },
    { command: 'link', description: '웹앱 채팅방과 연결' }, { command: 'unlink', description: '연결 해제' },
    ...BOTS.filter(b => !b.soon).map(b => ({ command: b.id, description: b.name })),
    { command: 'team', description: '(전문가) 이 그룹을 전문가 팀방으로' }, { command: 'send', description: '(전문가 팀방) 기업에게 보내기' }, { command: 'use', description: '(전문가 팀방) 상담 연결' }, { command: 'join', description: '(전문가 팀방) 상담 참여 요청' }, { command: 'info', description: '(전문가) 기업 정보 문서 받기' }, { command: 'ir', description: '(전문가) IR 자료 보기' }, { command: 'irc', description: '(전문가) IR 코멘트: 장번호 내용' }, { command: 'ask', description: '(전문가) 기업 정보 묻기' },
    { command: 'login', description: '(전문가) 프로필 페이지 로그인 코드' }, { command: 'rate', description: '(전문가) 시간당 토큰 정하기' }
  ] });
  console.log(`텔레그램: @${tgUsername} 으로 중계 시작`);
  let offset = S.tgOffset || 0;
  for (;;) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getUpdates?timeout=50&offset=${offset}`);
      const j = await r.json();
      if (j.ok) for (const u of j.result) {
        offset = u.update_id + 1; S.tgOffset = offset; save();
        if (u.callback_query) handleCallback(u.callback_query).catch(e => console.error(e));
        else handleTelegram(u.message).catch(e => console.error(e));
      } else { console.error('getUpdates', j.description); await new Promise(r => setTimeout(r, 5000)); }
    } catch (e) { await new Promise(r => setTimeout(r, 5000)); }
  }
}

// ---------- HTTP 도우미 ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const json = (res, code, obj, headers) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(headers || {}) }); res.end(JSON.stringify(obj)); };
const body = req => new Promise(ok => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch (_) { ok({}); } }); });
// ---------- 보안 봇 ----------
// 소유를 인증한 사이트만 점검. 매일 정한 시각에 자동, 결과는 「보안 점검 기록」(우리 기업만 보는 봇 게시판)에
const secList = org => S.secSites[org.id] || (S.secSites[org.id] = []);
const SEC_HELP = '· "사이트 등록 https://우리사이트.kr" — 사이트 추가 (최대 5곳)\n· "사이트 인증 확인해 줘" — 소유 인증 확인\n· "지금 점검해 줘" — 바로 점검 (사이트당 하루 5번까지)\n· "긴급 심화 점검" — 겉을 더 깊이 보는 능동 점검 (토큰을 더 써요, 확인 필요)\n· "점검 시각 7시" — 매일 자동 점검 시각 (한국 시간)\n· "사이트 목록" · "https://… 삭제"';
async function runSecurityBot(bot, room, org, text, ctx) {
  const list = secList(org);
  if (ctx.site) return runSecScan(bot, room, org, ctx);
  const um = text.match(/https?:\/\/[^\s<>"']+|(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?/i), site = um && SEC.normSite(um[0]);
  if (site && /삭제|빼|지워|그만/.test(text)) {
    const i = list.findIndex(x => x.site === site); if (i < 0) return { free: true, text: `${site}은(는) 등록된 사이트가 아니에요.` };
    list.splice(i, 1); save(); return { free: true, text: `${site}을(를) 점검 목록에서 뺐어요. 지난 점검 기록은 게시판에 남아 있어요.` };
  }
  if (site && /등록|추가|넣어|점검할/.test(text) || (site && !list.some(x => x.site === site) && !/점검|검사|검증/.test(text))) {
    if (list.some(x => x.site === site)) return { free: true, text: `${site}은(는) 이미 등록돼 있어요.${list.find(x => x.site === site).verified ? '' : ' 아직 소유 인증 전이에요. "사이트 인증 확인해 줘"라고 보내 주세요.'}` };
    if (list.length >= 5) return { free: true, text: '사이트는 5곳까지 등록할 수 있어요. 안 쓰는 사이트를 먼저 빼 주세요.' };
    const ck = await MARKET.checkUrl(site + '/'); if (ck.error) return { free: true, text: `${site}은(는) 점검할 수 없는 주소예요 (${ck.error}).` };
    const token = 'hb-verify-' + crypto.randomBytes(8).toString('hex');
    list.push({ site, token, verified: false, hour: list[0] ? list[0].hour : 6, addedBy: ctx.author || '기업방', addedAt: Date.now(), last: null });
    save();
    return { free: true, text: `${site}을(를) 등록했어요. 우리 기업 사이트인지 확인하려고 소유 인증을 받아요 (남의 사이트는 점검하지 않아요). 둘 중 하나를 해 주세요.\n\n① ${site}/.well-known/hamkkebot-verify.txt 파일을 만들고 이 값만 넣기:\n${token}\n\n② 첫 페이지 <head> 안에 넣기:\n<meta name="hamkkebot-verify" content="${token}">\n\n올린 뒤 "사이트 인증 확인해 줘"라고 보내 주세요.` };
  }
  if (/인증|확인/.test(text) && !/점검|검사|검증/.test(text)) {
    const todo = list.filter(x => !x.verified && (!site || x.site === site));
    if (!todo.length) return { free: true, text: list.length ? '인증할 사이트가 없어요. 모두 인증돼 있어요.' : '등록된 사이트가 없어요. "사이트 등록 https://…"부터 해 주세요.' };
    const out = [];
    for (const x of todo) { const v = await SEC.verify(x.site, x.token); if (v.ok) { x.verified = true; x.verifiedAt = Date.now(); x.how = v.how; out.push(`✓ ${x.site} 인증됐어요 (${v.how === 'file' ? '파일' : '메타 태그'}). 매일 ${x.hour}시에 자동으로 점검해요.`); } else out.push(`✗ ${x.site} 인증 값을 찾지 못했어요${v.error ? ` (${v.error})` : ''}. 파일이나 메타 태그에 ${x.token} 이 들어 있는지 확인해 주세요.`); }
    save(); return { free: true, text: out.join('\n') };
  }
  const hm = text.match(/(\d{1,2})\s*시/);
  if (hm && /시각|시간|매일|자동/.test(text) && !/지금/.test(text)) {
    const hr = +hm[1]; if (hr > 23) return { free: true, text: '0~23시 사이로 알려 주세요.' };
    for (const x of list) x.hour = hr; save();
    return { free: true, text: `매일 ${hr}시(한국 시간)에 인증된 사이트를 자동으로 점검할게요.` };
  }
  // 긴급 심화 점검: 공격은 하지 않는 더 깊은 능동 점검. 토큰을 많이 써서 두 단계로 확인
  if (/심화|긴급/.test(text) && /점검|검사|스캔/.test(text)) {
    const targets = list.filter(x => x.verified && (!site || x.site === site)), today = todayKst(), cost = costOf('security_deep');
    if (!targets.length) return { free: true, text: list.length ? '아직 소유 인증된 사이트가 없어요. 인증부터 해 주세요.' : '등록된 사이트가 없어요.' };
    if (!/확인|ok|예스|yes|진행/i.test(text)) return { free: true, text: `긴급 심화 점검은 겉을 더 깊이 보는 점검이에요 (숨은 민감 파일·백업, 폴더 목록 노출, 위험한 HTTP 메서드, 관리자 페이지 노출, 오류 정보 노출, CORS). 공격·로그인 시도·부하는 하지 않아요.\n사이트당 ${cost}토큰을 써요 (${targets.map(x => x.site).join(', ')}).\n진행하려면 "긴급 심화 점검 확인"이라고 보내 주세요.` };
    const go = [], skip = [];
    for (const x of targets) { x.deepManual = x.deepManual && x.deepManual.day === today ? x.deepManual : { day: today, n: 0 }; if (x.deepManual.n >= 3) skip.push(x.site); else { x.deepManual.n++; go.push(x.site); } }
    save();
    for (const st of go) setTimeout(() => runBot(room, 'security', '심화 점검 ' + st, { site: st, deep: true, author: ctx.author, uid: ctx.uid, tgUid: ctx.tgUid }), 0);
    return { free: true, text: `${go.length ? `${go.join(', ')} 긴급 심화 점검을 시작했어요 (사이트당 ${cost}토큰). 시간이 조금 더 걸려요.` : ''}${skip.length ? `\n${skip.join(', ')}은(는) 오늘 심화 점검을 3번 해서 내일 다시 할 수 있어요.` : ''}` };
  }
  if (/점검|검사|검증|스캔|확인해/.test(text)) {
    const targets = list.filter(x => x.verified && (!site || x.site === site)), today = todayKst();
    if (!targets.length) return { free: true, text: list.length ? '아직 소유 인증된 사이트가 없어요. "사이트 인증 확인해 줘"부터 해 주세요.' : '등록된 사이트가 없어요. "사이트 등록 https://…"부터 해 주세요.' };
    const go = [], skip = [];
    for (const x of targets) { x.manual = x.manual && x.manual.day === today ? x.manual : { day: today, n: 0 }; if (x.manual.n >= 5) skip.push(x.site); else { x.manual.n++; go.push(x.site); } }
    save();
    for (const st of go) setTimeout(() => runBot(room, 'security', '점검 ' + st, { site: st, author: ctx.author, uid: ctx.uid, tgUid: ctx.tgUid }), 0);
    return { free: true, text: `${go.length ? `${go.join(', ')} 점검을 시작했어요 (사이트당 ${costOf('security_scan')}토큰). 끝나면 결과를 알려 드려요.` : ''}${skip.length ? `\n${skip.join(', ')}은(는) 오늘 직접 점검을 5번 해서 내일 다시 할 수 있어요 (자동 점검은 그대로 해요).` : ''}` };
  }
  if (/목록|사이트|설정|상태/.test(text) || !text.trim()) {
    if (!list.length) return { free: true, text: `등록된 사이트가 없어요.\n${SEC_HELP}` };
    return { free: true, text: `점검 사이트 ${list.length}곳 (매일 ${list[0].hour}시 자동 점검)\n${list.map(x => `· ${x.site} — ${x.verified ? '인증됨' : '인증 전'}${x.last ? ` · 지난 점검 ${gradeTxt(x.last)} ${new Date(x.last.at + 9 * 36e5).toISOString().slice(5, 10)}` : ''}`).join('\n')}` };
  }
  return { free: true, text: SEC_HELP };
}
const gradeTxt = g => g.grade === '접속 안 됨' ? '접속 안 됨' : `${g.grade}등급 (${g.score}점)`;
async function runSecScan(bot, room, org, ctx) {
  const x = secList(org).find(y => y.site === ctx.site);
  if (!x || !x.verified) return { silent: true };
  const r = await SEC.scan(x.site, true, { deep: ctx.deep }), ids = r.findings.map(f => f.id), prev = x.last;
  const added = prev ? r.findings.filter(f => !prev.ids.includes(f.id)) : [], fixed = prev ? prev.ids.filter(i => !ids.includes(i)).map(i => (prev.titles || {})[i] || i) : [];
  const changes = !prev ? '첫 점검이에요.' : `${gradeTxt(prev)} → ${gradeTxt(r)}${added.length ? `\n새로 생긴 문제: ${added.map(f => f.title).join(' / ')}` : ''}${fixed.length ? `\n해결된 문제: ${fixed.join(' / ')}` : ''}${!added.length && !fixed.length ? '\n지난 점검과 달라진 점이 없어요.' : ''}`;
  // 쉬운 말 요약 (점검 결과에 있는 사실만). AI가 안 되면 규칙으로 만든 요약
  let summary = '';
  const brief = r.findings.map(f => ({ 수준: SEC.LEVEL[f.level], 문제: f.title, 내용: f.detail, 고칠방법: f.fix }));
  const ai = await callClaude(`${bot.role}\n\n아래는 ${x.site} 점검 결과예요 (${r.grade}등급, ${r.score}점). 3~5문장으로 요약하고, 가장 먼저 고칠 것 3가지를 순서대로 알려 주세요. 결과에 없는 내용은 쓰지 마세요. 서식은 줄바꿈만.`, JSON.stringify({ 등급: r.grade, 점수: r.score, 지난점검과비교: changes, 결과: brief }).slice(0, 8000), 900);
  summary = ai.error ? `${gradeTxt(r)} · ${SEC.countLine(r)}.${r.findings[0] ? ` 먼저 고칠 것: ${r.findings.slice(0, 3).map(f => f.title).join(' / ')}.` : ' 발견한 문제가 없어요.'}${ai.error ? ' (AI 요약을 만들지 못해 규칙으로 정리했어요)' : ''}` : str(ai.text, 1500);
  const today = todayKst();
  S.bposts.push({ id: newId('w'), botId: 'security', orgId: org.id, by: ctx.auto ? '보안 봇 (자동)' : (ctx.author || '보안 봇'), at: Date.now(), status: 'open', values: { site: x.site, day: today, grade: `${gradeTxt(r)} · ${SEC.countLine(r)}${ctx.deep ? ' · 심화 점검' : ''}`, summary, changes, findings: SEC.findingsText(r).slice(0, 2000) }, actions: [], hidden: false });
  x.last = { ids, titles: Object.fromEntries(r.findings.map(f => [f.id, f.title])), grade: r.grade, score: r.score, at: Date.now(), counts: r.counts };
  save(); emit('board', { board: 'bot:security' }, org.id);
  const top = r.findings.filter(f => f.level === 'high' || f.level === 'mid').slice(0, 3);
  return { text: `[보안 점검${ctx.deep ? ' · 심화' : ctx.auto ? ' · 자동' : ''}] ${x.site}\n${gradeTxt(r)} · ${SEC.countLine(r)}\n${prev ? changes.split('\n')[0] + '\n' : ''}${top.length ? `먼저 고칠 것:\n${top.map(f => `· [${SEC.LEVEL[f.level]}] ${f.title}`).join('\n')}\n` : ''}자세한 내용은 「게시판 → 보안 점검 기록」에 남겼어요. (겉에서 보는 ${ctx.deep ? '능동 점검' : '기본 점검'}이라 모든 취약점을 찾지는 못해요)` };
}
// 매분: 정한 시각이 지나면 인증된 사이트를 하루 한 번 자동 점검
async function secTick() {
  const now = nowMs(), today = SCHED.kstDate(now), hour = new Date(now + 9 * 36e5).getUTCHours();
  for (const org of S.orgs) {
    const list = S.secSites[org.id]; if (!list || !list.length) continue;
    const room = S.rooms.find(r => r.orgId === org.id && r.bots.includes('security')); if (!room) continue;
    for (const x of list) {
      if (!x.verified || x.lastAuto === today || hour < (x.hour == null ? 6 : x.hour)) continue;
      x.lastAuto = today; save();
      await runBot(room, 'security', '자동 점검 ' + x.site, { site: x.site, auto: true, author: '보안 봇 (자동)' });
    }
  }
}
setInterval(() => secTick().catch(e => console.error(e)), +process.env.SEC_TICK_MS || 60000).unref();

// ---------- 봇 게시판 (봇 정의의 board로 생기는 게시판) ----------
const hasBot = (org, id) => S.rooms.some(r => r.orgId === org.id && r.bots.includes(id)) && canUseBot(org, id);
const boardOf = id => { const b = botById(id); return b && b.board ? b.board : null; };
// 이 기업에 보이는 게시판 탭: 초대한(방에 있는) 봇 중 게시판이 있는 것
const boardTabs = org => [...new Set(S.rooms.filter(r => r.orgId === org.id).flatMap(r => r.bots))].filter(id => canUseBot(org, id) && boardOf(id)).map(id => ({ botId: id, name: boardOf(id).name, botName: botById(id).name, visibility: boardOf(id).visibility }));
function canSeeBpost(org, p) {
  if (p.orgId === org.id) return true;
  const bd = boardOf(p.botId);
  return !!bd && bd.visibility === 'shared' && p.status === 'open' && !p.hidden && hasBot(org, p.botId) || p.actions.some(a => a.orgId === org.id);
}
const bpostConsentUrl = p => `${baseUrl()}/c/${p.consentToken}`;
function bpostView(org, p) {
  const bd = boardOf(p.botId) || { fields: [], name: '', action: null }, mine = !!org && p.orgId === org.id, acted = !!org && p.actions.some(a => a.orgId === org.id);
  const showPriv = !org || mine || acted;
  const values = {}; for (const f of bd.fields) if (p.values[f.key] != null && (!f.private || showPriv)) values[f.key] = p.values[f.key];
  return { id: p.id, botId: p.botId, at: p.at, by: p.by, orgName: (orgById(p.orgId) || {}).name || '', mine, acted, status: p.status, hidden: !!p.hidden, values, actions: p.actions.length,
    ...(mine ? { earned: p.actions.reduce((a, x) => a + x.amount, 0), actedBy: p.actions.map(x => (orgById(x.orgId) || {}).name), ...(p.status === 'awaiting' ? { consentUrl: bpostConsentUrl(p) } : {}) } : {}) };
}
function cleanValues(bd, raw) {
  const v = {}, errs = [];
  for (const f of bd.fields) {
    let x = raw && raw[f.key]; x = x == null ? '' : String(x).replace(/\r/g, '').trim();
    x = x.slice(0, f.type === 'textarea' ? 2000 : 200);
    if (x && f.type === 'date' && !SCHED.isDate(x)) { errs.push(`"${f.label}"은(는) 날짜로 적어 주세요`); continue; }
    if (x && f.type === 'number' && !/^-?\d+(\.\d+)?$/.test(x)) { errs.push(`"${f.label}"은(는) 숫자로 적어 주세요`); continue; }
    if (x && f.type === 'select' && !f.options.includes(x)) { errs.push(`"${f.label}"은(는) 선택지에서 골라 주세요`); continue; }
    if (x && f.type === 'url' && !/^https?:\/\/\S+$/.test(x)) { errs.push(`"${f.label}"은(는) http로 시작하는 링크로 적어 주세요`); continue; }
    if (!x && f.required) { errs.push(`"${f.label}"을(를) 적어 주세요`); continue; }
    if (x) v[f.key] = x;
  }
  if (SENSITIVE_RE.test(JSON.stringify(v))) errs.push('주민등록번호·여권번호·계좌번호 같은 정보는 올릴 수 없어요');
  return errs.length ? { error: errs.join(' · ') } : { values: v };
}
const bpostTitle = (bd, p) => { const f = bd && bd.fields.find(x => !x.private && p.values[x.key]); return f ? String(p.values[f.key]).slice(0, 40) : '글'; };
// 개인정보가 들어간 게시판 글: 그 사람이 직접 동의 (인재 추천과 같은 방식)
function bpostConsentPage(p, msg) {
  const e = DOC.escapeHtml, bd = boardOf(p.botId) || { fields: [], name: '' }, o = orgById(p.orgId), bot = botById(p.botId);
  const row = f => p.values[f.key] ? `<div><span class="mute">${e(f.label)}</span><br>${e(p.values[f.key])}</div>` : '';
  const live = p.status === 'open' || p.status === 'closed', expired = p.status === 'awaiting' && p.consentExp < Date.now();
  const act = p.status === 'awaiting' && !expired ? `<form method="post"><p class="q">이 내용으로 게시판에 올리는 데 동의하시나요?</p><button name="action" value="agree" class="ok">동의합니다</button><button name="action" value="decline" class="no">동의하지 않아요</button></form>`
    : live ? `<p class="st">동의하셨어요. 지금 게시판에 ${p.status === 'open' ? '올라가 있어요' : '마감된 글로 남아 있어요'}.</p><form method="post"><p class="q">동의를 거두면 글을 내리고 지워요. 이미 내용을 받은 기업에는 지워 달라고 알려요.</p><button name="action" value="withdraw" class="no">동의 철회하기</button></form>`
    : expired ? '<p class="st">링크 기간(7일)이 지났어요. 글을 쓴 기업에 새 링크를 요청해 주세요.</p>' : '<p class="st">이 글은 이제 없어요.</p>';
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>게시판 동의 · 함께봇</title>
<style>body{margin:0;font:16px/1.6 "Malgun Gothic","Noto Sans KR",system-ui,sans-serif;color:#17202b;background:#f7f8fb}main{max-width:620px;margin:0 auto;padding:24px 18px 60px}h1{font-size:22px;margin:0 0 6px}h2{font-size:16px;margin:22px 0 6px}
.card{background:#fff;border:1.5px solid #e4e7ec;border-radius:14px;padding:14px 16px;display:flex;flex-direction:column;gap:8px;white-space:pre-wrap}.mute{color:#667085;font-size:13px}.priv{background:#fdf2fa;border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px}
ul{padding-left:20px}button{font:inherit;min-height:48px;border-radius:12px;border:0;padding:0 18px;margin:6px 6px 0 0;font-weight:700;cursor:pointer}.ok{background:#2d45e8;color:#fff}.no{background:#fff;border:1.5px solid #d0d5dd;color:#17202b}.q{font-weight:700;margin:18px 0 4px}.st{background:#ecfdf3;border-radius:12px;padding:10px 14px}.msg{background:#fffaeb;border-radius:12px;padding:10px 14px}</style></head><body><main>
${msg ? `<p class="msg">${e(msg)}</p>` : ''}<h1>게시판 글 동의를 부탁드려요</h1>
<p class="mute"><b>${e(o ? o.name : '')}</b>이(가) 사회적기업 플랫폼 "함께봇"의 「${e(bd.name)}」 게시판(${e(bot ? bot.name : '')})에 회원님 정보가 들어간 글을 올리려고 해요. 회원님이 동의하셔야 올라가요.</p>
${bd.consentText ? `<p>${e(bd.consentText)}</p>` : ''}
<h2>${bd.visibility === 'shared' ? '이 봇을 쓰는 기업들에 보이는 내용' : '게시판에 보이는 내용'}</h2><div class="card">${bd.fields.filter(f => !f.private).map(row).join('')}</div>
<h2>${bd.action ? `「${e(bd.action.label)}」을(를) 누른 기업과 글 쓴 기업에만 보이는 내용` : '글 쓴 기업에만 보이는 내용'}</h2><div class="priv">${bd.fields.filter(f => f.private).map(row).join('') || '<span class="mute">없음</span>'}</div>
<h2>알아 두실 것</h2><ul>${bd.action && bd.action.price ? `<li>기업이 「${e(bd.action.label)}」을(를) 누를 때마다 글을 쓴 ${e(o ? o.name : '')}이(가) 함께봇 토큰 ${bd.action.price}개(운영 기관 몫 ${feePct()}% 제외)를 받아요.</li>` : ''}<li>이 페이지에서 언제든 동의를 거둘 수 있어요. 이 링크는 다른 사람에게 보내지 마세요.</li></ul>
${act}</main></body></html>`;
}
async function handleBpostConsent(req, res, p) {
  let msg = '';
  if (req.method === 'POST') {
    const raw = await new Promise(ok => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e4) req.destroy(); }); req.on('end', () => ok(d)); });
    const action = new URLSearchParams(raw).get('action'), bd = boardOf(p.botId), title = bpostTitle(bd, p);
    if (action === 'agree' && p.status === 'awaiting' && p.consentExp >= Date.now()) { p.status = 'open'; p.consentAt = Date.now(); p.at = Date.now(); msg = '동의해 주셔서 고마워요. 글이 올라갔어요.'; notifyOrg(p.orgId, `「${bd ? bd.name : '게시판'}」 글 "${title}"에 당사자가 직접 동의해서 올라갔어요.`); }
    else if (action === 'decline' && p.status === 'awaiting') { S.bposts = S.bposts.filter(x => x !== p); p.status = 'deleted'; p.values = {}; msg = '동의하지 않으셨어요. 글을 올리지 않고 지웠어요.'; notifyOrg(p.orgId, `「${bd ? bd.name : '게시판'}」 글 "${title}"에 당사자가 동의하지 않아 지웠어요.`); }
    else if (action === 'withdraw' && (p.status === 'open' || p.status === 'closed')) {
      for (const a of p.actions) notifyOrg(a.orgId, `「${bd ? bd.name : '게시판'}」 글 "${title}"의 당사자가 동의를 철회했어요. 받으신 내용(연락처 등)은 지워 주세요.`);
      S.bposts = S.bposts.filter(x => x !== p); p.status = 'deleted'; p.values = {}; msg = '동의를 철회했어요. 글을 내리고 지웠어요.'; notifyOrg(p.orgId, `「${bd ? bd.name : '게시판'}」 글 "${title}"의 당사자가 동의를 철회해 글을 내리고 지웠어요.`);
    } else msg = '처리할 수 없는 요청이에요.';
    save(); emit('board', { board: 'bot:' + p.botId }, '*');
  }
  res.writeHead(200, CONSENT_HEADERS);
  return res.end(bpostConsentPage(p, msg));
}

// ---------- 인재 추천 봇 ----------
// 다른 기업에는 경력·기술만 보여 주고, 이름·연락처는 그 인재를 고른 기업에만. 본인 동의를 확인해야 올라감
const SENSITIVE_RE = /\d{6}\s*-\s*[1-4]\d{6}|주민\s*(등록)?\s*번호|여권\s*번호|계좌\s*번호/;
const talentConsentUrl = t => `${baseUrl()}/c/${t.consentToken}`;
const cleanList = (a, n, len) => (Array.isArray(a) ? a : []).map(v => str(v, len)).filter(Boolean).slice(0, n);
function talentView(org, t) {
  const picked = t.picks.find(p => p.orgId === org.id), mine = t.orgId === org.id;
  return { id: t.id, at: t.at, status: t.status, hidden: !!t.hidden, orgName: (orgById(t.orgId) || {}).name || '', mine, profile: t.profile, picks: t.picks.length, picked: !!picked, fee: costOf('talent_pick'), ...(mine || picked ? { private: t.private } : {}), ...(mine ? { earned: t.picks.reduce((a, p) => a + p.amount, 0), pickedBy: t.picks.map(p => (orgById(p.orgId) || {}).name), consentAt: t.consentAt || null, ...(t.status === 'awaiting' ? { consentUrl: talentConsentUrl(t), consentExp: t.consentExp } : {}) } : {}) };
}
async function runTalentBot(bot, room, org, text, ctx) {
  if (SENSITIVE_RE.test(text)) return { error: '주민등록번호·여권번호·계좌번호 같은 정보는 받지 않아요. 그 부분을 빼고 다시 보내 주세요.' };
  const system = `${bot.role}

아래 메시지에서 추천하는 인재 한 명의 정보를 뽑으세요. JSON 하나만 출력:
{"ok":true,"profile":{"title":"한 줄 소개 (예: 패키지 디자이너 · 3년차)","field":"분야","years":"경력 (말에 있을 때만, 예: 3년)","skills":["기술·도구"],"summary":"어떤 일을 잘하는지 2~3문장","region":"일할 수 있는 지역 (말에 있을 때만)","workType":"정규직·계약직·프리랜서·파트타임 등 (말에 있을 때만)","strengths":["추천하는 기업이 본 강점"]},"private":{"name":"이름","contact":"전화·이메일 등 연락 방법"},"consent":true|false}
- consent: 추천하는 사람이 "본인 동의를 받았다"고 분명히 말했을 때만 true.
- 인재 정보가 부족하면 {"ok":false,"ask":"더 필요한 것 한 문장"}.
- 나이·생년·성별·결혼·가족·건강·종교·출신·사진·주민번호·주소 상세는 넣지 마세요. 말에 없는 경력·기술을 지어내지 마세요.`;
  const r = await callClaude(system, `[${ctx.author || '기업방'}] ${text}`, 1500);
  if (r.error) return { error: r.error };
  const j = parseJson(r.text) || {};
  if (!j.ok || !j.profile) return { free: true, text: j.ask ? str(j.ask, 200) : '추천할 인재의 분야·경력·잘하는 일·연락 방법을 알려 주세요. 예: "패키지 디자이너 박지은 추천, 3년차, 일러스트레이터 능숙, 010-1234-5678, 본인 동의 받았어요"' };
  const pf = j.profile, profile = { title: str(pf.title, 50), field: str(pf.field, 30), years: str(pf.years, 20), skills: cleanList(pf.skills, 8, 30), summary: str(pf.summary, 400), region: str(pf.region, 30), workType: str(pf.workType, 30), strengths: cleanList(pf.strengths, 4, 80) };
  if (!profile.title || !profile.summary) return { free: true, text: '인재 정보를 정리하지 못했어요. 분야·경력·잘하는 일을 조금 더 알려 주세요.' };
  const priv = { name: str(j.private && j.private.name, 30), contact: str(j.private && j.private.contact, 100) };
  const t = { id: newId('h'), orgId: org.id, by: ctx.author || '기업방', at: Date.now(), status: 'draft', profile, private: priv, consentSaid: !!j.consent, picks: [], roomId: room.id };
  S.talents.push(t); save();
  return { text: `인재 추천 초안을 만들었어요: ${profile.title}\n아래 카드에서 내용을 확인한 뒤 "본인 동의 링크 만들기"를 눌러 그 링크를 추천하는 분께 보내 주세요. 본인이 링크에서 직접 동의하면 인재 추천에 올라가요. 다른 기업에는 이름·연락처 없이 경력·기술만 보여요.${priv.contact ? '' : '\n(연락 방법이 없어요. 고른 기업이 연락할 수 있게 추천 기업이 직접 이어 주셔야 해요.)'}`, talent: { id: t.id, status: 'draft', profile, private: priv, consentSaid: t.consentSaid }, tgText: `인재 추천 초안 "${profile.title}"을 만들었어요. 웹앱 기업방에서 본인 동의 링크를 만들어 추천하는 분께 보내 주세요.` };
}

function talentCardSync(t) { for (const r of S.rooms.filter(r => r.orgId === t.orgId)) for (const m of r.msgs) if (m.talent && m.talent.id === t.id) { m.talent.status = t.status; m.talent.profile = t.profile; m.talent.private = ['deleted', 'declined', 'withdrawn'].includes(t.status) ? null : t.private; m.talent.consentUrl = t.status === 'awaiting' ? talentConsentUrl(t) : null; } }
// 인재 본인이 여는 동의 페이지 (로그인 없음, 스크립트 없음)
function consentPage(t, msg) {
  const e = DOC.escapeHtml, o = orgById(t.orgId), p = t.profile, fee = costOf('talent_pick');
  const live = t.status === 'open' || t.status === 'closed', expired = t.status === 'awaiting' && t.consentExp < Date.now();
  const body = t.status === 'awaiting' && !expired ? `<form method="post"><p class="q">이 내용으로 인재 추천에 올리는 데 동의하시나요?</p><button name="action" value="agree" class="ok">동의합니다</button><button name="action" value="decline" class="no">동의하지 않아요</button></form>`
    : live ? `<p class="st">동의하셨어요 (${new Date(t.consentAt + 9 * 36e5).toISOString().slice(0, 10)}). 지금 ${t.status === 'open' ? '인재 추천에 올라가 있어요' : '추천이 마감됐어요'} · 고른 기업 ${t.picks.length}곳</p><form method="post"><p class="q">언제든 동의를 거두면 추천이 내려가고 이름·연락처가 지워져요. 이미 연락처를 받은 기업에는 지워 달라고 알려요.</p><button name="action" value="withdraw" class="no">동의 철회하기</button></form>`
    : expired ? '<p class="st">링크 기간(7일)이 지났어요. 추천한 기업에 새 링크를 요청해 주세요.</p>' : '<p class="st">이 추천은 이제 없어요.</p>';
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>인재 추천 동의 · 함께봇</title>
<style>body{margin:0;font:16px/1.6 "Malgun Gothic","Noto Sans KR",system-ui,sans-serif;color:#17202b;background:#faf7fb}main{max-width:620px;margin:0 auto;padding:24px 18px 60px}h1{font-size:22px;margin:0 0 6px}h2{font-size:16px;margin:22px 0 6px}
.card{background:#fff;border:1.5px solid #e7d9e5;border-radius:14px;padding:14px 16px}.mute{color:#667085;font-size:14px}.sk span{display:inline-block;font-size:13px;padding:2px 8px;border-radius:8px;background:#f2eef3;margin:2px}
.priv{background:#fdf2fa;border-radius:12px;padding:10px 14px}ul{padding-left:20px}button{font:inherit;min-height:48px;border-radius:12px;border:0;padding:0 18px;margin:6px 6px 0 0;font-weight:700;cursor:pointer}.ok{background:#9E3D8F;color:#fff}.no{background:#fff;border:1.5px solid #d0d5dd;color:#17202b}
.q{font-weight:700;margin:18px 0 4px}.st{background:#ecfdf3;border-radius:12px;padding:10px 14px}.msg{background:#fffaeb;border-radius:12px;padding:10px 14px;margin-bottom:12px}</style></head><body><main>
${msg ? `<p class="msg">${e(msg)}</p>` : ''}<h1>${e(t.private.name || '')}님, ${t.status === 'awaiting' ? '인재 추천 동의를 부탁드려요' : '인재 추천 동의 내역이에요'}</h1>
<p class="mute"><b>${e(o ? o.name : '')}</b>이(가) 사회적기업 전문가 플랫폼 "함께봇"의 인재 추천에 ${e(t.private.name || '')}님을 추천하려고 해요. 동의하셔야 올라가요.</p>
<h2>함께봇의 다른 기업에 보이는 내용</h2><div class="card"><b>${e(p.title)}</b><div class="mute">${[p.field, p.years, p.region, p.workType].filter(Boolean).map(e).join(' · ')}</div>${p.skills.length ? `<div class="sk">${p.skills.map(x => `<span>${e(x)}</span>`).join('')}</div>` : ''}<p style="white-space:pre-wrap;margin:8px 0 0">${e(p.summary)}</p>${p.strengths.length ? `<ul>${p.strengths.map(x => `<li>${e(x)}</li>`).join('')}</ul>` : ''}</div>
<h2>추천을 보고 연락하겠다고 고른 기업에만 전해지는 내용</h2><div class="priv">이름: ${e(t.private.name || '-')}<br>연락처: ${e(t.private.contact || '(없음 — 추천한 기업이 이어 드려요)')}</div>
<h2>알아 두실 것</h2><ul><li>나이·성별·건강 같은 정보는 받지 않아요.</li><li>기업이 ${e(t.private.name || '')}님을 고르면, 추천한 ${e(o ? o.name : '')}이(가) 함께봇 토큰 ${fee}개(운영 기관 몫 ${feePct()}% 제외)를 추천 보상으로 받아요.</li><li>이 페이지에서 언제든 동의를 거둘 수 있어요. 이 링크는 다른 사람에게 보내지 마세요.</li></ul>
${body}</main></body></html>`;
}
const CONSENT_HEADERS = { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" };
async function handleConsent(req, res, token) {
  const t = S.talents.find(x => x.consentToken && x.consentToken === token);
  const bp = !t && S.bposts.find(x => x.consentToken && x.consentToken === token);
  if (bp) return handleBpostConsent(req, res, bp);
  if (!t) { res.writeHead(404, CONSENT_HEADERS); return res.end('<!DOCTYPE html><meta charset="utf-8"><title>없는 링크</title><p style="font-family:sans-serif;padding:40px">없는 링크이거나 이미 처리된 추천이에요.</p>'); }
  let msg = '';
  if (req.method === 'POST') {
    const raw = await new Promise(ok => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e4) req.destroy(); }); req.on('end', () => ok(d)); });
    const action = new URLSearchParams(raw).get('action'), rr = S.rooms.find(r => r.id === t.roomId) || S.rooms.find(r => r.orgId === t.orgId);
    if (action === 'agree' && t.status === 'awaiting' && t.consentExp >= Date.now()) {
      t.status = 'open'; t.consentAt = Date.now(); t.consentBy = '본인'; t.at = Date.now(); msg = '동의해 주셔서 고마워요. 인재 추천에 올라갔어요.';
      if (rr) addMsg(rr, { from: 'sys', text: `${t.private.name}님이 직접 동의해서 "${t.profile.title}"이(가) 인재 추천에 올라갔어요. 다른 기업이 고르면 ${costOf('talent_pick')}토큰(운영 기관 몫 ${feePct()}% 제외)을 받아요.` });
    } else if (action === 'decline' && t.status === 'awaiting') {
      t.status = 'declined'; t.private = { name: '', contact: '' }; msg = '동의하지 않으셨어요. 추천은 올라가지 않고, 이름·연락처를 지웠어요.';
      if (rr) addMsg(rr, { from: 'sys', text: `추천하려던 분이 "${t.profile.title}" 인재 추천에 동의하지 않았어요. 올리지 않고 이름·연락처를 지웠어요.` });
      S.talents = S.talents.filter(x => x !== t);
    } else if (action === 'withdraw' && (t.status === 'open' || t.status === 'closed')) {
      const name = t.private.name;
      for (const pk of t.picks) notifyOrg(pk.orgId, `"${t.profile.title}" 인재(${name}님)가 인재 추천 동의를 철회했어요. 받으신 이름·연락처는 지워 주세요.`);
      t.status = 'withdrawn'; t.private = { name: '', contact: '' }; msg = '동의를 철회했어요. 추천을 내리고 이름·연락처를 지웠어요. 연락처를 받은 기업에도 지워 달라고 알렸어요.';
      if (rr) addMsg(rr, { from: 'sys', text: `${name}님이 "${t.profile.title}" 인재 추천 동의를 철회했어요. 추천을 내리고 이름·연락처를 지웠어요.` });
      S.talents = S.talents.filter(x => x !== t);
    } else msg = '처리할 수 없는 요청이에요.';
    talentCardSync(t); save(); emit('board', { board: 'talent' }, '*');
  }
  res.writeHead(200, CONSENT_HEADERS);
  return res.end(consentPage(t, msg));
}

// ---------- 질문 버튼 → 관리자 텔레그램 답변 단톡 → /answer → Q&A 게시판 ----------
// S.adminTg = { chatId, title, linkedAt } (관리자가 만든 코드로 그룹에서 /adminlink)
async function askAdmin(org, user, text, secret) {
  const n = ++S.qseq;
  const x = { id: newId('p'), board: 'qna', orgId: org.id, by: user.name, at: Date.now(), title: str(text.split('\n')[0], 40) + (text.length > 40 ? '…' : ''), body: text, likes: [], replies: [], hidden: false, pinned: false, secret: secret !== false, quick: n };
  S.posts.push(x); save(); emit('board', { board: 'qna' }, '*');
  if (S.adminTg && TG_TOKEN) {
    const r = await tg('sendMessage', { chat_id: S.adminTg.chatId, text: `❓ 질문 #${n} · ${org.name} (${user.name})${x.secret ? ' · 비밀글' : ''}\n\n${text}\n\n답하려면 이 메시지에 답장으로 /answer 답변 내용\n또는 /answer ${n} 답변 내용` });
    if (r && r.ok) { x.tgMsgId = r.result.message_id; save(); }
  }
  return x;
}
function answerQuestion(x, text, by, via) {
  x.replies.push({ id: newId('r'), at: Date.now(), orgId: null, admin: true, by: '운영 기관', answeredBy: by, via, body: text });
  x.unreadAnswer = true; save();
  notifyOrg(x.orgId, `운영 기관이 질문${x.quick ? ` #${x.quick}` : ''} "${x.title}"에 답했어요: ${text.length > 120 ? text.slice(0, 120) + '…' : text}\n(Q&A 게시판에 ${x.secret ? '비밀글로 ' : ''}등록됐어요)`);
  emit('board', { board: 'qna', id: x.id, answer: true }, '*');
}
const ADMIN_TG_HELP = '관리자 답변 방이에요.\n· /answer 번호 답변 — 질문에 답하기 (질문 메시지에 답장하면 번호 없이 /answer 답변)\n· /questions — 답을 기다리는 질문 보기';
async function handleAdminGroup(msg, cmd, arg, name) {
  const chat = msg.chat;
  if (cmd === 'questions' || cmd === 'q') {
    const open = S.posts.filter(x => x.quick && !x.replies.some(r => r.admin) && !x.hidden).slice(-15);
    return tgSend(chat.id, open.length ? `답을 기다리는 질문 ${open.length}개\n\n${open.map(x => `#${x.quick} ${(orgById(x.orgId) || {}).name} — ${x.body.slice(0, 80)}`).join('\n')}` : '답을 기다리는 질문이 없어요.');
  }
  if (cmd === 'answer' || cmd === 'a') {
    let x = null, text = arg;
    const rep = msg.reply_to_message && msg.reply_to_message.message_id;
    if (rep) x = S.posts.find(p => p.quick && p.tgMsgId === rep);
    if (!x) { const m = arg.match(/^#?(\d+)\s+([\s\S]+)$/); if (m) { x = S.posts.find(p => p.quick === +m[1]); text = m[2]; } }
    text = String(text || '').trim().slice(0, 2000);
    if (!x) return tgSend(chat.id, '어느 질문인지 모르겠어요. 질문 메시지에 답장으로 /answer 답변, 또는 /answer 번호 답변 으로 보내 주세요.\n' + ADMIN_TG_HELP);
    if (text.length < 2) return tgSend(chat.id, `질문 #${x.quick}에 보낼 답변을 적어 주세요.`);
    const before = x.replies.some(r => r.admin);
    answerQuestion(x, text, name, 'telegram');
    return tgSend(chat.id, `#${x.quick} ${(orgById(x.orgId) || {}).name}에 답변을 보냈어요${before ? ' (추가 답변)' : ''} — ${name}. Q&A 게시판에 ${x.secret ? '비밀글로 ' : ''}등록됐어요.`);
  }
  if (cmd === 'start' || cmd === 'help') return tgSend(chat.id, ADMIN_TG_HELP);
}

// ---------- 게시판 (Q&A 비밀글 · 봇 추천) ----------
// Q&A 비밀글: 쓴 기업과 운영 기관만. 공개 Q&A·봇 추천: 모든 기업. 운영 기관이 숨긴 글은 쓴 기업에만 (숨김 표시)
const canSeePost = (org, p) => p.orgId === org.id || (!p.hidden && (p.board === 'rec' || !p.secret));
const canReply = (org, p) => !p.hidden && (p.orgId === org.id || p.board === 'rec' || !p.secret);
function botRecStats() {
  const m = {};
  for (const p of S.posts) if (p.board === 'rec' && p.kind === 'rec' && !p.hidden && p.botId) { const x = m[p.botId] || (m[p.botId] = { n: 0, sum: 0, likes: 0 }); x.n++; x.sum += p.rating; x.likes += p.likes.length; }
  for (const k in m) m[k].avg = Math.round(m[k].sum / m[k].n * 10) / 10;
  return m;
}
const botNameOf = id => { const b = botById(id); return b ? b.name : (((S.customBots.find(c => c.id === id) || {}).def) || {}).name || '없어진 봇'; };
function postView(org, p, full) {
  const o = orgById(p.orgId), mine = org && p.orgId === org.id;
  const v = { id: p.id, board: p.board, title: p.title, at: p.at, by: p.by, orgName: o ? o.name : '', mine: !!mine, secret: !!p.secret, hidden: !!p.hidden, pinned: !!p.pinned, kind: p.kind, botId: p.botId, botName: p.botId ? botNameOf(p.botId) : '', rating: p.rating, likes: p.likes.length, liked: !!(org && p.likes.includes(org.id)), replies: p.replies.length, answered: p.replies.some(r => r.admin), lastAt: p.replies.length ? p.replies[p.replies.length - 1].at : p.at };
  if (mine && p.hidden) v.hideReason = p.hideReason || '';
  if (full) { v.body = p.body; v.replyList = p.replies.map(r => ({ id: r.id, at: r.at, by: r.admin ? '운영 기관' : r.by, orgName: r.admin ? '운영 기관' : (orgById(r.orgId) || {}).name || '', admin: !!r.admin, mine: !!(org && r.orgId === org.id), body: r.body })); v.canReply = org ? canReply(org, p) : true; }
  return v;
}
const notifyOrg = (orgId, text) => { const r = S.rooms.find(x => x.orgId === orgId); if (r) addMsg(r, { from: 'sys', text }); };

const publicBots = org => [
  ...BOTS.map(({ role, ...b }) => ({ ...b, cost: b.soon ? null : costOf(b.id) })),
  ...(org ? S.customBots.filter(c => canUseBot(org, c.id)).map(c => {
    const o = customBotObj(c), mine = c.orgId === org.id, pass = (c.passes || {})[org.id];
    const base = o.kind === 'site' ? costOf('site') : o.kind === 'ir' ? costOf('ir') : o.kind === 'sched' ? costOf('sched') : o.kind === 'todo' ? costOf('todo') : costOf('custom');
    return { id: c.id, name: o.name, short: o.short, color: o.color, tag: o.tag, desc: o.desc, hello: o.hello, quick: o.quick, kind: o.kind, ppt: o.ppt, board: o.board, custom: true, mine, ownerName: (orgById(c.orgId) || {}).name, cost: base + shareFor(org, c).amount, origin: c.derivedFrom ? (o2 => o2 ? { orgName: (orgById(o2.orgId) || {}).name, name: o2.rec && o2.rec.publicStatus === 'public' ? o2.name : '', royalty: o2.orgId === org.id ? 0 : royaltyOf(o2) } : null)(originOf(c)) : null, pricing: mine ? c.pricing || {} : { perUse: (c.pricing || {}).perUse, passDays: (c.pricing || {}).passDays, passPrice: (c.pricing || {}).passPrice }, passUntil: pass && pass > Date.now() ? pass : null };
  }) : [])
].map((b, _, __, st = botRecStats()[b.id]) => st ? { ...b, rec: { n: st.n, avg: st.avg, likes: st.likes } } : b);
const publicExperts = () => S.experts.filter(e => e.tgChatId && e.rate).map(e => ({ id: e.id, name: e.name, field: e.field, desc: e.desc, career: e.career, hours: e.hours, rate: e.rate, available: e.available, color: e.color, linked: true }));
const expertProfile = e => ({ id: e.id, name: e.name, field: e.field, desc: e.desc, career: e.career, hours: e.hours, rate: e.rate, available: e.available, balance: e.balance });
const orgPublic = o => ({ id: o.id, name: o.name, mission: o.mission, product: o.product, target: o.target, tone: o.tone });
const ipOf = clientIp; // 로그인 시도 제한도 같은 기준 (꾸민 X-Forwarded-For로 제한을 피하지 못하게)
const BAD = (res, error, code = 400) => json(res, code, { error });

// ---------- 관리자 API ----------
async function adminApi(req, res, p, sess) {
  const ip = ipOf(req);
  if (p === '/api/admin/login' && req.method === 'POST') {
    if (!ADMIN_PASSWORD) return BAD(res, '서버에 ADMIN_PASSWORD가 설정되지 않아 관리자 기능이 꺼져 있어요', 403);
    if (tooMany(ip)) return BAD(res, '로그인 시도가 너무 많아요. 10분 뒤 다시 시도해 주세요.', 429);
    const b = await body(req), given = '' + (b.password || '');
    const ok = given.length === ADMIN_PASSWORD.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_PASSWORD));
    if (!ok) { failed(ip); return BAD(res, '관리자 비밀번호가 맞지 않아요', 401); }
    return json(res, 200, { ok: true }, { 'set-cookie': cookie(newSession({ kind: 'admin' }), SESSION_DAYS * 86400) });
  }
  if (!sess || sess.kind !== 'admin') return BAD(res, '관리자 로그인이 필요해요', 401);
  if (p === '/api/admin/logout') { delete S.sessions[sess.token]; save(); return json(res, 200, { ok: true }, { 'set-cookie': cookie('', 0) }); }
  if (p === '/api/admin/state') return json(res, 200, {
    telegram: { enabled: !!tgUsername, username: tgUsername },
    ai: { ...LLM.info(), search: SEARCH_READY, searchVia: SEARCH.info() },
    backup: { ...backupSummary(), history: S.backups.slice(-10).reverse(), snapshots: KB.list().slice(0, 30), running: !!backupRunning },
    usageMonth: (() => { const k = KBM.kst(), m0 = Date.parse(`${k.y}-${k.m}-01T00:00:00+09:00`), o = {}; for (const e of S.usage) if (e.type === 'llm' && e.at >= m0) { const x = o[e.orgId || '-'] || (o[e.orgId || '-'] = { calls: 0, in: 0, out: 0, est: false }); x.calls++; x.in += e.in; x.out += e.out; if (e.est) x.est = true; } return o; })(),
    orgs: S.orgs.map(o => ({ ...orgPublic(o), att: o.att ? { ips: o.att.ips || [], memo: o.att.memo || '', updatedAt: o.att.updatedAt, today: (o.att.records || []).filter(r => r.date === ATT.dayK(Date.now())).length } : null, wallet: o.wallet, unlimited: o.unlimited ? { ...o.unlimited, active: unlimitedActive(o) } : null, site: o.site && o.site.published ? { url: siteUrl(o.site.slug), slug: o.site.slug } : null, rooms: S.rooms.filter(r => r.orgId === o.id).length, users: S.users.filter(u => u.orgId === o.id).map(u => ({ id: u.id, loginId: u.loginId, name: u.name, role: u.role || 'member' })) })),
    experts: S.experts.map(e => ({ ...expertProfile(e), linked: !!e.tgChatId, regCode: e.regCode, active: roomsOfExpert(e).length })),
    costs: COST_ITEMS().map(c => ({ ...c, cost: costOf(c.id) })),
    chain: { ...ledger.info(), supply: ledger.supply(), treasury: { address: ledger.addressOf('platform'), wallet: S.platform.wallet, exchangeable: Math.max(0, Math.min(S.platform.exchangeable || 0, S.platform.wallet)) }, portalUrl: CHARGE_PORTAL_URL, clients: S.apiClients.map(c => ({ id: c.id, name: c.name, keyId: c.keyId, scopes: c.scopes, mintLimit: c.mintLimit, createdAt: c.createdAt, revokedAt: c.revokedAt, lastUsedAt: c.lastUsedAt })), txs: S.chain.txs.slice(-50).reverse().map(t => ({ ...ledger.getTx(t.hash), orgName: acctLabel(t.address), fromName: t.from ? acctLabel(t.from) : '', clientName: (S.apiClients.find(c => c.id === t.clientId) || {}).name })) },
    feePct: feePct(), platformFees: S.platformFees || 0, feeHistory: (S.feeHistory || []).slice(-10).reverse(),
    adminTg: S.adminTg ? { title: S.adminTg.title, linkedAt: S.adminTg.linkedAt, by: S.adminTg.by } : null, tgReady: !!TG_TOKEN,
    bposts: S.bposts.slice().sort((a, b) => b.at - a.at).slice(0, 200).map(x => ({ ...bpostView(null, x), ...((boardOf(x.botId) || {}).visibility === 'own' ? { values: {}, internal: true } : {}), boardName: (boardOf(x.botId) || {}).name || '(없어진 게시판)', botName: (botById(x.botId) || {}).name || '', visibility: (boardOf(x.botId) || {}).visibility, fields: (boardOf(x.botId) || { fields: [] }).fields })),
    talents: S.talents.filter(t => t.status !== 'draft').sort((a, b) => b.at - a.at).slice(0, 100).map(t => ({ id: t.id, at: t.at, status: t.status, hidden: !!t.hidden, orgName: (orgById(t.orgId) || {}).name, profile: t.profile, consentBy: t.consentBy, picks: t.picks.map(p => ({ orgName: (orgById(p.orgId) || {}).name, at: p.at, amount: p.amount })) })),
    posts: S.posts.slice().sort((a, b) => b.at - a.at).slice(0, 200).map(x => ({ ...postView(null, x, true), hideReason: x.hideReason || '', canReply: true })),
    claims: S.claims.slice().sort((x, y) => (x.status === 'open' ? 0 : 1) - (y.status === 'open' ? 0 : 1) || y.at - x.at).slice(0, 50).map(cl => {
      const o = S.customBots.find(x => x.id === cl.origBotId), t = cl.targetBotId && S.customBots.find(x => x.id === cl.targetBotId);
      const bv = c => c && { id: c.id, name: c.def ? c.def.name : '', orgName: (orgById(c.orgId) || {}).name, role: c.def ? c.def.role : '', createdAt: c.createdAt, publicStatus: c.publicStatus, discarded: !!c.discarded, origin: c.derivedFrom ? { orgName: (orgById(c.derivedFrom.orgId) || {}).name, name: c.derivedFrom.name } : null };
      return { ...cl, orgName: (orgById(cl.orgId) || {}).name, orig: bv(o), target: bv(t), overlap: rawOverlap(t, o) };
    }),
    copies: S.customBots.filter(c => c.derivedFrom && !c.discarded).map(c => { const o = originOf(c); return { id: c.id, name: c.def ? c.def.name : '', orgName: (orgById(c.orgId) || {}).name, origin: { id: c.derivedFrom.botId, name: o ? o.name : '', orgName: (orgById(o ? o.orgId : c.derivedFrom.orgId) || {}).name }, score: c.derivedFrom.score, manual: !!c.derivedFrom.manual, royalty: o ? royaltyOf(o) : 0 }; }),
    allBots: S.customBots.filter(c => c.def && !c.discarded).map(c => ({ id: c.id, name: c.def.name, orgName: (orgById(c.orgId) || {}).name, role: c.def.role, createdAt: c.createdAt })),
    market: S.customBots.filter(c => c.publicStatus).map(c => ({ id: c.id, orgName: (orgById(c.orgId) || {}).name, def: c.def, version: (c.versions || []).length, pricing: c.pricing, publicStatus: c.publicStatus, publicReason: c.publicReason, publicReqAt: c.publicReqAt, stats: c.stats, sourceUrl: ((c.versions || []).slice(-1)[0] || {}).sourceUrl })),
    ledger: S.ledger.slice(-500).reverse()
  });
  if (req.method !== 'POST') return json(res, 405, {});
  const b = await body(req);

  // 기업 + 첫 계정 만들기
  if (p === '/api/admin/orgs') {
    const name = str(b.name, 40), loginId = str(b.loginId, 30).toLowerCase();
    if (!name) return BAD(res, '기업명을 입력해 주세요');
    const e = idError(loginId) || pwError(b.password); if (e) return BAD(res, e);
    if (S.users.some(u => u.loginId === loginId)) return BAD(res, '이미 쓰는 아이디예요');
    const org = { id: newId('o'), name, mission: '', product: '', target: '', tone: '', wallet: 0 };
    const user = { id: newId('u'), orgId: org.id, loginId, name: str(b.userName, 30) || name, role: 'owner' }; // 첫 계정 = 기업 대표
    setPw(user, b.password);
    S.orgs.push(org); S.users.push(user);
    S.rooms.push({ id: newId('r'), orgId: org.id, name: '우리 팀 마케팅', bots: ['sched'], schedAuto: true, humans: [], msgs: [] });
    save(); emit('room', {}, org.id);
    return json(res, 200, { ok: true, orgId: org.id });
  }
  let m = p.match(/^\/api\/admin\/orgs\/(\w+)\/(users|charge|deduct|rename|delete|unpublish|unlimited|unlimited-off|att)$/);
  if (m) {
    const org = orgById(m[1]); if (!org) return BAD(res, '없는 기업이에요', 404);
    if (m[2] === 'unlimited') {
      // until: YYYY-MM-DD (그날 23:59:59 한국 시간까지)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.until || '')) return BAD(res, '끝나는 날짜를 정해 주세요');
      const until = Date.parse(`${b.until}T23:59:59+09:00`);
      if (!(until > Date.now())) return BAD(res, '끝나는 날짜는 오늘 이후여야 해요');
      if (until - Date.now() > 366 * 864e5) return BAD(res, '기간은 1년까지 정할 수 있어요');
      const refillTo = Number(b.refillTo);
      if (!Number.isInteger(refillTo) || refillTo < 1 || refillTo > 100000) return BAD(res, '채울 수량은 1~100000 사이 정수로 정해 주세요');
      const prev = org.unlimited && unlimitedActive(org) ? org.unlimited : null;
      org.unlimited = { until, untilDate: b.until, refillTo, grantedAt: prev ? prev.grantedAt : Date.now(), memo: str(b.memo, 100), refills: prev ? prev.refills : 0, total: prev ? prev.total : 0 };
      save();
      ensureFunds(org, refillTo); // 지금 잔액이 채울 수량보다 적으면 바로 채움
      return json(res, 200, { ok: true, wallet: org.wallet });
    }
    if (m[2] === 'unlimited-off') {
      if (!org.unlimited) return BAD(res, '무제한 설정이 없어요');
      org.unlimited.until = Math.min(org.unlimited.until, Date.now() - 1); org.unlimited.endedEarly = true; save();
      return json(res, 200, { ok: true });
    }
    if (m[2] === 'att') { // 출퇴근을 인정할 사무실 IP·대역
      const r = ATT.parseIps(b.ips);
      if (r.errors.length) return BAD(res, `IP 형식을 확인해 주세요: ${r.errors.slice(0, 5).join(', ')}`);
      org.att = org.att || { records: [], denied: [] };
      Object.assign(org.att, { ips: r.list, memo: str(b.memo, 100), updatedAt: Date.now(), updatedBy: '운영 기관' }); // 운영 기관도 대신 정할 수 있음 (기업 요청 시)
      KB.append(org.id, 'att', { at: Date.now(), op: 'ips', ips: r.list, memo: org.att.memo });
      save(); emit('att', {}, org.id);
      return json(res, 200, { ok: true, ips: r.list });
    }
    if (m[2] === 'unpublish') { if (!org.site || !org.site.published) return BAD(res, '게시된 페이지가 없어요'); org.site.published = null; save(); emit('room', {}, org.id); return json(res, 200, { ok: true }); }
    if (m[2] === 'users') {
      const loginId = str(b.loginId, 30).toLowerCase();
      const e = idError(loginId) || pwError(b.password); if (e) return BAD(res, e);
      if (S.users.some(u => u.loginId === loginId)) return BAD(res, '이미 쓰는 아이디예요');
      const user = { id: newId('u'), orgId: org.id, loginId, name: str(b.userName, 30) || loginId, role: b.owner ? 'owner' : 'member' };
      setPw(user, b.password); S.users.push(user); save();
      return json(res, 200, { ok: true });
    }
    if (m[2] === 'rename') { const n = str(b.name, 40); if (!n) return BAD(res, '기업명을 입력해 주세요'); org.name = n; save(); emit('room', {}, org.id); return json(res, 200, { ok: true }); }
    if (m[2] === 'delete') {
      if (org.wallet > 0) return BAD(res, `잔액 ${org.wallet}개를 먼저 차감해 주세요`);
      const rooms = S.rooms.filter(r => r.orgId === org.id);
      if (rooms.some(r => (r.humans || []).length)) return BAD(res, '진행 중인 전문가 상담을 먼저 종료해 주세요');
      const userIds = new Set(S.users.filter(u => u.orgId === org.id).map(u => u.id));
      for (const t in S.sessions) if (userIds.has(S.sessions[t].userId)) delete S.sessions[t];
      S.users = S.users.filter(u => u.orgId !== org.id);
      S.rooms = S.rooms.filter(r => r.orgId !== org.id);
      if (org.wallet > 0) ledger.burnNow(org.id, org.wallet, 'org_delete', '기업 삭제로 남은 토큰 소각');
      S.orgs = S.orgs.filter(o => o !== org); save(); emit('room', {}, org.id);
      return json(res, 200, { ok: true });
    }
    const amt = toAmount(b.amount); if (!amt) return BAD(res, '1 이상의 정수로 입력해 주세요');
    if (m[2] === 'deduct' && amt > org.wallet) return BAD(res, `잔액(${org.wallet}개)보다 많이 차감할 수 없어요`);
    if (m[2] === 'charge') ledger.mintNow(org.id, amt, 'admin_charge', str(b.memo, 100)); else ledger.burnNow(org.id, amt, 'admin_deduct', str(b.memo, 100));
    record(org, { type: m[2], amount: amt, memo: str(b.memo, 100) });
    return json(res, 200, { ok: true, wallet: org.wallet });
  }
  m = p.match(/^\/api\/admin\/users\/(\w+)\/(password|delete|role)$/);
  if (m) {
    const u = userById(m[1]); if (!u) return BAD(res, '없는 계정이에요', 404);
    const ownersLeft = () => S.users.filter(x => x.orgId === u.orgId && x !== u && x.role === 'owner').length;
    if (m[2] === 'role') {
      const role = b.role === 'owner' ? 'owner' : 'member';
      if (role === 'member' && u.role === 'owner' && !ownersLeft()) return BAD(res, '기업 대표가 한 명은 있어야 해요. 다른 계정을 먼저 대표로 정해 주세요.');
      u.role = role; save(); emit('room', {}, u.orgId);
      return json(res, 200, { ok: true, role });
    }
    if (m[2] === 'delete' && u.role === 'owner' && !ownersLeft()) return BAD(res, '마지막 기업 대표 계정은 지울 수 없어요. 다른 계정을 먼저 대표로 정해 주세요.');
    if (m[2] === 'password') { const e = pwError(b.password); if (e) return BAD(res, e); setPw(u, b.password); }
    else S.users = S.users.filter(x => x !== u);
    for (const t in S.sessions) if (S.sessions[t].userId === u.id) delete S.sessions[t]; // 기존 로그인 끊기
    save(); return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/backup/run') { const r = await runBackup('manual'); return json(res, 200, { ok: r.ok, backup: r }); }
  if (p === '/api/admin/backup/verify') { const v = KB.verify(str(b.name, 40)); return json(res, 200, v); }
  if (p === '/api/admin/fee') {
    const v = Number(b.pct); if (!Number.isInteger(v) || v < 0 || v > 30) return BAD(res, '운영 기관 몫은 0~30% 사이 정수로 정해 주세요');
    const old = feePct(); if (old === v) return json(res, 200, { ok: true, pct: v });
    S.feeRate = v / 100;
    S.feeHistory = S.feeHistory || []; S.feeHistory.push({ at: Date.now(), from: old, to: v });
    const msg = `운영 기관 몫이 ${old}%에서 ${v}%로 바뀌었어요. 지금부터 받는 소득(봇 이용 몫·원작 몫·이용권·추천 보상·게시판 보상·전문가 상담비)에 바로 적용돼요.`;
    for (const o of S.orgs) notifyOrg(o.id, msg);
    for (const e of S.experts) if (e.tgChatId) tgSend(e.tgChatId, `[함께봇] 운영 기관 몫이 ${old}%에서 ${v}%로 바뀌었어요. 지금부터 받는 상담 토큰에 바로 적용돼요.`);
    save(); emit('fee', { pct: v, from: old }, '*');
    return json(res, 200, { ok: true, pct: v });
  }
  if (p === '/api/admin/chain/clients') {
    const scopes = ['read', 'session', 'mint', 'burn', 'treasury'].filter(x => (Array.isArray(b.scopes) ? b.scopes : ['read', 'session', 'mint', 'burn', 'treasury']).includes(x));
    const lim = Number(b.mintLimit == null ? 100000 : b.mintLimit); if (!Number.isInteger(lim) || lim < 0 || lim > 1e8) return BAD(res, '하루 충전 한도는 0 이상 정수로 정해 주세요');
    const c = { id: newId('k'), name: str(b.name, 40) || '충전·환전 페이지', keyId: 'hbk_' + crypto.randomBytes(8).toString('hex'), secret: crypto.randomBytes(32).toString('hex'), scopes, mintLimit: lim, createdAt: Date.now(), revokedAt: null, lastUsedAt: null };
    S.apiClients.push(c); save();
    return json(res, 200, { id: c.id, keyId: c.keyId, secret: c.secret, scopes, mintLimit: lim }); // 비밀 키는 이때 한 번만 보여 줌
  }
  const km = p.match(/^\/api\/admin\/chain\/clients\/(\w+)\/revoke$/);
  if (km) { const c = S.apiClients.find(x => x.id === km[1]); if (!c) return BAD(res, '없는 키예요', 404); c.revokedAt = Date.now(); save(); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/tg-admin/code') { S.adminLink = { code: crypto.randomBytes(4).toString('hex').toUpperCase(), exp: Date.now() + 10 * 6e4 }; save(); return json(res, 200, { code: S.adminLink.code, bot: tgUsername || null }); }
  if (p === '/api/admin/tg-admin/unlink') { if (S.adminTg) tgSend(S.adminTg.chatId, '관리자 답변 방 연결을 해제했어요.'); S.adminTg = null; save(); return json(res, 200, { ok: true }); }
  const wm = p.match(/^\/api\/admin\/bboard\/(\w+)\/(hide|delete)$/);
  if (wm) {
    const x = S.bposts.find(y => y.id === wm[1]); if (!x) return BAD(res, '없는 글이에요', 404);
    const bd = boardOf(x.botId), title = bpostTitle(bd, x);
    if (wm[2] === 'hide') { x.hidden = !!b.hidden; if (x.hidden) notifyOrg(x.orgId, `운영 기관이 「${bd ? bd.name : '게시판'}」 글 "${title}"을(를) 숨겼어요${b.reason ? `: ${str(b.reason, 100)}` : '.'}`); }
    else { S.bposts = S.bposts.filter(y => y !== x); notifyOrg(x.orgId, `운영 기관이 「${bd ? bd.name : '게시판'}」 글 "${title}"을(를) 지웠어요${b.reason ? `: ${str(b.reason, 100)}` : '.'}`); }
    save(); emit('board', {}, '*'); return json(res, 200, { ok: true });
  }
  const hm = p.match(/^\/api\/admin\/talent\/(\w+)\/(hide|delete)$/);
  if (hm) {
    const t = S.talents.find(x => x.id === hm[1]); if (!t) return BAD(res, '없는 추천이에요', 404);
    if (hm[2] === 'hide') { t.hidden = !!b.hidden; if (t.hidden) notifyOrg(t.orgId, `운영 기관이 인재 추천 "${t.profile.title}"을(를) 숨겼어요${b.reason ? `: ${str(b.reason, 100)}` : '.'}`); }
    else { S.talents = S.talents.filter(x => x !== t); notifyOrg(t.orgId, `운영 기관이 인재 추천 "${t.profile.title}"을(를) 지웠어요${b.reason ? `: ${str(b.reason, 100)}` : '.'}`); }
    save(); emit('board', { board: 'talent' }, '*'); return json(res, 200, { ok: true });
  }
  // 게시판 관리: 답변 · 숨기기 · 고정 · 삭제
  const pm = p.match(/^\/api\/admin\/board\/(\w+)\/(reply|hide|pin|delete)$/);
  if (pm) {
    const x = S.posts.find(y => y.id === pm[1]); if (!x) return BAD(res, '없는 글이에요', 404);
    if (pm[2] === 'reply') {
      const text = String(b.body == null ? '' : b.body).replace(/\r/g, '').trim().slice(0, 2000); if (text.length < 2) return BAD(res, '답변을 적어 주세요');
      if (x.quick) { answerQuestion(x, text, '관리자 웹', 'web'); if (S.adminTg && TG_TOKEN) tgSend(S.adminTg.chatId, `#${x.quick}에 관리자 웹에서 답변했어요: ${text.slice(0, 200)}`); }
      else {
        x.replies.push({ id: newId('r'), at: Date.now(), orgId: null, admin: true, by: '운영 기관', body: text }); x.unreadAnswer = true;
        notifyOrg(x.orgId, `운영 기관이 ${x.board === 'qna' ? `${x.secret ? '비밀글 ' : ''}질문` : '게시판 글'} "${x.title}"에 답했어요. "게시판"에서 확인하세요.`);
      }
    } else if (pm[2] === 'hide') { x.hidden = !!b.hidden; x.hideReason = x.hidden ? str(b.reason, 100) : ''; if (x.hidden) notifyOrg(x.orgId, `운영 기관이 게시판 글 "${x.title}"을(를) 숨겼어요${x.hideReason ? `: ${x.hideReason}` : '.'}`); }
    else if (pm[2] === 'pin') x.pinned = !!b.pinned;
    else S.posts = S.posts.filter(y => y !== x);
    save(); emit('board', { board: x.board }, '*'); return json(res, 200, { ok: true });
  }
  // 원작 기업의 요구 결정: 폐기(discard) · 원작으로 연결(link) · 기각(reject)
  const cm = p.match(/^\/api\/admin\/claims\/(\w+)$/);
  if (cm) {
    const cl = S.claims.find(x => x.id === cm[1]); if (!cl) return BAD(res, '없는 요구예요', 404);
    if (cl.status !== 'open') return BAD(res, '이미 결정한 요구예요');
    const orig = S.customBots.find(x => x.id === cl.origBotId), act = b.action, note = str(b.note, 200);
    const croom = S.rooms.find(r => r.orgId === cl.orgId);
    if (act === 'reject') {
      cl.status = 'rejected';
      if (croom) addMsg(croom, { from: 'sys', text: `원작 신고("${orig && orig.def ? orig.def.name : '봇'}")를 운영 기관이 받아들이지 않았어요${note ? `: ${note}` : '.'}` });
    } else if (act === 'discard' || act === 'link') {
      const t = S.customBots.find(x => x.id === (b.targetBotId || cl.targetBotId));
      if (!orig || !orig.def) return BAD(res, '원작 봇이 없어졌어요. 기각해 주세요');
      if (!t || !t.def || t.orgId === cl.orgId) return BAD(res, '복사한 봇을 골라 주세요 (신고한 기업의 봇이 아닌 것)');
      if (t.discarded) return BAD(res, '이미 폐기한 봇이에요');
      if (rootOf(orig) === t || t === orig) return BAD(res, '원작 봇이 오히려 이 봇에서 나온 것으로 연결돼 있어요. 먼저 원작 연결을 확인해 주세요');
      cl.targetBotId = t.id;
      if (act === 'discard') { discardBot(t, note || '원작 기업의 요구로 폐기', orig); cl.status = 'discarded'; }
      else { linkOrigin(t, orig, note); cl.status = 'linked'; }
    } else return BAD(res, '폐기·연결·기각 중 하나를 골라 주세요');
    cl.note = note; cl.decidedAt = Date.now();
    save(); emit('room', {}, '*'); return json(res, 200, { ok: true });
  }
  const dm = p.match(/^\/api\/admin\/bots\/(\w+)\/discard$/);
  if (dm) {
    const c = S.customBots.find(x => x.id === dm[1]); if (!c || !c.def) return BAD(res, '없는 봇이에요', 404);
    if (c.discarded) return BAD(res, '이미 폐기한 봇이에요');
    discardBot(c, str(b.reason, 200) || '운영 기관 결정', c.derivedFrom ? S.customBots.find(x => x.id === c.derivedFrom.botId) : null);
    save(); emit('room', {}, '*'); return json(res, 200, { ok: true });
  }
  // 원작 연결: 잘못 찾았으면 풀고(clear), 못 찾은 복사는 직접 연결(fromBotId)
  const om = p.match(/^\/api\/admin\/bots\/(\w+)\/origin$/);
  if (om) {
    const c = S.customBots.find(x => x.id === om[1]); if (!c) return BAD(res, '없는 봇이에요', 404);
    const room = S.rooms.find(r => r.orgId === c.orgId);
    if (b.clear) {
      if (!c.derivedFrom) return BAD(res, '원작과 연결된 봇이 아니에요');
      c.noAutoOrigin = true; // 다시 자동으로 붙지 않게 (필요하면 운영 기관이 직접 연결)
      const was = c.derivedFrom; c.derivedFrom = null;
      if (room) addMsg(room, { from: 'sys', text: `운영 기관이 "${c.def ? c.def.name : '봇'}"의 원작 연결을 풀었어요. 이제 원작 기업 몫이 나가지 않아요.` });
      const oroom = S.rooms.find(r => r.orgId === was.orgId);
      if (oroom) addMsg(oroom, { from: 'sys', text: `운영 기관이 확인한 결과 ${(orgById(c.orgId) || {}).name}의 "${c.def ? c.def.name : '봇'}"은(는) 우리 봇의 복사가 아니라서 원작 연결을 풀었어요.` });
    } else {
      const o = S.customBots.find(x => x.id === b.fromBotId);
      if (!o || o === c || o.orgId === c.orgId) return BAD(res, '원작은 다른 기업의 봇이어야 해요');
      const root = rootOf(o); if (root === c || root.orgId === c.orgId) return BAD(res, '서로 복사로 이어진 봇이라 연결할 수 없어요');
      linkOrigin(c, root, '');
    }
    save(); emit('room', {}, '*'); return json(res, 200, { ok: true });
  }
  const bm = p.match(/^\/api\/admin\/bots\/(\w+)\/(approve|reject|unpublish)$/);
  if (bm) {
    const c = S.customBots.find(x => x.id === bm[1]); if (!c) return BAD(res, '없는 봇이에요', 404);
    if (bm[2] === 'approve') { if (c.publicStatus !== 'pending') return BAD(res, '심사 중인 봇이 아니에요'); c.publicStatus = 'public'; c.publicAt = Date.now(); c.publicReason = null; }
    else if (bm[2] === 'reject') { c.publicStatus = 'rejected'; c.publicReason = str(b.reason, 200) || '운영 기관 검토 결과 공개하지 않기로 했어요'; }
    else { c.publicStatus = null; refundPasses(c, '운영 기관이 공개 중단'); }
    save(); emit('room', {}, '*');
    const room = S.rooms.find(r => r.orgId === c.orgId);
    if (room && c.def) addMsg(room, { from: 'sys', text: bm[2] === 'approve' ? `"${c.def.name}" 봇이 운영 기관 승인을 받아 다른 기업에도 공개됐어요.` : bm[2] === 'reject' ? `"${c.def.name}" 봇을 다른 기업에 공개하지 않기로 했어요: ${c.publicReason}` : `"${c.def.name}" 봇의 다른 기업 공개를 운영 기관이 중단했어요.` });
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/costs') {
    const next = {};
    for (const it of COST_ITEMS()) {
      if (b.costs == null || !(it.id in b.costs)) continue;
      const n = Number(b.costs[it.id]);
      if (!Number.isInteger(n) || n < 0 || n > 1000) return BAD(res, `${it.name}: 0~1000 사이 정수로 입력해 주세요`);
      next[it.id] = n;
    }
    Object.assign(S.botCosts, next); save(); emit('room', {}, '*');
    return json(res, 200, { ok: true, costs: COST_ITEMS().map(c => ({ ...c, cost: costOf(c.id) })) });
  }
  // 사람 전문가 (모든 기업이 함께 호출)
  if (p === '/api/admin/experts') {
    const name = str(b.name, 30), field = str(b.field, 40);
    if (!name || !field) return BAD(res, '이름과 분야를 입력해 주세요');
    const ex = { id: newId('x'), name, field, desc: str(b.desc, 200), color: COLORS[S.experts.length % COLORS.length], regCode: code6(), tgChatId: null, balance: 0, rate: null, available: true, career: '', hours: '' };
    S.experts.push(ex); save(); emit('room', {}, '*');
    return json(res, 200, { id: ex.id, regCode: ex.regCode, username: tgUsername });
  }
  m = p.match(/^\/api\/admin\/experts\/(\w+)\/(newcode|delete)$/);
  if (m) {
    const ex = expertById(m[1]); if (!ex) return BAD(res, '없는 전문가예요', 404);
    if (m[2] === 'newcode') { ex.regCode = code6(); save(); return json(res, 200, { regCode: ex.regCode, username: tgUsername }); }
    if (ex.balance > 0) return BAD(res, `받은 토큰 ${ex.balance}개를 먼저 정산해 주세요`);
    if (roomsOfExpert(ex).length) return BAD(res, '진행 중인 상담이 있어요');
    for (const r of S.rooms) if (r.pending) r.pending = r.pending.filter(q => q.expertId !== ex.id);
    if (ex.balance > 0) ledger.burnNow('exp:' + ex.id, ex.balance, 'expert_delete', '전문가 삭제로 남은 토큰 소각');
    S.experts = S.experts.filter(e => e !== ex); save(); emit('room', {}, '*');
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/payout') {
    const ex = expertById(b.expertId); if (!ex) return BAD(res, '없는 전문가예요', 404);
    const amt = toAmount(b.amount); if (!amt) return BAD(res, '1 이상의 정수로 입력해 주세요');
    if (amt > ex.balance) return BAD(res, `전문가 잔액(${ex.balance}개)보다 많이 정산할 수 없어요`);
    ledger.burnNow('exp:' + ex.id, amt, 'expert_payout', str(b.memo, 100));
    S.ledger.push({ id: newId('t'), at: Date.now(), type: 'payout', amount: amt, expertId: ex.id, expertName: ex.name, expertAfter: ex.balance, memo: str(b.memo, 100) });
    save(); emit('room', {}, '*');
    if (ex.tgChatId) tgSend(ex.tgChatId, `운영자가 상담 토큰 ${amt}개를 정산 처리했어요. 남은 잔액: ${ex.balance}개`);
    return json(res, 200, { ok: true });
  }
  return BAD(res, '없는 기능이에요', 404);
}

// ---------- 전문가 API (프로필·단가) ----------
async function expertApi(req, res, p, sess) {
  if (p === '/api/expert/login' && req.method === 'POST') {
    const ip = ipOf(req);
    if (tooMany(ip)) return BAD(res, '시도가 너무 많아요. 10분 뒤 다시 시도해 주세요.', 429);
    const b = await body(req), code = str(b.code, 20).toUpperCase(), l = S.expertLogins[code];
    if (!l || l.exp < Date.now() || !expertById(l.expertId)) { failed(ip); return BAD(res, '코드가 맞지 않거나 만료됐어요. 텔레그램에서 /login 으로 새 코드를 받아 주세요.', 401); }
    delete S.expertLogins[code];
    return json(res, 200, { ok: true }, { 'set-cookie': cookie(newSession({ kind: 'expert', expertId: l.expertId }), SESSION_DAYS * 86400) });
  }
  const ex = sess && sess.kind === 'expert' && expertById(sess.expertId);
  if (!ex) return BAD(res, '로그인이 필요해요', 401);
  if (p === '/api/expert/logout') { delete S.sessions[sess.token]; save(); return json(res, 200, { ok: true }, { 'set-cookie': cookie('', 0) }); }
  if (p === '/api/expert/state') return json(res, 200, {
    profile: expertProfile(ex), feePct: feePct(),
    active: roomsOfExpert(ex).map(r => ({ label: roomLabel(r), since: ((r.consults || {})[ex.id] || {}).startAt })),
    received: S.ledger.filter(l => l.expertId === ex.id).slice(-100).reverse().map(l => ({ at: l.at, type: l.type, amount: l.amount, orgName: l.type === 'pay' ? l.orgName : '', minutes: l.minutes, memo: l.memo })),
    rateMax: RATE_MAX
  });
  if (p === '/api/expert/ir') return json(res, 200, { orgs: irOrgsFor(ex).map(o => { const v = irLatest(o); return { orgId: o.id, orgName: o.name, n: v.n, at: v.at, title: v.outline.title, final: o.ir.final && o.ir.final.n, open: o.ir.comments.filter(c => c.status === 'open').length }; }) });
  if (p === '/api/expert/ir/view') {
    const org = orgById(new URL(req.url, 'http://x').searchParams.get('org'));
    if (!org || !irAccess(ex, org) || !irLatest(org)) return BAD(res, '볼 수 있는 IR 자료가 아니에요', 404);
    const v = irLatest(org);
    return json(res, 200, { orgId: org.id, orgName: org.name, n: v.n, at: v.at, note: v.note, outline: v.outline, comments: org.ir.comments, final: org.ir.final && org.ir.final.n });
  }
  if (p === '/api/expert/ir/comment' && req.method === 'POST') {
    const b = await body(req), org = orgById(b.orgId);
    if (!org || !irAccess(ex, org)) return BAD(res, '코멘트를 남길 수 있는 IR 자료가 아니에요', 404);
    const r = addIrComment(org, b.slide, b.text, { kind: 'expert', name: ex.name, id: ex.id });
    return r.error ? BAD(res, r.error) : json(res, 200, { ok: true });
  }
  if (p === '/api/expert/profile' && req.method === 'POST') {
    const b = await body(req);
    const name = str(b.name, 30), field = str(b.field, 40), rate = Number(b.rate);
    if (!name || !field) return BAD(res, '이름과 분야를 입력해 주세요');
    if (!Number.isInteger(rate) || rate < 1 || rate > RATE_MAX) return BAD(res, `시간당 토큰은 1~${RATE_MAX} 사이 정수로 정해 주세요`);
    Object.assign(ex, { name, field, rate, desc: str(b.desc, 200), career: str(b.career, 1500), hours: str(b.hours, 200), available: !!b.available });
    save(); emit('room', {}, '*');
    return json(res, 200, { ok: true });
  }
  return BAD(res, '없는 기능이에요', 404);
}

// ---------- 기업 사용자 API ----------
async function userApi(req, res, p, sess) {
  const ip = ipOf(req);
  if (p === '/api/login' && req.method === 'POST') {
    if (tooMany(ip)) return BAD(res, '로그인 시도가 너무 많아요. 10분 뒤 다시 시도해 주세요.', 429);
    const b = await body(req);
    const u = S.users.find(x => x.loginId === str(b.loginId, 30).toLowerCase());
    if (!u || !checkPw(u, '' + (b.password || ''))) { failed(ip); return BAD(res, '아이디 또는 비밀번호가 맞지 않아요', 401); }
    return json(res, 200, { ok: true }, { 'set-cookie': cookie(newSession({ kind: 'user', userId: u.id }), SESSION_DAYS * 86400) });
  }
  const user = sess && sess.kind === 'user' && userById(sess.userId);
  const org = user && orgById(user.orgId);
  if (!org) return BAD(res, '로그인이 필요해요', 401);

  if (p === '/api/logout') { delete S.sessions[sess.token]; save(); return json(res, 200, { ok: true }, { 'set-cookie': cookie('', 0) }); }
  if (p === '/api/state' && req.method === 'GET')
    return json(res, 200, {
      me: { loginId: user.loginId, name: user.name, role: user.role || 'member' }, org: orgPublic(org), wallet: org.wallet,
      rooms: S.rooms.filter(r => r.orgId === org.id), bots: publicBots(org), experts: publicExperts(),
      telegram: { enabled: !!tgUsername, username: tgUsername }, ai: AI_READY,
      site: org.site && org.site.published ? { url: siteUrl(org.site.slug), slug: org.site.slug, n: (siteVersion(org, org.site.published) || {}).n, published: org.site.published } : { slug: org.site && org.site.slug },
      costs: Object.fromEntries(COST_ITEMS().map(c => [c.id, costOf(c.id)])),
      sched: org.sched && org.sched.items.length ? { url: schedUrl(org), v: org.sched.v } : null,
      feePct: feePct(), exchangeable: Math.max(0, Math.min(org.exchangeable || 0, org.wallet)), address: ledger.addressOf(org.id), portal: !!CHARGE_PORTAL_URL,
      boardTabs: boardTabs(org), att: org.att && org.att.sites && org.att.sites.length && !(org.att.ips && org.att.ips.length) ? { configured: true, here: false } : org.att && org.att.ips && org.att.ips.length ? { configured: true, here: ATT.matcher(org.att.ips)(clientIp(req)) } : S.rooms.some(r => r.orgId === org.id && r.bots.includes('attend')) ? { configured: false, here: false } : null, kbCount: ensureKb(org).items.filter(x => !x.deleted).length, members: S.users.filter(u => u.orgId === org.id).length,
      talentTab: hasBot(org, 'talent') || S.talents.some(t => (t.orgId === org.id && t.status !== 'draft') || t.picks.some(x => x.orgId === org.id)),
      boardUnread: S.posts.filter(x => x.orgId === org.id && x.unreadAnswer).length,
      todo: org.todo || todoRooms(org).length ? (() => { const td = ensureTodo(org), t = todayKst(), nx = TODO.upcoming(td, t); return { url: todoUrl(org), editUrl: todoEditUrl(org), v: td.v, next: nx, left: SCHED.diffDays(t, nx), days: td.cycle.days, count: td.items.filter(x => x.status === 'active').length }; })() : null
    });
  // ----- 봇 게시판 -----
  if (p.startsWith('/api/bboard')) {
    const qs = new URL(req.url, 'http://x').searchParams;
    if (p === '/api/bboard' && req.method === 'GET') {
      const id = str(qs.get('bot'), 40), bd = boardOf(id);
      if (!bd || !hasBot(org, id)) return BAD(res, '이 게시판은 봇을 기업방에 초대해야 쓸 수 있어요', 404);
      const posts = S.bposts.filter(x => x.botId === id && canSeeBpost(org, x) && (bd.visibility !== 'own' || x.orgId === org.id)).sort((a, b) => b.at - a.at).slice(0, 200).map(x => bpostView(org, x));
      return json(res, 200, { board: bd, botName: botById(id).name, posts, feePct: feePct() });
    }
    if (req.method !== 'POST') return BAD(res, '없는 기능이에요', 404);
    const b = await body(req);
    if (p === '/api/bboard/post') {
      const id = str(b.botId, 40), bd = boardOf(id);
      if (!bd || !hasBot(org, id)) return BAD(res, '이 게시판은 봇을 기업방에 초대해야 쓸 수 있어요', 404);
      if (S.bposts.filter(x => x.orgId === org.id && Date.now() - x.at < 864e5).length >= 30) return BAD(res, '하루에 30개까지 올릴 수 있어요');
      const cv = cleanValues(bd, b.values); if (cv.error) return BAD(res, cv.error);
      const x = { id: newId('w'), botId: id, orgId: org.id, by: user.name, at: Date.now(), status: 'open', values: cv.values, actions: [], hidden: false };
      if (bd.consent && bd.fields.some(f => f.private && cv.values[f.key])) { x.status = 'awaiting'; x.consentToken = crypto.randomBytes(16).toString('hex'); x.consentExp = Date.now() + 7 * 864e5; }
      S.bposts.push(x); save(); emit('board', { board: 'bot:' + id }, '*');
      return json(res, 200, bpostView(org, x));
    }
    const x = S.bposts.find(y => y.id === b.id); if (!x || !canSeeBpost(org, x)) return BAD(res, '없는 글이에요', 404);
    const bd = boardOf(x.botId), title = bpostTitle(bd, x);
    if (p === '/api/bboard/action') {
      if (!bd || !bd.action || bd.visibility !== 'shared') return BAD(res, '이 게시판에는 누를 수 있는 버튼이 없어요');
      if (x.orgId === org.id) return BAD(res, '우리 기업이 쓴 글이에요');
      if (x.status !== 'open' || x.hidden) return BAD(res, '지금은 할 수 없는 글이에요');
      if (!hasBot(org, x.botId)) return BAD(res, '봇을 기업방에 초대한 기업만 할 수 있어요', 403);
      if (x.actions.some(a => a.orgId === org.id)) return BAD(res, `이미 「${bd.action.label}」을(를) 했어요`);
      const price = bd.action.price, author = orgById(x.orgId);
      if (price && !reserveTokens(org, price)) return BAD(res, `${price}토큰이 필요해요. 잔액(${org.wallet}토큰)이 부족해요.`);
      let got = { net: 0, fee: 0 };
      if (price) { record(org, { type: 'board_action', amount: price, botName: botById(x.botId).name, boardName: bd.name, postTitle: title, toOrgName: author ? author.name : '' }); afterSpend(org); if (author) got = creditOrg(author, price, { type: 'board_action_in', botName: botById(x.botId).name, boardName: bd.name, postTitle: title, fromOrgName: org.name }); }
      x.actions.push({ orgId: org.id, at: Date.now(), amount: got.net, fee: got.fee, by: user.name });
      if (author) notifyOrg(author.id, `${org.name}이(가) 「${bd.name}」 글 "${title}"에 「${bd.action.label}」을(를) 눌렀어요.${price ? ` ${got.net}토큰을 받았어요${got.fee ? ` (${price}토큰 중 운영 기관 몫 ${got.fee} 제외)` : ''}.` : ''}`);
      const priv = bd.fields.filter(f => f.private && x.values[f.key]).map(f => `${f.label}: ${x.values[f.key]}`).join(' · ');
      notifyOrg(org.id, `「${bd.name}」 글 "${title}"에 「${bd.action.label}」을(를) 했어요${price ? ` (${price}토큰)` : ''}.${priv ? ` ${priv}` : ''} (글 쓴 기업: ${author ? author.name : '-'})`);
      save(); emit('board', { board: 'bot:' + x.botId }, '*');
      return json(res, 200, bpostView(org, x));
    }
    if (x.orgId !== org.id) return BAD(res, '우리 기업이 쓴 글만 바꿀 수 있어요', 403);
    if (p === '/api/bboard/close') { if (x.status !== 'open') return BAD(res, '올라가 있는 글이 아니에요'); x.status = 'closed'; }
    else if (p === '/api/bboard/delete') { S.bposts = S.bposts.filter(y => y !== x); x.values = {}; }
    else return BAD(res, '없는 기능이에요', 404);
    save(); emit('board', { board: 'bot:' + x.botId }, '*'); return json(res, 200, { ok: true });
  }
  // ----- 인재 추천 -----
  if (p.startsWith('/api/talent')) {
    if (p === '/api/talent' && req.method === 'GET') {
      const inv = hasBot(org, 'talent');
      const list = S.talents.filter(t => (inv && t.status === 'open' && !t.hidden) || (t.orgId === org.id && t.status !== 'draft') || t.picks.some(x => x.orgId === org.id)).sort((a, b) => b.at - a.at).slice(0, 200).map(t => talentView(org, t));
      return json(res, 200, { items: list, fee: costOf('talent_pick') });
    }
    if (p === '/api/talent/get' && req.method === 'GET') {
      const t = S.talents.find(x => x.id === new URL(req.url, 'http://x').searchParams.get('id') && x.orgId === org.id); if (!t) return BAD(res, '없는 추천이에요', 404);
      return json(res, 200, talentView(org, t));
    }
    if (req.method !== 'POST') return BAD(res, '없는 기능이에요', 404);
    const b = await body(req), t = S.talents.find(x => x.id === b.id);
    if (!t) return BAD(res, '없는 추천이에요', 404);
    const card = () => talentCardSync(t);
    if (p === '/api/talent/consent-link') {
      // 인재 본인이 직접 동의해야 올라감: 추천 기업은 내용을 정한 뒤 동의 링크를 인재에게 보냄
      if (t.orgId !== org.id || !['draft', 'awaiting'].includes(t.status)) return BAD(res, '동의 링크를 만들 수 있는 초안이 아니에요', 404);
      if (b.profile) {
        const pf = b.profile; t.profile = { ...t.profile, title: str(pf.title, 50) || t.profile.title, summary: str(pf.summary, 400) || t.profile.summary, skills: pf.skills != null ? cleanList(String(pf.skills).split(/[,·]/), 8, 30) : t.profile.skills };
        if (b.private) t.private = { name: str(b.private.name, 30), contact: str(b.private.contact, 100) };
        if (SENSITIVE_RE.test(JSON.stringify([t.profile, t.private]))) return BAD(res, '주민등록번호·계좌번호 같은 정보는 넣을 수 없어요');
      }
      if (!t.private.name) return BAD(res, '인재 이름을 적어 주세요 (동의 화면에 보여 드려요)');
      t.status = 'awaiting'; t.consentToken = crypto.randomBytes(16).toString('hex'); t.consentExp = Date.now() + 7 * 864e5; t.linkBy = user.name;
      card(); save(); emit('board', { board: 'talent' }, '*');
      return json(res, 200, { ...talentView(org, t), consentUrl: talentConsentUrl(t) });
    }
    if (p === '/api/talent/discard' || p === '/api/talent/close' || p === '/api/talent/delete') {
      if (t.orgId !== org.id) return BAD(res, '우리 기업이 추천한 인재가 아니에요', 403);
      if (p === '/api/talent/close') { if (t.status !== 'open') return BAD(res, '올라가 있는 추천이 아니에요'); t.status = 'closed'; }
      else if (p === '/api/talent/discard' && !['draft', 'awaiting', 'declined'].includes(t.status)) return BAD(res, '초안만 버릴 수 있어요. 올라간 추천은 지우기를 써 주세요');
      else { S.talents = S.talents.filter(x => x !== t); t.status = 'deleted'; t.private = { name: '', contact: '' }; } // 지우면 개인정보도 지움
      card(); save(); emit('board', { board: 'talent' }, '*'); return json(res, 200, { ok: true });
    }
    if (p === '/api/talent/pick') {
      if (t.status !== 'open' || t.hidden) return BAD(res, '지금 고를 수 없는 인재예요', 404);
      if (!hasBot(org, 'talent')) return BAD(res, '인재추천 봇을 기업방에 초대한 기업만 고를 수 있어요', 403);
      if (t.orgId === org.id) return BAD(res, '우리 기업이 추천한 인재는 고를 수 없어요');
      if (t.picks.some(x => x.orgId === org.id)) return BAD(res, '이미 고른 인재예요');
      const fee = costOf('talent_pick'), rec = orgById(t.orgId);
      if (!reserveTokens(org, fee)) return BAD(res, `인재를 고르려면 ${fee}토큰이 필요해요. 잔액(${org.wallet}토큰)이 부족해요.`);
      let got = { net: 0, fee: 0 };
      if (fee > 0) {
        record(org, { type: 'talent_pick', amount: fee, talentId: t.id, talentTitle: t.profile.title, toOrgName: rec ? rec.name : '' }); afterSpend(org);
        if (rec) got = creditOrg(rec, fee, { type: 'talent_pick_in', talentId: t.id, talentTitle: t.profile.title, fromOrgName: org.name });
      }
      t.picks.push({ orgId: org.id, at: Date.now(), amount: got.net, fee: got.fee, by: user.name });
      if (rec) notifyOrg(rec.id, `${org.name}이(가) 우리가 추천한 "${t.profile.title}"을(를) 골랐어요. ${got.net}토큰을 받았어요${got.fee ? ` (${fee}토큰 중 운영 기관 몫 ${got.fee} 제외)` : ''}. 연락처를 받은 ${org.name}이(가) 직접 연락할 거예요 — 추천한 분께도 알려 주세요.`);
      notifyOrg(org.id, `"${t.profile.title}" 인재를 골랐어요 (${fee}토큰). 이름·연락처: ${t.private.name || '-'} · ${t.private.contact || '추천 기업에 문의'} (추천: ${rec ? rec.name : '-'})`);
      save(); emit('board', { board: 'talent' }, '*');
      return json(res, 200, talentView(org, t));
    }
    return BAD(res, '없는 기능이에요', 404);
  }
  // ----- 충전·환전 페이지로 넘기기 (일회용 코드 5분) -----
  if (p === '/api/chain/handoff' && req.method === 'POST') {
    if (!CHARGE_PORTAL_URL) return BAD(res, '충전·환전 페이지 주소가 아직 설정되지 않았어요. 관리자에게 알려 주세요.');
    const code = crypto.randomBytes(16).toString('hex');
    for (const k in S.handoffs) if (S.handoffs[k].exp < Date.now()) delete S.handoffs[k];
    S.handoffs[code] = { orgId: org.id, by: user.name, exp: Date.now() + 5 * 6e4 }; save();
    return json(res, 200, { url: `${CHARGE_PORTAL_URL}/?code=${code}` });
  }
  // ----- 질문 버튼 -----
  if (p === '/api/ask' && req.method === 'GET') {
    const mine = S.posts.filter(x => x.quick && x.orgId === org.id).slice(-30).map(x => ({ id: x.id, n: x.quick, at: x.at, by: x.by, body: x.body, secret: x.secret, answers: x.replies.filter(r => r.admin).map(r => ({ at: r.at, body: r.body })) }));
    return json(res, 200, { items: mine, live: !!(S.adminTg && TG_TOKEN) });
  }
  if (p === '/api/ask' && req.method === 'POST') {
    const b = await body(req), text = String(b.text == null ? '' : b.text).replace(/\r/g, '').trim().slice(0, 2000);
    if (text.length < 2) return BAD(res, '질문을 적어 주세요');
    if (S.posts.filter(x => x.quick && x.orgId === org.id && Date.now() - x.at < 36e5).length >= 10) return BAD(res, '한 시간에 10개까지 물을 수 있어요');
    const x = await askAdmin(org, user, text, b.secret);
    return json(res, 200, { ok: true, id: x.id, n: x.quick, sent: !!x.tgMsgId });
  }
  // ----- 어르신 이야기 봇 -----
  if (p === '/api/story' || p === '/api/story.csv' || p.startsWith('/api/story/')) return storyApi(req, res, p, org, user);
  // ----- 출퇴근 -----
  if (p === '/api/att' || p === '/api/att.csv') {
    const qs = new URL(req.url, 'http://x').searchParams, ip = clientIp(req), att = org.att || {};
    const month = /^\d{4}-\d{2}$/.test(qs.get('month') || '') ? qs.get('month') : ATT.dayK(Date.now()).slice(0, 7);
    if (req.method === 'POST' && qs.get('set') === 'ips') { // 사무실 IP는 기업 대표 계정이 정함
      if (!isOwner(user)) return BAD(res, '사무실 IP는 기업 대표 계정만 정할 수 있어요', 403);
      const b = await body(req), r = ATT.parseIps(b.ips);
      if (r.errors.length) return BAD(res, `IP 형식을 확인해 주세요: ${r.errors.slice(0, 5).join(', ')}`);
      org.att = org.att || { records: [], denied: [] };
      Object.assign(org.att, { ips: r.list, memo: str(b.memo, 100), updatedAt: Date.now(), updatedBy: `${user.name} (대표)` });
      KB.append(org.id, 'att', { at: Date.now(), op: 'ips', by: user.name, ips: r.list, memo: org.att.memo });
      const room = S.rooms.find(x => x.orgId === org.id && x.bots.includes('attend'));
      if (room) addMsg(room, { from: 'attend', text: r.list.length ? `${user.name}(대표)님이 출퇴근을 인정할 사무실 IP를 ${r.list.length}개로 정했어요.` : `${user.name}(대표)님이 사무실 IP를 모두 지웠어요. 지금은 출퇴근을 기록할 수 없어요.` });
      save(); emit('att', {}, org.id); emit('room', {}, org.id);
      return json(res, 200, { ok: true, ips: r.list });
    }
    if (req.method === 'POST' && qs.get('set') === 'site') { // GPS 사무실 위치: 기업 대표 계정이 정함
      if (!isOwner(user)) return BAD(res, '사무실 위치는 기업 대표 계정만 정할 수 있어요', 403);
      const b = await body(req); org.att = org.att || { ips: [], records: [], denied: [] }; const sites = org.att.sites = org.att.sites || [];
      if (b.op === 'remove') {
        const s = sites.find(x => x.id === b.id); if (!s) return BAD(res, '없는 위치예요', 404);
        org.att.sites = sites.filter(x => x !== s); KB.append(org.id, 'att', { at: Date.now(), op: 'site-remove', by: user.name, name: s.name }); save(); emit('att', {}, org.id);
        return json(res, 200, { ok: true });
      }
      if (b.op === 'save') { // 기록 화면의 [이 GPS 저장]: 비정상 기록의 위치를 사무실로 저장하고 그 기록을 정상으로
        const rec = (org.att.records || []).find(x => x.id === b.id), x = rec && (b.side === 'out' ? rec.out : rec.in);
        if (!x || x.lat == null) return BAD(res, 'GPS 값이 없는 기록이에요', 404);
        if (x.bad) ATT.rejudge(org.att, rec); // 그사이 다른 기록으로 같은 곳을 저장했으면 새로 만들지 않음
        if (x.bad) {
          if (sites.length >= ATT.SITE_MAX) return BAD(res, `사무실 위치는 ${ATT.SITE_MAX}곳까지 정할 수 있어요`);
          addSite(org, { name: str(b.name, 30) || `추가 위치 ${sites.length + 1}`, radius: ATT.cleanRadius(b.radius), lat: x.lat, lng: x.lng }, user.name);
          ATT.rejudge(org.att, rec);
        }
        KB.append(org.id, 'att', { at: Date.now(), op: 'judge-ok', by: user.name, date: rec.date, key: rec.key, name: rec.name, side: b.side === 'out' ? 'out' : 'in', site: x.site }); save(); emit('att', {}, org.id);
        schedLeave(org, rec.key, rec.date);
        return json(res, 200, { ok: true, site: x.site });
      }
      const name = str(b.name, 30) || '사무실', radius = ATT.cleanRadius(b.radius);
      if (sites.length >= ATT.SITE_MAX) return BAD(res, `사무실 위치는 ${ATT.SITE_MAX}곳까지 정할 수 있어요`);
      if (b.op === 'add') {
        const c = ATT.parseLatLng(b.latlng); if (!c) return BAD(res, '좌표를 확인해 주세요. 예: 37.5665, 126.9780');
        addSite(org, { name, radius, ...c }, user.name); return json(res, 200, { ok: true });
      }
      if (b.op === 'link') { if (!tgUsername) return BAD(res, '텔레그램 봇이 연결되지 않았어요'); return json(res, 200, { ok: true, link: attLink({ op: 'site', orgId: org.id, userId: user.id, name, radius }) }); }
      return BAD(res, '알 수 없는 요청이에요');
    }
    if (req.method === 'POST' && qs.get('set') === 'link') { const b = await body(req); setAttLink(org, user, !!b.on, 'web'); return json(res, 200, { ok: true }); } // 본인의 출근 링크 켜기·끄기
    if (req.method === 'POST' && qs.get('set') === 'absent') { // 무단 결근 취소
      if (!isOwner(user)) return BAD(res, '무단 결근은 기업 대표 계정만 취소할 수 있어요', 403);
      const b = await body(req), l = (att.leaves || []).find(x => x.key === b.key && x.date === b.date && x.type === 'absent');
      if (!l) return BAD(res, '없는 기록이에요', 404);
      att.leaves = att.leaves.filter(x => x !== l); KB.append(org.id, 'att', { at: Date.now(), op: 'absent-cancel', by: user.name, date: l.date, key: l.key, name: l.name }); save(); emit('att', {}, org.id);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && qs.get('set') === 'tg') { // 내 계정과 텔레그램 연결 (GPS 출퇴근)
      const b = await body(req);
      if (b.op === 'unlink') { user.tgUid = null; save(); emit('att', {}, org.id); return json(res, 200, { ok: true }); }
      if (!tgUsername) return BAD(res, '텔레그램 봇이 연결되지 않았어요');
      return json(res, 200, { ok: true, link: attLink({ op: 'user', orgId: org.id, userId: user.id }) });
    }
    if (req.method === 'POST') {
      const b = await body(req);
      if (b.action !== 'in' && b.action !== 'out') return BAD(res, '출근 또는 퇴근을 골라 주세요');
      const r = attendDo(org, { key: 'u:' + user.id, name: user.name, kind: 'web' }, b.action, ip, 'web');
      return r.ok ? json(res, 200, { ok: true, msg: r.msg, already: !!r.already }) : BAD(res, r.msg, r.code === 'ip' ? 403 : 400);
    }
    const seeGps = key => isOwner(user) || key === 'u:' + user.id; // 직원의 좌표는 대표와 본인만
    if (p === '/api/att.csv') {
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${org.name}_출퇴근_${month}.csv`)}` });
      return res.end(ATT.csv(att, month, seeGps));
    }
    const people = S.users.filter(u => u.orgId === org.id).map(u => ({ key: 'u:' + u.id, name: u.name, kind: 'web' }));
    const today = ATT.dayK(Date.now()), rep = ATT.monthReport(att, month, people, seeGps);
    const todayList = [...people, ...rep.people.filter(x => !people.some(p => p.key === x.key))].map(pp => { const r = (att.records || []).find(x => x.key === pp.key && x.date === today); return { key: pp.key, name: pp.name, kind: pp.kind, in: r ? r.in.at : null, out: r && r.out ? r.out.at : null, tag: r ? ATT.tagOf(att, r) : ATT.LEAVE[(ATT.leaveOn(att, pp.key, today) || {}).type] || '' }; });
    return json(res, 200, { owner: isOwner(user), ips: isOwner(user) ? att.ips || [] : undefined, ipCount: (att.ips || []).length, updatedBy: att.updatedBy || '', updatedAt: att.updatedAt || null, configured: !!(att.ips && att.ips.length), here: !!(att.ips && att.ips.length) && ATT.matcher(att.ips)(ip), geo: !!(att.sites && att.sites.length), sites: (att.sites || []).map(s => isOwner(user) ? { id: s.id, name: s.name, radius: s.radius, lat: s.lat, lng: s.lng, by: s.by } : { name: s.name, radius: s.radius }), tgBot: tgUsername || null, tgLinked: !!user.tgUid, linkOn: !user.attLinkOff, log: (att.log || []).filter(x => isOwner(user) || x.key === 'u:' + user.id).slice(-50).reverse().map(x => ({ at: x.at, name: x.name, text: x.text, via: x.via })), myIp: ip, memo: att.memo || '', me: todayList.find(x => x.key === 'u:' + user.id), today: todayList, report: rep,
      denied: (att.denied || []).slice(-30).reverse().map(d => ({ at: d.at, name: d.name, action: d.action, ip: d.ip || `${d.site} ${ATT.distText(d.dist)}`, via: d.via })) });
  }
  // ----- 구성원별 AI 사용량 -----
  if (p === '/api/usage' || p === '/api/usage.csv') {
    const qs = new URL(req.url, 'http://x').searchParams;
    const days = Math.max(1, Math.min(366, parseInt(qs.get('days'), 10) || 30));
    if (p === '/api/usage.csv') {
      const k = KBM.kst();
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${org.name}_AI사용내역_${days}일_${k.y}${k.m}${k.d}.csv`)}` });
      return res.end(usageCsv(org, days));
    }
    return json(res, 200, usageReport(org, days));
  }
  // ----- 기업 지식베이스 -----
  if (p.startsWith('/api/kb')) {
    const qs = new URL(req.url, 'http://x').searchParams;
    const who = { name: user.name, k: 'u:' + user.id };
    if (p === '/api/kb' && req.method === 'GET') {
      const q = (qs.get('q') || '').trim(), kb = ensureKb(org);
      const live = kb.items.filter(x => !x.deleted);
      const items = q ? KBM.rank(live, q, 50) : live.slice().sort((a, b) => b.updatedAt - a.updatedAt);
      return json(res, 200, { items: items.map(kbView), trash: kb.items.filter(x => x.deleted).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100).map(kbView), status: kbStatus(org) });
    }
    if (p === '/api/kb/export' && req.method === 'GET') {
      const md = qs.get('format') === 'md', k = KBM.kst();
      res.writeHead(200, { 'content-type': md ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${org.name}_지식베이스_${k.y}${k.m}${k.d}.${md ? 'md' : 'json'}`)}` });
      return res.end(kbExport(org, md ? 'md' : 'json'));
    }
    if (req.method !== 'POST') return json(res, 405, {});
    const b = await body(req);
    if (p === '/api/kb') {
      let src = null, b2 = { ...b };
      if (b.roomId && b.msgId) { // 채팅 메시지를 지식으로 저장
        const room = S.rooms.find(r => r.id === b.roomId && r.orgId === org.id), m = room && room.msgs.find(x => x.id === b.msgId);
        if (!m) return BAD(res, '없는 메시지예요', 404);
        src = { roomId: room.id, roomName: room.name, msgId: m.id, from: m.from, botName: botById(m.from) ? botById(m.from).name : (m.name || m.by || ''), via: 'web' };
        if (!b2.body) b2.body = m.text;
      }
      const it = kbSave(org, { ...b2, source: src }, who);
      return it.error ? BAD(res, it.error) : json(res, 200, { ok: true, item: kbView(it) });
    }
    const m = p.match(/^\/api\/kb\/(\w+)(?:\/(delete|restore))?$/);
    const it = m && ensureKb(org).items.find(x => x.id === m[1]);
    if (!it) return BAD(res, '없는 지식 항목이에요', 404);
    if (m[2] === 'delete' || m[2] === 'restore') {
      it.deleted = m[2] === 'delete'; it.updatedAt = Date.now();
      KB.append(org.id, 'kb', { at: it.updatedAt, op: m[2], by: user.name, item: kbView(it) });
      save(); emit('kb', {}, org.id); return json(res, 200, { ok: true });
    }
    if (it.deleted) return BAD(res, '휴지통의 항목은 먼저 되살려 주세요');
    const r = kbEdit(org, it, b, who);
    return r.error ? BAD(res, r.error) : json(res, 200, { ok: true, item: kbView(r) });
  }
  // ----- 게시판 -----
  if (p.startsWith('/api/board')) {
    const qs = new URL(req.url, 'http://x').searchParams;
    if (p === '/api/board' && req.method === 'GET') {
      const board = qs.get('board') === 'rec' ? 'rec' : 'qna';
      const list = S.posts.filter(x => x.board === board && canSeePost(org, x)).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.at - a.at).slice(0, 200).map(x => postView(org, x));
      const used = Object.keys(org.botUse || {}).filter(id => canUseBot(org, id) && !(S.customBots.find(c => c.id === id && c.orgId === org.id)));
      return json(res, 200, { posts: list, recStats: board === 'rec' ? botRecStats() : undefined, recommendable: board === 'rec' ? used.map(id => ({ id, name: botNameOf(id) })) : undefined });
    }
    if (p === '/api/board/post' && req.method === 'GET') {
      const x = S.posts.find(y => y.id === qs.get('id'));
      if (!x || !canSeePost(org, x)) return BAD(res, '없는 글이거나 볼 수 없는 글이에요', 404);
      if (x.orgId === org.id && x.unreadAnswer) { x.unreadAnswer = false; save(); }
      return json(res, 200, postView(org, x, true));
    }
    if (req.method !== 'POST') return BAD(res, '없는 기능이에요', 404);
    const b = await body(req);
    const today = S.posts.filter(x => x.orgId === org.id && Date.now() - x.at < 864e5).length;
    if (p === '/api/board/post') {
      const board = b.board === 'rec' ? 'rec' : b.board === 'qna' ? 'qna' : null; if (!board) return BAD(res, '게시판을 골라 주세요');
      if (today >= 20) return BAD(res, '하루에 20개까지 쓸 수 있어요');
      const title = str(b.title, 60), text = String(b.body == null ? '' : b.body).replace(/\r/g, '').trim().slice(0, 2000);
      if (!title) return BAD(res, '제목을 적어 주세요');
      if (text.length < 5) return BAD(res, '내용을 5자 이상 적어 주세요');
      const x = { id: newId('p'), board, orgId: org.id, by: user.name, at: Date.now(), title, body: text, likes: [], replies: [], hidden: false, pinned: false };
      if (board === 'qna') x.secret = b.secret !== false;
      else {
        x.kind = b.kind === 'idea' ? 'idea' : 'rec';
        if (x.kind === 'rec') {
          const id = str(b.botId, 40);
          if (!canUseBot(org, id)) return BAD(res, '추천할 봇을 골라 주세요');
          if (S.customBots.some(c => c.id === id && c.orgId === org.id)) return BAD(res, '우리 기업이 만든 봇은 추천할 수 없어요');
          if (!((org.botUse || {})[id] > 0)) return BAD(res, '직접 써 본 봇만 추천할 수 있어요');
          const rating = Number(b.rating); if (!Number.isInteger(rating) || rating < 1 || rating > 5) return BAD(res, '별점을 1~5로 골라 주세요');
          if (S.posts.some(y => y.board === 'rec' && y.kind === 'rec' && y.botId === id && y.orgId === org.id && !y.hidden)) return BAD(res, '이 봇은 이미 추천했어요. 쓴 글에 댓글로 더해 주세요');
          x.botId = id; x.rating = rating;
        }
      }
      S.posts.push(x); save(); emit('board', { board }, '*');
      return json(res, 200, { ok: true, id: x.id });
    }
    const x = S.posts.find(y => y.id === b.id);
    if (!x || !canSeePost(org, x)) return BAD(res, '없는 글이거나 볼 수 없는 글이에요', 404);
    if (p === '/api/board/reply') {
      if (!canReply(org, x)) return BAD(res, '이 글에는 댓글을 달 수 없어요', 403);
      const text = String(b.body == null ? '' : b.body).replace(/\r/g, '').trim().slice(0, 1000); if (text.length < 2) return BAD(res, '댓글을 적어 주세요');
      if (x.replies.length >= 200) return BAD(res, '댓글이 너무 많아요');
      x.replies.push({ id: newId('r'), at: Date.now(), orgId: org.id, by: user.name, body: text });
      if (x.orgId !== org.id) notifyOrg(x.orgId, `게시판 글 "${x.title}"에 ${org.name}이(가) 댓글을 달았어요.`);
      save(); emit('board', { board: x.board, id: x.id }, '*'); return json(res, 200, postView(org, x, true));
    }
    if (p === '/api/board/like') {
      if (x.board !== 'rec' || x.orgId === org.id) return BAD(res, '공감할 수 없는 글이에요');
      const i = x.likes.indexOf(org.id); if (i >= 0) x.likes.splice(i, 1); else x.likes.push(org.id);
      save(); emit('board', { board: x.board }, '*'); return json(res, 200, { likes: x.likes.length, liked: i < 0 });
    }
    if (p === '/api/board/delete') {
      if (x.orgId !== org.id) return BAD(res, '우리 기업이 쓴 글만 지울 수 있어요', 403);
      S.posts = S.posts.filter(y => y !== x); save(); emit('board', { board: x.board }, '*'); return json(res, 200, { ok: true });
    }
    return BAD(res, '없는 기능이에요', 404);
  }
  // ----- 봇 마켓 (직접 만든 봇) -----
  if (p.startsWith('/api/bots')) {
    // 올리는 기업에게 보여 줄 원작 정보 (원작 봇 이름은 공개된 봇일 때만)
    const originView = d => d ? { orgName: (orgById(d.orgId) || {}).name || d.orgName, name: (S.customBots.find(x => x.id === d.botId) || {}).publicStatus === 'public' ? d.name : '', score: d.score, royalty: royaltyOf({ rec: S.customBots.find(x => x.id === d.botId) }) } : null;
    const mineBot = id => S.customBots.find(c => c.id === id && c.orgId === org.id);
    const view = c => ({ id: c.id, def: c.def, pending: c.pending, version: (c.versions || []).length, pricing: c.pricing, publicStatus: c.publicStatus, publicReason: c.publicReason, stats: c.stats || { uses: 0, earned: 0, byOrg: {} }, createdBy: c.createdBy, passes: Object.keys(c.passes || {}).filter(k => c.passes[k] > Date.now()).length, origin: c.derivedFrom ? originView(c.derivedFrom) : null, copies: S.customBots.filter(x => x.derivedFrom && x.derivedFrom.botId === c.id && !x.discarded).length, copyList: S.customBots.filter(x => x.derivedFrom && x.derivedFrom.botId === c.id && !x.discarded && x.def).map(x => ({ id: x.id, name: x.def.name, orgName: (orgById(x.orgId) || {}).name })), discarded: c.discarded ? { at: c.discarded.at, reason: c.discarded.reason } : null });
    if (p === '/api/bots/mine' && req.method === 'GET') return json(res, 200, { bots: S.customBots.filter(c => c.orgId === org.id).map(view), claims: S.claims.filter(x => x.orgId === org.id).slice(-20).reverse().map(x => ({ id: x.id, at: x.at, origName: ((S.customBots.find(c => c.id === x.origBotId) || {}).def || {}).name || '', target: x.targetBotId ? `${x.targetOrgName} "${x.targetName}"` : x.targetText, want: x.want, status: x.status, note: x.note })), reportable: S.customBots.filter(c => c.orgId !== org.id && c.def && !c.discarded && c.publicStatus === 'public').map(c => ({ id: c.id, name: c.def.name, orgName: (orgById(c.orgId) || {}).name })), prompt: MARKET.CLAUDE_PROMPT, kinds: MARKET.KINDS });
    if (p === '/api/bots/export' && req.method === 'GET') {
      const qs = new URL(req.url, 'http://x').searchParams;
      // 기본 봇과 우리 기업이 만든 봇만 내보냄 (다른 기업의 봇은 역할 지시문을 볼 수 없음)
      const id = str(qs.get('id'), 40), bi = BOTS.find(x => x.id === id && !x.soon), c = !bi && mineBot(id);
      if (!bi && !(c && c.def)) return BAD(res, '내보낼 수 없는 봇이에요 (기본 봇과 우리 기업이 만든 봇만 내보낼 수 있어요)', 404);
      const def = bi ? { name: bi.name, short: bi.short, color: bi.color, tag: bi.tag, desc: bi.desc, hello: bi.hello, quick: bi.quick, kind: bi.kind || 'chat', ppt: !!bi.ppt, role: bi.role } : c.def;
      const meta = { from: bi ? '함께봇 기본 봇' : org.name, version: bi ? '' : String((c.versions || []).length), at: todayKst(), source: bi ? 'builtin' : 'custom' };
      const fname = `${def.name.replace(/[\\/:*?"<>|\s]+/g, '_')}.hamkkebot.${qs.get('format') === 'json' ? 'json' : 'html'}`;
      const out = qs.get('format') === 'json' ? JSON.stringify(MARKET.exportDef(def, meta), null, 2) : MARKET.exportHtml(def, meta);
      res.writeHead(200, { 'content-type': qs.get('format') === 'json' ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fname)}` });
      return res.end(out);
    }
    if (req.method !== 'POST') return BAD(res, '없는 기능이에요', 404);
    const b = await body(req);
    if (p === '/api/bots/fetch') {
      const f = await MARKET.fetchPublic(str(b.url, 500)); if (f.error) return BAD(res, f.error);
      const e = MARKET.extractDef(f.text); if (e.error) return BAD(res, e.error);
      const v = MARKET.validateDef(e.def); return v.error ? BAD(res, v.error) : json(res, 200, { def: v.def, sourceUrl: f.finalUrl, meta: MARKET.readMeta(e.def), origin: originView(findOrigin(org, v.def.role, null)) });
    }
    if (p === '/api/bots/parse') {
      const e = MARKET.extractDef(String(b.text || '').slice(0, 300000)); if (e.error) return BAD(res, e.error);
      const v = MARKET.validateDef(e.def); return v.error ? BAD(res, v.error) : json(res, 200, { def: v.def, meta: MARKET.readMeta(e.def), origin: originView(findOrigin(org, v.def.role, null)) });
    }
    if (p === '/api/bots/submit') {
      const v = MARKET.validateDef(b.def); if (v.error) return BAD(res, v.error);
      let c;
      if (b.botId) { c = mineBot(b.botId); if (!c) return BAD(res, '우리 기업이 만든 봇이 아니에요', 404); if (c.discarded) return BAD(res, '운영 기관이 폐기한 봇이라 업데이트할 수 없어요'); }
      else { c = { id: 'u' + crypto.randomBytes(4).toString('hex'), orgId: org.id, def: null, versions: [], pricing: { perUse: null, passDays: null, passPrice: null }, publicStatus: null, passes: {}, stats: { uses: 0, earned: 0, byOrg: {} }, createdBy: user.name, createdAt: Date.now() }; S.customBots.push(c); }
      const derived = findOrigin(org, v.def.role, c);
      // 운영 기관이 폐기한 봇을 그대로(또는 거의 그대로) 다시 올리는 것은 막음
      const again = S.customBots.find(x => x !== c && x.orgId === org.id && x.discarded && x.def && MARKET.overlap(v.def.role, x.def.role, copyIgnore()).score);
      if (again) { if (!c.def && !c.versions.length) S.customBots = S.customBots.filter(x => x !== c); return BAD(res, `운영 기관이 폐기한 "${again.def.name}"과(와) 거의 같아서 올릴 수 없어요. 운영 기관에 문의해 주세요.`); }
      // 운영 기관이 폐기한 복사본과 같은 원작을 다시 베껴 올리는 것은 막음
      if (derived && S.customBots.some(x => x.orgId === org.id && x.discarded && x.discarded.originBotId === derived.botId)) { if (!c.def && !c.versions.length) S.customBots = S.customBots.filter(x => x !== c); return BAD(res, `운영 기관이 복사로 확인해 폐기한 봇과 같은 원작(${derived.orgName})을 베낀 것으로 보여 올릴 수 없어요. 직접 만든 봇이라면 운영 기관에 문의해 주세요.`); }
      c.pending = { def: v.def, by: user.name, at: Date.now(), sourceUrl: str(b.sourceUrl, 500), kind: c.def ? 'update' : 'new', derived };
      const room = S.rooms.find(r => r.id === b.roomId && r.orgId === org.id) || S.rooms.find(r => r.orgId === org.id);
      if (room) addMsg(room, { from: 'sys', text: `${user.name}님이 ${c.def ? `"${c.def.name}" 봇 업데이트` : `새 봇 "${v.def.name}"`}를 올렸어요. 확인하고 승인하면 우리 기업 봇 목록에 ${c.def ? '반영돼요' : '올라가요'}.`, botReq: { botId: c.id, status: null, kind: c.pending.kind, def: v.def, by: user.name, sourceUrl: c.pending.sourceUrl, origin: c.derivedFrom ? originView(c.derivedFrom) : originView(c.pending.derived) } });
      save(); emit('room', {}, org.id);
      return json(res, 200, { ok: true, id: c.id });
    }
    if (p === '/api/bots/review') {
      const c = mineBot(b.botId); if (!c || !c.pending) return BAD(res, '승인할 봇이 없어요', 404);
      const room = S.rooms.find(r => r.orgId === org.id && r.msgs.some(m => m.id === b.msgId));
      const msg = room && room.msgs.find(m => m.id === b.msgId);
      if (msg && msg.botReq) msg.botReq.status = b.approve ? 'approved' : 'rejected';
      if (!b.approve) {
        const was = c.pending; c.pending = null;
        if (!c.def) S.customBots = S.customBots.filter(x => x !== c);
        if (room) addMsg(room, { from: 'sys', text: `"${was.def.name}" ${was.kind === 'update' ? '업데이트' : '봇'}를 승인하지 않았어요${b.reason ? ` (${str(b.reason, 100)})` : ''}.` });
        save(); emit('room', {}, org.id); return json(res, 200, { ok: true });
      }
      c.versions.push({ def: c.pending.def, at: Date.now(), by: c.pending.by, approvedBy: user.name, sourceUrl: c.pending.sourceUrl });
      if (c.versions.length > 20) c.versions.shift();
      const wasPublic = c.publicStatus === 'public', kind = c.pending.kind, found = c.pending.derived;
      c.def = c.pending.def; c.pending = null;
      // 복사로 찾으면 원작 연결 (한 번 연결되면 내용을 조금씩 바꿔도 유지, 운영 기관만 풀 수 있음)
      if (found && !c.derivedFrom) {
        c.derivedFrom = { botId: found.botId, orgId: found.orgId, name: found.name, score: found.score, at: Date.now() };
        const oroom = S.rooms.find(r => r.orgId === found.orgId), roy = royaltyOf(originOf(c));
        if (oroom) addMsg(oroom, { from: 'sys', text: `${org.name}이(가) 올린 "${c.def.name}"이(가) 우리 기업의 "${found.name}"과(와) ${found.score}% 같아요. 이 봇이 쓰일 때마다 요청당 ${roy}토큰을 우리 기업이 받아요. 잘못 찾은 것이면 운영 기관에 알려 주세요.` });
      }
      if (wasPublic && kind === 'update') { c.publicStatus = 'pending'; c.publicReqAt = Date.now(); } // 공개 중인 봇이 바뀌면 관리자가 다시 확인
      if (room && c.derivedFrom) addMsg(room, { from: 'sys', text: `"${c.def.name}"은(는) ${(orgById(c.derivedFrom.orgId) || {}).name || '다른 기업'}이(가) 먼저 만든 봇과 ${c.derivedFrom.score}% 같아서 원작 봇으로 연결했어요. 이 봇을 쓸 때마다 요청당 ${royaltyOf(originOf(c))}토큰이 원작 기업에 가요.` });
      if (room) addMsg(room, { from: 'sys', text: `"${c.def.name}" ${kind === 'update' ? `업데이트(버전 ${c.versions.length})를 반영했어요` : '봇을 우리 기업 봇 목록에 올렸어요. "전문가 초대"에서 초대할 수 있어요'}.${wasPublic && kind === 'update' ? ' 다른 기업에 공개 중이던 봇이라 관리자 확인이 끝날 때까지 다른 기업은 잠시 쓸 수 없어요.' : ''}` });
      save(); emit('room', {}, org.id); return json(res, 200, { ok: true });
    }
    if (p === '/api/bots/claim') {
      // 원작 기업이 "이 봇이 우리 봇을 복사했다"고 운영 기관에 요구 (폐기 또는 원작 연결)
      const o = mineBot(b.origBotId); if (!o || !o.def || o.discarded) return BAD(res, '우리 기업이 만든 봇을 원작으로 골라 주세요', 404);
      const want = b.want === 'discard' ? 'discard' : b.want === 'link' ? 'link' : null; if (!want) return BAD(res, '폐기 또는 원작 연결 중 하나를 골라 주세요');
      const reason = str(b.reason, 500); if (reason.length < 5) return BAD(res, '왜 복사라고 보는지 적어 주세요 (5자 이상)');
      let t = null, targetText = '';
      if (b.targetBotId) {
        t = S.customBots.find(x => x.id === b.targetBotId && x.def && !x.discarded && x.orgId !== org.id);
        // 우리가 볼 수 있는 봇만: 공개된 봇, 또는 우리 봇의 복사로 이미 연결된 봇
        if (!t || !(t.publicStatus === 'public' || (t.derivedFrom && t.derivedFrom.botId === o.id))) return BAD(res, '신고할 수 있는 봇이 아니에요. 목록에 없으면 기업·봇 이름을 적어 주세요', 404);
      } else { targetText = str(b.targetText, 200); if (targetText.length < 2) return BAD(res, '복사한 봇을 고르거나, 어느 기업의 어떤 봇인지 적어 주세요'); }
      if (S.claims.filter(x => x.orgId === org.id && x.status === 'open').length >= 10) return BAD(res, '처리 중인 신고가 10개예요. 운영 기관 결정을 기다려 주세요');
      if (t && S.claims.some(x => x.status === 'open' && x.targetBotId === t.id && x.orgId === org.id)) return BAD(res, '이미 신고한 봇이에요');
      const cl = { id: newId('q'), at: Date.now(), orgId: org.id, by: user.name, origBotId: o.id, targetBotId: t ? t.id : null, targetText, targetName: t ? t.def.name : '', targetOrgName: t ? (orgById(t.orgId) || {}).name : '', want, reason, status: 'open', note: '', decidedAt: null };
      S.claims.push(cl); save(); emit('room', {}, '*');
      const room = S.rooms.find(r => r.orgId === org.id);
      if (room) addMsg(room, { from: 'sys', text: `${user.name}님이 "${o.def.name}"의 복사로 보이는 봇(${t ? `${cl.targetOrgName} "${cl.targetName}"` : targetText})을 운영 기관에 신고했어요 (요구: ${want === 'discard' ? '폐기' : '원작으로 연결'}). 결정되면 알려 드려요.` });
      return json(res, 200, { ok: true, id: cl.id });
    }
    if (p === '/api/bots/pricing') {
      const c = mineBot(b.botId); if (!c) return BAD(res, '우리 기업이 만든 봇이 아니에요', 404);
      const int = (v, lo, hi) => v === '' || v == null ? null : (Number.isInteger(Number(v)) && Number(v) >= lo && Number(v) <= hi ? Number(v) : NaN);
      const perUse = int(b.perUse, 0, 1000), passDays = int(b.passDays, 1, 365), passPrice = int(b.passPrice, 1, 100000);
      if ([perUse, passDays, passPrice].some(Number.isNaN)) return BAD(res, '요청당 0~1000, 이용권 1~365일·1~100000토큰 사이 정수로 정해 주세요');
      if ((passDays == null) !== (passPrice == null)) return BAD(res, '기간 이용권은 기간과 토큰을 함께 정해 주세요');
      c.pricing = { perUse, passDays, passPrice }; save(); emit('room', {}, '*');
      return json(res, 200, { ok: true });
    }
    if (p === '/api/bots/publish' || p === '/api/bots/unpublish' || p === '/api/bots/delete') {
      const c = mineBot(b.botId); if (!c) return BAD(res, '우리 기업이 만든 봇이 아니에요', 404);
      if (c.discarded) return BAD(res, '운영 기관이 폐기한 봇이에요');
      if (p === '/api/bots/delete') { refundPasses(c, '만든 기업이 삭제'); S.customBots = S.customBots.filter(x => x !== c); save(); emit('room', {}, '*'); return json(res, 200, { ok: true }); }
      if (p === '/api/bots/unpublish') { c.publicStatus = null; refundPasses(c, '만든 기업이 공개 중단'); save(); emit('room', {}, '*'); return json(res, 200, { ok: true }); }
      if (!c.def) return BAD(res, '먼저 기업방에서 승인해 주세요');
      const pr = c.pricing || {};
      if (pr.perUse == null && pr.passPrice == null) return BAD(res, '다른 기업이 쓸 때의 토큰(요청당 또는 기간 이용권)을 먼저 정해 주세요. 무료로 공개하려면 요청당 0으로 정하세요.');
      c.publicStatus = 'pending'; c.publicReqAt = Date.now(); c.publicReason = null; save(); emit('room', {}, org.id);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/bots/pass') {
      const c = S.customBots.find(x => x.id === b.botId && x.publicStatus === 'public' && x.orgId !== org.id);
      if (!c) return BAD(res, '이용권을 살 수 있는 봇이 아니에요', 404);
      const pr = c.pricing || {}; if (pr.passPrice == null) return BAD(res, '이 봇은 기간 이용권이 없어요');
      if (!reserveTokens(org, pr.passPrice)) return BAD(res, `이용권은 ${pr.passPrice}토큰이에요. 잔액(${org.wallet}토큰)이 부족해요.`);
      c.passes = c.passes || {};
      const start = Math.max(Date.now(), c.passes[org.id] || 0), until = start + pr.passDays * 864e5;
      c.passes[org.id] = until;
      const o = originOf(c), to = o && orgById(o.orgId) && o.orgId !== org.id ? o : null;
      // 환불할 때 누가 얼마를 받았는지 알 수 있게 구매마다 기록
      c.passLog = c.passLog || [];
      const pay = payShare(org, c, pr.passPrice, 'pass', null, to) || { fee: 0 };
      c.passLog.push({ orgId: org.id, paidTo: to ? to.orgId : c.orgId, amount: pr.passPrice, fee: pay.fee, start, until, at: Date.now() });
      emit('room', {}, org.id);
      return json(res, 200, { ok: true, until: c.passes[org.id] });
    }
    return BAD(res, '없는 기능이에요', 404);
  }

  // ----- 일정표 -----
  if (p === '/api/sched' && req.method === 'GET') { const sc = ensureSched(org); return json(res, 200, { url: schedUrl(org), v: sc.v, items: sc.items, log: sc.log.slice(0, 30) }); }
  if (p === '/api/todo/token' && req.method === 'POST') { const td = ensureTodo(org); td.token = crypto.randomBytes(12).toString('hex'); td.editToken = crypto.randomBytes(16).toString('hex'); save(); emit('todo', {}, org.id); return json(res, 200, { url: todoUrl(org), editUrl: todoEditUrl(org) }); }
  if (p === '/api/sched/token' && req.method === 'POST') { const sc = ensureSched(org); sc.token = crypto.randomBytes(12).toString('hex'); save(); emit('sched', {}, org.id); return json(res, 200, { url: schedUrl(org) }); }

  // ----- IR 자료 -----
  if (p.startsWith('/api/ir')) {
    const ir = ensureIr(org), url = new URL(req.url, 'http://x');
    const meta = v => ({ id: v.id, n: v.n, at: v.at, note: v.note, request: v.request, title: v.outline.title, count: v.outline.slides.length });
    if (req.method === 'GET') {
      if (p === '/api/ir') {
        const cur = irLatest(org);
        return json(res, 200, {
          current: cur ? { ...meta(cur), outline: cur.outline } : null, versions: ir.versions.slice().reverse().map(meta),
          comments: ir.comments, final: ir.final, vcs: ir.vcs, hasBot: S.rooms.some(r => r.orgId === org.id && r.bots.includes('ir')),
          reviewers: ir.reviewers.map(id => expertById(id)).filter(Boolean).map(e => ({ id: e.id, name: e.name, field: e.field })),
          experts: publicExperts().map(e => ({ id: e.id, name: e.name, field: e.field, inConsult: S.rooms.some(r => r.orgId === org.id && (r.humans || []).includes(e.id)) }))
        });
      }
      if (p === '/api/ir/version') { const v = ir.versions.find(x => x.id === url.searchParams.get('id')); return v ? json(res, 200, { ...meta(v), outline: v.outline }) : BAD(res, '없는 버전이에요', 404); }
      if (p === '/api/ir/pptx') {
        if (!ir.final) return BAD(res, '먼저 최종 확정해 주세요', 400);
        const v = ir.versions.find(x => x.id === ir.final.id); if (!v) return BAD(res, '확정한 버전을 찾을 수 없어요', 404);
        const buf = await DECK.buildDeck(v.outline, org.name);
        const fname = `${String(org.name || '기업').replace(/[\\/:*?"<>|\s]+/g, '_')}_IR_v${v.n}_최종.pptx`;
        res.writeHead(200, { 'content-type': PPTX_MIME, 'content-length': buf.length, 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fname)}` });
        return res.end(buf);
      }
      return BAD(res, '없는 기능이에요', 404);
    }
    if (req.method !== 'POST') return BAD(res, '없는 기능이에요', 404);
    const b = await body(req);
    if (p === '/api/ir/comment') { const r = addIrComment(org, b.slide, b.text, { kind: 'org', name: user.name, id: user.id }); return r.error ? BAD(res, r.error) : json(res, 200, { ok: true, id: r.comment.id }); }
    if (p === '/api/ir/dismiss') { const c = ir.comments.find(x => x.id === b.id && x.status === 'open'); if (!c) return BAD(res, '없는 코멘트예요', 404); c.status = 'dismissed'; c.reply = str(b.reason, 200) || '기업이 반영하지 않기로 함'; save(); emit('ir', {}, org.id); emitIrx(org); return json(res, 200, { ok: true }); }
    if (p === '/api/ir/apply') {
      const room = S.rooms.find(r => r.orgId === org.id && r.bots.includes('ir'));
      if (!room) return BAD(res, '먼저 채팅방에 IR 봇을 초대해 주세요');
      const n = ir.comments.filter(c => c.status === 'open').length;
      if (!n) return BAD(res, '반영할 코멘트가 없어요');
      addMsg(room, { from: 'me', text: `전문가 코멘트 ${n}개를 반영해 주세요` });
      await runBot(room, 'ir', `전문가 코멘트 ${n}개를 반영해 주세요`, { author: user.name, uid: user.id, source: 'web' });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/ir/final') {
      const v = ir.versions.find(x => x.id === b.versionId); if (!v) return BAD(res, '없는 버전이에요', 404);
      const marks = JSON.stringify(v.outline.slides).match(/\[확인 필요/g) || [];
      const open = ir.comments.filter(c => c.status === 'open').length;
      if ((marks.length || open) && !b.force) return json(res, 409, { error: `아직 [확인 필요] ${marks.length}곳, 반영하지 않은 코멘트 ${open}개가 있어요. 그래도 확정할까요?`, marks: marks.length, open });
      ir.final = { id: v.id, n: v.n, at: Date.now(), by: user.name }; save(); emit('ir', {}, org.id);
      const room = irRoom(org); if (room) addMsg(room, { from: 'sys', text: `IR v${v.n}을 최종 확정했어요. "IR 자료" 화면에서 PPTX로 내려받을 수 있어요.` });
      notifyIrExperts(org, `IR v${v.n}이 최종 확정됐어요. 검토해 주셔서 감사합니다.`);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/ir/unfinal') { ir.final = null; save(); emit('ir', {}, org.id); return json(res, 200, { ok: true }); }
    if (p === '/api/ir/reviewer') {
      const ex = expertById(b.expertId); if (!ex || !ex.tgChatId) return BAD(res, '없는 전문가예요', 404);
      if (b.add) { if (!ir.reviewers.includes(ex.id)) ir.reviewers.push(ex.id); }
      else ir.reviewers = ir.reviewers.filter(id => id !== ex.id);
      save(); emit('ir', {}, org.id); emitIrx(org);
      if (b.add && irLatest(org)) notifyIrExperts(org, `${org.name}이(가) IR 자료 검토를 부탁했어요 (현재 v${irLatest(org).n}). 장별로 코멘트를 남겨 주세요.`, [ex.id]);
      return json(res, 200, { ok: true });
    }
    return BAD(res, '없는 기능이에요', 404);
  }

  // ----- 마케팅 봇 PPT 내려받기 -----
  if (p === '/api/deck/download' && req.method === 'GET') {
    const d = deckById(org, new URL(req.url, 'http://x').searchParams.get('id'));
    if (!d) return BAD(res, '없는 PPT예요', 404);
    const buf = await DECK.buildDeck(d.outline, org.name);
    res.writeHead(200, { 'content-type': PPTX_MIME, 'content-length': buf.length, 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(deckFileName(org, d))}` });
    return res.end(buf);
  }

  // ----- 랜딩페이지 -----
  if (p.startsWith('/api/site')) {
    const site = ensureSite(org), url = new URL(req.url, 'http://x');
    if (req.method === 'GET') {
      if (p === '/api/site') return json(res, 200, { slug: site.slug, published: site.published, url: site.slug ? siteUrl(site.slug) : null, versions: site.versions.slice().reverse().map(v => ({ id: v.id, n: v.n, at: v.at, note: v.note, request: v.request, title: DOC.pageTitle(v.html), docN: v.docN })) });
      const v = siteVersion(org, url.searchParams.get('id'));
      if (!v) return BAD(res, '없는 버전이에요', 404);
      if (p === '/api/site/preview') { res.writeHead(200, { ...SITE_HEADERS, 'cache-control': 'no-store' }); return res.end(v.html); }
      if (p === '/api/site/download') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(siteFileName(org, v))}` }); return res.end(v.html); }
      return BAD(res, '없는 기능이에요', 404);
    }
    if (req.method !== 'POST') return BAD(res, '없는 기능이에요', 404);
    const b = await body(req);
    if (p === '/api/site/publish') {
      const v = siteVersion(org, b.versionId); if (!v) return BAD(res, '없는 버전이에요', 404);
      const slug = str(b.slug || site.slug || '', 40).toLowerCase();
      const e = slugError(slug); if (e) return BAD(res, e);
      if (S.orgs.some(o => o !== org && o.site && o.site.slug === slug)) return BAD(res, '다른 기업이 이미 쓰는 주소예요');
      const oldSlug = site.slug;
      site.slug = slug; site.published = v.id; site.publishedAt = Date.now(); save();
      const check = await selfCheck(slug);
      const ok = check.status === 200 && check.title === DOC.pageTitle(v.html) && check.csp && check.noScript;
      const room = S.rooms.find(r => r.id === b.roomId && r.orgId === org.id);
      const line = ok ? `랜딩페이지 v${v.n}을 게시했어요: ${siteUrl(slug)}\n등록 확인: 공개 주소에 접속해 보니 정상이에요 (응답 200 · ${(check.bytes / 1024).toFixed(1)}KB · ${check.ms}ms · 제목 "${check.title}" · 스크립트 없음 · 보안 헤더 적용).${oldSlug && oldSlug !== slug ? `\n이전 주소 /s/${oldSlug}는 이제 열리지 않아요.` : ''}`
        : `랜딩페이지 v${v.n}을 게시했지만 등록 확인에 실패했어요 (응답 ${check.status || check.error}). 관리자에게 알려 주세요.`;
      if (room) addMsg(room, { from: 'sys', text: line }); else emit('room', {}, org.id);
      return json(res, ok ? 200 : 502, { ok, url: siteUrl(slug), check });
    }
    if (p === '/api/site/unpublish') {
      if (!site.published) return BAD(res, '게시된 페이지가 없어요');
      site.published = null; save(); emit('room', {}, org.id);
      return json(res, 200, { ok: true });
    }
    return BAD(res, '없는 기능이에요', 404);
  }

  // ----- 기업 정보 문서 -----
  if (p.startsWith('/api/doc')) {
    const d = ensureDoc(org), url = new URL(req.url, 'http://x');
    if (req.method === 'GET') {
      if (p === '/api/doc') {
        const cur = docCurrent(org);
        return json(res, 200, {
          current: { ...docMeta(cur), html: cur.html },
          pending: d.versions.filter(v => v.status === 'pending').map(v => ({ ...docMeta(v), html: v.html, base: (docVersion(org, v.basedOn) || {}).n })),
          history: d.versions.filter(v => v.status !== 'pending').slice().reverse().map(docMeta)
        });
      }
      const v = docVersion(org, url.searchParams.get('id') || d.current);
      if (!v) return BAD(res, '없는 버전이에요', 404);
      if (p === '/api/doc/version') return json(res, 200, { ...docMeta(v), html: v.html });
      if (p === '/api/doc/download') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(docFileName(org, v))}` });
        return res.end(DOC.wrapDocument(`${org.name} 기업 정보`, v.html, `v${v.n}`));
      }
      return BAD(res, '없는 기능이에요', 404);
    }
    if (req.method !== 'POST') return BAD(res, '없는 기능이에요', 404);
    const b = await body(req);
    const me = { kind: 'org', name: user.name, id: user.id };
    if (p === '/api/doc/save') {
      // 기업이 웹에서 고쳐 저장 → 바로 새 버전. 그사이 다른 버전이 승인됐으면 덮어쓰기 전에 알려 줌
      if (b.basedOn && b.basedOn !== d.current && !b.force) return BAD(res, `편집하는 동안 문서가 v${docCurrent(org).n}으로 바뀌었어요. 최신본을 확인한 뒤 다시 저장하거나, 그대로 덮어쓰려면 "그래도 저장"을 눌러 주세요.`, 409);
      const html = DOC.sanitizeHtml(b.html);
      if (!html) return BAD(res, '빈 문서는 저장할 수 없어요');
      if (html === docCurrent(org).html) return BAD(res, '바뀐 내용이 없어요');
      const v = addVersion(org, { html, by: me, note: b.note || '웹에서 직접 편집', status: 'approved', basedOn: b.basedOn });
      return json(res, 200, { ok: true, id: v.id, n: v.n, cleaned: html !== String(b.html || '').trim() });
    }
    if (p === '/api/doc/revert') {
      const old = docVersion(org, b.id);
      if (!old || old.status !== 'approved') return BAD(res, '되돌릴 수 있는 버전이 아니에요', 404);
      if (old.id === d.current) return BAD(res, '이미 현재 버전이에요');
      const v = addVersion(org, { html: old.html, by: me, note: `v${old.n}(으)로 되돌림`, status: 'approved', basedOn: d.current });
      return json(res, 200, { ok: true, n: v.n });
    }
    if (p === '/api/doc/generate') {
      if (d.versions.some(v => v.status === 'pending' && v.by.kind === 'bot')) return BAD(res, '함께봇 정리안이 이미 기다리고 있어요. 먼저 승인하거나 거절해 주세요.');
      const cost = AI_READY ? costOf('summary') : 0; // AI 없이 붙이기만 하는 경우는 무료
      if (!reserveTokens(org, cost)) return BAD(res, `함께봇 문서 정리는 ${cost}토큰을 써요. 잔액(${org.wallet}토큰)이 부족해요.`);
      const r = await ACT.run({ orgId: org.id, botId: 'doc', member: memberOf({ uid: user.id }) }, () => generateDocProposal(org, user));
      if (r.error) { refundTokens(org, cost); return BAD(res, r.error); }
      chargeRecord(org, cost, { botId: 'summary', botName: '함께봇 문서 정리' });
      return json(res, 200, { ok: true, id: r.version.id, n: r.version.n, cost });
    }
    if (p === '/api/doc/approve' || p === '/api/doc/reject') {
      const v = docVersion(org, b.id);
      if (!v || v.status !== 'pending') return BAD(res, '이미 처리됐거나 없는 수정안이에요', 404);
      const ex = v.by.kind === 'expert' && expertById(v.by.id);
      const notify = t => { if (ex && ex.tgChatId) tgSend(ex.tgChatId, t); };
      if (p === '/api/doc/reject') {
        v.status = 'rejected'; v.decidedBy = me; v.reason = str(b.reason, 200); save(); emit('doc', { orgId: org.id }, org.id);
        notify(`${org.name}이(가) 기업 정보 문서 수정안 v${v.n}을 반영하지 않기로 했어요.${v.reason ? ' 사유: ' + v.reason : ''}`);
        return json(res, 200, { ok: true });
      }
      // 기업이 수정안을 조금 고쳐서 승인할 수도 있음
      const edited = b.html != null ? DOC.sanitizeHtml(b.html) : null;
      if (edited === '') return BAD(res, '빈 문서는 승인할 수 없어요');
      const changed = !!edited && edited !== v.html;
      v.status = 'approved'; v.decidedBy = me;
      if (changed) { v.html = edited; v.note = `${v.note} (기업이 고쳐서 승인)`; }
      d.current = v.id; save(); emit('doc', { orgId: org.id }, org.id);
      notify(`${org.name}이(가) 기업 정보 문서 수정안 v${v.n}을 승인했어요. 이제 이 내용이 기업 정보로 쓰여요.${changed ? ' (기업이 일부 고쳐서 반영)' : ''}`);
      return json(res, 200, { ok: true, n: v.n });
    }
    return BAD(res, '없는 기능이에요', 404);
  }

  if (req.method !== 'POST') return BAD(res, '없는 기능이에요', 404);
  const b = await body(req);

  if (p === '/api/password') {
    if (!checkPw(user, '' + (b.current || ''))) return BAD(res, '현재 비밀번호가 맞지 않아요');
    const e = pwError(b.next); if (e) return BAD(res, e);
    setPw(user, b.next);
    for (const t in S.sessions) if (S.sessions[t].userId === user.id && t !== sess.token) delete S.sessions[t];
    save(); return json(res, 200, { ok: true });
  }
  if (p === '/api/org') {
    org.name = str(b.name, 40) || org.name;
    for (const k of ['mission', 'product', 'target', 'tone']) org[k] = str(b[k], 300);
    save(); emit('room', {}, org.id); return json(res, 200, { ok: true });
  }
  if (p === '/api/rooms') {
    const r = { id: newId('r'), orgId: org.id, name: str(b.name, 40) || '새 채팅방', bots: ['sched'], schedAuto: true, humans: [], msgs: [] };
    S.rooms.unshift(r); save(); emit('room', { roomId: r.id }, org.id); return json(res, 200, r);
  }
  const m = p.match(/^\/api\/rooms\/(\w+)\/(invite|kick|messages|link|unlink|rename|call|end|review|pay|cancelcall|join)$/);
  const room = m && roomById(m[1]);
  if (!room || room.orgId !== org.id) return BAD(res, '방이 없어요', 404); // 다른 기업의 방은 없는 것으로 취급
  const act = m[2];
  if (act === 'invite') {
    const bot = botById(b.botId); if (!bot || !canUseBot(org, bot.id)) return BAD(res, '없는 봇이에요');
    if (!room.bots.includes(bot.id)) {
      room.bots.push(bot.id); addMsg(room, { from: 'sys', text: `${bot.name}을(를) 초대했어요` }); addMsg(room, { from: bot.id, text: bot.hello });
      if (room.tgChatId) tgSend(room.tgChatId, `[${bot.name}] 이 방에 초대됐어요. /${bot.id} 요청내용 으로 불러 주세요.`);
    }
    return json(res, 200, { ok: true });
  }
  if (act === 'kick') { if (b.botId === 'sched') room.schedAuto = false; room.bots = room.bots.filter(x => x !== b.botId); addMsg(room, { from: 'sys', text: `${(BOTS.find(x => x.id === b.botId) || {}).name || '봇'}이(가) 나갔어요` }); return json(res, 200, { ok: true }); }
  if (act === 'rename') { room.name = str(b.name, 40) || room.name; save(); emit('room', { roomId: room.id }, org.id); return json(res, 200, { ok: true }); }
  if (act === 'link') { room.linkCode = code6(); save(); return json(res, 200, { code: room.linkCode, username: tgUsername }); }
  if (act === 'unlink') { if (room.tgChatId) tgSend(room.tgChatId, '웹앱에서 연결을 해제했어요.'); room.tgChatId = null; room.tgTitle = null; addMsg(room, { from: 'sys', text: '텔레그램 연결이 해제됐어요' }); return json(res, 200, { ok: true }); }
  if (act === 'join') {
    // 팀방에서 온 참여 요청 승인·거절 (요청 메시지 하나당 한 번)
    const src = room.msgs.find(x => x.id === b.msgId);
    if (!src || !src.join) return BAD(res, '참여 요청이 없어요', 404);
    if (src.join.status) return BAD(res, '이미 처리된 요청이에요');
    const ex = expertById(src.join.expertId); if (!ex || !ex.tgChatId) return BAD(res, '전문가가 삭제됐어요', 404);
    const tell = t => { if (src.join.teamId) tgSend(src.join.teamId, t); else dmExpert(ex, room, t); };
    if (!b.approve) {
      src.join.status = 'declined'; save();
      addMsg(room, { from: 'sys', text: `${ex.name} 전문가의 참여 요청을 거절했어요` }, { fromTeam: true });
      tell(`"${roomLabel(room)}" 기업이 ${ex.name}님의 참여 요청을 이번에는 거절했어요.`);
      return json(res, 200, { ok: true });
    }
    if ((room.humans || []).includes(ex.id)) { src.join.status = 'approved'; save(); return json(res, 200, { ok: true }); }
    src.join.status = 'approved'; save();
    await callExpert(room, ex, '', { joined: true, rate: src.join.rate }); // 요청 때 보여 준 단가로 고정
    return json(res, 200, { ok: true });
  }
  if (act === 'cancelcall') {
    const req = (room.pending || []).find(p => p.expertId === b.expertId);
    if (!req) return BAD(res, '기다리는 요청이 없어요', 404);
    room.pending = room.pending.filter(p => p !== req);
    const ex = expertById(req.expertId);
    if (ex && ex.tgChatId) { if (req.msgId) tg('editMessageReplyMarkup', { chat_id: ex.tgChatId, message_id: req.msgId, reply_markup: { inline_keyboard: [] } }); dmExpert(ex, room, '기업이 상담 요청을 취소했어요.'); }
    addMsg(room, { from: 'sys', text: `${ex ? ex.name : '전문가'} 상담 요청을 취소했어요` });
    return json(res, 200, { ok: true });
  }
  if (act === 'pay') {
    const src = room.msgs.find(x => x.id === b.msgId);
    if (!src || !src.pay) return BAD(res, '상담 종료 기록이 없어요', 404);
    if (src.pay.paid != null) return BAD(res, '이미 처리된 상담이에요');
    const ex = expertById(src.pay.expertId); if (!ex) return BAD(res, '전문가가 삭제됐어요', 404);
    if (b.skip) { src.pay.paid = 0; save(); emit('room', { roomId: room.id }, org.id); return json(res, 200, { ok: true }); }
    const amt = toAmount(b.amount); if (!amt) return BAD(res, '1 이상의 정수로 입력해 주세요');
    ensureFunds(org, amt);
    if (amt > org.wallet) return BAD(res, `잔액이 부족해요 (현재 ${org.wallet}개). 관리자에게 충전을 요청해 주세요.`);
    const ef = takeFee('e:' + ex.id, amt);
    ledger.transfer(org.id, 'platform', amt, 'expert_pay'); fromPlatform('exp:' + ex.id, ef.net, 'expert_pay'); src.pay.paid = amt; // 운영 기관 몫은 운영 기관 지갑에 남음
    const memo = str(b.memo, 200);
    if (ef.fee) record(org, { type: 'fee', amount: ef.fee, source: 'pay', gross: amt, expertName: ex.name });
    record(org, { type: 'pay', amount: amt, expertNet: ef.net, fee: ef.fee, expertId: ex.id, expertName: ex.name, expertAfter: ex.balance, roomId: room.id, roomName: room.name, memo, minutes: src.pay.minutes, rate: src.pay.rate, suggested: src.pay.suggested });
    afterSpend(org);
    addMsg(room, { from: 'sys', text: `${ex.name} 전문가에게 상담 토큰 ${amt}개를 보냈어요 (남은 잔액 ${org.wallet}개)` });
    if (ex.tgChatId) dmExpert(ex, room, `상담 토큰 ${ef.net}개를 받았어요${ef.fee ? ` (기업이 보낸 ${amt}개 중 운영 기관 몫 ${ef.fee}개 제외)` : ''}.${memo ? '\n메시지: ' + memo : ''}\n현재 잔액: ${ex.balance}개`);
    return json(res, 200, { ok: true, wallet: org.wallet });
  }
  if (act === 'call' || act === 'end' || act === 'review') {
    const ex = expertById(b.expertId);
    if (!ex) return BAD(res, '없는 전문가예요', 404);
    if (!ex.tgChatId) return BAD(res, '아직 텔레그램 등록을 마치지 않은 전문가예요');
    if (act === 'end') { if (!(room.humans || []).includes(ex.id)) return BAD(res, '진행 중인 상담이 아니에요'); await endConsult(room, ex); return json(res, 200, { ok: true }); }
    const inRoom = (room.humans || []).includes(ex.id);
    if (!inRoom && !ex.rate) return BAD(res, '아직 시간당 토큰을 정하지 않은 전문가예요');
    if (!inRoom && !ex.available) return BAD(res, '이 전문가는 지금 상담을 받지 않아요');
    let question;
    if (act === 'call') question = str(b.text, 4000);
    else {
      const src = room.msgs.find(x => x.id === b.msgId);
      if (!src) return BAD(res, '없는 메시지예요', 404);
      const who = (BOTS.find(x => x.id === src.from) || {}).name || '봇';
      question = `아래 초안을 검토해 주세요. 사실과 다르거나 과장된 표현이 있는지 봐 주시면 좋아요.\n\n--- ${who} 초안 ---\n${src.text}`;
    }
    // 새 상담인데 잔액이 1시간 단가보다 적으면 바로 연결하지 않고 전문가에게 먼저 물음
    if (!inRoom) ensureFunds(org, ex.rate);
    if (!inRoom && org.wallet < ex.rate) {
      const err = await requestCall(room, ex, question);
      return err ? BAD(res, err) : json(res, 200, { ok: true, requested: true });
    }
    await callExpert(room, ex, question);
    return json(res, 200, { ok: true });
  }
  if (act === 'messages') {
    const text = str(b.text, 4000);
    if (!text) return BAD(res, '빈 메시지예요');
    // 「/story 등록 김순자」 등 — 연결 코드가 들어가므로 텔레그램 단톡·전문가에게 전달하지 않음
    const sc = storyCommand(text, b.to === 'story' && room.bots.includes('story'));
    if (sc !== null) {
      addMsg(room, { from: 'me', text, to: 'story', by: user.name, uid: user.id }, { fromTeam: true });
      addMsg(room, { from: 'story', text: runStoryCommand(org, user, sc) }, { fromTeam: true });
      return json(res, 200, { ok: true });
    }
    const em = text.trim().match(/^\/(?:end|(\w+)\s+(\S+))$/i), eb = em && em[1] ? em[1].toLowerCase() : null;
    if (em && (!eb || (botById(eb) && END_RE.test(em[2])))) {
      addMsg(room, { from: 'me', text, to: null, by: user.name, uid: user.id });
      const t = endBots(room, eb); addMsg(room, { from: 'sys', text: room.tgChatId ? t : t + '\n(웹 채팅에서는 받는 봇을 고르면 언제든 답해요)' }); if (room.tgChatId) tgSend(room.tgChatId, t);
      return json(res, 200, { ok: true });
    }
    addMsg(room, { from: 'me', text, to: b.to || null, by: user.name, uid: user.id });
    if (room.tgChatId) tgSend(room.tgChatId, `[웹앱] ${text}`);
    forwardToExperts(room, text);
    if (b.to === 'attend' && room.bots.includes('attend')) { await attendFromRoom(room, org, botById('attend'), text, { author: user.name, uid: user.id, source: 'web', ip: clientIp(req) }); return json(res, 200, { ok: true }); }
    if (b.to && room.bots.includes(b.to)) runBot(room, b.to, text, { author: user.name, uid: user.id, source: 'web' });
    return json(res, 200, { ok: true });
  }
}

// ---------- 구성원별 AI 사용량 ----------
// 모든 AI 호출(생성·검색)을 누가(구성원)·어디서(채팅방)·어떤 봇으로 썼는지 기록. 화면용 최근분은 S.usage, 전체는 archive/usage-*.jsonl
const PURPOSE_NAMES = { generate: '생성', web_search: '웹 검색(Claude)', search_plan: '검색어 정하기', search_answer: '검색 결과로 답하기', stt: '음성 받아쓰기', scene: 'AI 장면 만들기' };
function recordUsage(u) {
  const a = ACT.getStore() || {};
  const e = { id: newId('l'), type: 'llm', at: Date.now(), orgId: a.orgId || null, roomId: a.roomId || null, roomName: a.roomName || '', member: a.member || { k: 'sys', kind: 'system', name: '시스템' }, botId: a.botId || null,
    purpose: u.purpose || 'generate', provider: u.provider, model: u.model, in: Math.max(0, u.in | 0), out: Math.max(0, u.out | 0), est: !!u.est, ms: u.ms | 0, ok: !!u.ok, ...(u.searches ? { searches: u.searches } : {}) };
  S.usage.push(e); if (S.usage.length > 20000) S.usage.splice(0, S.usage.length - 20000);
  if (e.orgId) { KB.append(e.orgId, 'usage', e); emit('usage', {}, e.orgId); }
  save();
}
// 확정된 함께봇 토큰 차감도 같은 구성원으로 기록 (AI 토큰과 따로 집계)
function usageCharge(org, n, info) {
  const a = ACT.getStore(); if (!a) return;
  const e = { id: newId('l'), type: 'charge', at: Date.now(), orgId: org.id, roomId: a.roomId || null, roomName: a.roomName || '', member: a.member, botId: a.botId || null, hb: n, item: info && info.botName };
  S.usage.push(e); KB.append(org.id, 'usage', e);
}
const botLabel = id => id === 'doc' ? '함께봇 문서 정리' : id === 'expert_ask' ? '전문가 질문(/ask)' : (botById(id) || {}).name || id || '-';
function usageReport(org, days) {
  const from = Date.now() - days * 864e5;
  // 기간이 화면용 기록보다 길면 영구 기록에서 읽음 (정확한 전체)
  const recentFrom = S.usage.length ? S.usage[0].at : Infinity;
  const rows = from >= recentFrom ? S.usage.filter(e => e.orgId === org.id && e.at >= from) : KB.read(org.id, 'usage', from).filter(e => e.at >= from);
  const members = {}, bots = {}, daily = {};
  for (const u of S.users.filter(u => u.orgId === org.id)) members['u:' + u.id] = { key: 'u:' + u.id, name: u.name, kind: 'web', calls: 0, fails: 0, in: 0, out: 0, est: false, hb: 0, last: null };
  const tot = { calls: 0, fails: 0, in: 0, out: 0, hb: 0, est: false, searches: 0 };
  for (const e of rows) {
    const m = members[e.member.k] || (members[e.member.k] = { key: e.member.k, name: e.member.name, kind: e.member.kind, calls: 0, fails: 0, in: 0, out: 0, est: false, hb: 0, last: null });
    if (e.member.kind !== 'web') m.name = e.member.name;
    const b = bots[e.botId || '-'] || (bots[e.botId || '-'] = { id: e.botId, name: botLabel(e.botId), calls: 0, in: 0, out: 0, hb: 0 });
    const k = KBM.kst(e.at), d = `${k.y}-${k.m}-${k.d}`, dd = daily[d] || (daily[d] = { date: d, calls: 0, in: 0, out: 0, hb: 0 });
    if (e.type === 'charge') { m.hb += e.hb; b.hb += e.hb; dd.hb += e.hb; tot.hb += e.hb; continue; }
    m.calls++; b.calls++; dd.calls++; tot.calls++;
    if (!e.ok) { m.fails++; tot.fails++; }
    m.in += e.in; m.out += e.out; b.in += e.in; b.out += e.out; dd.in += e.in; dd.out += e.out; tot.in += e.in; tot.out += e.out;
    if (e.est) { m.est = true; tot.est = true; }
    tot.searches += e.searches || 0;
    if (!m.last || e.at > m.last) m.last = e.at;
  }
  const days_ = [];
  for (let i = Math.min(days, 90) - 1; i >= 0; i--) { const k = KBM.kst(Date.now() - i * 864e5), d = `${k.y}-${k.m}-${k.d}`; days_.push(daily[d] || { date: d, calls: 0, in: 0, out: 0, hb: 0 }); }
  const ai = LLM.info();
  return {
    days, from, totals: tot,
    members: Object.values(members).sort((a, b) => (b.in + b.out) - (a.in + a.out) || b.hb - a.hb),
    bots: Object.values(bots).sort((a, b) => (b.in + b.out) - (a.in + a.out)),
    daily: days_,
    recent: rows.slice(-100).reverse().map(e => ({ at: e.at, type: e.type, member: e.member.name, kind: e.member.kind, bot: botLabel(e.botId), room: e.roomName, purpose: PURPOSE_NAMES[e.purpose] || e.purpose || '', in: e.in, out: e.out, est: e.est, hb: e.hb, ok: e.ok, ms: e.ms })),
    engine: { label: ai.label, model: ai.model },
  };
}
function usageCsv(org, days) {
  const from = Date.now() - days * 864e5;
  const rows = KB.read(org.id, 'usage', from).filter(e => e.at >= from);
  const q = v => { const t = String(v == null ? '' : v); return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? "'" : '') + t.replace(/"/g, '""')}"` : t; };
  const head = ['시각(KST)', '구분', '구성원', '경로', '봇', '채팅방', '용도', '엔진', '모델', 'AI 입력 토큰', 'AI 출력 토큰', '토큰 수 추정', '함께봇 토큰', '성공', '걸린 시간(ms)'];
  const lines = rows.map(e => { const k = KBM.kst(e.at); return [`${k.y}-${k.m}-${k.d} ${k.H}:${k.M}:${k.S}`, e.type === 'charge' ? '함께봇 토큰 차감' : 'AI 호출', e.member.name, e.member.kind, botLabel(e.botId), e.roomName, e.type === 'charge' ? e.item : (PURPOSE_NAMES[e.purpose] || e.purpose), e.provider || '', e.model || '', e.in || 0, e.out || 0, e.est ? '예' : '', e.hb || 0, e.type === 'charge' ? '' : (e.ok ? '예' : '아니오'), e.ms || ''].map(q).join(','); });
  return '﻿' + [head.join(','), ...lines].join('\r\n');
}

// ---------- 기업 지식베이스 ----------
// org.kb = { seq, items: [{ id, n, title, body, tags, source, by, at, updatedAt, deleted, history:[{at,by,title,body,tags}] }] }
// 변경은 모두 archive/<기업>/kb.jsonl 에도 남음 (지워도 기록은 남고, 휴지통에서 되살릴 수 있음)
const ensureKb = org => org.kb || (org.kb = { seq: 0, items: [] });
const kbView = it => ({ id: it.id, n: it.n, title: it.title, body: it.body, tags: it.tags, source: it.source, by: it.by, at: it.at, updatedAt: it.updatedAt, deleted: !!it.deleted, edits: it.history.length });
const parseTags = t => (Array.isArray(t) ? t : String(t || '').split(/[,#\s]+/)).map(x => str(String(x).replace(/^#/, ''), 20)).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).slice(0, 8);
function kbSave(org, b, who) {
  const kb = ensureKb(org);
  const title = str(String(b.title || '').replace(/\s+/g, ' ').trim(), 80), body = String(b.body || '').replace(/\r/g, '').trim().slice(0, 20000);
  if (!body) return { error: '저장할 내용이 비어 있어요.' };
  if (kb.items.filter(x => !x.deleted).length >= 2000) return { error: '지식 항목은 2,000개까지 저장할 수 있어요. 오래된 항목을 정리해 주세요.' };
  const it = { id: newId('k'), n: ++kb.seq, title: title || str(body.split('\n')[0], 40), body, tags: parseTags(b.tags), source: b.source || null, by: who.name, byKey: who.k, at: Date.now(), updatedAt: Date.now(), deleted: false, history: [] };
  kb.items.push(it);
  KB.append(org.id, 'kb', { at: it.at, op: 'create', by: who.name, item: kbView(it) });
  save(); emit('kb', {}, org.id);
  return it;
}
function kbEdit(org, it, b, who) {
  const title = str(String(b.title || '').replace(/\s+/g, ' ').trim(), 80), body = String(b.body == null ? it.body : b.body).replace(/\r/g, '').trim().slice(0, 20000);
  if (!body) return { error: '내용이 비어 있어요.' };
  it.history.push({ at: it.updatedAt, by: it.by, title: it.title, body: it.body, tags: it.tags });
  if (it.history.length > 30) it.history.splice(0, it.history.length - 30); // 30번 넘는 이전 내용은 영구 기록(kb.jsonl)에만
  Object.assign(it, { title: title || it.title, body, tags: b.tags === undefined ? it.tags : parseTags(b.tags), by: who.name, byKey: who.k, updatedAt: Date.now() });
  KB.append(org.id, 'kb', { at: it.updatedAt, op: 'edit', by: who.name, item: kbView(it) });
  save(); emit('kb', {}, org.id);
  return it;
}
function kbFind(org, q, n = 5) { return KBM.rank(ensureKb(org).items.filter(x => !x.deleted), q, n); }

// 업무 AI: 기업 정보 문서 + 지식베이스에서 관련 항목 + 방의 최근 대화로 답함
async function runAssistant(bot, room, org, text) {
  const recent = room.msgs.slice(-14, -1);
  const hist = recent.map(m => {
    const who = m.from === 'me' ? `${m.by || '구성원'}(웹)` : m.from === 'tg' ? `${m.name}(텔레그램)` : m.from === 'hx' ? `${m.name}(사람 전문가)` : m.from === 'sys' ? null : (BOTS.find(b => b.id === m.from) || {}).name;
    return who ? `${who}: ${m.text.slice(0, 1500)}` : null;
  }).filter(Boolean).join('\n\n');
  const hits = kbFind(org, `${text} ${recent.slice(-2).map(m => m.text).join(' ')}`.slice(0, 1200), 5);
  const kbText = hits.map(it => `[지식 #${it.n}] ${it.title}${it.tags.length ? ` (태그: ${it.tags.join(', ')})` : ''}\n${it.body.slice(0, 2500)}`).join('\n\n');
  const system = `${bot.role}\n\n[우리 기업]\n${orgContext(org)}\n\n[기업 지식베이스에서 이번 질문과 관련 있어 보이는 항목]\n${kbText || '(관련 항목 없음)'}\n\n한국어로 답하세요. 서식은 굵게(**)와 줄바꿈만 쓰세요.`;
  const r = await callClaude(system, `[이 채팅방의 최근 대화]\n${hist || '(없음)'}\n\n[이번 요청]\n${text}`, 3000);
  if (r.error) return { error: r.error };
  const used = hits.filter(it => r.text.includes(`#${it.n}`));
  return { text: r.text + (r.cut ? '\n\n(답변이 길어 중간에 끊겼어요. "이어서"라고 보내 주세요.)' : ''), kbRefs: used.length ? used.map(it => ({ id: it.id, n: it.n, title: it.title })) : null };
}

// ---------- 백업 ----------
function backupSummary() {
  const last = S.backups[S.backups.length - 1] || null, lastOk = [...S.backups].reverse().find(x => x.ok) || null;
  return { last, lastOk, hour: BACKUP_HOUR, keepDaily: KB.keepDaily, keepMonthly: KB.keepMonthly, hook: KB.hook };
}
let backupRunning = null;
async function runBackup(reason) {
  if (backupRunning) return backupRunning;
  backupRunning = (async () => {
    flushSave();
    const counts = { orgs: S.orgs.length, users: S.users.length, rooms: S.rooms.length, kbItems: S.orgs.reduce((a, o) => a + (o.kb ? o.kb.items.filter(x => !x.deleted).length : 0), 0) };
    const r = await KB.run(S, reason, counts);
    S.backups.push(r); if (S.backups.length > 60) S.backups.splice(0, S.backups.length - 60);
    save(); emit('backup', {}, '*');
    if (!r.ok) { console.error('백업 문제', r.problem); if (S.adminTg) tgSend(S.adminTg.chatId, `⚠ 함께봇 백업 문제 (${r.name}): ${r.problem}`); }
    return r;
  })();
  try { return await backupRunning; } finally { backupRunning = null; }
}
// 매일 BACKUP_HOUR시(한국 시간) 이후 첫 확인 때 하루 한 번 자동 백업
function backupTick() {
  const k = KBM.kst(), today = `${k.y}-${k.m}-${k.d}`;
  if (+k.H < BACKUP_HOUR || S.lastAutoBackup === today) return;
  S.lastAutoBackup = today; save();
  runBackup('daily').catch(e => console.error(e));
}
setInterval(backupTick, +process.env.BACKUP_TICK_MS || 10 * 6e4).unref();
// 기업에게 보여 줄 '우리 지식 보관 상태'
function kbStatus(org) {
  const st = KB.stats(org.id), b = backupSummary(), kb = ensureKb(org), cur = docCurrent(org);
  return { items: kb.items.filter(x => !x.deleted).length, trash: kb.items.filter(x => x.deleted).length, docVersions: org.doc ? org.doc.versions.length : 0, docN: cur ? cur.n : null,
    archive: { msgs: st.msgs, usage: st.usage, kbEvents: st.kbEvents, bytes: st.bytes, since: st.since },
    backup: { lastOkAt: b.lastOk ? b.lastOk.at : null, lastAt: b.last ? b.last.at : null, lastOk: b.last ? b.last.ok : null, verified: b.lastOk ? b.lastOk.verified : false, hour: b.hour, keepDaily: b.keepDaily, offsite: b.hook } };
}
function kbExport(org, format) {
  const kb = ensureKb(org), items = kb.items.filter(x => !x.deleted), cur = docCurrent(org);
  if (format === 'md') {
    const k = KBM.kst();
    return `# ${org.name} 지식베이스\n\n내보낸 때: ${k.y}-${k.m}-${k.d} ${k.H}:${k.M} (KST) · 항목 ${items.length}개\n\n` +
      (cur ? `## 기업 정보 문서 v${cur.n}\n\n${DOC.htmlToText(cur.html)}\n\n` : '') +
      items.map(it => `## #${it.n} ${it.title}\n\n${it.tags.length ? `태그: ${it.tags.map(t => '#' + t).join(' ')}\n\n` : ''}${it.body}\n\n— ${it.by}, ${new Date(it.updatedAt).toISOString().slice(0, 10)}\n`).join('\n');
  }
  return JSON.stringify({ format: 'hamkkebot-kb/1', exportedAt: Date.now(), org: orgPublic(org),
    doc: org.doc ? org.doc.versions.map(v => ({ n: v.n, at: v.at, by: v.by, note: v.note, status: v.status, html: v.html })) : [],
    kb: kb.items.map(it => ({ ...kbView(it), history: it.history })),
    messages: KB.read(org.id, 'msgs'), usage: KB.read(org.id, 'usage'), attendance: KB.read(org.id, 'att'), stories: KB.read(org.id, 'story') }, null, 1);
}

// ---------- 출퇴근 봇 ----------
// 기록·거부 모두 영구 기록(archive/<기업>/att-*.jsonl)에도 남김
// 휴가·반차를 일정표에 적음 ("이수진 휴가", 담당 이수진). 종류가 바뀌면 고치고, 취소하거나 출근해서 휴가가 지워지면 일정도 지움. AI·토큰을 쓰지 않음
// 담당이 있어 회사 휴무(SCHED.holidayOn)로 보지 않음. 무단 결근은 적지 않음 (일정표는 링크로 로그인 없이 볼 수 있음)
function schedLeave(org, key, date) {
  const l = ATT.leaveOn(org.att, key, date), want = l && l.type !== 'absent' ? `${l.name} ${ATT.LEAVE[l.type]}` : '', tag = key + '|' + date;
  if (!want && !org.sched) return;
  const sc = ensureSched(org), it = sc.items.find(x => x.att === tag);
  if (!want ? !it : it && it.title === want && it.status !== 'cancelled') return;
  const op = !want ? { op: 'delete', id: it.id } : it ? { op: 'update', id: it.id, title: want } : { op: 'add', title: want, start: date, end: date, owner: l.name };
  if (want && it && it.title === want) op.op = 'restore'; // 일정표에서 취소해 둔 것
  const r = SCHED.applyOps(sc, [op], '출퇴근 봇', 'auto', { allowDelete: true });
  if (!r.applied.length) return;
  if (op.op === 'add') sc.items.find(x => x.id === r.applied[0].id).att = tag;
  save(); emit('sched', {}, org.id);
}
function attendDo(org, who, action, ip, via) {
  org.att = org.att || { ips: [], records: [], denied: [] };
  const r = ATT.act(org.att, who, action, ip, via);
  if (r.code !== 'unset') KB.append(org.id, 'att', { at: Date.now(), op: r.ok ? action : 'denied', action, key: who.key, name: who.name, ip: ATT.normIp(ip), via, ok: r.ok, already: !!r.already, rec: r.rec ? ATT.view(r.rec) : undefined });
  save(); emit('att', {}, org.id);
  if (r.ok) schedLeave(org, who.key, ATT.dayK(Date.now()));
  return r;
}
if (!S.attLinks) S.attLinks = {}; // 텔레그램용 일회성 확인 링크 { token: { orgId, roomId, key, name, action, exp } }
const ATT_LINK_MIN = 10;
async function attendFromRoom(room, org, bot, text, ctx) {
  const say = t => { addMsg(room, { from: bot.id, text: t }); if (room.tgChatId && ctx.source !== 'telegram') tgSend(room.tgChatId, `[${bot.name}]\n${t}`); };
  const sayTg = t => { if (room.tgChatId) tgSend(room.tgChatId, `[${bot.name}]\n${t}`); addMsg(room, { from: bot.id, text: t }); };
  const action = ATT.actionOf(text);
  if (!action) {
    if (/현황|누가|오늘/.test(text || '')) {
      const today = ATT.dayK(Date.now()), recs = ((org.att || {}).records || []).filter(r => r.date === today);
      const t = recs.length ? `오늘 출퇴근 (${today})\n` + recs.map(r => `- ${r.name}: 출근 ${ATT.hm(r.in.at)}${r.out ? ` · 퇴근 ${ATT.hm(r.out.at)}` : ''}`).join('\n') : '오늘은 아직 출근 기록이 없어요.';
      return ctx.source === 'telegram' ? sayTg(t) : say(t);
    }
    const t = '"출근" 또는 "퇴근"이라고 보내 주세요. 운영 기관이 정한 사무실 네트워크(IP)에서 보낸 것만 기록해요. 텔레그램에서는 1:1 대화로 확인 링크를 보내 드려요.';
    return ctx.source === 'telegram' ? sayTg(t) : say(t);
  }
  if (ctx.source !== 'telegram') { // 웹앱: 이 요청의 접속 IP로 바로 확인
    const r = attendDo(org, { key: 'u:' + ctx.uid, name: ctx.author, kind: 'web' }, action, ctx.ip, 'web');
    return addMsg(room, { from: bot.id, text: r.msg }); // 단톡에는 알리지 않음
  }
  // 텔레그램은 접속 IP를 알 수 없음 → 본인에게만 1:1로 링크를 보내고, 사무실 네트워크에서 그 링크를 열어 누르게 함
  const noDm = () => tgSend(ctx.chatId || room.tgChatId, `${ctx.author}님에게 1:1 메시지를 보낼 수 없어요. 먼저 @${tgUsername} 와(과) 1:1 대화를 열고 /start 를 보낸 뒤, 다시 "${action === 'in' ? '출근' : '퇴근'}"이라고 보내 주세요.`);
  if (org.att && org.att.sites && org.att.sites.length) { // 사무실 위치를 정해 두었으면 GPS로
    const lu = userByTg(ctx.tgUid), mine = lu && lu.orgId === org.id;
    const ok = await askGeo(ctx.tgUid, { op: 'att', orgId: org.id, roomId: room.id, key: mine ? 'u:' + lu.id : 't:' + ctx.tgUid, name: mine ? lu.name : ctx.author, kind: mine ? 'web' : 'telegram', action });
    if (!ok) return noDm();
    if (ctx.chatId !== ctx.tgUid) tgSend(ctx.chatId || room.tgChatId, `${ctx.author}님, 1:1 대화에서 「내 위치 보내기」를 눌러 ${action === 'in' ? '출근' : '퇴근'}을 확인해 주세요.`);
    return;
  }
  if (!org.att || !org.att.ips || !org.att.ips.length) return sayTg('기업 대표가 아직 사무실 위치나 IP를 정하지 않았어요. 대표 계정의 「출퇴근 → 기록 보기」에서 정할 수 있어요.');
  const token = crypto.randomBytes(16).toString('hex');
  for (const k in S.attLinks) if (S.attLinks[k].exp < Date.now()) delete S.attLinks[k];
  S.attLinks[token] = { orgId: org.id, roomId: room.id, key: 't:' + ctx.tgUid, name: ctx.author, action, exp: Date.now() + ATT_LINK_MIN * 6e4 };
  save();
  const url = `${PUBLIC_URL ? PUBLIC_URL.replace(/\/$/, '') : ''}/a/${token}`;
  const dm = await tg('sendMessage', { chat_id: ctx.tgUid, text: `${ctx.author}님 ${action === 'in' ? '출근' : '퇴근'} 확인 링크예요 (${ATT_LINK_MIN}분 동안, 본인만).\n사무실 와이파이·유선에 연결한 휴대폰·PC에서 열고 버튼을 눌러 주세요.\n${url}`, disable_web_page_preview: true });
  if (dm && dm.ok) { if (ctx.chatId !== ctx.tgUid) tgSend(ctx.chatId || room.tgChatId, `${ctx.author}님, 1:1 대화로 ${action === 'in' ? '출근' : '퇴근'} 확인 링크를 보냈어요.`); return; }
  delete S.attLinks[token]; save();
  return noDm();
}
// ----- 텔레그램 GPS 출퇴근 -----
// 1:1 대화에서 「내 위치 보내기」(request_location) 버튼으로 받은 현재 위치와 사무실까지의 거리로 확인. 외부 접속 주소(PUBLIC_URL)가 없어도 됨
// S.attCodes = { 코드: { op:'user'|'site', orgId, userId, name, radius, exp } }  S.attGeo = { tgUid: { op:'att'|'site', …, exp } } (위치를 기다리는 중)
if (!S.attCodes) S.attCodes = {};
if (!S.attGeo) S.attGeo = {};
const ATT_GEO_MIN = 5, ATT_CODE_MIN = 30, GEO_BTN = '📍 내 위치 보내기', GEO_CANCEL = '취소';
const userByTg = uid => uid ? S.users.find(u => u.tgUid === uid) : null;
function attLink(x, mins = ATT_CODE_MIN) {
  for (const k in S.attCodes) if (S.attCodes[k].exp < Date.now()) delete S.attCodes[k];
  const code = 'A' + crypto.randomBytes(5).toString('hex').toUpperCase().slice(0, 9);
  S.attCodes[code] = { ...x, exp: Date.now() + mins * 6e4 }; save();
  return `https://t.me/${tgUsername}?start=${code}`;
}
function addSite(org, s, by) {
  org.att = org.att || { ips: [], records: [], denied: [] }; org.att.sites = org.att.sites || [];
  org.att.sites.push({ id: newId('gs'), name: s.name, lat: s.lat, lng: s.lng, radius: s.radius, at: Date.now(), by });
  KB.append(org.id, 'att', { at: Date.now(), op: 'site', by, name: s.name, lat: s.lat, lng: s.lng, radius: s.radius });
  const room = S.rooms.find(x => x.orgId === org.id && x.bots.includes('attend'));
  if (room) addMsg(room, { from: 'attend', text: `${by}님이 출퇴근할 사무실 위치 「${s.name}」을(를) 정했어요 (${s.radius}m 안). 텔레그램에서 "출근"·"퇴근"이라고 보내고 위치를 보내면 기록돼요.` });
  save(); emit('att', {}, org.id); emit('room', {}, org.id);
}
// 위치 버튼을 치울 때: 어르신으로 연결된 대화면 어르신 메뉴를 되돌림
const geoDone = (chatId, text) => tg('sendMessage', { chat_id: chatId, text, reply_markup: (elderByChat(chatId) || { elder: { paused: true } }).elder.paused ? { remove_keyboard: true } : MENU_KB });
async function askGeo(uid, x) {
  S.attGeo[uid] = { ...x, exp: Date.now() + ATT_GEO_MIN * 6e4 }; save();
  const what = x.op === 'site' ? `「${x.name}」 위치를 정할게요. 지금 사무실에 계실 때` : `${x.name}님 ${x.action === 'in' ? '출근' : '퇴근'} 확인이에요.`;
  const j = await tg('sendMessage', { chat_id: uid, text: `${what} 아래 「${GEO_BTN}」를 눌러 주세요 (${ATT_GEO_MIN}분 안, 휴대폰에서).${x.op === 'site' ? '' : '\n보낸 위치(GPS)를 등록된 사무실과 비교해 정상·비정상으로 기록해요. GPS 값은 출퇴근 기록에 저장되고 본인과 기업 대표가 볼 수 있어요.'}`,
    reply_markup: { keyboard: [[{ text: GEO_BTN, request_location: true }], [{ text: GEO_CANCEL }]], resize_keyboard: true, one_time_keyboard: true } });
  if (j && j.ok) return true;
  delete S.attGeo[uid]; save(); return false;
}
// 단톡에 보낸 알림의 링크: 여러 사람이 쓰므로 지우지 않고 시간이 지나면 끝남. 누른 사람의 1:1 대화에서 출근·퇴근 확인
async function attRoomCode(msg, c) {
  const room = roomById(c.roomId), org = orgById(c.orgId), uid = msg.from.id;
  if (c.exp < Date.now() || !room || !org || room.orgId !== org.id || !room.bots.includes('attend')) return tgSend(msg.chat.id, '시간이 지난 출퇴근 링크예요. 단톡에 "출근" 또는 "퇴근"이라고 보내 주세요.');
  return attendFromRoom(room, org, botById('attend'), c.action === 'in' ? '출근' : '퇴근', { author: msg.from.first_name || '텔레그램 사용자', tgUid: uid, source: 'telegram', chatId: msg.chat.id });
}
// 매일 정한 시각(한국 시간)에 연결한 직원의 1:1 대화로 링크를 보냄. 앞의 것을 누르지 않은(기록이 없는) 사람에게만 다음 것을 보냄
//   9:00 출근 → 10:00 오전 반차 → 13:00 급휴가 → 18:00 무단 결근으로 기록 / 출근한 사람: 18:00 퇴근·야근 → (야근을 누른 사람) 21:00 야근 퇴근. 18:00 전에 퇴근하면 /attend
// 단톡에는 누가 안 눌렀는지 알 수 없어 9:00·18:00만 보냄. 서버가 꺼져 있었으면 30분 안에 켜졌을 때만 늦게 보냄. org.att.reminded = { 순서: 날짜 }
const ATT_REMIND = [
  { id: 'in', min: 9 * 60, group: '출근', who: (r, l) => !r && !l, text: '출근 시간이에요. 사무실에서 [출근하기]를 눌러 주세요. 오늘 쉬시면 아래에서 골라 주세요.', btns: [['출근하기', 'in'], ['오전 반차', 'am'], ['오후 반차', 'pm'], ['휴가', 'off']] },
  { id: 'am', min: 10 * 60, who: (r, l) => !r && !l, text: '아직 출근 기록이 없어요. 오전 반차면 [오전 반차]를, 출근했으면 [출근하기]를 눌러 주세요.', btns: [['오전 반차', 'am'], ['출근하기', 'in']] },
  { id: 'day', min: 13 * 60, who: (r, l) => !r && !l, text: '아직 출근 기록이 없어요. 오늘 쉬시면 [급휴가]를, 출근했으면 [출근하기]를 눌러 주세요.', btns: [['급휴가', 'day'], ['출근하기', 'in']] },
  { id: 'lnk', min: 17 * 60 }, // 출근 링크를 끈 사람에게 꺼져 있다고 알림 (평일, 쉬는 날·휴가 제외)
  { id: 'out', min: 18 * 60, group: '퇴근', who: (r, l) => r && !r.out && !r.ot && !ATT.isOff(l), text: '퇴근 시간이에요. 사무실에서 나가기 전에 [퇴근하기]를, 야근이면 [야근]을 눌러 주세요.', btns: [['퇴근하기', 'out'], ['야근', 'ot']] },
  { id: 'otout', min: 21 * 60, who: (r, l) => r && r.ot && (!r.out || r.ot.after) && !ATT.isOff(l), text: '야근 퇴근 시간이에요. 사무실에서 나가기 전에 아래 [야근 퇴근하기]를 눌러 주세요.', btns: [['야근 퇴근하기', 'out']] },
], ATT_REMIND_LATE = 30;
// 쉬는 날(일정표의 휴무·공휴일)에는 출근·반차·휴가 링크와 무단 결근이 없고, 그날 출근한 사람에게만 퇴근·야근 링크를 보냄
// 공휴일 목록이 없는 해에는 무단 결근을 기록하지 않음
// 무단 결근은 평일에, 그날 13:00 알림이 실제로 전달된 사람만 (서버가 꺼져 있었거나 알림을 못 받은 사람이 결근이 되지 않게). att.asked = { key: 날짜 }
// 출근 링크를 스스로 끈 사람은 17:00 알림이 전달됐으면 기록 (일정표의 출근 시간이 17:00 뒤면 제외)
// 일정표에 본인 휴가·반차를 올린 사람은 결근이 아니라 그 휴가로 기록
// 본인에게만 알리고 단톡·기업방에는 올리지 않음
async function attAbsent(org, u, today, now) {
  const att = org.att, key = 'u:' + u.id;
  if (SCHED.holidayOn(org.sched, today) || [0, 6].includes(new Date(now + 9 * 36e5).getUTCDay()) || ATT.recOn(att, key, today) || ATT.leaveOn(att, key, today)) return;
  const pl = SCHED.personLeave(org.sched, u.name, today);
  if (pl) { att.leaves = [...(att.leaves || []), { date: today, key, name: u.name, type: pl, at: now }]; KB.append(org.id, 'att', { at: Date.now(), op: 'leave', type: pl, date: today, key, name: u.name, via: 'sched' }); save(); emit('att', {}, org.id); return; }
  if (today > SCHED.HOLIDAYS_UNTIL || (att.asked || {})[key] !== today) return;
  att.leaves = [...(att.leaves || []), { date: today, key, name: u.name, type: 'absent', at: now }];
  KB.append(org.id, 'att', { at: Date.now(), op: 'absent', date: today, key, name: u.name, via: 'auto' }); save(); emit('att', {}, org.id);
  await tg('sendMessage', { chat_id: u.tgUid, text: `[출퇴근 봇]\n${u.name}님, 오늘(${today}) 출근·반차·휴가 기록이 없어 무단 결근으로 기록했어요.\n사정이 있었다면 기업 대표에게 취소를 요청해 주세요.` });
}
// 기업 로그: 직원이 출근 링크를 켜고 끈 기록 (org.att.log, 영구 기록에도)
function attLog(org, u, text, via) {
  org.att = org.att || { ips: [], records: [], denied: [] };
  org.att.log = [...(org.att.log || []), { at: Date.now(), key: 'u:' + u.id, name: u.name, text, via }].slice(-500);
  KB.append(org.id, 'att', { at: Date.now(), op: 'log', key: 'u:' + u.id, name: u.name, text, via }); save(); emit('att', {}, org.id);
}
// user.attLinkOff: 출근 쪽 링크(출근·반차·급휴가)만 받지 않음. "출근"·/attend로 직접 하는 것과 퇴근·야근 링크는 그대로
function setAttLink(org, u, on, via) {
  if (!!u.attLinkOff === !on) return false;
  u.attLinkOff = !on; attLog(org, u, on ? '출근 링크 켬' : '출근 링크 끔', via); return true;
}
const hmMin = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
// 반차·휴가·야근 버튼에는 날짜를 넣어, 지난 알림을 눌러 다른 날에 기록되지 않게 함
const attBtn = (t, a, date) => ({ text: t, callback_data: a === 'in' || a === 'out' ? 'at|' + a : `at|${a}|${date}` });
// 오늘 바꿀 수 있는 것: 지금 것을 뺀 반차·휴가와 취소. 무단 결근이 된 뒤에는 대표만
function leaveBtns(org, key, date) {
  const l = ATT.leaveOn(org.att, key, date);
  if (l && l.type === 'absent') return [];
  return [...[['오전 반차', 'am'], ['오후 반차', 'pm'], ['휴가', 'off']].filter(x => !l || x[1] !== l.type), ...(l ? [[`${l.type === 'am' || l.type === 'pm' ? '반차' : '휴가'} 취소`, 'xl']] : [])];
}
const linkBtn = u => u.attLinkOff ? { text: '출근 링크 켜기', callback_data: 'at|link|on' } : { text: '출근 링크 끄기', callback_data: 'at|link|off' };
const otBtns = (org, key, date) => { const r = ATT.recOn(org.att, key, date); return !r || ATT.isOff(ATT.leaveOn(org.att, key, date)) ? [] : [r.ot ? ['야근 취소', 'xo'] : ['야근', 'ot']]; };
async function attSend(org, u, slot, today, note = '') {
  return tg('sendMessage', { chat_id: u.tgUid, text: `[출퇴근 봇]\n${u.name}님, ${slot.text}${note}`, reply_markup: { inline_keyboard: (slot.btns.length > 2 ? [slot.btns.slice(0, 1), slot.btns.slice(1)] : [slot.btns]).map(row => row.map(([t, a]) => attBtn(t, a, today))) } });
}
// 일정표에 출근 시간을 정한 사람: 그날 그 시간에 출근 링크 (주말·공휴일에도). org.att.timed = { key: '날짜|분' } — 시간을 다시 정하면 새 시간에 또 보냄
async function attTimed(now, today, min) {
  const slot = ATT_REMIND.find(x => x.id === 'in');
  for (const org of S.orgs) if (org.sched && org.att && org.att.sites && org.att.sites.length) for (const u of S.users.filter(x => x.orgId === org.id && x.tgUid && !x.attLinkOff)) {
    const t = SCHED.workTime(org.sched, u.name, today), key = 'u:' + u.id, mark = today + '|' + t;
    if (SCHED.personLeave(org.sched, u.name, today) === 'off') continue;
    if (t == null || min < t || min >= t + ATT_REMIND_LATE || (org.att.timed || {})[key] === mark) continue;
    org.att.timed = { ...org.att.timed, [key]: mark }; save();
    if (slot.who(ATT.recOn(org.att, key, today), ATT.leaveOn(org.att, key, today))) await attSend(org, u, slot, today, `\n(일정표에 정한 출근 시간 ${hmMin(t)})`);
  }
}
async function attTick() {
  if (!tgUsername) return;
  const now = nowMs(), today = ATT.dayK(now), k = new Date(now + 9 * 36e5), min = k.getUTCHours() * 60 + k.getUTCMinutes();
  await attTimed(now, today, min);
  const slot = ATT_REMIND.find(x => min >= x.min && min < x.min + ATT_REMIND_LATE);
  if (!slot) return;
  for (const org of S.orgs) {
    const att = org.att, geo = !!(att && att.sites && att.sites.length);
    if (!geo && !(att && att.ips && att.ips.length)) continue;
    if ((att.reminded || {})[slot.id] === today) continue;
    att.reminded = { ...att.reminded, [slot.id]: today }; save(); // 먼저 적어 두 번 보내지 않게
    const off = SCHED.holidayOn(org.sched, today);
    if (off && ['in', 'am', 'day'].includes(slot.id)) continue;
    const linked = geo ? S.users.filter(x => x.orgId === org.id && x.tgUid) : [];
    if (slot.id === 'lnk') {
      if (!off && ![0, 6].includes(k.getUTCDay())) for (const u of linked.filter(x => x.attLinkOff)) {
        const key = 'u:' + u.id, rec = ATT.recOn(att, key, today), t = SCHED.workTime(org.sched, u.name, today);
        if (ATT.isOff(ATT.leaveOn(att, key, today)) || SCHED.personLeave(org.sched, u.name, today) === 'off') continue;
        const none = !rec && !ATT.leaveOn(att, key, today) && !SCHED.personLeave(org.sched, u.name, today) && !(t > 17 * 60) && today <= SCHED.HOLIDAYS_UNTIL;
        const j = await tg('sendMessage', { chat_id: u.tgUid, text: `[출퇴근 봇]\n${u.name}님, 출퇴근 링크가 꺼져 있어요. 링크를 받으려면 [출근 링크 켜기]를 눌러 다시 켜야 해요.${none ? '\n오늘 출근·반차·휴가 기록이 없어요. 오후 6시까지 기록이 없으면 무단 결근으로 기록돼요.' : ''}`, reply_markup: { inline_keyboard: [[linkBtn(u)], ...(none ? [[['출근하기', 'in'], ['휴가', 'off']].map(([x, a]) => attBtn(x, a, today))] : [])] } });
        if (none && j && j.ok) { att.asked = { ...att.asked, [key]: today }; save(); }
      }
      continue;
    }
    for (const u of linked) {
      if (slot.id === 'out') await attAbsent(org, u, today, now);
      if (['in', 'am', 'day'].includes(slot.id)) {
        if (u.attLinkOff) continue;
        const pl = SCHED.personLeave(org.sched, u.name, today); // 일정표에 올린 본인 휴가
        if (pl === 'off' || pl === 'am' || (pl === 'pm' && slot.id !== 'in')) continue;
        const t = SCHED.workTime(org.sched, u.name, today); // 시간을 정한 사람: 9시 링크 대신 그 시간에, 반차·급휴가는 출근 시간에서 1시간이 지난 것만
        if (t != null && (slot.id === 'in' || slot.min < t + 60)) continue;
      }
      if (!slot.who(ATT.recOn(att, 'u:' + u.id, today), ATT.leaveOn(att, 'u:' + u.id, today))) continue;
      const j = await attSend(org, u, slot, today, slot.id === 'day' && ![0, 6].includes(k.getUTCDay()) && today <= SCHED.HOLIDAYS_UNTIL ? '\n오후 6시까지 아무 기록이 없으면 무단 결근으로 기록돼요.' : '');
      if (slot.id === 'day' && j && j.ok) { att.asked = { ...att.asked, ['u:' + u.id]: today }; save(); }
    }
    if (slot.group && !off) for (const room of S.rooms.filter(r => r.orgId === org.id && r.bots.includes('attend') && r.tgChatId && !botOff(r, 'attend') && !linked.some(u => u.tgUid === r.tgChatId))) {
      const away = slot.id !== 'in' ? [] : ['off', 'am', 'pm'].map(t => [ATT.LEAVE[t], (att.leaves || []).filter(l => l.date === today && (l.type === t || (t === 'off' && l.type === 'day'))).map(l => l.name).concat(S.users.filter(u => u.orgId === org.id && !ATT.leaveOn(att, 'u:' + u.id, today) && SCHED.personLeave(org.sched, u.name, today) === t).map(u => u.name))]).filter(x => x[1].length).map(([t, n]) => `오늘 ${t}: ${n.join(', ')}`);
      const word = slot.group, url = attLink({ op: 'room', orgId: org.id, roomId: room.id, action: slot.id }, 8 * 60);
      await tg('sendMessage', { chat_id: room.tgChatId, text: `[출퇴근 봇]\n${word} 시간이에요. 아래 링크를 누르고 1:1 대화에서 「시작」을 눌러 ${word}을 확인해 주세요.${away.length ? '\n\n' + away.join('\n') : ''}`, reply_markup: { inline_keyboard: [[{ text: word + '하기', url }]] } });
    }
  }
}
// [오전 반차]·[오후 반차]·[휴가]·[급휴가]·[야근]·[취소] 버튼
async function attDayButton(cq, act, date) {
  const chatId = cq.message && cq.message.chat.id, user = userByTg(cq.from.id), org = user && orgById(user.orgId), now = nowMs();
  if (!chatId) return;
  if (!org || !org.att) return tgSend(chatId, '함께봇 계정과 연결되지 않은 텔레그램이에요. 웹앱 「출퇴근」의 [텔레그램 연결]을 눌러 주세요.');
  if (date !== ATT.dayK(now)) return tgSend(chatId, `${date}에 보낸 버튼이라 기록하지 않았어요. 지난 날의 정정은 운영 기관에 요청해 주세요.`);
  const who = { key: 'u:' + user.id, name: user.name };
  const r = act === 'ot' ? ATT.setOvertime(org.att, who, now) : act === 'xo' ? ATT.cancelOvertime(org.att, who, now) : act === 'xl' ? ATT.cancelLeave(org.att, who, now) : ATT.setLeave(org.att, who, act, now);
  if (r.ok && !r.already) {
    KB.append(org.id, 'att', { at: Date.now(), op: act === 'xl' ? 'leave-cancel' : act === 'ot' ? 'overtime' : act === 'xo' ? 'overtime-cancel' : 'leave', type: r.type || act, date, key: who.key, name: who.name, via: 'telegram' });
    save(); emit('att', {}, org.id);
    schedLeave(org, who.key, date);
    const room = S.rooms.find(x => x.orgId === org.id && x.bots.includes('attend'));
    if (room) addMsg(room, { from: 'attend', text: r.msg });
    // 단톡에는 휴가·반차(와 그 취소)만 알림. 출근·퇴근·야근·무단 결근은 본인 1:1과 웹 기업방·기록 화면에만
    const what = ATT.LEAVE[r.type || act];
    if (what) for (const g of S.rooms.filter(x => x.orgId === org.id && x.bots.includes('attend') && x.tgChatId < 0 && !botOff(x, 'attend'))) tgSend(g.tgChatId, `[출퇴근 봇]\n${user.name}님 오늘 ${what}${act === 'xl' ? ' 취소' : ''}`);
  }
  const inNow = !!ATT.recOn(org.att, who.key, date);
  const more = !r.ok ? (act === 'xl' ? [['출근하기', 'in']] : null) : act === 'ot' ? [['퇴근하기', 'out'], ['야근 취소', 'xo']] : act === 'xo' ? [['야근', 'ot']] : act === 'xl' ? [['출근하기', 'in']] : act === 'am' || act === 'pm' ? [inNow ? ['퇴근하기', 'out'] : ['출근하기', 'in'], ['반차 취소', 'xl']] : [['휴가 취소', 'xl']];
  const tip = !r.ok || r.already ? '' : act === 'ot' ? `\n${r.after ? '계속 일하시면 나가실 때 [퇴근하기]를 다시 눌러 주세요. 퇴근 시각이 그때로 바뀌어요.' : '나가실 때 [퇴근하기]를 눌러 주세요.'} 오후 9시에도 야근 퇴근 링크를 보내 드려요.` : act === 'am' && !inNow ? '\n오후에 사무실에 도착하면 [출근하기]를 눌러 주세요.' : act === 'pm' ? (inNow ? '\n나가실 때 [퇴근하기]를 눌러 주세요.' : '\n오전에 사무실에 도착하면 [출근하기]를, 나가실 때 "퇴근"을 보내 주세요.') : '';
  return tg('sendMessage', { chat_id: chatId, text: r.msg + tip, ...(more ? { reply_markup: { inline_keyboard: [more.map(([t, a]) => attBtn(t, a, date))] } } : {}) });
}
setInterval(() => attTick().catch(e => console.error(e)), +process.env.ATT_TICK_MS || 20000).unref();
async function attCode(msg, code) {
  if (S.attCodes[code] && S.attCodes[code].op === 'room') return attRoomCode(msg, S.attCodes[code]);
  const c = S.attCodes[code], uid = msg.from.id, user = c && userById(c.userId), org = c && orgById(c.orgId);
  if (!c || c.exp < Date.now() || !user || !org || user.orgId !== org.id) return tgSend(msg.chat.id, '없거나 시간이 지난 링크예요. 웹앱 「출퇴근」에서 다시 눌러 주세요.');
  if (c.op === 'site' && !isOwner(user)) return tgSend(msg.chat.id, '사무실 위치는 기업 대표 계정만 정할 수 있어요.');
  delete S.attCodes[code];
  if (c.op === 'site' && !user.tgUid && !userByTg(uid)) { user.tgUid = uid; save(); emit('att', {}, org.id); } // 대표 본인의 링크이므로 출퇴근 계정도 함께 연결
  if (c.op === 'site') return askGeo(uid, { op: 'site', orgId: org.id, userId: user.id, name: c.name, radius: c.radius });
  for (const u of S.users) if (u.tgUid === uid) u.tgUid = null;
  user.tgUid = uid; save(); emit('att', {}, org.id);
  return tgSend(msg.chat.id, `${user.name}님(${org.name}) 계정과 연결했어요.\n이제 이 대화에 "출근" 또는 "퇴근"이라고 보내고 위치를 보내면 기록돼요.`);
}
// 1:1 대화에서 출퇴근에 해당하는 메시지면 처리하고 true
async function attPrivate(msg) {
  const uid = msg.from && msg.from.id, chatId = msg.chat.id, text = String(msg.text || '').trim(), user = userByTg(uid);
  let g = S.attGeo[uid]; if (g && g.exp < Date.now()) { delete S.attGeo[uid]; save(); g = null; }
  if (msg.location) {
    if (!g) { if (!user) return false; await geoDone(chatId, '먼저 "출근" 또는 "퇴근"이라고 보내 주세요. 그다음 위치를 보내면 기록돼요.'); return true; }
    const l = msg.location, loc = { lat: l.latitude, lng: l.longitude, acc: +l.horizontal_accuracy || 0 };
    // 전달한 위치·장소(가게 등)·오래된 위치는 지금 있는 곳이 아님
    if (msg.forward_origin || msg.forward_date || msg.venue || !ATT.okLatLng(loc.lat, loc.lng) || (msg.date && Date.now() / 1000 - msg.date > 120)) { await tgSend(chatId, `지금 위치가 아니에요. 아래 「${GEO_BTN}」 버튼을 눌러 주세요.`); return true; }
    const org = orgById(g.orgId); if (!org) { delete S.attGeo[uid]; save(); return true; }
    if (g.op === 'site') {
      const owner = userById(g.userId);
      if (!isOwner(owner) || owner.orgId !== org.id || ((org.att || {}).sites || []).length >= ATT.SITE_MAX) { delete S.attGeo[uid]; save(); await geoDone(chatId, '사무실 위치를 정할 수 없어요. 웹앱에서 다시 확인해 주세요.'); return true; }
      if (loc.acc > 100) { await tgSend(chatId, `위치가 정확하지 않아요 (오차 약 ${ATT.distText(loc.acc)}). 창가나 밖에서 다시 보내 주세요.`); return true; }
      delete S.attGeo[uid]; addSite(org, { name: g.name, radius: g.radius, lat: loc.lat, lng: loc.lng }, `${owner.name} (대표)`);
      await geoDone(chatId, `「${g.name}」 위치를 정했어요. 여기서 ${g.radius}m 안이면 정상 출퇴근으로 기록돼요.${owner.tgUid === uid ? `\n이 텔레그램은 ${owner.name}님 계정과 연결돼 있어요. "출근"이나 /attend 를 보내면 돼요.` : ''}`); return true;
    }
    const r = ATT.actGeo(org.att, { key: g.key, name: g.name, kind: g.kind }, g.action, loc);
    if (r.where) KB.append(org.id, 'att', { at: Date.now(), op: r.ok ? g.action : 'denied', action: g.action, key: g.key, name: g.name, ...r.where, bad: !!r.bad, via: 'telegram-gps', ok: r.ok, already: !!r.already, rec: r.rec ? ATT.view(r.rec) : undefined });
    if (r.code === 'acc') { save(); emit('att', {}, org.id); await tgSend(chatId, r.msg); return true; } // 시간 안에는 다시 보낼 수 있음
    delete S.attGeo[uid]; save(); emit('att', {}, org.id);
    if (r.ok) schedLeave(org, g.key, ATT.dayK(Date.now()));
    if (r.ok && !r.already) {
      const room = S.rooms.find(x => x.id === g.roomId && x.orgId === org.id) || S.rooms.find(x => x.orgId === org.id && x.bots.includes('attend'));
      if (room) addMsg(room, { from: 'attend', text: r.msg });
    }
    await geoDone(chatId, r.msg + (r.ok && r.where && !r.already ? `\n${r.bad ? '비정상' : '정상'} · ${r.where.site}에서 약 ${ATT.distText(r.where.dist)}${r.bad ? `\n등록된 사무실 위치 밖이에요. ${g.action === 'in' ? '사무실에 도착해서 다시 "출근"을 보내면 정상으로 바뀌어요' : '사무실에서 다시 "퇴근"을 보내면 정상으로 바뀌어요'}. 이곳이 근무지가 맞으면 대표에게 위치 저장을 요청해 주세요.` : ''}` : ''));
    if (r.ok && g.action === 'out' && userByTg(uid) && g.key === 'u:' + userByTg(uid).id) { // 퇴근한 뒤에도 야근으로
      const td = ATT.dayK(nowMs()), bs = otBtns(org, g.key, td);
      if (bs.length) await tg('sendMessage', { chat_id: chatId, text: bs[0][1] === 'ot' ? '오늘 야근으로 바꾸려면 [야근]을 눌러 주세요. 나중에는 /attend 에서 바꿀 수 있어요.' : '오늘 야근으로 기록돼 있어요. 야근이 아니면 [야근 취소]를 눌러 주세요.', reply_markup: { inline_keyboard: [bs.map(([t, a]) => attBtn(t, a, td))] } });
    }
    if (r.ok && g.action === 'in' && userByTg(uid) && g.key === 'u:' + userByTg(uid).id) { // 출근한 뒤에도 바꿀 수 있게
      const td = ATT.dayK(nowMs()), bs = leaveBtns(org, g.key, td);
      if (bs.length) await tg('sendMessage', { chat_id: chatId, text: '오늘 반차나 휴가로 바꾸려면 아래에서 골라 주세요. 나중에는 /attend 에서 바꿀 수 있어요.\n퇴근 링크는 오후 6시에 보내 드려요. 그 전에 퇴근하려면 /attend 를 보내고 [퇴근]을 눌러 주세요.', reply_markup: { inline_keyboard: [bs.map(([t, a]) => attBtn(t, a, td))] } });
    }
    return true;
  }
  if (g && text === GEO_CANCEL) { delete S.attGeo[uid]; save(); await geoDone(chatId, '취소했어요.'); return true; }
  if (g && text.replace(/\s/g, '') === GEO_BTN.replace(/\s/g, '')) { await tgSend(chatId, '이 기기에서는 위치를 보낼 수 없어요. 휴대폰 텔레그램에서 눌러 주세요.'); return true; }
  // "/attend", "/attend 출근", "/in", "출근" — 어르신으로 연결된 대화에서도 이야기 봇보다 먼저 받음
  const cm = text.match(/^\/(attend|in|out)(?:@\w+)?(?:\s+([\s\S]*))?$/i), cmd = cm && cm[1].toLowerCase();
  const action = cmd === 'in' || cmd === 'out' ? cmd : ATT.actionOf(cmd ? cm[2] : text);
  if ((!action && !cmd) || (roomByChat(chatId) && !msg.btn)) return false; // 방과 연결된 1:1 대화의 글은 방에서 처리, 버튼은 여기서
  if (cmd === 'attend' && END_RE.test((cm[2] || '').trim())) { // 출퇴근 봇은 끝낼 수 없음
    const had = S.attGeo[uid]; if (had) { delete S.attGeo[uid]; save(); await geoDone(chatId, '위치 보내기를 취소했어요.'); }
    await tg('sendMessage', { chat_id: chatId, text: ATT_NO_END, ...(user ? { reply_markup: { inline_keyboard: [[linkBtn(user)]] } } : {}) }); return true;
  }
  const org = user && orgById(user.orgId);
  if (!org) { await tgSend(chatId, '출퇴근을 쓰려면 함께봇 계정과 이 텔레그램을 한 번 연결해야 해요.\n컴퓨터에서 함께봇에 로그인 → 「출퇴근」 상자의 [텔레그램 연결] → 나온 링크를 열고 「시작」을 눌러 주세요.\n회사 단톡이 함께봇과 연결돼 있으면 단톡에 "출근"이라고 보내도 돼요.'); return true; }
  if (!org.att || !org.att.sites || !org.att.sites.length) { await tgSend(chatId, '기업 대표가 아직 사무실 위치를 정하지 않았어요. 대표 계정의 「출퇴근 → 기록 보기」에서 정할 수 있어요.'); return true; }
  if (!action) {
    const td = ATT.dayK(nowMs()), rest = leaveBtns(org, 'u:' + user.id, td), ots = otBtns(org, 'u:' + user.id, td);
    const rec = (org.att.records || []).find(x => x.key === 'u:' + user.id && x.date === ATT.dayK(Date.now()));
    await tg('sendMessage', { chat_id: chatId, text: `${user.name}님 (${org.name})\n${rec ? `오늘 출근 ${ATT.hm(rec.in.at)}${rec.out ? ` · 퇴근 ${ATT.hm(rec.out.at)}` : ''}${ATT.tagOf(org.att, rec) ? ` (${ATT.tagOf(org.att, rec)})` : ''}` : ATT.leaveOn(org.att, 'u:' + user.id, ATT.dayK(Date.now())) ? `오늘 ${ATT.LEAVE[ATT.leaveOn(org.att, 'u:' + user.id, ATT.dayK(Date.now())).type]}` : '오늘 출근 기록이 없어요.'}`, reply_markup: { inline_keyboard: [[{ text: '출근', callback_data: 'at|in' }, { text: '퇴근', callback_data: 'at|out' }], ...[rest, ots].filter(x => x.length).map(row => row.map(([t, a]) => attBtn(t, a, td))), [linkBtn(user)]] } });
    return true;
  }
  await askGeo(uid, { op: 'att', orgId: org.id, roomId: null, key: 'u:' + user.id, name: user.name, kind: 'web', action });
  return true;
}
function attLinkPage(l, msg, done) {
  const e = DOC.escapeHtml, o = orgById(l.orgId), word = l.action === 'in' ? '출근' : '퇴근';
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${word} 확인 · 함께봇</title>
<style>body{margin:0;font:17px/1.6 "Malgun Gothic","Noto Sans KR",system-ui,sans-serif;color:#17202b;background:#f3f6f6}main{max-width:480px;margin:0 auto;padding:32px 18px}h1{font-size:22px;margin:0 0 8px}.card{background:#fff;border:1.5px solid #d5e3e1;border-radius:16px;padding:18px}.mute{color:#5b6670;font-size:14px}button{font:inherit;font-weight:700;width:100%;min-height:56px;border:0;border-radius:14px;background:#0f766e;color:#fff;margin-top:14px;cursor:pointer}.ok{background:#ecfdf3;border-radius:12px;padding:12px 14px}.no{background:#fef3f2;border-radius:12px;padding:12px 14px}</style></head><body><main><div class="card">
<h1>${e(l.name)}님 ${word} 확인</h1><p class="mute">${e(o ? o.name : '')} · 운영 기관이 정한 사무실 네트워크에서 연 경우에만 기록돼요.</p>
${msg ? `<p class="${done ? 'ok' : 'no'}">${e(msg)}</p>` : ''}${done ? '' : `<form method="post"><button name="go" value="1">${word} 기록하기</button></form>`}
</div></main></body></html>`;
}
async function handleAttLink(req, res, token) {
  const l = S.attLinks[token];
  if (!l || l.exp < Date.now()) { res.writeHead(404, CONSENT_HEADERS); return res.end('<!DOCTYPE html><meta charset="utf-8"><title>없는 링크</title><p style="font-family:sans-serif;padding:40px">없거나 시간이 지난 링크예요. 텔레그램에서 다시 "출근"·"퇴근"을 보내 주세요.</p>'); }
  if (req.method !== 'POST') { res.writeHead(200, CONSENT_HEADERS); return res.end(attLinkPage(l)); } // 미리보기 수집기가 열어도 기록되지 않도록 버튼(POST)으로만
  await new Promise(ok => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e3) req.destroy(); }); req.on('end', ok); });
  const org = orgById(l.orgId);
  if (!org) { delete S.attLinks[token]; save(); res.writeHead(404, CONSENT_HEADERS); return res.end('없는 기업이에요'); }
  const r = attendDo(org, { key: l.key, name: l.name, kind: 'telegram' }, l.action, clientIp(req), 'telegram-link');
  if (r.ok) {
    delete S.attLinks[token]; save();
    const room = S.rooms.find(x => x.id === l.roomId);
    if (room && !r.already) addMsg(room, { from: 'attend', text: r.msg });
  }
  res.writeHead(r.ok ? 200 : 403, CONSENT_HEADERS);
  return res.end(attLinkPage(l, r.msg, r.ok));
}

// ---------- 어르신 이야기 봇 ----------
// 어르신은 텔레그램 1:1 대화에서 음성·사진을 보내고, 정리된 대본을 버튼으로 확인한다.
// 활동(경험 제공·자료 제공·동의 확인·사실 확인·고쳐 말하기)은 영상이 나가든 말든 그대로 기록돼 보상 근거가 된다.
// 음성·사진 파일은 MEDIA_DIR(기본 data-media/<기업>/<이야기>/)에 저장 — 백업(BACKUP_*)에는 들어가지 않음
const MEDIA_DIR = process.env.MEDIA_DIR || DATA_FILE.replace(/\.json$/i, '') + '-media';
const AUTO_RUN = new Map(); // storyId → 만드는 중인 AI 영상 미리보기 Promise (메모리)
const STT_JOBS = new Map(); // storyId → 진행 중인 받아쓰기 Promise (메모리)
const ensureStory = org => { org.elders = org.elders || []; org.stories = org.stories || []; org.storyActs = org.storyActs || []; org.storySeq = org.storySeq || 0; return org; };
function elderByChat(chatId) { for (const o of S.orgs) for (const e of o.elders || []) if (e.tgChatId === chatId) return { org: o, elder: e }; return null; }
const elderCode = () => 'E' + crypto.randomBytes(5).toString('hex').toUpperCase().slice(0, 9);
const storyRoom = org => S.rooms.find(r => r.orgId === org.id && r.bots.includes('story'));
const storyById = (org, id) => (org.stories || []).find(s => s.id === id);
const storyPageUrl = () => `${PUBLIC_URL ? PUBLIC_URL.replace(/\/$/, '') : ''}/story`;
const elderLink = code => tgUsername ? `https://t.me/${tgUsername}?start=${code}` : null;
function storyNote(org, text) {
  const room = storyRoom(org);
  if (room) { addMsg(room, { from: 'story', text }); if (room.tgChatId) tgSend(room.tgChatId, `[어르신 이야기 봇]\n${text}`); }
  emit('story', {}, org.id);
}
function storyLog(org, st, by, what) {
  st.history = st.history || []; st.history.push({ at: Date.now(), by, what });
  if (st.history.length > 100) st.history.splice(0, st.history.length - 100);
  KB.append(org.id, 'story', { at: Date.now(), storyId: st.id, n: st.n, elderId: st.elderId, by, what, status: st.status });
}
function storyAct(org, elder, st, type, extra) {
  const r = STORY.logAct(org, elder, st, type, extra);
  KB.append(org.id, 'story', { at: Date.now(), op: 'act', added: r.added, ...r.act });
  return r;
}
async function elderSay(elder, text, buttons) {
  if (!elder.tgChatId) return null;
  const j = await tg('sendMessage', { chat_id: elder.tgChatId, text, ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}) });
  return j && j.ok ? j.result.message_id : null;
}
const B = (text, act, id) => ({ text, callback_data: `st|${act}|${id || '-'}` });
// 텔레그램 파일을 바이트로 내려받기 (음성·사진)
async function tgDownloadBin(fileId, maxBytes) {
  const j = await tg('getFile', { file_id: fileId });
  if (!j || !j.ok || !j.result.file_path) return { error: '파일을 받지 못했어요. 한 번 더 보내 주세요.' };
  if (j.result.file_size > maxBytes) return { error: '파일이 너무 커요.' };
  try {
    const r = await fetch(`https://api.telegram.org/file/bot${TG_TOKEN}/${j.result.file_path}`);
    if (!r.ok) return { error: '파일을 받지 못했어요. 한 번 더 보내 주세요.' };
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > maxBytes) return { error: '파일이 너무 커요.' };
    return { buf, path: j.result.file_path };
  } catch (e) { return { error: '파일을 받지 못했어요. 한 번 더 보내 주세요.' }; }
}
function saveMedia(org, st, kind, buf, ext) {
  const dir = path.join(MEDIA_DIR, org.id, st.id);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${kind}-${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(dir, name), buf);
  return name;
}
function newStory(org, elder) {
  ensureStory(org);
  const st = { id: newId('y'), n: ++org.storySeq, elderId: elder.id, elderName: elder.name, at: Date.now(), prompt: elder.prompt || '', status: 'voice', audio: [], photos: [], people: null, transcript: '', fixes: [], draft: null, drafts: 0, history: [] };
  org.stories.push(st); elder.cur = st.id; elder.prompt = '';
  storyLog(org, st, elder.name, '이야기 시작');
  return st;
}
const audioText = st => st.audio.map(a => a.text).filter(Boolean).join('\n');
// 받아쓰기: 음성 조각마다 따로 하고, 이어 붙임. 이야기마다 순서대로 처리
function queueStt(org, elder, st, a, buf, ext) {
  const prev = STT_JOBS.get(st.id) || Promise.resolve();
  const job = prev.then(() => ACT.run({ orgId: org.id, roomId: null, roomName: '어르신 1:1', botId: 'story', member: { k: 'e:' + elder.id, kind: 'elder', name: elder.name } }, async () => {
    const r = await STT.transcribe(buf, `voice.${ext}`, ext === 'mp3' ? 'audio/mpeg' : ext === 'm4a' ? 'audio/mp4' : 'audio/ogg');
    if (r.text) { a.text = r.text; if (r.segments) a.segments = r.segments; if (st.status !== 'needText' || !st.transcript) st.transcript = audioText(st); }
    else { a.sttError = r.error === 'off' ? '받아쓰기 꺼짐' : r.error; st.sttError = a.sttError; }
    save();
  }));
  STT_JOBS.set(st.id, job);
  job.finally(() => { if (STT_JOBS.get(st.id) === job) STT_JOBS.delete(st.id); });
  return job;
}

async function bindElder(msg, code) {
  for (const o of S.orgs) for (const e of o.elders || []) {
    if (e.code !== code) continue;
    if (e.active === false) return tgSend(msg.chat.id, '지금은 이 연결 코드를 쓸 수 없어요. 담당자에게 문의해 주세요.');
    for (const o2 of S.orgs) for (const e2 of o2.elders || []) if (e2 !== e && e2.tgChatId === msg.chat.id) e2.tgChatId = null;
    Object.assign(e, { paused: false, tgChatId: msg.chat.id, tgUid: msg.from && msg.from.id, linkedAt: Date.now(), code: null });
    save();
    storyNote(o, `${e.name} 어르신이 텔레그램과 연결됐어요.`);
    return elderWelcome(o, e);
  }
  return tgSend(msg.chat.id, '연결 코드가 맞지 않아요. 담당자에게 받은 코드를 다시 확인해 주세요.');
}
async function elderWelcome(org, e) {
  await elderMenu(e, `${e.name}님, 반갑습니다. ${org.name}의 이야기 봇이에요.\n\n이야기를 들려주시면 영상으로 만들어 드려요.\n들려주신 활동은 영상이 나가는 것과 상관없이 기록돼요.\n\n화면 아래 버튼으로 언제든 이야기를 시작하거나, 내 이야기와 이번 달 활동을 볼 수 있어요.`);
  return elderSay(e, '요즘 어떻게 지내시는지 알려 주시면 그에 맞는 질문을 드려요.', [[B('이야기 시작', 'go')], [B('요즘 제 상황 알려주기', 'sit')]]);
}

// ----- 어르신 메뉴 (텔레그램 화면 아래에 늘 보이는 큰 버튼) -----
const MENU = { story: '🎤 이야기 하기', mine: '📋 내 이야기', acts: '📅 이번 달 활동', sit: '💬 요즘 제 상황', help: '❓ 도움말' };
const MENU_KB = { keyboard: [[{ text: MENU.story }, { text: MENU.mine }], [{ text: MENU.acts }, { text: MENU.sit }], [{ text: MENU.help }]], resize_keyboard: true, is_persistent: true };
const menuOf = t => { const x = String(t || '').replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim(); return Object.keys(MENU).find(k => MENU[k].replace(/[^\p{L}\p{N}\s]/gu, '').trim() === x) || null; };
async function elderMenu(elder, text) {
  if (!elder.tgChatId) return null;
  const j = await tg('sendMessage', { chat_id: elder.tgChatId, text, reply_markup: MENU_KB });
  elder.kbAt = Date.now(); save();
  return j && j.ok ? j.result.message_id : null;
}
// 어르신이 보는 진행 상황 (담당자 화면의 상태 이름보다 쉬운 말로)
function elderStatus(st) {
  const v = st.video;
  if (st.status === 'approved') {
    if (v && v.youtube && !v.youtubeOld) return v.youtube.privacy === 'private' ? '유튜브에 올림 (아직 비공개)' : '유튜브에 올라감';
    if (v && v.status === 'ready' && v.elder === 'sent') return '영상을 보고 답해 주실 차례';
    if (v && v.status === 'ready' && v.elder === 'no') return '올리지 않기로 함';
    return '영상 만드는 중';
  }
  return { voice: '말씀 기다리는 중', photos: '사진 기다리는 중', people: '정리하는 중', drafting: '정리하는 중', confirm: '확인해 주실 차례', fixing: '고칠 내용 기다리는 중',
    review: '담당자가 살펴보는 중', needText: '담당자가 살펴보는 중', hold: '담당자가 살펴보는 중', rejected: '영상으로 만들지 않음', dropped: '그만둔 이야기' }[st.status] || '';
}
async function elderMine(org, elder) {
  const list = (org.stories || []).filter(x => x.elderId === elder.id).slice(-6).reverse();
  if (!list.length) return elderSay(elder, '아직 들려주신 이야기가 없어요. 아래 [이야기 시작]을 눌러 주세요.', [[B('이야기 시작', 'go')]]);
  const lines = list.map(x => { const v = x.video, yt = v && v.youtube && !v.youtubeOld && v.youtube.privacy !== 'private' ? `\n   ${v.youtube.url}` : ''; return `#${x.n} 「${x.draft ? x.draft.title : x.prompt || '이야기'}」\n   ${elderStatus(x)}${yt}`; });
  const btns = list.filter(x => x.video && x.video.status === 'ready').slice(0, 4).map(x => [B(`▶ #${x.n} 영상 보기`, 'vw', x.id)]);
  const todo = list.find(x => x.status === 'confirm');
  if (todo) btns.unshift([B(`#${todo.n} 정리한 내용 확인하기`, 'again', todo.id)]);
  return elderSay(elder, `${elder.name}님의 이야기 (최근 ${list.length}편)\n\n${lines.join('\n\n')}`, btns.length ? btns : null);
}
async function elderActs(org, elder) {
  const month = STORY.monthOf(Date.now()), rep = STORY.monthReport(org, month), me = rep.people.find(p => p.elderId === elder.id);
  if (!me || !me.stories) return elderSay(elder, `${month.replace('-', '년 ')}월에는 아직 기록된 활동이 없어요.`, [[B('이야기 시작', 'go')]]);
  const rows = STORY.ACT_TYPES.filter(t => me.counts[t.id]).map(t => `· ${t.name} ${me.counts[t.id]}번`);
  return elderSay(elder, `${month.replace('-', '년 ')}월 ${elder.name}님 활동\n\n이야기 ${me.stories}편 · 말씀하신 시간 ${me.min}분${me.photos ? ` · 사진 ${me.photos}장` : ''}\n${rows.join('\n')}\n\n${me.amount == null ? '활동비는 기관에서 정하는 중이에요. 정해지면 이 화면에서 볼 수 있어요.' : `기록된 활동비: ${me.amount.toLocaleString('ko-KR')}원 (기관 기준, 지급은 기관에서 안내해요)`}`);
}
const ELDER_HELP = '이야기 봇 사용법\n\n· 🎤 이야기 하기 — 오늘의 질문을 받고, 마이크 버튼을 누른 채 말씀하세요. 다 말씀하시면 손을 떼세요.\n· 사진은 이야기 중에 1~3장 보내 주세요.\n· 정리한 내용이 오면 [맞아요] 또는 [고칠 게 있어요]를 눌러 주세요.\n· 영상이 완성되면 보내 드려요. 보시고 유튜브에 올려도 되는지 알려 주세요.\n· 📋 내 이야기 — 들려주신 이야기와 진행 상황, 영상을 볼 수 있어요.\n· 📅 이번 달 활동 — 이번 달에 하신 활동이 기록돼 있어요.\n· 💬 요즘 제 상황 — 요즘 지내시는 모습을 알려 주시면 맞춤 질문을 드려요.\n· 멈추고 싶으면 "그만"이라고 보내 주세요.\n\n모르는 것이 있으면 담당자에게 연락해 주세요.';

// ----- 모집 링크: 담당자가 미리 등록하지 않아도 어르신이 링크로 들어와 성함만 알려 주면 시작 -----
const JOIN_WAIT_MIN = 30;
async function joinElder(msg, code) {
  const org = S.orgs.find(o => o.elderJoin && o.elderJoin.on && o.elderJoin.code === code);
  if (!org) return tgSend(msg.chat.id, '이 링크는 지금 쓸 수 없어요. 담당자에게 새 링크를 받아 주세요.');
  if (elderByChat(msg.chat.id)) { const el = elderByChat(msg.chat.id); return elderMenu(el.elder, `${el.elder.name}님은 이미 연결돼 있어요. 아래 버튼을 눌러 주세요.`); }
  S.elderJoins = S.elderJoins || {};
  for (const k in S.elderJoins) if (S.elderJoins[k].exp < Date.now()) delete S.elderJoins[k];
  S.elderJoins[msg.chat.id] = { orgId: org.id, exp: Date.now() + JOIN_WAIT_MIN * 6e4, uid: msg.from && msg.from.id };
  save();
  return tgSend(msg.chat.id, `반갑습니다. ${org.name}의 어르신 이야기 봇이에요.\n\n성함을 알려 주세요. (예: 김순자)`);
}
async function joinElderName(msg) {
  const j = S.elderJoins[msg.chat.id], org = j && orgById(j.orgId);
  if (!j || j.exp < Date.now() || !org || !(org.elderJoin && org.elderJoin.on)) { delete S.elderJoins[msg.chat.id]; save(); return tgSend(msg.chat.id, '시간이 지났어요. 담당자에게 받은 링크를 다시 눌러 주세요.'); }
  const name = String(msg.text || '').trim().replace(/\s+/g, ' ');
  if (!name || name.startsWith('/') || name.length < 2 || name.length > 20 || /[0-9@:/\\<>]/.test(name)) return tgSend(msg.chat.id, '성함을 2~20자로 알려 주세요. (예: 김순자)');
  ensureStory(org);
  if (org.elders.length >= 300) return tgSend(msg.chat.id, '지금은 더 등록할 수 없어요. 담당자에게 문의해 주세요.');
  delete S.elderJoins[msg.chat.id];
  const e = { id: newId('el'), name, memo: '모집 링크로 직접 등록', code: null, tgChatId: msg.chat.id, tgUid: j.uid || null, active: true, createdAt: Date.now(), createdBy: '모집 링크', linkedAt: Date.now(), qn: 0, joined: true };
  org.elders.push(e); save();
  KB.append(org.id, 'story', { at: Date.now(), op: 'elder-join', elderId: e.id, name });
  storyNote(org, `새 어르신 ${name}님이 모집 링크로 들어오셨어요. 「어르신 이야기 → 어르신」에서 확인해 주세요 (다른 분이면 「쉬기」).`);
  return elderWelcome(org, e);
}


const Q_BUTTONS = () => [[B('다른 질문', 'q'), B('오늘은 쉴게요', 'rest')], [B('요즘 제 상황 알려주기', 'sit')]];
const Q_RETRY = new Set(); // 질문을 다시 만드는 중인 어르신 (버튼을 두 번 눌러도 한 번만)
async function askQuestion(org, elder, retry = true) {
  // 상황은 있는데 맞춤 질문이 없으면(토큰 부족·AI 오류로 못 만든 경우) 물을 때 다시 만듦. 담당자가 일부러 비웠으면(qOff) 그대로 둠
  if (retry && elder.situation && !elder.qset && !elder.qOff) {
    if (Q_RETRY.has(elder.id)) return null;
    Q_RETRY.add(elder.id);
    try { tg('sendChatAction', { chat_id: elder.tgChatId, action: 'typing' }); await genQuestions(org, elder, elder.name); } finally { Q_RETRY.delete(elder.id); }
  }
  elder.prompt = STORY.nextPrompt(org, elder); save();
  return elderSay(elder, `오늘의 질문\n「${elder.prompt}」\n\n화면 아래 마이크(🎤) 버튼을 누른 채로 1~3분 말씀해 주세요. 다 말씀하시면 손을 떼세요.\n짧게 말씀하셔도 괜찮아요. 사진을 먼저 보내셔도 돼요.`, Q_BUTTONS());
}

// ----- 어르신 지금 상황 → 맞춤 질문 -----
// 상황 내용은 민감할 수 있어 기업방·텔레그램 그룹 알림에 쓰지 않음. AI 질문 만들기와 「어르신 이야기」 화면에만
const SIT_WAIT_MIN = 30;
const SIT_LIKE = (t, asked) => t.length >= 4 && !t.startsWith('/') && !/^(안녕|반갑|고마|고맙|감사|네+|예+|아니|알겠|좋아)/.test(t) &&
  (/투병|항암|치료|입원|수술|요양|간병|재활|돌보/.test(t) ? t.length < 20 || (!asked && t.length <= 60) : !asked && t.length < 20);
function setSituation(org, elder, text, by, source) {
  elder.situation = { text: String(text).slice(0, 1000), at: Date.now(), by, source, consent: source === 'telegram' ? '본인' : '담당자 확인' };
  elder.qset = null; elder.qOff = false; elder.awaitSit = null; elder.sitDraft = null;
  KB.append(org.id, 'story', { at: Date.now(), op: 'situation', elderId: elder.id, by, source }); // 내용은 elder.situation에만
  save(); emit('story', {}, org.id);
}
// AI로 맞춤 질문 만들기. 실패하면 기관·기본 질문을 그대로 씀
async function genQuestions(org, elder, by) {
  if (!elder.situation || !elder.situation.text) return { error: '지금 상황이 등록되지 않았어요.' };
  const room = storyRoom(org), forAt = elder.situation.at;
  return ACT.run({ orgId: org.id, roomId: room ? room.id : null, roomName: room ? room.name : '어르신 1:1', botId: 'story', member: { k: 'e:' + elder.id, kind: 'elder', name: elder.name } }, async () => {
    if (!AI_READY) return { error: '서버에 AI 연결이 설정되지 않았어요.' };
    const cost = costOf('story_q');
    if (!reserveTokens(org, cost)) return { error: `토큰 잔액이 부족해요 (필요 ${cost}, 잔액 ${org.wallet}).` };
    const r = await callClaude(STORY.Q_ROLE, STORY.qInput(elder), 1200);
    const list = !r.error && STORY.parseQuestions(r.text);
    if (!list) { refundTokens(org, cost); return { error: r.error || '질문을 만들지 못했어요.' }; }
    if (!elder.situation || elder.situation.at !== forAt) { refundTokens(org, cost); return { error: '그사이 상황이 바뀌었어요.' }; }
    chargeRecord(org, cost, { botId: 'story_q', botName: '어르신 이야기 봇 맞춤 질문 만들기', roomId: room ? room.id : null, roomName: room ? room.name : '어르신 1:1' });
    elder.qset = { list, i: 0, at: Date.now(), forAt, by: 'AI' };
    KB.append(org.id, 'story', { at: Date.now(), op: 'questions', elderId: elder.id, by, n: list.length });
    save(); emit('story', {}, org.id);
    return { ok: true, list };
  });
}
async function genAndNotify(org, elder, by) {
  const r = await genQuestions(org, elder, by);
  if (!r.ok) storyNote(org, `${elder.name} 어르신 맞춤 질문을 만들지 못했어요: ${r.error} 지금은 기본 질문을 써요. 「어르신 이야기 → 어르신 → 상황·질문」에서 다시 만들 수 있어요.`);
  else storyNote(org, `${elder.name} 어르신의 지금 상황에 맞춘 질문 ${r.list.length}개를 만들었어요. 「어르신 이야기 → 어르신 → 상황·질문」에서 확인·수정할 수 있어요.`);
  return r;
}
async function elderSituation(org, elder, msg) {
  let text = String(msg.text || '').trim();
  const v = msg.voice || msg.audio;
  if (v) {
    const d = await tgDownloadBin(v.file_id, 20 * 1024 * 1024);
    if (d.error) return elderSay(elder, d.error);
    const r = await ACT.run({ orgId: org.id, botId: 'story', member: { k: 'e:' + elder.id, kind: 'elder', name: elder.name } }, () => STT.transcribe(d.buf, 'situation.oga', 'audio/ogg'));
    if (!r.text) { elder.awaitSit = null; save(); storyNote(org, `${elder.name} 어르신이 지금 상황을 음성으로 알려 주셨는데 글로 옮기지 못했어요. 어르신께 여쭤 「상황·질문」에 적어 주세요.`); return elderSay(elder, '말씀은 잘 들었는데 글로 옮기지 못했어요. 담당자가 여쭤보고 적어 둘게요. 지금은 다른 질문으로 이야기 나눠요.', [[B('이야기 시작', 'go')]]); }
    text = r.text;
  }
  if (text.length < 4) return elderSay(elder, '요즘 어떻게 지내시는지 한두 마디라도 말씀(🎤)이나 글로 알려 주세요.');
  elder.sitDraft = text.slice(0, 1000); save();
  return elderSay(elder, `이렇게 들었어요.\n\n"${elder.sitDraft}"\n\n이 내용에 맞춰 질문을 드릴까요? 알려 주신 내용은 질문을 만들 때와 담당자만 봐요.`, [[B('네, 맞아요', 'sok')], [B('다시 말할게요', 'sre')], [B('그냥 기본 질문으로', 'sno')]]);
}

// /story end: 이 대화를 이야기 봇이 더 받지 않음 (연결·하던 이야기·활동 기록은 그대로). /story: 다시 시작
async function elderEnd(elder) {
  const was = elder.paused;
  Object.assign(elder, { paused: true, awaitSit: null, sitDraft: null, kbAt: null }); save();
  return tg('sendMessage', { chat_id: elder.tgChatId, text: was ? '이야기 봇은 이미 끝낸 상태예요. 다시 하시려면 /story 를 눌러 주세요.' : `이야기 봇을 끝냈어요. 이제 이 대화에서 다른 봇을 쓸 수 있어요.${elder.cur ? '\n하던 이야기는 그대로 남아 있어요.' : ''}\n다시 이야기하시려면 /story 를 눌러 주세요.`, reply_markup: { remove_keyboard: true } });
}
async function elderResume(org, elder) {
  ensureStory(org);
  if (elder.active === false) return tgSend(elder.tgChatId, '지금은 이야기 봇을 쓸 수 없어요. 담당자에게 문의해 주세요.');
  elder.paused = false; save();
  await elderMenu(elder, '이야기 봇이에요. 끝내시려면 /story end 를 보내 주세요.');
  const st = elder.cur && storyById(org, elder.cur);
  return elderGuide(org, elder, st && STORY.OPEN.has(st.status) ? st : null);
}
async function handleElder(org, elder, msg) {
  ensureStory(org);
  if (elder.active === false) return tgSend(msg.chat.id, '지금은 이야기 봇을 쓸 수 없어요. 담당자에게 문의해 주세요.');
  let st = elder.cur && storyById(org, elder.cur);
  if (st && !STORY.OPEN.has(st.status)) { elder.cur = null; st = null; }
  const text = String(msg.text || msg.caption || '').trim();
  if (!elder.kbAt) await elderMenu(elder, '화면 아래 버튼으로 언제든 이야기를 시작하거나, 내 이야기와 이번 달 활동을 볼 수 있어요.');
  const mk = !msg.voice && !msg.photo && (menuOf(text) || (/^\/(start|help|menu)\b/.test(text) ? 'help' : null));
  if (mk) {
    elder.awaitSit = mk === 'sit' ? elder.awaitSit : null; // 메뉴를 누르면 기다리던 입력은 그만둠
    if (mk === 'help') return elderMenu(elder, ELDER_HELP);
    if (mk === 'mine') return elderMine(org, elder);
    if (mk === 'acts') return elderActs(org, elder);
    if (mk === 'sit') return handleStoryCallback({ id: null, data: 'st|sit|-', message: { chat: { id: elder.tgChatId } } });
    if (mk === 'story') return handleStoryCallback({ id: null, data: 'st|go|-', message: { chat: { id: elder.tgChatId } } });
  }
  if (/^\/(stop|cancel)\b|^그만(할게요|하기|해요)?$/.test(text)) {
    if (st) { st.status = 'dropped'; storyLog(org, st, elder.name, '어르신이 그만둠'); elder.cur = null; save(); emit('story', {}, org.id); }
    return elderSay(elder, '알겠습니다. 다음에 또 이야기 들려주세요.', [[B('이야기 시작', 'go')]]);
  }
  if (elder.awaitSit && Date.now() - elder.awaitSit < SIT_WAIT_MIN * 6e4 && (msg.voice || msg.audio || (text && !text.startsWith('/')))) return elderSituation(org, elder, msg);
  const voice = msg.voice || msg.audio;
  const photo = msg.photo && msg.photo.length ? msg.photo[msg.photo.length - 1] : (msg.document && /^image\/(jpeg|png|webp)$/.test(msg.document.mime_type || '') ? msg.document : null);
  if (voice) return elderVoice(org, elder, st, voice);
  if (photo) return elderPhoto(org, elder, st, photo, msg.document ? (msg.document.mime_type || '').split('/')[1] : 'jpg');
  if (st && st.status === 'fixing' && text && !text.startsWith('/')) return elderFix(org, elder, st, text, 'text');
  // 상황을 아직 모를 때 메뉴를 거치지 않고 "췌장암 투병중"처럼 적으면 → 되읽고 맞춤 질문을 드릴지 물음
  // 20자 이상은 이야기일 수 있어, 짧은 한 문장에 투병·돌봄 말이 있을 때 한 번만 물음
  if (!st && !elder.situation && SIT_LIKE(text, elder.sitAsked)) { elder.sitAsked = true; elder.awaitSit = Date.now(); return elderSituation(org, elder, { text }); }
  // 글로 쓴 이야기도 받음 (20자 이상)
  if ((!st || st.status === 'voice') && text.length >= 20 && !text.startsWith('/')) {
    st = st || newStory(org, elder);
    st.typed = (st.typed ? st.typed + '\n' : '') + text.slice(0, 4000);
    st.transcript = [audioText(st), st.typed].filter(Boolean).join('\n');
    st.status = 'photos'; storyAct(org, elder, st, 'voice', { note: '글로 보냄' }); save(); emit('story', {}, org.id);
    return elderSay(elder, '이야기 잘 읽었어요. 고맙습니다.\n\n이야기와 함께 쓸 사진이 있으면 1~3장 보내 주세요.', [[B('사진 없어요', 'done', st.id)]]);
  }
  return elderGuide(org, elder, st);
}
function elderGuide(org, elder, st) {
  if (!st) return elder.prompt ? elderSay(elder, `「${elder.prompt}」\n\n마이크(🎤) 버튼을 누른 채로 말씀해 주세요.`, [[B('다른 질문', 'q')]]) : askQuestion(org, elder);
  if (st.status === 'voice') return elderSay(elder, '사진 잘 받았어요. 이제 마이크(🎤) 버튼을 누른 채로 이야기를 들려주세요.');
  if (st.status === 'photos') return elderSay(elder, '사진이 있으면 보내 주세요. 없으면 아래 버튼을 눌러 주세요.', [[B(st.photos.length ? '다 보냈어요' : '사진 없어요', 'done', st.id)]]);
  if (st.status === 'people') return askPeople(elder, st);
  if (st.status === 'drafting') return elderSay(elder, '말씀을 정리하고 있어요. 조금만 기다려 주세요.');
  if (st.status === 'confirm') return sendConfirm(elder, st);
  if (st.status === 'fixing') return elderSay(elder, '틀린 부분을 마이크(🎤)로 말씀하시거나 글로 적어 보내 주세요.');
}

async function elderVoice(org, elder, st, v) {
  const dur = +v.duration || 0;
  if (dur && dur < STORY.MIN_VOICE_SEC) return elderSay(elder, '너무 짧게 녹음됐어요. 마이크(🎤) 버튼을 누른 채로 말씀하시고, 다 말씀하신 뒤에 손을 떼 주세요.');
  if (st && (st.status === 'confirm' || st.status === 'fixing')) return elderFixVoice(org, elder, st, v);
  if (st && (st.status === 'people' || st.status === 'drafting')) return elderGuide(org, elder, st);
  if (st && st.audio.length >= STORY.MAX_AUDIO) return elderSay(elder, '이번 이야기는 충분히 들었어요. 사진이 있으면 보내 주시고, 없으면 아래 버튼을 눌러 주세요.', [[B(st.photos.length ? '다 보냈어요' : '사진 없어요', 'done', st.id)]]);
  const d = await tgDownloadBin(v.file_id, 20 * 1024 * 1024);
  if (d.error) return elderSay(elder, d.error);
  st = st || newStory(org, elder);
  const ext = /\.(mp3|m4a|ogg|oga|wav)$/i.test(d.path || '') ? d.path.split('.').pop().toLowerCase() : 'oga';
  const a = { file: saveMedia(org, st, 'v', d.buf, ext), dur, at: Date.now() };
  st.audio.push(a);
  const first = st.status === 'voice';
  storyAct(org, elder, st, 'voice', { min: dur / 60 });
  if (first) st.status = 'photos';
  storyLog(org, st, elder.name, `음성 ${Math.round(dur)}초`);
  save(); emit('story', {}, org.id);
  queueStt(org, elder, st, a, d.buf, ext);
  if (!first) return elderSay(elder, '이어서 말씀하신 것도 잘 들었어요.', [[B(st.photos.length ? '다 보냈어요' : '사진 없어요', 'done', st.id)]]);
  return st.photos.length
    ? elderSay(elder, `잘 들었습니다. 고맙습니다.\n사진 ${st.photos.length}장도 받았어요. 더 보낼 사진이 있으면 보내 주시고, 없으면 아래 버튼을 눌러 주세요.`, [[B('다 보냈어요', 'done', st.id)]])
    : elderSay(elder, '잘 들었습니다. 고맙습니다.\n\n이야기와 함께 쓸 사진이 있으면 1~3장 보내 주세요.', [[B('사진 없어요', 'done', st.id)]]);
}

async function elderPhoto(org, elder, st, ph, ext) {
  if (st && !['voice', 'photos'].includes(st.status)) return elderSay(elder, '지금은 사진을 받을 수 없어요. 이 이야기를 마친 뒤 다음 이야기에서 보내 주세요.');
  if (st && st.photos.length >= STORY.MAX_PHOTOS) return elderSay(elder, `사진은 ${STORY.MAX_PHOTOS}장까지 받아요.`);
  const d = await tgDownloadBin(ph.file_id, 10 * 1024 * 1024);
  if (d.error) return elderSay(elder, d.error);
  st = st || (elder.cur && storyById(org, elder.cur)) || newStory(org, elder); // 여러 장을 한꺼번에 보내도 한 이야기로
  if (st.photos.length >= STORY.MAX_PHOTOS) return;
  st.photos.push({ file: saveMedia(org, st, 'p', d.buf, ext === 'png' || ext === 'webp' ? ext : 'jpg'), at: Date.now() });
  storyAct(org, elder, st, 'photo', { count: 1 });
  storyLog(org, st, elder.name, `사진 ${st.photos.length}장째`);
  save(); emit('story', {}, org.id);
  if (st.status === 'voice') return elderSay(elder, `사진 ${st.photos.length}장 받았어요. 이제 이 사진에 얽힌 이야기를 마이크(🎤) 버튼을 누른 채로 들려주세요.`);
  if (st.photos.length >= STORY.MAX_PHOTOS) return finishPhotos(org, elder, st);
  return elderSay(elder, `사진 ${st.photos.length}장 받았어요.`, [[B('다 보냈어요', 'done', st.id)]]);
}

function askPeople(elder, st) {
  return elderSay(elder, '사진에 다른 분 얼굴이 나오나요?\n영상에 나가도 되는지 그분께 허락을 받으셨는지도 알려 주세요.', [[B('아니요, 다른 사람 없어요', 'pn', st.id)], [B('네, 허락받았어요', 'po', st.id)], [B('네, 허락은 못 받았어요', 'px', st.id)]]);
}
async function finishPhotos(org, elder, st) {
  if (st.photos.length) { st.status = 'people'; save(); return askPeople(elder, st); }
  return startDraft(org, elder, st);
}

function sendConfirm(elder, st) {
  const d = st.draft;
  return elderSay(elder, `이렇게 정리했어요.\n\n「${d.title}」\n${d.summary.map(x => '· ' + x).join('\n')}\n\n말씀하신 내용과 맞나요?`,
    [[B('맞아요', 'ok', st.id)], [B('고칠 게 있어요', 'fix', st.id)], [B('대본 전체 보기', 'full', st.id)]]);
}

// 대본 정리 (AI). 토큰은 기업 지갑에서 — 기업방이 없어도 기록은 어르신 1:1로 남음
async function doDraft(org, elder, st, by) {
  const room = storyRoom(org);
  return ACT.run({ orgId: org.id, roomId: room ? room.id : null, roomName: room ? room.name : '어르신 1:1', botId: 'story', member: { k: 'e:' + elder.id, kind: 'elder', name: elder.name } }, async () => {
    if (!AI_READY) return { error: '서버에 AI 연결이 설정되지 않았어요.', code: 'ai' };
    const cost = costOf('story');
    if (!reserveTokens(org, cost)) return { error: `토큰 잔액이 부족해요 (필요 ${cost}, 잔액 ${org.wallet}).`, code: 'balance' };
    const r = await callClaude(STORY.ROLE, STORY.draftInput(st), 4000);
    const d = !r.error && !r.cut && STORY.parseDraft(r.text);
    if (!d) { refundTokens(org, cost); return { error: r.error || '대본을 정리하지 못했어요.', code: 'ai' }; }
    chargeRecord(org, cost, { botId: 'story', botName: '어르신 이야기 봇 대본 정리', roomId: room ? room.id : null, roomName: room ? room.name : '어르신 1:1' });
    st.draft = { ...d, at: Date.now(), n: ++st.drafts };
    storyLog(org, st, by, `대본 v${st.draft.n} 정리${cost ? ` (${cost}토큰)` : ''}`);
    return { ok: true };
  });
}
async function startDraft(org, elder, st, by = '이야기 봇') {
  st.status = 'drafting'; save(); emit('story', {}, org.id);
  if (STT_JOBS.has(st.id)) { elderSay(elder, '말씀을 정리하고 있어요. 1~2분쯤 걸려요.'); await STT_JOBS.get(st.id); }
  else if (!st.draft) elderSay(elder, '말씀을 정리하고 있어요. 1~2분쯤 걸려요.');
  if (!st.transcript) {
    st.status = 'needText'; storyLog(org, st, by, STT.ready() ? `받아쓰기 실패: ${st.sttError || '알 수 없음'}` : '받아쓰기 꺼짐 → 담당자가 글로 옮김');
    save();
    storyNote(org, `${elder.name} 어르신의 이야기 #${st.n}: 말씀을 글로 옮겨 주세요 (받아쓰기 ${STT.ready() ? '실패' : '꺼짐'}). 「어르신 이야기」 화면에서 할 수 있어요.`);
    return elderSay(elder, '말씀을 글로 옮기는 데 시간이 조금 걸려요. 담당자가 정리한 뒤 확인을 부탁드릴게요. 고맙습니다.');
  }
  const r = await doDraft(org, elder, st, by);
  if (!r.ok) {
    st.status = 'hold'; st.holdReason = r.error; storyLog(org, st, by, `멈춤: ${r.error}`); save();
    storyNote(org, `${elder.name} 어르신의 이야기 #${st.n}을 정리하지 못했어요: ${r.error} 「어르신 이야기」 화면에서 다시 정리할 수 있어요.`);
    return elderSay(elder, '정리하는 데 문제가 생겨 담당자가 살펴볼게요. 확인되면 다시 알려 드릴게요.');
  }
  st.status = 'confirm'; st.holdReason = null; save(); emit('story', {}, org.id);
  return sendConfirm(elder, st);
}

async function elderFix(org, elder, st, text, via) {
  st.fixes.push({ at: Date.now(), text: text.slice(0, 2000), via });
  storyAct(org, elder, st, 'fix', { note: via === 'voice' ? '음성' : '글' });
  storyLog(org, st, elder.name, `고칠 내용 (${via === 'voice' ? '음성' : '글'})`);
  if (st.fixes.length > STORY.MAX_FIXES) {
    st.status = 'review'; st.needsHelp = true; elder.cur = null; save();
    storyNote(org, `${elder.name} 어르신의 이야기 #${st.n}: ${STORY.MAX_FIXES}번 넘게 고쳤어요. 담당자가 직접 연락해 함께 확인해 주세요.`);
    return elderSay(elder, '여러 번 알려 주셔서 고맙습니다. 담당자가 직접 연락드려 함께 고칠게요.');
  }
  return startDraft(org, elder, st, elder.name);
}
async function elderFixVoice(org, elder, st, v) {
  const d = await tgDownloadBin(v.file_id, 20 * 1024 * 1024);
  if (d.error) return elderSay(elder, d.error);
  const file = saveMedia(org, st, 'f', d.buf, 'oga');
  st.fixAudio = st.fixAudio || []; st.fixAudio.push({ file, dur: +v.duration || 0, at: Date.now() });
  const r = await ACT.run({ orgId: org.id, botId: 'story', member: { k: 'e:' + elder.id, kind: 'elder', name: elder.name } }, () => STT.transcribe(d.buf, 'fix.oga', 'audio/ogg'));
  if (r.text) return elderFix(org, elder, st, r.text, 'voice');
  // 받아쓰기를 못 하면 담당자가 듣고 고침
  storyAct(org, elder, st, 'fix', { note: '음성 (받아쓰기 안 됨)' });
  st.status = 'review'; st.needsHelp = true; elder.cur = null; storyLog(org, st, elder.name, '고칠 내용 (음성, 받아쓰기 안 됨)'); save();
  storyNote(org, `${elder.name} 어르신이 이야기 #${st.n}에서 고칠 내용을 음성으로 보냈어요. 「어르신 이야기」 화면에서 듣고 고쳐 주세요.`);
  return elderSay(elder, '고칠 내용 잘 들었어요. 담당자가 듣고 고친 뒤 영상으로 만들게요. 고맙습니다.');
}

async function handleStoryCallback(cq) {
  const [, act, id] = String(cq.data).split('|');
  const chatId = cq.message && cq.message.chat.id, el = elderByChat(chatId);
  if (cq.id) await tg('answerCallbackQuery', { callback_query_id: cq.id });
  if (!el || el.elder.active === false) return chatId && tgSend(chatId, '지금은 이야기 봇을 쓸 수 없어요. 담당자에게 문의해 주세요.');
  const { org, elder } = el;
  ensureStory(org);
  if (elder.paused && ['go', 'q', 'sit', 'sre', 'fix'].includes(act)) { elder.paused = false; save(); } // 답을 기다리는 버튼을 누르면 다시 시작
  const clear = () => cq.message && cq.message.message_id && tg('editMessageReplyMarkup', { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
  if (act === 'sit') {
    const cur = elder.cur && storyById(org, elder.cur);
    if (cur && STORY.OPEN.has(cur.status) && cur.status !== 'voice') return elderGuide(org, elder, cur);
    elder.awaitSit = Date.now(); elder.sitDraft = null; elder.sitAsked = true; save();
    return elderSay(elder, `요즘 어떻게 지내시는지 편하게 말씀(🎤)이나 글로 알려 주세요.\n예: "매달 병원에서 치료를 받고 있어요", "손주를 돌보고 있어요"${elder.situation ? `\n\n지금 알고 있는 내용: "${elder.situation.text.slice(0, 200)}"` : ''}`);
  }
  if (act === 'sok' || act === 'sre' || act === 'sno') {
    clear();
    if (act === 'sre') { elder.awaitSit = Date.now(); elder.sitDraft = null; save(); return elderSay(elder, '다시 말씀해 주세요.'); }
    if (act === 'sno' || !elder.sitDraft) { elder.awaitSit = null; elder.sitDraft = null; save(); return askQuestion(org, elder); }
    setSituation(org, elder, elder.sitDraft, elder.name, 'telegram');
    elderSay(elder, '알려 주셔서 고맙습니다. 이에 맞춰 질문을 준비할게요.');
    await genAndNotify(org, elder, elder.name);
    return askQuestion(org, elder, false); // 방금 실패했으면 바로 또 하지 않음
  }
  if (act === 'rest') { clear(); elder.prompt = ''; save(); return elderSay(elder, '네, 오늘은 편히 쉬세요. 이야기하고 싶으실 때 언제든 아래 버튼을 눌러 주세요.', [[B('이야기 시작', 'go')]]); }
  if (act === 'go' || act === 'q') {
    const cur = elder.cur && storyById(org, elder.cur);
    if (cur && STORY.OPEN.has(cur.status) && cur.status !== 'voice') return elderGuide(org, elder, cur);
    clear(); return askQuestion(org, elder);
  }
  const st = storyById(org, id);
  if (!st || st.elderId !== elder.id) { clear(); return elderSay(elder, '이미 지난 이야기예요.'); }
  if (act === 'again') return st.status === 'confirm' && st.draft ? sendConfirm(elder, st) : elderSay(elder, '지금은 확인할 내용이 없어요.');
  if (act === 'vw') { // 어르신이 자기 영상을 다시 보기 (답을 기다리는 중이면 버튼도 다시)
    const v = st.video;
    if (!v || v.status !== 'ready') return elderSay(elder, '영상이 아직 없어요.');
    const r = await tgSendVideoFile(elder.tgChatId, videoFile(org, st), `#${st.n} 「${(st.draft && st.draft.title) || '이야기'}」 영상이에요.${v.aiVoice ? '\n장면과 목소리는 AI로 만들었어요.' : v.scenes && v.scenes.length ? '\n일부 장면은 AI로 만든 재현 장면이에요.' : ''}${v.elder === 'sent' ? '\n유튜브에 올려도 되는지 알려 주세요.' : ''}`, v.elder === 'sent' ? [[B('유튜브에 올려도 돼요', 'yok', st.id)], [B('올리지 말아 주세요', 'yno', st.id)]] : null);
    return r.ok ? null : elderSay(elder, '영상을 보내지 못했어요. 담당자에게 말씀해 주세요.');
  }
  if (act === 'full') return st.draft ? elderSay(elder, `「${st.draft.title}」\n\n${st.draft.script}`, st.status === 'confirm' ? [[B('맞아요', 'ok', st.id)], [B('고칠 게 있어요', 'fix', st.id)]] : null) : null;
  if (act === 'done') {
    if (st.status !== 'photos') return elderGuide(org, elder, st);
    clear(); return finishPhotos(org, elder, st);
  }
  if (act === 'pn' || act === 'po' || act === 'px') {
    if (st.status !== 'people') return elderGuide(org, elder, st);
    clear();
    st.people = act === 'pn' ? 'none' : act === 'po' ? 'ok' : 'no';
    storyAct(org, elder, st, 'consent', { note: { none: '다른 사람 없음', ok: '허락받음', no: '허락 못 받음' }[st.people] });
    storyLog(org, st, elder.name, `사진 속 사람: ${{ none: '없음', ok: '허락받음', no: '허락 못 받음 → 담당자가 가리거나 빼야 함' }[st.people]}`);
    if (st.people === 'no') elderSay(elder, '알려 주셔서 고맙습니다. 그분 얼굴은 영상에서 가리거나 사진을 빼고 만들게요.');
    return startDraft(org, elder, st);
  }
  if (act === 'yok' || act === 'yno') {
    const v = st.video;
    if (!v || v.status !== 'ready' || v.elder !== 'sent') { clear(); return elderSay(elder, v && (v.elder === 'ok' || v.elder === 'no') ? '이미 답해 주셨어요. 고맙습니다.' : '지난 영상이에요.'); }
    clear();
    v.elder = act === 'yok' ? 'ok' : 'no'; v.elderAt = Date.now();
    if (act === 'yok') v.consent = { kind: 'elder', by: elder.name, at: Date.now(), note: '텔레그램 버튼' };
    storyAct(org, elder, st, 'review', { note: act === 'yok' ? '올려도 됨' : '올리지 말 것' });
    storyLog(org, st, elder.name, `영상 v${v.n} 확인: ${act === 'yok' ? '유튜브에 올려도 돼요' : '올리지 말아 주세요'}`); save();
    storyNote(org, `${elder.name} 어르신이 이야기 #${st.n} 영상을 보고 ${act === 'yok' ? '유튜브에 올려도 된다고 하셨어요' : '올리지 말아 달라고 하셨어요. 올리지 않아요'}.`);
    return elderSay(elder, act === 'yok' ? '확인해 주셔서 고맙습니다. 담당자가 유튜브에 올리고 알려 드릴게요.' : '알겠습니다. 올리지 않을게요. 고칠 점이 있으면 담당자에게 말씀해 주세요. 영상을 봐 주신 것도 활동으로 기록돼요.');
  }
  if (act === 'ok' || act === 'fix') {
    if (st.status !== 'confirm') { clear(); return elderSay(elder, '이미 확인한 이야기예요.'); }
    clear();
    if (act === 'fix') { st.status = 'fixing'; elder.cur = st.id; save(); return elderSay(elder, '어느 부분이 틀렸는지 마이크(🎤)로 말씀하시거나 글로 적어 보내 주세요.\n예: "시장 이름은 중앙시장이 아니라 동부시장이에요"'); }
    st.status = 'review'; st.confirmedAt = Date.now(); if (elder.cur === st.id) elder.cur = null;
    storyAct(org, elder, st, 'confirm', { note: `대본 v${st.draft.n}` });
    storyLog(org, st, elder.name, `대본 v${st.draft.n} 확인·승인`);
    save();
    const facts = STORY.newFacts(st), checks = (st.draft.checks || []).length;
    storyNote(org, `${elder.name} 어르신이 이야기 #${st.n} 「${st.draft.title}」 대본을 확인했어요. 담당자 확인을 기다려요.${facts.length ? ` (받아쓰기에 없는 숫자 ${facts.join(', ')} — 확인 필요)` : ''}${checks ? ` (확인할 것 ${checks}개)` : ''}${st.people === 'no' ? ' (사진 속 사람 허락 못 받음)' : ''}`);
    const auto = autoSceneN(org, st), autoN = auto.n;
    if (auto.why) { storyLog(org, st, '이야기 봇', `AI 영상 미리보기 안 만듦: ${auto.why}`); save(); storyNote(org, `${elder.name} 어르신의 이야기 #${st.n}은 AI 영상을 자동으로 만들지 않았어요: ${auto.why}`); }
    if (autoN) {
      st.autoScene = Date.now(); st.autoSceneN = autoN; save();
      await elderSay(elder, '확인해 주셔서 고맙습니다. 이야기에 어울리는 짧은 영상을 AI로 만들고 있어요. ' + `${Math.ceil(autoN / 3) * 2}~${Math.ceil(autoN / 3) * 3}분쯤 걸려요.`);
      AUTO_RUN.set(st.id, autoScene(org, elder, st, autoN, auto.segs).finally(() => AUTO_RUN.delete(st.id))); // 기다리지 않음 — 그동안 다른 메시지도 받아야 함
      return;
    }
    return elderSay(elder, '확인해 주셔서 고맙습니다. 담당자가 살펴본 뒤 영상으로 만들어요.\n\n다음 이야기도 기다릴게요.', [[B('다음 이야기 하기', 'go')]]);
  }
}

// 어르신 등록·모집 링크 — 화면(/api/story…)과 채팅 명령이 같이 씀
function addElder(org, name, memo, by) {
  if (!name) return { error: '어르신 성함을 적어 주세요' };
  if (org.elders.length >= 300) return { error: '어르신은 300분까지 등록할 수 있어요' };
  const e = { id: newId('el'), name, memo, code: elderCode(), tgChatId: null, active: true, createdAt: Date.now(), createdBy: by, qn: 0 };
  org.elders.push(e); save(); emit('story', {}, org.id);
  KB.append(org.id, 'story', { at: Date.now(), op: 'elder', elderId: e.id, name, by });
  return { elder: e };
}
function setElderJoin(org, op, by) {
  org.elderJoin = org.elderJoin || { code: null, on: false };
  if (op === 'new' || (op === 'on' && !org.elderJoin.code)) org.elderJoin.code = 'J' + crypto.randomBytes(5).toString('hex').toUpperCase().slice(0, 9);
  org.elderJoin.on = op !== 'off'; org.elderJoin.at = Date.now(); org.elderJoin.by = by;
  KB.append(org.id, 'story', { at: Date.now(), op: 'join-' + op, by });
  save(); emit('story', {}, org.id);
  return org.elderJoin;
}
// ----- 웹 채팅 명령 (토큰 안 씀) -----
const STORY_USAGE = '채팅에서 쓰는 명령\n/story 등록 김순자 — 어르신 등록 (이름 뒤에 메모를 적어도 돼요)\n/story 목록 — 어르신과 연결 상태\n/story 모집 켜기 · /story 모집 끄기 — 어르신이 직접 등록하는 링크\n/story — 현황';
// 명령이면 /story를 뺀 나머지, 아니면 null. 이야기 봇을 골라 보낼 때는 /story 없이도 됨
function storyCommand(text, toStory) {
  const m = text.match(/^\/story(?:\s+([\s\S]*))?$/i);
  if (m) return (m[1] || '').trim();
  return toStory && /^(어르신\s*)?(등록|목록|모집)(\s|$)/.test(text) ? text : null;
}
function runStoryCommand(org, user, cmd) {
  ensureStory(org);
  const c = cmd.replace(/\s+/g, ' ').trim(), how = code => elderLink(code) ? `${elderLink(code)}` : `연결 코드 ${code} (텔레그램이 꺼져 있어 링크는 없어요)`;
  let m = c.match(/^(?:어르신 ?)?등록(?: (\S+)(?: (.+))?)?$/);
  if (m) {
    const name = str(m[1], 20), memo = str(m[2], 100);
    if (name.length < 2) return '성함을 2자 이상 적어 주세요. 예: /story 등록 김순자';
    const dup = org.elders.find(e => e.name === name && e.active !== false && !e.tgChatId && e.code);
    if (dup) return `${name} 어르신은 이미 등록돼 있고 아직 텔레그램에 연결되지 않았어요. 이 링크를 쓰세요.\n${how(dup.code)}\n\n이름이 같은 다른 분이면 「어르신 이야기」 화면에서 등록해 주세요: ${storyPageUrl()}`;
    const r = addElder(org, name, memo, user.name);
    return r.error || `${name} 어르신을 등록했어요.\n휴대폰 텔레그램에서 이 링크를 열고 「시작」을 누르면 연결돼요.\n${how(r.elder.code)}`;
  }
  if (/^(?:어르신 ?)?목록$/.test(c)) {
    if (!org.elders.length) return '등록된 어르신이 없어요. 예: /story 등록 김순자';
    const list = org.elders.slice(-30).reverse();
    return `어르신 ${org.elders.length}분${org.elders.length > list.length ? ` (최근 ${list.length}분)` : ''}\n` + list.map(e => `· ${e.name} — ${e.active === false ? '쉬는 중' : e.tgChatId ? '텔레그램 연결됨' : '연결 전'}`).join('\n');
  }
  m = c.match(/^(?:어르신 ?)?모집(?: ?링크)?(?: (켜기|끄기))?$/);
  if (m) {
    if (m[1] === '끄기') { setElderJoin(org, 'off', user.name); return '모집 링크를 껐어요. 이제 이 링크로 등록할 수 없어요.'; }
    if (m[1] === '켜기') return `모집 링크를 켰어요. 링크를 열고 「시작」을 누른 뒤 성함만 보내면 등록돼요.\n${how(setElderJoin(org, 'on', user.name).code)}\n\n링크를 가진 사람은 누구나 등록할 수 있으니 다 쓰면 /story 모집 끄기 로 꺼 주세요.`;
    return org.elderJoin && org.elderJoin.on ? `모집 링크가 켜져 있어요.\n${how(org.elderJoin.code)}` : '모집 링크가 꺼져 있어요. /story 모집 켜기 로 켤 수 있어요.';
  }
  if (!c || /현황$/.test(c)) return `${storyStatusText(org)}\n\n${STORY_USAGE}`;
  return /^(도움말|help)$/i.test(c) ? STORY_USAGE : `모르는 명령이에요.\n\n${STORY_USAGE}`;
}

// 봇을 부르면: 현황과 화면 안내만 (토큰 안 씀)
function storyStatusText(org) {
  ensureStory(org);
  const c = s => org.stories.filter(x => x.status === s).length;
  return `어르신 ${org.elders.filter(e => e.active !== false).length}분 등록 (텔레그램 연결 ${org.elders.filter(e => e.tgChatId && e.active !== false).length}분)\n` +
    `담당자 확인 필요 ${c('review')}편 · 받아쓰기 필요 ${c('needText')}편 · 멈춤 ${c('hold')}편 · 어르신과 진행 중 ${org.stories.filter(x => STORY.OPEN.has(x.status)).length}편\n` +
    `어르신 등록·이야기 확인·활동 기록은 「어르신 이야기」 화면에서 해요: ${storyPageUrl()}`;
}
async function storyFromRoom(room, org, bot, text, ctx) {
  const t = storyStatusText(org);
  addMsg(room, { from: bot.id, text: t });
  if (room.tgChatId && ctx.source === 'telegram') tgSend(room.tgChatId, `[${bot.name}]\n${t}`);
}

// ----- 웹 화면 API (/api/story…) -----
function storyView(org, st, full) {
  const v = { id: st.id, n: st.n, elderId: st.elderId, elderName: st.elderName, at: st.at, prompt: st.prompt, status: st.status, statusName: STORY.STATUS_NAME[st.status] || st.status,
    title: st.draft ? st.draft.title : '', photos: st.photos.length, audio: st.audio.length, audioSec: Math.round(st.audio.reduce((s, a) => s + (a.dur || 0), 0)),
    people: st.people, needsHelp: !!st.needsHelp, holdReason: st.holdReason || null, facts: st.draft ? STORY.newFacts(st) : [], checks: st.draft ? st.draft.checks.length : 0, fixes: st.fixes.length, confirmedAt: st.confirmedAt || null, review: st.review || null,
    video: st.video ? { n: st.video.n, status: st.video.status, fmt: st.video.fmt, dur: st.video.dur || null, elder: st.video.elder, consent: !!st.video.consent, up: st.video.up, youtube: st.video.youtube || null, youtubeOld: !!st.video.youtubeOld } : null };
  if (!full) return v;
  const mu = (k, i) => `/api/story/media/${st.id}/${k}/${i}`;
  return { ...v, transcript: st.transcript, typed: st.typed || '', sttError: st.sttError || null, draft: st.draft, fixList: st.fixes,
    audioList: st.audio.map((a, i) => ({ url: mu('v', i), dur: a.dur, text: a.text || '', sttError: a.sttError || null })),
    fixAudioList: (st.fixAudio || []).map((a, i) => ({ url: mu('f', i), dur: a.dur })),
    photoList: st.photos.map((p, i) => ({ url: mu('p', i) })), history: st.history || [],
    videoFull: st.video ? { ...st.video, url: st.video.status === 'ready' ? `/api/story/media/${st.id}/m/0?v=${st.video.n}` : null, log: undefined } : null,
    scenes: (st.scenes || []).map((x, i) => ({ id: x.id, ko: x.ko, en: x.en, status: x.status, error: x.error || null, dur: x.dur || null, by: x.by, at: x.at, url: x.status === 'ready' ? `/api/story/media/${st.id}/s/${i}?t=${x.at}` : null })),
    subsDraft: st.audio.length ? subsDraft(st) : '', videoMeta: st.draft ? (st.video && st.video.meta) || videoMeta(org, st) : null, edited: !!st.transcriptEdited,
    acts: (org.storyActs || []).filter(a => a.storyId === st.id) };
}
async function storyApi(req, res, p, org, user) {
  ensureStory(org);
  if (p.startsWith('/api/story/youtube/')) return youtubeApi(req, res, p, org, user);
  const qs = new URL(req.url, 'http://x').searchParams;
  const month = /^\d{4}-\d{2}$/.test(qs.get('month') || '') ? qs.get('month') : STORY.monthOf(Date.now());
  if (p === '/api/story' && req.method === 'GET') {
    return json(res, 200, {
      me: { name: user.name, owner: isOwner(user) }, org: org.name, wallet: org.wallet, cost: costOf('story'), costQ: costOf('story_q'),
      ready: { telegram: !!tgUsername, stt: STT.ready(), ai: AI_READY, video: VIDEO_READY, scene: SCENES.ready(), sceneMissing: SCENES.missing },
      join: org.elderJoin && org.elderJoin.code ? { on: !!org.elderJoin.on, code: org.elderJoin.code, link: elderLink(org.elderJoin.code), by: org.elderJoin.by, at: org.elderJoin.at } : { on: false }, costScene: costOf('story_scene'), costScenePlan: costOf('story_scene_plan'), roomHasBot: !!storyRoom(org),
      youtube: { ready: YT.ready(), missing: YT.missing, redirect: YT.ready() ? YT.redirect() : null, connected: !!org.youtube, channelTitle: org.youtube ? org.youtube.channelTitle : null, connectedAt: org.youtube ? org.youtube.connectedAt : null, by: org.youtube ? org.youtube.by : null, broken: !!(org.youtube && org.youtube.broken) },
      templates: VIDEO.TEMPLATES, formats: Object.entries(VIDEO.FORMATS).map(([id, f]) => ({ id, name: f.name })), privacy: YT_PRIVACY,
      elders: org.elders.map(e => ({ id: e.id, name: e.name, memo: e.memo || '', active: e.active !== false, linked: !!e.tgChatId, linkedAt: e.linkedAt || null, code: e.tgChatId ? null : e.code, link: e.tgChatId || !e.code ? null : elderLink(e.code), createdAt: e.createdAt, joined: !!e.joined, stories: org.stories.filter(s => s.elderId === e.id).length,
        situation: e.situation || null, questions: e.qset ? { list: e.qset.list, at: e.qset.at, by: e.qset.by, next: e.qset.list.length ? (e.qset.i || 0) % e.qset.list.length : 0, stale: !!(e.situation && e.qset.forAt !== e.situation.at) } : null })),
      stories: org.stories.slice().reverse().slice(0, 300).map(s => storyView(org, s)),
      prompts: org.storyPrompts || [], defaultPrompts: STORY.DEFAULT_PROMPTS, rates: org.storyRates || {}, actTypes: STORY.ACT_TYPES,
      report: STORY.monthReport(org, month), month,
    });
  }
  if (p === '/api/story.csv') {
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${org.name}_어르신활동_${month}.csv`)}` });
    return res.end(STORY.csv(org, month));
  }
  if (p === '/api/story/elders' && req.method === 'POST') {
    const b = await body(req), r = addElder(org, str(b.name, 20), str(b.memo, 100), user.name);
    if (r.error) return BAD(res, r.error);
    const e = r.elder;
    return json(res, 200, { ok: true, id: e.id, code: e.code, link: elderLink(e.code) });
  }
  let m = p.match(/^\/api\/story\/elders\/([a-z0-9]+)$/);
  if (m && req.method === 'POST') {
    const e = org.elders.find(x => x.id === m[1]); if (!e) return BAD(res, '없는 어르신이에요', 404);
    const b = await body(req);
    if (b.op === 'relink') { e.tgChatId = null; e.tgUid = null; e.code = elderCode(); e.cur = null; }
    else if (b.op === 'off') e.active = false;
    else if (b.op === 'on') e.active = true;
    else if (b.op === 'edit') { const n = str(b.name, 20); if (!n) return BAD(res, '성함을 적어 주세요'); e.name = n; e.memo = str(b.memo, 100); }
    else if (b.op === 'situation') { // 지금 상황 → 맞춤 질문 (건강 등 민감한 내용일 수 있어 본인·보호자 동의 확인 필수)
      const t = str(b.text, 1000);
      if (t.length < 4) return BAD(res, '지금 상황을 4자 이상 적어 주세요');
      if (b.consent !== true) return BAD(res, '어르신(또는 보호자)이 이 내용으로 질문을 받는 데 동의했는지 확인해 주세요');
      setSituation(org, e, t, user.name, 'web');
      const r = await genQuestions(org, e, user.name);
      return json(res, 200, { ok: true, generated: !!r.ok, error: r.ok ? null : r.error, questions: r.ok ? r.list : [] });
    }
    else if (b.op === 'regen') {
      if (!e.situation) return BAD(res, '먼저 지금 상황을 적어 주세요');
      const r = await genQuestions(org, e, user.name);
      return r.ok ? json(res, 200, { ok: true, questions: r.list }) : BAD(res, r.error);
    }
    else if (b.op === 'questions') { // 담당자가 질문을 직접 고침 (비우면 맞춤 질문을 쓰지 않음)
      const list = STORY.parsePrompts(b.text);
      e.qset = list.length ? { list, i: 0, at: Date.now(), forAt: e.situation ? e.situation.at : null, by: user.name } : null;
      e.qOff = !list.length;
    }
    else if (b.op === 'clearSituation') { e.situation = null; e.qset = null; e.awaitSit = null; e.sitDraft = null; }
    else return BAD(res, '알 수 없는 요청이에요');
    KB.append(org.id, 'story', { at: Date.now(), op: 'elder-' + b.op, elderId: e.id, by: user.name });
    save(); emit('story', {}, org.id);
    return json(res, 200, { ok: true, code: e.tgChatId ? null : e.code, link: e.tgChatId ? null : elderLink(e.code) });
  }
  if (p === '/api/story/join' && req.method === 'POST') { // 모집 링크 켜기·끄기·새로 만들기
    const b = await body(req);
    if (!['on', 'off', 'new'].includes(b.op)) return BAD(res, '알 수 없는 요청이에요');
    setElderJoin(org, b.op, user.name);
    return json(res, 200, { ok: true, on: org.elderJoin.on, code: org.elderJoin.code, link: elderLink(org.elderJoin.code) });
  }
  if (p === '/api/story/settings' && req.method === 'POST') { // 단가·질문 목록은 기업 대표만
    if (!isOwner(user)) return BAD(res, '활동 단가와 질문 목록은 기업 대표 계정만 정할 수 있어요', 403);
    const b = await body(req);
    if (b.rates !== undefined) { const r = STORY.cleanRates(b.rates); if (r.errors.length) return BAD(res, r.errors.join(' / ')); org.storyRates = r.rates; }
    if (b.prompts !== undefined) org.storyPrompts = STORY.parsePrompts(b.prompts);
    KB.append(org.id, 'story', { at: Date.now(), op: 'settings', by: user.name, rates: org.storyRates, prompts: org.storyPrompts });
    save(); emit('story', {}, org.id);
    return json(res, 200, { ok: true, rates: org.storyRates || {}, prompts: org.storyPrompts || [] });
  }
  m = p.match(/^\/api\/story\/media\/([a-z0-9]+)\/([vpfms])\/(\d+)$/);
  if (m) {
    const st = storyById(org, m[1]); const list = st && (m[2] === 'v' ? st.audio : m[2] === 'p' ? st.photos : m[2] === 'm' ? (st.video && st.video.status === 'ready' ? [st.video] : []) : m[2] === 's' ? (st.scenes || []).map(x => x.status === 'ready' ? x : null) : st.fixAudio || []);
    const it = list && list[+m[3]]; if (!it) return BAD(res, '없는 파일이에요', 404);
    const fp = path.join(MEDIA_DIR, org.id, st.id, path.basename(it.file));
    const ext = path.extname(fp).slice(1).toLowerCase(), type = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', mp4: 'video/mp4' }[ext] || 'audio/ogg';
    const dl = qs.get('dl') ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${org.name}_${st.elderName}_이야기${st.n}_v${st.video ? st.video.n : 1}.mp4`)}` } : {};
    return fs.readFile(fp, (err, data) => { if (err) return BAD(res, '파일이 서버에 없어요', 404); res.writeHead(200, { 'content-type': type, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', ...dl }); res.end(data); });
  }
  m = p.match(/^\/api\/story\/s\/([a-z0-9]+)$/);
  if (m) {
    const st = storyById(org, m[1]); if (!st) return BAD(res, '없는 이야기예요', 404);
    if (req.method === 'GET') return json(res, 200, storyView(org, st, true));
    const b = await body(req), elder = org.elders.find(e => e.id === st.elderId) || { id: st.elderId, name: st.elderName };
    const note = str(b.note, 300);
    if (b.op === 'transcript') { // 담당자가 듣고 글로 옮기거나 고침 → 받아쓰기 필요·멈춤이면 바로 대본 정리 후 어르신께 확인 요청
      const t = str(b.text, 8000); if (t.length < 10) return BAD(res, '말씀을 10자 이상 적어 주세요');
      if (['approved', 'rejected', 'dropped'].includes(st.status)) return BAD(res, '이미 끝난 이야기예요');
      st.transcript = t; st.transcriptEdited = true; storyLog(org, st, user.name, '담당자가 받아쓰기를 적음/고침'); save();
      if (['needText', 'hold'].includes(st.status)) { startDraft(org, elder, st, user.name).catch(e => console.error(e)); return json(res, 200, { ok: true, drafting: true }); }
      emit('story', {}, org.id); return json(res, 200, { ok: true });
    }
    if (b.op === 'redraft') {
      if (!['hold', 'needText', 'review'].includes(st.status)) return BAD(res, '지금은 다시 정리할 수 없어요');
      if (!st.transcript) return BAD(res, '받아쓰기가 없어요. 먼저 말씀을 글로 옮겨 주세요');
      startDraft(org, elder, st, user.name).catch(e => console.error(e));
      return json(res, 200, { ok: true, drafting: true });
    }
    if (b.op === 'approve') {
      if (st.status !== 'review') return BAD(res, '어르신이 확인한 이야기만 넘길 수 있어요');
      st.status = 'approved'; st.review = { by: user.name, at: Date.now(), note };
      storyLog(org, st, user.name, `영상 제작으로 넘김${note ? ': ' + note : ''}`); save(); emit('story', {}, org.id);
      const film = AUTO_SCENE ? startFilm(org, st, user) : {};
      if (elder.tgChatId && elder.active !== false) elderSay(elder, `「${st.draft ? st.draft.title : '이야기'}」 이야기를 담당자가 확인했어요. 영상으로 만들게요. 고맙습니다.${film.ok ? '\n다 만들면 여기로 보내 드릴게요.' : ''}`);
      return json(res, 200, { ok: true, film: !!film.ok, why: film.error || null });
    }
    if (b.op === 'reject') {
      if (['approved', 'rejected', 'dropped'].includes(st.status)) return BAD(res, '이미 끝난 이야기예요');
      if (!note) return BAD(res, '어르신께 전할 이유를 적어 주세요');
      st.status = 'rejected'; st.review = { by: user.name, at: Date.now(), note }; if (elder.cur === st.id) elder.cur = null;
      storyLog(org, st, user.name, `영상으로 만들지 않음: ${note}`); save(); emit('story', {}, org.id);
      if (elder.tgChatId && elder.active !== false) elderSay(elder, `이번 이야기는 영상으로 만들지 않기로 했어요.\n이유: ${note}\n\n들려주신 활동은 그대로 기록돼요. 다음 이야기도 기다릴게요.`, [[B('다음 이야기 하기', 'go')]]);
      return json(res, 200, { ok: true });
    }
    if (b.op === 'delete') { // 이야기와 음성·사진·영상 파일을 지움. 활동 기록(보상 근거)은 남김
      const v = st.video;
      if (st.status === 'drafting' || STT_JOBS.has(st.id)) return BAD(res, '받아쓰기나 대본을 정리하는 중이에요. 끝난 뒤 지워 주세요');
      if (AUTO_RUN.has(st.id) || (st.scenes || []).some(x => x.status === 'generating') || (v && (['queued', 'rendering'].includes(v.status) || v.up === 'uploading'))) return BAD(res, '영상을 만들거나 올리는 중이에요. 끝난 뒤 지워 주세요');
      try { fs.rmSync(storyDir(org, st), { recursive: true, force: true }); } catch (e) { console.error('이야기 파일 삭제 실패', st.id, e.message); return BAD(res, '파일을 지우지 못했어요. 잠시 뒤 다시 해 주세요', 500); }
      if (st.autoScene) { // 지워도 오늘 만든 장면 수는 하루 한도에 그대로 셈
        addSceneUse(org, STORY.dayOf(st.autoScene), st.autoSceneN ?? 1);
      }
      storyLog(org, st, user.name, '이야기 삭제');
      org.stories = org.stories.filter(x => x !== st);
      for (const e of org.elders) if (e.cur === st.id) e.cur = null;
      save(); emit('story', {}, org.id);
      return json(res, 200, { ok: true });
    }
    if (b.op === 'film') {
      if (st.status !== 'approved') return BAD(res, '「영상 제작으로 넘기기」를 한 이야기만 영상으로 만들 수 있어요');
      const f = startFilm(org, st, user);
      return f.ok ? json(res, 200, { ok: true, film: true }) : BAD(res, f.error);
    }
    if (['render', 'sendElder', 'guardian', 'upload'].includes(b.op)) return videoApi(req, res, p, org, user, st, b);
    if (['scenePlan', 'sceneSave', 'sceneDelete', 'sceneGen'].includes(b.op)) return sceneApi(req, res, org, user, st, b);
    return BAD(res, '알 수 없는 요청이에요');
  }
  return BAD(res, '없는 주소예요', 404);
}

// ----- 영상 만들기 · 어르신 영상 확인 · YouTube 올리기 -----
// st.video = { n, status:'queued'|'rendering'|'ready'|'failed', fmt, tpl, photos:[번호], subsText, file, dur, size, at, by, error,
//              elder:null|'sent'|'ok'|'no', elderAt, consent:{kind:'elder'|'guardian', by, at, note},
//              up:null|'uploading'|'done'|'failed', upError, youtube:{id,url,privacy,at,by,title} }
// 영상 파일은 MEDIA_DIR/<기업>/<이야기>/video-<n>.mp4 — 이 서버에서 만들고, 텔레그램(어르신 확인)과 YouTube로만 보냄
let VIDEO_READY = false;
VIDEO.available().then(ok => { VIDEO_READY = ok; if (!ok) console.log('영상 만들기: ffmpeg/ffprobe가 없어 꺼 둡니다 (FFMPEG_PATH·FFPROBE_PATH).'); });
for (const o of S.orgs) for (const st of o.stories || []) if (st.video) { // 서버가 멈추면서 끊긴 작업은 다시 할 수 있게
  if (['queued', 'rendering'].includes(st.video.status)) { st.video.status = 'failed'; st.video.error = '서버가 다시 시작돼 멈췄어요. 다시 만들어 주세요.'; }
  if (st.video.up === 'uploading') { st.video.up = 'failed'; st.video.upError = '서버가 다시 시작돼 멈췄어요. 다시 올려 주세요.'; }
}
for (const o of S.orgs) for (const st of o.stories || []) for (const sc of st.scenes || []) if (sc.status === 'generating') { sc.status = 'failed'; sc.error = '서버가 다시 시작돼 멈췄어요. 다시 만들어 주세요.'; }
const VIDEO_JOBS = [];
let videoBusy = false;
const storyDir = (org, st) => path.join(MEDIA_DIR, org.id, st.id);
const videoFile = (org, st) => st.video && st.video.file ? path.join(storyDir(org, st), path.basename(st.video.file)) : null;
// 자막 초안: 텔레그램이 알려 준 길이로 미리 보여 주고, 영상 만들 때 실제 길이로 다시 맞춤
const subsDraft = st => VIDEO.buildSubs(st, st.audio.map(a => a.dur || 0)).map(x => x.text).join('\n');
function videoMeta(org, st, ai = !!(st.video && st.video.scenes && st.video.scenes.length)) {
  const d = st.draft || { title: '어르신 이야기', summary: [] }, voice = !!(st.video && st.video.aiVoice);
  return {
    title: `${d.title} | ${st.elderName} 어르신 이야기`.slice(0, 100),
    description: [...d.summary.map(x => '· ' + x), '', `들려주신 분: ${st.elderName} 어르신${voice ? '' : ' (본인 목소리)'}`, `기록: ${org.name}`, '', voice ? '이야기는 어르신 본인의 것입니다. 장면과 목소리는 AI로 재현한 것으로, 실제 기록 영상이 아닙니다.' : '목소리와 이야기는 어르신 본인의 것입니다. 받아쓰기·자막·편집에 AI 도구를 썼습니다.', ...(ai && !voice ? ['일부 장면은 AI로 재현한 것으로, 실제 기록 영상이 아닙니다 (화면에 "AI로 재현한 장면" 표시).'] : [])].join('\n'),
    privacy: 'private',
  };
}
function runVideoQueue() {
  if (videoBusy || !VIDEO_JOBS.length) return;
  videoBusy = true;
  const { org, st } = VIDEO_JOBS.shift();
  const v = st.video; v.status = 'rendering'; save(); emit('story', {}, org.id);
  const dir = storyDir(org, st); fs.mkdirSync(dir, { recursive: true });
  const name = `video-${v.n}.mp4`;
  VIDEO.render({
    fmt: v.fmt, tplId: v.tpl, photos: v.photos.map(i => path.join(dir, path.basename(st.photos[i].file))),
    scenes: (v.scenes || []).map(id => (st.scenes || []).find(x => x.id === id)).filter(x => x && x.status === 'ready').map(x => path.join(dir, path.basename(x.file))), audio: st.audio.map(a => path.join(dir, path.basename(a.file))),
    subs: durs => { const base = VIDEO.buildSubs(st, durs); return v.subsText != null ? VIDEO.retime(base, v.subsText, durs.reduce((s, d) => s + d, 0)) : base; },
    title: (st.draft && st.draft.title) || '어르신 이야기', elderName: st.elderName, orgName: org.name, out: path.join(dir, name), workDir: dir,
  }).then(r => {
    if (r.ok) {
      for (const f of fs.readdirSync(dir)) if (/^video-\d+\.mp4$/.test(f) && f !== name) try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} // 예전 영상은 지움
      Object.assign(v, { status: 'ready', file: name, dur: r.dur, size: r.size, readyAt: Date.now(), error: null, aiSeconds: r.aiSeconds || 0 });
      storyLog(org, st, '영상 만들기', `영상 v${v.n} 완성 (${Math.round(r.dur)}초, ${(r.size / 1048576).toFixed(1)}MB)`);
      storyNote(org, `${st.elderName} 어르신의 이야기 #${st.n} 영상 v${v.n}을 만들었어요. 「어르신 이야기」 화면에서 보고 어르신께 확인을 받아 주세요.`);
    } else {
      Object.assign(v, { status: 'failed', error: r.error }); if (r.log) console.error('영상 만들기 실패', st.id, r.log);
      storyLog(org, st, '영상 만들기', `실패: ${r.error}`);
      storyNote(org, `${st.elderName} 어르신의 이야기 #${st.n} 영상을 만들지 못했어요: ${r.error}`);
    }
  }).catch(e => { Object.assign(v, { status: 'failed', error: '영상을 만들지 못했어요.' }); console.error(e); })
    .finally(() => { videoBusy = false; save(); emit('story', {}, org.id); runVideoQueue(); });
}
// 어르신께 완성 영상을 텔레그램으로 보내고, 유튜브에 올려도 되는지 버튼으로 받음 (봇이 보낼 수 있는 파일은 50MB까지)
const TG_VIDEO_MAX = 49 * 1024 * 1024;
async function tgSendVideoFile(chatId, file, caption, buttons) {
  if (!TG_TOKEN) return { error: '텔레그램이 연결되지 않았어요.' };
  try {
    const buf = fs.readFileSync(file);
    if (buf.length > TG_VIDEO_MAX) return { error: '영상이 50MB를 넘어 텔레그램으로 보낼 수 없어요. 어르신께 직접 보여 드린 뒤 「보호자·담당자 확인」으로 진행해 주세요.' };
    const fd = new FormData();
    fd.append('chat_id', String(chatId)); fd.append('caption', caption.slice(0, 1000)); fd.append('supports_streaming', 'true');
    if (buttons) fd.append('reply_markup', JSON.stringify({ inline_keyboard: buttons }));
    fd.append('video', new Blob([buf], { type: 'video/mp4' }), 'story.mp4');
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendVideo`, { method: 'POST', body: fd });
    const j = await r.json();
    return j.ok ? { ok: true } : { error: `텔레그램으로 보내지 못했어요 (${j.description || r.status})` };
  } catch (e) { return { error: '텔레그램으로 보내지 못했어요.' }; }
}
async function videoUpload(org, st, user, meta) {
  const v = st.video;
  v.up = 'uploading'; v.upError = null; save(); emit('story', {}, org.id);
  const r = await YT.upload(org.youtube.refresh, fs.readFileSync(videoFile(org, st)), meta);
  if (!r.ok) {
    v.up = 'failed'; v.upError = r.error; if (r.expired) org.youtube.broken = true;
    storyLog(org, st, user.name, `유튜브 올리기 실패: ${r.error}`); save(); emit('story', {}, org.id);
    return storyNote(org, `${st.elderName} 어르신의 이야기 #${st.n}을 유튜브에 올리지 못했어요: ${r.error}`);
  }
  if (v.youtube) (st.uploads = st.uploads || []).push(v.youtube);
  v.up = 'done'; v.youtube = { id: r.id, url: r.url, privacy: r.privacy, at: Date.now(), by: user.name, title: meta.title, channel: org.youtube.channelTitle };
  KB.append(org.id, 'story', { at: Date.now(), op: 'youtube', storyId: st.id, n: st.n, by: user.name, id: r.id, privacy: r.privacy });
  storyLog(org, st, user.name, `유튜브에 올림 (${YT_PRIVACY[r.privacy] || r.privacy}): ${r.url}`); save(); emit('story', {}, org.id);
  storyNote(org, `${st.elderName} 어르신의 이야기 #${st.n}을 유튜브 「${org.youtube.channelTitle}」에 올렸어요 (${YT_PRIVACY[r.privacy] || r.privacy}): ${r.url}`);
  const elder = org.elders.find(e => e.id === st.elderId);
  if (elder && elder.tgChatId && elder.active !== false) elderSay(elder, r.privacy === 'private'
    ? `「${st.draft ? st.draft.title : '이야기'}」 영상을 유튜브에 올렸어요. 지금은 비공개라 담당자만 볼 수 있어요. 공개되면 다시 알려 드릴게요.`
    : `「${st.draft ? st.draft.title : '이야기'}」 영상이 유튜브에 올라갔어요.\n${r.url}\n들려주셔서 고맙습니다.`);
}
const YT_PRIVACY = require('./youtube').PRIVACY;
if (!S.ytStates) S.ytStates = {}; // OAuth state {token:{orgId,userId,exp}}

async function sendVideoToElder(org, st, by) {
  const v = st.video, elder = org.elders.find(e => e.id === st.elderId);
  if (!elder || !elder.tgChatId || elder.active === false) return { error: '어르신이 텔레그램에 연결돼 있지 않아요. 직접 보여 드린 뒤 「보호자·담당자 확인」으로 진행해 주세요' };
  v.elder = 'sent'; // 보내자마자 버튼을 눌러도 받도록 먼저 표시
  const r = await tgSendVideoFile(elder.tgChatId, videoFile(org, st), `「${(st.draft && st.draft.title) || '이야기'}」 영상이 완성됐어요.\n끝까지 보시고, 유튜브에 올려도 되는지 알려 주세요.\n${v.aiVoice ? '성함과 이야기가' : '목소리와 사진이'} 다른 사람들에게 보일 수 있어요.${v.aiVoice ? '\n\n장면과 목소리는 AI로 만들었어요. 실제 기록 영상이 아니라는 표시가 화면에 나와요.' : v.scenes && v.scenes.length ? `\n\n영상 중 ${v.scenes.length}개 장면은 AI로 만든 재현 장면이에요. 실제 옛날 영상이 아니라는 표시가 화면에 나와요.` : ''}`,
    [[B('유튜브에 올려도 돼요', 'yok', st.id)], [B('올리지 말아 주세요', 'yno', st.id)]]);
  if (!r.ok) { v.elder = null; save(); return r; }
  v.elderAt = v.elderAt || Date.now(); storyLog(org, st, by, `영상 v${v.n}을 어르신께 보내 확인 요청`); save(); emit('story', {}, org.id);
  return { ok: true };
}
async function videoApi(req, res, p, org, user, st, b) {
  const v = st.video;
  if (b.op === 'render') {
    if (!VIDEO_READY) return BAD(res, '서버에 ffmpeg가 없어 영상을 만들 수 없어요');
    if (st.status !== 'approved') return BAD(res, '「영상 제작으로 넘기기」를 한 이야기만 영상으로 만들 수 있어요');
    if (!st.audio.length) return BAD(res, '어르신 음성이 없어 영상을 만들 수 없어요');
    if (v && ['queued', 'rendering'].includes(v.status)) return BAD(res, '영상을 만드는 중이에요');
    if (v && v.up === 'uploading') return BAD(res, '유튜브에 올리는 중이에요');
    const photos = [...new Set((Array.isArray(b.photos) ? b.photos : []).map(Number).filter(i => Number.isInteger(i) && st.photos[i]))].slice(0, STORY.MAX_PHOTOS);
    if (st.people === 'no' && photos.length && b.facesHandled !== true) return BAD(res, '어르신이 사진 속 다른 분의 허락을 못 받았다고 하셨어요. 그 사진을 빼거나, 얼굴을 가린 사진으로 바꾼 뒤 확인에 체크해 주세요');
    const subsText = typeof b.subs === 'string' && b.subs.trim() && b.subs.trim() !== subsDraft(st).trim() ? b.subs.slice(0, 20000) : null;
    const scenes = [...new Set(Array.isArray(b.scenes) ? b.scenes.map(String) : [])].filter(id => (st.scenes || []).some(x => x.id === id && x.status === 'ready')).slice(0, Math.max(SCENE_MAX, (st.scenes || []).length));
    st.video = { n: (v ? v.n : 0) + 1, status: 'queued', fmt: VIDEO.FORMATS[b.fmt] ? b.fmt : 'landscape', tpl: VIDEO.TEMPLATES.some(t => t.id === b.tpl) ? b.tpl : VIDEO.TEMPLATES[0].id, photos, scenes, subsText, at: Date.now(), by: user.name,
      elder: null, consent: null, up: null, youtube: v && v.youtube ? v.youtube : null, meta: v && v.meta ? v.meta : null };
    if (v && v.youtube) st.video.youtubeOld = true; // 다시 만든 영상은 새로 확인받고 새로 올려야 함
    storyLog(org, st, user.name, `영상 v${st.video.n} 만들기 요청 (${VIDEO.FORMATS[st.video.fmt].name}, 사진 ${photos.length}장${scenes.length ? `, AI 재현 장면 ${scenes.length}개` : ''}${subsText != null ? ', 자막 고침' : ''})`);
    VIDEO_JOBS.push({ org, st }); save(); emit('story', {}, org.id); runVideoQueue();
    return json(res, 200, { ok: true, n: st.video.n });
  }
  if (!v || v.status !== 'ready') return BAD(res, '먼저 영상을 만들어 주세요');
  if (b.op === 'sendElder') {
    const r = await sendVideoToElder(org, st, user.name);
    return r.ok ? json(res, 200, { ok: true }) : BAD(res, r.error);
  }
  if (b.op === 'guardian') { // 어르신이 텔레그램을 못 쓸 때: 담당자가 직접 보여 드리고 동의를 받음
    const note = str(b.note, 200);
    if (!note) return BAD(res, '누가 언제 어떻게 동의했는지 적어 주세요 (예: 12/7 방문해 함께 보고 어르신 본인 동의)');
    if (v.elder === 'no') return BAD(res, '어르신이 올리지 말라고 하셨어요. 어르신께 다시 여쭤 텔레그램으로 확인을 받아 주세요');
    v.consent = { kind: 'guardian', by: user.name, at: Date.now(), note };
    storyLog(org, st, user.name, `보호자·담당자 확인으로 공개 동의 기록: ${note}`); save(); emit('story', {}, org.id);
    return json(res, 200, { ok: true });
  }
  if (b.op === 'upload') {
    if (!org.youtube) return BAD(res, '먼저 「설정 → 유튜브 채널 연결」을 해 주세요');
    if (!YT.ready()) return BAD(res, `서버에 유튜브 연결 설정(${YT.missing})이 없어요`);
    if (v.elder === 'no') return BAD(res, '어르신이 올리지 말라고 하셨어요');
    if (v.elder !== 'ok' && !(v.consent && v.consent.kind === 'guardian')) return BAD(res, '어르신의 공개 동의가 없어요. 어르신께 영상을 보내 확인받거나, 직접 보여 드린 뒤 「보호자·담당자 확인」을 기록해 주세요');
    if (v.up === 'uploading') return BAD(res, '올리는 중이에요');
    if (v.up === 'done' && !b.again) return BAD(res, '이 영상은 이미 올렸어요');
    const privacy = YT_PRIVACY[b.privacy] ? b.privacy : 'private';
    if (privacy === 'public' && !isOwner(user)) return BAD(res, '공개로 올리기는 기업 대표 계정만 할 수 있어요. 비공개나 일부 공개로 올린 뒤 대표가 YouTube에서 공개로 바꿔 주세요', 403);
    const def = videoMeta(org, st), title = str(b.title, 100) || def.title;
    const synthetic = !!(v.scenes && v.scenes.length);
    let description = typeof b.description === 'string' ? b.description.slice(0, 5000) : def.description;
    if (synthetic && !/AI로 재현/.test(description)) description = (description + '\n일부 장면은 AI로 재현한 것으로, 실제 기록 영상이 아닙니다.' + (v.aiVoice ? ' 목소리도 AI로 만들었습니다.' : '')).slice(0, 5000); // 담당자가 지워도 다시 붙임
    const meta = { title, description, privacy, tags: ['어르신 이야기', st.elderName, org.name].filter(Boolean), madeForKids: false, synthetic };
    v.meta = { title: meta.title, description: meta.description, privacy };
    videoUpload(org, st, user, meta).catch(e => { console.error(e); v.up = 'failed'; v.upError = '올리지 못했어요.'; save(); });
    return json(res, 200, { ok: true, uploading: true });
  }
  return BAD(res, '알 수 없는 요청이에요');
}

// ----- AI 재현 장면 -----
// st.scenes = [{ id, ko, en, status:'draft'|'generating'|'ready'|'failed', file, dur, at, by, error, blocked }]
// 장면 기획(AI 제안) → 담당자가 읽고 고침 → 장면마다 담당자가 [만들기] (비용이 크므로 자동으로 만들지 않음)
const SCENE_MAX = 4;
async function sceneApi(req, res, org, user, st, b) {
  if (st.status !== 'approved') return BAD(res, '「영상 제작으로 넘기기」를 한 이야기에서만 AI 장면을 만들 수 있어요');
  st.scenes = st.scenes || [];
  const room = storyRoom(org), ctx = { orgId: org.id, roomId: room ? room.id : null, roomName: room ? room.name : '어르신 이야기', botId: 'story', member: { k: 'u:' + user.id, kind: 'web', name: user.name } };
  if (b.op === 'scenePlan') {
    if (!AI_READY) return BAD(res, '서버에 AI 연결이 설정되지 않았어요');
    if (!st.draft) return BAD(res, '대본이 없어요');
    const r = await planScenes(org, st, ctx, user.name);
    if (r.error) return BAD(res, r.error);
    return json(res, 200, { ok: true, scenes: st.scenes.length });
  }
  if (b.op === 'sceneSave') { // 새로 추가하거나 고침 (영어 설명을 바꾸면 다시 만들어야 함)
    const x = SCENE.cleanScene(b); if (!x) return BAD(res, '장면 설명(한국어)과 AI에게 보낼 설명(영어, 10자 이상)을 적어 주세요');
    let sc = b.id && st.scenes.find(y => y.id === b.id);
    if (sc && sc.status === 'generating') return BAD(res, '만드는 중이에요');
    if (!sc) { if (st.scenes.length >= SCENE_MAX) return BAD(res, `장면은 ${SCENE_MAX}개까지예요`); sc = { id: newId('sc'), status: 'draft' }; st.scenes.push(sc); }
    if (sc.en !== x.en && sc.status === 'ready') { sc.status = 'draft'; sc.file = null; }
    Object.assign(sc, { ko: x.ko, en: x.en, at: Date.now(), by: user.name, error: null });
    save(); emit('story', {}, org.id);
    return json(res, 200, { ok: true, id: sc.id });
  }
  const sc = st.scenes.find(y => y.id === b.id);
  if (!sc) return BAD(res, '없는 장면이에요', 404);
  if (b.op === 'sceneDelete') {
    if (sc.status === 'generating') return BAD(res, '만드는 중이에요');
    st.scenes = st.scenes.filter(y => y !== sc);
    if (sc.file) try { fs.unlinkSync(path.join(storyDir(org, st), path.basename(sc.file))); } catch (_) {}
    save(); emit('story', {}, org.id); return json(res, 200, { ok: true });
  }
  if (b.op === 'sceneGen') {
    if (!SCENES.ready()) return BAD(res, `서버에 AI 장면 설정(${SCENES.missing})이 없어요`);
    if (sc.status === 'generating') return BAD(res, '만드는 중이에요');
    if (org.stories.reduce((n, s2) => n + (s2.scenes || []).filter(y => y.status === 'generating').length, 0) >= 2) return BAD(res, '한 번에 두 장면까지 만들 수 있어요. 끝난 뒤 다시 눌러 주세요');
    const g = startScene(org, st, sc, b.fmt === 'shorts' && !sc.film ? '9:16' : '16:9', ctx, user.name, sc.film && !st.audio.length ? sc.say : '');
    if (g.error) return BAD(res, g.error);
    return json(res, 200, { ok: true, generating: true });
  }
  return BAD(res, '알 수 없는 요청이에요');
}
// segs: 이야기 길이만큼 만들 때 장면별 문장 (문장마다 장면 하나)
async function planScenes(org, st, ctx, by, segs = null) {
  const want = segs ? segs.length : 0;
  st.scenes = st.scenes || [];
  const r = await ACT.run(ctx, async () => {
    const cost = costOf('story_scene_plan');
    if (!reserveTokens(org, cost)) return { error: `토큰 잔액이 부족해요 (필요 ${cost}, 잔액 ${org.wallet})` };
    const out = await callClaude(SCENE.planRole(want), SCENE.planInput(st, segs), Math.max(1500, 500 + want * 400));
    const list = !out.error && SCENE.parsePlan(out.text, want || 4);
    if (!list || (want && list.length !== want)) { refundTokens(org, cost); return { error: out.error || '장면을 제안하지 못했어요' }; }
    chargeRecord(org, cost, { botId: 'story_scene_plan', botName: '어르신 이야기 봇 AI 장면 제안', roomId: ctx.roomId, roomName: ctx.roomName });
    return { list };
  });
  if (r.error) return r;
  st.scenes = st.scenes.filter(x => x.status !== 'draft'); // 아직 안 만든 제안은 새 제안으로 바꿈
  if (want) r.list.forEach((x, i) => { x.say = segs[i]; });
  for (const x of r.list) if (want || st.scenes.length < SCENE_MAX) st.scenes.push({ id: newId('sc'), ko: x.ko, en: x.en, say: x.say || '', ...(want ? { film: true } : {}), status: 'draft', at: Date.now(), by: 'AI 제안' });
  storyLog(org, st, by, `AI 재현 장면 제안 ${r.list.length}개`); save(); emit('story', {}, org.id);
  return r;
}
// 장면 하나 만들기 시작 → { error } 또는 { done: 끝나면 풀리는 Promise } (결과는 sc.status)
// say: AI 내레이션 (자동 미리보기에서만. 담당자가 만드는 영상은 장면 소리를 쓰지 않음)
function startScene(org, st, sc, aspect, ctx, by, say = '') {
    const cost = costOf('story_scene');
    if (!reserveTokens(org, cost)) return { error: `AI 장면 1개에 ${cost}토큰이 들어요. 잔액(${org.wallet}토큰)이 부족해요` };
    sc.status = 'generating'; sc.error = null; sc.blocked = false; sc.refused = false; save(); emit('story', {}, org.id);
    const en = sc.en;
    const done = ACT.run(ctx, () => SCENES.generate(en, aspect, say)).then(async r => {
      if (!st.scenes.includes(sc)) return refundTokens(org, cost);
      if (!r.buf) { refundTokens(org, cost); Object.assign(sc, { status: 'failed', error: r.error, blocked: !!r.blocked, refused: !!r.refused }); storyLog(org, st, by, `AI 장면 실패: ${r.error}`); return; }
      const dir = storyDir(org, st); fs.mkdirSync(dir, { recursive: true });
      const name = `scene-${sc.id}-${Date.now().toString(36)}.mp4`, fp = path.join(dir, name);
      fs.writeFileSync(fp, r.buf);
      const dur = VIDEO_READY ? await VIDEO.probe(fp) : 6;
      if (!dur) { try { fs.unlinkSync(fp); } catch (_) {} refundTokens(org, cost); Object.assign(sc, { status: 'failed', error: '받은 장면 파일이 영상이 아니에요' }); return; }
      if (sc.file) try { fs.unlinkSync(path.join(dir, path.basename(sc.file))); } catch (_) {}
      chargeRecord(org, cost, { botId: 'story_scene', botName: '어르신 이야기 봇 AI 장면 만들기', roomId: ctx.roomId, roomName: ctx.roomName });
      Object.assign(sc, { status: 'ready', file: name, dur: Math.round(dur * 10) / 10, at: Date.now(), aspect });
      storyLog(org, st, by, `AI 재현 장면 완성: ${sc.ko} (${Math.round(dur)}초)`);
    }).catch(e => { console.error(e); refundTokens(org, cost); Object.assign(sc, { status: 'failed', error: 'AI 장면을 만들지 못했어요' }); })
      .finally(() => { save(); emit('story', {}, org.id); });
    return { done };
}

// ----- 어르신이 [맞아요]를 누르면 AI 영상 미리보기 (STORY_AUTO_SCENE=auto 또는 1~3일 때만) -----
// STORY_AUTO_SCENE = auto(이야기 길이만큼 — 대본 전체를 순서대로) 또는 이야기 1편의 장면 수(1~3). 장면을 이어 제목·자막을 넣고 어르신 1:1로만 보냄 (ffmpeg가 없으면 장면 1개 그대로)
// 이야기는 '담당자 확인 필요' 그대로 — 유튜브는 담당자 확인과 어르신 공개 동의가 따로 필요
// 영상 생성은 실제 요금이 들어 하루 장면 수를 제한 (STORY_AUTO_SCENE_DAILY, 기본 10 · 서버 전체)
const AUTO_LEN = /^auto$/i.test((process.env.STORY_AUTO_SCENE || '').trim());
const AUTO_SCENE = AUTO_LEN ? 1 : Math.max(0, Math.min(3, Math.floor(+process.env.STORY_AUTO_SCENE || 0))), AUTO_SCENE_DAILY = Math.max(0, process.env.STORY_AUTO_SCENE_DAILY ? +process.env.STORY_AUTO_SCENE_DAILY || 0 : 10);
// 하루 장면 수: [맞아요] 미리보기는 이야기(st.autoScene)에, 담당자가 만든 영상과 지운 이야기의 몫은 org.autoSceneGone에 셈
function addSceneUse(org, day, n) {
  const g = org.autoSceneGone;
  if (!g || g.day < day) org.autoSceneGone = { day, n: Math.max(0, n) }; else if (g.day === day) g.n = Math.max(0, g.n + n);
}
function scenesLeft() {
  const day = STORY.dayOf(Date.now());
  return Math.max(0, AUTO_SCENE_DAILY - S.orgs.reduce((n, o) => n + (o.autoSceneGone && o.autoSceneGone.day === day ? o.autoSceneGone.n : 0) + (o.stories || []).reduce((m, x) => m + (x.autoScene && STORY.dayOf(x.autoScene) === day ? x.autoSceneN ?? 1 : 0), 0), 0));
}
const storySegs = st => SCENE.segments(st.draft.script, st.audio.length ? st.audio.reduce((n, a) => n + (a.dur || 0), 0) || 1 : 0);
// 장면 n개(+ 기획)를 만들 수 없으면 그 이유
function sceneShort(org, n, plan) {
  const left = scenesLeft(), need = (plan ? costOf('story_scene_plan') : 0) + n * costOf('story_scene');
  if (n > left) return `장면 ${n}개가 필요한데 오늘 남은 장면은 ${left}개예요 (하루 ${AUTO_SCENE_DAILY}개)`;
  ensureFunds(org, need);
  return org.wallet < need ? `장면 ${n}개에 ${need}토큰이 필요한데 잔액이 ${org.wallet}토큰이에요` : '';
}
// 지금 만들 장면 수 { n, segs, why } (n이 0이면 자동으로 만들지 않음)
// auto: 하루 한도나 토큰이 모자라면 이야기를 자르지 않고 아예 만들지 않음 (why = 담당자에게 알릴 이유)
function autoSceneN(org, st) {
  if (!AUTO_SCENE || !AI_READY || !SCENES.ready() || st.autoScene) return { n: 0 }; // 이야기 1편에 한 번만
  if (!AUTO_LEN || !VIDEO_READY) return { n: Math.min(VIDEO_READY ? AUTO_SCENE : 1, scenesLeft()) };
  const segs = storySegs(st), n = segs.length;
  if (!n) return { n: 0, why: '영상에 넣을 문장이 없어요' };
  const why = sceneShort(org, n, true);
  return why ? { n: 0, why } : { n, segs };
}
// 장면 여러 개 만들기. 많아도 한 번에 3개씩만
async function genScenes(org, st, list, ctx, by, sayOf) {
  const jobs = [], todo = [...list];
  await Promise.all([0, 1, 2].map(async () => { while (todo.length) { const sc = todo.shift(), g = startScene(org, st, sc, '16:9', ctx, by, sayOf(sc)); jobs.push(g); await g.done; } }));
  return jobs;
}

// ----- 「영상 제작으로 넘기기」 → 이야기 전체를 영상으로 만들어 화면에 두고 어르신께 텔레그램으로 보냄 -----
// 이미 만든 장면(문장이 같고 film 표시가 있는 것)은 다시 쓰고, 없거나 실패한 장면만 만듦
function filmPlan(org, st) {
  if (!VIDEO_READY) return { error: '서버에 ffmpeg가 없어 영상을 만들 수 없어요' };
  if (!AI_READY || !SCENES.ready()) return { error: `서버에 AI 장면 설정(${SCENES.missing || 'AI 연결'})이 없어 영상을 만들 수 없어요` };
  if (!st.draft) return { error: '대본이 없어요' };
  let segs = storySegs(st); if (AUTO_SCENE && !AUTO_LEN) segs = segs.slice(0, AUTO_SCENE);
  if (!segs.length) return { error: '영상에 넣을 문장이 없어요' };
  const taken = new Set(), have = segs.map(s => { const x = (st.scenes || []).filter(y => y.film && y.say === s && !taken.has(y)).sort((a, b) => (b.status === 'ready') - (a.status === 'ready'))[0]; if (x) taken.add(x); return x; });
  const plan = have.some(x => !x), make = plan ? segs.length : have.filter(x => x.status !== 'ready').length;
  const why = make ? sceneShort(org, make, plan) : '';
  return why ? { error: why } : { segs, list: plan ? null : have, make };
}
function startFilm(org, st, user) {
  const v = st.video;
  if (v && ['queued', 'rendering'].includes(v.status)) return { error: '영상을 만드는 중이에요' };
  if (v && v.up === 'uploading') return { error: '유튜브에 올리는 중이에요' };
  const waiting = AUTO_RUN.get(st.id); // [맞아요] 미리보기를 만드는 중이면 끝난 뒤 그 장면을 씀
  if (!waiting) {
    if ((st.scenes || []).some(x => x.status === 'generating')) return { error: '장면을 만드는 중이에요. 끝난 뒤 다시 눌러 주세요' };
    const p = filmPlan(org, st);
    if (p.error) { storyLog(org, st, user.name, `영상을 만들지 않음: ${p.error}`); save(); return p; }
  }
  st.video = { n: (v ? v.n : 0) + 1, status: 'rendering', fmt: 'landscape', tpl: VIDEO.TEMPLATES[0].id, photos: st.audio.length && st.people !== 'no' ? st.photos.map((_, i) => i) : [], scenes: [], subsText: null, at: Date.now(), by: user.name,
    aiVoice: !st.audio.length, elder: null, consent: null, up: null, youtube: v && v.youtube ? v.youtube : null, meta: null };
  if (v && v.youtube) st.video.youtubeOld = true;
  storyLog(org, st, user.name, `영상 v${st.video.n} 만들기 시작`); save(); emit('story', {}, org.id);
  runFilm(org, st, st.video, user, waiting).catch(e => { console.error(e); filmFail(org, st, st.video, '영상을 만들지 못했어요.'); });
  return { ok: true };
}
function filmFail(org, st, v, why) {
  Object.assign(v, { status: 'failed', error: why });
  storyLog(org, st, '영상 만들기', `실패: ${why}`); save(); emit('story', {}, org.id);
  storyNote(org, `${st.elderName} 어르신의 이야기 #${st.n} 영상을 만들지 못했어요: ${why}`);
}
async function runFilm(org, st, v, user, waiting) {
  if (waiting) await waiting;
  const room = storyRoom(org), ctx = { orgId: org.id, roomId: room ? room.id : null, roomName: room ? room.name : '어르신 이야기', botId: 'story', member: { k: 'u:' + user.id, kind: 'web', name: user.name } };
  const p = filmPlan(org, st);
  if (p.error) return filmFail(org, st, v, p.error);
  if (p.make) { addSceneUse(org, STORY.dayOf(Date.now()), p.make); save(); }
  let list = p.list;
  if (!list) {
    const r = await planScenes(org, st, ctx, user.name, p.segs);
    if (r.error) { addSceneUse(org, STORY.dayOf(Date.now()), -p.make); return filmFail(org, st, v, r.error); } // 장면은 하나도 안 만듦
    list = st.scenes.filter(x => x.status === 'draft' && x.film);
  }
  const jobs = await genScenes(org, st, list.filter(x => x.status !== 'ready'), ctx, user.name, sc => st.audio.length ? '' : sc.say);
  addSceneUse(org, STORY.dayOf(Date.now()), -list.filter(x => x.status === 'failed' && x.refused).length); save(); // 서버가 받지 않은 장면은 하루 장면 수에서 뺌
  const ready = list.filter(x => x.status === 'ready'), miss = list.length - ready.length;
  if (!ready.length) return filmFail(org, st, v, (jobs.find(g => g.error) || {}).error || list[0].error || 'AI 장면을 만들지 못했어요');
  const dir = storyDir(org, st), name = `video-${v.n}.mp4`, file = x => path.join(dir, path.basename(x.file));
  const base = { fmt: v.fmt, tplId: v.tpl, title: st.draft.title, elderName: st.elderName, orgName: org.name, out: path.join(dir, name), workDir: dir };
  const r = st.audio.length
    ? await VIDEO.render({ ...base, photos: v.photos.map(i => path.join(dir, path.basename(st.photos[i].file))), scenes: ready.map(file), audio: st.audio.map(a => path.join(dir, path.basename(a.file))), subs: durs => VIDEO.buildSubs(st, durs) })
    : await VIDEO.renderClips({ ...base, clips: ready.map(x => ({ path: file(x), sub: x.say })) });
  if (!r.ok) { if (r.log) console.error('영상 만들기 실패', st.id, r.log); return filmFail(org, st, v, r.error); }
  for (const f of fs.readdirSync(dir)) if (/^video-\d+\.mp4$/.test(f) && f !== name) try { fs.unlinkSync(path.join(dir, f)); } catch (_) {}
  Object.assign(v, { status: 'ready', file: name, dur: r.dur, size: r.size, readyAt: Date.now(), error: null, scenes: ready.map(x => x.id), aiSeconds: r.aiSeconds || Math.round((r.dur - VIDEO.INTRO - VIDEO.OUTRO) * 10) / 10 });
  storyLog(org, st, '영상 만들기', `영상 v${v.n} 완성 (장면 ${ready.length}개, ${Math.round(r.dur)}초)`); save(); emit('story', {}, org.id);
  const sent = await sendVideoToElder(org, st, user.name);
  storyNote(org, `${st.elderName} 어르신의 이야기 #${st.n} 영상 v${v.n}을 만들${sent.ok ? '어 어르신께 텔레그램으로 보냈어요' : `었지만 어르신께 보내지 못했어요: ${sent.error}`}.${miss ? ` (장면 ${list.length}개 중 ${miss}개는 만들지 못해 빠졌어요. 「다시 만들기」를 누르면 빠진 장면만 만들어요)` : ''}`);
}
async function autoScene(org, elder, st, count, segs = null) {
  const room = storyRoom(org), ctx = { orgId: org.id, roomId: room ? room.id : null, roomName: room ? room.name : '어르신 1:1', botId: 'story', member: { k: 'e:' + elder.id, kind: 'elder', name: elder.name } };
  const fail = e => {
    storyLog(org, st, '이야기 봇', `AI 영상 미리보기 실패: ${e}`); save();
    storyNote(org, `${elder.name} 어르신의 이야기 #${st.n} AI 영상 미리보기를 만들지 못했어요: ${e}`);
    return elderSay(elder, '영상을 만들지 못했어요. 이야기는 잘 저장돼 있으니 담당자가 살펴볼게요.');
  };
  try {
    const p = await planScenes(org, st, ctx, '이야기 봇', segs);
    if (p.error) return fail(p.error);
    const list = st.scenes.filter(x => x.status === 'draft').slice(0, count), used = [];
    if (!list.length) return fail('만들 장면이 없어요');
    // 글로 보낸 이야기만 AI 내레이션. 음성이 있으면 어르신 목소리를 그대로 씀
    const says = new Map(list.map(sc => { const t = st.audio.length ? '' : segs ? sc.say : SCENE.narration(sc.say, st.draft.script, used); if (t) used.push(t); return [sc, t]; }));
    const jobs = await genScenes(org, st, list, ctx, '이야기 봇', sc => says.get(sc));
    st.autoSceneN = Math.max(0, st.autoSceneN - list.filter(x => x.refused).length); save(); // 서버가 받지 않은 장면은 하루 장면 수에서 뺌
    const ready = list.filter(sc => sc.status === 'ready');
    if (!ready.length) return fail((jobs.find(g => g.error) || {}).error || list[0].error || '알 수 없는 오류');
    const dir = storyDir(org, st), file = sc => path.join(dir, path.basename(sc.file));
    let out = file(ready[0]), say = says.get(ready[0]);
    if (VIDEO_READY) {
      const base = { fmt: 'landscape', title: st.draft.title, elderName: st.elderName, orgName: org.name, out: path.join(dir, 'preview.mp4'), workDir: dir };
      // 허락받지 못한 분이 있는 사진은 넣지 않음
      const v = st.audio.length
        ? await VIDEO.render({ ...base, photos: st.people === 'no' ? [] : st.photos.map(x => path.join(dir, path.basename(x.file))), scenes: ready.map(file), audio: st.audio.map(a => path.join(dir, path.basename(a.file))), subs: durs => VIDEO.buildSubs(st, durs) })
        : await VIDEO.renderClips({ ...base, clips: ready.map(sc => ({ path: file(sc), sub: says.get(sc) })) });
      if (!v.ok) { if (v.log) console.error('AI 영상 잇기 실패', st.id, v.log); return fail(v.error); }
      out = base.out; say = ready.some(sc => says.get(sc));
      storyLog(org, st, '이야기 봇', `AI 영상 미리보기 완성 (장면 ${ready.length}개, ${Math.round(v.dur)}초)`);
    }
    const r = await tgSendVideoFile(elder.tgChatId, out, `「${st.draft.title}」 영상 미리보기예요.\n\nAI로 재현한 장면이에요. 실제 기록 영상이 아니에요.${say ? '\n목소리도 AI가 만든 목소리예요.' : ''}\n아직 다른 곳에는 올리지 않았어요.`);
    if (!r.ok) return fail(r.error);
    storyLog(org, st, '이야기 봇', 'AI 영상 미리보기를 어르신께 보냄'); save();
    storyNote(org, `${elder.name} 어르신의 이야기 #${st.n} AI 영상 미리보기를 어르신께 보냈어요.${ready.length < list.length ? ` (장면 ${list.length}개 중 ${list.length - ready.length}개는 만들지 못해 빠졌어요)` : ''} 「어르신 이야기」 화면에서 이야기를 확인해 주세요.`);
  } catch (e) { console.error(e); return fail('알 수 없는 오류'); }
}

async function youtubeApi(req, res, p, org, user) {
  const back = (q) => { res.writeHead(302, { location: '/story?' + new URLSearchParams(q) + '#settings' }); res.end(); };
  if (p === '/api/story/youtube/connect') {
    if (!isOwner(user)) return back({ yt: 'err', msg: '유튜브 채널 연결은 기업 대표 계정만 할 수 있어요' });
    if (!YT.ready()) return back({ yt: 'err', msg: `서버에 유튜브 연결 설정(${YT.missing})이 없어요. 운영 기관에 문의해 주세요` });
    const state = crypto.randomBytes(16).toString('hex');
    for (const k in S.ytStates) if (S.ytStates[k].exp < Date.now()) delete S.ytStates[k];
    S.ytStates[state] = { orgId: org.id, userId: user.id, exp: Date.now() + 15 * 6e4 }; save();
    res.writeHead(302, { location: YT.authUrl(state) }); return res.end();
  }
  if (p === '/api/story/youtube/callback') {
    const qs = new URL(req.url, 'http://x').searchParams, s = S.ytStates[qs.get('state') || ''];
    delete S.ytStates[qs.get('state') || '']; save();
    if (!s || s.exp < Date.now() || s.orgId !== org.id || s.userId !== user.id) return back({ yt: 'err', msg: '연결 요청이 만료됐어요. 다시 눌러 주세요' });
    if (qs.get('error')) return back({ yt: 'err', msg: 'Google에서 연결을 취소했어요' });
    const r = await YT.exchange(qs.get('code') || '');
    if (r.error) return back({ yt: 'err', msg: r.error });
    if (org.youtube && org.youtube.refresh !== r.refresh) YT.revoke(org.youtube.refresh);
    org.youtube = { refresh: r.refresh, channelId: r.channelId, channelTitle: r.channelTitle, connectedAt: Date.now(), by: user.name };
    KB.append(org.id, 'story', { at: Date.now(), op: 'youtube-connect', by: user.name, channelId: r.channelId, channelTitle: r.channelTitle });
    save(); emit('story', {}, org.id);
    return back({ yt: 'ok' });
  }
  if (p === '/api/story/youtube/disconnect' && req.method === 'POST') {
    if (!isOwner(user)) return BAD(res, '유튜브 채널 연결은 기업 대표 계정만 바꿀 수 있어요', 403);
    if (org.youtube) { YT.revoke(org.youtube.refresh); KB.append(org.id, 'story', { at: Date.now(), op: 'youtube-disconnect', by: user.name }); }
    org.youtube = null; save(); emit('story', {}, org.id);
    return json(res, 200, { ok: true });
  }
  return BAD(res, '없는 주소예요', 404);
}

// ---------- 토큰 API (블록체인과 같은 인터페이스) ----------
// 충전(mint)·환전(burn)은 모두 이 원장 어댑터를 거침. 지금은 내부 장부(InternalAdapter), 나중에 실제 블록체인 어댑터로 교체.
if (!S.apiClients) S.apiClients = [];  // [{id,name,keyId,secret,scopes,mintLimit,createdAt,revokedAt,lastUsedAt}]
if (!S.handoffs) S.handoffs = {};      // 웹앱 → 충전 페이지 일회용 코드 {code:{orgId,by,exp}}
if ((process.env.CHAIN_ADAPTER || 'internal') !== 'internal') new CHAIN.ChainAdapterNotReady(process.env.CHAIN_ADAPTER);
if (!S.platform) S.platform = { wallet: 0, exchangeable: 0 }; // 운영 기관 지갑 (봇 사용료·운영 기관 몫이 모임)
const acctOf = id => id === 'platform' ? { kind: 'platform', o: S.platform } : String(id).startsWith('exp:') ? { kind: 'expert', o: expertById(id.slice(4)) } : { kind: 'org', o: orgById(id) };
const ledger = new CHAIN.InternalAdapter({
  S, save, blockMs: +process.env.CHAIN_BLOCK_MS || 1000,
  accounts: {
    ids: () => [...S.orgs.map(o => o.id), ...S.experts.map(e => 'exp:' + e.id), 'platform'],
    wallet: id => { const a = acctOf(id); return !a.o ? 0 : a.kind === 'expert' ? a.o.balance || 0 : a.o.wallet || 0; },
    add: (id, d) => { const a = acctOf(id); if (!a.o) throw new Error('없는 계정 ' + id); if (a.kind === 'expert') a.o.balance = (a.o.balance || 0) + d; else a.o.wallet = (a.o.wallet || 0) + d; },
    // 환전할 수 있는 토큰: 기업은 다른 기업에게서 번 토큰, 운영 기관은 운영 기관 몫(수수료)과 봇 사용료(무제한 토큰으로 쓴 것 제외). 전문가는 지금은 관리자 정산으로만
    exchangeable: id => { const a = acctOf(id); if (!a.o || a.kind === 'expert') return 0; return Math.max(0, Math.min(a.o.exchangeable || 0, a.o.wallet)); },
    credit: (id, n, t) => {
      const a = acctOf(id), o = a.o; o.wallet += n;
      // 환전 반려로 돌려받는 토큰은 다시 환전할 수 있게 (같은 키가 소각한 그 신청일 때만)
      const back = /^refund-/.test(t.ref) && S.chain.txs.some(x => x.type === 'burn' && x.status === 'confirmed' && x.clientId === t.clientId && x.address === t.address && x.ref === t.ref.slice(7) && x.amount === n);
      if (back) o.exchangeable = (o.exchangeable || 0) + n;
      if (a.kind === 'org') record(o, { type: 'chain_mint', amount: n, txHash: t.hash, ref: t.ref, memo: t.memo, refund: back || undefined });
      else S.ledger.push({ id: newId('t'), at: Date.now(), orgName: '운영 기관', type: 'chain_mint', amount: n, txHash: t.hash, ref: t.ref, memo: t.memo, platform: true });
    },
    debit: (id, n, t) => {
      const a = acctOf(id), o = a.o; if (!o || a.kind === 'expert' || o.wallet < n || (o.exchangeable || 0) < n) return false;
      o.wallet -= n; o.exchangeable -= n;
      if (a.kind === 'org') record(o, { type: 'chain_burn', amount: n, txHash: t.hash, ref: t.ref, memo: t.memo });
      else S.ledger.push({ id: newId('t'), at: Date.now(), orgName: '운영 기관', type: 'chain_burn', amount: n, txHash: t.hash, ref: t.ref, memo: t.memo, platform: true });
      return true;
    }
  },
  onConfirm: (t, id) => {
    if (id === 'platform') return;
    notifyOrg(id, t.type === 'mint' ? `토큰 ${t.amount}개 충전이 확정됐어요 (거래 ${t.hash.slice(0, 12)}…, 블록 ${t.blockNumber}).` : `토큰 ${t.amount}개 환전이 확정됐어요 (거래 ${t.hash.slice(0, 12)}…). 송금은 충전·환전 페이지에서 처리돼요.`);
    emit('room', {}, id);
  }
});
// 운영 기관 지갑에서 내보낼 때 모자라면 운영 기관이 새로 발행해 채움 (환불·대신 부담 등)
const acctLabel = addr => { const id = ledger.accountOf(addr); if (!id) return ''; const a = acctOf(id); return !a.o ? '' : a.kind === 'platform' ? '운영 기관' : a.kind === 'expert' ? `전문가 ${a.o.name}` : a.o.name; };
function fromPlatform(toId, n, kind, memo) {
  if (!(n > 0)) return;
  const lack = n - S.platform.wallet; if (lack > 0) ledger.mintNow('platform', lack, 'treasury', '운영 기관 부족분 발행');
  ledger.transfer('platform', toId, n, kind, memo);
}
const nonces = new Map(); // 서명 재사용(재전송 공격) 막기: 5분 안에 같은 nonce 거절
setInterval(() => { const t = Date.now() - 6 * 6e4; for (const [k, v] of nonces) if (v < t) nonces.delete(k); }, 6e4).unref();
const rawBody = req => new Promise(ok => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e5) req.destroy(); }); req.on('end', () => ok(d)); });
function chainAuth(req, path, raw) {
  const h = req.headers, c = S.apiClients.find(x => x.keyId === h['x-hb-key'] && !x.revokedAt);
  if (!c) return { code: 401, error: 'API 키가 없거나 폐기됐어요' };
  const ts = +h['x-hb-timestamp'], nonce = String(h['x-hb-nonce'] || '');
  if (!ts || Math.abs(Date.now() - ts) > 5 * 6e4) return { code: 401, error: '요청 시각이 5분 넘게 차이 나요 (서버 시계 확인)' };
  if (!/^[0-9a-zA-Z]{16,64}$/.test(nonce)) return { code: 401, error: 'nonce가 필요해요' };
  const want = CHAIN.sign(c.secret, req.method, path, String(ts), nonce, raw), got = String(h['x-hb-signature'] || '');
  if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) return { code: 401, error: '서명이 맞지 않아요' };
  if (nonces.has(c.keyId + ':' + nonce)) return { code: 401, error: '이미 쓴 nonce예요 (같은 요청을 다시 보냈어요)' };
  nonces.set(c.keyId + ':' + nonce, Date.now()); c.lastUsedAt = Date.now();
  return { client: c };
}
async function chainApi(req, res, p) {
  const raw = req.method === 'POST' ? await rawBody(req) : '';
  const a = chainAuth(req, p, raw); if (a.error) return json(res, a.code, { error: a.error });
  const c = a.client, need = s => c.scopes.includes(s);
  let b = {}; if (raw) { try { b = JSON.parse(raw); } catch (e) { return json(res, 400, { error: 'JSON이 아니에요' }); } }
  const acct = addr => { const id = ledger.accountOf(addr); if (!id) return null; const a = acctOf(id); if (!a.o) return null; return { ...ledger.balanceOf(addr), name: a.kind === 'platform' ? '운영 기관' : a.o.name, kind: a.kind }; };
  if (p === '/chain/v1/info' && req.method === 'GET') return json(res, 200, { ...ledger.info(), treasury: ledger.addressOf('platform'), supply: ledger.supply(), client: { name: c.name, scopes: c.scopes } });
  if (p === '/chain/v1/sessions' && req.method === 'POST') {
    if (!need('session')) return json(res, 403, { error: 'session 권한이 없어요' });
    const h = S.handoffs[String(b.code || '')]; delete S.handoffs[String(b.code || '')]; save();
    if (!h || h.exp < Date.now()) return json(res, 400, { error: '코드가 없거나 시간이 지났어요. 함께봇에서 「충전·환전」을 다시 눌러 주세요.' });
    const o = orgById(h.orgId); if (!o) return json(res, 400, { error: '없는 기업이에요' });
    return json(res, 200, { address: ledger.addressOf(o.id), by: h.by, ...acct(ledger.addressOf(o.id)) });
  }
  let m = p.match(/^\/chain\/v1\/accounts\/(hb1[0-9a-f]{38})(\/txs)?$/);
  if (m && req.method === 'GET') {
    if (!need('read')) return json(res, 403, { error: 'read 권한이 없어요' });
    const ac = acct(m[1]); if (!ac) return json(res, 404, { error: '없는 주소예요' });
    return json(res, 200, m[2] ? { address: m[1], txs: ledger.txsOf(m[1], 50) } : ac);
  }
  m = p.match(/^\/chain\/v1\/tx\/(0x[0-9a-f]{64})$/);
  if (m && req.method === 'GET') { if (!need('read')) return json(res, 403, { error: 'read 권한이 없어요' }); const t = ledger.getTx(m[1]); return t ? json(res, 200, t) : json(res, 404, { error: '없는 거래예요' }); }
  if (p === '/chain/v1/tx' && req.method === 'POST') {
    const type = b.type;
    if (type === 'mint' && !need('mint')) return json(res, 403, { error: 'mint(충전) 권한이 없어요' });
    if (type === 'burn' && !need('burn')) return json(res, 403, { error: 'burn(환전) 권한이 없어요' });
    const idem = str(b.idempotencyKey, 80); if (!idem) return json(res, 400, { error: 'idempotencyKey가 필요해요 (같은 충전이 두 번 되지 않게)' });
    const amount = Number(b.amount);
    if (type === 'mint' && !S.chain.txs.some(t => t.clientId === c.id && t.idem === idem)) {
      const day = S.chain.txs.filter(t => t.clientId === c.id && t.type === 'mint' && t.status !== 'failed' && Date.now() - t.createdAt < 864e5).reduce((x, t) => x + t.amount, 0);
      if (day + amount > c.mintLimit) return json(res, 400, { error: `이 키의 하루 충전 한도(${c.mintLimit}토큰)를 넘어요` });
    }
    const target = ledger.accountOf(String(b.address || ''));
    if (target === 'platform' && !need('treasury')) return json(res, 403, { error: '운영 기관 지갑은 treasury 권한이 있어야 해요' });
    if (target && String(target).startsWith('exp:')) return json(res, 403, { error: '전문가 지갑은 아직 관리자 정산으로만 처리해요' });
    const r = ledger.submit({ type, address: String(b.address || ''), amount, ref: str(b.ref, 80), memo: str(b.memo, 200), clientId: c.id, idem });
    if (r.error) return json(res, 400, { error: r.error });
    return json(res, r.replay ? 200 : 202, r.tx);
  }
  return json(res, 404, { error: '없는 API예요' });
}

// ---------- 할 일표 편집 링크 API (로그인 없이 편집 토큰으로) ----------
async function todoEditApi(req, res, p) {
  const m = p.match(/^\/api\/te\/([a-f0-9]{32})$/);
  const org = m && S.orgs.find(o => o.todo && o.todo.editToken === m[1]);
  if (!org) return BAD(res, '없는 편집 링크이거나 링크가 바뀌었어요', 404);
  const td = org.todo, today = todayKst();
  const view = () => ({ org: org.name, v: td.v, items: td.items, cycle: td.cycle, today, next: TODO.upcoming(td, today), viewUrl: todoUrl(org), log: td.log.slice(0, 20) });
  if (req.method === 'GET') return json(res, 200, view());
  if (req.method !== 'POST') return BAD(res, '잘못된 요청', 405);
  if (!/^application\/json/.test(req.headers['content-type'] || '')) return BAD(res, '잘못된 요청', 415);
  const b = await body(req), who = str(b.name, 30) || '편집 링크';
  if (b.v != null && +b.v !== td.v) return json(res, 409, { error: '다른 사람이 먼저 고쳤어요. 새로 불러온 내용을 확인하고 다시 고쳐 주세요.', ...view() });
  if (b.cycle) {
    const c = b.cycle, days = +c.days, hour = +c.hour;
    if (!SCHED.isDate(c.start) || ![7, 14, 21, 28].includes(days) || !(hour >= 6 && hour <= 12)) return BAD(res, '점검 주기는 시작일·7/14/21/28일·알림 6~12시로 정해 주세요');
    const old = td.cycle;
    td.cycle = { start: c.start, days, hour, weekdays: !!c.weekdays };
    td.v++; td.updatedAt = Date.now();
    td.log.unshift({ at: Date.now(), by: who, source: 'edit', v: td.v, changes: [`점검 주기: ${old.days}일·${old.hour}시 → ${days}일·${hour}시${td.cycle.weekdays ? ' (평일 알림)' : ''}, 시작 ${c.start}`] });
    save(); emit('todo', {}, org.id);
    return json(res, 200, view());
  }
  const ops = (Array.isArray(b.ops) ? b.ops : []).slice(0, 20).filter(o => o && ['add', 'update', 'cancel', 'done', 'restore', 'delete'].includes(o.op));
  if (!ops.length) return BAD(res, '고칠 내용이 없어요');
  const r = SCHED.applyOps(td, ops, who, 'edit', { allowDelete: true, exact: true });
  if (!r.applied.length) return BAD(res, r.errors.join(' / ') || '고치지 못했어요');
  save(); emit('todo', {}, org.id);
  for (const room of todoRooms(org)) addMsg(room, { from: 'sys', text: `${who}님이 할 일표 편집 링크에서 고쳤어요 (버전 ${td.v})\n${r.applied.map(a => '· ' + a.summary).join('\n')}` });
  return json(res, 200, { ...view(), errors: r.errors });
}

// ---------- HTTP 서버 ----------
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), p = url.pathname;
  const sess = getSession(req);
  try {
    if (p === '/api/events') {
      const user = sess && sess.kind === 'user' && userById(sess.userId);
      const exs = sess && sess.kind === 'expert' && expertById(sess.expertId);
      if (!user && !exs && !(sess && sess.kind === 'admin')) return BAD(res, '로그인이 필요해요', 401);
      if (exs) { // 전문가: IR 변경 알림만 받음 ('*'로 보내는 이벤트)
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write('retry: 3000\n\n'); clients.set(res, { orgId: 'expert:' + exs.id, admin: false });
        const ping = setInterval(() => res.write(': ping\n\n'), 25000);
        return req.on('close', () => { clearInterval(ping); clients.delete(res); });
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      clients.set(res, { orgId: user ? user.orgId : null, admin: !user });
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      return req.on('close', () => { clearInterval(ping); clients.delete(res); });
    }
    if (p.startsWith('/api/te/')) return await todoEditApi(req, res, p);
    if (p.startsWith('/chain/v1/')) return await chainApi(req, res, p);
    if (p.startsWith('/api/admin/')) return await adminApi(req, res, p, sess);
    if (p.startsWith('/api/expert/')) return await expertApi(req, res, p, sess);
    if (p.startsWith('/api/')) return await userApi(req, res, p, sess);
  } catch (e) { console.error(e); return BAD(res, '서버 오류가 났어요', 500); }

  // 일정표 간트차트 (링크를 아는 사람만, 로그인 없이)
  const gm = p.match(/^\/g\/([a-f0-9]{24})\/?$/);
  if (gm) {
    const org = S.orgs.find(o => o.sched && o.sched.token === gm[1]);
    if (!org) { res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' }); return res.end('<!DOCTYPE html><meta charset="utf-8"><title>없는 일정표</title><p style="font-family:sans-serif;padding:40px">없는 일정표이거나 링크가 바뀌었어요.</p>'); }
    res.writeHead(200, { ...SITE_HEADERS, 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
    return res.end(SCHED.renderGantt(org, org.sched));
  }
  // 출퇴근 확인 링크 (텔레그램용, 일회성)
  const am = p.match(/^\/a\/([a-f0-9]{32})\/?$/);
  if (am) return handleAttLink(req, res, am[1]);
  // 인재 본인 동의 페이지
  const cn = p.match(/^\/c\/([a-f0-9]{32})\/?$/);
  if (cn) return handleConsent(req, res, cn[1]);
  // 할 일표 (보기 링크) · 할 일표 고치기 (편집 링크)
  const tm = p.match(/^\/t\/([a-f0-9]{24})\/?$/);
  if (tm) {
    const org = S.orgs.find(o => o.todo && o.todo.token === tm[1]);
    if (!org) { res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' }); return res.end('<!DOCTYPE html><meta charset="utf-8"><title>없는 할 일표</title><p style="font-family:sans-serif;padding:40px">없는 할 일표이거나 링크가 바뀌었어요.</p>'); }
    res.writeHead(200, { ...SITE_HEADERS, 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
    return res.end(TODO.renderTodo(org, org.todo, todayKst()));
  }
  if (/^\/te\/[a-f0-9]{32}\/?$/.test(p)) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', 'todo-edit.html')));
  }
  // 게시된 랜딩페이지 (로그인 없이 누구나)
  const sm = p.match(/^\/s\/([a-z0-9-]{3,40})\/?$/);
  if (sm) {
    const org = S.orgs.find(o => o.site && o.site.slug === sm[1] && o.site.published);
    const v = org && siteVersion(org, org.site.published);
    if (!v) { res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' }); return res.end('<!DOCTYPE html><meta charset="utf-8"><title>없는 페이지</title><p style="font-family:sans-serif;padding:40px">게시된 페이지가 없어요.</p>'); }
    res.writeHead(200, { ...SITE_HEADERS, 'cache-control': 'public, max-age=60' });
    return res.end(v.html);
  }
  const file = path.join(__dirname, 'public', p === '/' ? 'index.html' : p === '/admin' ? 'admin.html' : p === '/expert' ? 'expert.html' : p === '/story' ? 'story.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('없음'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' }); res.end(data);
  });
// Claude 구독(CLI) 연결은 본인 로컬 시험 전용 — 이 컴퓨터에서만 접속
}).listen(PORT, LLM.info().provider === 'claude-cli' ? '127.0.0.1' : undefined, () => {
  console.log(`함께봇: http://localhost:${PORT}  ·  관리자: http://localhost:${PORT}/admin`);
  { const ai = LLM.info(); console.log(`AI 생성: ${ai.label} · 모델 ${ai.model || '-'}${ai.baseUrl ? ' · ' + ai.baseUrl : ''}`); if (!ai.ready) console.log(`경고: ${ai.missing}이(가) 없어 봇이 답하지 못합니다.`); const sv = SEARCH.info(); console.log(`웹 검색: ${sv.label}${SEARCH_READY ? '' : ' — 설정 부족(' + (sv.missing || 'ANTHROPIC_API_KEY') + '), IR 봇 VC 찾기 불가'}`); }
  if (!ADMIN_PASSWORD) console.log('경고: ADMIN_PASSWORD가 없어 관리자 페이지에 들어갈 수 없습니다. 기업 계정을 만들려면 꼭 설정하세요.');
  if (TG_TOKEN) pollTelegram(); else console.log('텔레그램: TELEGRAM_BOT_TOKEN이 없어 중계를 끕니다.');
});
// 만료된 세션 정리 (하루 한 번)
setInterval(() => { const now = Date.now(); for (const t in S.sessions) if (S.sessions[t].exp < now) delete S.sessions[t]; save(); }, 864e5).unref();
