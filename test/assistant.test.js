import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages, groqLlm, interpret, isNowString, normalize, weekdayName } from '../src/assistant.js';

const NOW = '2026-12-17T10:00'; // الخميس

describe('assistant.normalize', () => {
  it('موعد بوقت ومكان', () => {
    const r = normalize({ intent: 'appointment', title: 'عند الدكتور', date: '2026-12-18', time: '17:00', repeat: 'once' }, NOW);
    assert.equal(r.intent, 'appointment');
    assert.equal(r.start_local, '2026-12-18T17:00');
    assert.match(r.say, /عند الدكتور/);
  });

  it('بدون وقت يسأل ولا يخترع', () => {
    const r = normalize({ intent: 'reminder', title: 'اشتري خبز', date: null, time: null, clarify: 'أي وقت؟' }, NOW);
    assert.equal(r.intent, 'unknown');
    assert.equal(r.clarify, 'أي وقت؟');
    assert.equal(r.title, 'اشتري خبز');
  });

  it('وقت مضى لمرة واحدة يُرفض', () => {
    const r = normalize({ intent: 'reminder', title: 'x', date: '2026-12-17', time: '09:00', repeat: 'once' }, NOW);
    assert.equal(r.intent, 'unknown');
    assert.match(r.clarify, /مضى/);
  });

  it('تكرار يومي بلا تاريخ يبدأ من اليوم أو غداً', () => {
    const later = normalize({ intent: 'reminder', title: 'ماء', time: '20:00', repeat: 'daily' }, NOW);
    assert.equal(later.start_local, '2026-12-17T20:00');
    const earlier = normalize({ intent: 'reminder', title: 'ماء', time: '08:00', repeat: 'daily' }, NOW);
    assert.equal(earlier.start_local, '2026-12-18T08:00');
  });

  it('مرة واحدة بلا تاريخ تسأل عن اليوم', () => {
    const r = normalize({ intent: 'reminder', title: 'x', time: '20:00', repeat: 'once' }, NOW);
    assert.equal(r.intent, 'unknown');
    assert.match(r.clarify, /يوم/);
  });

  it('أيام محددة تحتاج أيام', () => {
    assert.equal(normalize({ intent: 'reminder', title: 'x', time: '20:00', date: '2026-12-18', repeat: 'weekdays', weekdays: [] }, NOW).intent, 'unknown');
    const ok = normalize({ intent: 'reminder', title: 'x', time: '20:00', date: '2026-12-18', repeat: 'weekdays', weekdays: [5, 5, 9, 'a', 1] }, NOW);
    assert.deepEqual(ok.weekdays, [1, 5]);
  });

  it('دواء بأوقات', () => {
    const r = normalize({ intent: 'medicine', title: 'حبة الضغط', times: ['8:00', '20:00', '8:00', 'x'] }, NOW);
    assert.deepEqual(r.times, ['08:00', '20:00']);
    assert.equal(normalize({ intent: 'medicine', title: 'x', times: [] }, NOW).intent, 'unknown');
  });

  it('مناسبة سنوية', () => {
    const r = normalize({ intent: 'occasion', title: 'عيد ميلاد ماما', date: '2027-03-03', kind: 'birthday' }, NOW);
    assert.equal(r.repeat, 'yearly');
    assert.equal(r.kind, 'birthday');
    assert.equal(normalize({ intent: 'occasion', title: 'x', date: '2027-02-30' }, NOW).intent, 'unknown');
  });

  it('مهمة بلا وقت مقبولة', () => {
    const r = normalize({ intent: 'task', title: 'ترتيب الغرفة' }, NOW);
    assert.equal(r.intent, 'task');
    assert.equal(r.start_local, null);
  });

  it('مخرجات فاسدة', () => {
    for (const bad of [null, 'x', 5, {}, { intent: 'hack' }, { intent: 'reminder', title: '' }]) {
      assert.equal(normalize(bad, NOW).intent, 'unknown');
    }
  });

  it('يقص العنوان الطويل ويتجاهل أنواعاً غير نصية', () => {
    const r = normalize({ intent: 'task', title: 'ن'.repeat(500), location: 5 }, NOW);
    assert.equal(r.title.length, 120);
    assert.equal(r.location, null);
  });
});

describe('assistant.interpret', () => {
  it('يمرر النص ويتحقق من الرد', async () => {
    let seen;
    const llm = async (messages) => {
      seen = messages;
      return JSON.stringify({ intent: 'reminder', title: 'اتصل بأبوك', date: '2026-12-17', time: '18:00', repeat: 'once' });
    };
    const r = await interpret({ text: 'ذكرني اتصل بأبوك الساعة 6', now: NOW, llm });
    assert.equal(r.start_local, '2026-12-17T18:00');
    assert.equal(seen.at(-1).content, 'ذكرني اتصل بأبوك الساعة 6');
    assert.match(seen[0].content, /الخميس/);
  });

  it('رد ليس JSON', async () => {
    const r = await interpret({ text: 'مرحبا', now: NOW, llm: async () => 'عفواً' });
    assert.equal(r.intent, 'unknown');
  });
});

describe('assistant helpers', () => {
  it('اسم اليوم والوقت المحلي', () => {
    assert.equal(weekdayName('2026-12-17'), 'الخميس');
    assert.ok(isNowString('2026-12-17T10:00'));
    assert.ok(!isNowString('2026-12-17 10:00'));
    assert.ok(!isNowString('2026-13-17T10:00'));
  });

  it('prompt يحتوي الوقت الحالي', () => {
    assert.match(buildMessages('x', NOW)[0].content, /2026-12-17T10:00/);
  });

  it('عميل Groq يرسل المفتاح ويقرأ الرد ويفشل بوضوح', async () => {
    let req;
    const ok = groqLlm({
      apiKey: 'k',
      model: 'm',
      fetchImpl: async (url, init) => {
        req = { url, init };
        return { ok: true, json: async () => ({ choices: [{ message: { content: '{"a":1}' } }] }) };
      },
    });
    assert.equal(await ok([{ role: 'user', content: 'x' }]), '{"a":1}');
    assert.match(req.url, /groq\.com/);
    assert.equal(req.init.headers.authorization, 'Bearer k');
    assert.equal(JSON.parse(req.init.body).response_format.type, 'json_object');

    const bad = groqLlm({ apiKey: 'k', model: 'm', fetchImpl: async () => ({ ok: false, status: 429 }) });
    await assert.rejects(bad([]), /llm_http_429/);
  });
});

describe('POST /assistant/parse', async () => {
  const { default: Fastify } = await import('fastify');
  const { default: assistantRoutes } = await import('../src/routes/assistant.js');
  const { errorHandler } = await import('../src/errors.js');

  async function make({ llm, limit = 30, key = 'k' } = {}) {
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    app.setErrorHandler(errorHandler);
    app.decorateRequest('userId', null);
    app.decorate('authenticate', async (req) => {
      req.userId = 'u1';
    });
    await app.register(assistantRoutes, {
      config: { groqApiKey: key, groqModel: 'm', assistantHourlyLimit: limit },
      llm,
    });
    return app;
  }
  const post = (app, payload) => app.inject({ method: 'POST', url: '/assistant/parse', payload });
  const good = async () => JSON.stringify({ intent: 'reminder', title: 'x', date: '2026-12-18', time: '10:00', repeat: 'once' });

  it('يرجع أمراً منظماً', async () => {
    const app = await make({ llm: good });
    const res = await post(app, { text: 'ذكرني بكرا', now: NOW });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().start_local, '2026-12-18T10:00');
  });

  it('يرفض وقتاً فاسداً وحقولاً زائدة ونصاً قصيراً', async () => {
    const app = await make({ llm: good });
    assert.equal((await post(app, { text: 'ذكرني', now: 'غدا' })).statusCode, 400);
    assert.equal((await post(app, { text: 'ذكرني', now: NOW, x: 1 })).statusCode, 400);
    assert.equal((await post(app, { text: 'ا', now: NOW })).statusCode, 400);
  });

  it('503 بلا مفتاح، و502 إذا فشل النموذج', async () => {
    const none = await make({ key: null });
    assert.equal((await post(none, { text: 'ذكرني بكرا', now: NOW })).statusCode, 503);
    const bad = await make({ llm: async () => { throw new Error('boom'); } });
    const res = await post(bad, { text: 'ذكرني بكرا', now: NOW });
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error, 'assistant_failed');
  });

  it('حد الاستعمال بالساعة', async () => {
    const app = await make({ llm: good, limit: 2 });
    assert.equal((await post(app, { text: 'ذكرني بكرا', now: NOW })).statusCode, 200);
    assert.equal((await post(app, { text: 'ذكرني بكرا', now: NOW })).statusCode, 200);
    assert.equal((await post(app, { text: 'ذكرني بكرا', now: NOW })).statusCode, 429);
  });
});
