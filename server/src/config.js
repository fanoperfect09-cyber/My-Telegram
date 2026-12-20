// Réglages du serveur : tout vient des variables d'environnement (jamais écrit dans le code).
const env = process.env;
const isProd = env.NODE_ENV === 'production';

function must(name) {
  const v = env[name];
  if (!v) throw new Error(`Variable d'environnement obligatoire manquante : ${name}`);
  return v;
}

export const config = {
  isProd,
  port: Number(env.PORT || 8080),
  host: env.HOST || '0.0.0.0',
  databaseUrl: must('DATABASE_URL'),
  dbPoolMax: Number(env.DB_POOL_MAX || 10),
  // Secret qui protège les codes SMS (HMAC). Obligatoire en production : 32 caractères ou plus.
  codePepper: isProd ? must('CODE_PEPPER') : (env.CODE_PEPPER || 'dev-only-pepper-do-not-use-in-production'),
  // « console » : affiche le code dans les journaux (développement SEULEMENT). « webhook » : envoie à ton prestataire SMS.
  smsDriver: env.SMS_DRIVER || 'console',
  smsWebhookUrl: env.SMS_WEBHOOK_URL || '',
  smsWebhookToken: env.SMS_WEBHOOK_TOKEN || '',
  // Pour les tests uniquement : renvoie le code dans la réponse. Interdit en production.
  devReturnCode: !isProd && env.DEV_RETURN_CODE === '1',
  // « listen » : PostgreSQL prévient le serveur (rapide). « poll » : le serveur interroge la base toutes les 300 ms (secours / tests).
  realtime: env.REALTIME || 'listen',
  corsOrigins: (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  storageDir: env.STORAGE_DIR || './storage',
  maxUploadBytes: Number(env.MAX_UPLOAD_BYTES || 100 * 1024 * 1024),
  sessionDays: Number(env.SESSION_DAYS || 365),
  trustProxy: env.TRUST_PROXY === '1',
  // Appels : durée de sonnerie et serveur TURN (relais audio/vidéo quand deux téléphones ne peuvent pas se joindre directement)
  callRingSeconds: Number(env.CALL_RING_SECONDS || 45),
  callGraceSeconds: Number(env.CALL_GRACE_SECONDS || 15),
  stunUrls: (env.STUN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
  turnUrls: (env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
  turnSecret: env.TURN_SECRET || '',           // le même secret que « static-auth-secret » dans coturn
  // Notifications push : « fcm » (Firebase), « memory » (tests) ou « none ».
  pushDriver: env.PUSH_DRIVER || 'none',
  pushIncludePreview: env.PUSH_INCLUDE_PREVIEW === '1',
  fcmServiceAccountFile: env.FCM_SERVICE_ACCOUNT_FILE || '',
  fcmServiceAccountJson: env.FCM_SERVICE_ACCOUNT_JSON || '',
  fcmApiBase: env.FCM_API_BASE || 'https://fcm.googleapis.com',
  fcmTokenUrl: env.FCM_TOKEN_URL || '',
  // Recherche de GIF (facultatif) : « tenor » ou « giphy » + ta clé d'API. Sans clé, seuls les GIF enregistrés / envoyés par l'utilisateur sont disponibles.
  gifProvider: env.GIF_PROVIDER || 'none',
  gifApiKey: env.GIF_API_KEY || '',
  gifApiBase: env.GIF_API_BASE || '',
  gifMaxBytes: Number(env.GIF_MAX_BYTES || 8 * 1024 * 1024),
  // Robots : adresses de webhook. Par défaut seules les adresses https publiques sont acceptées (tests : 1 autorise http et le réseau local).
  botWebhookAllowLocal: !isProd && env.BOT_WEBHOOK_ALLOW_LOCAL === '1',
  turnTtlSeconds: Number(env.TURN_TTL_SECONDS || 3600),
};

if (isProd) {
  if (config.codePepper.length < 32) throw new Error('CODE_PEPPER doit faire au moins 32 caractères en production');
  if (config.smsDriver === 'console') throw new Error('SMS_DRIVER=console est interdit en production');
  if (config.smsDriver === 'webhook' && !config.smsWebhookUrl) throw new Error('SMS_WEBHOOK_URL manquant');
}
