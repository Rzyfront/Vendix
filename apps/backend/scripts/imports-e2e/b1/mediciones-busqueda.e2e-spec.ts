import { excelGrande } from './archivos';
import { cortarCarga, medirPaginas } from './corte';
import { anotarEvidencia, levantar, type EntornoB1 } from './entorno';
import { Base, crearTienda, exigirCuadre, Importacion, type Tienda } from './tienda';

/** u6-qa1 · ¿hacen falta índices? Repetidos por nombre y documento (u6-20) e ítems de otras importaciones (u6-26). */
describe('B1 · mediciones de búsqueda', () => {
  let e: EntornoB1;
  beforeAll(async () => {
    e = await levantar();
  });
  afterAll(async () => e?.cerrar());

  const llenar = async (t: Tienda, n: number): Promise<void> => {
    await e.sql.query(
      `WITH u AS (
         INSERT INTO users (username, email, password, first_name, last_name, organization_id, state, document_type, document_number, phone, created_at, updated_at)
         SELECT 'viejo-' || $1::int || '-' || g, 'viejo-' || $1::int || '-' || g || '@x.test', 'x', 'Viejo ' || g, 'Cliente', $2::int, 'active', 'CC', (2000000000 + g)::text, '310' || lpad(g::text, 7, '0'), now() - interval '30 days', now()
         FROM generate_series(1, $3::int) g RETURNING id),
       s AS (INSERT INTO store_users (store_id, user_id) SELECT $1::int, id FROM u)
       INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM u, roles r WHERE r.name = 'customer' AND r.organization_id IS NULL`,
      [t.store_id, t.organization_id, n],
    );
    await e.sql.query(
      `INSERT INTO suppliers (organization_id, store_id, name, code, tax_id, created_at, updated_at)
       SELECT $1::int, $2::int, 'Proveedor viejo ' || g, 'PV-' || g, (700000000 + g)::text, now(), now() FROM generate_series(1, $3::int) g`,
      [t.organization_id, t.store_id, n],
    );
    await e.sql.query('ANALYZE users, store_users, user_roles, suppliers');
  };

  it('M5 · 10.000 filas de clientes y proveedores en una tienda vacía y en una con 50.000 de cada uno', async () => {
    for (const previos of [0, 50_000]) {
      const t = await crearTienda(e);
      if (previos) await llenar(t, previos);
      // Solo la vista previa: cargarlos gasta el tiempo en cifrar claves, no en buscar.
      const vista = await new Importacion(e, t).crear();
      await vista.subir(excelGrande('clientes.xlsx', [{ nombre: 'Clientes', tipo: 'clientes', filas: 10_000, prefijo: `V${previos}` }]));
      await vista.analizar(1_500_000);
      anotarEvidencia('M5-vista-clientes', { previos, analizar_ms: vista.tiempos.analizar, conteos: vista.tabla('customers').counts });

      const imp = await new Importacion(e, t).crear();
      await imp.subir(excelGrande('terceros.xlsx', [
        { nombre: 'Clientes', tipo: 'clientes', filas: 250, prefijo: `C${previos}` },
        { nombre: 'Proveedores', tipo: 'proveedores', filas: 9_750, prefijo: `P${previos}` },
      ]));
      await imp.analizar(1_500_000);
      const tabla = imp.tabla('suppliers').table_id;
      const filas = (await imp.exigir('GET', `/tables/${tabla}/rows?page=1&page_size=200`)).ms;
      const paginas = medirPaginas(e);
      await imp.cargar({}, 3_000_000);
      const tx = paginas.parar();
      await exigirCuadre(imp, { recibidas: 10_000, created: 10_000 });
      anotarEvidencia('M5', { previos, tiempos_ms: imp.tiempos, abrir_pagina_ms: filas, paginas_tx_ms: tx });
    }
  }, 5_400_000);

  /**
   * ¿Arreglan el tiempo unos índices por expresión? Las mismas expresiones que
   * escribe `match/import-existing.reader.ts`: con un `OR`, basta que a una le
   * falte el índice para que Postgres recorra toda la tabla.
   */
  it('M5b · la vista previa con 50.000 clientes y proveedores, con índices y sin ellos', async () => {
    const letras = (c: string) => `regexp_replace(lower(normalize(${c}, NFD)), '[^a-z0-9]', '', 'g')`;
    const limpio = (c: string) => `lower(btrim(${c}))`;
    const documento = (c: string) => [
      `regexp_replace(lower(coalesce(${c}, '')), '[^0-9a-z]', '', 'g')`,
      `regexp_replace(regexp_replace(lower(coalesce(${c}, '')), '-\\s*[0-9]\\s*$', ''), '[^0-9a-z]', '', 'g')`,
    ];
    const completo = `coalesce(first_name, '') || ' ' || coalesce(last_name, '')`;
    const indices: [string, string[]][] = [
      ['users', [letras(completo), letras('legal_name'), limpio(completo), limpio('legal_name'), ...documento('document_number'), limpio('email')]],
      ['suppliers', [letras('name'), limpio('name'), limpio('code'), ...documento('tax_id')]],
    ];
    const t = await crearTienda(e);
    await llenar(t, 50_000);
    const medir = async (prefijo: string): Promise<Record<string, number>> => {
      const ms: Record<string, number> = {};
      for (const tipo of ['clientes', 'proveedores'] as const) {
        const imp = await new Importacion(e, t).crear();
        await imp.subir(excelGrande(`${tipo}.xlsx`, [{ nombre: tipo === 'clientes' ? 'Clientes' : 'Proveedores', tipo, filas: 2_000, prefijo }]));
        await imp.analizar();
        ms[tipo] = Math.round(imp.tiempos.analizar);
      }
      return ms;
    };
    const sin = await medir('SI');
    const creados: string[] = [];
    try {
      for (const [tabla, expresiones] of indices) {
        for (const [i, x] of expresiones.entries()) {
          const nombre = `b1_prueba_${tabla}_${i}`;
          await e.sql.query(`CREATE INDEX ${nombre} ON ${tabla} (organization_id, (${x}))`);
          creados.push(nombre);
        }
      }
      await e.sql.query('ANALYZE users, suppliers');
      const con = await medir('CI');
      anotarEvidencia('M5b', { filas: 2_000, previos: 50_000, sin_indices_ms: sin, con_indices_ms: con, indices });
      expect(Object.keys(con)).toEqual(['clientes', 'proveedores']);
    } finally {
      for (const nombre of creados) await e.sql.query(`DROP INDEX ${nombre}`);
    }
  }, 900_000);

  it('M6 · «Continuar» con 50.000 ítems previos en la organización', async () => {
    for (const previos of [0, 50_000]) {
      const t = await crearTienda(e);
      const base = new Base(e, t);
      if (previos) {
        await e.sql.query(
          `WITH r AS (INSERT INTO import_runs (store_id, organization_id, user_id, status, number) VALUES ($1, $2, $3, 'completed', 999) RETURNING id),
           s AS (INSERT INTO import_sources (run_id, store_id, organization_id, s3_key, sha256, file_name, size_bytes, format_class)
             SELECT id, $1::int, $2::int, 'aceptacion/previa', repeat('0', 64), 'previa.xlsx', 1, 'sheet' FROM r RETURNING id, run_id),
           t AS (INSERT INTO import_tables (run_id, store_id, organization_id, source_id, table_key, locator, target_key, status)
             SELECT run_id, $1::int, $2::int, id, 'previa', 'Productos', 'products', 'loaded' FROM s RETURNING id, run_id)
           INSERT INTO import_run_items (run_id, table_id, store_id, organization_id, entity, entity_id, action)
           SELECT t.run_id, t.id, $1::int, $2::int, 'products', 900000000 + g, 'created' FROM t, generate_series(1, $4::int) g`,
          [t.store_id, t.organization_id, t.dueno.id, previos],
        );
        await e.sql.query('ANALYZE import_run_items');
      }
      const imp = await new Importacion(e, t).crear();
      await imp.subir(excelGrande('corte.xlsx', [{ nombre: 'Productos', tipo: 'productos', filas: 200, prefijo: `M6${previos}` }]));
      await imp.analizar();
      await cortarCarga(e, imp, async () => (await base.productos()) >= 200);
      const paginas = medirPaginas(e);
      const inicio = performance.now();
      await imp.exigir('POST', '/continue', { revision: imp.vista.revision });
      await imp.asentar();
      const ms = Math.round(performance.now() - inicio);
      const tx = paginas.parar();
      await exigirCuadre(imp, { recibidas: 200, created: 200 });
      const { rows } = await e.sql.query(
        `EXPLAIN (ANALYZE, FORMAT JSON) SELECT p.id FROM products p WHERE p.store_id = $1
           AND NOT EXISTS (SELECT 1 FROM import_run_items i WHERE i.organization_id = $2 AND i.entity = 'products' AND i.entity_id = p.id)`,
        [t.store_id, t.organization_id],
      );
      anotarEvidencia('M6', { previos, continuar_ms: ms, paginas_tx_ms: tx, consulta_ms: rows[0]['QUERY PLAN'][0]['Execution Time'] });
    }
  }, 1_800_000);
});
