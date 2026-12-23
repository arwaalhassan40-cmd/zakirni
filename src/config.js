
export function loadConfig(env = process.env) {
  const get = (k) => env[k];
  const need = (k) => {
    const v = get(k);
    if (!v) throw new Error(`missing environment variable ${k}`);
    return v;
  };
  const production = get('NODE_ENV') === 'production';
  const cfg = {
    production,
    port: Number(get('PORT') ?? 3000),
    jwtSecret: need('JWT_SECRET'),
    otpSecret: need('OTP_SECRET'),
    apiDbUrl: need('API_DATABASE_URL'),
    authDbUrl: need('AUTH_DATABASE_URL'),
    dbSsl: (get('DB_SSL') ?? 'on') === 'on',
    dbCaPath: get('DB_CA_PATH'),
    // نص الشهادة نفسه، للمنصات التي لا تدعم الملفات.
    dbCa: get('DB_CA')?.replaceAll('\\n', '\n'),
    smsProvider: get('SMS_PROVIDER') ?? 'console',
    smsWebhookUrl: get('SMS_WEBHOOK_URL'),
    smsWebhookToken: get('SMS_WEBHOOK_TOKEN'),
    trustProxy: get('TRUST_PROXY') === 'true',
    rateLimitMax: Number(get('RATE_LIMIT_MAX') ?? 120),
    otpIpLimit: Number(get('OTP_IP_LIMIT') ?? 10),
    // تخزين الملفات: Cloudflare R2 (متوافق مع S3).
    r2: {
      accountId: get('R2_ACCOUNT_ID'),
      accessKeyId: get('R2_ACCESS_KEY_ID'),
      secretAccessKey: get('R2_SECRET_ACCESS_KEY'),
      bucket: get('R2_BUCKET'),
    },
    fileMaxBytes: Number(get('FILE_MAX_BYTES') ?? 5 * 1024 * 1024),
    // سر بصمة أكواد التفعيل. تغييره يبطل كل الأكواد غير المستبدلة.
    codeSecret: need('CODE_SECRET'),
    // إشعارات الخادم: تعمل فقط إن ضُبط المتغيران معاً.
    pushDbUrl: get('PUSH_DATABASE_URL'),
    fcmServiceAccount: get('FCM_SERVICE_ACCOUNT'),
    groqApiKey: get('GROQ_API_KEY'),
    groqModel: get('GROQ_MODEL') ?? 'llama-3.3-70b-versatile',
    assistantHourlyLimit: Number(get('ASSISTANT_HOURLY_LIMIT') ?? 30),
    logger: get('LOG') !== 'off',
  };
  if (cfg.jwtSecret.length < 32 || cfg.otpSecret.length < 32 || cfg.codeSecret.length < 32) {
    throw new Error('JWT_SECRET, OTP_SECRET and CODE_SECRET must be at least 32 characters');
  }
  if (production && cfg.smsProvider === 'console') {
    throw new Error('SMS_PROVIDER=console is not allowed in production');
  }
  return cfg;
}
