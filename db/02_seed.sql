-- Organización piloto y especialidades (los usuarios se crean con: npm run seed:users)
INSERT INTO tenant(nombre_empresa,rut_empresa,plan_suscripcion,prefijo_ticket)
VALUES ('Hospital Dr. Franco Ravera Zunino (piloto)','76.543.210-3','Premium','HFR');
INSERT INTO servicio(id_tenant,nombre_servicio) VALUES (1,'Climatización'),(1,'Electricidad'),(1,'Gasfitería'),(1,'Redes y TI'),(1,'Infraestructura');
INSERT INTO repuesto_erp(id_tenant,sku,nombre,stock,stock_minimo,costo_unitario) VALUES
 (1,'ELE-0012','Interruptor termomagnético 2x16A',40,6,8900),(1,'ELE-0031','Tubo LED T8 18W',120,18,3200),
 (1,'CLM-0102','Filtro de aire 24x24"',30,5,15900),(1,'GAS-0215','Flexible de agua 40cm',60,9,2900);
