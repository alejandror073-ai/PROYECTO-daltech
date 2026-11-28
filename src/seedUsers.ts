// Carga variables desde .env (Node 20.12+)
try { (process as any).loadEnvFile?.('.env'); } catch { /* sin .env: se usan variables del sistema */ }
import bcrypt from 'bcrypt';
import { pool } from './db';
(async () => {
  const h = await bcrypt.hash('demo123', 10);
  const us: [number, number | null, string, string][] = [
    [4, null, 'Administrador D.A.L. Tech', 'admin@daltech.cl'], [3, 1, 'Matías Olguín', 'jefatura@hospital.demo'],
    [2, 1, 'Carlos Muñoz', 'cmunoz@hospital.demo'], [2, 1, 'Javiera Soto', 'jsoto@hospital.demo'], [1, 1, 'Ana Contreras', 'acontreras@hospital.demo']];
  for (const [r, t, n, e] of us)
    await pool.query('INSERT INTO usuario(id_rol,id_tenant,nombre,email,password) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING', [r, t, n, e, h]);
  console.log('Usuarios demo creados (contraseña demo123)'); await pool.end();
})();
