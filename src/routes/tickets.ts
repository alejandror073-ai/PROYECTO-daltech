import { Router } from 'express';
import { z } from 'zod';
import { PoolClient } from 'pg';
import { withTenant } from '../db';
import { rol, HttpError } from '../auth';
import { SLA_HORAS, TRANSICIONES, Accion, ACTIVOS, UMBRAL_SOBRECARGA, Criticidad } from '../workflow';
export const ticketsRouter = Router();

const nuevo = z.object({
  titulo: z.string().trim().min(1).max(150), descripcion: z.string().max(4000).optional(),
  id_servicio: z.number().int(), id_activo: z.number().int().nullable().optional(),
  ubicacion: z.string().trim().min(1).max(100), criticidad: z.enum(['CRITICA','ALTA','MEDIA','BAJA']),
  foto_url: z.string().url().optional(),
});

/** HU1 — Portal del Solicitante: crea ticket INGRESADO con código único e inicia SLA. */
ticketsRouter.post('/', rol(1), async (req, res) => {
  const d = nuevo.parse(req.body); const u = req.user!;
  const t = await withTenant(u.id_tenant, async c => {
    const s = await c.query('SELECT 1 FROM servicio WHERE id_servicio=$1', [d.id_servicio]);  // RLS limita al tenant
    if (!s.rowCount) throw new HttpError(400, 'Especialidad inválida');
    const { rows: [tn] } = await c.query('UPDATE tenant SET correlativo=correlativo+1 WHERE id_tenant=$1 RETURNING prefijo_ticket, correlativo', [u.id_tenant]);
    const codigo = `${tn.prefijo_ticket}-${String(tn.correlativo).padStart(5, '0')}`;
    const { rows: [t] } = await c.query(
      `INSERT INTO ticket(id_tenant,codigo,id_servicio,id_solicitante,id_activo,titulo,descripcion,ubicacion,criticidad,foto_url,fecha_limite_sla)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() + make_interval(hours => $11)) RETURNING *`,
      [u.id_tenant, codigo, d.id_servicio, u.id_usuario, d.id_activo ?? null, d.titulo, d.descripcion ?? null, d.ubicacion, d.criticidad, d.foto_url ?? null, SLA_HORAS[d.criticidad as Criticidad]]);
    await c.query('INSERT INTO historial_estado(id_ticket,id_usuario,estado_nuevo,nota) VALUES ($1,$2,$3,$4)', [t.id_ticket, u.id_usuario, 'INGRESADO', 'Creado desde Portal']);
    return t;
  });
  res.status(201).json(t);
});

/** Listado según rol: solicitante ve los suyos, técnico su hoja de ruta, jefatura todo el tenant. */
ticketsRouter.get('/', async (req, res) => {
  const u = req.user!;
  const filtro = u.id_rol === 1 ? 'AND t.id_solicitante=$1' : u.id_rol === 2 ? 'AND t.id_tecnico=$1' : 'AND $1::int IS NOT NULL';
  const rows = await withTenant(u.id_tenant, async c => (await c.query(
    `SELECT t.*, s.nombre_servicio, tec.nombre AS tecnico,
       EXTRACT(EPOCH FROM (COALESCE(t.fecha_resuelto, now()) - t.fecha_creacion))*1000
       - COALESCE((SELECT SUM(EXTRACT(EPOCH FROM (COALESCE(p.fin, COALESCE(t.fecha_resuelto, now())) - p.inicio))*1000) FROM pausa_ticket p WHERE p.id_ticket=t.id_ticket),0) AS sla_consumido_ms
     FROM ticket t JOIN servicio s USING (id_servicio) LEFT JOIN usuario tec ON tec.id_usuario=t.id_tecnico
     WHERE TRUE ${filtro} ORDER BY t.fecha_creacion DESC`, [u.id_usuario])).rows);
  res.json(rows.map(t => ({ ...t, sla_total_ms: SLA_HORAS[t.criticidad as Criticidad] * 3600e3 })));
});

ticketsRouter.get('/:id', async (req, res) => {
  const u = req.user!; const id = Number(req.params.id);
  const out = await withTenant(u.id_tenant, async c => {
    const { rows: [t] } = await c.query('SELECT * FROM ticket WHERE id_ticket=$1', [id]);
    if (!t) throw new HttpError(404, 'Ticket no encontrado');
    if ((u.id_rol === 1 && t.id_solicitante !== u.id_usuario) || (u.id_rol === 2 && t.id_tecnico !== u.id_usuario)) throw new HttpError(403, 'Sin acceso a este ticket');
    const hist = (await c.query('SELECT h.*, us.nombre FROM historial_estado h JOIN usuario us USING (id_usuario) WHERE id_ticket=$1 ORDER BY fecha_cambio', [id])).rows;
    const pausas = (await c.query('SELECT * FROM pausa_ticket WHERE id_ticket=$1 ORDER BY inicio', [id])).rows;
    const insumos = (await c.query('SELECT tr.*, r.sku, r.nombre FROM ticket_repuesto tr JOIN repuesto_erp r USING (id_repuesto) WHERE id_ticket=$1', [id])).rows;
    return { ...t, historial: hist, pausas, insumos };
  });
  res.json(out);
});

const payloads: Record<Accion, z.ZodTypeAny> = {
  revisar: z.object({ id_servicio: z.number().int().optional(), criticidad: z.enum(['CRITICA','ALTA','MEDIA','BAJA']).optional() }),
  asignar: z.object({ id_tecnico: z.number().int() }),
  iniciar: z.object({}), reanudar: z.object({}),
  pausar: z.object({ motivo: z.string().min(1).max(100), detalle: z.string().max(200).optional() }),
  resolver: z.object({ causa_raiz: z.string().trim().min(1), solucion: z.string().trim().min(1) }),
  conformar: z.object({ firma_digital: z.string().startsWith('data:image/png;base64,'), calificacion: z.number().int().min(1).max(10) }),
  rechazar: z.object({ motivo: z.string().trim().min(1) }),
};

/** Transiciones del workflow: POST /tickets/:id/acciones/:accion */
ticketsRouter.post('/:id/acciones/:accion', async (req, res) => {
  const accion = req.params.accion as Accion; const regla = TRANSICIONES[accion];
  if (!regla) return res.status(404).json({ error: 'Acción desconocida' });
  const u = req.user!; const p = payloads[accion].parse(req.body ?? {});
  const t = await withTenant(u.id_tenant, async c => {
    const { rows: [t] } = await c.query('SELECT * FROM ticket WHERE id_ticket=$1 FOR UPDATE', [Number(req.params.id)]);
    if (!t) throw new HttpError(404, 'Ticket no encontrado');
    if (u.id_rol !== regla.rol) throw new HttpError(403, 'Su rol no permite esta acción');
    if (!regla.desde.includes(t.estado)) throw new HttpError(409, `Transición no permitida desde ${t.estado}`);
    if (regla.rol === 2 && t.id_tecnico !== u.id_usuario) throw new HttpError(403, 'Sólo el técnico asignado');
    if (regla.rol === 1 && t.id_solicitante !== u.id_usuario) throw new HttpError(403, 'Sólo el solicitante');
    let nota = '';
    switch (accion) {
      case 'revisar':
        await c.query('UPDATE ticket SET id_servicio=COALESCE($2,id_servicio), criticidad=COALESCE($3,criticidad), fecha_limite_sla = CASE WHEN $3::criticidad_ticket IS NULL THEN fecha_limite_sla ELSE fecha_creacion + make_interval(hours => $4) END WHERE id_ticket=$1',
          [t.id_ticket, p.id_servicio ?? null, p.criticidad ?? null, p.criticidad ? SLA_HORAS[p.criticidad as Criticidad] : 0]); break;
      case 'asignar': {
        const { rows: [tec] } = await c.query('SELECT id_usuario, nombre FROM usuario WHERE id_usuario=$1 AND id_rol=2 AND id_tenant=$2 AND activo', [p.id_tecnico, u.id_tenant]);
        if (!tec) throw new HttpError(400, 'Técnico inválido');
        const { rows: [{ n }] } = await c.query('SELECT count(*)::int n FROM ticket WHERE id_tecnico=$1 AND estado = ANY($2)', [tec.id_usuario, ACTIVOS]);
        await c.query('UPDATE ticket SET id_tecnico=$2 WHERE id_ticket=$1', [t.id_ticket, tec.id_usuario]);
        nota = `Asignado a ${tec.nombre}${n >= UMBRAL_SOBRECARGA ? ' (SOBRECARGADO)' : ''}`; break; }
      case 'iniciar': await c.query('UPDATE ticket SET fecha_primer_contacto=COALESCE(fecha_primer_contacto, now()) WHERE id_ticket=$1', [t.id_ticket]); break;
      case 'pausar': await c.query('INSERT INTO pausa_ticket(id_ticket,motivo,detalle) VALUES ($1,$2,$3)', [t.id_ticket, p.motivo, p.detalle ?? null]); nota = 'Pausa: ' + p.motivo; break;
      case 'reanudar': await c.query('UPDATE pausa_ticket SET fin=now() WHERE id_ticket=$1 AND fin IS NULL', [t.id_ticket]); break;
      case 'resolver': await c.query('UPDATE ticket SET causa_raiz=$2, solucion=$3, fecha_resuelto=now() WHERE id_ticket=$1', [t.id_ticket, p.causa_raiz, p.solucion]); break;
      case 'conformar': await c.query('UPDATE ticket SET firma_digital=$2, calificacion=$3, fecha_cierre=now() WHERE id_ticket=$1', [t.id_ticket, p.firma_digital, p.calificacion]); nota = `Nota ${p.calificacion}/10`; break;
      case 'rechazar': nota = 'No conforme: ' + p.motivo; break;
    }
    // el UPDATE de estado pasa además por el trigger validar_transicion() en la BD
    // (rechazar limpia el informe en el mismo UPDATE para cumplir el CHECK resuelto_requiere_informe)
    const extra = accion === 'rechazar' ? ', fecha_resuelto=NULL, causa_raiz=NULL, solucion=NULL' : '';
    const { rows: [nuevo] } = await c.query(`UPDATE ticket SET estado=$2${extra} WHERE id_ticket=$1 RETURNING *`, [t.id_ticket, regla.hacia]);
    await c.query('INSERT INTO historial_estado(id_ticket,id_usuario,estado_anterior,estado_nuevo,nota) VALUES ($1,$2,$3,$4,$5)', [t.id_ticket, u.id_usuario, t.estado, regla.hacia, nota]);
    return nuevo;
  });
  res.json(t);
});

/** HU2 — imputación de insumos desde terreno (descuenta stock de forma atómica). */
ticketsRouter.post('/:id/insumos', rol(2), async (req, res) => {
  const p = z.object({ id_repuesto: z.number().int(), cantidad: z.number().int().positive() }).parse(req.body); const u = req.user!;
  const r = await withTenant(u.id_tenant, async (c: PoolClient) => {
    const { rows: [t] } = await c.query('SELECT * FROM ticket WHERE id_ticket=$1 FOR UPDATE', [Number(req.params.id)]);
    if (!t || t.id_tecnico !== u.id_usuario) throw new HttpError(403, 'Sólo el técnico asignado');
    if (!['EN_EJECUCION', 'PENDIENTE'].includes(t.estado)) throw new HttpError(409, 'El ticket no está en ejecución');
    const { rows: [rep] } = await c.query('UPDATE repuesto_erp SET stock=stock-$2 WHERE id_repuesto=$1 AND stock>=$2 RETURNING *', [p.id_repuesto, p.cantidad]);
    if (!rep) throw new HttpError(409, 'Stock insuficiente o repuesto inválido');
    const { rows: [imp] } = await c.query('INSERT INTO ticket_repuesto(id_ticket,id_repuesto,id_usuario,cantidad_utilizada,costo_unitario) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [t.id_ticket, rep.id_repuesto, u.id_usuario, p.cantidad, rep.costo_unitario]);
    await c.query('INSERT INTO historial_estado(id_ticket,id_usuario,estado_anterior,estado_nuevo,nota) VALUES ($1,$2,$3,$3,$4)', [t.id_ticket, u.id_usuario, t.estado, `Imputa ${p.cantidad} x ${rep.sku}`]);
    return imp;
  });
  res.status(201).json(r);
});
