import { Inject, Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import {
  RECEIPT_MIN_CONFIDENCE,
  ReadOnceResult,
  ReceiptHandoff,
  ReceiptHandoffReading,
  ReceiptMissingField,
  ReceiptSha256,
  receiptFileKey,
} from '../contracts/receipt-handoff.contract';
import {
  PAYMENT_AI_LIMITS,
  PAYMENT_RECEIPT_VISION,
  PaymentAiOutcome,
  PaymentSourceType,
  ReceiptFile,
  ReceiptReading,
  ReceiptVisionPort,
} from '../payment-validation.types';
import { PaymentMatchingService } from '../services/payment-matching.service';
import {
  AnalysisRow,
  claimAnalysis,
  fallbackReason,
  finishAnalysis,
  recordAiUsage,
  summarizeCalls,
} from './payment-ai-claims';

export interface ReadOnceInput {
  store_id: number;
  /** Calculado por el servidor sobre los bytes originales. */
  sha256: ReceiptSha256;
  /** Baja el archivo: solo se llama si de verdad hay que leerlo. */
  load: () => Promise<ReceiptFile>;
  /** Si a la lectura le faltó un dato, se permite UNA más por archivo. */
  retry_incomplete?: boolean;
  /** «Volver a analizar»: otra lectura a propósito, con su propio cobro. */
  nonce?: string | null;
  source?: { source_type: PaymentSourceType; source_id: number } | null;
}

/** Fila que atendió la lectura: dice el modelo, los tokens y por qué falló. */
export type ReadOnceDetail = ReadOnceResult & {
  row: AnalysisRow | null;
  error_code?: string | null;
};

export function missingFields(reading: ReceiptReading): ReceiptMissingField[] {
  const missing: ReceiptMissingField[] = [];
  if (reading.amount == null) missing.push('amount');
  // Solo la fecha no alcanza: sin hora no se sabe qué aviso le corresponde.
  if (!reading.occurred_at?.includes('T')) missing.push('occurred_at');
  if (reading.confidence != null && reading.confidence < RECEIPT_MIN_CONFIDENCE) missing.push('confidence');
  return missing;
}

/** Lo leído, sin las marcas internas que viajan en la misma columna. */
function storedReading(row: Pick<AnalysisRow, 'result'>): ReceiptHandoffReading | null {
  if (!row.result || typeof row.result !== 'object') return null;
  const { reuse: _reuse, receipt_key: _key, reread: _reread, ...reading } = row.result as Record<string, unknown>;
  return reading as unknown as ReceiptHandoffReading;
}

/**
 * QUI-1462 — única puerta a la lectura con visión de un comprobante. Un mismo
 * archivo se lee y se cobra una sola vez por tienda, llegue por Vex, por
 * WhatsApp o por el pago. La llave es la huella del archivo, nunca el pago.
 */
@Injectable()
export class ReceiptReadService {
  private readonly logger = new Logger(ReceiptReadService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
    private readonly pool: AiPoolService,
    @Inject(PAYMENT_RECEIPT_VISION) private readonly vision: ReceiptVisionPort,
  ) {}

  async readOnce(input: ReadOnceInput): Promise<ReadOnceDetail> {
    const settings = await this.matching.getSettings();
    if (!settings.enabled || !settings.ai_enabled) return { status: 'ai_disabled', row: null };

    const key = receiptFileKey(input.sha256) + (input.nonce ? `:manual:${input.nonce}` : '');
    let retake_done = false;
    let known: AnalysisRow | null = null;
    if (!input.nonce) {
      known = await this.known(input);
      const handoff = known && this.handoff(input, known);
      if (handoff) {
        retake_done = !!input.retry_incomplete && handoff.missing.length > 0 && !(await this.alreadyReread(input, key));
        if (!retake_done) return { status: 'ready', handoff, reused: true, row: known };
      }
    }
    // Repetir una lectura incompleta es opcional: si no se puede, vale la que ya había.
    const earlier = (): ReadOnceDetail | null => {
      const handoff = known && this.handoff(input, known);
      return handoff ? { status: 'ready', handoff, reused: true, row: known } : null;
    };

    const { allowed } = await this.pool.check(input.store_id);
    if (!allowed) return earlier() ?? { status: 'no_balance', row: null, error_code: 'AI_POOL_001' };

    const claim = await claimAnalysis(this.prisma, input.store_id, {
      kind: 'receipt_read',
      dedup_key: key,
      receipt_sha256: input.sha256,
      manual: !!input.nonce,
      retry_old_failure: true,
      retake_done,
    });
    if (!claim.mine) {
      const { row } = claim;
      if (row.status === 'pending' || row.status === 'running') return { status: 'in_progress', row };
      const handoff = row.status === 'done' ? this.handoff(input, row) : null;
      if (handoff) return { status: 'ready', handoff, reused: true, row };
      return earlier() ?? { status: 'unreadable', row, error_code: row.error_code };
    }

    // Una relectura parte de lo que ya se sabía: si falla o sale peor, eso queda.
    const before = storedReading(claim.row);
    // Es otra llamada al proveedor: se cobra con su propia llave.
    const charge_key = before ? `${key}:again` : key;
    const outcome = await this.read(input, charge_key);
    const { tokens, ...trace } = summarizeCalls(outcome.calls);
    await recordAiUsage(
      this.prisma,
      input.store_id,
      'receipt_read',
      charge_key,
      tokens,
      input.source ?? null,
      outcome.calls.some((c) => c.ok),
    );
    const reading = best(before, outcome.ok ? outcome.data : null);
    if (!reading) {
      const no_balance = !outcome.ok && outcome.reason === 'no_balance';
      const error_code = outcome.ok ? null : (outcome.error_code ?? null);
      const row = await finishAnalysis(this.prisma, claim.row, {
        status: no_balance ? 'no_balance' : 'failed',
        error_code,
        tokens,
        ...trace,
      });
      return earlier() ?? { status: no_balance ? 'no_balance' : 'unreadable', row, error_code };
    }
    const row = await finishAnalysis(this.prisma, claim.row, {
      status: 'done',
      result: { ...reading, ...(before ? { reread: true } : {}) },
      tokens: tokens + (before ? (claim.row.tokens ?? 0) : 0),
      ...(outcome.ok ? { engine_path: outcome.path, error_code: fallbackReason(outcome.calls, outcome.path), ...trace } : {}),
    });
    return { status: 'ready', handoff: this.handoff(input, row)!, reused: false, row };
  }

  /** La última lectura terminada de este archivo en la tienda, también las hechas por pago. */
  private async known(input: ReadOnceInput): Promise<AnalysisRow | null> {
    return (await this.prisma.payment_ai_analyses.findFirst({
      where: { store_id: input.store_id, kind: 'receipt_read', receipt_sha256: input.sha256, status: 'done' },
      orderBy: { id: 'desc' },
    })) as AnalysisRow | null;
  }

  private async alreadyReread(input: ReadOnceInput, key: string): Promise<boolean> {
    const row = (await this.prisma.payment_ai_analyses.findFirst({
      where: { store_id: input.store_id, dedup_key: key },
    })) as AnalysisRow | null;
    return !!(row?.result as { reread?: boolean } | null)?.reread;
  }

  private handoff(input: ReadOnceInput, row: AnalysisRow): ReceiptHandoff | null {
    const reading = storedReading(row);
    if (!reading) return null;
    return {
      store_id: input.store_id,
      sha256: input.sha256,
      analysis_id: row.id,
      reading,
      missing: missingFields(reading),
      read_at: (row.completed_at ?? row.created_at).toISOString(),
    };
  }

  private async read(input: ReadOnceInput, key: string): Promise<PaymentAiOutcome<ReceiptReading>> {
    try {
      const file = await input.load();
      if (file.size > PAYMENT_AI_LIMITS.max_receipt_bytes) {
        return { ok: false, reason: 'failed', error_code: 'receipt_too_large', calls: [] };
      }
      return await this.vision.read({ store_id: input.store_id, file, dedup_id: `payval:${input.store_id}:${key}` });
    } catch (e) {
      // Solo el código del fallo: nunca el contenido ni el mensaje del proveedor.
      this.logger.warn(`PAYVAL_AI read failed key=${key} code=${(e as { code?: string })?.code ?? 'unexpected'}`);
      return { ok: false, reason: 'failed', error_code: 'unexpected', calls: [] };
    }
  }
}

/** La lectura a la que le falta menos; a igualdad, la nueva. */
function best(before: ReceiptHandoffReading | null, now: ReceiptReading | null): ReceiptHandoffReading | null {
  if (!before || !now) return now ?? before;
  return missingFields(now).length <= missingFields(before).length ? now : before;
}
