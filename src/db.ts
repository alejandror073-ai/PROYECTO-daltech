import { Pool, PoolClient } from 'pg';
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

/** Ejecuta fn en una transacción con app.tenant fijado (Row Level Security). */
export async function withTenant<T>(idTenant: number | null, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (idTenant != null) await c.query("SELECT set_config('app.tenant', $1, true)", [String(idTenant)]);
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}
