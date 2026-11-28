import { Router } from 'express';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { pool } from '../db';
import { firmar } from '../auth';
export const authRouter = Router();

authRouter.post('/login', async (req, res) => {
  const b = z.object({ email: z.string().email(), password: z.string().min(1) }).safeParse(req.body);
  if (!b.success) return res.status(400).json({ error: 'Datos inválidos' });
  const { rows } = await pool.query('SELECT * FROM usuario WHERE lower(email)=lower($1) AND activo', [b.data.email]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(b.data.password, u.password))) return res.status(401).json({ error: 'Credenciales inválidas' });
  const sesion = { id_usuario: u.id_usuario, id_rol: u.id_rol, id_tenant: u.id_tenant, nombre: u.nombre };
  res.json({ token: firmar(sesion), usuario: sesion });
});
