import fs from 'fs';
import path from 'path';
import bcrypt from 'bcrypt';
import { pool } from './db';

const DIR_DB = path.resolve(__dirname, '..', 'db');
const leer = (archivo: string) => fs.readFileSync(path.join(DIR_DB, archivo), 'utf8');

/** Ejecuta un script SQL completo (varias sentencias) en una conexión propia. */
async function ejecutar(sql: string) {
  const c = await pool.connect();
  try { await c.query(sql); }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

/** Usuarios de demostración (contraseña demo123): [rol, tenant, nombre, correo] */
const USUARIOS_DEMO: [number, number | null, string, string][] = [
  [4, null, 'Administrador D.A.L. Tech', 'admin@daltech.cl'],
  [3, 1, 'Matías Olguín', 'jefatura@hospital.demo'],
  [2, 1, 'Carlos Muñoz', 'cmunoz@hospital.demo'],
  [2, 1, 'Javiera Soto', 'jsoto@hospital.demo'],
  [2, 1, 'Rodrigo Pérez', 'rperez@hospital.demo'],
  [1, 1, 'Ana Contreras', 'acontreras@hospital.demo'],
  [1, 1, 'Pedro Valdés', 'pvaldes@hospital.demo'],
];

/**
 * Primera puesta en marcha: si la base está vacía crea las tablas, la organización piloto
 * y los usuarios de demostración. Si ya hay datos, no toca nada.
 */
export async function prepararBase(): Promise<void> {
  const { rows: [r] } = await pool.query("SELECT to_regclass('public.tenant') AS t");
  if (!r.t) {
    console.log('Base vacía: creando tablas…');
    await ejecutar(leer('01_schema.sql'));
  }
  const { rows: [{ n: tenants }] } = await pool.query('SELECT count(*)::int AS n FROM tenant');
  if (tenants === 0) {
    console.log('Cargando organización piloto…');
    await ejecutar(leer('02_seed.sql'));
  }
  const { rows: [{ n: usuarios }] } = await pool.query('SELECT count(*)::int AS n FROM usuario');
  if (usuarios === 0) {
    console.log('Creando usuarios de demostración…');
    const hash = await bcrypt.hash('demo123', 10);
    for (const [rol, tenant, nombre, correo] of USUARIOS_DEMO)
      await pool.query(
        'INSERT INTO usuario(id_rol,id_tenant,nombre,email,password) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING',
        [rol, tenant, nombre, correo, hash]);
  }
}
