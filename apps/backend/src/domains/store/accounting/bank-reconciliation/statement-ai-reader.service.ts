import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { AIMessageContentPart } from '../../../../ai-engine/interfaces/ai-provider.interface';
import { DocumentPagesService } from '../../../../common/ai-ingest/documents/document-pages.service';
import { pagesMessageContent } from '../../../../common/ai-ingest/documents/page-content';
import {
  AiExtractionError,
  AiExtractionService,
  ExtractionSchema,
} from '../../../../common/ai-ingest/extraction/ai-extraction.service';
import { mapWithConcurrency } from '../../../../common/ai-ingest/extraction/batching';
import {
  AiScanHandlerRegistry,
  AiScanJobService,
} from '../../../../common/ai-scan-jobs';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { S3Service } from '../../../../common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import {
  StatementFile,
  StatementNotRecognizedError,
  StatementReaderService,
  TranscribedTable,
} from './parsers/statement-reader.service';

/** El extractor de tablas del Importador: solo transcribe, no interpreta. */
const APP_KEY = 'import_document_extract';
const MAX_PAGES = 20;

const SCHEMA: ExtractionSchema = {
  name: 'bank_statement_tables',
  schema: {
    type: 'object',
    required: ['tables'],
    properties: {
      tables: {
        type: 'array',
        items: {
          type: 'object',
          required: ['headers', 'rows'],
          properties: {
            headers: { type: 'array', items: { type: 'string' } },
            rows: {
              type: 'array',
              items: { type: 'array', items: { type: ['string', 'null'] } },
            },
          },
        },
      },
    },
  },
};

const INSTRUCTION = [
  'This is one page of a bank statement. Return the table of movements and, as a separate two-column table, the balance summary if printed (opening balance, closing balance).',
  'Name the movement headers exactly: Fecha, Descripción, Referencia, Valor (or Débito and Crédito if the page prints two columns), Saldo. Omit a header the page does not have.',
  'Copy every cell exactly as printed, as text: dates with their digits and order (never add a year), values with their sign and separators.',
].join('\n');

export type AiReadingStatus = 'available' | 'no_quota' | 'off';

/** Lo que ayuda a leer movimientos no incluye de quién es la cuenta. */
export function hidePersonalData(text: string): string {
  return text
    .replace(/[^\s|@]+@[^\s|@]+\.[^\s|@]+/g, '[oculto]')
    .replace(
      /(\b(?:cuenta|cta|nit|c\.?c\.?|c[eé]dula|identificaci[oó]n|documento|cliente|celular|tel[eé]fono)\b[^\d\n]{0,40})(\d[\d.\- ]{4,}\d)/gi,
      '$1[oculto]',
    );
}

/**
 * QUI-1330 — lectura con IA de un extracto que las reglas no reconocen. La
 * IA solo transcribe la tabla: fechas, valores y saldos pasan después por las
 * mismas reglas que cualquier archivo. Descuenta del saldo de IA de la tienda.
 */
@Injectable()
export class StatementAiReaderService implements OnModuleInit {
  private readonly logger = new Logger(StatementAiReaderService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly reader: StatementReaderService,
    private readonly extraction: AiExtractionService,
    private readonly document_pages: DocumentPagesService,
    private readonly jobs: AiScanJobService,
    private readonly registry: AiScanHandlerRegistry,
    private readonly module_ref: ModuleRef,
  ) {}

  onModuleInit(): void {
    this.registry.register('bank_statement', ({ params, reportProgress }) =>
      this.transcribe(
        Number(params.statement_id),
        params.has_password === true,
        (done, total) =>
          reportProgress?.({
            done,
            total,
            stage: 'Leyendo con IA',
            unit: 'páginas',
          }),
      ),
    );
  }

  /** Se dice antes de gastar: sin la app encendida o sin saldo, no se ofrece. */
  async status(): Promise<AiReadingStatus> {
    const app = await this.prisma
      .withoutScope()
      .ai_engine_applications.findUnique({
        where: { key: APP_KEY },
        select: { is_active: true },
      });
    if (!app?.is_active) return 'off';
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) return 'off';
    const pool = this.module_ref.get(AiPoolService, { strict: false });
    return (await pool.check(store_id)).allowed ? 'available' : 'no_quota';
  }

  /**
   * Un PDF con clave no se puede volver a abrir después sin ella: se guarda
   * junto al original el texto que ya se leyó, y se borra al terminar.
   */
  async start(
    statement: { id: number; s3_key: string },
    pages: string[],
    has_password: boolean,
  ): Promise<{ job_id: string }> {
    if (has_password) {
      if (!hasText(pages)) {
        throw new VendixHttpException(
          ErrorCodes.BANK_STATEMENT_AI_UNAVAILABLE,
          'Este PDF es una foto y tiene clave. Quítale la clave y súbelo otra vez.',
        );
      }
      await this.s3.putObjectEncrypted(
        textKey(statement.s3_key),
        Buffer.from(JSON.stringify(pages.map(hidePersonalData))),
        'application/json',
      );
    }
    return this.jobs.enqueue('bank_statement', [], {
      statement_id: statement.id,
      has_password,
    });
  }

  private async transcribe(
    statement_id: number,
    has_password: boolean,
    progress: (done: number, total: number) => Promise<void> | undefined,
  ): Promise<{ statement_id: number }> {
    const statement = await this.prisma.bank_statements.findFirst({
      where: { id: statement_id },
      select: { id: true, s3_key: true, file_name: true, ai_tables: true },
    });
    if (!statement?.s3_key) {
      throw new VendixHttpException(ErrorCodes.BANK_STATEMENT_NOT_FOUND);
    }
    // Un reintento o un doble toque no vuelve a leer ni a cobrar.
    if (statement.ai_tables) return { statement_id };
    try {
      const contents = has_password
        ? await this.savedPages(statement.s3_key)
        : await this.pageContents(statement.s3_key, statement.file_name);
      let done = 0;
      const answers = await mapWithConcurrency(
        contents,
        3,
        async (content, index) => {
          const answer = await this.extraction.extract<{
            tables: TranscribedTable[];
          }>({
            appKey: APP_KEY,
            schema: SCHEMA,
            messages: [{ role: 'user', content }],
            quotaKey: `bank-statement:${statement_id}`,
            poolDedupId: `bank-statement:${statement_id}:${index + 1}`,
            planGate: 'state_only',
            providerPreferences: { data_collection: 'deny' },
          });
          await progress(++done, contents.length);
          return answer.tables;
        },
      );
      await this.prisma.bank_statements.updateMany({
        where: { id: statement_id },
        data: {
          status: 'read',
          read_method: 'ai',
          ai_tables: answers.flat() as unknown as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      await this.prisma.bank_statements.updateMany({
        where: { id: statement_id, status: 'reading' },
        data: { status: 'failed' },
      });
      throw error instanceof AiExtractionError
        ? error.toHttpException()
        : error;
    }
    if (has_password) {
      await deleteStoredFile(this.s3, textKey(statement.s3_key)).catch(() =>
        this.logger.warn(`Statement ${statement_id}: text not deleted`),
      );
    }
    return { statement_id };
  }

  /** Un mensaje por página: texto si lo hay; si es una foto, la imagen. */
  private async pageContents(
    s3_key: string,
    file_name: string,
  ): Promise<AIMessageContentPart[][]> {
    const file = await this.reader.open(
      await this.s3.downloadFile(s3_key),
      file_name,
    );
    const pages = await this.textPages(file);
    if (hasText(pages)) return asMessages(pages.map(hidePersonalData));

    const prepared = await this.document_pages.prepareForAi(
      {
        buffer: file.buffer,
        mimetype: 'application/pdf',
        size: file.buffer.length,
        originalname: 'extracto.pdf',
      },
      { maxPages: MAX_PAGES },
    );
    if (prepared.unreadable_pages.length > 0) {
      // Un extracto leído a medias no puede cuadrar.
      throw new VendixHttpException(ErrorCodes.BANK_STATEMENT_NOT_RECOGNIZED);
    }
    return prepared.pages.map((page) =>
      pagesMessageContent(INSTRUCTION, [
        { ...page, text: hidePersonalData(page.text) },
      ]),
    );
  }

  private async savedPages(s3_key: string): Promise<AIMessageContentPart[][]> {
    const raw = await this.s3.downloadFile(textKey(s3_key));
    return asMessages(JSON.parse(raw.toString('utf8')) as string[]);
  }

  private async textPages(file: StatementFile): Promise<string[]> {
    try {
      await this.reader.read(file);
      return [];
    } catch (error) {
      if (error instanceof StatementNotRecognizedError) return error.pages;
      throw error;
    }
  }
}

export const textKey = (s3_key: string): string => `${s3_key}.texto.json`;

/** Con todas sus versiones: borrar solo la última dejaría copias. */
export async function deleteStoredFile(
  s3: S3Service,
  key: string,
): Promise<void> {
  let markers: { keyMarker?: string; versionIdMarker?: string } = {};
  do {
    let page: Awaited<ReturnType<S3Service['listObjectVersions']>>;
    try {
      page = await s3.listObjectVersions(key, markers);
    } catch {
      // Sin permiso para ver versiones, el borrado normal.
      await s3.deleteFile(key);
      await s3.deleteFile(textKey(key));
      return;
    }
    for (const item of page.versions) {
      await s3.deleteFile(item.key, item.version_id);
    }
    markers = {
      keyMarker: page.next_key_marker ?? undefined,
      versionIdMarker: page.next_version_id_marker ?? undefined,
    };
  } while (markers.keyMarker);
}

export const hasText = (pages: string[]): boolean =>
  pages.length > 0 && pages.every((page) => page.length >= 20);

function asMessages(pages: string[]): AIMessageContentPart[][] {
  if (pages.length > MAX_PAGES) {
    throw new VendixHttpException(
      ErrorCodes.BANK_STATEMENT_AI_UNAVAILABLE,
      `La IA lee extractos de hasta ${MAX_PAGES} páginas. Descárgalo por un periodo más corto.`,
    );
  }
  return pages.map((page) => [
    { type: 'text', text: INSTRUCTION },
    { type: 'text', text: page },
  ]);
}
