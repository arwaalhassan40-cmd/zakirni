<div dir="rtl">

# ذكّرني — الخادم (API)

Node.js 20 أو أحدث + Fastify + PostgreSQL. يتصل بقاعدة البيانات بمستخدمين منفصلين: واحد للدخول (`zakkirni_auth`) وواحد للتطبيق (`zakkirni_api`) الذي تحكمه سياسات الصفوف.

## الإعداد على Aiven

1. نفّذ `scripts/schema.sql` على قاعدة `zakkirni` (إن لم تنفذه بعد).
2. أنشئ المستخدمين بكلمات سر قوية:

</div>

```sql
CREATE ROLE api_login  LOGIN PASSWORD '...' IN ROLE zakkirni_api;
CREATE ROLE auth_login LOGIN PASSWORD '...' IN ROLE zakkirni_auth;
```

<div dir="rtl">

3. انسخ `.env.example` إلى `.env` واملأه. حمّل شهادة CA من Aiven وضع مسارها في `DB_CA_PATH`.
4. `npm install` ثم `node --env-file=.env src/server.js`
5. اختبر: `curl http://localhost:3000/health`

## النشر

يحتاج منصة تشغّل Node.js كخدمة دائمة (مثل Render أو Railway أو Fly.io أو خادم VPS). لا يعمل على Cloudflare Workers ولا Pages. البناء `npm ci` والتشغيل `npm start`، والإعدادات كلها متغيرات بيئة (انظر `.env.example`). في Aiven أضف عنوان الخادم الصادر إلى قائمة العناوين المسموحة.

## رسائل التحقق (SMS)

لم يُحدد مزوّد بعد. الخادم يرسل `POST {to, text}` إلى `SMS_WEBHOOK_URL`، فيمكن ربطه بأي مزوّد عبر وسيط صغير. **اختبر وصول الرسائل إلى أرقام سورية (MTN وSyriatel) قبل الاعتماد على مزوّد.** وضع `console` يطبع الرمز بالسجل ويرفضه الخادم في الإنتاج.

## الاختبارات

تحتاج PostgreSQL محلياً. من مستخدم postgres نفّذ `scripts/setup-test-db.sh` ثم `npm test`. الاختبارات تمسح قاعدة `zk_api_test` ولا تعمل على قاعدة اسمها لا ينتهي بـ `_test`. لتغيير الاتصال: `TEST_ADMIN_URL` و`TEST_API_URL` و`TEST_AUTH_URL`.

## الواجهة

كل المسارات ما عدا `/auth/*` و`/health` تحتاج `Authorization: Bearer <access_token>`.

| المسار | الوظيفة |
|---|---|
| `POST /auth/otp/request` `{phone}` | إرسال رمز (3 كل 10 دقائق لكل رقم) |
| `POST /auth/otp/verify` `{phone, code}` | تسجيل الدخول، وينشئ الحساب أول مرة |
| `POST /auth/refresh` `{refresh_token}` | رمز جديد (القديم يبطل) |
| `POST /auth/logout` | إنهاء الجلسة |
| `GET/PATCH /me`، `PUT /me/settings`، `DELETE /me` | الملف والإعدادات وحذف الحساب |
| `GET /sync/:table?after=&limit=` | سحب التغييرات بصفحات (المؤشر `next`) |
| `POST /sync/:table` `{rows:[...]}` | دفع صفوف كاملة (حتى 200) |
| `PUT /medications/:id/stock` | تغيير كمية الدواء |
| `PUT/DELETE /logs/:kind` | تأكيد جرعة أو تذكير أو دفع فاتورة، والتراجع عنه |

جداول المزامنة: `reminders events tasks occasions debts debt_payments bills medications medication_schedules`. السحب فقط: `reminder_logs medication_logs bill_payments`. `kind` للسجلات: `reminders` أو `medications` أو `bill-payments`.

## قواعد المزامنة (مهمة لمن يربط التطبيق)

- المعرّف UUID يولده الهاتف، والخادم هو الذي يحدد `updated_at`.
- ادفع **الصف كاملاً** دائماً، لا جزءاً منه.
- الحذف = ضع `deleted_at`. يصل الحذف للأجهزة الأخرى عبر السحب.
- سجلات الجرعات والتذكيرات لا تنتقل حذوفها للأجهزة الأخرى (التراجع حذف فعلي).
- الكمية المتوفرة للدواء يحسبها الخادم من السجلات، فلا يغيّرها دفع الصف بعد إنشائه.
- المبالغ أعداد صحيحة بأجزاء المئة. العملة `SYP` أو `USD` أو `TRY` أو `EUR`.
- آخر كاتب يفوز؛ لا يوجد دمج حقول.

## حدود معروفة

- رمز الدخول القصير (15 دقيقة) يبقى صالحاً حتى ينتهي بعد تسجيل الخروج أو حذف الحساب. بعد الحذف لا يعمل على أي بيانات.
- لا يوجد بعد: حسابات الأطفال، العائلة والمشاركة، المدرسة، المساعد الذكي، الاشتراكات، إشعارات الدفع، رفع الملفات، لوحة الإدارة. القاعدة جاهزة لها.
- تنظيف رموز التحقق المنتهية يحتاج مهمة دورية: `DELETE FROM app.otp_codes WHERE expires_at < now() - interval '1 day'`.

</div>


## المساعد (`POST /assistant/parse`)

يحول جملة بالعامية السورية إلى أمر منظم (تذكير/موعد/مهمة/مناسبة/دواء). يحتاج `Authorization: Bearer` وجسم `{ "text": "...", "now": "YYYY-MM-DDTHH:mm" }` (الوقت المحلي للمستخدم).

- متغيرات: `GROQ_API_KEY` (إلزامي لتفعيله، وإلا 503)، `GROQ_MODEL` (الافتراضي llama-3.3-70b-versatile)، `ASSISTANT_HOURLY_LIMIT` (30).
- النموذج يقترح والخادم يتحقق: التواريخ، الأوقات المنتهية، الأيام، الأنواع. لا نثق بمخرجاته.
- النص لا يُسجَّل بالسجلات.
- الحد بالساعة محفوظ بذاكرة العملية، فيكفي لنسخة واحدة؛ مع عدة نسخ انقله إلى Redis أو القاعدة.
