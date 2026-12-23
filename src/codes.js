import { createHmac, randomInt } from 'node:crypto';

// بلا 0/O و1/I/L لتجنب اللبس عند الكتابة من ورقة أو رسالة.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const GROUPS = 3;
const GROUP_LEN = 4;

/** كود عشوائي مثل: K7QM-2XPA-9TRD (60 بتاً). */
export function generateCode() {
  const groups = [];
  for (let g = 0; g < GROUPS; g++) {
    let s = '';
    for (let i = 0; i < GROUP_LEN; i++) s += ALPHABET[randomInt(ALPHABET.length)];
    groups.push(s);
  }
  return groups.join('-');
}

/** يقبل الكود بأي حالة أحرف ومسافات وشرطات، وبالأرقام العربية. null إن كان شكله غير صالح. */
export function normalizeCode(input) {
  if (typeof input !== 'string') return null;
  const latin = input.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  const s = latin.toUpperCase().replace(/[\s-]/g, '');
  if (s.length !== GROUPS * GROUP_LEN) return null;
  for (const ch of s) if (!ALPHABET.includes(ch)) return null;
  return s.match(/.{4}/g).join('-');
}

export function hashCode(code, secret) {
  return createHmac('sha256', secret).update(code).digest('hex');
}
