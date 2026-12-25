/* eslint-disable @typescript-eslint/no-explicit-any */
import { ImportApplyReconciler } from 'src/domains/store/imports/apply/import-apply.reconciler';
import { ImportApplyTransactions } from 'src/domains/store/imports/apply/import-apply.ports';
import { espera, type EntornoB1 } from './entorno';
import type { Importacion } from './tienda';

/**
 * Confirma y tumba el servidor a mitad de la carga: cuando `llego()` se cumple
 * DENTRO de la transacción de una página, esa transacción se pierde y desde
 * ahí el proceso no vuelve a escribir nada, ni el estado de la importación.
 * Después corre el barrido que la deja «Incompleta».
 */
export async function cortarCarga(e: EntornoB1, imp: Importacion, llego: () => Promise<boolean>): Promise<void> {
  const tx = e.servicio(ImportApplyTransactions as any) as any;
  const { run, base } = tx;
  let muerto = false;
  const morir = (): never => {
    muerto = true;
    throw new Error('el servidor se cayó');
  };
  tx.run = async (fn: any, opciones: any) => {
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
  tx.base = () => (muerto ? morir() : base.call(tx));
  try {
    const res = await imp.confirmar();
    if (res.status !== 200) throw new Error(`confirmar → ${res.status} ${JSON.stringify(res.body)}`);
    for (let i = 0; i < 1_200 && !muerto; i++) await espera(100);
    if (!muerto) throw new Error('La carga terminó sin llegar al corte');
    await espera(1_500); // el trabajo termina de caerse
  } finally {
    delete tx.run;
    delete tx.base;
  }
  await e.sql.query(`UPDATE import_runs SET heartbeat_at = now() - interval '10 minutes' WHERE public_id = $1`, [imp.id]);
  await e.servicio(ImportApplyReconciler).handle();
  await imp.asentar();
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
