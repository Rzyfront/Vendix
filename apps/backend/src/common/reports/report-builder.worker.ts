import { parentPort, workerData } from 'node:worker_threads';
import { ReportBuilder } from './report-builder';
import type { ReportWorkbookInput } from './report-column.types';

/** Arma un libro y termina. Lo lanza `report-worker.ts`. */
void new ReportBuilder()
  .build(workerData as ReportWorkbookInput)
  .then((buffer) => parentPort?.postMessage(buffer));
