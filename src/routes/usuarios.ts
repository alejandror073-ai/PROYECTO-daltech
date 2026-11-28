import { Router } from 'express';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { pool, withTenant } from '../db';
import { rol, HttpError } from '../auth';
import { ACTIVOS } from '../workflow';
export const usuariosRouter = Router();

/** Jefatura gestiona su organización; el Administrador SaaS puede indicar cualquier id_tenant. */
const tenantDe = (req: any, pedido?: number | null) => {
  if (req.user.id_rol === 4) { if (!pedido) throw new HttpError(400, 'Indique id_tenant'); return pedido; }
  return req.user.id_tenant as number;
};

usuariosRouter.get('/usuarios', rol(3, 4), async (req, res) => {
  const t = req.user!.id_rol === 4 ? (req.query.id_tenant ? Number(req.query.id_tenant) : null) : req.user!.id_tenant;
  const { rows } = await pool.query(
    `SELECT id_usuario, id_rol, id_tenant, nombre, email, activo FROM usuario WHERE id_rol<>4 AND ($1::int IS NULL OR id_tenant=$1) ORDER BY id_tenant, id_rol DESC, nombre`, [t]);
  res.json(rows);
});

usuariosRouter.post('/usuarios', rol(3, 4), async (req, res) => {
  const d = z.object({ id_tenant: z.number().int().optional(), nombre: z.string().trim().min(1).max(100), email: z.string().email().max(100),
    id_rol: z.union([z.literal(1), z.literal(2), z.literal(3)]), password: z.string().min(6).max(60).default('demo123') }).parse(req.body);
  const t = tenantDe(req, d.id_tenant);
  const { rows: [u] } = await pool.query(
    'INSERT INTO usuario(id_rol,id_tenant,nombre,email,password) VALUES ($1,$2,$3,lower($4::text),$5) RETURNING id_usuario,id_rol,id_tenant,nombre,email,activo',
    [d.id_rol, t, d.nombre, d.email, await bcrypt.hash(d.password, 10)]);
  res.status(201).json(u);
});

/** Editar nombre/correo/rol o activar/desactivar, con las mismas reglas de la app. */
usuariosRouter.patch('/usuarios/:id', rol(3, 4), async (req, res) => {
  const d = z.object({ nombre: z.string().trim().min(1).max(100).optional(), email: z.string().email().optional(),
    id_rol: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(), activo: z.boolean().optional(), reset_password: z.boolean().optional() }).parse(req.body);
  const me = req.user!; const id = Number(req.params.id);
  const out = await withTenant(null, async c => {
    const { rows: [u] } = await c.query('SELECT * FROM usuario WHERE id_usuario=$1 AND id_rol<>4 FOR UPDATE', [id]);
    if (!u || (me.id_rol === 3 && u.id_tenant !== me.id_tenant)) throw new HttpError(404, 'Usuario no encontrado');
    const cambiaRol = d.id_rol != null && d.id_rol !== u.id_rol; const desactiva = d.activo === false;
    if (u.id_usuario === me.id_usuario && (cambiaRol || desactiva)) throw new HttpError(409, 'No puede desactivarse ni cambiarse el rol a sí mismo');
    if (u.id_rol === 2 && (cambiaRol || desactiva)) {
      const { rows: [{ n }] } = await c.query('SELECT count(*)::int n FROM ticket WHERE id_tecnico=$1 AND estado = ANY($2)', [id, ACTIVOS]);
      if (n) throw new HttpError(409, `El técnico tiene ${n} ticket(s) activo(s); reasígnelos primero`);
    }
    if (u.id_rol === 3 && (cambiaRol || desactiva)) {
      const { rows: [{ n }] } = await c.query('SELECT count(*)::int n FROM usuario WHERE id_tenant=$1 AND id_rol=3 AND activo AND id_usuario<>$2', [u.id_tenant, id]);
      if (!n) throw new HttpError(409, 'La organización debe conservar al menos una Jefatura activa');
    }
    const pwd = d.reset_password ? await bcrypt.hash('demo123', 10) : null;
    const { rows: [r] } = await c.query(
      `UPDATE usuario SET nombre=COALESCE($2,nombre), email=COALESCE(lower($3::text),email), id_rol=COALESCE($4,id_rol), activo=COALESCE($5,activo), password=COALESCE($6,password)
       WHERE id_usuario=$1 RETURNING id_usuario,id_rol,id_tenant,nombre,email,activo`, [id, d.nombre ?? null, d.email ?? null, d.id_rol ?? null, d.activo ?? null, pwd]);
    return r;
  });
  res.json(out);
});

/** Cualquier usuario cambia su propia contraseña. */
usuariosRouter.post('/mi-cuenta/password', async (req, res) => {
  const d = z.object({ actual: z.string(), nueva: z.string().min(6).max(60) }).parse(req.body);
  const { rows: [u] } = await pool.query('SELECT password FROM usuario WHERE id_usuario=$1', [req.user!.id_usuario]);
  if (!u || !(await bcrypt.compare(d.actual, u.password))) throw new HttpError(400, 'La contraseña actual no es correcta');
  await pool.query('UPDATE usuario SET password=$2 WHERE id_usuario=$1', [req.user!.id_usuario, await bcrypt.hash(d.nueva, 10)]);
  res.json({ ok: true });
});

/** Equipos y activos de la organización. */
const activo = z.object({ nombre_activo: z.string().trim().min(1).max(100), n_serie: z.string().trim().min(1).max(50).transform(s => s.toUpperCase()), ubicacion: z.string().trim().min(1).max(100) });
usuariosRouter.get('/activos', async (req, res) => {
  res.json(await withTenant(req.user!.id_tenant, async c => (await c.query('SELECT * FROM equipo_activo ORDER BY nombre_activo')).rows));
});
usuariosRouter.post('/activos', rol(3), async (req, res) => {
  const d = activo.parse(req.body);
  res.status(201).json(await withTenant(req.user!.id_tenant, async c => (await c.query(
    'INSERT INTO equipo_activo(id_tenant,nombre_activo,n_serie,ubicacion) VALUES ($1,$2,$3,$4) RETURNING *', [req.user!.id_tenant, d.nombre_activo, d.n_serie, d.ubicacion])).rows[0]));
});
usuariosRouter.put('/activos/:id', rol(3), async (req, res) => {
  const d = activo.parse(req.body);
  const r = await withTenant(req.user!.id_tenant, async c => (await c.query(
    'UPDATE equipo_activo SET nombre_activo=$2,n_serie=$3,ubicacion=$4 WHERE id_activo=$1 RETURNING *', [Number(req.params.id), d.nombre_activo, d.n_serie, d.ubicacion])).rows[0]);
  if (!r) throw new HttpError(404, 'Equipo no encontrado'); res.json(r);
});
usuariosRouter.delete('/activos/:id', rol(3), async (req, res) => {
  await withTenant(req.user!.id_tenant, async c => {
    const { rows: [{ n }] } = await c.query('SELECT count(*)::int n FROM ticket WHERE id_activo=$1', [Number(req.params.id)]);
    if (n) throw new HttpError(409, 'El equipo tiene tickets asociados; no se puede eliminar');
    const r = await c.query('DELETE FROM equipo_activo WHERE id_activo=$1', [Number(req.params.id)]);
    if (!r.rowCount) throw new HttpError(404, 'Equipo no encontrado');
  });
  res.status(204).end();
});
