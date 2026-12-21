/**
 * المساعد: يحول جملة بالعامية السورية إلى أمر منظم.
 * النموذج يقترح، والخادم يتحقق ويصحح؛ لا نثق بمخرجاته مباشرة.
 */

const INTENTS = new Set(['reminder', 'appointment', 'task', 'occasion', 'medicine', 'unknown']);
const REPEATS = new Set(['once', 'daily', 'weekly', 'monthly', 'yearly', 'weekdays']);
const OCCASIONS = new Set(['birthday', 'wedding', 'engagement', 'anniversary', 'holiday', 'family', 'other']);
const DAYS_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const NOW_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function isNowString(s) {
  if (!NOW_RE.test(s)) return false;
  return !Number.isNaN(Date.parse(`${s}:00Z`));
}

/** اسم يوم الأسبوع لتاريخ بلا منطقة زمنية. */
export function weekdayName(dateStr) {
  return DAYS_AR[new Date(`${dateStr}T00:00:00Z`).getUTCDay()];
}

export function buildMessages(text, now) {
  const today = now.slice(0, 10);
  const system = `أنت مساعد داخل تطبيق تذكيرات سوري اسمه «ذكّرني». المستخدم يتكلم بالعامية السورية (أو الفصحى).
مهمتك: حوّل كلامه إلى أمر واحد بصيغة JSON فقط، بدون أي شرح.

الوقت الحالي عند المستخدم: ${now} (${weekdayName(today)}). المنطقة: دمشق.

الحقول:
{
 "intent": "reminder" | "appointment" | "task" | "occasion" | "medicine" | "unknown",
 "title": "عنوان قصير بالعربية",
 "date": "YYYY-MM-DD" أو null,
 "time": "HH:MM" بنظام 24 ساعة أو null,
 "repeat": "once" | "daily" | "weekly" | "monthly" | "yearly" | "weekdays",
 "weekdays": [أرقام الأيام للتكرار: 1=الاثنين ... 7=الأحد],
 "location": "المكان" أو null,
 "kind": للمناسبة: birthday|wedding|engagement|anniversary|holiday|family|other,
 "times": ["HH:MM", ...] لأوقات جرعات الدواء فقط,
 "important": true|false,
 "clarify": سؤال قصير بالعامية إذا ينقص شي أساسي (الوقت مثلاً)، وإلا null
}

القواعد:
- appointment: موعد عند شخص أو مكان (دكتور، معاملة، اجتماع، سفر). reminder: تذكير عام (اتصل، خذ، اشتري، لا تنسى). task: مهمة بلا وقت ثابت (قد لا يكون لها وقت). occasion: عيد ميلاد أو ذكرى أو زفاف سنوية. medicine: دواء بأوقات منتظمة.
- التواريخ النسبية احسبها من الوقت الحالي: اليوم، بكرا (غداً)، بعد بكرا، الليلة (اليوم مساءً)، بعد ساعتين (احسب time وdate)، الجمعة الجاي (أقرب جمعة قادمة)، آخر الشهر.
- ساعة بدون صباحاً/مساءً (مثل "الساعة 5"): اختر أقرب وقت قادم منطقي بعد الوقت الحالي. الظهر 12:00، العصر بعد 3، المغرب ~18:00، العشاء ~20:00، الفجر ~05:00، "ونص" = 30 دقيقة، "وربع" = 15، "إلا ربع" = 45 من الساعة السابقة.
- "كل يوم" daily، "كل أسبوع" weekly، "كل جمعة" weekly مع weekdays، "كل شهر" monthly، "كل سنة" yearly.
- لا تخترع وقتاً: إذا طلب تذكيراً أو موعداً ولم يذكر وقتاً ولا ما يدل عليه ضع time=null وclarify بسؤال قصير.
- العنوان بدون كلمة "ذكرني/نبهني" وبدون التاريخ والوقت.
- إذا الكلام ليس طلب تذكير أو موعد أو مهمة أو مناسبة أو دواء: intent="unknown".

أمثلة (الآن: 2026-12-17T10:00، الخميس):
"ذكرني بكرا الساعة 5 عند الدكتور" => {"intent":"appointment","title":"عند الدكتور","date":"2026-12-18","time":"17:00","repeat":"once","weekdays":[],"location":null,"kind":null,"times":[],"important":false,"clarify":null}
"نبهني كل يوم الساعة 8 الصبح آخد حبة الضغط" => {"intent":"medicine","title":"حبة الضغط","date":null,"time":null,"repeat":"daily","weekdays":[],"location":null,"kind":null,"times":["08:00"],"important":false,"clarify":null}
"عيد ميلاد ماما 3 آذار" => {"intent":"occasion","title":"عيد ميلاد ماما","date":"2027-03-03","time":null,"repeat":"yearly","weekdays":[],"location":null,"kind":"birthday","times":[],"important":false,"clarify":null}
"ذكرني اشتري خبز" => {"intent":"reminder","title":"اشتري خبز","date":null,"time":null,"repeat":"once","weekdays":[],"location":null,"kind":null,"times":[],"important":false,"clarify":"أي وقت بدك أذكرك؟"}
"شو الطقس" => {"intent":"unknown","title":"","date":null,"time":null,"repeat":"once","weekdays":[],"location":null,"kind":null,"times":[],"important":false,"clarify":null}`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: text },
  ];
}

const pad = (n) => String(n).padStart(2, '0');

function str(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function asTime(v) {
  const m = typeof v === 'string' ? TIME_RE.exec(v.trim()) : null;
  return m ? `${pad(Number(m[1]))}:${m[2]}` : null;
}

function asDate(v) {
  if (typeof v !== 'string' || !DATE_RE.test(v.trim())) return null;
  const s = v.trim();
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
}

function fmt(date, time) {
  const d = new Date(`${date}T00:00:00Z`);
  return `${weekdayName(date)} ${d.getUTCDate()}/${d.getUTCMonth() + 1}${time ? ` الساعة ${time}` : ''}`;
}

/** يتحقق من مخرجات النموذج ويرجع النتيجة النهائية للتطبيق. */
export function normalize(raw, now) {
  const unknown = (clarify = null) => ({ intent: 'unknown', clarify });
  if (!raw || typeof raw !== 'object') return unknown();
  const intent = INTENTS.has(raw.intent) ? raw.intent : 'unknown';
  if (intent === 'unknown') return unknown(str(raw.clarify, 160) || null);

  const title = str(raw.title, 120);
  if (!title) return unknown('شو بدك أذكرك فيه؟');
  const clarify = (q) => ({ intent: 'unknown', title, clarify: q });

  const out = {
    intent,
    title,
    important: raw.important === true,
    location: str(raw.location, 120) || null,
  };

  if (intent === 'medicine') {
    const times = [...new Set((Array.isArray(raw.times) ? raw.times : []).map(asTime).filter(Boolean))]
      .sort()
      .slice(0, 8);
    if (!times.length) return clarify('أي ساعات بتاخد الدواء؟');
    return { ...out, times, say: `دواء «${title}» كل يوم الساعة ${times.join(' و ')}` };
  }

  const date = asDate(raw.date);
  const time = asTime(raw.time);
  const repeat = REPEATS.has(raw.repeat) ? raw.repeat : 'once';
  const weekdays = [...new Set((Array.isArray(raw.weekdays) ? raw.weekdays : [])
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))].sort();

  if (intent === 'occasion') {
    if (!date) return clarify('بأي تاريخ هي المناسبة؟');
    const kind = OCCASIONS.has(raw.kind) ? raw.kind : 'other';
    return { ...out, date, kind, repeat: 'yearly', say: `مناسبة «${title}» كل سنة بتاريخ ${fmt(date)}` };
  }

  if (intent === 'task' && !date && !time) {
    return { ...out, start_local: null, repeat: 'once', say: `مهمة «${title}»` };
  }

  // تذكير أو موعد أو مهمة بموعد: لازم وقت.
  if (!time) return clarify(str(raw.clarify, 160) || 'أي ساعة بدك أذكرك؟');
  let day = date;
  if (!day) {
    // تكرار بلا تاريخ ("كل يوم الساعة 8"): نبدأ من اليوم أو غداً.
    const today = now.slice(0, 10);
    day = `${today}T${time}` > now ? today
      : new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    if (repeat === 'once') return clarify('أي يوم بدك أذكرك؟');
  }
  const start = `${day}T${time}`;
  if (repeat === 'once' && start < now) return clarify('هالوقت مضى، شو الوقت اللي بدك ياه؟');
  if (repeat === 'weekdays' && !weekdays.length) return clarify('أي أيام بالأسبوع؟');

  const every = { once: '', daily: ' كل يوم', weekly: ' كل أسبوع', monthly: ' كل شهر', yearly: ' كل سنة', weekdays: ' بأيام محددة' }[repeat];
  return {
    ...out,
    start_local: start,
    repeat,
    weekdays: repeat === 'weekdays' ? weekdays : [],
    say: `«${title}» ${fmt(day, time)}${every}`,
  };
}

/** يستدعي النموذج (llm: async (messages) => string JSON) ثم يتحقق. */
export async function interpret({ text, now, llm }) {
  const content = await llm(buildMessages(text, now));
  let raw;
  try {
    raw = JSON.parse(content);
  } catch {
    return { intent: 'unknown', clarify: null };
  }
  return normalize(raw, now);
}

/** عميل Groq (واجهة متوافقة مع OpenAI). */
export function groqLlm({ apiKey, model, fetchImpl = fetch, timeoutMs = 15_000 }) {
  return async (messages) => {
    const res = await fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0,
        max_tokens: 400,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`llm_http_${res.status}`);
    const body = await res.json();
    return body.choices?.[0]?.message?.content ?? '';
  };
}
