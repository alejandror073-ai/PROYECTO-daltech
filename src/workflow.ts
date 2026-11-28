/** Motor determinista del ciclo de vida de 7 estados y reglas SLA. */
export type Estado = 'INGRESADO'|'EN_REVISION'|'ASIGNADO'|'EN_EJECUCION'|'PENDIENTE'|'RESUELTO'|'RECEPCION_CONFORME';
export type Criticidad = 'CRITICA'|'ALTA'|'MEDIA'|'BAJA';
export const SLA_HORAS: Record<Criticidad, number> = { CRITICA: 2, ALTA: 8, MEDIA: 24, BAJA: 72 };
export const ACTIVOS: Estado[] = ['ASIGNADO','EN_EJECUCION','PENDIENTE'];
export const UMBRAL_SOBRECARGA = 4;

export type Accion = 'revisar'|'asignar'|'iniciar'|'pausar'|'reanudar'|'resolver'|'conformar'|'rechazar';
export const TRANSICIONES: Record<Accion, { desde: Estado[]; hacia: Estado; rol: number }> = {
  revisar:   { desde: ['INGRESADO'],               hacia: 'EN_REVISION',        rol: 3 },
  asignar:   { desde: ['EN_REVISION','ASIGNADO'],  hacia: 'ASIGNADO',           rol: 3 },
  iniciar:   { desde: ['ASIGNADO'],                hacia: 'EN_EJECUCION',       rol: 2 },
  pausar:    { desde: ['EN_EJECUCION'],            hacia: 'PENDIENTE',          rol: 2 },
  reanudar:  { desde: ['PENDIENTE'],               hacia: 'EN_EJECUCION',       rol: 2 },
  resolver:  { desde: ['EN_EJECUCION'],            hacia: 'RESUELTO',           rol: 2 },
  conformar: { desde: ['RESUELTO'],                hacia: 'RECEPCION_CONFORME', rol: 1 },
  rechazar:  { desde: ['RESUELTO'],                hacia: 'EN_EJECUCION',       rol: 1 },
};

/** Tiempo SLA consumido (ms) descontando pausas justificadas. */
export function slaConsumido(creacion: Date, fin: Date, pausas: { inicio: Date; fin: Date | null }[]) {
  const pausado = pausas.reduce((a, p) => a + ((p.fin ?? fin).getTime() - p.inicio.getTime()), 0);
  return Math.max(0, fin.getTime() - creacion.getTime() - pausado);
}
