-- =====================================================================
-- D.A.L. Tech — Modelo lógico de datos (PostgreSQL 16, 3FN)
-- Multi-Tenant: base de datos y esquema compartidos, columna discriminadora id_tenant
-- =====================================================================
BEGIN;

CREATE TABLE tenant (
  id_tenant         SERIAL PRIMARY KEY,
  nombre_empresa    VARCHAR(100) NOT NULL,
  rut_empresa       VARCHAR(20)  NOT NULL UNIQUE,
  plan_suscripcion  VARCHAR(50)  NOT NULL DEFAULT 'Estándar',
  prefijo_ticket    VARCHAR(4)   NOT NULL UNIQUE,
  correlativo       INTEGER      NOT NULL DEFAULT 0,
  fecha_alta        TIMESTAMP    NOT NULL DEFAULT now()
);

CREATE TABLE rol (
  id_rol      INTEGER PRIMARY KEY,
  nombre_rol  VARCHAR(50) NOT NULL UNIQUE
);
INSERT INTO rol VALUES (1,'Solicitante'),(2,'Técnico'),(3,'Jefatura'),(4,'Administrador SaaS');

CREATE TABLE usuario (
  id_usuario  SERIAL PRIMARY KEY,
  id_rol      INTEGER NOT NULL REFERENCES rol(id_rol),
  id_tenant   INTEGER REFERENCES tenant(id_tenant),          -- NULL sólo para Administrador SaaS
  nombre      VARCHAR(100) NOT NULL,
  email       VARCHAR(100) NOT NULL UNIQUE,
  password    VARCHAR(255) NOT NULL,                          -- hash Bcrypt
  activo      BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT usuario_tenant_chk CHECK ((id_rol = 4) = (id_tenant IS NULL))
);
CREATE INDEX ON usuario(id_tenant, id_rol);

CREATE TABLE servicio (
  id_servicio      SERIAL PRIMARY KEY,
  id_tenant        INTEGER NOT NULL REFERENCES tenant(id_tenant),
  nombre_servicio  VARCHAR(100) NOT NULL,
  descripcion      TEXT,
  UNIQUE (id_tenant, nombre_servicio)
);

CREATE TABLE equipo_activo (
  id_activo      SERIAL PRIMARY KEY,
  id_tenant      INTEGER NOT NULL REFERENCES tenant(id_tenant),
  nombre_activo  VARCHAR(100) NOT NULL,
  n_serie        VARCHAR(50),
  ubicacion      VARCHAR(100),
  UNIQUE (id_tenant, n_serie)
);

CREATE TYPE estado_ticket AS ENUM
  ('INGRESADO','EN_REVISION','ASIGNADO','EN_EJECUCION','PENDIENTE','RESUELTO','RECEPCION_CONFORME');
CREATE TYPE criticidad_ticket AS ENUM ('CRITICA','ALTA','MEDIA','BAJA');

CREATE TABLE ticket (
  id_ticket              SERIAL PRIMARY KEY,
  id_tenant              INTEGER NOT NULL REFERENCES tenant(id_tenant),
  codigo                 VARCHAR(20) NOT NULL UNIQUE,
  id_servicio            INTEGER NOT NULL REFERENCES servicio(id_servicio),
  id_solicitante         INTEGER NOT NULL REFERENCES usuario(id_usuario),
  id_tecnico             INTEGER REFERENCES usuario(id_usuario),
  id_activo              INTEGER REFERENCES equipo_activo(id_activo),
  titulo                 VARCHAR(150) NOT NULL,
  descripcion            TEXT,
  ubicacion              VARCHAR(100) NOT NULL,
  criticidad             criticidad_ticket NOT NULL,
  estado                 estado_ticket NOT NULL DEFAULT 'INGRESADO',
  canal                  VARCHAR(20) NOT NULL DEFAULT 'PORTAL',
  foto_url               TEXT,                                -- objeto en S3
  fecha_creacion         TIMESTAMP NOT NULL DEFAULT now(),
  fecha_limite_sla       TIMESTAMP NOT NULL,
  fecha_primer_contacto  TIMESTAMP,
  fecha_resuelto         TIMESTAMP,
  fecha_cierre           TIMESTAMP,
  causa_raiz             TEXT,
  solucion               TEXT,
  firma_digital          TEXT,                                -- Base64 PNG
  calificacion           INTEGER CHECK (calificacion BETWEEN 1 AND 10),
  CONSTRAINT resuelto_requiere_informe CHECK (estado NOT IN ('RESUELTO','RECEPCION_CONFORME') OR (causa_raiz IS NOT NULL AND solucion IS NOT NULL)),
  CONSTRAINT cierre_requiere_firma    CHECK (estado <> 'RECEPCION_CONFORME' OR (firma_digital IS NOT NULL AND calificacion IS NOT NULL)),
  CONSTRAINT asignado_requiere_tecnico CHECK (estado IN ('INGRESADO','EN_REVISION') OR id_tecnico IS NOT NULL)
);
CREATE INDEX ON ticket(id_tenant, estado);
CREATE INDEX ON ticket(id_tecnico) WHERE estado IN ('ASIGNADO','EN_EJECUCION','PENDIENTE');

CREATE TABLE pausa_ticket (
  id_pausa   SERIAL PRIMARY KEY,
  id_ticket  INTEGER NOT NULL REFERENCES ticket(id_ticket),
  motivo     VARCHAR(100) NOT NULL,
  detalle    VARCHAR(200),
  inicio     TIMESTAMP NOT NULL DEFAULT now(),
  fin        TIMESTAMP,
  CHECK (fin IS NULL OR fin >= inicio)
);
CREATE UNIQUE INDEX una_pausa_abierta ON pausa_ticket(id_ticket) WHERE fin IS NULL;

CREATE TABLE historial_estado (
  id_historial     SERIAL PRIMARY KEY,
  id_ticket        INTEGER NOT NULL REFERENCES ticket(id_ticket),
  id_usuario       INTEGER NOT NULL REFERENCES usuario(id_usuario),
  estado_anterior  estado_ticket,
  estado_nuevo     estado_ticket NOT NULL,
  nota             TEXT,
  fecha_cambio     TIMESTAMP NOT NULL DEFAULT now()
);

CREATE TABLE repuesto_erp (
  id_repuesto     SERIAL PRIMARY KEY,
  id_tenant       INTEGER NOT NULL REFERENCES tenant(id_tenant),
  sku             VARCHAR(30) NOT NULL,
  nombre          VARCHAR(150) NOT NULL,
  stock           INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  stock_minimo    INTEGER NOT NULL DEFAULT 0,
  costo_unitario  NUMERIC(12,2) NOT NULL CHECK (costo_unitario >= 0),
  UNIQUE (id_tenant, sku)
);

CREATE TABLE ticket_repuesto (
  id_ticket_repuesto  SERIAL PRIMARY KEY,
  id_ticket           INTEGER NOT NULL REFERENCES ticket(id_ticket),
  id_repuesto         INTEGER NOT NULL REFERENCES repuesto_erp(id_repuesto),
  id_usuario          INTEGER NOT NULL REFERENCES usuario(id_usuario),
  cantidad_utilizada  INTEGER NOT NULL CHECK (cantidad_utilizada > 0),
  costo_unitario      NUMERIC(12,2) NOT NULL,                  -- costo congelado al imputar
  fecha_imputacion    TIMESTAMP NOT NULL DEFAULT now()
);

-- Trazabilidad inmutable: auditoría e imputaciones no se modifican ni borran
CREATE FUNCTION bloquear_mutacion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'La tabla % es inmutable (auditoría)', TG_TABLE_NAME; END $$;
CREATE TRIGGER historial_inmutable BEFORE UPDATE OR DELETE ON historial_estado FOR EACH ROW EXECUTE FUNCTION bloquear_mutacion();
CREATE TRIGGER imputacion_inmutable BEFORE UPDATE OR DELETE ON ticket_repuesto FOR EACH ROW EXECUTE FUNCTION bloquear_mutacion();

-- Máquina de estados determinista también a nivel de base de datos
CREATE FUNCTION validar_transicion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.estado = OLD.estado THEN RETURN NEW; END IF;
  IF NOT ( (OLD.estado,NEW.estado) IN (
      ('INGRESADO','EN_REVISION'),('EN_REVISION','ASIGNADO'),('ASIGNADO','EN_EJECUCION'),
      ('EN_EJECUCION','PENDIENTE'),('PENDIENTE','EN_EJECUCION'),('EN_EJECUCION','RESUELTO'),
      ('RESUELTO','RECEPCION_CONFORME'),('RESUELTO','EN_EJECUCION')) ) THEN
    RAISE EXCEPTION 'Transición no permitida: % -> %', OLD.estado, NEW.estado;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ticket_transicion BEFORE UPDATE OF estado ON ticket FOR EACH ROW EXECUTE FUNCTION validar_transicion();

-- Aislamiento Multi-Tenant reforzado con Row Level Security (la API fija app.tenant por transacción)
ALTER TABLE ticket ENABLE ROW LEVEL SECURITY;
ALTER TABLE repuesto_erp ENABLE ROW LEVEL SECURITY;
ALTER TABLE equipo_activo ENABLE ROW LEVEL SECURITY;
ALTER TABLE servicio ENABLE ROW LEVEL SECURITY;
CREATE POLICY t_iso ON ticket        USING (id_tenant = current_setting('app.tenant', true)::int);
CREATE POLICY r_iso ON repuesto_erp  USING (id_tenant = current_setting('app.tenant', true)::int);
CREATE POLICY a_iso ON equipo_activo USING (id_tenant = current_setting('app.tenant', true)::int);
CREATE POLICY s_iso ON servicio      USING (id_tenant = current_setting('app.tenant', true)::int);

-- Vista de consumo para exportación ERP
CREATE VIEW v_consumo_erp AS
SELECT tn.rut_empresa, t.id_tenant, t.codigo AS codigo_ticket, t.estado, tr.fecha_imputacion,
       r.sku, r.nombre AS descripcion, tr.cantidad_utilizada AS cantidad, tr.costo_unitario,
       tr.cantidad_utilizada * tr.costo_unitario AS costo_total, s.nombre_servicio AS especialidad,
       u.nombre AS tecnico
FROM ticket_repuesto tr
JOIN ticket t ON t.id_ticket = tr.id_ticket
JOIN tenant tn ON tn.id_tenant = t.id_tenant
JOIN repuesto_erp r ON r.id_repuesto = tr.id_repuesto
JOIN servicio s ON s.id_servicio = t.id_servicio
JOIN usuario u ON u.id_usuario = tr.id_usuario
WHERE t.estado IN ('RESUELTO','RECEPCION_CONFORME');

COMMIT;
