/* eslint-disable @typescript-eslint/no-explicit-any */
import { ImportApplyReconciler } from 'src/domains/store/imports/apply/import-apply.reconciler';
import { ImportApplyTransactions } from 'src/domains/store/imports/apply/import-apply.ports';
import { importRunRequestId } from 'src/domains/store/imports/contracts/imports-contract';
import { RequestContextService } from 'src/common/context/request-context.service';
import { espera, type EntornoB1 } from './entorno';
import type { Importacion } from './tienda';

/**
 * Confirma y tumba el servidor a mitad de la carga: cuando `llego()` se cumple
 * DENTRO de la transacción de una página, esa transacción se pierde y desde
 * ahí el proceso no vuelve a escribir nada, ni el estado de la importación.
 * Después corre el barrido que la deja «Incompleta».
 *
 * Solo cae el trabajo de ESTA importación (se reconoce por el `request_id` de
 * su carga): si un caso se vence con el corte puesto, no tumba al siguiente.
 */
export async function cortarCarga(e: EntornoB1, imp: Importacion, llego: () => Promise<boolean>): Promise<void> {
  const tx = e.servicio(ImportApplyTransactions as any) as any;
  const { run, base } = tx;
  const propia = (): boolean => RequestContextService.getRequestId() === importRunRequestId(imp.id);
  let muerto = false;
  const morir = (): never => {
    muerto = true;
    throw new Error('el servidor se cayó');
  };
  const correr = async (fn: any, opciones: any) => {
    if (!propia()) return run.call(tx, fn, opciones);
    if (muerto) morir();
    return run.call(
      tx,
      async (db: any) => {
        const r = await fn(db);
        if (await llego()) morir();
        return r;
      },
      opciones,
    );
  };
  const cliente = () => (muerto && propia() ? morir() : base.call(tx));
  tx.run = correr;
  tx.base = cliente;
  try {
    const res = await imp.confirmar();
    if (res.status !== 200) throw new Error(`confirmar → ${res.status} ${JSON.stringify(res.body)}`);
    for (let i = 0; i < 1_200 && !muerto; i++) await espera(100);
    if (!muerto) throw new Error('La carga terminó sin llegar al corte');
    await espera(1_500); // el trabajo termina de caerse
  } finally {
    // Si otro corte ya puso los suyos, no se le quitan.
    if (tx.run === correr) delete tx.run;
    if (tx.base === cliente) delete tx.base;
  }
  await e.sql.query(`UPDATE import_runs SET heartbeat_at = now() - interval '10 minutes' WHERE public_id = $1`, [imp.id]);
  await e.servicio(ImportApplyReconciler).handle();
  await imp.asentar();
}

/**
 * Dos operaciones que mueven la misma importación, con el orden decidido por
 * Postgres y no por el reloj: otra conexión toma la fila, `primera` llega a
 * esperarla, después `segunda` se pone detrás, y al soltarla entran en ese
 * orden. Las dos ya habían leído la importación «Incompleta».
 */
export async function enOrden<A, B>(e: EntornoB1, imp: Importacion, primera: () => Promise<A>, segunda: () => Promise<B>): Promise<[A, B]> {
  const enEspera = async (n: number): Promise<void> => {
    for (let i = 0; i < 1_200; i++) {
      const { rows } = await e.sql.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%UPDATE%import_runs%'`,
      );
      if (rows[0].n === n) return;
      await espera(50);
    }
    throw new Error(`No llegaron ${n} operaciones a esperar la importación`);
  };
  const nada = () => undefined;
  const otra = await e.sql.connect();
  let a: Promise<A>;
  let b: Promise<B>;
  try {
    await otra.query('BEGIN');
    await otra.query('SELECT id FROM import_runs WHERE public_id = $1 FOR UPDATE', [imp.id]);
    a = primera();
    a.catch(nada); // su error sale en el Promise.all de abajo
    await enEspera(1);
    b = segunda();
    b.catch(nada);
    await enEspera(2);
  } finally {
    await otra.query('ROLLBACK');
    otra.release();
  }
  return Promise.all([a, b]);
}

/** Mide cada transacción de página de la carga, sin cambiarla. */
export function medirPaginas(e: EntornoB1): { parar: () => { n: number; max: number; p50: number; mayores: number[] } } {
  const tx = e.servicio(ImportApplyTransactions as any) as any;
  const { run } = tx;
  const ms: number[] = [];
  tx.run = async (fn: any, opciones: any) => {
    const inicio = performance.now();
    try {
      return await run.call(tx, fn, opciones);
    } finally {
      ms.push(performance.now() - inicio);
    }
  };
  return {
    parar: () => {
      delete tx.run;
      ms.sort((a, b) => b - a);
      return { n: ms.length, max: Math.round(ms[0] ?? 0), p50: Math.round(ms[Math.floor(ms.length / 2)] ?? 0), mayores: ms.slice(0, 40).map(Math.round) };
    },
  };
}
