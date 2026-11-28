import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

export interface Sesion { id_usuario: number; id_rol: number; id_tenant: number | null; nombre: string; }
declare global { namespace Express { interface Request { user?: Sesion } } }

const SECRET = process.env.JWT_SECRET || 'dev-secret';
export const firmar = (s: Sesion) => jwt.sign(s, SECRET, { expiresIn: '8h' });

/** Valida JWT (sesión stateless) y expone id_usuario, id_rol (RBAC) e id_tenant. */
export function autenticar(req: Request, res: Response, next: NextFunction) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'Token requerido' });
  try { req.user = jwt.verify(h.slice(7), SECRET) as Sesion; next(); }
  catch { res.status(401).json({ error: 'Token inválido o expirado' }); }
}
export const rol = (...roles: number[]) => (req: Request, res: Response, next: NextFunction) =>
  req.user && roles.includes(req.user.id_rol) ? next() : res.status(403).json({ error: 'Rol sin permiso' });

export class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }
