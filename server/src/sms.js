import { config } from './config.js';

// Envoi du code par SMS. Le prestataire n'est pas encore choisi : « webhook » envoie
// {to, text} à une adresse que tu configures (ton prestataire ou une petite passerelle).
export async function sendSms(to, text) {
  if (config.smsDriver === 'console') {
    console.log(`[sms:console] à ${to} : ${text}`);
    return;
  }
  if (config.smsDriver === 'webhook') {
    const r = await fetch(config.smsWebhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(config.smsWebhookToken ? { authorization: `Bearer ${config.smsWebhookToken}` } : {}) },
      body: JSON.stringify({ to, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`prestataire SMS : HTTP ${r.status}`);
    return;
  }
  throw new Error(`SMS_DRIVER inconnu : ${config.smsDriver}`);
}
