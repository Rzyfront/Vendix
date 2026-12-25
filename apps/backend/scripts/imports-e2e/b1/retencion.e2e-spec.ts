/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import { ImportRetentionService } from 'src/domains/store/imports/cleanup/import-retention.service';
import { excel, filasProducto, hojaProductos } from './archivos';
import { cortarCarga } from './corte';
import { anotarEvidencia, espera, levantar, type EntornoB1 } from './entorno';
import { Base, crearTienda, exigirCuadre, Importacion, type Tienda } from './tienda';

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

  it('R02 · la purga compite con «Continuar»: gana una y nunca queda a medias', async () => {
    const vistas: unknown[] = [];
    // La petición tarda más en llegar que la purga: se retrasa la purga por pasos
    // para que unas veces gane una y otras la otra.
    for (const retraso of [0, 10, 25, 40, 60, 90, 150, 300]) {
      const t = await crearTienda(e);
      const base = new Base(e, t);
      const imp = await abrir(t, `R2${retraso}`, 150);
      await cortarCarga(e, imp, async () => (await base.productos()) >= 150);
      expect(imp.vista.status).toBe('partial');
      const purgar = () => espera(retraso).then(() => barrer(8));
      const [res, pasada] = await Promise.all([imp.pedir('POST', '/continue', { revision: imp.vista.revision }), purgar()]);
      await imp.asentar();
      expect(pasada.errors).toEqual([]);
      if (res.status === 200) {
        expect(imp.vista.status).toBe('completed');
        await exigirCuadre(imp, { recibidas: 150, created: 150 });
        expect(await base.productos()).toBe(150);
        expect(await base.existencias()).toBe(750);
      } else {
        expect(res.status).toBe(409);
        // Cerrada: el recuento cuadra con lo que sí quedó escrito.
        const total = imp.vista.tally.total;
        expect(total.received).toBe(150);
        expect(Object.values(total.outcomes as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(150);
      }
      vistas.push({ retraso, continuar: res.status, codigo: res.body?.error_code, estado: imp.vista.status, recuento: imp.vista.tally?.total.outcomes });
    }
    anotarEvidencia('R02', { vistas });
    expect(new Set(vistas.map((v: any) => v.continuar))).toEqual(new Set([200, 409]));
  });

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
    expect(await base.existencias()).toBe(2_000);
    anotarEvidencia('R03', { barridos });
  });

  it('R04 · un nombre de persona en un encabezado, una celda y un error no queda en ninguna tabla `import_*`', async () => {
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
  });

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
