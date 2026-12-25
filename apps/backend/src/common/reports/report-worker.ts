import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ReportWorkbookInput } from './report-column.types';

const WORKER_FILE = join(__dirname, 'report-builder.worker.js');
const WORKER_TIMEOUT_MS = 60_000;

/** De uno en uno: varios a la vez dejarían sin procesador a quien atiende. */
let last: Promise<unknown> = Promise.resolve();

/**
 * QUI-1396: arma el Excel en otro hilo. Con miles de filas ocupaba el del
 * servidor casi un segundo y, mientras tanto, nadie más recibía respuesta.
 *
 * Devuelve `null` si no se pudo (el archivo no está compilado, faltó memoria,
 * un dato inválido): quien llama lo arma en su propio hilo, y así el resultado
 * o el error son los de siempre.
 *
 * Si el hilo no responde a tiempo se lanza el error: armar aquí un libro que
 * colgó al hilo congelaría el servidor para todos.
 */
export function buildInWorker(
  input: ReportWorkbookInput,
  file = WORKER_FILE,
  timeoutMs = WORKER_TIMEOUT_MS,
): Promise<Buffer | null> {
  const run = last.then(() => runWorker(input, file, timeoutMs));
  // Un Excel fallido no puede dejar la fila rechazada para los siguientes.
  last = run.catch(() => undefined);
  return run;
}

class WorkerTimeout extends Error {}

async function runWorker(
  input: ReportWorkbookInput,
  file: string,
  timeoutMs: number,
): Promise<Buffer | null> {
  if (!existsSync(file)) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const worker = new Worker(file, { workerData: input });
      timer = setTimeout(() => {
        reject(new WorkerTimeout());
        void worker.terminate();
      }, timeoutMs);
      timer.unref();
      worker.once('message', (data: Uint8Array) =>
        resolve(Buffer.from(data.buffer, data.byteOffset, data.byteLength)),
      );
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('terminó sin resultado')));
    });
  } catch (error) {
    // Aquí y no arriba: el hilo también carga este archivo y no necesita Nest.
    if (error instanceof WorkerTimeout) {
      const { VendixHttpException, ErrorCodes } = await import('../errors');
      throw new VendixHttpException(ErrorCodes.REPORT_EXPORT_TIMEOUT);
    }
    const { Logger } = await import('@nestjs/common');
    new Logger('ReportWorker').warn(
      `El Excel se arma en el hilo principal: ${(error as Error)?.message}`,
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}
