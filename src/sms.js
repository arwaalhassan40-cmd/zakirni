export function makeSms(cfg) {
  if (cfg.smsProvider === 'webhook') {
    if (!cfg.smsWebhookUrl) throw new Error('SMS_WEBHOOK_URL is required');
    return {
      async send(to, text) {
        const res = await fetch(cfg.smsWebhookUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.smsWebhookToken ? { authorization: `Bearer ${cfg.smsWebhookToken}` } : {}),
          },
          body: JSON.stringify({ to, text }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`sms provider answered ${res.status}`);
      },
    };
  }
  // للتطوير فقط: يطبع الرمز في السجل.
  return {
    async send(to, text) {
      console.log(`[sms:console] ${to}: ${text}`);
    },
  };
}
