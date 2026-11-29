import { Router } from 'express';
import { pool, withTenant } from '../db';
import { HttpError } from '../auth';
export const datosRouter = Router();

/** Convierte una columna timestamp a milisegundos (número) para la aplicación web. */
const MS = (col: string) => `(EXTRACT(EPOCH FROM ${col}) * 1000)::float8`;

const SQL_TENANT = `SELECT id_tenant AS id, nombre_empresa, rut_empresa, plan_suscripcion, prefijo_ticket AS prefijo,
  correlativo, ${MS('fecha_alta')} AS creado FROM tenant`;

/**
 * Carga inicial de la aplicación web: devuelve, según el rol, todo lo que la pantalla necesita
 * (organización, usuarios, servicios, equipos, bodega, tickets con pausas e historial).
 * Solicitante: sus tickets · Técnico: los asignados a él · Jefatura: toda su organización · Administrador SaaS: organizaciones y usuarios.
 */
datosRouter.get('/datos', async (req, res) => {
  const u = req.user!;
  const { rows: [yo] } = await pool.query(
    'SELECT id_usuario AS id, id_rol, id_tenant, nombre, email, activo FROM usuario WHERE id_usuario=$1', [u.id_usuario]);
  if (!yo || !yo.activo) throw new HttpError(401, 'Usuario desactivado');

  // ── Administrador SaaS: organizaciones, trabajadores y sólo el conteo de tickets ──
  if (u.id_rol === 4) {
    const tenants = (await pool.query(`${SQL_TENANT} ORDER BY id_tenant`)).rows;
    const usuarios = (await pool.query(
      'SELECT id_usuario AS id, id_rol, id_tenant, nombre, email, activo FROM usuario WHERE id_rol<>4 ORDER BY id_tenant, id_usuario')).rows;
    const tickets = (await pool.query('SELECT id_ticket AS id, id_tenant FROM ticket')).rows;
    return res.json({ me: yo, tenants, usuarios, servicios: [], activos: [], repuestos: [], tickets, historial: [], ticket_repuesto: [] });
  }

  const idT = u.id_tenant as number;
  const jefe = u.id_rol === 3;
  const out = await withTenant(idT, async c => {
    const tenants = (await c.query(`${SQL_TENANT} WHERE id_tenant=$1`, [idT])).rows;
    const usuarios = (await c.query(
      `SELECT id_usuario AS id, id_rol, id_tenant, nombre, CASE WHEN $2::boolean THEN email ELSE '' END AS email, activo
       FROM usuario WHERE id_tenant=$1 ORDER BY id_usuario`, [idT, jefe])).rows;
    const servicios = (await c.query(
      `SELECT id_servicio AS id, id_tenant, nombre_servicio, COALESCE(descripcion,'') AS descripcion
       FROM servicio WHERE id_tenant=$1 ORDER BY id_servicio`, [idT])).rows;
    const activos = (await c.query(
      `SELECT id_activo AS id, id_tenant, nombre_activo, COALESCE(n_serie,'') AS n_serie, COALESCE(ubicacion,'') AS ubicacion
       FROM equipo_activo WHERE id_tenant=$1 ORDER BY nombre_activo`, [idT])).rows;
    const filtro = u.id_rol === 1 ? 'AND t.id_solicitante=$2' : u.id_rol === 2 ? 'AND t.id_tecnico=$2' : 'AND $2::int IS NOT NULL';
    const tk = (await c.query(
      `SELECT t.id_ticket AS id, t.id_tenant, t.codigo, t.id_servicio, t.id_solicitante, t.id_tecnico, t.id_activo, t.titulo,
         COALESCE(t.descripcion,'') AS descripcion, t.ubicacion, t.criticidad::text AS criticidad, t.estado::text AS estado, t.canal,
         (t.foto_url IS NOT NULL) AS tiene_foto, (t.firma_digital IS NOT NULL) AS tiene_firma,
         ${MS('t.fecha_creacion')} AS fecha_creacion, ${MS('t.fecha_limite_sla')} AS fecha_limite_sla,
         ${MS('t.fecha_primer_contacto')} AS fecha_primer_contacto, ${MS('t.fecha_resuelto')} AS fecha_resuelto,
         ${MS('t.fecha_cierre')} AS fecha_cierre, t.causa_raiz, t.solucion, t.calificacion
       FROM ticket t WHERE t.id_tenant=$1 ${filtro} ORDER BY t.fecha_creacion DESC`, [idT, u.id_usuario])).rows;
    const ids = tk.map(t => t.id as number);

    // Bodega: Técnico y Jefatura ven todo el catálogo. El Solicitante sólo recibe (sin stock) los repuestos
    // que se usaron en sus propios tickets, para poder mostrar el detalle de la atención.
    const repuestos = u.id_rol !== 1
      ? (await c.query(
          `SELECT id_repuesto AS id, id_tenant, sku, nombre, stock, stock_minimo, costo_unitario::float8 AS costo_unitario, 'un' AS unidad
           FROM repuesto_erp WHERE id_tenant=$1 ORDER BY sku`, [idT])).rows
      : ids.length ? (await c.query(
          `SELECT id_repuesto AS id, id_tenant, sku, nombre, 0 AS stock, 0 AS stock_minimo, costo_unitario::float8 AS costo_unitario, 'un' AS unidad
           FROM repuesto_erp WHERE id_tenant=$1
             AND id_repuesto IN (SELECT id_repuesto FROM ticket_repuesto WHERE id_ticket = ANY($2::int[]))`, [idT, ids])).rows : [];

    const pausas = ids.length ? (await c.query(
      `SELECT id_ticket, motivo, COALESCE(detalle,'') AS detalle, ${MS('inicio')} AS inicio, ${MS('fin')} AS fin
       FROM pausa_ticket WHERE id_ticket = ANY($1::int[]) ORDER BY inicio`, [ids])).rows : [];
    const historial = ids.length ? (await c.query(
      `SELECT id_historial AS id, id_ticket, estado_anterior::text AS estado_anterior, estado_nuevo::text AS estado_nuevo,
         ${MS('fecha_cambio')} AS fecha_cambio, id_usuario, COALESCE(nota,'') AS nota
       FROM historial_estado WHERE id_ticket = ANY($1::int[]) ORDER BY fecha_cambio, id_historial`, [ids])).rows : [];
    const ticket_repuesto = ids.length ? (await c.query(
      `SELECT id_ticket_repuesto AS id, id_ticket, id_repuesto, cantidad_utilizada, costo_unitario::float8 AS costo_unitario,
         ${MS('fecha_imputacion')} AS fecha_imputacion, id_usuario
       FROM ticket_repuesto WHERE id_ticket = ANY($1::int[]) ORDER BY id_ticket_repuesto`, [ids])).rows : [];

    const tickets = tk.map(t => ({
      id: t.id, id_tenant: t.id_tenant, codigo: t.codigo, id_servicio: t.id_servicio, id_solicitante: t.id_solicitante,
      id_tecnico: t.id_tecnico, id_activo: t.id_activo, titulo: t.titulo, descripcion: t.descripcion, ubicacion: t.ubicacion,
      criticidad: t.criticidad, estado: t.estado, canal: t.canal,
      fecha_creacion: t.fecha_creacion, fecha_limite_sla: t.fecha_limite_sla, fecha_primer_contacto: t.fecha_primer_contacto,
      fecha_resuelto: t.fecha_resuelto, fecha_cierre: t.fecha_cierre, calificacion: t.calificacion,
      // la foto y la firma pesan: se piden al abrir el detalle del ticket (GET /api/tickets/:id)
      foto: null, tiene_foto: t.tiene_foto, firma_digital: null, tiene_firma: t.tiene_firma,
      informe: t.causa_raiz != null && t.solucion != null ? { causa: t.causa_raiz, solucion: t.solucion } : null,
      pausas: pausas.filter(p => p.id_ticket === t.id).map(p => ({ inicio: p.inicio, fin: p.fin, motivo: p.motivo, detalle: p.detalle })),
    }));
    return { tenants, usuarios, servicios, activos, repuestos, tickets, historial, ticket_repuesto };
  });
  res.json({ me: yo, ...out });
});
