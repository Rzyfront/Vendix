import { IMPORT_ENABLED_SCOPE } from 'src/domains/store/imports/contracts/import-decisions';
import { excelGrande, type HojaGrande } from './archivos';
import { medirPaginas } from './corte';
import { anotarEvidencia, espera, levantar, medirMemoria, type EntornoB1 } from './entorno';
import { Base, crearTienda, exigirCuadre, Importacion } from './tienda';

/**
 * u6-qa1 · mediciones de la carga (criterio: ≤ 2,2 GiB). M1, M2 y M3 se corren
 * con `medir.sh` (Node a secas y el heap del worker de producción): dentro de
 * Jest el proceso ya parte de unos 2,5 GiB. Trae además la API y el cliente.
 * `B1_MEDIR` elige cuál: M1, M2, M3, M4 o M4E, cada una en su proceso.
 */
const TOPE_MIB = 2.2 * 1024;
const elegida = process.env.B1_MEDIR ?? '';
const medir = (id: string) => (elegida.split(',').includes(id) ? it : it.skip);

describe('B1 · mediciones de la carga', () => {
  let e: EntornoB1;
  beforeAll(async () => {
    e = await levantar();
  });
  afterAll(async () => e?.cerrar());

  async function recorrer(caso: string, hojas: HojaGrande[], productos: number): Promise<{ pico: number }> {
    const t = await crearTienda(e);
    const base = new Base(e, t);
    const archivo = excelGrande(`${caso}.xlsx`, hojas);
    global.gc?.();
    const memoria = medirMemoria();
    const paginas = medirPaginas(e);
    const imp = await new Importacion(e, t).crear();
    await imp.subir(archivo);
    await imp.analizar(1_500_000);
    const abrirMs = (await imp.exigir('GET', '')).ms;
    await imp.cargar({}, 3_000_000);
    const inicio = performance.now();
    const asientos = await base.asentados(productos, 1_800_000);
    const tx = paginas.parar();
    const { base: rss, pico } = memoria.parar();
    anotarEvidencia(caso, {
      rss_base_mib: rss, rss_pico_mib: pico, tope_mib: Math.round(TOPE_MIB), tiempos_ms: imp.tiempos, abrir_borrador_ms: abrirMs,
      asientos, asientos_despues_de_cargar_ms: performance.now() - inicio, paginas_tx_ms: tx, recuento: imp.vista.tally?.total, mb: +(archivo.contenido.length / 1048576).toFixed(1),
    });
    const fuera = hojas.filter((h) => h.tipo === 'ventas').reduce((s, h) => s + h.filas, 0);
    await exigirCuadre(imp, { recibidas: productos + fuera, created: productos, out_of_scope: fuera });
    expect(asientos).toEqual({ n: productos, total: productos * 10_000, descuadrados: 0 });
    return { pico };
  }

  medir('M1')('M1 · 10.000 productos con costo y sus 10.000 asientos', async () => {
    expect((await recorrer('M1', [{ nombre: 'Productos', tipo: 'productos', filas: 10_000, prefijo: 'M1' }], 10_000)).pico).toBeLessThanOrEqual(TOPE_MIB);
  }, 5_400_000);

  medir('M2')('M2 · 10.000 productos y 40.000 ventas fuera de alcance', async () => {
    const hojas: HojaGrande[] = [{ nombre: 'Productos', tipo: 'productos', filas: 10_000, prefijo: 'M2' }, { nombre: 'Ventas', tipo: 'ventas', filas: 40_000 }];
    expect((await recorrer('M2', hojas, 10_000)).pico).toBeLessThanOrEqual(TOPE_MIB);
  }, 5_400_000);

  // Informativo, para u5-15: B1 no deja pasar de 10.000. Se analizan las 50.000
  // y se carga durante 5 minutos: entera ocuparía la máquina cerca de una hora.
  medir('M3')('M3 · 50.000 productos: análisis completo y 5 minutos de carga', async () => {
    const alcance = IMPORT_ENABLED_SCOPE as { max_rows: number };
    const antes = alcance.max_rows;
    alcance.max_rows = 50_000;
    try {
      const t = await crearTienda(e);
      const base = new Base(e, t);
      const archivo = excelGrande('M3.xlsx', [{ nombre: 'Productos', tipo: 'productos', filas: 50_000, prefijo: 'M3' }]);
      global.gc?.();
      const analisis = medirMemoria();
      const imp = await new Importacion(e, t).crear();
      await imp.subir(archivo);
      await imp.analizar(1_500_000);
      const rssAnalisis = analisis.parar();
      const abrirMs = (await imp.exigir('GET', '')).ms;
      const carga = medirMemoria();
      const paginas = medirPaginas(e);
      const res = await imp.confirmar();
      expect(res.status).toBe(200);
      const porMinuto: number[] = [];
      for (let i = 0; i < 5; i++) {
        await espera(60_000);
        porMinuto.push(await base.productos());
      }
      anotarEvidencia('M3', { parcial: true, analisis: rssAnalisis, carga: carga.parar(), tiempos_ms: imp.tiempos, abrir_borrador_ms: abrirMs, productos_por_minuto: porMinuto, paginas_tx_ms: paginas.parar() });
      expect(porMinuto[4]).toBeGreaterThan(porMinuto[0]);
    } finally {
      alcance.max_rows = antes;
    }
  }, 3_000_000);

  // Página de 100 productos con existencias (tope 15 s) y de 25 clientes nuevos (tope 8 s); borrador de 10.000 con inventario.
  medir('M4')('M4 · páginas de la carga y borrador grande con dos bodegas', async () => {
    const t = await crearTienda(e, { bodegas: ['Principal', 'Norte'] });
    const imp = await new Importacion(e, t).crear();
    await imp.subir(excelGrande('borrador.xlsx', [{ nombre: 'Productos', tipo: 'productos', filas: 10_000, prefijo: 'M4' }]));
    await imp.analizar(1_500_000);
    // Con la bodega elegida, cada vista y cada edición recalculan los asientos: es el caso caro.
    const elegir = (await imp.decidir('location', (d) => d.options.find((o: { label: string }) => o.label.includes('Norte')).value)).ms;
    await imp.asentar();
    expect(imp.vista.stock_entry.entries_count).toBe(10_000);
    const abrir = [];
    for (let i = 0; i < 5; i++) abrir.push(Math.round((await imp.exigir('GET', '')).ms));
    const tabla = imp.tabla('products').table_id;
    const columnas = (await imp.exigir('GET', `/tables/${tabla}/columns`)).data;
    const nombre = (columnas.columns ?? columnas).find((c: { field: string }) => c.field === 'name');
    const [fila] = (await imp.exigir('GET', `/tables/${tabla}/rows?page=1&page_size=50`)).data.rows;
    const editar = [];
    for (let i = 0; i < 3; i++) {
      await imp.ver();
      const res = await imp.exigir('PATCH', `/tables/${tabla}/rows/${encodeURIComponent(fila.row_ref)}`, { revision: imp.vista.revision, cells: { [nombre.ref ?? nombre.column]: `Editado ${i}` } });
      editar.push(Math.round(res.ms));
    }
    anotarEvidencia('M4-borrador', { abrir_ms: abrir, editar_ms: editar, elegir_bodega_ms: Math.round(elegir), responder_cantidad_ms: Math.round(imp.tiempos.responder_cantidad), limite_ms: 2_000, analizar_ms: imp.tiempos.analizar });

    const t2 = await crearTienda(e);
    const clientes = await new Importacion(e, t2).crear();
    await clientes.subir(excelGrande('clientes.xlsx', [{ nombre: 'Clientes', tipo: 'clientes', filas: 250, prefijo: 'M4' }]));
    await clientes.analizar();
    const paginas = medirPaginas(e);
    await clientes.cargar();
    const tx = paginas.parar();
    await exigirCuadre(clientes, { recibidas: 250, created: 250 });
    anotarEvidencia('M4-clientes', { pagina_de_25_tx_ms: tx, tope_ms: 8_000, margen_ms: 8_000 - tx.max, tiempos_ms: clientes.tiempos });
    // 8 s es el presupuesto del escritor (se mira entre tandas de 10); 15 s, el corte de la transacción.
    expect(tx.max).toBeLessThan(15_000);
  }, 1_800_000);

  // Editar «Productos» vuelve a validar, dentro de la petición, la hoja «Existencias» entera (§18.4.2).
  medir('M4E')('M4E · editar una celda con 5.000 productos y 5.000 existencias en hojas aparte', async () => {
    const t = await crearTienda(e);
    const imp = await new Importacion(e, t).crear();
    await imp.subir(excelGrande('dos-hojas.xlsx', [
      { nombre: 'Productos', tipo: 'catalogo', filas: 5_000, prefijo: 'ME' },
      { nombre: 'Existencias', tipo: 'existencias', filas: 5_000, prefijo: 'ME' },
    ]));
    await imp.analizar(1_500_000);
    const tarjetas = await imp.responder({ movement: () => 'initial_stock' });
    expect(imp.vista.stock_entry).toMatchObject({ entries_count: 5_000, total: '50000000.00' });
    const editar = async (destino: string, campo: string, valor: string, codigo: string): Promise<number> => {
      const tabla = imp.tabla(destino).table_id;
      const columnas = (await imp.exigir('GET', `/tables/${tabla}/columns`)).data;
      const columna = (columnas.columns ?? columnas).find((c: { field: string }) => c.field === campo);
      const { rows } = (await imp.exigir('GET', `/tables/${tabla}/rows?page=1&page_size=50`)).data;
      const fila = rows.find((r: unknown) => JSON.stringify(r).includes(codigo));
      await imp.ver();
      const res = await imp.exigir('PATCH', `/tables/${tabla}/rows/${encodeURIComponent(fila.row_ref)}`, { revision: imp.vista.revision, cells: { [columna.ref ?? columna.column]: valor } });
      await imp.ver();
      return Math.round(res.ms);
    };
    const nombre: number[] = [];
    for (let i = 0; i < 3; i++) nombre.push(await editar('products', 'name', `Editado ${i}`, 'ME-00007'));
    // Prueba de que «Existencias» sí se revalida: sin su producto, esa fila ya no puede cargar.
    const codigo = [await editar('products', 'sku', 'ME-OTRO', 'ME-00007')];
    const errores = imp.tabla('inventory_adjustments').counts.error;
    const sinProducto = imp.vista.stock_entry.entries_count;
    codigo.push(await editar('products', 'sku', 'ME-00007', 'ME-OTRO'));
    const deVuelta = imp.vista.stock_entry.entries_count;
    const cantidad = [await editar('inventory_adjustments', 'quantity', '6', 'ME-00009')];
    anotarEvidencia('M4E', { tarjetas, editar_nombre_ms: nombre, editar_codigo_ms: codigo, editar_cantidad_ms: cantidad, asientos: [5_000, sinProducto, deVuelta], filas_de_existencias_con_error: errores, limite_ms: 2_000, tiempos_ms: imp.tiempos });
    expect([errores, sinProducto, deVuelta]).toEqual([1, 4_999, 5_000]);
  }, 1_800_000);
});
