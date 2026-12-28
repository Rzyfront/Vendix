import { Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { AiCallTrace, PAYMENT_AI_LIMITS, PaymentSourceType } from '../payment-validation.types';
import { ledgerDedupId } from './payment-ai-signals';

/**
 * Reclamo, cierre y consumo de una fila de `payment_ai_analyses`. Lo comparten
 * el orquestador (por pago) y la lectura única por archivo (QUI-1462).
 */
const logger = new Logger('PaymentAiClaims');

/** Un `pending`/`running` más viejo que esto se considera abandonado y se retoma. */
const STALE_CLAIM_MS = PAYMENT_AI_LIMITS.stale_claim_ms;

/** Fila de `payment_ai_analyses` (solo lo que se lee aquí). */
export interface AnalysisRow {
  id: number;
  kind: string;
  dedup_key: string;
  status: string;
  attempts: number;
  engine_path: string | null;
  app_key: string | null;
  model: string | null;
  tokens: number;
  cost_usd: unknown;
  result: unknown;
  verdict: string | null;
  confidence: unknown;
  explanation: string | null;
  error_code: string | null;
  notice_id: number | null;
  receipt_sha256: string | null;
  notified_at: Date | null;
  updated_at: Date;
  created_at: Date;
  completed_at: Date | null;
}

export type ClaimInput = {
  kind: 'receipt_read' | 'classification' | 'notice_parse';
  dedup_key: string;
  source_type?: PaymentSourceType;
  source_id?: number;
  notice_id?: number | null;
  receipt_sha256?: string | null;
  manual?: boolean;
  requested_by?: number | null;
  /** Un fallo viejo se vuelve a intentar aunque haya gastado sus intentos. */
  retry_old_failure?: boolean;
  /** Repite una lectura terminada (le faltó un dato). */
  retake_done?: boolean;
};

export const isUniqueViolation = (e: unknown): boolean => (e as { code?: string } | null)?.code === 'P2002';

/**
 * Por qué no respondió el camino primario cuando atendió el respaldo (H5 r2):
 * `decisions_not_configured`, `timeout`… Queda en `error_code` y en la auditoría.
 */
export function fallbackReason(calls: AiCallTrace[], path: 'primary' | 'fallback'): string | null {
  if (path !== 'fallback') return null;
  return calls.find((c) => c.engine_path === 'primary' && !c.ok)?.error_code ?? null;
}

/** Suma tokens y costo de las llamadas y elige la que atendió (la última ok, o la última). */
export function summarizeCalls(calls: AiCallTrace[]) {
  const served = [...calls].reverse().find((c) => c.ok) ?? calls[calls.length - 1] ?? null;
  const tokens = calls.reduce((sum, c) => sum + (Number.isFinite(c.tokens) ? c.tokens : 0), 0);
  const costs = calls.map((c) => c.cost_usd).filter((c): c is number => typeof c === 'number');
  return {
    tokens,
    cost_usd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
    app_key: served?.app_key ?? null,
    model: served?.model ?? null,
  };
}

/**
 * Reclama la fila del paso (H5). Inserta o lee: solo quien la crea (o la
 * retoma por reintento, abandono o saldo recuperado) llama a la IA; una
 * `done` o `skipped` nunca se vuelve a ejecutar. Una `no_balance` se retoma
 * (H1 r3): el barrido solo la re-encola cuando la tienda vuelve a tener saldo.
 */
export async function claimAnalysis(
  prisma: StorePrismaService,
  storeId: number,
  input: ClaimInput,
): Promise<{ row: AnalysisRow; mine: boolean }> {
  // Un reintento encuentra su fila: se busca antes de crear para no chocar con
  // la llave única en cada vuelta (T153). La única sigue cubriendo la carrera.
  const find = async () =>
    (await prisma.payment_ai_analyses.findFirst({
      where: { store_id: storeId, dedup_key: input.dedup_key },
    })) as AnalysisRow | null;
  let existing = await find();
  if (!existing) {
    try {
      const created = await prisma.payment_ai_analyses.create({
        data: {
          store_id: storeId,
          kind: input.kind,
          dedup_key: input.dedup_key,
          source_type: input.source_type ?? null,
          source_id: input.source_id ?? null,
          notice_id: input.notice_id ?? null,
          receipt_sha256: input.receipt_sha256 ?? null,
          status: 'running',
          attempts: 1,
          manual: !!input.manual,
          requested_by_user_id: input.requested_by ?? null,
        },
      });
      return { row: created as AnalysisRow, mine: true };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      existing = await find();
    }
  }
  if (!existing) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);

  const staleBefore = new Date(Date.now() - STALE_CLAIM_MS);
  let retake: Record<string, unknown> | null = null;
  if (existing.status === 'pending' && existing.attempts === 0) {
    // «Volver a analizar» deja la fila pedida al instante (H1 r2): la toma el trabajo.
    retake = { id: existing.id, status: 'pending', attempts: 0 };
  } else if (existing.status === 'no_balance') {
    // H1 r3: «sin saldo» no es terminal. Las ventanas del ai-pool se renuevan
    // solas; el trabajo que llega con saldo la retoma con la MISMA llave de
    // cobro. Sin sumar intento: sin saldo no hubo llamada ni cobro.
    retake = { id: existing.id, status: 'no_balance' };
  } else if (input.retry_old_failure && existing.status === 'failed' && existing.updated_at < staleBefore) {
    // La lectura de un archivo es de la tienda, no de un trabajo: un fallo
    // pasajero no la deja ilegible para siempre.
    retake = { id: existing.id, status: 'failed', updated_at: { lt: staleBefore } };
  } else if (existing.status === 'failed' && existing.attempts < PAYMENT_AI_LIMITS.job_attempts) {
    retake = { id: existing.id, status: 'failed', attempts: { lt: PAYMENT_AI_LIMITS.job_attempts } };
  } else if (input.retake_done && existing.status === 'done') {
    retake = { id: existing.id, status: 'done', attempts: existing.attempts };
  } else if ((existing.status === 'pending' || existing.status === 'running') && existing.updated_at < staleBefore) {
    retake = { id: existing.id, status: existing.status, updated_at: { lt: staleBefore } };
  }
  if (!retake) return { row: existing, mine: false };

  // Compare-and-set: dos trabajadores no retoman la misma fila.
  const won = await prisma.payment_ai_analyses.updateMany({
    where: { ...retake, store_id: storeId },
    data: {
      status: 'running',
      ...(existing.status === 'no_balance' ? {} : { attempts: { increment: 1 } }),
      error_code: null,
      ...(input.receipt_sha256 ? { receipt_sha256: input.receipt_sha256 } : {}),
    },
  });
  if (!won.count) return { row: existing, mine: false };
  const fresh = (await prisma.payment_ai_analyses.findFirst({
    where: { id: existing.id, store_id: storeId },
  })) as AnalysisRow;
  return { row: fresh, mine: true };
}

export async function finishAnalysis(
  prisma: StorePrismaService,
  row: AnalysisRow,
  patch: Record<string, unknown>,
): Promise<AnalysisRow> {
  const updated = await prisma.payment_ai_analyses.update({
    where: { id: row.id },
    data: { ...patch, completed_at: new Date() },
  });
  return updated as AnalysisRow;
}

/** Consumo del asistente (S7): una fila por llave, `ON CONFLICT DO NOTHING` por la única. */
export async function recordAiUsage(
  prisma: StorePrismaService,
  storeId: number,
  kind: 'receipt_read' | 'classification' | 'notice_parse',
  key: string,
  tokens: number,
  source: { source_type: PaymentSourceType; source_id: number } | null,
  answered = false,
): Promise<void> {
  // H8 r3: un paso que la IA respondió cuenta en el consumo aunque el
  // proveedor no reporte tokens (decisions sin `usage`): fila con 0 tokens.
  if (!answered && !(tokens > 0)) return;
  const dedup_id = ledgerDedupId(key);
  try {
    // Un reintento con la misma llave ya está contado: no se intenta duplicar.
    const counted = await prisma.payment_assistant_ai_usage.findFirst({
      where: { store_id: storeId, dedup_id },
      select: { id: true },
    });
    if (counted) return;
    await prisma.payment_assistant_ai_usage.create({
      data: {
        store_id: storeId,
        kind: kind === 'classification' ? 'analysis' : kind,
        tokens: tokens > 0 ? Math.floor(tokens) : 0,
        dedup_id,
        source_type: source?.source_type ?? null,
        source_id: source?.source_id ?? null,
      },
    });
  } catch (e) {
    if (!isUniqueViolation(e)) logger.warn(`PAYVAL_AI ledger failed key=${key}`);
  }
}
