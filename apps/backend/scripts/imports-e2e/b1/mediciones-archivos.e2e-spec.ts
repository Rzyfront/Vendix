import { randomBytes } from 'node:crypto';
import { excel, excelGrande, filasProducto, hojaProductos } from './archivos';
import { anotarEvidencia, levantar, medirMemoria, sha256, type EntornoB1 } from './entorno';
import { Base, crearTienda, exigirCuadre, Importacion } from './tienda';

/** u6-qa1 · confirmar y descargar archivos pesados (u6-01), hojas ocultas muy largas (u6-21) y el HEAD que falta en S3. */
const MIB = 1024 * 1024;

describe('B1 · mediciones de archivos', () => {
  let e: EntornoB1;
  beforeAll(async () => {
    e = await levantar();
  });
  afterAll(async () => e?.cerrar());

  /**
   * B1 no deja subir esto (hoja ≤ 25 MB, 150 MB por importación): las filas de
   * los archivos pesados se ponen en la base y sus objetos en el S3 simulado,
   * con uno normal que sí se analizó. Lo que se mide es la petición «Cargar».
   */
  async function conPesados(n: number, mb: number): Promise<Importacion> {
    const t = await crearTienda(e);
    const imp = await new Importacion(e, t).crear();
    await imp.subir(await excel('real.xlsx', [hojaProductos(filasProducto(2, `PE${n}-${mb}`))]));
    await imp.analizar();
    for (let i = 0; i < n; i++) {
      const contenido = randomBytes(mb * MIB);
      const clave = `aceptacion/pesado-${imp.id}-${i}.xlsx`;
      const put = await fetch(`${e.s3.url}/aceptacion-b1/${clave}`, { method: 'PUT', body: new Uint8Array(contenido) });
      expect(put.status).toBe(200);
      const { rows } = await e.sql.query(
        `SELECT string_agg(quote_ident(column_name), ',') AS c FROM information_schema.columns
         WHERE table_name = 'import_sources' AND column_name NOT IN ('id', 's3_key', 'sha256', 'file_name', 'size_bytes', 's3_version_id', 'content_fingerprint')`,
      );
      await e.sql.query(
        `INSERT INTO import_sources (s3_key, sha256, file_name, size_bytes, s3_version_id, ${rows[0].c})
         SELECT $2, $3, $4, $5::bigint, $6, ${rows[0].c} FROM import_sources WHERE run_id = (SELECT id FROM import_runs WHERE public_id = $1::uuid) ORDER BY id LIMIT 1`,
        [imp.id, clave, sha256(contenido), `pesado-${i}.xlsx`, contenido.length, put.headers.get('x-amz-version-id')],
      );
    }
    await imp.ver();
    return imp;
  }

  it.each([[5, 25], [9, 50]])('M7 · confirmar con %i archivos de %i MB', async (n, mb) => {
    const imp = await conPesados(n, mb);
    global.gc?.();
    const memoria = medirMemoria();
    const res = await imp.confirmar();
    const { base, pico } = memoria.parar();
    anotarEvidencia('M7', { archivos: n, mb, estado: res.status, codigo: res.body?.error_code, confirmar_ms: Math.round(res.ms), rss_base_mib: base, rss_pico_mib: pico });
    expect(res.status).toBe(200);
    expect(res.ms).toBeLessThan(40_000);
    await imp.asentar();
    if (mb !== 50) return;
    // Tres descargas a la vez del mismo original de 50 MB.
    global.gc?.();
    const bajar = medirMemoria();
    const pesado = imp.vista.sources.find((s: { file_name: string }) => s.file_name === 'pesado-0.xlsx').source_id;
    const bajadas = await Promise.all([1, 2, 3].map(() => imp.exigir('GET', `/sources/${pesado}/original`)));
    const rss = bajar.parar();
    // El cliente vive en el mismo proceso y guarda los 3 × 50 MB: se descuentan al leer la cifra.
    anotarEvidencia('M7-descargas', { simultaneas: 3, ms: bajadas.map((b) => Math.round(b.ms)), rss_base_mib: rss.base, rss_pico_mib: rss.pico, del_cliente_mib: 150 });
    expect(bajadas.map((b) => b.raw.length)).toEqual([50 * MIB, 50 * MIB, 50 * MIB]);
  }, 900_000);

  // El lector rechaza un libro de más de 128 MB descomprimido: con el XML más corto
  // caben unas 5.100.000 filas; las que escribe Excel ocupan el doble o más.
  it.each([1_000_000, 2_000_000, 5_000_000])('M8 · %i filas en hojas ocultas: cuánto tarda cerrar la carga', async (total) => {
    const t = await crearTienda(e);
    const imp = await new Importacion(e, t).crear();
    const archivo = excelGrande('ocultas.xlsx', [
      { nombre: 'Productos', tipo: 'productos', filas: 3, prefijo: `OC${total}` },
      ...Array.from({ length: Math.ceil(total / 1_000_000) }, (_, i) => ({ nombre: `Vieja ${i + 1}`, tipo: 'minimas' as const, filas: 1_000_000, oculta: true })),
    ]);
    // B1 lo deja subir: si no, no mediría nada.
    expect(archivo.contenido.length).toBeLessThanOrEqual(25 * MIB);
    await imp.subir(archivo);
    await imp.analizar(1_500_000);
    await imp.cargar({}, 900_000);
    anotarEvidencia('M8', { filas: total, mb: +(archivo.contenido.length / MIB).toFixed(1), estado: imp.vista.status, falla: imp.vista.failure_code, tiempos_ms: imp.tiempos, recuento: imp.vista.tally?.total });
    expect([imp.vista.status, imp.vista.failure_code]).toEqual(['completed', null]);
    // «Cargar» entero, con el cierre adentro: el plazo del cierre es de 100 s.
    expect(imp.tiempos.cargar).toBeLessThan(100_000);
    await exigirCuadre(imp, { recibidas: 3 + total, created: 3, out_of_scope: total });
  }, 2_700_000);

  it('M9 · una subida que nunca llegó: con 404 se quita y se carga el otro archivo; con 403 falla toda la importación', async () => {
    const analizarConPerdido = async (estado: number) => {
      const t = await crearTienda(e);
      const imp = await new Importacion(e, t).crear();
      await imp.subir(await excel('bien.xlsx', [hojaProductos(filasProducto(2, `HD${estado}`))]));
      const contenido = randomBytes(6 * MIB);
      await imp.exigir('POST', '/upload-url', { file_name: 'perdido.xlsx', size_bytes: contenido.length, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', sha256: sha256(contenido) });
      await e.s3.control({ head_missing: estado });
      try {
        await imp.ver();
        await imp.exigir('POST', '/analyze', { revision: imp.vista.revision });
        await imp.asentar();
      } finally {
        await e.s3.control({ head_missing: 404 });
      }
      const archivos = Object.fromEntries(imp.vista.sources.map((s: { file_name: string; status: string; error?: { code: string } | null }) => [s.file_name, [s.status, s.error?.code ?? null]]));
      const visto = { estado: imp.vista.status, falla: imp.vista.failure_code, archivos };
      anotarEvidencia(`M9-${estado}`, visto);
      return { base: new Base(e, t), imp, visto };
    };

    const falta = await analizarConPerdido(404);
    expect(falta.visto).toEqual({ estado: 'needs_input', falla: null, archivos: { 'bien.xlsx': ['stored', null], 'perdido.xlsx': ['failed', 'file_unreadable'] } });
    const { imp, base } = falta;
    const perdido = imp.vista.sources.find((s: { file_name: string }) => s.file_name === 'perdido.xlsx').source_id;
    await imp.exigir('DELETE', `/sources/${perdido}?revision=${imp.vista.revision}`);
    await imp.asentar();
    await imp.responder({ column_movement: () => 'initial_stock' });
    if (!imp.vista.can_confirm) await imp.analizar();
    await imp.cargar();
    await exigirCuadre(imp, { recibidas: 2, created: 2 });
    expect([imp.vista.status, await base.productos(), await base.existencias()]).toEqual(['completed', 2, 10]);
    anotarEvidencia('M9-404-sin-el-perdido', { estado: imp.vista.status, recuento: imp.vista.tally.total });

    const caida = await analizarConPerdido(403);
    expect(caida.visto).toMatchObject({ estado: 'failed', falla: 'analysis_infra' });
    expect(await caida.base.productos()).toBe(0);
  }, 300_000);
});
