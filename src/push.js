import { SignJWT, importPKCS8 } from 'jose';

/** يقرأ حساب خدمة Firebase من JSON أو من base64 له. يرجع null إن لم يُضبط. */
export function parseServiceAccount(raw) {
  if (!raw) return null;
  let text = raw.trim();
  if (!text.startsWith('{')) text = Buffer.from(text, 'base64').toString('utf8');
  const sa = JSON.parse(text);
  for (const k of ['client_email', 'private_key', 'project_id']) {
    if (!sa[k]) throw new Error(`FCM_SERVICE_ACCOUNT is missing ${k}`);
  }
  return sa;
}

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
// رموز FCM التي تعني أن رمز الجهاز لم يعد صالحاً.
const DEAD = new Set(['UNREGISTERED', 'INVALID_ARGUMENT', 'NOT_FOUND', 'SENDER_ID_MISMATCH']);

/**
 * مرسل FCM (HTTP v1). send يرجع 'ok' أو 'invalid' (الرمز ميت)،
 * ويرمي خطأً إن كان الفشل مؤقتاً (شبكة، حصة، خطأ خادم).
 */
export function makeFcm(sa, { fetchFn = fetch, now = Date.now } = {}) {
  let cached = null;
  let key = null;

  async function accessToken() {
    if (cached && cached.exp - 60_000 > now()) return cached.value;
    key ??= await importPKCS8(sa.private_key, 'RS256');
    const assertion = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(sa.client_email)
      .setSubject(sa.client_email)
      .setAudience(TOKEN_URL)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(key);
    const res = await fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    if (!res.ok) throw new Error(`fcm auth failed: ${res.status}`);
    const j = await res.json();
    cached = { value: j.access_token, exp: now() + (j.expires_in ?? 3600) * 1000 };
    return cached.value;
  }

  return {
    async send(token, { title, body, data = {} }) {
      const message = {
        token,
        notification: { title, body },
        data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
        android: { priority: 'HIGH', notification: { channel_id: 'family' } },
      };
      const res = await fetchFn(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message }),
      });
      if (res.ok) return 'ok';
      let detail = {};
      try { detail = (await res.json()).error ?? {}; } catch { /* جسم غير JSON */ }
      const codes = [detail.status, ...(detail.details ?? []).map((d) => d.errorCode)];
      if (res.status === 401) cached = null;
      if (codes.some((c) => DEAD.has(c)) && res.status !== 401 && res.status !== 403) return 'invalid';
      throw new Error(`fcm send failed: ${res.status} ${detail.status ?? ''}`);
    },
  };
}
