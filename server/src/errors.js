export class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}
export const bad = (code, msg) => new HttpError(400, code, msg);
export const unauthorized = (msg = 'Connexion requise') => new HttpError(401, 'unauthorized', msg);
export const forbidden = (code = 'forbidden', msg = 'Action non autorisée') => new HttpError(403, code, msg);
export const notFound = (msg = 'Introuvable') => new HttpError(404, 'not_found', msg);
export const tooMany = (msg = 'Trop de demandes, réessaie plus tard') => new HttpError(429, 'rate_limited', msg);
