import pg from 'pg';
import { config } from './config.js';

// Les identifiants « bigint » sont rendus en nombres JavaScript (sûr jusqu'à 9 000 000 000 000 000).
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1016, (v) => (v === '{}' ? [] : v.slice(1, -1).split(',').map(Number)));   // int8[] (identifiants de messages)

export function createPool() {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    options: '-c search_path=sociax,public',
  });
  pool.on('error', (e) => console.error('[db] erreur sur une connexion inactive :', e.message));
  // Le schéma est aussi réglé à la connexion : certains hébergeurs (pgbouncer) ignorent « options ».
  pool.on('connect', (c) => { c.query('SET search_path TO sociax, public').catch(() => {}); });
  return pool;
}

// Exécute `fn` dans une transaction (tout réussit ou rien n'est enregistré).
export async function tx(pool, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch { /* connexion déjà perdue */ }
    throw e;
  } finally {
    c.release();
  }
}
