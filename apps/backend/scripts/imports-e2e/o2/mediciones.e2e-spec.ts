/* eslint-disable @typescript-eslint/no-explicit-any */
import { medirPaginas } from '../b1/corte';
import { espera, levantar, type EntornoB1, type Respuesta } from '../b1/entorno';
import { excel, filasProducto, hojaProductos, type Celda, type Hoja } from '../b1/archivos';
import { crearTienda, exigirCuadre, type Importacion, type Tienda } from '../b1/tienda';
import { abrir, anotar, elegirTodos, habilitarVentas, quieta, vender, type Eleccion, type Modulo } from './repetidos';

/**
 * Mediciones de O2 (u6-qa2): cuánto tarda una página de repetidos elegidos,
 * cuántas filas se quedan sin tiempo, y cuánto espera una venta cuyo producto
 * está dentro de una página de conteo. No fijan un máximo: los números van al
 * informe y dependen de la máquina.
 */
let e: EntornoB1;
beforeAll(async () => {
  e = await levantar();
});
afterAll(async () => {
  await e?.cerrar();
});

const TALLAS = ['S', 'M', 'L'];
const conTallas = (n: number, precio: number, cantidad?: number): Hoja =>
  hojaProductos(
    Array.from({ length: n }, (_, i) => `TA-${String(i + 1).padStart(3, '0')}`).flatMap((sku): Celda[][] => [
      [null, sku, `Camisa ${sku}`, null, precio, 10_000, ...(cantidad === undefined ? [] : [null])],
      ...TALLAS.map((t): Celda[] => [sku, `${sku}-${t}`, `Camisa ${sku} ${t}`, t, precio, 10_000, ...(cantidad === undefined ? [] : [cantidad])]),
    ]),
    ['SKU padre', 'Código', 'Nombre', 'Talla', 'Precio', 'Costo', ...(cantidad === undefined ? [] : ['Cantidad'])],
  );
const personas = (n: number, nombre: string, cel: string): Hoja => ({
  nombre: 'Clientes',
  filas: [
    ['Nombre completo', 'Documento', 'Correo', 'Celular', 'Dirección', 'Ciudad', 'Departamento'],
    ...Array.from({ length: n }, (_, i): Celda[] => [`${nombre} ${i + 1}`, String(1_056_000_001 + i), `m${i}@correo.test`, `${cel}${String(i).padStart(4, '0')}`, `Cl ${i + 1} # 1-1`, 'Medellín', 'Antioquia']),
  ],
});

const sinTiempo = async (imp: Importacion): Promise<Record<string, number>> =>
  Object.fromEntries(
    (await e.sql.query(
      `SELECT concat_ws(' ', o.outcome, o.failure_code) AS que, count(*)::int AS n FROM import_row_outcomes o JOIN import_runs r ON r.id = o.run_id
       WHERE r.public_id = $1 GROUP BY 1 ORDER BY 1`,
      [imp.id],
    )).rows.map((r: any) => [r.que, r.n]),
  );

async function medir(caso: string, modulo: Modulo, antes: Hoja, despues: Hoja, recibidas: number, opciones: Eleccion[] = ['update', 'replace']): Promise<void> {
  for (const opcion of opciones) {
    const t = await crearTienda(e);
    const primera = await abrir(e, t, await excel('antes.xlsx', [antes]));
    await primera.cargar();
    expect(primera.vista.tally.total.outcomes.error).toBe(0);
    await quieta(e, t);
    const imp = await abrir(e, t, await excel('despues.xlsx', [despues]));
    expect((await elegirTodos(imp, modulo, opcion)).data.updated).toBe(recibidas);
    const paginas = medirPaginas(e);
    try {
      await imp.cargar();
    } finally {
      anotar(`${caso} ${opcion}`, imp, { transacciones: paginas.parar(), filas: await sinTiempo(imp), sin_inventario: imp.vista.tally?.total.created_without_stock });
    }
    expect(imp.vista.tally.total.received).toBe(recibidas);
  }
}

it('M1 · 100 productos con 3 tallas elegidos, sin cantidad', () => medir('M1', 'products', conTallas(100, 30_000), conTallas(100, 33_000), 400), 600_000);
it('M2 · 100 productos con 3 tallas elegidos, con cantidad', () => medir('M2', 'products', conTallas(100, 30_000, 2), conTallas(100, 33_000, 5), 400), 600_000);
it('M3 · 25 clientes elegidos, con su dirección', () => medir('M3', 'customers', personas(25, 'Rosa', '3101110'), personas(25, 'Lina', '3209990'), 25), 600_000);

it('M4 · una venta de un producto que está dentro de una página de conteo', async () => {
  const t: Tienda = await crearTienda(e);
  const metodo = await habilitarVentas(e, t);
  const n = 50; // una página de conteo completa
  const primera = await abrir(e, t, await excel('stock.xlsx', [hojaProductos(filasProducto(n, 'VE', 2_000, 100))]));
  await primera.cargar();
  await exigirCuadre(primera, { recibidas: n, created: n });
  await quieta(e, t);
  const { rows } = await e.sql.query('SELECT id, sku, name FROM products WHERE store_id = $1 ORDER BY sku', [t.store_id]);
  const venta = (p: any): Promise<Respuesta> => vender(e, t, { metodo, product_id: p.id, nombre: p.name, cantidad: 1, precio: 5_000 });
  const hay = async (p: any) => (await e.sql.query('SELECT sum(quantity_on_hand)::int AS n FROM stock_levels WHERE product_id = $1', [p.id])).rows[0].n;

  const libres: number[] = [];
  for (let i = 0; i < 6; i++) {
    const r = await venta(rows[i]);
    expect(r.status).toBe(201);
    libres.push(Math.round(r.ms));
  }
  const muestras: unknown[] = [];
  for (const [vuelta, cual] of [0, n - 1, 0, n - 1].entries()) {
    const p = rows[cual];
    const conteo = 200 + vuelta;
    const imp = await abrir(e, t, await excel(`conteo-${vuelta}.xlsx`, [hojaProductos(filasProducto(n, 'VE', 2_000, conteo))]));
    await elegirTodos(imp, 'products', 'update');
    const paginas = medirPaginas(e);
    const carga = imp.cargar();
    carga.catch(() => undefined); // su error sale en el await de abajo
    // Espera a que la página tenga tomadas las existencias de ese producto.
    let tomado = false;
    for (let i = 0; i < 6_000 && !tomado; i++) {
      tomado = (await e.sql.query('SELECT id FROM stock_levels WHERE product_id = $1 FOR UPDATE SKIP LOCKED', [p.id])).rows.length === 0;
      if (!tomado) await espera(5);
    }
    const r = await venta(p);
    await carga;
    const transacciones = paginas.parar();
    await quieta(e, t);
    const queda = await hay(p);
    muestras.push({ producto: p.sku, tomado, venta_ms: Math.round(r.ms), status: r.status, mensaje: r.status === 201 ? undefined : r.body?.message, pagina_ms: transacciones.max, conteo, queda, filas: await sinTiempo(imp) });
    anotar(`M4 vuelta ${vuelta + 1}`, imp, { muestra: muestras[muestras.length - 1] as any });
  }
  anotar('M4', null, { ventas_libres_ms: libres, muestras });
  for (const m of muestras as any[]) {
    expect([m.tomado, m.status]).toEqual([true, 201]);
    // La venta esperó al conteo: una unidad menos que lo contado, sin perder ninguna de las dos.
    expect(m.queda).toBe(m.conteo - 1);
  }
}, 600_000);
