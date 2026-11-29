// Carga variables desde .env (Node 20.12+)
try { (process as any).loadEnvFile?.('.env'); } catch { /* sin .env: se usan variables del sistema */ }
import { timingSafeEqual } from 'crypto';
import express, { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { ZodError } from 'zod';
import { autenticar, HttpError } from './auth';
import { authRouter } from './routes/auth';
import { ticketsRouter } from './routes/tickets';
import { gestionRouter } from './routes/gestion';
import { usuariosRouter } from './routes/usuarios';
import { datosRouter } from './routes/datos';
import { prepararBase } from './bootstrap';
import { pool } from './db';

const app = express();
app.use(helmet());
app.use(cors({ origin: process.env.CORS_ORIGIN?.split(',') ?? false }));
app.use(express.json({ limit: '2mb' }));                       // firmas Base64

app.get('/api/health', async (_req, res) => { await pool.query('SELECT 1'); res.json({ ok: true }); });
// ── Monitoreo para el Hub D.A.L. Tech ─────────────────────────────────────
// El Hub consulta esta ruta con el "código de conexión" (cabecera x-daltech-key).
const MONITOR_KEY = process.env.DALTECH_MONITOR_KEY || '';
function codigoValido(enviado: string): boolean {
  if (!MONITOR_KEY) return false;
  const a = Buffer.from(enviado);
  const b = Buffer.from(MONITOR_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}
let ultimoCpu = process.cpuUsage();
let ultimoCpuMs = Date.now();
function cpuPct(): number {
  const ahora = Date.now();
  const uso = process.cpuUsage(ultimoCpu);
  const transcurridoMs = ahora - ultimoCpuMs;
  ultimoCpu = process.cpuUsage();
  ultimoCpuMs = ahora;
  if (transcurridoMs <= 0) return 0;
  return Math.min(100, Math.round(((uso.user + uso.system) / 1000 / transcurridoMs) * 100));
}
app.get('/api/monitor/status', async (req, res) => {
  if (!codigoValido(String(req.header('x-daltech-key') ?? ''))) {
    return res.status(401).json({ ok: false, error: 'Código de conexión inválido' });
  }
  const t0 = Date.now();
  let dbOk = true;
  try { await pool.query('SELECT 1'); } catch { dbOk = false; }
  const mem = process.memoryUsage();
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    db: dbOk ? 'ok' : 'error',
    dbLatencyMs: Date.now() - t0,
    uptimeSec: Math.round(process.uptime()),
    cpuPct: cpuPct(),
    ramPct: Math.round((mem.heapUsed / mem.heapTotal) * 100),
    memoryMb: Math.round(mem.rss / 1048576),
    node: process.version,
    time: new Date().toISOString(),
  });
});

app.use('/api/auth', authRouter);
app.use('/api/tickets', autenticar, ticketsRouter);
app.use('/api', autenticar, datosRouter);
app.use('/api', autenticar, gestionRouter);
app.use('/api', autenticar, usuariosRouter);

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) return res.status(400).json({ error: 'Datos inválidos', detalle: err.issues });
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  const pg = err as { code?: string; message?: string };
  if (pg.code === 'P0001') return res.status(409).json({ error: pg.message });    // RAISE de triggers
  if (pg.code === '23505') return res.status(409).json({ error: 'Registro duplicado' });
  console.error(err); res.status(500).json({ error: 'Error interno' });
});

const port = Number(process.env.PORT || 3000);
// Prepara la base (tablas y datos demo la primera vez) y luego atiende peticiones
prepararBase()
  .catch(e => console.error('No se pudo preparar la base de datos:', e))
  .finally(() => app.listen(port, () => console.log(`API D.A.L. Tech escuchando en :${port}`)));
