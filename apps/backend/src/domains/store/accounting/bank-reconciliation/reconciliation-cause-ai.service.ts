import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  AiExtractionError,
  AiExtractionService,
  ExtractionSchema,
} from '../../../../common/ai-ingest/extraction/ai-extraction.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import {
  AiReadingStatus,
  hidePersonalData,
} from './statement-ai-reader.service';
import {
  BANK_CONCEPTS,
  BankConcept,
  fitsDirection,
} from './statement-causes.util';
import { StatementLine } from './statement-matching.util';

const APP_KEY = 'bank_reconciliation_causes';
const MAX_LINES = 100;
/** Por debajo de esto, la respuesta es «No sé». */
const MIN_CONFIDENCE = 0.75;

const SCHEMA: ExtractionSchema = {
  name: 'bank_movement_causes',
  schema: {
    type: 'object',
    required: ['causes'],
    properties: {
      causes: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'cause', 'confidence'],
          properties: {
            id: { type: 'integer' },
            cause: { type: 'string', enum: [...BANK_CONCEPTS, 'unknown'] },
            confidence: { type: 'number' },
          },
        },
      },
    },
  },
};

/** Suele traer el nombre de una persona y nunca es un costo del banco. */
const NAMES_SOMEONE =
  /transf|traslado|envi[oó]|recib|consign|nequi|daviplata|bre-?b|llave|pago (?:a|de|qr)\b|compra|n[oó]mina/i;

export interface AiCause {
  id: number;
  cause: BankConcept | 'unknown';
  confidence: number;
}

/**
 * QUI-1330 (T12) — la IA solo mira lo que las reglas no reconocen y solo
 * cuando la persona lo pide. No recibe valores ni datos personales, y lo que
 * responda es una sugerencia: nada se contabiliza sin aprobación.
 */
@Injectable()
export class ReconciliationCauseAiService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly extraction: AiExtractionService,
    private readonly module_ref: ModuleRef,
  ) {}

  async status(): Promise<AiReadingStatus> {
    const app = await this.prisma
      .withoutScope()
      .ai_engine_applications.findUnique({
        where: { key: APP_KEY },
        select: { is_active: true },
      });
    const store_id = RequestContextService.getContext()?.store_id;
    if (!app?.is_active || !store_id) return 'off';
    const pool = this.module_ref.get(AiPoolService, { strict: false });
    return (await pool.check(store_id)).allowed ? 'available' : 'no_quota';
  }

  /** ¿Vale la pena preguntar por este movimiento? */
  canAsk(line: Pick<StatementLine, 'description'>): boolean {
    return !NAMES_SOMEONE.test(line.description);
  }

  /** Una causa por movimiento preguntado; ante la duda, `unknown`. */
  async classify(
    reconciliation_id: number,
    lines: StatementLine[],
  ): Promise<AiCause[]> {
    const asked = lines.filter((line) => this.canAsk(line)).slice(0, MAX_LINES);
    if (asked.length === 0) return [];
    if ((await this.status()) !== 'available') {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_AI_UNAVAILABLE,
      );
    }
    // El mismo grupo pedido dos veces se cobra una sola.
    const group = createHash('sha256')
      .update(asked.map((line) => line.id).join(','))
      .digest('hex')
      .slice(0, 16);
    const quotaKey = `bank-causes:${reconciliation_id}:${group}`;
    let answer: {
      causes: Array<{ id: number; cause: string; confidence: number }>;
    };
    try {
      answer = await this.extraction.extract({
        appKey: APP_KEY,
        schema: SCHEMA,
        messages: [
          {
            role: 'user',
            content: JSON.stringify({
              movements: asked.map((line) => ({
                id: line.id,
                type: line.type,
                description: hidePersonalData(line.description)
                  .replace(/\d{5,}/g, '[oculto]')
                  .slice(0, 160),
              })),
            }),
          },
        ],
        quotaKey,
        poolDedupId: quotaKey,
      });
    } catch (error) {
      throw error instanceof AiExtractionError
        ? error.toHttpException()
        : error;
    }
    return asked.map((line) => {
      const found = answer.causes.find((item) => item.id === line.id);
      const cause = BANK_CONCEPTS.find((item) => item === found?.cause);
      const confidence = Math.min(
        1,
        Math.max(0, Number(found?.confidence) || 0),
      );
      const sure =
        cause &&
        confidence >= MIN_CONFIDENCE &&
        fitsDirection(cause, line.type);
      return { id: line.id, cause: sure ? cause : 'unknown', confidence };
    });
  }
}
