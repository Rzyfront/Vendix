import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import {
  IMPORT_RUN_ACTIVE_STATUSES,
  type ImportDuplicateVia,
  type ImportSourceView,
} from '../contracts/imports-contract';
import { countedImportRows, verifyImportSource } from '../extract/tabular/tabular-source-verifier';
import { ImportHistoryService } from '../history/import-history.service';
import { importRunCountersOf } from '../progress/import-progress.event';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import {
  STAGING_IGNORED_TABLE_STATUSES,
  isStagingTableReplaced,
  type StagingRunRecord,
} from '../staging/staging.types';

export type ImportDuplicateOf = NonNullable<ImportSourceView['duplicate_of']>;

/** What reading a file once, before «Analizar», says of it (`null` = left to the analysis). */
export interface ImportReceivedFileFacts {
  content_fingerprint: string | null;
  row_count_estimate: number | null;
}

const NOT_READ: ImportReceivedFileFacts = { content_fingerprint: null, row_count_estimate: null };

/** What the check reads of a file of the run (`import_sources`). */
export interface DuplicateCheckSource {
  id: number;
  sha256?: string | null;
  content_fingerprint?: string | null;
  s3_key?: string | null;
  storage_status: string;
}

type DuplicateCheckRun = Pick<StagingRunRecord, 'id' | 'split_group_id' | 'parent_run_id' | 'confirmed_at'>;

/** Time an upload waits for its fingerprint; past it, the analysis computes it. */
const FINGERPRINT_TIMEOUT_MS = 15_000;

/** Loads of the same file read back, newest first: one that wrote rows is enough. */
const PREVIOUS_LOADS = 50;

/**
 * Repeated file across the paths of a store (C4, §2.2; §11.6).
 *
 * - Notice (`ImportSourceView.duplicate_of`): the file was already loaded.
 *   Against the legacy paths, by `content_fingerprint` (the fingerprint
 *   `bulk_upload_logs.file_hash` keeps); against previous imports, by its
 *   bytes or its fingerprint. It never blocks («Analizar igual»).
 * - Refusal: the same bytes in another import still open → 409 with the way to
 *   that import.
 *
 * The two parts of «Dividir» share their file by design: neither applies
 * between them. Every read is scoped to the store of the request.
 */
@Injectable()
export class ImportDuplicateFileCheck {
  private readonly logger = new Logger(ImportDuplicateFileCheck.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly history: ImportHistoryService,
    private readonly access: ImportRunAccessService,
    private readonly s3: S3Service,
  ) {}

  /**
   * C4 fingerprint and row count of a file just received, so the notice and
   * the row limit (§12.1 point 1) show before «Analizar». Same reader as the
   * analysis (its own thread). Best effort: `null` leaves it to the analysis
   * and never makes an upload fail.
   */
  async received(file: { buffer: Buffer; file_name: string; mime: string }): Promise<ImportReceivedFileFacts> {
    try {
      const read = await verifyImportSource(file, { signal: AbortSignal.timeout(FINGERPRINT_TIMEOUT_MS) });
      return { content_fingerprint: read.content_fingerprint, row_count_estimate: countedImportRows(read) };
    } catch (error) {
      this.logger.warn(`IMPORT_FINGERPRINT_DEFERRED: ${(error as Error)?.message ?? error}`);
      return NOT_READ;
    }
  }

  /** The same for a file already stored (chat attachment), up to the size an upload has. */
  async stored(file: {
    s3_key: string;
    size_bytes: number;
    file_name: string;
    mime: string;
  }): Promise<ImportReceivedFileFacts> {
    if (file.size_bytes > IMPORT_LIMITS.presignedUploadAboveBytes) return NOT_READ;
    try {
      const buffer = await this.s3.downloadFile(file.s3_key);
      return await this.received({ buffer, file_name: file.file_name, mime: file.mime });
    } catch (error) {
      this.logger.warn(`IMPORT_FINGERPRINT_DEFERRED: ${(error as Error)?.message ?? error}`);
      return NOT_READ;
    }
  }

  /** §11.6 · 409 when another import of the store, still open, has these bytes. */
  async assertNotOpenElsewhere(run: DuplicateCheckRun, sha256: string): Promise<void> {
    const found = await this.prisma.import_sources.findMany({
      where: {
        sha256,
        run_id: { not: run.id },
        run: { is: { status: { in: [...IMPORT_RUN_ACTIVE_STATUSES] }, ...this.notSibling(run) } },
      },
      orderBy: { id: 'desc' },
      select: { run: { select: { public_id: true, number: true, user_id: true } } },
    });
    if (found.length === 0) return;
    const open = found.find((s) => this.access.isAuthor(s.run)) ?? found.find((s) => this.access.canOpen(s.run));
    // Who may not open that import learns nothing else of it (§11.1).
    throw new VendixHttpException(
      ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
      open
        ? `Este archivo ya está en la importación #${open.run.number}, que sigue abierta. Continúa en ella.`
        : 'Otra persona de la tienda tiene este archivo en una importación que sigue abierta.',
      {
        reason: 'duplicate_active',
        ...(open ? { run_public_id: open.run.public_id, run_number: open.run.number } : {}),
      },
    );
  }

  /**
   * `duplicate_of` of each file of the run: its most recent load before this
   * import was confirmed (a later one repeats this file, not the other way
   * round). A failed read leaves the import without the notice, never without
   * its screen.
   */
  async duplicatesOf(
    run: DuplicateCheckRun,
    sources: readonly DuplicateCheckSource[],
  ): Promise<Map<number, ImportDuplicateOf>> {
    // «Reintentar filas con error» brings the file of its parent on purpose.
    const own = sources.filter(
      (s) => !(run.parent_run_id != null && s.storage_status === 'deleted' && !s.s3_key),
    );
    const out = new Map<number, ImportDuplicateOf>();
    if (own.length === 0) return out;
    try {
      const fingerprints = distinct(own.map((s) => s.content_fingerprint));
      const [runs, legacy] = await Promise.all([
        this.previousRuns(run, distinct(own.map((s) => s.sha256)), fingerprints),
        this.history.legacyLoadsOf(fingerprints, run.confirmed_at ?? null),
      ]);
      for (const source of own) {
        const candidates = [
          ...runs.filter(
            (r) =>
              r.sha256 === source.sha256 ||
              (!!source.content_fingerprint && r.content_fingerprint === source.content_fingerprint),
          ),
          ...legacy.filter((l) => l.file_hash === source.content_fingerprint),
        ];
        if (candidates.length === 0) continue;
        const last = candidates.reduce((a, b) => (b.loaded_at > a.loaded_at ? b : a));
        out.set(source.id, {
          via: last.via,
          loaded_at: last.loaded_at.toISOString(),
          ...('run_public_id' in last && last.run_public_id ? { run_public_id: last.run_public_id } : {}),
        });
      }
    } catch (error) {
      this.logger.warn(`IMPORT_DUPLICATES_UNREADABLE run=${run.id}: ${(error as Error)?.message ?? error}`);
      return new Map();
    }
    return out;
  }

  /** Imports that wrote rows of one of these files; an undone one no longer counts. */
  private async previousRuns(run: DuplicateCheckRun, hashes: string[], fingerprints: string[]) {
    const same: Prisma.import_sourcesWhereInput[] = [{ sha256: { in: hashes } }];
    if (fingerprints.length > 0) same.push({ content_fingerprint: { in: fingerprints } });
    const rows = await this.prisma.import_sources.findMany({
      where: {
        run_id: { not: run.id },
        OR: same,
        run: {
          is: {
            completed_at: run.confirmed_at ? { lt: run.confirmed_at } : { not: null },
            status: { not: 'reverted' },
            ...this.notSibling(run),
          },
        },
      },
      orderBy: { run: { completed_at: 'desc' } },
      take: PREVIOUS_LOADS,
      select: {
        sha256: true,
        content_fingerprint: true,
        run: {
          select: { public_id: true, user_id: true, origin: true, completed_at: true, counters: true, ai_usage: true },
        },
        tables: { select: { status: true, decided_by: true } },
      },
    });
    return rows.flatMap(({ run: previous, tables, ...file }) => {
      const { created, updated } = importRunCountersOf(previous.counters, previous.ai_usage);
      // Only kept («Guardar archivo»), or this file was left out of that load.
      const loaded =
        created + updated > 0 &&
        tables.some((t) => !STAGING_IGNORED_TABLE_STATUSES.includes(t.status) && !isStagingTableReplaced(t));
      if (!loaded || !previous.completed_at) return [];
      const via: ImportDuplicateVia = previous.origin === 'vex' ? 'vex' : 'importer';
      return [
        {
          ...file,
          via,
          loaded_at: previous.completed_at,
          run_public_id: this.access.canOpen(previous) ? previous.public_id : undefined,
        },
      ];
    });
  }

  /** Every import but the other part of a «Dividir». */
  private notSibling(run: Pick<DuplicateCheckRun, 'split_group_id'>): Prisma.import_runsWhereInput {
    return run.split_group_id
      ? { OR: [{ split_group_id: null }, { split_group_id: { not: run.split_group_id } }] }
      : {};
  }
}

const distinct = (values: readonly (string | null | undefined)[]): string[] => [
  ...new Set(values.filter((v): v is string => !!v)),
];
