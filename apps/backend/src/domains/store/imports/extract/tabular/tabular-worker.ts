import { Logger } from '@nestjs/common';
import { setFlagsFromString } from 'node:v8';
import { Worker } from 'node:worker_threads';
import { IMPORT_ARCHIVE_MAX_STRINGS_BYTES, IMPORT_LIMITS } from '../../contracts/import-decisions';
import { ImportParseSemaphore, importParseSemaphore } from './parse-semaphore';
import {
  IMPORT_EXTRACT_CHUNK_ROWS,
  ImportExtractError,
  ImportExtractReason,
  ImportRowLimitError,
} from './tabular-limits';
import type { TabularChunk, TabularExtractorContext, TabularExtractWarning } from './tabular-extract.types';
import { TABULAR_WORKER_SOURCE } from './tabular-worker.source';

export type TabularWorkerMode =
  | 'xlsx_extract'
  | 'xlsx_count'
  | 'fingerprint'
  | 'docx'
  | 'xml';

export interface TabularWorkerJob {
  mode: TabularWorkerMode;
  bytes: Buffer;
  options?: Record<string, unknown>;
  /** Import the bytes belong to, for the log. */
  run_id?: number;
  signal?: AbortSignal;
  onWarning?: (warning: TabularExtractWarning) => void;
  /** Defaults: the process semaphore and the limits of `IMPORT_LIMITS`. */
  semaphore?: ImportParseSemaphore;
  timeoutMs?: number;
  heapMb?: number;
  /**
   * The turn of the process goes to whoever waits for it while the rows of
   * this file are being written (u6-12). Only once it is read by parts: its
   * thread, stopped between two chunks, keeps one window and not the workbook.
   */
  sharesTurn?: boolean;
}

export interface TabularWorkerOutcome {
  payload: Record<string, unknown>;
  /** Highest V8 heap the thread reported while parsing. */
  peak_heap_bytes: number;
  /**
   * Most chunks ever waiting in the parent at once (backpressure proof: the
   * thread waits for an ack, so it is never above 1).
   */
  max_buffered_chunks: number;
  /**
   * Why an xlsx was read whole, with several times the memory, instead of by
   * parts; null when it was not (xls and ods are always whole: null too).
   */
  read_whole: string | null;
}

type WorkerMessage =
  | { type: 'chunk'; chunk: TabularChunk }
  | { type: 'warning'; warning: TabularExtractWarning }
  | { type: 'read_whole'; reason: string }
  | { type: 'by_parts' }
  | { type: 'rest' }
  | { type: 'row_limit'; rows: number; at_least?: boolean }
  | { type: 'fail'; reason: ImportExtractReason; message: string }
  | {
      type: 'done';
      payload: Record<string, unknown>;
      peak_heap_bytes: number;
    };

const WHOLE_TOO_BIG_MESSAGE =
  'Este Excel es demasiado grande para leerlo por partes. Guárdalo como CSV y súbelo de nuevo, o divídelo en varios archivos.';
/** Bytes of a workbook the thread reads, by far, in the time of one parse. */
const WHOLE_FILE_TIMEOUT_BYTES = 8 * 1024 * 1024;

/** What the thread leaves out of its caps to read a file whole (u6-02). */
export const wholeFileOptions = (ctx: Pick<TabularExtractorContext, 'whole'>): Record<string, unknown> =>
  ctx.whole
    ? {
        whole: true,
        maxRows: Number.POSITIVE_INFINITY,
        maxColumns: Number.POSITIVE_INFINITY,
        maxSheets: 0,
        maxStringsBytes: IMPORT_ARCHIVE_MAX_STRINGS_BYTES,
        maxWholeBytes: IMPORT_LIMITS.xlsxMaxUncompressedBytes,
        tooBigMessage: WHOLE_TOO_BIG_MESSAGE,
      }
    : {};

/** A file read whole has no cap of rows: its time grows with its size. */
export const wholeFileTimeoutMs = (bytes: number): number =>
  IMPORT_LIMITS.xlsxParseTimeoutMs * Math.max(1, Math.ceil(bytes / WHOLE_FILE_TIMEOUT_BYTES));

/**
 * XML of a sheet the thread reads at a time (u5-18): its cells take about ten
 * times as much. With 100.000 × 40 the thread alone adds 70 to 100 MiB when the
 * file is shared with it (`sharedBytes`) and 71 to 113 when it is copied: the
 * runs overlap, so no saving of sharing is proven in the thread. It adds 138
 * with 4 MB in the same time, and 675 when it reads the workbook whole.
 * 0 reads it whole, as xls and ods are read.
 */
const XLSX_WINDOW_BYTES = 1024 * 1024;

const logger = new Logger('ImportTabularWorker');

const PARSE_TIMEOUT_MESSAGE =
  'El archivo tarda demasiado en leerse. Divídelo en archivos más pequeños o guarda solo las hojas que necesitas.';
const OUT_OF_MEMORY_MESSAGE =
  'El archivo es demasiado grande para leerlo de una vez. Divídelo en archivos más pequeños o guarda solo las hojas que necesitas.';

/**
 * The thread gets exactly the bytes of the view. Structured clone copies the
 * whole ArrayBuffer behind a Buffer, so a view over a bigger buffer (a stored
 * ZIP entry is a slice of the whole ZIP) would copy all of it. A fresh,
 * unpooled copy of the view is transferred instead (one copy, exact size).
 * Bytes from `sharedBytes` are not copied: the thread reads the same ones.
 */
export function threadBytes(view: Uint8Array): Uint8Array {
  if (view.buffer instanceof SharedArrayBuffer) {
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

/**
 * A workbook in memory that the thread can read too. Whoever keeps the file
 * while its rows come out would otherwise hold it twice (u5-18). Nobody writes
 * on it after this copy, and the one given can be let go.
 */
export function sharedBytes(file: Buffer): Buffer {
  const shared = Buffer.from(new SharedArrayBuffer(file.length));
  shared.set(file);
  return shared;
}

/**
 * `--max-old-space-size` (NODE_OPTIONS in CI and in the production
 * containers) is a process-wide V8 flag that overrides
 * `resourceLimits.maxOldGenerationSizeMb` of every new isolate, so the
 * thread's heap cap silently became the process one (§3.2). V8 reads the flag
 * only when an isolate is configured: resetting it leaves the main heap as it
 * is and makes the per-thread cap effective. `execArgv` rejects the flag.
 */
let threadHeapCapEnforced = false;
function enforceThreadHeapCap(): void {
  if (threadHeapCapEnforced) return;
  setFlagsFromString('--max-old-space-size=0');
  threadHeapCapEnforced = true;
}

let libraryPaths: Record<string, string> | null = null;
function resolveLibraries(): Record<string, string> {
  libraryPaths ??= {
    xlsx: require.resolve('xlsx'),
    admZip: require.resolve('adm-zip'),
    xmldom: require.resolve('@xmldom/xmldom'),
  };
  return libraryPaths;
}

/**
 * Runs one parse in its own `worker_thread` (§3.2): heap capped at
 * `IMPORT_LIMITS.xlsxWorkerHeapMb`, a time budget of
 * `IMPORT_LIMITS.xlsxParseTimeoutMs` and one slot of the process semaphore,
 * held until the thread ends (or lent while the consumer writes, `sharesTurn`).
 * The event loop of the job never runs SheetJS.
 *
 * Chunks come out one at a time with backpressure: the thread posts a chunk
 * and waits for the ack the parent sends only when the consumer asks for the
 * next one, so the job's thread holds a single chunk of ≤ 1.000 rows. The
 * time budget only runs while the parent waits for the thread (the consumer
 * writing staging does not consume it).
 *
 * `onDone` receives the final payload (counts, fingerprint, derivation) and
 * the peak heap the thread saw.
 */
export async function* runTabularWorker(
  job: TabularWorkerJob,
  onDone?: (outcome: TabularWorkerOutcome) => void,
): AsyncGenerator<TabularChunk> {
  const semaphore = job.semaphore ?? importParseSemaphore;
  let release = await semaphore.acquire(job.signal);
  let worker: Worker | null = null;
  let timer: NodeJS.Timeout | null = null;
  const queue: WorkerMessage[] = [];
  let failure: Error | null = null;
  let maxBuffered = 0;
  let readWhole: string | null = null;
  let byParts = false;
  let wake: (() => void) | null = null;
  const notify = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  const onAbort = () => {
    failure ??= new ImportExtractError('cancelled', 'La importación se canceló.');
    // A consumer stuck in its `yield` must not keep the process slot: the
    // thread ends and then the slot is freed (`release` is idempotent).
    // The slot is freed once the thread is gone, so a second parse never
    // runs alongside the heap of the first one.
    if (worker) void worker.terminate().catch(() => undefined).finally(() => release());
    else release();
    notify();
  };
  /** Behind whoever was already waiting: the turns are first come, first served. */
  const takeTurnAgain = async (): Promise<void> => {
    release = await semaphore.acquire(job.signal);
  };
  try {
    const bytes = threadBytes(job.bytes);
    enforceThreadHeapCap();
    worker = new Worker(TABULAR_WORKER_SOURCE, {
      eval: true,
      transferList: bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : [],
      workerData: {
        mode: job.mode,
        bytes,
        paths: resolveLibraries(),
        options: {
          chunkRows: IMPORT_EXTRACT_CHUNK_ROWS,
          windowBytes: XLSX_WINDOW_BYTES,
          maxColumns: IMPORT_LIMITS.maxColumnsPerTable,
          maxSheets: IMPORT_LIMITS.maxSheetsPerWorkbook,
          freeTextMaxChars: IMPORT_LIMITS.freeTextMaxChars,
          ...job.options,
        },
      },
      resourceLimits: {
        maxOldGenerationSizeMb: job.heapMb ?? IMPORT_LIMITS.xlsxWorkerHeapMb,
      },
    });
    worker.on('message', (message: WorkerMessage) => {
      queue.push(message);
      if (message.type === 'chunk') {
        const buffered = queue.filter((m) => m.type === 'chunk').length;
        if (buffered > maxBuffered) maxBuffered = buffered;
      }
      notify();
    });
    worker.once('error', (error: NodeJS.ErrnoException) => {
      failure ??=
        error?.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? new ImportExtractError('parse_out_of_memory', OUT_OF_MEMORY_MESSAGE)
          : new ImportExtractError(
              'unreadable',
              'No pudimos leer el archivo. Verifica que no esté dañado.',
            );
      notify();
    });
    worker.once('exit', () => {
      failure ??= new ImportExtractError(
        'unreadable',
        'No pudimos leer el archivo. Verifica que no esté dañado.',
      );
      notify();
    });
    job.signal?.addEventListener('abort', onAbort, { once: true });

    let budget = job.timeoutMs ?? IMPORT_LIMITS.xlsxParseTimeoutMs;
    const next = async (): Promise<WorkerMessage> => {
      const started = Date.now();
      try {
        while (queue.length === 0) {
          if (failure) throw failure;
          if (budget - (Date.now() - started) <= 0) {
            throw new ImportExtractError('parse_timeout', PARSE_TIMEOUT_MESSAGE);
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
            timer = setTimeout(resolve, budget - (Date.now() - started));
          });
          if (timer) clearTimeout(timer);
          timer = null;
        }
        return queue.shift()!;
      } finally {
        budget -= Date.now() - started;
      }
    };

    while (true) {
      // A queued message from before the failure is still honoured in order.
      const message = await next();
      if (message.type === 'warning') {
        job.onWarning?.(message.warning);
        continue;
      }
      if (message.type === 'by_parts') {
        byParts = true;
        continue;
      }
      if (message.type === 'rest') {
        if (job.sharesTurn && byParts && semaphore.stats().waiting > 0) {
          release();
          await takeTurnAgain();
        }
        worker.postMessage('ack');
        continue;
      }
      if (message.type === 'read_whole') {
        byParts = false;
        // Logged now: the thread may run out of memory from here on.
        readWhole = message.reason;
        const run = job.run_id === undefined ? 'sin importación asociada' : `importación ${job.run_id}`;
        logger.warn(`Excel de ${job.bytes.length} bytes leído entero y no por partes (${job.mode}, ${run}): ${message.reason}`);
        continue;
      }
      if (message.type === 'chunk') {
        const shared = !!job.sharesTurn && byParts;
        if (shared) release();
        yield message.chunk;
        if (shared) await takeTurnAgain();
        // The consumer asked for more: let the thread produce the next chunk.
        worker.postMessage('ack');
        continue;
      }
      if (message.type === 'row_limit') {
        const cap =
          typeof job.options?.maxRows === 'number'
            ? job.options.maxRows
            : undefined;
        throw new ImportRowLimitError(message.rows, cap, !!message.at_least);
      }
      if (message.type === 'fail') {
        throw new ImportExtractError(message.reason, message.message);
      }
      onDone?.({
        payload: message.payload,
        peak_heap_bytes: message.peak_heap_bytes,
        max_buffered_chunks: maxBuffered,
        read_whole: readWhole,
      });
      return;
    }
  } finally {
    if (timer) clearTimeout(timer);
    job.signal?.removeEventListener('abort', onAbort);
    if (worker) {
      worker.removeAllListeners();
      // Errors after the end (exit while terminating) are irrelevant.
      worker.on('error', () => undefined);
      await worker.terminate().catch(() => undefined);
    }
    release();
  }
}

/** Runs a mode that emits no chunks and returns its outcome. */
export async function runTabularWorkerToEnd(
  job: TabularWorkerJob,
): Promise<TabularWorkerOutcome> {
  let outcome: TabularWorkerOutcome | null = null;
  for await (const _chunk of runTabularWorker(job, (o) => (outcome = o))) {
    // Count-only modes emit nothing; a stray chunk is dropped.
  }
  if (!outcome) {
    throw new ImportExtractError('unreadable', 'No pudimos leer el archivo.');
  }
  return outcome;
}
