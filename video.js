// 어르신 이야기 영상 만들기 (ffmpeg)
// 영상 = 인트로(제목) → 사진(없으면 템플릿 배경) + 어르신 본인 목소리 + 자막 → 아웃트로(들려주신 분·기록 기관·AI 사용 안내)
// 목소리는 어르신 원본 음성을 그대로 씀 (AI 음성 아님). 자막은 받아쓰기(가능하면 받아쓰기 서버의 시간 정보)로 맞춤.
//
// 설정: FFMPEG_PATH(기본 ffmpeg), FFPROBE_PATH(기본 ffprobe), STORY_FONT(기본 "Noto Sans CJK KR"), STORY_FONTS_DIR(선택)
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const TEMPLATES = [
  { id: 'warm', name: '따뜻한 주황', bg: '#3b2416', accent: '#f6a24a', ink: '#fff7ee' },
  { id: 'forest', name: '숲 초록', bg: '#14281d', accent: '#9fd4a3', ink: '#f2fbf3' },
  { id: 'navy', name: '밤하늘 남색', bg: '#141c33', accent: '#ffd27a', ink: '#f4f6ff' },
];
const FORMATS = {
  landscape: { w: 1920, h: 1080, name: '가로 (일반 영상)' },
  shorts: { w: 1080, h: 1920, name: '세로 (쇼츠)' },
};
const INTRO = 3, OUTRO = 4;

function cfg(env = process.env) {
  return { ffmpeg: env.FFMPEG_PATH || 'ffmpeg', ffprobe: env.FFPROBE_PATH || 'ffprobe', font: env.STORY_FONT || 'Noto Sans CJK KR', fontsDir: env.STORY_FONTS_DIR || '' };
}

function run(cmd, args, timeoutMs = 15 * 60e3) {
  return new Promise(resolve => {
    let out = '', err = '', done = false;
    let p;
    try { p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return resolve({ code: -1, out, err: e.message }); }
    const t = setTimeout(() => { if (!done) { done = true; try { p.kill('SIGKILL'); } catch (_) {} resolve({ code: -2, out, err: err + '\n시간 초과' }); } }, timeoutMs);
    p.stdout.on('data', d => { out += d; if (out.length > 1e5) out = out.slice(-5e4); });
    p.stderr.on('data', d => { err += d; if (err.length > 2e5) err = err.slice(-1e5); });
    p.on('error', e => { if (!done) { done = true; clearTimeout(t); resolve({ code: -1, out, err: e.message }); } });
    p.on('close', code => { if (!done) { done = true; clearTimeout(t); resolve({ code, out, err }); } });
  });
}
async function available(env) { const c = cfg(env); const a = await run(c.ffmpeg, ['-hide_banner', '-version'], 10e3), b = await run(c.ffprobe, ['-version'], 10e3); return a.code === 0 && b.code === 0; }
async function probe(file, env) {
  const r = await run(cfg(env).ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], 30e3);
  const d = parseFloat(String(r.out).trim());
  return r.code === 0 && d > 0 ? d : null;
}

// 문장 나누기 (자막 한 줄 = 한 문장, 너무 길면 쉼표·공백에서 나눔)
function splitSentences(text, max = 32) {
  const out = [];
  for (const raw of String(text || '').replace(/\s+/g, ' ').split(/(?<=[.!?。…~]|[다요죠네까지])\s+/)) {
    let s = raw.trim(); if (!s) continue;
    while (s.length > max) {
      let cut = s.lastIndexOf(', ', max); if (cut < max * 0.4) cut = s.lastIndexOf(' ', max); if (cut < max * 0.4) cut = max;
      out.push(s.slice(0, cut).replace(/,$/, '').trim()); s = s.slice(cut).trim();
    }
    if (s) out.push(s);
  }
  return out;
}
// 글자 수에 비례해 [start, end] 구간에 나눠 배치
function spread(lines, start, end) {
  const tot = lines.reduce((s, l) => s + Math.max(4, l.length), 0) || 1;
  let t = start; const out = [];
  for (const l of lines) { const d = (end - start) * Math.max(4, l.length) / tot; out.push({ start: t, end: t + d, text: l }); t += d; }
  return out;
}
// 이야기 → 자막 (본문 0초 기준). durations: 음성 조각별 실제 길이(초)
// 담당자가 받아쓰기를 고쳤으면(story.transcriptEdited) 고친 글을 전체 길이에 나눠 배치
function buildSubs(story, durations) {
  const total = durations.reduce((s, d) => s + d, 0);
  if (story.transcriptEdited || !story.audio.some(a => a.text)) return spread(splitSentences(story.transcript), 0, total);
  const out = []; let off = 0;
  story.audio.forEach((a, i) => {
    const d = durations[i] || 0;
    if (Array.isArray(a.segments) && a.segments.length) {
      for (const sg of a.segments) for (const piece of spread(splitSentences(sg.text), Math.max(0, +sg.start || 0), Math.min(d, +sg.end || d))) out.push({ ...piece, start: piece.start + off, end: piece.end + off });
    } else if (a.text) for (const piece of spread(splitSentences(a.text), 0, d)) out.push({ ...piece, start: piece.start + off, end: piece.end + off });
    off += d;
  });
  return out;
}
// 담당자가 자막 글을 고침: 줄 수가 같으면 시간 유지, 다르면 전체 구간에 다시 나눔
function retime(subs, text, total) {
  const lines = String(text || '').split('\n').map(s => s.trim()).filter(Boolean).map(s => s.slice(0, 80));
  if (!lines.length) return [];
  if (subs.length === lines.length) return subs.map((s, i) => ({ ...s, text: lines[i] }));
  return spread(lines, 0, total);
}

// ---------- ASS 자막 파일 ----------
const assColor = (hex, alpha = 0) => { const h = hex.replace('#', ''); return `&H${alpha.toString(16).padStart(2, '0').toUpperCase()}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toUpperCase(); };
const assEsc = t => String(t || '').replace(/\\/g, '＼').replace(/[{}]/g, m => (m === '{' ? '(' : ')')).replace(/\r?\n/g, '\\N');
const ts = s => { s = Math.max(0, s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = (s % 60).toFixed(2).padStart(5, '0'); return `${h}:${String(m).padStart(2, '0')}:${sec}`; };
// ranges: [{kind:'photo'|'color'|'ai', start, end}] (본문 0초 기준) — color 구간엔 제목을 띄우고, ai 구간엔 'AI로 재현한 장면' 표시
function assText({ fmt, tpl, font, title, elderName, orgName, subs, body, hasPhotos, ranges, aiVoice }) {
  ranges = ranges || (hasPhotos ? [{ kind: 'photo', start: 0, end: body }] : [{ kind: 'color', start: 0, end: body }]);
  const hasAi = ranges.some(r => r.kind === 'ai');
  const { w, h } = FORMATS[fmt], tall = fmt === 'shorts';
  const subSize = tall ? 64 : 56, titleSize = tall ? 96 : 88, smallSize = tall ? 40 : 36;
  const subMargin = tall ? 330 : 64;
  const end = INTRO + body + OUTRO;
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${w}`, `PlayResY: ${h}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Sub,${font},${subSize},${assColor('#ffffff')},${assColor('#ffffff')},${assColor('#000000', 0x60)},${assColor('#000000', 0x50)},-1,0,0,0,100,100,0,0,3,14,0,2,${tall ? 70 : 160},${tall ? 70 : 160},${subMargin},1`,
    `Style: Title,${font},${titleSize},${assColor(tpl.ink)},${assColor(tpl.ink)},${assColor('#000000', 0x80)},${assColor('#000000', 0xff)},-1,0,0,0,100,100,0,0,1,2,0,5,120,120,0,1`,
    `Style: Accent,${font},${smallSize + 8},${assColor(tpl.accent)},${assColor(tpl.accent)},${assColor('#000000', 0x80)},${assColor('#000000', 0xff)},-1,0,0,0,100,100,0,0,1,1,0,5,120,120,0,1`,
    `Style: Label,${font},${tall ? 40 : 34},${assColor('#ffffff')},${assColor('#ffffff')},${assColor('#000000', 0x40)},${assColor('#000000', 0x50)},-1,0,0,0,100,100,0,0,3,10,0,7,${tall ? 50 : 50},50,${tall ? 140 : 40},1`,
    `Style: Small,${font},${smallSize},${assColor(tpl.ink, 0x30)},${assColor(tpl.ink)},${assColor('#000000', 0x80)},${assColor('#000000', 0xff)},0,0,0,0,100,100,0,0,1,1,0,5,140,140,0,1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    `Dialogue: 0,${ts(0)},${ts(INTRO)},Title,,0,0,0,,{\\fad(300,300)\\pos(${w / 2},${h / 2 - (tall ? 60 : 40)})}${assEsc(title)}`,
    `Dialogue: 0,${ts(0)},${ts(INTRO)},Accent,,0,0,0,,{\\fad(300,300)\\pos(${w / 2},${h / 2 + (tall ? 90 : 80)})}${assEsc(elderName)} 어르신의 이야기`,
    // 사진이 없으면 본문 동안 화면 가운데에 제목·어르신 이름을 띄워 둠
    ...ranges.filter(r => r.kind === 'color').flatMap(r => [`Dialogue: 0,${ts(INTRO + r.start)},${ts(INTRO + r.end)},Title,,0,0,0,,{\\fad(400,300)\\pos(${w / 2},${h / 2 - (tall ? 120 : 80)})}${assEsc(title)}`,
      `Dialogue: 0,${ts(INTRO + r.start)},${ts(INTRO + r.end)},Accent,,0,0,0,,{\\fad(400,300)\\pos(${w / 2},${h / 2 + (tall ? 20 : 30)})}${assEsc(elderName)} 어르신`]),
    // AI 재현 장면 동안 왼쪽 위에 늘 표시
    ...ranges.filter(r => r.kind === 'ai').map(r => `Dialogue: 1,${ts(INTRO + r.start)},${ts(INTRO + r.end)},Label,,0,0,0,,AI로 재현한 장면 · 실제 기록 영상이 아닙니다`),
    ...subs.map(s => `Dialogue: 0,${ts(INTRO + s.start)},${ts(INTRO + Math.max(s.end, s.start + 0.6))},Sub,,0,0,0,,${assEsc(s.text)}`),
    `Dialogue: 0,${ts(INTRO + body)},${ts(end)},Accent,,0,0,0,,{\\fad(300,0)\\pos(${w / 2},${h / 2 - (tall ? 120 : 90)})}들려주신 분  ${assEsc(elderName)} 어르신`,
    `Dialogue: 0,${ts(INTRO + body)},${ts(end)},Title,,0,0,0,,{\\fad(300,0)\\fs${titleSize - 24}\\pos(${w / 2},${h / 2})}${assEsc(orgName)}`,
    `Dialogue: 0,${ts(INTRO + body)},${ts(end)},Small,,0,0,0,,{\\fad(300,0)\\pos(${w / 2},${h / 2 + (tall ? 150 : 110)})}${aiVoice ? '이야기는 어르신 본인의 것입니다.\\N장면과 목소리는 AI로 만들었습니다 (실제 기록 영상 아님).' : `목소리와 이야기는 어르신 본인의 것입니다.\\N받아쓰기·자막·편집에 AI 도구를 썼습니다.${hasAi ? '\\N일부 장면은 AI로 재현했습니다 (실제 기록 영상 아님).' : ''}`}`,
  ];
  return lines.join('\n') + '\n';
}

// ---------- ffmpeg 명령 ----------
const filterPath = p => p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
// 본문 화면 순서: AI 장면과 사진을 번갈아 (장면 → 사진 → 장면 …). 장면은 제 길이(최대 8초), 남는 시간은 사진(없으면 제목 화면)이 나눠 가짐.
// 장면이 본문의 70%를 넘으면 장면 길이를 줄임 (어르신 사진·제목이 충분히 보이게)
function timeline(body, photos, scenes) {
  let sd = scenes.map(s => Math.min(8, Math.max(1, s.dur || 6)));
  const cap = photos.length ? body * 0.7 : body;
  const sum = sd.reduce((a, b) => a + b, 0);
  if (sum > cap) sd = sd.map(d => Math.max(1.5, d * cap / sum));
  const used = Math.min(body, sd.reduce((a, b) => a + b, 0)), rest = Math.max(0, body - used);
  const fill = photos.length ? photos.map(p => ({ kind: 'photo', path: p, d: rest / photos.length })) : rest > 0.05 ? [{ kind: 'color', d: rest }] : [];
  const items = [], n = Math.max(scenes.length, fill.length);
  for (let i = 0; i < n; i++) { if (scenes[i]) items.push({ kind: 'ai', path: scenes[i].path, d: sd[i] }); if (fill[i]) items.push(fill[i]); }
  // 마지막 칸 길이를 맞춰 합이 정확히 body가 되게
  const tot = items.reduce((a, b) => a + b.d, 0); if (items.length) items[items.length - 1].d = Math.max(0.1, items[items.length - 1].d + body - tot);
  let t = 0; for (const it of items) { it.start = t; t += it.d; it.end = t; }
  return items.filter(it => it.d > 0.05);
}
function ffmpegArgs({ fmt, tpl, photos, items, audio, body, assFile, fontsDir, out }) {
  const { w, h } = FORMATS[fmt], fps = 30, col = tpl.bg.replace('#', '0x');
  items = items || timeline(body, photos || [], []);
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  const vin = []; let n = 0;
  args.push('-f', 'lavfi', '-i', `color=c=${col}:s=${w}x${h}:d=${INTRO}:r=${fps}`); vin.push({ idx: n++, kind: 'color' });
  for (const it of items) {
    if (it.kind === 'photo') args.push('-loop', '1', '-framerate', String(fps), '-t', it.d.toFixed(3), '-i', it.path);
    else if (it.kind === 'ai') args.push('-stream_loop', '-1', '-t', it.d.toFixed(3), '-i', it.path);
    else args.push('-f', 'lavfi', '-i', `color=c=${col}:s=${w}x${h}:d=${it.d.toFixed(3)}:r=${fps}`);
    vin.push({ idx: n++, kind: it.kind === 'ai' ? 'clip' : it.kind, d: it.d });
  }
  args.push('-f', 'lavfi', '-i', `color=c=${col}:s=${w}x${h}:d=${OUTRO}:r=${fps}`); vin.push({ idx: n++, kind: 'color' });
  const aStart = n; for (const a of audio) { args.push('-i', a); n++; }
  const fg = Math.round(w * 0.9), fh = Math.round(h * (fmt === 'shorts' ? 0.6 : 0.78));
  const parts = [], labels = [];
  vin.forEach((v, i) => {
    if (v.kind === 'color') parts.push(`[${v.idx}:v]format=yuv420p,setsar=1[v${i}]`);
    else if (v.kind === 'clip') parts.push(`[${v.idx}:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},fps=${fps},trim=duration=${v.d.toFixed(3)},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[v${i}]`);
    else parts.push(`[${v.idx}:v]split[pa${i}][pb${i}];[pa${i}]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=30:4,eq=brightness=-0.18[bg${i}];` +
      `[pb${i}]scale=${fg}:${fh}:force_original_aspect_ratio=decrease[fg${i}];[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2-${fmt === 'shorts' ? 120 : 40},fps=${fps},format=yuv420p,setsar=1[v${i}]`);
    labels.push(`[v${i}]`);
  });
  parts.push(`${labels.join('')}concat=n=${labels.length}:v=1:a=0[vc]`);
  parts.push(`[vc]subtitles=filename='${filterPath(assFile)}'${fontsDir ? `:fontsdir='${filterPath(fontsDir)}'` : ''}[vout]`);
  const al = audio.map((_, i) => `[${aStart + i}:a]aresample=48000,aformat=channel_layouts=mono[a${i}]`);
  parts.push(...al);
  parts.push(`${audio.map((_, i) => `[a${i}]`).join('')}concat=n=${audio.length}:v=0:a=1,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,adelay=${INTRO * 1000}:all=1,apad[aout]`);
  args.push('-filter_complex', parts.join(';'), '-map', '[vout]', '-map', '[aout]', '-t', (INTRO + body + OUTRO).toFixed(3),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', out);
  return args;
}

// opts: { fmt, tplId, photos:[path], audio:[path], subs, title, elderName, orgName, out, workDir }
async function render(opts, env = process.env) {
  const c = cfg(env), fmt = FORMATS[opts.fmt] ? opts.fmt : 'landscape', tpl = TEMPLATES.find(t => t.id === opts.tplId) || TEMPLATES[0];
  if (!opts.audio.length) return { error: '어르신 음성이 없어 영상을 만들 수 없어요.' };
  const durs = [];
  for (const a of opts.audio) { const d = await probe(a, env); if (!d) return { error: '음성 파일 길이를 읽지 못했어요. 서버에 ffmpeg가 있는지 확인해 주세요.' }; durs.push(d); }
  const body = durs.reduce((s, d) => s + d, 0);
  const scenes = [];
  for (const sp of opts.scenes || []) { const d = await probe(sp, env); if (!d) return { error: 'AI 장면 파일을 읽지 못했어요. 장면을 다시 만들어 주세요.' }; scenes.push({ path: sp, dur: d }); }
  const items = timeline(body, opts.photos, scenes);
  const subs = typeof opts.subs === 'function' ? opts.subs(durs) : opts.subs;
  const assFile = path.join(opts.workDir, `subs-${Date.now().toString(36)}.ass`);
  fs.writeFileSync(assFile, assText({ fmt, tpl, font: c.font, title: opts.title, elderName: opts.elderName, orgName: opts.orgName, subs, body, ranges: items.map(it => ({ kind: it.kind, start: it.start, end: it.end })) }));
  const tmp = opts.out + '.part.mp4';
  const r = await run(c.ffmpeg, ffmpegArgs({ fmt, tpl, items, audio: opts.audio, body, assFile, fontsDir: c.fontsDir, out: tmp }));
  try { fs.unlinkSync(assFile); } catch (_) {}
  if (r.code !== 0) { try { fs.unlinkSync(tmp); } catch (_) {} return { error: r.code === -1 ? '서버에 ffmpeg가 없어요 (FFMPEG_PATH).' : r.code === -2 ? '영상 만들기 시간이 초과됐어요.' : '영상을 만들지 못했어요.', log: String(r.err).slice(-1500) }; }
  fs.renameSync(tmp, opts.out);
  return { ok: true, dur: Math.round((INTRO + body + OUTRO) * 10) / 10, size: fs.statSync(opts.out).size, subs, body, aiSeconds: Math.round(items.filter(i => i.kind === 'ai').reduce((a, b) => a + b.d, 0) * 10) / 10 };
}

// 글로 보낸 이야기: AI 장면(소리 포함)을 차례로 잇고 제목·자막·끝맺음을 넣음
// opts: { clips:[{ path, sub }], fmt, tplId, title, elderName, orgName, out, workDir }
async function renderClips(opts, env = process.env) {
  const c = cfg(env), fmt = FORMATS[opts.fmt] ? opts.fmt : 'landscape', tpl = TEMPLATES.find(t => t.id === opts.tplId) || TEMPLATES[0];
  const { w, h } = FORMATS[fmt], fps = 30, col = tpl.bg.replace('#', '0x'), clips = [];
  let body = 0;
  for (const x of opts.clips) {
    const d = await probe(x.path, env); if (!d) return { error: 'AI 장면 파일을 읽지 못했어요.' };
    const a = await run(c.ffprobe, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', x.path], 30e3);
    clips.push({ ...x, d, sound: !!String(a.out).trim(), start: body }); body += d;
  }
  if (!clips.length) return { error: 'AI 장면이 없어요.' };
  const subs = clips.flatMap(x => x.sub ? spread(splitSentences(x.sub), x.start + 0.2, x.start + x.d - 0.2) : []);
  const assFile = path.join(opts.workDir, `subs-${Date.now().toString(36)}.ass`), tmp = opts.out + '.part.mp4';
  fs.writeFileSync(assFile, assText({ fmt, tpl, font: c.font, title: opts.title, elderName: opts.elderName, orgName: opts.orgName, subs, body, aiVoice: clips.some(x => x.sub), ranges: [{ kind: 'ai', start: 0, end: body }] }));
  const args = ['-y', '-hide_banner', '-loglevel', 'error'], parts = [], order = [];
  let n = 0;
  const card = d => {
    args.push('-f', 'lavfi', '-i', `color=c=${col}:s=${w}x${h}:d=${d}:r=${fps}`, '-f', 'lavfi', '-t', String(d), '-i', 'anullsrc=r=48000:cl=stereo');
    parts.push(`[${n}:v]format=yuv420p,setsar=1[v${n}]`, `[${n + 1}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${n}]`); order.push(n); n += 2;
  };
  card(INTRO);
  for (const x of clips) {
    const d = x.d.toFixed(3), i = n;
    args.push('-i', x.path); n++;
    parts.push(`[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},fps=${fps},tpad=stop_mode=clone:stop_duration=1,trim=duration=${d},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[v${i}]`);
    let a = i; if (!x.sound) { args.push('-f', 'lavfi', '-t', d, '-i', 'anullsrc=r=48000:cl=stereo'); a = n++; }
    parts.push(`[${a}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${d},asetpts=PTS-STARTPTS[a${i}]`); order.push(i);
  }
  card(OUTRO);
  parts.push(`${order.map(i => `[v${i}][a${i}]`).join('')}concat=n=${order.length}:v=1:a=1[vc][ac]`);
  parts.push(`[vc]subtitles=filename='${filterPath(assFile)}'${c.fontsDir ? `:fontsdir='${filterPath(c.fontsDir)}'` : ''}[vout]`, '[ac]loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[aout]');
  args.push('-filter_complex', parts.join(';'), '-map', '[vout]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', tmp);
  const r = await run(c.ffmpeg, args);
  try { fs.unlinkSync(assFile); } catch (_) {}
  if (r.code !== 0) { try { fs.unlinkSync(tmp); } catch (_) {} return { error: '장면을 이어 붙이지 못했어요.', log: String(r.err).slice(-1500) }; }
  fs.renameSync(tmp, opts.out);
  return { ok: true, dur: Math.round((INTRO + body + OUTRO) * 10) / 10, size: fs.statSync(opts.out).size };
}

module.exports = { renderClips, TEMPLATES, FORMATS, INTRO, OUTRO, available, probe, splitSentences, spread, buildSubs, retime, assText, timeline, ffmpegArgs, render };
