// 출퇴근 확인: 기업 대표(또는 운영 기관 관리자)가 정한 IP(사무실 네트워크)에서 접속했을 때만 출근·퇴근을 기록
// org.att = { ips: ['203.0.113.0/24', ...], memo, updatedAt, updatedBy, records: [...], denied: [...] }
//   sites: [{ id, name, lat, lng, radius(m), at, by }] — 텔레그램 GPS로 출퇴근할 사무실 위치. 직원의 좌표는 저장하지 않고 사무실까지의 거리만 남김
//     GPS 기록의 in/out = { at, site, dist, acc, via:'telegram-gps' } (ip 없음)
//   record = { id, date:'YYYY-MM-DD'(한국 날짜, 출근 기준), key, name, kind:'web'|'telegram', in:{at,ip,via}, out:{at,ip,via}|null, outEdits }
'use strict';
const net = require('net');

const pad = n => String(n).padStart(2, '0');
const kstParts = t => { const d = new Date(t + 9 * 36e5); return { y: d.getUTCFullYear(), m: pad(d.getUTCMonth() + 1), d: pad(d.getUTCDate()), H: pad(d.getUTCHours()), M: pad(d.getUTCMinutes()) }; };
const dayK = t => { const k = kstParts(t); return `${k.y}-${k.m}-${k.d}`; };
const hm = t => { const k = kstParts(t); return `${k.H}:${k.M}`; };
const normIp = ip => { const s = String(ip || '').trim().replace(/^\[|\]$/g, ''); return /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(s) ? s.slice(7) : s; };

// 관리자가 입력한 글(줄바꿈·쉼표 구분)을 IP·대역 목록으로. 잘못된 줄은 errors로
function parseIps(text) {
  const list = [], errors = [];
  for (const raw of String(text || '').split(/[\n,]+/)) {
    const v = raw.replace(/#.*$/, '').trim(); if (!v) continue;
    const m = v.match(/^([^/\s]+)(?:\/(\d{1,3}))?$/);
    const ip = m && normIp(m[1]), fam = ip && net.isIP(ip), bits = m && m[2] !== undefined ? +m[2] : null;
    if (!fam || (bits !== null && (bits < (fam === 4 ? 8 : 16) || bits > (fam === 4 ? 32 : 128)))) { errors.push(v); continue; }
    const s = bits === null || bits === (fam === 4 ? 32 : 128) ? ip : `${ip}/${bits}`;
    if (!list.includes(s)) list.push(s);
  }
  if (list.length > 50) errors.push('IP·대역은 50개까지');
  return { list: list.slice(0, 50), errors };
}
function matcher(list) {
  const bl = new net.BlockList();
  for (const s of list || []) {
    const [ip, bits] = s.split('/'), fam = net.isIP(ip) === 6 ? 'ipv6' : 'ipv4';
    if (bits) bl.addSubnet(ip, +bits, fam); else bl.addAddress(ip, fam);
  }
  return ip => { const v = normIp(ip), f = net.isIP(v); if (!f) return false; try { return bl.check(v, f === 6 ? 'ipv6' : 'ipv4'); } catch (e) { return false; } };
}

// ----- GPS -----
const RADIUS = { min: 30, max: 2000, def: 100 }, SITE_MAX = 10, ACC_MAX = 200; // ACC_MAX: 휴대폰이 알려 준 오차가 이보다 크면 다시 보내 달라고 함
function distance(a, b) { // 두 좌표 사이 거리(m)
  const r = x => x * Math.PI / 180, h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371008 * Math.asin(Math.min(1, Math.sqrt(h)));
}
const okLatLng = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
// 지도에서 복사한 "37.5665, 126.9780" → { lat, lng }
function parseLatLng(t) {
  const m = String(t || '').trim().match(/^\(?\s*(-?\d{1,3}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*\)?$/);
  return m && okLatLng(+m[1], +m[2]) ? { lat: +m[1], lng: +m[2] } : null;
}
const cleanRadius = v => Math.min(RADIUS.max, Math.max(RADIUS.min, Math.round(+v) || RADIUS.def));
const distText = d => d >= 1000 ? `${(d / 1000).toFixed(1)}km` : `${Math.round(d)}m`;
// loc: { lat, lng, acc } — 텔레그램이 보낸 현재 위치
function actGeo(att, who, action, loc, now = Date.now()) {
  if (!att || !att.sites || !att.sites.length) return { ok: false, code: 'unset', msg: '기업 대표가 아직 사무실 위치를 정하지 않았어요. 대표 계정의 「출퇴근 → 기록 보기」에서 정할 수 있어요.' };
  if (loc.acc > ACC_MAX) return { ok: false, code: 'acc', msg: `위치가 정확하지 않아요 (오차 약 ${distText(loc.acc)}). 휴대폰의 위치(GPS)를 켜고 창가나 밖에서 다시 보내 주세요.` };
  const near = att.sites.map(s => ({ s, d: distance(s, loc) })), hit = near.filter(x => x.d <= x.s.radius).sort((a, b) => a.d - b.d)[0], best = hit || near.sort((a, b) => (a.d - a.s.radius) - (b.d - b.s.radius))[0];
  const where = { site: best.s.name, dist: Math.round(best.d), ...(loc.acc ? { acc: Math.round(loc.acc) } : {}) };
  if (!hit) {
    deny(att, { at: now, key: who.key, name: who.name, action, ...where, via: 'telegram-gps' });
    return { ok: false, code: 'far', where, msg: `${best.s.name}에서 약 ${distText(best.d)} 떨어져 있어 ${action === 'in' ? '출근' : '퇴근'}을 기록하지 않았어요 (${best.s.radius}m 안에서만 돼요). 사무실에 도착한 뒤 다시 해 주세요.` };
  }
  return { ...record(att, who, action, where, 'telegram-gps', now), where };
}
function deny(att, d) { att.denied = att.denied || []; att.denied.push(d); if (att.denied.length > 300) att.denied.splice(0, att.denied.length - 300); }

// who: { key, name, kind }  action: 'in'|'out'
function act(att, who, action, ip, via, now = Date.now()) {
  if (!att || !att.ips || !att.ips.length) return { ok: false, code: 'unset', msg: '기업 대표가 아직 출퇴근을 인정할 사무실 IP를 정하지 않았어요. 대표 계정의 「출퇴근 → 기록 보기」에서 정할 수 있어요.' };
  const ipn = normIp(ip);
  if (!matcher(att.ips)(ipn)) {
    deny(att, { at: now, key: who.key, name: who.name, action, ip: ipn, via });
    return { ok: false, code: 'ip', ip: ipn, msg: `정해진 사무실 네트워크가 아니라서 ${action === 'in' ? '출근' : '퇴근'}을 기록하지 않았어요 (지금 접속 IP ${ipn}). 사무실 와이파이·유선에 연결한 뒤 다시 해 주세요.` };
  }
  return record(att, who, action, { ip: ipn }, via, now);
}
// 확인이 끝난 출근·퇴근을 기록. where: { ip } 또는 { site, dist, acc }
function record(att, who, action, where, via, now) {
  att.records = att.records || [];
  const today = dayK(now), mine = att.records.filter(r => r.key === who.key);
  const todayRec = mine.find(r => r.date === today);
  if (action === 'in') {
    if (todayRec) return { ok: true, already: true, rec: todayRec, msg: `오늘은 이미 ${hm(todayRec.in.at)}에 출근을 기록했어요.` };
    const rec = { id: 'a' + now.toString(36) + Math.random().toString(36).slice(2, 6), date: today, key: who.key, name: who.name, kind: who.kind, in: { at: now, ...where, via }, out: null, outEdits: 0 };
    att.records.push(rec);
    if (att.records.length > 50000) att.records.splice(0, att.records.length - 50000);
    return { ok: true, rec, msg: `${who.name}님 출근 ${hm(now)} 기록했어요.` };
  }
  // 퇴근: 오늘 기록, 없으면 18시간 안의 퇴근 안 한 어제 기록(밤샘 근무)에 붙임
  let rec = todayRec || mine.filter(r => !r.out && now - r.in.at < 18 * 36e5).sort((a, b) => b.in.at - a.in.at)[0];
  if (!rec) return { ok: false, code: 'noin', msg: '오늘 출근 기록이 없어 퇴근을 기록할 수 없어요. 먼저 출근을 눌러 주세요 (늦게 눌렀다면 운영 기관에 정정을 요청해 주세요).' };
  const again = !!rec.out;
  rec.out = { at: now, ...where, via }; if (again) rec.outEdits = (rec.outEdits || 0) + 1;
  rec.name = who.name;
  const min = Math.round((now - rec.in.at) / 6e4);
  return { ok: true, rec, msg: `${who.name}님 퇴근 ${hm(now)} ${again ? '(퇴근 시각을 다시 기록)' : ''} — 출근 ${hm(rec.in.at)}, 머문 시간 ${Math.floor(min / 60)}시간 ${min % 60}분.`.replace('  ', ' ') };
}
const minutes = r => r.out ? Math.round((r.out.at - r.in.at) / 6e4) : null;
const view = r => ({ id: r.id, date: r.date, key: r.key, name: r.name, kind: r.kind, in: r.in.at, out: r.out ? r.out.at : null, minutes: minutes(r), outEdits: r.outEdits || 0, via: r.in.via, inAt: whereText(r.in), outAt: whereText(r.out) });
// 확인한 방법: GPS면 사무실 이름과 거리 (IP는 화면에 내보내지 않음)
function whereText(x) { return x && x.via === 'telegram-gps' ? `${x.site} ${distText(x.dist)}` : ''; }

function monthReport(att, month, people) {
  const recs = (att && att.records || []).filter(r => r.date.startsWith(month)).sort((a, b) => a.in.at - b.in.at);
  const byKey = {};
  for (const p of people) byKey[p.key] = { key: p.key, name: p.name, kind: p.kind, days: 0, minutes: 0, noOut: 0 };
  for (const r of recs) {
    const x = byKey[r.key] || (byKey[r.key] = { key: r.key, name: r.name, kind: r.kind, days: 0, minutes: 0, noOut: 0 });
    x.name = r.name; x.days++; if (r.out) x.minutes += minutes(r); else x.noOut++;
  }
  return { month, people: Object.values(byKey), records: recs.map(view) };
}
function csv(att, month) {
  const q = v => { const t = String(v == null ? '' : v); return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? "'" : '') + t.replace(/"/g, '""')}"` : t; };
  const rows = (att && att.records || []).filter(r => r.date.startsWith(month)).sort((a, b) => a.in.at - b.in.at);
  const head = ['날짜', '이름', '경로', '출근', '퇴근', '머문 시간(분)', '출근 확인(IP·거리)', '퇴근 확인(IP·거리)', '퇴근 다시 기록'];
  return '﻿' + [head.join(','), ...rows.map(r => [r.date, r.name, r.in.via === 'telegram-gps' ? '텔레그램 GPS' : r.kind === 'telegram' ? '텔레그램 링크' : '웹앱', hm(r.in.at), r.out ? `${dayK(r.out.at) !== r.date ? dayK(r.out.at) + ' ' : ''}${hm(r.out.at)}` : '', minutes(r) == null ? '' : minutes(r), r.in.ip || whereText(r.in), r.out ? r.out.ip || whereText(r.out) : '', r.outEdits || ''].map(q).join(','))].join('\r\n');
}

const IN_RE = /^\s*(출근|ㅊㄱ|check\s*-?in|in)\s*(했어요|했습니다|합니다|함|요|!|\.)*\s*$/i;
const OUT_RE = /^\s*(퇴근|ㅌㄱ|check\s*-?out|out)\s*(했어요|했습니다|합니다|함|요|!|\.)*\s*$/i;
const actionOf = t => IN_RE.test(t || '') ? 'in' : OUT_RE.test(t || '') ? 'out' : null;

module.exports = { RADIUS, SITE_MAX, distance, parseLatLng, okLatLng, cleanRadius, distText, actGeo, parseIps, matcher, act, monthReport, csv, view, dayK, hm, normIp, actionOf };
