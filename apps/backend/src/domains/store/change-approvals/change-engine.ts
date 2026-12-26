import type { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { toolPreviewHash } from '../../../ai-engine/tools/ai-tool-registry';
import { withUnconfirmedNotice } from '../../../ai-engine/tools/applied-output';
import type { ToolPreview } from '../../../ai-engine/tools/interfaces/tool.interface';
import { VendixHttpException } from '../../../common/errors';
import type { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import type { OrdersService } from '../orders/orders.service';
import { changeAmount, describeChange, toCents } from '../vendix-whatsapp-assistant/approval-changes';
import {
  type ArgRule,
  changeDetails,
  type Money,
  NotApprovable,
  withheldNote,
} from '../vendix-whatsapp-assistant/approval-details';
import type { VexiConfirmationService } from '../vexi/vexi-confirmation.service';
import type { LateWithholdingService } from '../withholding-tax/late-withholding.service';

export const MAX_CHANGE_RESULT = 500;

export interface ChangeOutcome {
  status: 'applied' | 'failed' | 'unknown' | 'changed';
  text: string;
}

/** No se aplicó nada y la persona puede saber por qué. */
export class NotAllowed extends Error {}

export const CHANGED: ChangeOutcome = {
  status: 'changed',
  text: 'Los datos cambiaron después del resumen, así que no se aplicó nada. Pídelo otra vez para ver los actuales.',
};

/** `value: null`: es dinero y no se supo cuánto. */
export interface PreparedChange {
  action: string;
  args: Record<string, unknown>;
  preview: ToolPreview;
  /** `undefined`: no es dinero. `null`: lo es y no se supo cuánto. */
  amount: number | null | undefined;
  amount_label?: string;
}

/** Lo que quedó guardado cuando la persona vio el resumen. */
export interface StoredChange {
  id: number;
  action: string;
  arguments: unknown;
  summary: string;
  preview_hash: string;
  amount: unknown;
}

/** Lo propio de cada camino para aprobar: cómo se escribe y qué se anota. */
export interface ChangeChannel {
  /** El resumen palabra por palabra; al aprobar se compara con el guardado. */
  summary(change: PreparedChange): Promise<string | null>;
  /** Limpia un texto antes de mostrarlo. */
  plain(text: string): string;
  execution: { conversationId?: number; agentKey?: string };
  onApplied(applied: { args: Record<string, unknown>; output: string; summary: string | null }): Promise<void>;
}

/** Dónde dice cada pago a proveedor cuánto retuvo. */
type Withheld = { withholding_amount?: unknown; resultado?: { withholding_amount?: unknown } };

/**
 * Motor de los cambios que una persona aprueba fuera de la pantalla donde se
 * hacen: por WhatsApp (QUI-1380) o porque los propuso una IA externa
 * (QUI-1385). Calcula el resumen, vuelve a revisar y aplica. No sabe por dónde
 * llegó la aprobación ni en qué tabla vive; quien lo usa ya comprobó quién es
 * la persona y corre en su contexto.
 */
export class ChangeEngine {
  constructor(
    private readonly tools: AIToolRegistry,
    private readonly confirmations: VexiConfirmationService,
    private readonly store_prisma: StorePrismaService,
    private readonly orders: OrdersService,
    private readonly withholding: LateWithholdingService,
    private readonly money: () => Promise<Money>,
  ) {}

  /** Vuelve a calcular el resumen: no depende de lo que haya escrito la IA. */
  async prepare(action: string, given: Record<string, unknown>): Promise<PreparedChange> {
    const { preview, arguments: args } = await this.tools.previewForConsent(action, given);
    const amount = await changeAmount(action, args, preview, this.store_prisma);
    return {
      action,
      args,
      preview,
      amount: amount.needed ? amount.value : undefined,
      amount_label: amount.needed ? amount.label : undefined,
    };
  }

  /** Efecto y datos del cambio. `null`: no se puede mostrar completo. */
  async effect(
    { action, args, preview }: PreparedChange,
    options: { rules?: Readonly<Record<string, ArgRule>>; hides?: readonly string[]; single_line?: boolean } = {},
  ): Promise<string | null> {
    const money = await this.money();
    const details = await changeDetails(
      action,
      args,
      preview,
      this.store_prisma,
      money,
      this.orders,
      this.withholding,
      options.rules,
      options.hides,
    );
    return (
      details &&
      describeChange(preview, details, {
        isTool: (name) => this.tools.get(name) !== undefined,
        money,
        single_line: options.single_line,
      })
    );
  }

  /**
   * Un solo uso: quien gana la reserva aplica; cualquier otro toque recibe
   * `null`. Nunca queda «aplicado» algo que no se sabe si pasó.
   */
  static async once(steps: {
    claim(): Promise<{ count: number }>;
    apply(progress: { started: boolean }): Promise<ChangeOutcome>;
    save(outcome: ChangeOutcome): Promise<unknown>;
    log(message: string): void;
  }): Promise<ChangeOutcome | null> {
    if ((await steps.claim()).count === 0) return null;
    const progress = { started: false };
    let outcome: ChangeOutcome;
    try {
      outcome = await steps.apply(progress);
    } catch (error) {
      if (error instanceof NotAllowed) outcome = { status: 'failed', text: error.message };
      else {
        steps.log(`failed: ${(error as Error).message}`);
        outcome = progress.started
          ? { status: 'unknown', text: 'No pude confirmar si quedó. Revísalo en Vendix antes de pedirlo otra vez.' }
          : { status: 'failed', text: 'No se aplicó nada. Pídelo otra vez en un momento.' };
      }
    }
    try {
      await steps.save(outcome);
    } catch (error) {
      // El cambio ya pasó: que falle el registro no lo convierte en un error.
      steps.log(`result not saved: ${(error as Error).message}`);
    }
    return outcome;
  }

  /**
   * Vuelve a revisar y aplica. `progress.started` dice si alcanzó a tocar algo:
   * sin eso, un error se podría contar como «no se aplicó nada».
   */
  async apply(
    row: StoredChange,
    user_id: number,
    channel: ChangeChannel,
    progress: { started: boolean },
  ): Promise<ChangeOutcome> {
    const args = row.arguments as Record<string, unknown>;
    try {
      // Una copia: los datos aprobados no se tocan.
      const fresh = await this.prepare(row.action, structuredClone(args));
      const same_amount =
        fresh.amount === undefined
          ? row.amount === null
          : row.amount !== null && fresh.amount !== null && toCents(fresh.amount) === toCents(Number(row.amount));
      if (!same_amount || toolPreviewHash(fresh.preview) !== row.preview_hash) return CHANGED;
      // Los datos que agrega este canal no están en esa huella: se compara lo que la persona leyó.
      const shown = await channel.summary(fresh);
      if (shown !== row.summary) return CHANGED;
    } catch (error) {
      // Después del resumen le pusieron, por ejemplo, un descuento a la orden.
      if (error instanceof NotApprovable) {
        return { status: 'changed', text: `No se aplicó nada. ${channel.plain(error.message)}` };
      }
      if (!(error instanceof VendixHttpException)) throw error;
      if (error.errorCode === 'AI_AGENT_004') {
        throw new NotAllowed('Ya no tienes permiso para ese cambio. No se aplicó nada.');
      }
      return { status: 'changed', text: `No se aplicó nada: ${channel.plain(error.message)}` };
    }

    const confirmationToken = await this.confirmations.issue(row.action, args, user_id);
    progress.started = true;
    let result: Awaited<ReturnType<AIToolRegistry['executeToolResult']>>;
    try {
      result = await this.tools.executeToolResult(row.action, args, {
        confirmationToken,
        expectedPreviewHash: row.preview_hash,
        ...channel.execution,
      });
    } catch (error) {
      // Solo sale por aquí lo que se frenó antes de tocar nada.
      if (error instanceof VendixHttpException && error.errorCode === 'AI_AGENT_005') return CHANGED;
      throw error;
    }
    const output = JSON.stringify(result.data) ?? '';
    const data = (result.data ?? {}) as {
      summary?: unknown;
      resumen?: unknown;
      error?: unknown;
      quedo?: { numero?: unknown; total?: unknown };
      orden_creada?: { numero?: unknown };
    } & Withheld;
    if (result.status === 'ok' && result.effect_status === 'applied') {
      // El cambio ya quedó: que falle esta lectura no lo vuelve dudoso.
      const [order, withheld] = await Promise.all([
        this.savedOrder(row.action, args, data),
        this.withheld(args, data),
      ]).catch((): [null, string] => [null, '']);
      const said = [order, data.summary, data.resumen].find((text): text is string => typeof text === 'string' && !!text.trim());
      const summary = withUnconfirmedNotice(output, said ? `${said.trim()}${withheld}` : null, MAX_CHANGE_RESULT);
      await channel.onApplied({ args, output, summary });
      return { status: 'applied', text: `✅ ${summary ? channel.plain(summary) : 'Listo, el cambio quedó aplicado.'}` };
    }
    const detail = typeof data.error === 'string' ? ` ${channel.plain(data.error)}` : '';
    if (result.effect_status === 'not_applied' && (await this.approvedWithoutReceiving(row.action, args))) {
      return { status: 'unknown', text: `La compra quedó aprobada, pero la mercancía no se recibió.${detail}` };
    }
    return result.effect_status === 'not_applied'
      ? { status: 'failed', text: `No se aplicó nada.${detail}` }
      : {
          status: 'unknown',
          text: `No pude confirmar si quedó. Revísalo en Vendix antes de pedirlo otra vez.${detail}`,
        };
  }

  /** El número y el total que quedaron: sin ellos no se sabe qué orden cobrar después. */
  private async savedOrder(
    action: string,
    args: Record<string, unknown>,
    { quedo, orden_creada }: { quedo?: { numero?: unknown; total?: unknown }; orden_creada?: { numero?: unknown } },
  ): Promise<string | null> {
    if (action === 'convert_quotation_to_order') return this.convertedOrder(Number(args.quotation_id));
    if (action !== 'create_order' && action !== 'manage_order_items') return null;
    const number = quedo?.numero ?? orden_creada?.numero;
    if (!number) return null;
    const total = typeof quedo?.total === 'number' ? ` Total: ${(await this.money())(quedo.total)}.` : '';
    return `${action === 'create_order' ? 'Creé' : 'Cambié'} la orden ${number}.${total}`;
  }

  private async convertedOrder(quotation_id: number): Promise<string | null> {
    const quotation = await this.store_prisma.quotations.findFirst({
      where: { id: quotation_id },
      select: { grand_total: true, converted_order_id: true },
    });
    if (!quotation?.converted_order_id) return null;
    const order = await this.store_prisma.orders.findFirst({
      where: { id: quotation.converted_order_id },
      select: { order_number: true, grand_total: true },
    });
    if (!order) return null;
    const money = await this.money();
    const [quoted, total] = [Number(quotation.grand_total), Number(order.grand_total)];
    const differs = toCents(quoted) === toCents(total) ? '' : ` ⚠ La cotización decía ${money(quoted)}.`;
    return `Convertí la cotización en la orden ${order.order_number}. Total: ${money(total)}.${differs}`;
  }

  /** Lo que se descontó de un pago a un proveedor, según quedó guardado. */
  private async withheld(args: Record<string, unknown>, { withholding_amount, resultado }: Withheld): Promise<string> {
    const withheld = Number(withholding_amount ?? resultado?.withholding_amount ?? 0);
    if (!(withheld > 0)) return '';
    return ` ${withheldNote(Number(args.amount), withheld, await this.money())}.`;
  }

  /**
   * «Aprobar y recibir» son dos pasos: si falla el segundo, el primero ya quedó.
   * El resumen exigía un borrador, así que «aprobada» viene de este intento.
   */
  private async approvedWithoutReceiving(action: string, args: Record<string, unknown>): Promise<boolean> {
    if (action !== 'approve_receive_purchase_order' || args.action !== 'approve_and_receive') return false;
    const order = await this.store_prisma.purchase_orders.findFirst({
      where: { id: Number(args.purchase_order_id) },
      select: { status: true },
    });
    return order?.status === 'approved';
  }
}
