/* eslint-disable @typescript-eslint/no-explicit-any */
import { ImportTargetRegistry } from 'src/domains/store/imports/registry/import-target-registry';
import { cortarCarga } from '../b1/corte';
import { espera, levantar, type EntornoB1 } from '../b1/entorno';
import { excel, filasProducto, hojaProductos, leerExcel, type Celda, type Hoja } from '../b1/archivos';
import { Base, crearPersona, crearTienda, exigirCuadre, Importacion, type Tienda } from '../b1/tienda';
import {
  abrir, anotar, conAlcance, deshacer, elegirFila, elegirTodos, exigirArchivadosEnCero, foto, habilitarVentas, movimientoContable, previa, quieta,
  repetidas, tamano, vender, type Foto, type Modulo,
} from './repetidos';

/**
 * Aceptación de O2 (u6-qa2, ODD §9.5 y §18.4.3): deshacer de verdad, con ventas
 * después, con cortes del servidor y con lo cargado antes de que existiera.
 *
 * Como dueño que se arrepiente de una carga, quiero deshacerla y que mi tienda
 * quede como estaba, y que lo que ya usé se quede y me diga por qué.
 */
let e: EntornoB1;
beforeAll(async () => {
  e = await levantar();
});
afterAll(async () => {
  await e?.cerrar();
});

const clientes = (filas: Celda[][]): Hoja => ({ nombre: 'Clientes', filas: [['Nombre completo', 'Documento', 'Correo', 'Celular', 'Dirección', 'Ciudad', 'Departamento'], ...filas] });
const proveedores = (filas: Celda[][]): Hoja => ({ nombre: 'Proveedores', filas: [['Código', 'Nombre', 'NIT', 'Correo', 'Teléfono', 'Dirección', 'Ciudad', 'Departamento'], ...filas] });
const filaCliente = (n: number, nombre: string, cel: string, ciudad = ['Medellín', 'Antioquia']): Celda[] =>
  [`${nombre} ${n}`, String(1_054_000_000 + n), `d${n}@correo.test`, `${cel}${String(n).padStart(4, '0')}`, `Cl ${n} # 2-3`, ...ciudad];
const filaProveedor = (n: number, nombre: string, tel: string, ciudad = ['Medellín', 'Antioquia']): Celda[] =>
  [`DP-${String(n).padStart(3, '0')}`, `${nombre} ${n} SAS`, String(813_000_000 + n), `v${n}@prov.test`, `${tel}${String(n).padStart(4, '0')}`, `Cr ${n} # 1-1`, ...ciudad];
const serie = <T>(n: number, fn: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => fn(i + 1));

const id = async (sql: string, valores: unknown[]): Promise<number> => (await e.sql.query(sql, valores)).rows[0].id;
const producto = (t: Tienda, sku: string) => id('SELECT id FROM products WHERE store_id = $1 AND sku = $2', [t.store_id, sku]);

const limpio = (d: { previa: any; vista: any }) => ({
  bloqueados_previa: d.previa.blocked_total, estado: d.vista.run_status, bloqueados: d.vista.counts.blocked, fallidos: d.vista.counts.failed,
});
const LIMPIO = { bloqueados_previa: 0, estado: 'reverted', bloqueados: 0, fallidos: 0 };

it('D1 · lo cargado con el alcance de B1 se deshace con O2: la tienda queda como antes de importar', async () => {
  const t = await crearTienda(e);
  const libro = (p: string, desde: number) =>
    excel(`${p}.xlsx`, [
      hojaProductos(filasProducto(6, p)),
      clientes(serie(4, (n) => filaCliente(desde + n, 'Rosa Gil', '310111'))),
      proveedores(serie(3, (n) => filaProveedor(desde + n, 'Granos', '604444'))),
    ]);
  const deB1 = { existing_choices: ['keep'], undo: false } as const;
  const cargarB1 = async (p: string, desde: number) =>
    conAlcance(deB1, async () => {
      const imp = await abrir(e, t, await libro(p, desde));
      await imp.cargar();
      await exigirCuadre(imp, { recibidas: 13, created: 13 });
      // Como en B1: aquí todavía no se podía deshacer.
      expect((await imp.pedir('POST', '/revert/preview', { scope: 'all' })).status).toBe(409);
      return imp;
    });
  await cargarB1('VIEJO', 0);
  await quieta(e, t);
  const antes = await foto(e, t);
  expect(tamano(antes)).toMatchObject({ productos: 6, existencias: 6, clientes: 4, proveedores: 3 });
  const imp = await cargarB1('B1', 100);
  await quieta(e, t);
  const cargada = await foto(e, t);
  expect(movimientoContable(antes, cargada)).not.toEqual({});

  const r = await deshacer(imp);
  await quieta(e, t);
  anotar('D1', imp, { records: r.previa.records, counts: r.vista.counts });
  expect(await foto(e, t)).toEqual(antes);
  await exigirArchivadosEnCero(e, t);
  expect(limpio(r)).toEqual(LIMPIO);
  // El mismo archivo otra vez: lo deshecho está archivado, sale «Ya existe» y por defecto no carga.
  const otra = await abrir(e, t, await libro('B1', 100));
  const avisos: Record<string, string[]> = {};
  for (const m of ['products', 'customers', 'suppliers'] as Modulo[]) {
    const [f] = await repetidas(otra, m);
    const { row } = await elegirFila(otra, m, f, 'update');
    avisos[m] = [f, row].flatMap((x) => x.issues.map((i: any) => i.message));
    expect([m, f.action, row.action]).toEqual([m, 'skip', 'update']);
    expect(avisos[m].some((x) => x.includes('Se reactiva'))).toBe(true);
    await elegirTodos(otra, m, 'update');
  }
  // Con «Actualizar» vuelve, con su inventario y sin duplicados.
  await otra.cargar();
  await quieta(e, t);
  const vuelta = await foto(e, t);
  anotar('D1 · volver a subir', otra, { avisos, tamano: tamano(vuelta) });
  expect(otra.vista.tally.total.outcomes.error).toBe(0);
  expect(tamano(vuelta)).toEqual(tamano(cargada));
  expect(vuelta.existencias).toEqual(cargada.existencias);
  expect(vuelta.contabilidad).toEqual(cargada.contabilidad);
});

it('D2 · con ventas después: lo vendido se queda y dice por qué; el resto queda igual a su foto', async () => {
  const t = await crearTienda(e);
  const metodo = await habilitarVentas(e, t);
  const primera = await abrir(e, t, await excel('inicial.xlsx', [
    hojaProductos(filasProducto(4, 'YA')),
    clientes(serie(3, (n) => filaCliente(n, 'Rosa Gil', '310111'))),
    proveedores(serie(3, (n) => filaProveedor(n, 'Granos', '604444'))),
  ]));
  await primera.cargar();
  await exigirCuadre(primera, { recibidas: 10, created: 10 });
  await quieta(e, t);
  const antes = await foto(e, t);

  // Repetidos que se actualizan, y registros nuevos, en los tres módulos.
  const imp = await abrir(e, t, await excel('segundo.xlsx', [
    hojaProductos([...filasProducto(4, 'YA', 2_000, 9).map(([c, n, , ...r]) => [c, `${n} plus`, 6_000, ...r]), ...filasProducto(4, 'NUEVO')]),
    clientes([...serie(3, (n) => filaCliente(n, 'Rosa Díaz', '320999', ['Cali', 'Valle del Cauca'])), ...serie(3, (n) => filaCliente(50 + n, 'Nuevo Paz', '315222'))]),
    proveedores([...serie(3, (n) => filaProveedor(n, 'Lácteos', '602999', ['Cali', 'Valle del Cauca'])), ...serie(3, (n) => filaProveedor(50 + n, 'Nuevos', '605333'))]),
  ]));
  for (const m of ['products', 'customers', 'suppliers'] as Modulo[]) await elegirTodos(imp, m, 'update');
  await imp.cargar();
  await exigirCuadre(imp, { recibidas: 20, updated: 10, created: 10 });
  await quieta(e, t);

  // La tienda sigue trabajando: dos ventas y una orden de compra.
  const cliente = await id(`SELECT id FROM users WHERE document_number = '1054000051' AND organization_id = $1`, [t.organization_id]);
  for (const [sku, precio, quien] of [['YA-00001', 6_000, undefined], ['NUEVO-00001', 5_000, cliente]] as const) {
    const venta = await vender(e, t, { metodo, product_id: await producto(t, sku), nombre: sku, cantidad: 1, precio, customer_id: quien });
    expect([sku, venta.status, venta.body?.message]).toEqual([sku, 201, expect.any(String)]);
  }
  const proveedor = await id(`SELECT id FROM suppliers WHERE store_id = $1 AND code = 'DP-051'`, [t.store_id]);
  const orden = await e.llamar('POST', 'store/orders/purchase-orders', {
    token: t.dueno.token,
    json: { supplier_id: proveedor, location_id: t.bodegas[0].id, items: [{ product_id: await producto(t, 'YA-00004'), quantity: 1, unit_price: 2_000 }] },
  });
  expect([orden.status, orden.body?.message]).toEqual([201, expect.any(String)]);
  await quieta(e, t);
  const vendido = await foto(e, t);

  const r = await deshacer(imp);
  await quieta(e, t);
  const final = await foto(e, t);
  anotar('D2', imp, { previa: r.previa, counts: r.vista.counts, estado: r.vista.run_status, so_far: r.vista.so_far, documents: r.vista.documents });

  // Lo que no se tocó después: igual a su foto. Lo nuevo sin uso: ya no está.
  for (const n of [2, 3, 4]) expect(final.productos[`YA-0000${n}`]).toEqual(antes.productos[`YA-0000${n}`]);
  for (const n of [1, 2, 3]) {
    expect(final.clientes[String(1_054_000_000 + n)]).toEqual(antes.clientes[String(1_054_000_000 + n)]);
    expect(final.proveedores[`DP-00${n}`]).toEqual(antes.proveedores[`DP-00${n}`]);
  }
  const bodega = t.bodegas[0].id;
  for (const n of [2, 3, 4]) expect(final.existencias[`YA-0000${n} ${bodega}`]).toEqual(antes.existencias[`YA-0000${n} ${bodega}`]);
  expect(Object.keys(final.productos).sort()).toEqual(['NUEVO-00001', 'YA-00001', 'YA-00002', 'YA-00003', 'YA-00004']);
  expect(Object.keys(final.clientes).sort()).toEqual(['1054000001', '1054000002', '1054000003', '1054000051']);
  expect(Object.keys(final.proveedores).sort()).toEqual(['DP-001', 'DP-002', 'DP-003', 'DP-051']);
  // Lo usado después: ni un dato distinto de como estaba al pedir deshacer.
  expect(final.existencias[`YA-00001 ${bodega}`]).toEqual(vendido.existencias[`YA-00001 ${bodega}`]);
  expect(final.productos['NUEVO-00001']).toEqual(vendido.productos['NUEVO-00001']);
  expect(final.clientes['1054000051']).toEqual(vendido.clientes['1054000051']);
  expect(final.proveedores['DP-051']).toEqual(vendido.proveedores['DP-051']);
  await exigirArchivadosEnCero(e, t);

  // Cada bloqueado dice por qué, igual en la vista previa, el resultado y el archivo.
  expect(r.vista.run_status).toBe('partially_reverted');
  expect(r.vista.counts.failed).toBe(0);
  expect(r.vista.counts.blocked).toBe(r.previa.blocked_total);
  const hojas = await leerExcel((await imp.exigir('GET', '/reverts/latest/blocked')).raw);
  const descarga = JSON.stringify(hojas);
  anotar('D2 · descarga', null, { hojas });
  expect(r.previa.blocked.length).toBeGreaterThan(0);
  for (const b of r.previa.blocked) expect([b.label, !!b.revert_reason]).toEqual([b.label, true]);
  for (const quien of ['Artículo YA 1', 'Artículo NUEVO 1', '1054000051', 'Nuevos 51']) expect(descarga).toContain(quien);

  // Volver a intentar los bloqueados no los fuerza.
  const otra = await deshacer(imp, { scope: 'all', retry: 'blocked' });
  await quieta(e, t);
  expect(await foto(e, t)).toEqual(final);
  expect(otra.vista.counts.reverted).toBe(0);
});

/** Un corte por módulo: qué se sube, y cuándo ya escribió la primera página. */
interface Corte {
  modulo: Modulo;
  seccion: 'productos' | 'clientes' | 'proveedores';
  n: number;
  antes: () => Hoja;
  despues: () => Hoja;
  escritos: string;
  /** Lo que se sube con «Crear y actualizar», si no es `despues`. */
  conTodo?: () => Hoja;
  /** La dirección que «Crear y actualizar» le agrega a un cliente no se retira: hallazgo H1, con su propio caso. */
  sinDirecciones?: true;
  /** De un cliente al que solo se le agregó una dirección no se sabe si lo escribió la página: pide «Continuar» (§13.4). */
  pideContinuar?: true;
}
const sinDirecciones = (f: Foto): Foto => ({
  ...f,
  clientes: Object.fromEntries(Object.entries(f.clientes).map(([k, { direcciones: _d, ...resto }]) => [k, resto])),
});
const CORTES: Corte[] = [
  {
    modulo: 'products', seccion: 'productos', n: 120,
    antes: () => hojaProductos(filasProducto(120, 'CO')),
    despues: () => hojaProductos(filasProducto(120, 'CO', 2_000, 8).map(([c, n, , ...r]) => [c, `${n} plus`, 6_000, ...r])),
    escritos: `SELECT count(*) FROM products WHERE store_id = $1 AND name LIKE '% plus'`,
  },
  {
    modulo: 'customers', seccion: 'clientes', n: 30, sinDirecciones: true, pideContinuar: true,
    antes: () => clientes(serie(30, (n) => filaCliente(n, 'Rosa Gil', '310111'))),
    despues: () => clientes(serie(30, (n) => filaCliente(n, 'Lina Mora', '320999', ['Cali', 'Valle del Cauca']))),
    // «Crear y actualizar» solo le agrega la dirección a un cliente que ya está.
    escritos: `SELECT count(DISTINCT s.user_id) FROM addresses a JOIN store_users s ON s.user_id = a.user_id WHERE s.store_id = $1 AND a.city = 'Cali'`,
  },
  {
    modulo: 'suppliers', seccion: 'proveedores', n: 120,
    antes: () => proveedores(serie(120, (n) => filaProveedor(n, 'Granos', '604444'))),
    despues: () => proveedores(serie(120, (n) => filaProveedor(n, 'Lácteos', '602999', ['Cali', 'Valle del Cauca']))),
    // Sin cambiar la dirección: que no vuelve es el hallazgo H1, con su propio caso.
    conTodo: () => proveedores(serie(120, (n) => filaProveedor(n, 'Lácteos', '602999'))),
    escritos: `SELECT count(*) FROM suppliers WHERE store_id = $1 AND name LIKE 'Lácteos%'`,
  },
];

describe.each(CORTES)('corte del servidor · $seccion', (c) => {
  async function tiendaCargada(): Promise<{ t: Tienda; base: Base; antes: Foto }> {
    const t = await crearTienda(e);
    const imp = await abrir(e, t, await excel('antes.xlsx', [c.antes()]));
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: c.n, created: c.n });
    await quieta(e, t);
    return { t, base: new Base(e, t), antes: await foto(e, t) };
  }
  async function crearYActualizar(t: Tienda): Promise<Importacion> {
    const imp = await abrir(e, t, await excel('despues.xlsx', [(c.conTodo ?? c.despues)()]));
    await imp.exigir('PATCH', `/tables/${imp.tabla(c.modulo).table_id}/movement`, { revision: imp.vista.revision, movement: 'upsert' });
    await imp.asentar();
    return imp;
  }

  it.each([['sin continuar', false], ['después de «Continuar»', true]] as const)(
    'D3 · «Crear y actualizar» cortado y deshecho %s: igual a su foto, o pide «Continuar»',
    async (_nombre, continuar) => {
      const { t, base, antes } = await tiendaCargada();
      const imp = await crearYActualizar(t);
      const escritos = () => base.numero(c.escritos, [t.store_id]);
      await cortarCarga(e, imp, async () => (await escritos()) > 0);
      const quedaron = await escritos();
      expect(imp.vista.status).toBe('partial');
      expect(quedaron).toBeGreaterThan(0); // el corte dejó escrito algo que ninguna fila cuenta
      const contados = imp.vista.tally.total.outcomes.updated;
      if (!continuar && c.pideContinuar) {
        const alCortar = await foto(e, t);
        for (const ruta of ['/revert/preview', '/revert']) {
          const res = await imp.pedir('POST', ruta, { scope: 'all' });
          expect([ruta, res.status, res.body.details?.reason]).toEqual([ruta, 409, 'continue_first']);
          expect(res.body.message).toContain('Pulsa «Continuar» primero');
        }
        expect(await foto(e, t)).toEqual(alCortar);
        anotar(`D3 ${c.seccion} cortada`, imp, { quedaron, contados, respuesta: 'continue_first' });
        return; // el caso siguiente continúa y deshace
      }
      if (continuar) {
        await imp.exigir('POST', '/continue', {});
        await imp.asentar();
        expect(imp.vista.tally.total.outcomes).toMatchObject({ error: 0, pending: 0 });
        expect(await escritos()).toBe(c.n);
        await quieta(e, t);
      }
      const r = await deshacer(imp);
      await quieta(e, t);
      const final = await foto(e, t);
      anotar(`D3 ${c.seccion} ${continuar ? 'continuada' : 'cortada'}`, imp, {
        quedaron, contados, previa: { ...r.previa, blocked: r.previa.blocked.slice(0, 3) }, estado_deshacer: r.vista.run_status, counts: r.vista.counts,
      });
      const comparar = c.sinDirecciones ? sinDirecciones : (f: Foto) => f;
      expect(comparar(final)).toEqual(comparar(antes));
      expect(limpio(r)).toEqual(LIMPIO);
    },
  );

  it('D4 · «Actualizar» para todos, cortado: la página cortada no deja nada y deshacer devuelve las anteriores', async () => {
    const { t, base, antes } = await tiendaCargada();
    const imp = await abrir(e, t, await excel('despues.xlsx', [c.despues()]));
    await elegirTodos(imp, c.modulo, 'update');
    const escritos = () => base.numero(c.escritos, [t.store_id]);
    // Cuenta desde otra conexión: solo ve las páginas que ya quedaron guardadas.
    await cortarCarga(e, imp, async () => (await escritos()) > 0);
    const quedaron = await escritos();
    expect(imp.vista.status).toBe('partial');
    expect(imp.vista.tally.total.outcomes.updated).toBe(quedaron);
    expect(quedaron).toBeLessThan(c.n);
    await quieta(e, t);
    const r = await deshacer(imp);
    await quieta(e, t);
    anotar(`D4 ${c.seccion}`, imp, { quedaron, counts: r.vista.counts });
    expect(await foto(e, t)).toEqual(antes);
    expect(limpio(r)).toEqual(LIMPIO);
  });
});

// Hallazgo H1 del informe (u6-35): al corregirlo, este caso avisa y se le quita `.failing`.
it.failing.each([
  ['suppliers', 'proveedores', (n: string, tel: string, ciudad?: string[]) => proveedores([filaProveedor(1, n, tel, ciudad)])],
  ['customers', 'clientes', (n: string, tel: string, ciudad?: string[]) => clientes([filaCliente(1, n, tel, ciudad)])],
] as const)('H1 · «Crear y actualizar» en %s, sin ningún corte: las direcciones deben volver a ser las de antes', async (modulo, seccion, hoja) => {
  const t = await crearTienda(e);
  const primera = await abrir(e, t, await excel('antes.xlsx', [hoja('Granos', '604444')]));
  await primera.cargar();
  const antes = await foto(e, t);
  const imp = await abrir(e, t, await excel('despues.xlsx', [hoja('Lácteos', '602999', ['Cali', 'Valle del Cauca'])]));
  await imp.exigir('PATCH', `/tables/${imp.tabla(modulo).table_id}/movement`, { revision: imp.vista.revision, movement: 'upsert' });
  await imp.asentar();
  await imp.cargar();
  const r = await deshacer(imp);
  const ciudades = (f: Foto) => Object.values(f[seccion]).flatMap((x) => (x.direcciones ?? [x.direccion]).map((d: any) => d.city));
  const final = await foto(e, t);
  anotar(`H1 ${seccion}`, imp, { ciudades: [ciudades(antes), ciudades(final)], resultado: limpio(r), notices: r.previa.notices });
  expect(ciudades(final)).toEqual(ciudades(antes));
});

it('D5 · la segunda dirección de un cliente no alcanzó a cargar: se reintenta, queda, y todo se deshace', async () => {
  const t = await crearTienda(e);
  const vacia = await foto(e, t);
  const persona = (calle: string): Celda[] => ['Ana Paz', '1054000900', 'ana@correo.test', '3101119000', calle, 'Medellín', 'Antioquia'];
  const imp = await abrir(e, t, await excel('dos.xlsx', [clientes([persona('Cl 1 # 1-1'), persona('Cl 2 # 2-2')])]));
  expect(imp.tabla('customers').counts.error).toBe(0);
  // El plazo de la página se acaba justo después de la primera dirección.
  const handler = e.servicio(ImportTargetRegistry).require('customers') as any;
  handler.outOfTime = () => true;
  try {
    await imp.cargar();
  } finally {
    delete handler.outOfTime;
  }
  await exigirCuadre(imp, { recibidas: 2, created: 1, error: 1 });
  const fuera = (await imp.resultados()).find((x) => x.outcome === 'error');
  const direcciones = async () => (await foto(e, t)).clientes['1054000900'].direcciones.map((d: any) => d.address_line1).sort();
  expect(await direcciones()).toEqual(['Cl 1 # 1-1']);
  const conUna = await foto(e, t);

  await imp.ver();
  const { data } = await imp.exigir('POST', '/retry-errors', { revision: imp.vista.revision });
  const hijo = new Importacion(e, t);
  hijo.id = data.public_id;
  await hijo.asentar();
  const [fila] = await hijo.filas(hijo.tabla('customers').table_id);
  anotar('D5 · reintento', hijo, { fuera, fila: { accion: fila.action, eleccion: fila.existing_choice, opciones: fila.existing_choices, cambios: fila.changes, avisos: fila.issues } });
  if (fila.action === 'skip') await elegirFila(hijo, 'customers', fila, 'update');
  await hijo.cargar();
  anotar('D5', hijo);
  expect(await direcciones()).toEqual(['Cl 1 # 1-1', 'Cl 2 # 2-2']);

  expect(limpio(await deshacer(hijo))).toEqual(LIMPIO);
  expect(await foto(e, t)).toEqual(conUna);
  expect(limpio(await deshacer(imp))).toEqual(LIMPIO);
  expect(await foto(e, t)).toEqual(vacia);
});

it('D6 · «Detener» a la mitad y «Continuar»: termina de cargar sin repetir, y se deshace', async () => {
  const t = await crearTienda(e);
  const base = new Base(e, t);
  const vacia = await foto(e, t);
  const imp = await abrir(e, t, await excel('largo.xlsx', [hojaProductos(filasProducto(400, 'PA'))]));
  expect((await imp.confirmar()).status).toBe(200);
  for (let i = 0; i < 1_200 && (await base.productos()) === 0; i++) await espera(50);
  // Las mismas llamadas que hace la pantalla con «Detener» y «Continuar».
  const detener = await imp.exigir('POST', '/cancel', {});
  await imp.asentar();
  const alParar = await base.productos();
  expect([imp.vista.status, detener.body.message]).toEqual(['partial', expect.any(String)]);
  expect(alParar).toBeGreaterThan(0);
  expect(alParar).toBeLessThan(400);
  expect(imp.vista.tally.total.outcomes).toMatchObject({ created: alParar, pending: 400 - alParar });
  expect(new Date(imp.vista.can_continue_until).getTime()).toBeGreaterThan(Date.now());

  await imp.exigir('POST', '/continue', {});
  await imp.asentar();
  expect(imp.vista.status).toBe('completed');
  await exigirCuadre(imp, { recibidas: 400, created: 400 });
  expect(await base.productos()).toBe(400);
  expect(await base.numero('SELECT count(DISTINCT sku) FROM products WHERE store_id = $1', [t.store_id])).toBe(400);
  await quieta(e, t);
  const existencias = await base.existencias();
  expect(existencias).toBe(400 * 5 - 5 * imp.vista.tally.total.created_without_stock);

  const r = await deshacer(imp);
  await quieta(e, t);
  anotar('D6', imp, { mensaje: detener.body.message, al_parar: alParar, existencias, counts: r.vista.counts });
  expect(await foto(e, t)).toEqual(vacia);
  await exigirArchivadosEnCero(e, t);
  expect(limpio(r)).toEqual(LIMPIO);
});

it('D7 · por módulo y por fila: solo se deshace lo pedido', async () => {
  const t = await crearTienda(e);
  const vacia = await foto(e, t);
  const imp = await abrir(e, t, await excel('partes.xlsx', [hojaProductos(filasProducto(3, 'PM')), clientes(serie(2, (n) => filaCliente(n, 'Rosa Gil', '310111')))]));
  await imp.cargar();
  await quieta(e, t);
  const todo = await foto(e, t);
  await deshacer(imp, { scope: 'modules', modules: ['customers'] });
  const sinClientes = await foto(e, t);
  expect(sinClientes).toEqual({ ...todo, clientes: {} });
  const { rows } = await e.sql.query(
    `SELECT i.id FROM import_run_items i JOIN import_runs r ON r.id = i.run_id WHERE r.public_id = $1 AND i.entity = 'products' AND i.entity_id = $2 LIMIT 1`,
    [imp.id, await producto(t, 'PM-00002')],
  );
  await deshacer(imp, { scope: 'items', item_ids: [Number(rows[0].id)] });
  await quieta(e, t);
  expect(Object.keys((await foto(e, t)).productos).sort()).toEqual(['PM-00001', 'PM-00003']);
  expect(await new Base(e, t).existencias()).toBe(10);
  const r = await deshacer(imp);
  await quieta(e, t);
  anotar('D7', imp, { previa: r.previa, counts: r.vista.counts });
  expect(await foto(e, t)).toEqual(vacia);
  expect(imp.vista.status).toBe('reverted');
});

it('D8 · quién puede deshacer y hasta cuándo: cajero, otra tienda y plazo vencido', async () => {
  const t = await crearTienda(e);
  const imp = await abrir(e, t, await excel('plazo.xlsx', [hojaProductos(filasProducto(2, 'PZ'))]));
  await imp.cargar();
  await quieta(e, t);
  const antes = await foto(e, t);
  const cajero = await crearPersona(e, t, 'cashier');
  const vecina = await crearTienda(e);
  const visto: Record<string, unknown> = {};
  for (const [quien, token, estado] of [['cajero', cajero.token, 403], ['otra tienda', vecina.dueno.token, 404]] as const) {
    for (const ruta of ['/revert/preview', '/revert', '/revert/blocked']) {
      const res = await e.llamar('POST', imp.ruta(ruta), { token, json: { scope: 'all' } });
      visto[`${quien} ${ruta}`] = [res.status, res.body?.error_code];
      expect([quien, ruta, res.status]).toEqual([quien, ruta, estado]);
    }
  }
  await e.sql.query(`UPDATE import_runs SET completed_at = completed_at - interval '8 days', undo_until = undo_until - interval '8 days' WHERE public_id = $1`, [imp.id]);
  const tarde = await imp.pedir('POST', '/revert', { scope: 'all' });
  visto['plazo vencido'] = [tarde.status, tarde.body?.error_code, tarde.body?.message];
  expect([tarde.status, tarde.body?.error_code]).toEqual([409, 'IMPORT_UNDO_WINDOW_CLOSED']);
  expect(await foto(e, t)).toEqual(antes);
  anotar('D8', imp, visto);
});

it('D9 · la compuerta de O2: abiertas las cuatro opciones y deshacer; lo de otras entregas sigue cerrado', async () => {
  const t = await crearTienda(e);
  const imp = await abrir(e, t, await excel('g.xlsx', [hojaProductos(filasProducto(2, 'GO'))]));
  const tabla = imp.tabla('products').table_id;
  const visto: Record<string, unknown> = {};
  const { IMPORT_DEFERRED_KINDS, IMPORT_TARGET_KEYS } = await import('src/domains/store/imports/contracts/imports-contract');
  const apagados = (IMPORT_TARGET_KEYS as readonly string[]).filter((k) => k in IMPORT_DEFERRED_KINDS);
  expect((IMPORT_TARGET_KEYS as readonly string[]).filter((k) => !apagados.includes(k)).sort()).toEqual(['customers', 'inventory_adjustments', 'products', 'suppliers']);
  for (const target_key of apagados) {
    const res = await imp.pedir('PATCH', `/tables/${tabla}/target`, { revision: imp.vista.revision, target_key });
    visto[target_key] = res.status;
    expect([target_key, res.status]).toEqual([target_key, 422]);
  }
  const ia = await imp.pedir('POST', '/ai-read', { revision: imp.vista.revision, mode: 'all' });
  expect([ia.status, ia.body?.details?.reason]).toEqual([409, 'ai_off']);
  const pdf = await imp.pedir('POST', '/upload-url', { file_name: 'factura.pdf', size_bytes: 6_000_000, mime: 'application/pdf', sha256: 'a'.repeat(64) });
  expect(pdf.status).toBe(415);
  await imp.cargar();
  const otra = await abrir(e, t, await excel('g2.xlsx', [hojaProductos(filasProducto(2, 'GO', 2_000, 6))]));
  expect((await repetidas(otra, 'products'))[0].existing_choices).toEqual(['keep', 'update', 'replace', 'create_separate']);
  expect((await previa(imp)).to_revert).toBeGreaterThan(0);
  anotar('D9', imp, { visto, ia: ia.body?.details, pdf: pdf.body?.error_code });
});

it('D10 · el ajuste de inventario por la vía de siempre: lo que dice la respuesta es lo que queda en la base', async () => {
  const t = await crearTienda(e);
  const base = new Base(e, t);
  const imp = await abrir(e, t, await excel('stock.xlsx', [hojaProductos(filasProducto(4, 'AJ'))]));
  await imp.cargar();
  await quieta(e, t);
  const antes = await foto(e, t);
  const ultimo = await base.numero('SELECT COALESCE(max(id), 0) FROM inventory_adjustments', []);
  const hoja = await excel('ajuste.xlsx', [{ nombre: 'Ajuste', filas: [['SKU', 'Cantidad Nueva', 'Descripción'], ['AJ-00001', 8, 'conteo'], ['AJ-00002', 3, 'conteo'], ['AJ-00003', 5, 'igual']] }]);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(hoja.contenido)]), hoja.nombre);
  form.append('location_id', String(t.bodegas[0].id));
  const res = await e.llamar('POST', 'store/inventory/adjustments/bulk/upload', { token: t.dueno.token, form });
  await quieta(e, t);
  const despues = await foto(e, t);
  const ajustes = (await e.sql.query(
    `SELECT p.sku, a.adjustment_type AS tipo, a.quantity_before AS antes, a.quantity_after AS despues, a.quantity_change AS cambio
     FROM inventory_adjustments a JOIN products p ON p.id = a.product_id WHERE p.store_id = $1 AND a.id > $2 ORDER BY a.id`,
    [t.store_id, ultimo],
  )).rows;
  anotar('D10', null, { status: res.status, respuesta: res.data, ajustes, contabilidad: movimientoContable(antes, despues) });
  expect(res.status).toBe(201);
  const hay = (sku: string) => despues.existencias[`${sku} ${t.bodegas[0].id}`].hay;
  expect(['AJ-00001', 'AJ-00002', 'AJ-00003', 'AJ-00004'].map(hay)).toEqual([8, 3, 5, 5]);
  expect(await base.existencias()).toBe(21);
  for (const fila of res.data.results.filter((x: any) => x.status === 'success')) expect([fila.sku, fila.quantity_after]).toEqual([fila.sku, hay(fila.sku)]);
  // +3 y −2 unidades de 2.000.
  const libros = Object.values(movimientoContable(antes, despues));
  expect(libros).toContain(2_000);
  expect(libros.reduce((a, b) => a + b, 0)).toBe(0);

  // Y la importación de antes ya no puede llevarse ese inventario: lo dice.
  const r = await deshacer(imp);
  await quieta(e, t);
  anotar('D10 · deshacer la importación', imp, { previa: r.previa, counts: r.vista.counts });
  const final = await foto(e, t);
  expect(Object.keys(final.productos).sort()).toEqual(expect.arrayContaining(['AJ-00001', 'AJ-00002']));
  expect(final.existencias[`AJ-00001 ${t.bodegas[0].id}`].hay).toBe(8);
  expect(r.previa.blocked.map((b: any) => b.revert_reason)).toContain('stock_moved_after');
});
