import { Router } from 'express';
import { z } from 'zod';
import * as XLSX from 'xlsx';
import bcrypt from 'bcrypt';
import { pool, withTenant } from '../db';
import { rol, HttpError } from '../auth';
import { ACTIVOS, UMBRAL_SOBRECARGA } from '../workflow';
export const gestionRouter = Router();

/** HU3 — carga laboral de técnicos con alerta de sobrecarga (Consola Maestra). */
gestionRouter.get('/tecnicos/carga', rol(3), async (req, res) => {
  const rows = await withTenant(req.user!.id_tenant, async c => (await c.query(
    `SELECT u.id_usuario, u.nombre, count(t.id_ticket)::int AS activos
     FROM usuario u LEFT JOIN ticket t ON t.id_tecnico=u.id_usuario AND t.estado = ANY($2)
     WHERE u.id_tenant=$1 AND u.id_rol=2 AND u.activo GROUP BY u.id_usuario ORDER BY activos`, [req.user!.id_tenant, ACTIVOS])).rows);
  res.json(rows.map(r => ({ ...r, sobrecargado: r.activos >= UMBRAL_SOBRECARGA })));
});

gestionRouter.get('/repuestos', rol(2, 3), async (req, res) => {
  res.json(await withTenant(req.user!.id_tenant, async c => (await c.query('SELECT * FROM repuesto_erp ORDER BY sku')).rows));
});
gestionRouter.post('/repuestos/:id/ingreso', rol(3), async (req, res) => {
  const { cantidad } = z.object({ cantidad: z.number().int().positive() }).parse(req.body);
  const r = await withTenant(req.user!.id_tenant, async c => (await c.query('UPDATE repuesto_erp SET stock=stock+$2 WHERE id_repuesto=$1 RETURNING *', [Number(req.params.id), cantidad])).rows[0]);
  if (!r) throw new HttpError(404, 'Repuesto no encontrado');
  res.json(r);
});

/** Importación masiva de insumos (filas ya leídas desde Excel/CSV en el cliente). Todo o nada, en una transacción. */
gestionRouter.post('/repuestos/importar', rol(3), async (req, res) => {
  const fila = z.object({ sku: z.string().trim().min(1).max(30).transform(s => s.toUpperCase()), nombre: z.string().trim().max(150).optional(),
    stock: z.number().int().min(0).optional(), stock_minimo: z.number().int().min(0).optional(), costo_unitario: z.number().min(0).optional() });
  const d = z.object({ modo: z.enum(['sumar', 'reemplazar']), filas: z.array(fila).min(1).max(20000) }).parse(req.body);
  if (new Set(d.filas.map(f => f.sku)).size !== d.filas.length) throw new HttpError(400, 'Hay SKU repetidos en el archivo');
  const t = req.user!.id_tenant;
  const r = await withTenant(t, async c => {
    let nuevos = 0, actualizados = 0;
    for (const f of d.filas) {
      const { rows: [ex] } = await c.query('SELECT id_repuesto FROM repuesto_erp WHERE sku=$1 FOR UPDATE', [f.sku]);
      if (ex) {
        await c.query(`UPDATE repuesto_erp SET nombre=COALESCE(NULLIF($2,''),nombre), stock_minimo=COALESCE($3,stock_minimo), costo_unitario=COALESCE($4,costo_unitario),
          stock = CASE WHEN $5::int IS NULL THEN stock WHEN $6 THEN stock + $5 ELSE $5 END WHERE id_repuesto=$1`,
          [ex.id_repuesto, f.nombre ?? null, f.stock_minimo ?? null, f.costo_unitario ?? null, f.stock ?? null, d.modo === 'sumar']);
        actualizados++;
      } else {
        if (!f.nombre || f.costo_unitario == null) throw new HttpError(400, `El SKU nuevo ${f.sku} requiere descripción y costo`);
        await c.query('INSERT INTO repuesto_erp(id_tenant,sku,nombre,stock,stock_minimo,costo_unitario) VALUES ($1,$2,$3,$4,$5,$6)',
          [t, f.sku, f.nombre, f.stock ?? 0, f.stock_minimo ?? 0, f.costo_unitario]);
        nuevos++;
      }
    }
    return { nuevos, actualizados };
  });
  res.json(r);
});

/** HU4 — exportación estructurada para ERP (CSV ; / Excel / JSON). Sin conexión en caliente al ERP. */
gestionRouter.get('/export/consumos/:fmt', rol(3), async (req, res) => {
  const rows = (await pool.query('SELECT * FROM v_consumo_erp WHERE id_tenant=$1 ORDER BY fecha_imputacion', [req.user!.id_tenant])).rows
    .map(({ id_tenant, ...r }) => r);
  const fecha = new Date().toISOString().slice(0, 10);
  switch (req.params.fmt) {
    case 'json': return res.json({ generado: new Date().toISOString(), registros: rows });
    case 'csv': {
      const cols = rows.length ? Object.keys(rows[0]) : [];
      const cel = (v: unknown) => { const s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="consumo_erp_${fecha}.csv"`);
      return res.send('﻿' + [cols.join(';'), ...rows.map(r => cols.map(c => cel((r as any)[c])).join(';'))].join('\r\n'));
    }
    case 'xlsx': {
      const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Consumos');
      res.setHeader('Content-Disposition', `attachment; filename="consumo_erp_${fecha}.xlsx"`);
      res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      return res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
    }
    default: throw new HttpError(400, 'Formato no soportado (csv, xlsx, json)');
  }
});

/** KPI SMART del periodo (MTTR críticos, % incumplimiento SLA, CSAT). */
gestionRouter.get('/kpi', rol(3), async (req, res) => {
  const desde = req.query.desde ? new Date(String(req.query.desde)) : new Date(Date.now() - 30 * 864e5);
  const hasta = req.query.hasta ? new Date(String(req.query.hasta)) : new Date();
  const { rows: [k] } = await pool.query(
    `WITH base AS (
       SELECT t.*, EXTRACT(EPOCH FROM (COALESCE(t.fecha_resuelto, now()) - t.fecha_creacion))/3600
         - COALESCE((SELECT SUM(EXTRACT(EPOCH FROM (COALESCE(p.fin, COALESCE(t.fecha_resuelto, now())) - p.inicio)))/3600 FROM pausa_ticket p WHERE p.id_ticket=t.id_ticket),0) AS horas,
         CASE t.criticidad WHEN 'CRITICA' THEN 2 WHEN 'ALTA' THEN 8 WHEN 'MEDIA' THEN 24 ELSE 72 END AS limite
       FROM ticket t WHERE t.id_tenant=$1)
     SELECT
       (SELECT avg(horas) FROM base WHERE criticidad='CRITICA' AND fecha_resuelto BETWEEN $2 AND $3) AS mttr_criticos_h,
       (SELECT 100.0*count(*) FILTER (WHERE horas>limite)/NULLIF(count(*),0) FROM base WHERE fecha_creacion BETWEEN $2 AND $3) AS incumplimiento_sla_pct,
       (SELECT avg(calificacion) FROM base WHERE fecha_cierre BETWEEN $2 AND $3) AS csat,
       (SELECT count(*) FROM base WHERE fecha_creacion BETWEEN $2 AND $3)::int AS tickets_periodo`, [req.user!.id_tenant, desde, hasta]);
  res.json({ desde, hasta, ...k, metas: { mttr_criticos_h: 4, incumplimiento_sla_pct: 5, disponibilidad_pct: 99.9, adopcion_pct: 95, trazabilidad_pct: 100 } });
});

/** Onboarding de organización por RUT (Administrador SaaS). */
function rutValido(rut: string) {
  const m = rut.replace(/[.\s]/g, '').toUpperCase().match(/^(\d{7,8})-?([\dK])$/); if (!m) return false;
  let s = 0, f = 2; for (const d of m[1].split('').reverse()) { s += Number(d) * f; f = f === 7 ? 2 : f + 1; }
  const r = 11 - (s % 11); return (r === 11 ? '0' : r === 10 ? 'K' : String(r)) === m[2];
}
const SERVICIOS_BASE = ['Climatización', 'Electricidad', 'Gasfitería', 'Redes y TI', 'Infraestructura'];
gestionRouter.post('/tenants', rol(4), async (req, res) => {
  const d = z.object({ nombre_empresa: z.string().min(1).max(100), rut_empresa: z.string().refine(rutValido, 'RUT inválido'),
    plan_suscripcion: z.enum(['Estándar', 'Premium']), prefijo_ticket: z.string().regex(/^[A-Z]{2,4}$/),
    jefatura_nombre: z.string().trim().min(1).max(100).optional(), jefatura_email: z.string().email().max(100).optional() }).parse(req.body);
  // La organización, sus especialidades base y su Jefatura inicial se crean juntas (todo o nada)
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows: [t] } = await c.query('INSERT INTO tenant(nombre_empresa,rut_empresa,plan_suscripcion,prefijo_ticket) VALUES ($1,$2,$3,$4) RETURNING *',
      [d.nombre_empresa, d.rut_empresa, d.plan_suscripcion, d.prefijo_ticket]);
    await c.query("SELECT set_config('app.tenant', $1, true)", [String(t.id_tenant)]);
    for (const n of SERVICIOS_BASE) await c.query('INSERT INTO servicio(id_tenant,nombre_servicio) VALUES ($1,$2)', [t.id_tenant, n]);
    if (d.jefatura_nombre && d.jefatura_email)
      await c.query('INSERT INTO usuario(id_rol,id_tenant,nombre,email,password) VALUES (3,$1,$2,lower($3::text),$4)',
        [t.id_tenant, d.jefatura_nombre, d.jefatura_email, await bcrypt.hash('demo123', 10)]);
    await c.query('COMMIT');
    res.status(201).json(t);
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
});
