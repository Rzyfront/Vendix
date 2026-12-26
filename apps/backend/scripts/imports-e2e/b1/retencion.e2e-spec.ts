/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import { ImportRetentionService } from 'src/domains/store/imports/cleanup/import-retention.service';
import { excel, filasProducto, hojaProductos } from './archivos';
import { cortarCarga, enOrden } from './corte';
import { anotarEvidencia, espera, levantar, type EntornoB1 } from './entorno';
import { Base, crearTienda, exigirCuadre, exigirInventario, Importacion, type Tienda } from './tienda';

/**
 * u6-qa1 · retención (u2-11, ODD §4.4): dos conexiones de verdad compiten por
 * la misma importación, y después de purgar no queda ningún dato personal.
 */
const DIA = 86_400_000;

describe('B1 · retención', () => {
  let e: EntornoB1;
  beforeAll(async () => {
    e = await levantar();
  });
  afterAll(async () => e?.cerrar());

  const barrer = (dias: number) => e.servicio(ImportRetentionService).sweep(new Date(Date.now() + dias * DIA));
  const abrir = async (t: Tienda, prefijo: string, n: number): Promise<Importacion> => {
    const imp = await new Importacion(e, t).crear();
    await imp.subir(await excel(`${prefijo}.xlsx`, [hojaProductos(filasProducto(n, prefijo))]));
    await imp.analizar();
    return imp;
  };
  const filasDe = (base: Base, imp: Importacion): Promise<number> =>
    base.numero('SELECT count(*) FROM import_staging_rows s JOIN import_runs r ON r.id = s.run_id WHERE r.public_id = $1', [imp.id]);

  /** Productos de la tienda sin existencias ni ítem que los una a la importación. */
  const sinRastro = (t: Tienda, imp: Importacion): Promise<number> =>
    new Base(e, t).numero(
      `SELECT count(*) FROM products p WHERE p.store_id = $1
         AND NOT EXISTS (SELECT 1 FROM stock_levels s WHERE s.product_id = p.id AND s.quantity_on_hand <> 0)
         AND NOT EXISTS (SELECT 1 FROM import_run_items i JOIN import_runs r ON r.id = i.run_id
                         WHERE r.public_id = $2 AND i.entity = 'products' AND i.entity_id::text = p.id::text)`,
      [t.store_id, imp.id],
    );

  it('R01 · tomada por otra conexión: el barrido la salta; al soltarla, la purga', async () => {
    const t = await crearTienda(e);
    const base = new Base(e, t);
    const imp = await abrir(t, 'R1', 20);
    await imp.cargar();
    const antes = await filasDe(base, imp);
    expect(antes).toBe(20);
    const otra = await e.sql.connect();
    try {
      await otra.query('BEGIN');
      await otra.query('SELECT id FROM import_runs WHERE public_id = $1 FOR UPDATE', [imp.id]);
      const pasada = await barrer(8);
      expect(pasada.errors).toEqual([]);
      expect(await filasDe(base, imp)).toBe(20);
    } finally {
      await otra.query('ROLLBACK');
      otra.release();
    }
    const siguiente = await barrer(8);
    expect(siguiente.errors).toEqual([]);
    expect(await filasDe(base, imp)).toBe(0);
    // Un mes después el recuento y el original siguen.
    await imp.ver();
    await exigirCuadre(imp, { recibidas: 20, created: 20 });
    expect((await imp.pedir('GET', `/sources/${imp.vista.sources[0].source_id}/original`)).status).toBe(200);
    anotarEvidencia('R01', { retenida: 20, despues: 0, pasada: siguiente });
  });

  // La carga se corta con los 50 productos de la segunda página ya escritos. La
  // purga y «Continuar» la encuentran «Incompleta» a la vez, y cada caso fija
  // cuál entra primero: no depende de lo rápido que vaya la máquina.
  const cortada = async (prefijo: string): Promise<{ t: Tienda; base: Base; imp: Importacion; alCorte: { con_inventario: number; sin_inventario: number } }> => {
    const t = await crearTienda(e);
    const base = new Base(e, t);
    const imp = await abrir(t, prefijo, 150);
    await cortarCarga(e, imp, async () => (await base.productos()) >= 150);
    expect(imp.vista.status).toBe('partial');
    await exigirCuadre(imp, { recibidas: 150, created: 100, pending: 50 });
    const alCorte = await exigirInventario(imp, base, { creados: 100, cantidad: 5, costo: 2_000, avisos: true });
    return { t, base, imp, alCorte };
  };
  const continuar = (imp: Importacion) => () => imp.pedir('POST', '/continue', { revision: imp.vista.revision });

  it('R02a · la purga le gana a «Continuar»: 409, y el recuento dice lo que hay en la base (u6-32)', async () => {
    const { t, base, imp, alCorte } = await cortada('R2A');
    const [pasada, res] = await enOrden(e, imp, () => barrer(8), continuar(imp));
    await imp.asentar();
    expect(pasada.errors).toEqual([]);
    expect([res.status, res.body?.error_code]).toEqual([409, 'IMPORT_RUN_STATE_CONFLICT']);
    expect([imp.vista.status, imp.vista.close_reason]).toEqual(['completed', 'auto_closed']);
    // Los 50 productos de la página cortada salen como creados y sin existencias,
    // cada uno con su ítem; el cierre no escribe productos, existencias ni asientos.
    await exigirCuadre(imp, { recibidas: 150, created: 150 });
    expect(await base.productos()).toBe(150);
    expect(await sinRastro(t, imp)).toBe(0);
    const items = await base.numero(
      `SELECT count(DISTINCT i.entity_id) FROM import_run_items i JOIN import_runs r ON r.id = i.run_id WHERE r.public_id = $1 AND i.entity = 'products'`,
      [imp.id],
    );
    expect(items).toBe(150);
    const { con_inventario: con, sin_inventario: sin } = alCorte;
    expect(await base.existencias()).toBe(con * 5);
    expect(await base.asientos()).toEqual({ n: con, total: con * 5 * 2_000, descuadrados: 0 });
    // Lo que lee la persona: cuántos quedaron sin existencias, y cuáles.
    expect(imp.vista.tally.total.created_without_stock).toBe(sin + 50);
    const motivos = imp.vista.tally.tables.flatMap((x: any) => x.stock_reasons.map((m: any) => [m.code, m.count]));
    expect(Object.fromEntries(motivos)).toEqual({ IMPORT_ROW_INTERRUPTED: 50, ...(sin ? { stock_no_time: sin } : {}) });
    const cortadas = await base.numero(
      `SELECT count(*) FROM import_row_outcomes o JOIN import_runs r ON r.id = o.run_id
       WHERE r.public_id = $1 AND o.outcome = 'created' AND o.failure_code = 'stock_not_loaded' AND o.row_number > 101`,
      [imp.id],
    );
    expect(cortadas).toBe(50);
    anotarEvidencia('R02a', { continuar: res.status, cierre: imp.vista.close_reason, recuento: imp.vista.tally.total, productos: 150, items, productos_sin_rastro: 0, inventario: alCorte });
  }, 600_000);

  it('R02b · «Continuar» le gana a la purga: termina entera y el barrido no la cierra', async () => {
    const { t, base, imp, alCorte } = await cortada('R2B');
    const [res, pasada] = await enOrden(e, imp, continuar(imp), () => barrer(8));
    expect(res.status).toBe(200);
    expect(pasada.errors).toEqual([]);
    await imp.asentar();
    expect([imp.vista.status, imp.vista.close_reason]).toEqual(['completed', null]);
    await exigirCuadre(imp, { recibidas: 150, created: 150 });
    expect(await base.productos()).toBe(150);
    expect(await sinRastro(t, imp)).toBe(0);
    const inventario = await exigirInventario(imp, base, { creados: 150, cantidad: 5, costo: 2_000 });
    anotarEvidencia('R02b', { continuar: res.status, cierre: imp.vista.close_reason, recuento: imp.vista.tally.total, productos: 150, productos_sin_rastro: 0, al_corte: alCorte, inventario });
  }, 600_000);

  it('R03 · la purga barre durante una carga en curso y no le quita nada', async () => {
    const t = await crearTienda(e);
    const base = new Base(e, t);
    const imp = await abrir(t, 'R3', 400);
    const estado = async () => (await e.sql.query('SELECT status FROM import_runs WHERE public_id = $1', [imp.id])).rows[0].status;
    expect((await imp.confirmar()).status).toBe(200);
    let barridos = 0;
    while (['queued', 'applying'].includes(await estado())) {
      expect((await barrer(8)).errors).toEqual([]);
      barridos += 1;
      await espera(20);
    }
    await imp.asentar();
    expect(barridos).toBeGreaterThan(2);
    await exigirCuadre(imp, { recibidas: 400, created: 400 });
    const inventario = await exigirInventario(imp, base, { creados: 400, cantidad: 5, costo: 2_000 });
    anotarEvidencia('R03', { barridos, inventario });
  });

  it('R04 · un nombre de persona en la hoja, un encabezado y las celdas, también de una fila con error, no queda en ninguna tabla `import_*`', async () => {
    // Nombres propios de esta corrida: la búsqueda mira la base entera y los
    // borradores de una corrida anterior aún conservan los suyos.
    const sufijo = [...randomBytes(6)].map((x) => String.fromCharCode(97 + (x % 26))).join('');
    const dairon = `Dairon${sufijo}`;
    const rosalba = `Rosalba${sufijo}`;
    const t = await crearTienda(e);
    const imp = await new Importacion(e, t).crear();
    await imp.subir(await excel('cartera.xlsx', [
      hojaProductos(
        [['FU-1', 'Arroz', 4_500, 3_000, 5, '100'], ['FU-2', `${rosalba} Quiñonero`, `${rosalba} Quiñonero`, 3_000, rosalba, '200'], ['FU-3', 'Panela', 2_000, 900, 3, '300']],
        ['Código', 'Nombre', 'Precio', 'Costo', 'Cantidad', `Saldo ${dairon}`],
      ),
      { nombre: `Clientes ${dairon}`, filas: [['Nombre completo', 'Correo', 'Celular', `Saldo ${dairon}`], [`${rosalba} Quiñonero`, 'no-es-correo', '30', '5'], ['Pedro Gil', 'pedro@gil.test', '3001112299', '7']] },
    ]));
    await imp.analizar();
    const buscar = async (texto: string): Promise<Record<string, number>> => {
      const { rows: columnas } = await e.sql.query(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name LIKE 'import\\_%' AND table_name NOT LIKE 'import\\_archive%' AND data_type IN ('text', 'character varying', 'jsonb', 'json', 'ARRAY')`,
      );
      const hallado: Record<string, number> = {};
      for (const { table_name, column_name } of columnas) {
        const { rows } = await e.sql.query(`SELECT count(*)::int AS n FROM "${table_name}" WHERE "${column_name}"::text ILIKE $1`, [`%${texto}%`]);
        if (rows[0].n) hallado[`${table_name}.${column_name}`] = rows[0].n;
      }
      return hallado;
    };
    const analizada = { dairon: await buscar(dairon), rosalba: await buscar(rosalba) };
    // Antes de purgar SÍ está: si no, la búsqueda no probaría nada.
    expect(Object.keys(analizada.dairon).length).toBeGreaterThan(0);
    expect(Object.keys(analizada.rosalba).length).toBeGreaterThan(0);
    // «Saldo Dairon» no es de ningún campo en ninguna de las dos hojas.
    while ((await imp.decisiones()).some((d) => d.kind === 'column' && d.status === 'open')) {
      await imp.decidir('column', () => 'ignore');
      await imp.asentar();
    }
    await imp.cargar({ skip_invalid: true });
    const cargada = { dairon: await buscar(dairon), rosalba: await buscar(rosalba) };
    const pasada = await barrer(8);
    const purgada = { dairon: await buscar(dairon), rosalba: await buscar(rosalba) };
    anotarEvidencia('R04', { analizada, cargada, purgada, pasada });
    expect(pasada.errors).toEqual([]);
    expect(purgada).toEqual({ dairon: {}, rosalba: {} });
    // Busca en cada columna de texto de cada tabla `import_*`: con millones de
    // filas de otras corridas tarda minutos.
  }, 900_000);

  it('R05 · una importación cancelada pierde sus filas en la primera pasada', async () => {
    const t = await crearTienda(e);
    const base = new Base(e, t);
    const imp = await abrir(t, 'R5', 10);
    await imp.exigir('POST', '/cancel', { revision: imp.vista.revision });
    expect((await barrer(0)).errors).toEqual([]);
    expect(await filasDe(base, imp)).toBe(0);
    anotarEvidencia('R05', { filas: 0 });
  });
});
