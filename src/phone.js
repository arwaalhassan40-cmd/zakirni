const ARABIC = '٠١٢٣٤٥٦٧٨٩';

/** يحول الرقم لصيغة E.164. الرقم المحلي السوري 09xxxxxxxx يصبح +9639xxxxxxxx. */
export function normalizePhone(input) {
  if (typeof input !== 'string') return null;
  let s = input;
  for (let i = 0; i < 10; i++) s = s.replaceAll(ARABIC[i], String(i));
  s = s.replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  else if (/^09\d{8}$/.test(s)) s = '+963' + s.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(s) ? s : null;
}
