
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
    groqApiKey: get('GROQ_API_KEY'),
    groqModel: get('GROQ_MODEL') ?? 'llama-3.3-70b-versatile',
    assistantHourlyLimit: Number(get('ASSISTANT_HOURLY_LIMIT') ?? 30),
    logger: get('LOG') !== 'off',
  };
  if (cfg.jwtSecret.length < 32 || cfg.otpSecret.length < 32) {
    throw new Error('JWT_SECRET and OTP_SECRET must be at least 32 characters');
  }
  if (production && cfg.smsProvider === 'console') {
    throw new Error('SMS_PROVIDER=console is not allowed in production');
  }
  return cfg;
}
