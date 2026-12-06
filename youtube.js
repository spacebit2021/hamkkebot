// YouTube 연결·업로드 (YouTube Data API v3, OAuth 2.0)
//
// 설정 (Google Cloud 콘솔에서 만든 "웹 애플리케이션" OAuth 클라이언트)
//   YT_CLIENT_ID, YT_CLIENT_SECRET
//   승인된 리디렉션 URI: <PUBLIC_URL>/api/story/youtube/callback
// 기관(기업)마다 자기 채널을 연결하고, 갱신 토큰(refresh token)을 data.json에 보관함 (암호화 없음 — 운영 전 처리 필요).
//
// 주의 (YouTube 공식 문서 기준, 2026-12 확인):
//  - 2020-07-28 이후 만든 API 프로젝트가 YouTube의 준수 감사(audit)를 통과하지 않으면, API로 올린 영상은 비공개로 잠김.
//    이 잠금은 이의 제기로 풀 수 없고, 감사를 통과하거나 YouTube 앱·사이트로 다시 올려야 함.
//  - videos.insert 호출 한도는 프로젝트 기본값이 있음 (문서마다 표기가 달라 콘솔의 할당량 화면에서 확인 필요).
// 실제 YouTube 서버와의 연결 시험은 아직 하지 않았음 (가짜 서버로만).
'use strict';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];
const PRIVACY = { private: '비공개', unlisted: '일부 공개 (링크가 있는 사람만)', public: '공개' };

function create(env = process.env) {
  const c = { id: env.YT_CLIENT_ID || '', secret: env.YT_CLIENT_SECRET || '', publicUrl: (env.PUBLIC_URL || '').replace(/\/$/, '') };
  const miss = !c.id ? 'YT_CLIENT_ID' : !c.secret ? 'YT_CLIENT_SECRET' : !c.publicUrl ? 'PUBLIC_URL' : '';
  const redirect = () => `${c.publicUrl}/api/story/youtube/callback`;
  const authUrl = state => `${AUTH_URL}?${new URLSearchParams({ client_id: c.id, redirect_uri: redirect(), response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state })}`;

  async function token(params) {
    try {
      const r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, ...params }).toString() });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.access_token) return { error: j.error === 'invalid_grant' ? '채널 연결이 끊겼어요. 다시 연결해 주세요.' : `Google 로그인 오류 (${j.error || r.status})`, expired: j.error === 'invalid_grant' };
      return j;
    } catch (e) { return { error: 'Google 서버에 연결하지 못했어요.' }; }
  }
  // 인증 코드 → 갱신 토큰 + 채널 정보
  async function exchange(code) {
    const t = await token({ code, grant_type: 'authorization_code', redirect_uri: redirect() });
    if (t.error) return t;
    if (!t.refresh_token) return { error: 'Google이 갱신 토큰을 주지 않았어요. Google 계정의 "타사 앱 연결"에서 이 앱을 지운 뒤 다시 연결해 주세요.' };
    const ch = await channel(t.access_token);
    if (ch.error) return ch;
    return { refresh: t.refresh_token, ...ch };
  }
  async function channel(access) {
    try {
      const r = await fetch(`${API}/channels?part=snippet&mine=true`, { headers: { authorization: `Bearer ${access}` } });
      const j = await r.json().catch(() => ({}));
      const it = j.items && j.items[0];
      if (!r.ok || !it) return { error: r.ok ? '이 Google 계정에 YouTube 채널이 없어요. 채널을 먼저 만들어 주세요.' : `채널 정보를 읽지 못했어요 (${r.status})` };
      return { channelId: it.id, channelTitle: (it.snippet && it.snippet.title) || '' };
    } catch (e) { return { error: 'YouTube 서버에 연결하지 못했어요.' }; }
  }
  async function revoke(refresh) { try { await fetch(`${REVOKE_URL}?token=${encodeURIComponent(refresh)}`, { method: 'POST' }); } catch (_) {} }

  // 재개 가능 업로드: 1) 메타데이터로 업로드 주소 받기 2) 파일 보내기
  // meta: { title, description, tags, privacy, madeForKids }
  async function upload(refresh, buf, meta) {
    const t = await token({ refresh_token: refresh, grant_type: 'refresh_token' });
    if (t.error) return t;
    const body = {
      snippet: { title: String(meta.title).slice(0, 100), description: String(meta.description || '').slice(0, 5000), tags: (meta.tags || []).slice(0, 15), categoryId: '22', defaultLanguage: 'ko', defaultAudioLanguage: 'ko' },
      // AI 재현 장면이 들어가면 '사실적인 변형·합성 콘텐츠'로 표시(true). 실제 목소리·사진만 쓴 영상은 false
      status: { privacyStatus: PRIVACY[meta.privacy] ? meta.privacy : 'private', selfDeclaredMadeForKids: !!meta.madeForKids, containsSyntheticMedia: !!meta.synthetic, embeddable: true },
    };
    try {
      const r1 = await fetch(`${UPLOAD}?uploadType=resumable&part=snippet,status`, { method: 'POST', headers: { authorization: `Bearer ${t.access_token}`, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(buf.length), 'x-upload-content-type': 'video/mp4' }, body: JSON.stringify(body) });
      const loc = r1.headers && r1.headers.get && r1.headers.get('location');
      if (!r1.ok || !loc) { const j = await r1.json().catch(() => ({})); return { error: upErr(r1.status, j) }; }
      const r2 = await fetch(loc, { method: 'PUT', headers: { 'content-type': 'video/mp4', 'content-length': String(buf.length) }, body: buf });
      const j2 = await r2.json().catch(() => ({}));
      if (!r2.ok || !j2.id) return { error: upErr(r2.status, j2) };
      return { ok: true, id: j2.id, url: `https://www.youtube.com/watch?v=${j2.id}`, privacy: (j2.status && j2.status.privacyStatus) || body.status.privacyStatus, uploadStatus: j2.status && j2.status.uploadStatus };
    } catch (e) { return { error: 'YouTube에 올리는 중 연결이 끊겼어요. 다시 시도해 주세요.' }; }
  }
  const upErr = (status, j) => {
    const reason = j && j.error && ((j.error.errors && j.error.errors[0] && j.error.errors[0].reason) || j.error.status);
    if (reason === 'quotaExceeded' || reason === 'uploadLimitExceeded') return '오늘 올릴 수 있는 한도를 넘었어요. 내일 다시 올려 주세요.';
    if (status === 401 || status === 403) return `YouTube가 업로드를 거절했어요 (${reason || status}). 채널 연결·권한을 확인해 주세요.`;
    return `YouTube 업로드 오류 (${reason || status})`;
  };

  return { ready: () => !miss, missing: miss, authUrl, exchange, upload, revoke, redirect };
}

module.exports = { create, PRIVACY };
