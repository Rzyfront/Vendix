/* eslint-disable @typescript-eslint/no-explicit-any */
import { levantar, type EntornoB1 } from '../b1/entorno';
import { excel, hojaProductos, leerExcel, type Archivo, type Celda } from '../b1/archivos';
import { Base, crearTienda, exigirCuadre, type Importacion, type Tienda } from '../b1/tienda';
import {
  abrir, anotar, asignarColumna, deshacer, elegirFila, elegirTodos, escribir, exigirArchivadosEnCero, foto, movimientoContable, quieta, repetidas, tamano,
  type Eleccion, type Foto, type Modulo,
} from './repetidos';

/**
 * Aceptación de O2 (u6-qa2, ODD §18.4.3): las cuatro opciones de un repetido en
 * productos, clientes y proveedores, por fila y para todos, y su deshacer.
 *
 * Como dueño que vuelve a subir su lista, quiero elegir en cada repetido qué
 * hacer y poder arrepentirme, para poner al día mi tienda sin perder nada.
 */
let e: EntornoB1;
beforeAll(async () => {
  e = await levantar();
});
afterAll(async () => {
  await e?.cerrar();
});

const CABECERA_P = ['Código', 'Nombre', 'Precio', 'Costo', 'Cantidad', 'Descripción'];
const CABECERA_C = ['Nombre completo', 'Documento', 'Correo', 'Celular', 'Dirección', 'Ciudad', 'Departamento'];
const CABECERA_V = ['Código', 'Nombre', 'NIT', 'Correo', 'Teléfono', 'Dirección', 'Ciudad', 'Departamento'];

const CABECERA_T = ['SKU padre', 'Código', 'Nombre', 'Talla', 'Precio', 'Costo', 'Cantidad'];
/** El producto en una fila y cada talla en la suya, con el SKU del producto. */
const tallas = (codigo: string, nombre: string, precio: number, cantidades: Record<string, number>): Celda[][] => [
  [null, codigo, nombre, null, precio, 10_000, null],
  ...Object.entries(cantidades).map(([talla, n]): Celda[] => [codigo, `${codigo}-${talla}`, `${nombre} ${talla}`, talla, precio, 10_000, n]),
];

const productos = (nombre: string, filas: Celda[][], cabecera = CABECERA_P): Promise<Archivo> => excel(nombre, [hojaProductos(filas, cabecera)]);
const clientes = (nombre: string, filas: Celda[][]): Promise<Archivo> => excel(nombre, [{ nombre: 'Clientes', filas: [CABECERA_C, ...filas] }]);
const proveedores = (nombre: string, filas: Celda[][]): Promise<Archivo> => excel(nombre, [{ nombre: 'Proveedores', filas: [CABECERA_V, ...filas] }]);

/** Tienda con sus registros ya cargados, y su foto. */
async function conDatos(archivo: Archivo, creados: number): Promise<{ t: Tienda; base: Base; antes: Foto }> {
  const t = await crearTienda(e);
  const imp = await abrir(e, t, archivo);
  await imp.cargar();
  await exigirCuadre(imp, { recibidas: creados, created: creados });
  await quieta(e, t);
  return { t, base: new Base(e, t), antes: await foto(e, t) };
}

/** Deshace todo y exige la foto inicial, sin nada bloqueado ni fallido. */
async function deshacerIgual(caso: string, imp: Importacion, t: Tienda, antes: Foto): Promise<void> {
  const { previa, vista } = await deshacer(imp);
  await quieta(e, t);
  anotar(`${caso} · deshacer`, imp, { previa: { to_revert: previa.to_revert, blocked: previa.blocked, records: previa.records }, counts: vista.counts });
  expect(await foto(e, t)).toEqual(antes);
  await exigirArchivadosEnCero(e, t);
  expect(previa.blocked).toEqual([]);
  expect({ estado: vista.run_status, bloqueados: vista.counts.blocked, fallidos: vista.counts.failed, importacion: imp.vista.status }).toEqual({
    estado: 'reverted', bloqueados: 0, fallidos: 0, importacion: 'reverted',
  });
  expect(vista.counts.reverted).toBe(previa.to_revert);
}

/** Los libros cuadran y una cuenta (la del inventario) se movió justo `valor`; con 0, no se movió ninguna. */
function exigirAsiento(antes: Foto, despues: Foto, valor: number): void {
  const libros = Object.values(movimientoContable(antes, despues));
  if (valor === 0) expect(libros).toEqual([]);
  else expect(libros).toContain(valor);
  expect(libros.reduce((a, b) => a + b, 0)).toBe(0);
}

describe('O2 · productos', () => {
  const primero: Celda[][] = [
    ['RP-1', 'Café', 10_000, 2_000, 5, 'Molido 500 g'],
    ['RP-2', 'Arroz', 4_000, 2_000, 5, 'Bolsa 1 kg'],
    ['RP-3', 'Panela', 3_000, 2_000, 5, 'Bloque'],
    ['RP-4', 'Azúcar', 3_500, 2_000, 5, 'Morena'],
    ['RP-5', 'Sal', 1_500, 2_000, 5, 'No viene en el segundo archivo'],
  ];
  const segundo: Celda[][] = [
    ['RP-1', 'Café nuevo', 11_000, 2_000, 9, 'Otra'],
    ['RP-2', 'Arroz premium', 4_800, 2_000, 12, null],
    ['RP-3', 'Panela orgánica', 3_300, 2_000, 2, null],
    ['RP-4', 'Azúcar blanca', 3_900, 2_000, 4, 'Refinada'],
  ];

  it('P1 · una opción distinta en cada fila, con su existencia y su asiento, y deshacer', async () => {
    const { t, base, antes } = await conDatos(await productos('primero.xlsx', primero), 5);
    expect(tamano(antes)).toMatchObject({ productos: 5, existencias: 5, costos: 5 });
    expect(await base.existencias()).toBe(25);

    const imp = await abrir(e, t, await productos('segundo.xlsx', segundo));
    const filas = await repetidas(imp, 'products');
    // Lo que ve la persona antes de tocar nada: todas repetidas y todas «Dejar como está».
    expect(filas.map((f) => [f.action, f.existing_choice, f.existing_choices])).toEqual(
      Array(4).fill(['skip', 'keep', ['keep', 'update', 'replace', 'create_separate']]),
    );
    await elegirFila(imp, 'products', filas[1], 'update');
    await elegirFila(imp, 'products', filas[2], 'replace');
    const aparte = await elegirFila(imp, 'products', filas[3], 'create_separate');
    expect(aparte.row.action).toBe('error'); // pide un código libre
    await escribir(imp, 'products', filas[3], { sku: 'RP-4B' });
    const elegidas = (await imp.filas(imp.tabla('products').table_id)).sort((a, b) => a.row_number - b.row_number);
    expect(elegidas.map((f) => f.action)).toEqual(['skip', 'update', 'update', 'create']);
    anotar('P1 · cambios', imp, { cambios: elegidas.map((f) => ({ fila: f.row_number, accion: f.action, cambios: f.changes, avisos: f.issues })) });

    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 4, existing: 1, updated: 2, created: 1 });
    await quieta(e, t);
    const despues = await foto(e, t);
    anotar('P1', imp, { contabilidad: movimientoContable(antes, despues) });
    const ver = (sku: string) => {
      const p = despues.productos[sku];
      return [p.name, Number(p.base_price), Number(p.cost_price), p.description];
    };
    expect(despues.productos['RP-1']).toEqual(antes.productos['RP-1']);
    expect(ver('RP-2')).toEqual(['Arroz premium', 4_800, 2_000, 'Bolsa 1 kg']); // la celda vacía no borra
    expect(ver('RP-3')).toEqual(['Panela orgánica', 3_300, 2_000, null]); // la celda vacía limpia
    expect(despues.productos['RP-4']).toEqual(antes.productos['RP-4']);
    expect(ver('RP-4B')).toEqual(['Azúcar blanca', 3_900, 2_000, 'Refinada']);
    expect(despues.productos['RP-5']).toEqual(antes.productos['RP-5']);
    const hay = (sku: string) => despues.existencias[`${sku} ${t.bodegas[0].id}`].hay;
    expect(['RP-1', 'RP-2', 'RP-3', 'RP-4', 'RP-4B', 'RP-5'].map(hay)).toEqual([5, 12, 2, 5, 4, 5]);
    // +7, −3 y +4 unidades de 2.000: el inventario sube 16.000 en los libros.
    expect((await base.asientos()).descuadrados).toBe(0);
    exigirAsiento(antes, despues, 16_000);

    await deshacerIgual('P1', imp, t, antes);
  });

  it('P2 · cada opción para todos los repetidos, una importación por opción', async () => {
    const { t, base, antes } = await conDatos(await productos('primero.xlsx', primero), 5);
    const esperado: Record<Eleccion, { cuadre: Record<string, number>; hay: number; valor: number; descripcion: string | null }> = {
      keep: { cuadre: { existing: 4 }, hay: 25, valor: 0, descripcion: 'Bolsa 1 kg' },
      update: { cuadre: { updated: 4 }, hay: 32, valor: 14_000, descripcion: 'Bolsa 1 kg' }, // 9 + 12 + 2 + 4 + la sal
      replace: { cuadre: { updated: 4 }, hay: 32, valor: 14_000, descripcion: null },
      create_separate: { cuadre: { created: 4 }, hay: 52, valor: 54_000, descripcion: 'Bolsa 1 kg' }, // 27 unidades más
    };
    for (const opcion of Object.keys(esperado) as Eleccion[]) {
      const que = esperado[opcion];
      const imp = await abrir(e, t, await productos(`todos-${opcion}.xlsx`, segundo));
      const filas = await repetidas(imp, 'products');
      expect((await elegirTodos(imp, 'products', opcion)).data).toMatchObject({ updated: 4, left: 0 });
      if (opcion === 'create_separate') for (const [i, f] of filas.entries()) await escribir(imp, 'products', f, { sku: `RP-${i + 1}-N` });
      await imp.cargar();
      await exigirCuadre(imp, { recibidas: 4, ...que.cuadre });
      await quieta(e, t);
      const despues = await foto(e, t);
      anotar(`P2 ${opcion}`, imp, { contabilidad: movimientoContable(antes, despues) });
      expect([opcion, await base.existencias(), despues.productos['RP-2'].description]).toEqual([opcion, que.hay, que.descripcion]);
      exigirAsiento(antes, despues, que.valor);
      if (opcion === 'keep') expect(despues).toEqual(antes);
      else await deshacerIgual(`P2 ${opcion}`, imp, t, antes);
    }
  });

  it('P3 · con tallas: actualizar y reemplazar cada talla, y deshacer', async () => {
    const { t, base, antes } = await conDatos(
      await productos('tallas.xlsx', [...tallas('CAM', 'Camiseta', 30_000, { S: 2, M: 3, L: 4 }), ...tallas('PAN', 'Pantalón', 80_000, { S: 1, M: 1 })], CABECERA_T),
      7,
    );
    expect(tamano(antes)).toMatchObject({ productos: 2, existencias: 5 });
    for (const opcion of ['update', 'replace'] as const) {
      const imp = await abrir(e, t, await productos(
        `tallas-${opcion}.xlsx`,
        [...tallas('CAM', 'Camiseta', 33_000, { S: 6, M: 1, L: 9 }), ...tallas('PAN', 'Pantalón', 85_000, { S: 2, M: 0 })],
        CABECERA_T,
      ));
      await elegirTodos(imp, 'products', opcion);
      const filas = await imp.filas(imp.tabla('products').table_id);
      anotar(`P3 ${opcion} · filas`, imp, { filas: filas.map((f) => [f.row_number, f.action, f.matched_by, f.issues, f.changes]) });
      await imp.cargar();
      await quieta(e, t);
      const despues = await foto(e, t);
      anotar(`P3 ${opcion}`, imp, { existencias: despues.existencias, contabilidad: movimientoContable(antes, despues) });
      expect(imp.vista.tally.total.outcomes.error).toBe(0);
      expect(await base.existencias()).toBe(18); // 6 + 1 + 9 y 2 + 0
      exigirAsiento(antes, despues, 70_000); // de 11 a 18 unidades de 10.000
      await deshacerIgual(`P3 ${opcion}`, imp, t, antes);
    }
  });

  it('P4 · otro costo en el archivo: el costo del producto no cambia y lo dice; al deshacer, todo queda como estaba', async () => {
    const { t, antes } = await conDatos(await productos('primero.xlsx', primero), 5);
    const imp = await abrir(e, t, await productos('costo.xlsx', [['RP-1', 'Café', 10_000, 2_600, 8], ['RP-2', 'Arroz', 4_000, 1_500, 5]], CABECERA_P.slice(0, 5)));
    await elegirTodos(imp, 'products', 'update');
    const filas = await imp.filas(imp.tabla('products').table_id);
    for (const f of filas) expect(f.issues.map((i: any) => i.code)).toContain('cost_not_updated');
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 2, updated: 1, unchanged: 1 });
    await quieta(e, t);
    const despues = await foto(e, t);
    anotar('P4', imp, { costos: [antes.costos, despues.costos], costo_del_producto: ['RP-1', 'RP-2'].map((k) => despues.productos[k].cost_price), contabilidad: movimientoContable(antes, despues) });
    expect(despues.productos['RP-2']).toEqual(antes.productos['RP-2']);
    expect(despues.existencias[`RP-1 ${t.bodegas[0].id}`].hay).toBe(8);
    await deshacerIgual('P4', imp, t, antes);
  });

  // Era el hallazgo H2, corregido en la integración: la talla nueva ya no retiene al producto.
  it('P5 · talla nueva con existencias en un producto que ya estaba: solo ella se queda, en 0 y con su motivo (§5.3.1)', async () => {
    const { t, antes } = await conDatos(await productos('tallas.xlsx', tallas('CAM', 'Camiseta', 30_000, { S: 2, M: 3 }), CABECERA_T), 3);
    const imp = await abrir(e, t, await productos('talla-nueva.xlsx', tallas('CAM', 'Camiseta', 33_000, { S: 2, M: 3, XL: 7 }), CABECERA_T));
    await elegirTodos(imp, 'products', 'update');
    await imp.cargar();
    await quieta(e, t);
    const cargada = await foto(e, t);
    expect(cargada.existencias[`CAM CAM-XL ${t.bodegas[0].id}`].hay).toBe(7);
    expect(Number(cargada.productos.CAM.base_price)).toBe(33_000);

    const { previa, vista } = await deshacer(imp);
    await quieta(e, t);
    const { Bloqueados } = await leerExcel((await imp.exigir('GET', '/reverts/latest/blocked')).raw);
    anotar('P5', imp, { previa, counts: vista.counts, Bloqueados });
    const final = await foto(e, t);
    const { variantes, ...camiseta } = final.productos.CAM;
    // El producto, S y M como antes, y todo lo demás de la tienda; de más, solo la XL.
    expect({ ...final, productos: { CAM: { ...camiseta, variantes: variantes.filter((v: any) => v.sku !== 'CAM-XL') } } }).toEqual(antes);
    expect(variantes.map((v: any) => v.sku).sort()).toEqual(['CAM-M', 'CAM-S', 'CAM-XL']);
    expect(previa.blocked_records.map((b: any) => b.label)).toEqual(['Camiseta · XL']);
    expect([previa.blocked_total, vista.counts.blocked, vista.counts.failed]).toEqual([1, 1, 0]);
    expect(Bloqueados.slice(1).map((f) => f.slice(-2))).toEqual([['Camiseta · XL', 'XL quedó en 0; elimínala desde el producto si ya no la necesitas']]);
  });

  it('P6 · cada talla en su fila con el mismo código y sin «SKU padre»: carga una y dice que las demás se repiten', async () => {
    const t = await crearTienda(e);
    const imp = await abrir(e, t, await productos('mismo-codigo.xlsx', ['S', 'M', 'L'].map((x) => ['CAM', 'Camiseta', x, 30_000, 10_000, 2]), ['Código', 'Nombre', 'Talla', 'Precio', 'Costo', 'Cantidad']));
    const filas = await imp.filas(imp.tabla('products').table_id);
    await imp.cargar();
    anotar('P6', imp, { filas: filas.map((f) => [f.row_number, f.action, f.issues]) });
    await exigirCuadre(imp, { recibidas: 3, created: 1, excluded: 2 });
    expect(filas.filter((f) => f.issues.some((i: any) => i.code === 'duplicate_in_file'))).toHaveLength(2);
  });

  it('P7 · categoría y marca que crea la importación: al deshacer no quedan huérfanas', async () => {
    const { t, antes } = await conDatos(await productos('primero.xlsx', primero), 5);
    const imp = await abrir(e, t, await productos(
      'catalogo.xlsx',
      [['RP-1', 'Café', 10_000, 2_000, 5, 'Despensa', 'La Loma'], ['RP-9', 'Té', 6_000, 2_000, 3, 'Despensa', 'La Loma']],
      [...CABECERA_P.slice(0, 5), 'Categoría', 'Marca'],
    ));
    await elegirTodos(imp, 'products', 'update');
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 2, updated: 1, created: 1 });
    await quieta(e, t);
    const despues = await foto(e, t);
    expect([antes, despues].map((f) => [tamano(f).categorias, tamano(f).marcas])).toEqual([[0, 0], [1, 1]]);
    expect(despues.productos['RP-1'].categorias).toHaveLength(1);
    await deshacerIgual('P7', imp, t, antes);
  });
});

/** Lo mismo en clientes y proveedores: cambian la prueba y el archivo, no las reglas. */
interface Terceros {
  modulo: Modulo;
  seccion: 'clientes' | 'proveedores';
  primero: (slug: string) => Promise<Archivo>;
  segundo: (slug: string) => Promise<Archivo>;
  claves: string[];
  /** Dato que en el segundo archivo viene vacío, y lo que tenía. */
  vacio: [string, string];
  nuevo: (i: number, slug: string) => Record<string, string>;
  nombre: (registro: any) => string;
}

const TERCEROS: Terceros[] = [
  {
    modulo: 'customers',
    seccion: 'clientes',
    claves: ['1052000001', '1052000002', '1052000003', '1052000004'],
    vacio: ['phone', '+573101110002'],
    primero: (s) =>
      clientes('clientes-1.xlsx', [1, 2, 3, 4].map((n) => [`Marta Ruiz ${n}`, `105200000${n}`, `c${n}-${s}@correo.test`, `310111000${n}`, `Cl ${n} # 2-3`, 'Medellín', 'Antioquia'])),
    segundo: (s) =>
      clientes('clientes-2.xlsx', [1, 2, 3, 4].map((n) => [`Lina Mora ${n}`, `105200000${n}`, `c${n}-${s}@correo.test`, n === 4 ? '3209990004' : null, `Av ${n} # 10-10`, 'Cali', 'Valle del Cauca'])),
    nuevo: (i, s) => ({ document_number: `105300000${i + 1}`, email: `aparte${i}-${s}@correo.test` }),
    nombre: (u) => `${u.first_name} ${u.last_name}`,
  },
  {
    modulo: 'suppliers',
    seccion: 'proveedores',
    claves: ['PV-1', 'PV-2', 'PV-3', 'PV-4'],
    vacio: ['phone', '+576044440002'],
    primero: () =>
      proveedores('proveedores-1.xlsx', [1, 2, 3, 4].map((n) => [`PV-${n}`, `Granos ${n} SAS`, `81100000${n}`, `ventas${n}@prov.test`, `604444000${n}`, `Cr ${n} # 1-1`, 'Medellín', 'Antioquia'])),
    segundo: () =>
      proveedores('proveedores-2.xlsx', [1, 2, 3, 4].map((n) => [`PV-${n}`, `Lácteos ${n} SAS`, `81100000${n}`, `otro${n}@prov.test`, n === 4 ? '6029990004' : null, `Av ${n} # 9-9`, 'Cali', 'Valle del Cauca'])),
    nuevo: (i) => ({ code: `PX-${i + 1}`, tax_id: `81200000${i + 1}` }),
    nombre: (p) => p.name,
  },
];

describe.each(TERCEROS)('O2 · $seccion', (m) => {
  const nombreNuevo = (n: number) => (m.modulo === 'customers' ? `Lina Mora ${n}` : `Lácteos ${n} SAS`);

  it('T1 · una opción distinta en cada fila, y deshacer', async () => {
    const primero = await m.primero(`t1${m.modulo}`);
    const { t, antes } = await conDatos(primero, 4);
    expect(Object.keys(antes[m.seccion]).sort()).toEqual(m.claves);
    const imp = await abrir(e, t, await m.segundo(`t1${m.modulo}`));
    const filas = await repetidas(imp, m.modulo);
    expect(filas.map((f) => [f.action, f.existing_choice])).toEqual(Array(4).fill(['skip', 'keep']));
    await elegirFila(imp, m.modulo, filas[1], 'update');
    await elegirFila(imp, m.modulo, filas[2], 'replace');
    expect((await elegirFila(imp, m.modulo, filas[3], 'create_separate')).row.action).toBe('error');
    await escribir(imp, m.modulo, filas[3], m.nuevo(3, `t1${m.modulo}`));
    const elegidas = (await imp.filas(imp.tabla(m.modulo).table_id)).sort((a, b) => a.row_number - b.row_number);
    anotar(`T1 ${m.seccion} · cambios`, imp, { cambios: elegidas.map((f) => ({ fila: f.row_number, accion: f.action, cambios: f.changes, avisos: f.issues })) });
    expect(elegidas.map((f) => f.action)).toEqual(['skip', 'update', 'update', 'create']);

    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 4, existing: 1, updated: 2, created: 1 });
    const despues = await foto(e, t);
    anotar(`T1 ${m.seccion}`, imp, { despues: despues[m.seccion] });
    const [a, b, c, d] = m.claves;
    const [campo, valor] = m.vacio;
    expect(despues[m.seccion][a]).toEqual(antes[m.seccion][a]);
    expect([m.nombre(despues[m.seccion][b]), despues[m.seccion][b][campo]]).toEqual([nombreNuevo(2), valor]);
    expect([m.nombre(despues[m.seccion][c]), despues[m.seccion][c][campo] ?? null]).toEqual([nombreNuevo(3), null]);
    expect(despues[m.seccion][d]).toEqual(antes[m.seccion][d]);
    expect(Object.keys(despues[m.seccion]).length).toBe(5);

    await deshacerIgual(`T1 ${m.seccion}`, imp, t, antes);
  });

  it('T2 · cada opción para todos los repetidos, una importación por opción', async () => {
    const slug = `t2${m.modulo}`;
    const { t, antes } = await conDatos(await m.primero(slug), 4);
    const cuadre: Record<Eleccion, Record<string, number>> = { keep: { existing: 4 }, update: { updated: 4 }, replace: { updated: 4 }, create_separate: { created: 4 } };
    for (const opcion of Object.keys(cuadre) as Eleccion[]) {
      const imp = await abrir(e, t, await m.segundo(slug));
      const filas = await repetidas(imp, m.modulo);
      expect((await elegirTodos(imp, m.modulo, opcion)).data).toMatchObject({ updated: 4, left: 0 });
      if (opcion === 'create_separate') for (const [i, f] of filas.entries()) await escribir(imp, m.modulo, f, m.nuevo(i, slug));
      await imp.cargar();
      await exigirCuadre(imp, { recibidas: 4, ...cuadre[opcion] });
      const despues = await foto(e, t);
      anotar(`T2 ${m.seccion} ${opcion}`, imp);
      if (opcion === 'keep') {
        expect(despues).toEqual(antes);
        continue;
      }
      expect([opcion, Object.keys(despues[m.seccion]).length]).toEqual([opcion, opcion === 'create_separate' ? 8 : 4]);
      expect(despues[m.seccion][m.claves[1]][m.vacio[0]] ?? null).toBe(opcion === 'replace' ? null : m.vacio[1]);
      expect(m.nombre(despues[m.seccion][m.claves[0]])).toBe(opcion === 'create_separate' ? m.nombre(antes[m.seccion][m.claves[0]]) : nombreNuevo(1));
      await deshacerIgual(`T2 ${m.seccion} ${opcion}`, imp, t, antes);
    }
  });

  // Una columna vacía en todas las filas queda sin campo a propósito: un archivo con columnas de sobra no borra datos.
  it('T3 · «Reemplazar» con el teléfono vacío en todas las filas: sin asignar la columna no cambia; asignada, se limpia', async () => {
    const slug = `t3${m.modulo}`;
    const { t, antes } = await conDatos(await m.primero(slug), 4);
    const [columna, archivo] = await (m.modulo === 'customers'
      ? (['Celular', clientes('sin-celular.xlsx', [1, 2].map((n) => [`Lina Mora ${n}`, `105200000${n}`, `c${n}-${slug}@correo.test`, null, null, null, null]))] as const)
      : (['Teléfono', proveedores('sin-telefono.xlsx', [1, 2].map((n) => [`PV-${n}`, `Lácteos ${n} SAS`, `81100000${n}`, null, null, null, null, null]))] as const));
    const telefonos = (f: Foto) => m.claves.map((k) => f[m.seccion][k].phone ?? null);
    const [a, b, c, d] = telefonos(antes);
    expect([a, b, c, d].every(Boolean)).toBe(true);
    for (const asignada of [false, true]) {
      const imp = await abrir(e, t, await archivo);
      if (asignada) await asignarColumna(imp, m.modulo, columna, 'phone');
      await elegirTodos(imp, m.modulo, 'replace');
      const [fila] = await imp.filas(imp.tabla(m.modulo).table_id);
      await imp.cargar();
      await exigirCuadre(imp, { recibidas: 2, updated: 2 });
      const despues = await foto(e, t);
      const caso = `T3 ${m.seccion} ${asignada ? 'asignada' : 'sin asignar'}`;
      anotar(caso, imp, { telefonos: telefonos(despues), cambios: fila.changes, avisos: fila.issues });
      expect(m.nombre(despues[m.seccion][m.claves[0]])).toBe(nombreNuevo(1));
      expect(telefonos(despues)).toEqual(asignada ? [null, null, c, d] : [a, b, c, d]);
      await deshacerIgual(caso, imp, t, antes);
    }
  });
});
