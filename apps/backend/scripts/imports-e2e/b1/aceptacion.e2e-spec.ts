/* eslint-disable @typescript-eslint/no-explicit-any */
import { clientesAlegra, clientesPropios, delimitado, excel, excelViejo, filasProducto, hojaProductos, hojaProveedores, hojaVentas, leerExcel, productosSiigo, ruido, type Celda } from './archivos';
import { cortarCarga } from './corte';
import { anotarEvidencia, espera, levantar, sha256, type EntornoB1 } from './entorno';
import { Base, crearPersona, crearTienda, exigirCuadre, exigirInventario, Importacion, type Archivo, type Tienda } from './tienda';

/**
 * u6-qa1 · aceptación de la entrega básica (ODD §18.4; D21; S26, S27).
 *
 * Como dueño de una tienda que viene de otro sistema, quiero subir mis
 * productos, clientes y proveedores en Excel y ver cuáles ya tengo, para
 * empezar a trabajar en Vendix sin digitarlos y sin dañar lo que ya había.
 *
 * Pasos en pantalla: Configuración → Importación inteligente → subir el
 * archivo → Revisar → Cargar → el recuento cuadra → Descargar el original.
 *
 * Todas las cifras esperadas están escritas a mano desde el archivo.
 */
describe('B1 · archivos realistas', () => {
  let e: EntornoB1;
  beforeAll(async () => {
    e = await levantar();
  });
  afterAll(async () => e?.cerrar());

  const nueva = async (o: Parameters<typeof crearTienda>[1] = {}): Promise<{ t: Tienda; base: Base }> => {
    const t = await crearTienda(e, o);
    return { t, base: new Base(e, t) };
  };
  const abrir = async (t: Tienda, ...archivos: { nombre: string; contenido: Buffer }[]): Promise<Importacion> => {
    const imp = await new Importacion(e, t).crear();
    for (const a of archivos) await imp.subir(a);
    await imp.analizar();
    return imp;
  };
  const anotar = (caso: string, imp: Importacion, mas: Record<string, unknown> = {}): void =>
    anotarEvidencia(caso, { estado: imp.vista.status, recuento: imp.vista.tally?.total, tiempos_ms: imp.tiempos, ...mas });

  it('C01 · productos de Siigo: títulos arriba, categorías y marca nuevas creadas', async () => {
    const { t, base } = await nueva();
    const archivo = await productosSiigo(7);
    const imp = await abrir(t, archivo);
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 7, created: 7 });
    expect(await base.productos()).toBe(7);
    expect((await e.sql.query('SELECT name FROM categories WHERE store_id = $1 ORDER BY name', [t.store_id])).rows.map((r) => r.name)).toEqual(['Abarrotes', 'Aseo', 'Bebidas']);
    expect((await e.sql.query('SELECT name FROM brands WHERE store_id = $1', [t.store_id])).rows.map((r) => r.name)).toEqual(['Granero']);
    const p = (await e.sql.query('SELECT base_price::float8 AS precio, cost_price::float8 AS costo FROM products WHERE store_id = $1 AND sku = $2', [t.store_id, 'SG-0001'])).rows[0];
    expect(p).toEqual({ precio: 4500.5, costo: 3100.25 });

    // El original se descarga idéntico, también para el dueño que vuelve después.
    const original = await imp.exigir('GET', `/sources/${imp.vista.sources[0].source_id}/original`);
    expect(sha256(original.raw)).toBe(sha256(archivo.contenido));
    expect(imp.vista.sources[0].original).toBe('kept');
    anotar('C01', imp, { original_identico: true });
  });

  it('C00 · crear la importación y subir el archivo un momento después, como la pantalla (5 veces)', async () => {
    const { t } = await nueva();
    const visto: unknown[] = [];
    for (let i = 0; i < 5; i++) {
      const imp = await new Importacion(e, t).crear();
      await espera(500); // la pantalla navega a la importación antes de subir
      const { rows } = await e.sql.query('SELECT status, failure_code FROM import_runs WHERE public_id = $1', [imp.id]);
      const subida = await imp.subir(await excel(`c00-${i}.xlsx`, [hojaProductos(filasProducto(2, `PM${i}`))])).then(() => 201, (error) => Number(/→ (\d+)/.exec(String(error))?.[1]));
      visto.push([rows[0].status, rows[0].failure_code, subida]);
    }
    anotarEvidencia('C00', { antes_de_subir_y_respuesta: visto });
    expect(visto).toEqual(Array(5).fill(['uploaded', null, 201]));
  });

  it('C02 · clientes de Alegra (empresas con NIT)', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await clientesAlegra(30));
    const prometido = imp.tabla('customers').counts;
    const celular = imp.tabla('customers').columns.some((c: any) => c.column === '7' && c.field === 'phone');
    await imp.cargar();
    anotar('C02', imp, { prometido, celular_importado: celular, motivos: [...new Set((await imp.resultados()).map((r) => r.failure_code))] });
    // La vista previa y la carga dicen lo mismo (defectos D2 y D3, ya corregidos: INFORME.md).
    expect(prometido).toMatchObject({ create: 30, error: 0 });
    expect(celular).toBe(true);
    await exigirCuadre(imp, { recibidas: 30, created: 30 });
    expect(await base.clientes()).toBe(30);
  });

  it('C02b · clientes de un Excel propio, personas con cédula', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await clientesPropios(30));
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 30, created: 30 });
    expect(await base.clientes()).toBe(30);
    anotar('C02b', imp);
  });

  it('C03 · proveedores y stock en un Excel propio: asientos iguales a los mostrados', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await excel('mi-negocio.xlsx', [
      { ...hojaProveedores(4), nombre: 'Proveedores' },
      hojaProductos(filasProducto(6, 'PR', 2_000, 5)),
    ]));
    // 6 productos × 5 unidades × 2.000 = 60.000
    expect(imp.vista.stock_entry).toMatchObject({ applies: true, entries_count: 6, total: '60000.00', without_cost: 0, block: null });
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 10, created: 10 });
    expect(await base.proveedores()).toBe(4);
    expect(await base.existencias()).toBe(30);
    expect(await base.asentados(6)).toEqual({ n: 6, total: 60_000, descuadrados: 0 });
    await imp.ver();
    expect(imp.vista.stock_entry).toMatchObject({ entries_count: 6, created: 6, missing: 0, total: '60000.00' });
    anotar('C03', imp, { asientos: await base.asientos() });
  });

  it('C04 · libro con hojas que aún no se cargan y una oculta', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await excel('libro.xlsx', [
      hojaProductos(filasProducto(3, 'LB')),
      hojaVentas(12),
      { nombre: 'Borrador viejo', oculta: true, filas: [['Código', 'Nombre', 'Precio'], ['X1', 'No va', 1], ['X2', 'Tampoco', 2]] },
    ]));
    await imp.cargar();
    // 3 productos + 12 ventas + 2 de la hoja oculta
    await exigirCuadre(imp, { recibidas: 17, created: 3, out_of_scope: 14 });
    expect(await base.productos()).toBe(3);
    anotar('C04', imp);
  });

  it('C05 · un archivo solo con Ventas se guarda sin cargar nada', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await excel('ventas.xlsx', [hojaVentas(25)]));
    expect(imp.vista.confirm_mode).toBe('save_only');
    await imp.cargar();
    expect(imp.vista.status).toBe('completed');
    await exigirCuadre(imp, { recibidas: 25, out_of_scope: 25 });
    expect(await base.productos()).toBe(0);
    expect((await imp.pedir('GET', `/sources/${imp.vista.sources[0].source_id}/original`)).status).toBe(200);
    anotar('C05', imp);
  });

  it('C06 · todo repetido: nada cambia', async () => {
    const { t, base } = await nueva();
    const primera = await abrir(t, await excel('uno.xlsx', [hojaProductos(filasProducto(5, 'RP'))]));
    await primera.cargar();
    await base.asentados(5);
    const consulta = 'SELECT * FROM products WHERE store_id = $1 ORDER BY id';
    const antes = await base.huella(consulta);
    // Mismos códigos con otro precio y otra cantidad.
    const otra = filasProducto(5, 'RP').map((f) => [f[0], f[1], 9_999, 3_000, 80]);
    const imp = await abrir(t, await excel('dos.xlsx', [hojaProductos(otra)]));
    expect((await imp.filas(imp.tabla('products').table_id, '&match=existing')).length).toBe(5);
    expect(imp.vista.confirm_mode).toBe('save_only');
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 5, existing: 5 });
    expect(await base.huella(consulta)).toBe(antes);
    expect(await base.existencias()).toBe(25);
    expect((await base.asientos()).n).toBe(5);
    anotar('C06', imp, { huella_igual: true });
  });

  it('C06b · clientes con su dirección y proveedores que ya están: el archivo trae otros datos y nada cambia', async () => {
    const { t, base } = await nueva();
    const cabeceraC = ['Nombre completo', 'Documento', 'Correo', 'Celular', 'Dirección', 'Ciudad', 'Departamento'];
    const cabeceraP = ['Código', 'Nombre', 'NIT', 'Correo', 'Teléfono', 'Dirección', 'Ciudad', 'Departamento'];
    const libro = (nombre: string, clientes: Celda[][], proveedores: Celda[][]) =>
      excel(nombre, [{ nombre: 'Clientes', filas: [cabeceraC, ...clientes] }, { nombre: 'Proveedores', filas: [cabeceraP, ...proveedores] }]);
    const correo = (n: number) => `ya${n}-${t.slug}@correo.test`;
    const primera = await abrir(t, await libro(
      'primero.xlsx',
      [
        ['Marta Ruiz', '1052000001', correo(1), '3101110001', 'Cl 1 # 2-3', 'Medellín', 'Antioquia'],
        ['Jorge Peña', '1052000002', correo(2), '3101110002', 'Cl 4 # 5-6', 'Medellín', 'Antioquia'],
        ['Lina Mora', '1052000003', correo(3), '3101110003', 'Cl 7 # 8-9', 'Medellín', 'Antioquia'],
      ],
      [
        ['PV-1', 'Lácteos del Norte SAS', '811000001', 'ventas1@prov.test', '6044440001', 'Cr 1 # 1-1', 'Medellín', 'Antioquia'],
        ['PV-2', 'Granos La Cima SAS', '811000002', 'ventas2@prov.test', '6044440002', 'Cr 2 # 2-2', 'Medellín', 'Antioquia'],
      ],
    ));
    await primera.cargar();
    await exigirCuadre(primera, { recibidas: 5, created: 5 });

    const huellas = {
      clientes: [
        `SELECT u.*, to_jsonb(su) AS en_la_tienda, (SELECT array_agg(ur.role_id ORDER BY ur.id) FROM user_roles ur WHERE ur.user_id = u.id) AS roles
         FROM users u JOIN store_users su ON su.user_id = u.id
         WHERE su.store_id = $1 AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND r.name = 'customer') ORDER BY u.id`,
        3,
      ],
      direcciones_de_clientes: ['SELECT a.* FROM addresses a JOIN store_users su ON su.user_id = a.user_id WHERE su.store_id = $1 ORDER BY a.id', 3],
      proveedores: ['SELECT * FROM suppliers WHERE store_id = $1 ORDER BY id', 2],
      direcciones_de_proveedores: ['SELECT a.* FROM addresses a JOIN suppliers s ON s.address_id = a.id WHERE s.store_id = $1 ORDER BY a.id', 2],
    } as const;
    const total = 'SELECT (SELECT count(*) FROM addresses)::int AS direcciones, (SELECT count(*) FROM users)::int AS personas, (SELECT count(*) FROM suppliers)::int AS proveedores';
    const foto = async () => {
      const r: Record<string, unknown> = { total: (await e.sql.query(total)).rows[0] };
      for (const [nombre, [consulta, cuantos]] of Object.entries(huellas)) {
        // Con filas de verdad: la huella de una consulta vacía nunca cambiaría.
        expect([nombre, (await e.sql.query(consulta, [t.store_id])).rows.length]).toEqual([nombre, cuantos]);
        r[nombre] = await base.huella(consulta);
      }
      return r;
    };
    const antes = await foto();

    const imp = await abrir(t, await libro(
      'segundo.xlsx',
      [
        // Mismo documento con todo lo demás distinto; mismo documento con el correo de siempre; y solo el correo.
        ['Marta Ruiz de Gómez', '1052000001', `nuevo-${t.slug}@correo.test`, '3209990001', 'Av 100 # 10-10', 'Cali', 'Valle del Cauca'],
        ['Jorge Peña', '1052000002', correo(2), '3209990002', 'Av 200 # 20-20', 'Cali', 'Valle del Cauca'],
        ['Lina Mora Díaz', null, correo(3), '3209990003', 'Av 300 # 30-30', 'Cali', 'Valle del Cauca'],
      ],
      [
        // Por código y NIT, y solo por NIT (con otro código).
        ['PV-1', 'Lácteos Nuevos SAS', '811000001', 'otro1@prov.test', '6029990001', 'Av 1 # 1-1', 'Cali', 'Valle del Cauca'],
        ['PV-99', 'Granos Nuevos SAS', '811000002', 'otro2@prov.test', '6029990002', 'Av 2 # 2-2', 'Cali', 'Valle del Cauca'],
      ],
    ));
    expect((await imp.filas(imp.tabla('customers').table_id, '&match=existing')).length).toBe(3);
    expect((await imp.filas(imp.tabla('suppliers').table_id, '&match=existing')).length).toBe(2);
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 5, existing: 5 });
    expect(await foto()).toEqual(antes);
    anotar('C06b', imp, { iguales: Object.keys(antes) });
  });

  it('C07 · 500 productos y 12.000 ventas', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await excel('grande.xlsx', [hojaProductos(filasProducto(500, 'GR')), hojaVentas(12_000)]));
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 12_500, created: 500, out_of_scope: 12_000 });
    expect(await base.productos()).toBe(500);
    // Estricto a propósito: si una página se queda sin tiempo para su inventario
    // (`stock_no_time`, D5 del informe, u6-33), este caso debe avisarlo en rojo.
    expect(await base.existencias()).toBe(2_500);
    // 500 × 5 × 2.000
    expect(await base.asentados(500)).toEqual({ n: 500, total: 5_000_000, descuadrados: 0 });
    anotar('C07', imp, { asientos: await base.asientos() });
  });

  it('C08 · con código de barras y sin SKU: el código de barras queda de SKU', async () => {
    const { t } = await nueva();
    const imp = await abrir(t, await excel('barras.xlsx', [
      hojaProductos([['7701234500017', 'Arroz', 4_500], ['7701234500024', 'Panela', 3_000]], ['Código de barras', 'Nombre', 'Precio']),
    ]));
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 2, created: 2 });
    expect((await e.sql.query('SELECT sku, barcode FROM products WHERE store_id = $1 ORDER BY sku', [t.store_id])).rows).toEqual([
      { sku: '7701234500017', barcode: '7701234500017' },
      { sku: '7701234500024', barcode: '7701234500024' },
    ]);
    anotar('C08', imp);
  });

  it('C09 · proveedores solo con Nombre y NIT, sin corregir el módulo: nunca salen como clientes', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await excel('lista.xlsx', [hojaProveedores(5)]));
    const tabla = imp.vista.tables[0];
    const pregunta = (await imp.decisiones()).find((d) => d.kind === 'target' && d.status === 'open');
    anotar('C09-analisis', imp, { destino: tabla.target, pregunta: pregunta ? pregunta.options.map((o: any) => o.value) : null });
    // Se escribe a mano: o ya dice Proveedores, o pregunta.
    expect(tabla.target === 'suppliers' || !!pregunta).toBe(true);
    if (tabla.target !== 'suppliers') {
      const sin = await imp.confirmar();
      expect(sin.status).toBeGreaterThanOrEqual(400);
      await imp.decidir('target', () => 'suppliers');
      await imp.asentar();
    }
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 5, created: 5 });
    expect(await base.clientes()).toBe(0);
    // Sin código: el NIT sin puntos ni dígito de verificación.
    expect((await e.sql.query('SELECT code, tax_id FROM suppliers WHERE store_id = $1 ORDER BY code LIMIT 1', [t.store_id])).rows[0]).toMatchObject({ code: '800000000' });
    anotar('C09', imp);
  });

  it('C10 · «Proveedor» sin NIT en la hoja de productos: 0 proveedores, 0 errores y su aviso', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await excel('con-proveedor.xlsx', [
      hojaProductos(
        [['CP-1', 'Tornillo', 200, 100, 10, 'Ferretería', 'Aceros del Sur'], ['CP-2', 'Tuerca', 150, 80, 20, 'Ferretería', 'Aceros del Sur'], ['CP-3', 'Pala', 30_000, 18_000, 3, 'Jardín', 'Herramax']],
        ['Código', 'Nombre', 'Precio', 'Costo', 'Cantidad', 'Categoría', 'Proveedor'],
      ),
    ]));
    const tabla = imp.tabla('products');
    expect(tabla.notices.map((n: any) => n.key)).toContain('imports.notice.supplier_column_not_loaded');
    expect(tabla.counts.error).toBe(0);
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 3, created: 3 });
    expect(await base.proveedores()).toBe(0);
    expect(await base.numero('SELECT count(*) FROM categories WHERE store_id = $1', [t.store_id])).toBe(2);
    expect(await base.existencias()).toBe(33);
    anotar('C10', imp);
  });

  it('C11 · corregir y reintentar las filas con error', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await excel('errores.xlsx', [
      hojaProductos([['ER-1', 'Bueno', 1_000, 500, 1], ['ER-2', 'Sin precio', null, 500, 1], ['ER-3', 'Precio raro', 'mucho', 500, 1]]),
    ]));
    expect(imp.tabla('products').counts).toMatchObject({ total: 3, error: 2 });
    await imp.cargar({ skip_invalid: true });
    await exigirCuadre(imp, { recibidas: 3, created: 1, error: 2 });

    // Lo no cargado se descarga, con su motivo.
    const hojas = await leerExcel((await imp.exigir('GET', '/export/errors')).raw);
    const texto = JSON.stringify(hojas);
    expect(texto).toContain('errores.xlsx · Productos · fila 3');
    expect(texto).toContain('errores.xlsx · Productos · fila 4');
    expect(texto).not.toContain('fila 2');

    await imp.ver();
    const res = await imp.exigir('POST', '/retry-errors', { revision: imp.vista.revision });
    const hijo = new Importacion(e, t);
    hijo.id = res.data.public_id;
    await hijo.asentar();
    const tabla = hijo.tabla('products');
    const columnas = (await hijo.exigir('GET', `/tables/${tabla.table_id}/columns`)).data;
    const precio = (columnas.columns ?? columnas).find((c: any) => c.field === 'base_price');
    for (const fila of await hijo.filas(tabla.table_id)) {
      await hijo.ver();
      await hijo.exigir('PATCH', `/tables/${tabla.table_id}/rows/${encodeURIComponent(fila.row_ref)}`, {
        revision: hijo.vista.revision,
        cells: { [precio.ref ?? precio.column]: '2500' },
      });
    }
    await hijo.cargar();
    await exigirCuadre(hijo, { recibidas: 2, created: 2 });
    expect(await base.productos()).toBe(3);
    await imp.ver();
    await exigirCuadre(imp, { recibidas: 3, created: 1, error: 2 });
    expect(imp.vista.retries.map((r: any) => r.rows)).toEqual([2]);
    anotar('C11', hijo);
  });

  it('C12 · la carga se corta a mitad de la cuarta página y «Continuar» la termina', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await excel('corte.xlsx', [hojaProductos(filasProducto(250, 'CO'))]));
    // Páginas de 50 (u6-33): la 4 ya escribió sus productos, pero su transacción se pierde.
    await cortarCarga(e, imp, async () => (await base.productos()) >= 200);
    const alCorte = await base.productos();
    expect(imp.vista.status).toBe('partial');
    const parcial = imp.vista.tally.total;
    // Mientras nadie pulse «Continuar», la base va adelante del recuento: los 50
    // productos de la página cortada ya existen, sin inventario, y salen como pendientes.
    expect([alCorte, parcial.received, parcial.outcomes.created, parcial.outcomes.pending]).toEqual([200, 250, 150, 100]);
    await exigirInventario(imp, base, { creados: 150, cantidad: 5, costo: 2_000, avisos: true });

    await imp.exigir('POST', '/continue', { revision: imp.vista.revision });
    await imp.asentar();
    expect(imp.vista.status).toBe('completed');
    await exigirCuadre(imp, { recibidas: 250, created: 250 });
    expect(await base.productos()).toBe(250);
    const inventario = await exigirInventario(imp, base, { creados: 250, cantidad: 5, costo: 2_000 });
    anotar('C12', imp, { al_corte: alCorte, parcial, inventario });
  });

  it('C13 · variantes en una celda: el producto queda creado y sin inventario', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await excel('tallas.xlsx', [
      hojaProductos([['TA-1', 'Camiseta', 40_000, 20_000, 9, 'S;M;L'], ['TA-2', 'Gorra', 25_000, 12_000, 4, null]], ['Código', 'Nombre', 'Precio', 'Costo', 'Cantidad', 'Talla']),
    ]));
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 2, created: 2 });
    expect(imp.vista.tally.total.created_without_stock).toBe(1);
    expect(await base.numero('SELECT count(*) FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.store_id = $1', [t.store_id])).toBe(3);
    expect(await base.existencias()).toBe(4);
    expect(await base.asentados(1)).toEqual({ n: 1, total: 48_000, descuadrados: 0 });
    const descarga = JSON.stringify(await leerExcel((await imp.exigir('GET', '/export/errors')).raw));
    expect(descarga).toContain('tallas.xlsx · Productos · fila 2');
    expect(descarga).toContain('Creado sin inventario');
    expect(descarga).not.toContain('fila 3');
    anotar('C13', imp, { motivos: imp.vista.tally.tables[0].stock_reasons });
  });

  it('C14 · hoja de existencias de productos ya cargados: `stock_of_existing`', async () => {
    const { t, base } = await nueva();
    await (await abrir(t, await excel('uno.xlsx', [hojaProductos(filasProducto(3, 'SE'))]))).cargar();
    // Los 3 asientos del stock inicial: 3 × 5 × 2.000.
    const asientos = await base.asentados(3);
    expect(asientos).toEqual({ n: 3, total: 30_000, descuadrados: 0 });
    const imp = await abrir(t, await excel('existencias.xlsx', [
      { nombre: 'Existencias', filas: [['Código', 'Cantidad'], ['SE-00001', 50], ['SE-00002', 60], ['SE-00003', 70]] },
    ]));
    anotar('C14-analisis', imp, { tabla: imp.vista.tables[0], decisiones: await imp.decisiones() });
    await imp.decidir('movement', () => 'initial_stock');
    await imp.asentar();
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 3, existing: 3 });
    expect([...new Set((await imp.resultados()).map((r) => r.failure_code))]).toEqual(['stock_of_existing']);
    expect(await base.existencias()).toBe(15);
    await espera(1_500); // los asientos salen de un evento: uno de más llegaría aquí
    expect(await base.asientos()).toEqual(asientos);
    anotar('C14', imp, { asientos });
  });

  it('C15 · clientes homónimos sin documento', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(t, await excel('clientes.xlsx', [
      {
        nombre: 'Clientes',
        filas: [
          ['Nombre completo', 'Celular', 'Ciudad'],
          ['Ana Torres', '3001112233', 'Cali'],
          ['Ana Torres', '3009998877', 'Bogotá'], // otro teléfono: se crean las dos
          ['Luis Peña', '3105550000', 'Cali'],
          ['Luis Peña', '3105550000', 'Neiva'], // mismo teléfono: posible repetido
        ],
      },
    ]));
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 4, created: 3, existing: 1 });
    expect(await base.clientes()).toBe(3);
    anotar('C15', imp);
  });

  it('C16 · dos bodegas y «Cantidad» sin columna de bodega: pregunta cuál y carga en esa', async () => {
    const { t, base } = await nueva({ bodegas: ['Principal', 'Norte'] });
    const imp = await abrir(t, await excel('dos-bodegas.xlsx', [hojaProductos(filasProducto(4, 'DB'))]));
    expect(imp.vista.stock_entry.without_location).toBe(4);
    await imp.decidir('location', (d) => d.options.find((o: any) => o.label.includes('Norte')).value);
    await imp.asentar();
    expect(imp.vista.stock_entry).toMatchObject({ entries_count: 4, total: '40000.00', without_location: 0 });
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 4, created: 4 });
    expect(await base.existencias(t.bodegas[1].id)).toBe(20);
    expect(await base.existencias(t.bodegas[0].id)).toBe(0);
    anotar('C16', imp);
  });

  it.each(['crear', 'desactivar'] as const)('C17 · %s una bodega entre Revisar y Cargar no pierde ni inventa inventario', async (accion) => {
    const { t, base } = await nueva({ bodegas: accion === 'crear' ? ['Principal'] : ['Principal', 'Norte'] });
    const imp = await abrir(t, await excel('cambio.xlsx', [hojaProductos(filasProducto(3, accion === 'crear' ? 'BC' : 'BD'))]));
    if (accion === 'crear') {
      await e.sql.query(
        `INSERT INTO inventory_locations (organization_id, store_id, name, code, type, is_active, created_at, updated_at) VALUES ($1, $2, 'Nueva', $3, 'store', true, now(), now())`,
        [t.organization_id, t.store_id, `N-${t.store_id}`],
      );
    } else {
      await imp.decidir('location', (d) => d.options.find((o: any) => o.label.includes('Norte')).value);
      await imp.asentar();
      await e.sql.query('UPDATE inventory_locations SET is_active = false WHERE id = $1', [t.bodegas[1].id]);
    }
    const res = await imp.confirmar();
    if (res.status === 200) await imp.asentar();
    else await imp.ver();
    const evidencia = {
      accion,
      confirmar: res.status,
      codigo: res.body?.error_code ?? res.body?.error?.code,
      abiertas: (await imp.decisiones()).filter((d) => d.status === 'open').map((d) => d.kind),
      sin_inventario: imp.vista.tally?.total.created_without_stock ?? null,
      existencias: await base.existencias(),
      productos: await base.productos(),
      asientos: (await base.asientos()).n,
    };
    anotar(`C17-${accion}`, imp, evidencia);
    // No carga nada y vuelve a preguntar la bodega.
    expect(evidencia).toMatchObject({ confirmar: 409, abiertas: ['location'], productos: 0, existencias: 0, asientos: 0 });
  });

  it('C18 · quitar uno de dos archivos antes de analizar', async () => {
    const { t, base } = await nueva();
    const imp = await new Importacion(e, t).crear();
    await imp.subir(await excel('se-va.xlsx', [hojaProductos(filasProducto(2, 'VA'))]));
    await imp.subir(await excel('se-queda.xlsx', [hojaProductos(filasProducto(3, 'QU'))]));
    await imp.ver();
    const id = imp.vista.sources.find((s: any) => s.file_name === 'se-va.xlsx').source_id;
    await imp.exigir('DELETE', `/sources/${id}?revision=${imp.vista.revision}`);
    await imp.analizar();
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 3, created: 3 });
    expect(await base.productos('VA%')).toBe(0);
    anotar('C18', imp);
  });

  it('C19 · quitar un archivo ya analizado que pasa el máximo, analizar el que queda y cargarlo', async () => {
    const { t, base } = await nueva();
    const imp = await abrir(
      t,
      await excel('muchos.xlsx', [hojaProductos(filasProducto(10_001, 'MU').map((f) => f.slice(0, 3)), ['Código', 'Nombre', 'Precio'])]),
      await excel('pocos.xlsx', [hojaProductos(filasProducto(4, 'PO'))]),
    );
    const bloqueada = await imp.confirmar();
    expect(bloqueada.status).toBeGreaterThanOrEqual(400);
    await imp.ver();
    const id = imp.vista.sources.find((s: any) => s.file_name === 'muchos.xlsx').source_id;
    await imp.exigir('DELETE', `/sources/${id}?revision=${imp.vista.revision}`);
    await imp.asentar();
    if (imp.vista.available_actions.includes('analyze') || !imp.vista.can_confirm) await imp.analizar();
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 4, created: 4 });
    expect(await base.productos()).toBe(4);
    anotar('C19', imp, { antes: { estado: bloqueada.status, codigo: bloqueada.body?.error_code } });
  });

  it('C20 · un .xlsx de más de 5 MB por el enlace directo, de verdad', async () => {
    const { t, base } = await nueva();
    const filas = filasProducto(900, 'XL').map((f) => [...f, ruido(9_000)]);
    const archivo = await excel('pesado.xlsx', [hojaProductos(filas, ['Código', 'Nombre', 'Precio', 'Costo', 'Cantidad', 'Ficha'])]);
    expect(archivo.contenido.length).toBeGreaterThan(5 * 1024 * 1024);
    const imp = await abrir(t, archivo);
    // «Ficha» no es de ningún campo: B1 pregunta y no deja cargar hasta responder.
    await imp.decidir('column', () => 'ignore');
    await imp.asentar();
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 900, created: 900 });
    expect(await base.productos()).toBe(900);
    // Con todo su inventario, como C07 (D5, u6-33): 900 × 5 unidades, y × 2.000 en asientos.
    expect(await base.existencias()).toBe(4_500);
    expect(await base.asentados(900)).toEqual({ n: 900, total: 9_000_000, descuadrados: 0 });
    const original = await imp.exigir('GET', `/sources/${imp.vista.sources[0].source_id}/original`);
    expect(sha256(original.raw)).toBe(sha256(archivo.contenido));
    anotar('C20', imp, { asientos: await base.asientos(), mb: +(archivo.contenido.length / 1048576).toFixed(1) });
  });

  it('C21 · permisos: el gerente importa y no descarga el original; el cajero no entra', async () => {
    const { t } = await nueva();
    const gerente = await crearPersona(e, t, 'manager');
    const cajero = await crearPersona(e, t, 'cashier');
    const imp = await new Importacion(e, t, gerente).crear();
    await imp.subir(await excel('gerente.xlsx', [hojaProductos(filasProducto(2, 'GE'))]));
    await imp.analizar();
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 2, created: 2 });
    const ruta = `/sources/${imp.vista.sources[0].source_id}/original`;
    expect((await imp.pedir('GET', ruta)).status).toBe(403);
    expect((await imp.pedir('DELETE', ruta, { typed_confirmation: 'ELIMINAR' })).status).toBe(403);
    expect((await e.llamar('GET', `store/imports/${imp.id}${ruta}`, { token: t.dueno.token })).status).toBe(200);
    expect((await e.llamar('POST', 'store/imports', { token: cajero.token, json: {} })).status).toBe(403);
    expect((await e.llamar('GET', `store/imports/${imp.id}`, { token: cajero.token })).status).toBe(403);
    expect((await e.llamar('GET', `store/imports/${imp.id}`)).status).toBe(401);
    anotar('C21', imp);
  });

  it('C22 · dos tiendas: ni se ven ni se mezclan', async () => {
    const { t: a } = await nueva();
    const { t: b, base: baseB } = await nueva();
    const archivo = await excel('igual.xlsx', [hojaProductos(filasProducto(3, 'DT'))]);
    const deA = await abrir(a, archivo);
    const ruta = `store/imports/${deA.id}`;
    // Lista para cargar: el dueño de la otra tienda no la confirma, no la edita y no la cancela.
    await deA.ver();
    expect(deA.vista.status).toBe('ready');
    const { revision } = deA.vista;
    const tabla = deA.tabla('products').table_id;
    const filas = await deA.filas(tabla);
    const ajenos: Record<string, number> = {};
    for (const [metodo, sufijo, json] of [
      ['POST', '/confirm', { revision }],
      ['PATCH', `/tables/${tabla}/rows/${encodeURIComponent(filas[0].row_ref)}`, { revision, cells: { 0: 'AJENO' } }],
      ['PATCH', `/tables/${tabla}/target`, { revision, target_key: 'suppliers' }],
      ['DELETE', `/sources/${deA.vista.sources[0].source_id}?revision=${revision}`, undefined],
      ['POST', '/cancel', { revision }],
    ] as const) {
      const { status } = await e.llamar(metodo, ruta + sufijo, { token: b.dueno.token, json });
      ajenos[`${metodo} ${sufijo.replace(/\?.*/, '').replace(/\/\d+/g, '/:id').replace(/rows\/.+/, 'rows/:ref')}`] = status;
      expect([sufijo, status]).toEqual([sufijo, 404]);
    }
    await deA.ver();
    expect([deA.vista.status, deA.vista.revision]).toEqual(['ready', revision]);
    expect(await deA.filas(tabla)).toEqual(filas);
    // Las mismas peticiones, hechas por su dueño, sí sirven: el 404 es por la tienda.
    await deA.exigir('PATCH', `/tables/${tabla}/rows/${encodeURIComponent(filas[0].row_ref)}`, { revision, cells: { 0: 'DT-PROPIO' } });
    await deA.cargar();
    await exigirCuadre(deA, { recibidas: 3, created: 3 });
    for (const [metodo, sufijo] of [['GET', ''], ['GET', '/outcomes'], ['GET', '/export/imported'], ['GET', `/sources/${deA.vista.sources[0].source_id}/original`]]) {
      expect([sufijo, (await e.llamar(metodo, ruta + sufijo, { token: b.dueno.token })).status]).toEqual([sufijo, 404]);
    }
    // Los mismos códigos en la otra tienda son nuevos.
    const deB = await abrir(b, archivo);
    await deB.cargar();
    await exigirCuadre(deB, { recibidas: 3, created: 3 });
    expect(await baseB.productos()).toBe(3);
    anotar('C22', deB, { intentos_de_la_otra_tienda: ajenos });
  });

  it('C23 · cliente de otra tienda de la organización: ni sus datos ni un enlace', async () => {
    const { t: a } = await nueva();
    const { t: b, base } = await nueva({ organization_id: a.organization_id });
    const archivo = await clientesPropios(3);
    await (await abrir(a, archivo)).cargar();
    // Lo que tiene la otra tienda y el archivo no trae: si aparece, es una fuga.
    const ajenos = (
      await e.sql.query(
        `UPDATE users SET first_name = 'Secreta', last_name = 'Reservada', phone = '3209998877'
         WHERE id IN (SELECT su.user_id FROM store_users su JOIN user_roles ur ON ur.user_id = su.user_id JOIN roles r ON r.id = ur.role_id WHERE su.store_id = $1 AND r.name = 'customer') RETURNING id`,
        [a.store_id],
      )
    ).rows.map((r) => r.id);
    expect(ajenos).toHaveLength(3);
    const imp = await abrir(b, archivo);
    const filas = await imp.filas(imp.tabla('customers').table_id, '&match=other_store');
    expect(filas.map((f) => f.match)).toEqual(Array(3).fill({ by: expect.any(String), other_store: true }));
    for (const f of filas) expect([f.existing ?? null, f.changes ?? null]).toEqual([null, null]);
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 3, existing: 3 });
    const resultados = await imp.resultados();
    const respuestas = JSON.stringify([filas, resultados, imp.vista]);
    for (const oculto of ['Secreta', 'Reservada', '3209998877']) expect(respuestas).not.toContain(oculto);
    for (const id of ajenos) expect(respuestas).not.toMatch(new RegExp(`"(existing_id|entity_id)":"?${id}[",}]`));
    expect(await base.clientes()).toBe(0);
    anotar('C23', imp, { coincide_por: filas.map((f) => f.match.by), datos_ajenos: 0 });
  });

  it('C24 · CSV de Windows (`;`, tildes en Windows-1252, «4.500,50»): productos, existencias, clientes y proveedores', async () => {
    const { t, base } = await nueva();
    const archivos = [
      delimitado('productos.csv', [
        ['Código', 'Nombre', 'Categoría', 'Precio', 'Costo'],
        ['CV-1', 'Café tostión media – 500 g', 'Cafés', '4.500,50', '3.100,25'],
        ['CV-2', 'Piña en almíbar', 'Enlatados', '12.900,00', '8.250,75'],
        ['CV-3', 'Jabón "Ñandú"; barra', 'Aseo', '1.234.567,89', '1.000.000,50'],
      ]),
      delimitado('existencias.csv', [['Código', 'Cantidad'], ['CV-1', '10'], ['CV-2', '4'], ['CV-3', '1']]),
      delimitado('clientes.csv', [
        ['Nombre completo', 'Documento', 'Correo', 'Celular'],
        ['José Muñoz', '1053000001', `jose-${t.slug}@correo.test`, '3151110001'],
        ['Begoña Ibáñez', '1053000002', `begona-${t.slug}@correo.test`, '3151110002'],
      ]),
      delimitado('proveedores.csv', [
        ['Código', 'Proveedor', 'NIT', 'Condiciones de pago'],
        ['PC-1', 'Distribuciones Ñuñoa SAS', '812000001', '30 días'],
        ['PC-2', 'Cárnicos El Líbano SAS', '812000002', 'Contado'],
      ]),
    ];
    // Los bytes son de Windows: en UTF-8 la «é» ocuparía dos.
    expect(archivos[0].contenido.includes(Buffer.from([0x43, 0x61, 0x66, 0xe9]))).toBe(true);
    const imp = await abrir(t, ...archivos);
    const tarjetas = await imp.responder({ target: (d) => d.options.find((o: any) => o.value === 'suppliers').value, movement: () => 'initial_stock' });
    anotar('C24-analisis', imp, { tarjetas, tablas: imp.vista.tables.map((x: any) => [x.locator, x.target, x.movement, x.counts]) });
    // 10 × 3.100,25 + 4 × 8.250,75 + 1 × 1.000.000,50 = 31.002,50 + 33.003,00 + 1.000.000,50
    expect(imp.vista.stock_entry).toMatchObject({ entries_count: 3, total: '1064006.00' });
    await imp.cargar();
    // 3 productos + 3 existencias + 2 clientes + 2 proveedores
    await exigirCuadre(imp, { recibidas: 10, created: 10 });
    expect(
      (await e.sql.query(
        `SELECT p.sku, p.name, p.base_price::float8 AS precio, p.cost_price::float8 AS costo,
                (SELECT sum(s.quantity_on_hand)::int FROM stock_levels s WHERE s.product_id = p.id) AS hay
         FROM products p WHERE p.store_id = $1 ORDER BY p.sku`,
        [t.store_id],
      )).rows,
    ).toEqual([
      { sku: 'CV-1', name: 'Café tostión media – 500 g', precio: 4500.5, costo: 3100.25, hay: 10 },
      { sku: 'CV-2', name: 'Piña en almíbar', precio: 12900, costo: 8250.75, hay: 4 },
      { sku: 'CV-3', name: 'Jabón "Ñandú"; barra', precio: 1234567.89, costo: 1000000.5, hay: 1 },
    ]);
    expect((await e.sql.query('SELECT name FROM categories WHERE store_id = $1 ORDER BY name', [t.store_id])).rows.map((r) => r.name)).toEqual(['Aseo', 'Cafés', 'Enlatados']);
    expect(await base.asentados(3)).toEqual({ n: 3, total: 1_064_006, descuadrados: 0 });
    expect(await base.clientes()).toBe(2);
    expect(
      (await e.sql.query(`SELECT u.first_name || ' ' || u.last_name AS n FROM users u JOIN store_users su ON su.user_id = u.id WHERE su.store_id = $1 AND u.document_number LIKE '105300000%' ORDER BY u.document_number`, [t.store_id])).rows.map((r) => r.n),
    ).toEqual(['José Muñoz', 'Begoña Ibáñez']);
    expect((await e.sql.query('SELECT code, name, payment_terms FROM suppliers WHERE store_id = $1 ORDER BY code', [t.store_id])).rows).toEqual([
      { code: 'PC-1', name: 'Distribuciones Ñuñoa SAS', payment_terms: '30 días' },
      { code: 'PC-2', name: 'Cárnicos El Líbano SAS', payment_terms: 'Contado' },
    ]);
    for (const a of archivos) {
      const id = imp.vista.sources.find((s: any) => s.file_name === a.nombre).source_id;
      const original = await imp.exigir('GET', `/sources/${id}/original`);
      expect([a.nombre, sha256(original.raw)]).toEqual([a.nombre, sha256(a.contenido)]);
    }
    anotar('C24', imp, { asientos: await base.asientos(), originales_identicos: archivos.length });
  });

  const filasF = [['Código', 'Nombre', 'Precio', 'Costo', 'Cantidad'], ['FO-1', 'Azúcar morena', '4.500,50', '3.100,25', '2'], ['FO-2', 'Piñón', '900,00', '450,00', '3']];
  const formatos: [string, () => Archivo][] = [
    ['.xls', () => excelViejo('viejo.xls', 'Productos', [filasF[0], ['FO-1', 'Azúcar morena', 4500.5, 3100.25, 2], ['FO-2', 'Piñón', 900, 450, 3]])],
    ['.tsv', () => delimitado('lista.tsv', filasF, '\t', 'utf8')],
    ['.txt', () => delimitado('exporte.txt', filasF, '|')],
    // «Pegar texto» lo manda la pantalla así: un `.txt` en UTF-8, con las tabulaciones que copia Excel.
    ['texto pegado', () => delimitado('texto-pegado-1.txt', filasF, '\t', 'utf8')],
  ];
  it.each(formatos)('C25 · %s: de la subida al recuento y al original', async (formato, crear) => {
    const { t, base } = await nueva();
    const archivo = crear();
    const imp = await abrir(t, archivo);
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 2, created: 2 });
    expect((await e.sql.query('SELECT sku, name, base_price::float8 AS precio, cost_price::float8 AS costo FROM products WHERE store_id = $1 ORDER BY sku', [t.store_id])).rows).toEqual([
      { sku: 'FO-1', name: 'Azúcar morena', precio: 4500.5, costo: 3100.25 },
      { sku: 'FO-2', name: 'Piñón', precio: 900, costo: 450 },
    ]);
    expect(await base.existencias()).toBe(5);
    // 2 × 3.100,25 + 3 × 450
    expect(await base.asentados(2)).toEqual({ n: 2, total: 7_550.5, descuadrados: 0 });
    expect(sha256((await imp.exigir('GET', `/sources/${imp.vista.sources[0].source_id}/original`)).raw)).toBe(sha256(archivo.contenido));
    anotar(`C25 ${formato}`, imp, { original_identico: true });
  });
});
