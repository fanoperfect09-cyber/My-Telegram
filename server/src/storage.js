import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

// Stockage des fichiers sur disque (+ ligne dans la table « media »). Pour de gros volumes : remplacer par un stockage S3 compatible.
export function createStorage(pool) {
  const root = path.resolve(config.storageDir);
  fs.mkdirSync(root, { recursive: true });
  async function storeMedia({ uploaderId, kind, mime, body, name, width, height, duration_ms }) {
    const id = crypto.randomUUID();
    const key = `${id.slice(0, 2)}/${id}`;                      // pas de nom venant de l'utilisateur dans le chemin
    const full = path.join(root, key);
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    await fs.promises.writeFile(full, body, { flag: 'wx' });
    await pool.query(
      `INSERT INTO media (id, uploader_id, kind, mime_type, size_bytes, storage_key, sha256, file_name, width, height, duration_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, uploaderId, kind, mime, body.length, key, crypto.createHash('sha256').update(body).digest(), name || null, width || null, height || null, duration_ms || null]);
    return id;
  }
  return { root, storeMedia };
}
