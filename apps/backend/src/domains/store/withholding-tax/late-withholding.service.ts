import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, late_withholding_status_enum } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { AuditService } from '@common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { ErrorCodes } from '@common/errors/error-codes';
import { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import {
  fiscalIssueDate,
  resolveStoreTimezoneOrDefault,
} from '@common/utils/store-timezone.util';
import {
  SufferedOperationItem,
  WithholdingFlowService,
} from './withholding-flow.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';

/**
 * R9 · DT-76 — retención tardía en compras. Decisión del dueño (textual):
 * «Automática solo si la compra todavía tiene saldo por pagar. Si ya se pagó,
 * decide el contador: descontarla del próximo pago, asumirla como gasto o
 * marcar “no aplica”.»
 *
 * Una fila `late_withholdings` por compra nace cuando la retención practicada
 * no se pudo calcular al causarla (hoy: faltaba la UVT del año al aceptar el
 * documento soporte). Después:
 *  - `pending`: el siguiente pago de ESA compra la descuenta sola
 *    ({@link applyOnPaymentInTx}); si aún falta la UVT, sigue pendiente.
 *  - compra ya pagada: el contador elige ({@link resolve}):
 *      `defer`          → `deferred`: el próximo pago al mismo proveedor la descuenta.
 *      `absorb`         → `absorbed`: la empresa la asume (gasto vs. pasivo DIAN).
 *      `not_applicable` → `not_applicable`: con nota obligatoria; no se reintenta.
 *
 * Idempotencia: `withholding_calculations` es única por (compra, concepto); la
 * fila tardía pasa a un estado terminal en la misma transacción que escribe el
 * cálculo, así que aplicar dos veces no duplica nada.
 */
export type LateWithholdingAction = 'defer' | 'absorb' | 'not_applicable';

export const LATE_WITHHOLDING_REASON_UVT_MISSING = 'uvt_missing';

/** Lo que el pago de una compra debe descontar de caja. */
export interface LatePaymentDeduction {
  withholding_amount: number;
  lines: WithholdingLine[];
  late_withholding_ids: number[];
  /** Pendientes que, ya con la UVT, resultaron sin retención (se auditan). */
  auto_not_applicable_ids?: number[];
}

export const AUTO_NOT_APPLICABLE_NOTE =
  'Calculada con la UVT del año: la compra no genera retención.';

const EMPTY_DEDUCTION: LatePaymentDeduction = {
  withholding_amount: 0,
  lines: [],
  late_withholding_ids: [],
};

/** Lo que ve el usuario de una retención tardía (sin ids técnicos en pantalla). */
export interface LateWithholdingView {
  id: number;
  /** Tienda de la compra (QUI-1142: la organización las lista por tienda). */
  store_id: number | null;
  purchase_order_id: number;
  purchase_order_number: string | null;
  supplier_name: string | null;
  year: number;
  base_amount: number;
  reason: string;
  status: late_withholding_status_enum;
  /** Monto con la UVT vigente; `null` mientras falte la UVT del año. */
  estimated_amount: number | null;
  purchase_balance: number;
  actions_available: LateWithholdingAction[];
  withholding_amount: number | null;
  resolution_note: string | null;
  resolved_at: Date | null;
  created_at: Date;
}

const round2 = (value: number): number =>
  Math.round((value + Number.EPSILON) * 100) / 100;

type LateRow = {
  id: number;
  organization_id: number;
  store_id: number | null;
  accounting_entity_id: number | null;
  purchase_order_id: number;
  supplier_id: number;
  invoice_id?: number | null;
  year: number;
  base_amount: Prisma.Decimal | number;
  iva_amount: Prisma.Decimal | number;
  status: late_withholding_status_enum;
};

@Injectable()
export class LateWithholdingService {
  private readonly logger = new Logger(LateWithholdingService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly withholdingFlow: WithholdingFlowService,
    private readonly auditService: AuditService,
    private readonly eventEmitter: EventEmitter2,
    // Opcional solo para las specs que construyen con `new`: sin lector se
    // asume ORGANIZATION (comportamiento previo). En la app siempre se inyecta.
    private readonly fiscalScope?: FiscalScopeService,
  ) {}

  /** True cuando el error es «falta la UVT del año». */
  static isUvtMissing(error: unknown): boolean {
    return (
      error instanceof VendixHttpException &&
      error.errorCode === ErrorCodes.WHT_UVT_NOT_FOUND.code
    );
  }

  /**
   * Deja la retención de una compra como pendiente. Una por compra: si ya
   * existe no se toca (la decisión del contador o un cobro previo prevalecen).
   */
  async registerPending(params: {
    organization_id: number;
    store_id?: number | null;
    accounting_entity_id?: number | null;
    purchase_order_id: number;
    supplier_id: number;
    invoice_id?: number | null;
    year: number;
    base_amount: number;
    iva_amount?: number;
    reason?: string;
  }): Promise<void> {
    // Una por compra en la organización (`@@unique([purchase_order_id])`): se
    // busca sin el filtro de tienda para que, si la aceptación corre en el
    // contexto de otra tienda, no intente crearla otra vez (QUI-1142).
    const existing = await LateWithholdingService.organizationWide(() =>
      this.prisma.late_withholdings.findFirst({
        where: {
          organization_id: params.organization_id,
          purchase_order_id: params.purchase_order_id,
        },
        select: { id: true },
      }),
    );
    if (existing) return;

    await this.prisma.late_withholdings.create({
      data: {
        organization_id: params.organization_id,
        store_id: params.store_id ?? null,
        accounting_entity_id: params.accounting_entity_id ?? null,
        purchase_order_id: params.purchase_order_id,
        supplier_id: params.supplier_id,
        invoice_id: params.invoice_id ?? null,
        year: params.year,
        base_amount: new Prisma.Decimal(round2(params.base_amount)),
        iva_amount: new Prisma.Decimal(round2(params.iva_amount ?? 0)),
        reason: params.reason ?? LATE_WITHHOLDING_REASON_UVT_MISSING,
        status: 'pending',
      },
    });
  }

  /**
   * QUI-1382 — una nota de ajuste aceptada sobre el documento que dejó la
   * retención sin calcular. Si sigue abierta, baja su base (o la cierra si la
   * nota devuelve toda la compra) y no hay nada que devolver: `null`. Si un
   * pago ya la descontó, la devuelve para que la nota la reverse. Las que el
   * contador ya resolvió no se tocan. `tx` es un cliente sin alcance.
   */
  async adjustForSupportNote(
    tx: Prisma.TransactionClient,
    note: {
      organization_id: number;
      related_invoice_id: number;
      invoice_number: string | null;
      subtotal_amount: Prisma.Decimal | number | string;
      tax_amount: Prisma.Decimal | number | string;
    },
  ): Promise<{
    purchase_order_id: number;
    subtotal_amount: Prisma.Decimal;
    tax_amount: Prisma.Decimal;
  } | null> {
    // Bloqueada: un pago simultáneo la descuenta antes o después, no a medias.
    const [late] = await tx.$queryRaw<
      Array<{
        id: number;
        purchase_order_id: number;
        base_amount: Prisma.Decimal;
        iva_amount: Prisma.Decimal;
        status: string;
      }>
    >`
      SELECT id, purchase_order_id, base_amount, iva_amount, status::text AS status
      FROM late_withholdings
      WHERE organization_id = ${note.organization_id}
        AND invoice_id = ${note.related_invoice_id}
      FOR UPDATE`;
    if (!late) return null;
    if (late.status === 'applied') {
      return {
        purchase_order_id: late.purchase_order_id,
        subtotal_amount: late.base_amount,
        tax_amount: late.iva_amount,
      };
    }
    if (late.status !== 'pending' && late.status !== 'deferred') return null;

    const left = (
      amount: Prisma.Decimal,
      returned: Prisma.Decimal | number | string,
    ) =>
      Prisma.Decimal.max(0, new Prisma.Decimal(amount).minus(returned ?? 0));
    const base_amount = left(late.base_amount, note.subtotal_amount);
    const iva_amount = left(late.iva_amount, note.tax_amount);
    await tx.late_withholdings.update({
      where: { id: late.id },
      data: {
        base_amount,
        iva_amount,
        ...(base_amount.isZero() && iva_amount.isZero()
          ? {
              status: 'not_applicable',
              withholding_amount: new Prisma.Decimal(0),
              resolution_note: `La nota de ajuste ${note.invoice_number ?? ''} devolvió toda la compra.`,
              resolved_at: new Date(),
            }
          : {}),
      },
    });
    return null;
  }

  /**
   * Corre DENTRO de la transacción del pago de una compra, después de crear la
   * fila del pago. Descuenta:
   *  - la retención `pending` de esa compra (el pago existe → aún tenía saldo);
   *  - las `deferred` del mismo proveedor (decisión del contador).
   * Cada una se aplica entera o no se aplica: si el pago no la cubre, o si aún
   * falta la UVT, queda como estaba para el siguiente pago.
   *
   * QUI-1142 (decisión de Rafael: «cada NIT practica sus retenciones»): la
   * búsqueda y el reclamo salen del filtro de tienda, y de qué tiendas se
   * toman las `deferred` lo decide el alcance fiscal de la organización:
   *  - ORGANIZATION (un NIT): de cualquier tienda, como antes del aislamiento.
   *  - STORE (NIT por tienda): solo las de la tienda que paga.
   * La `pending` de la compra que se paga es de esa compra y se toma siempre.
   * El cálculo y la escritura siguen en el contexto del pago.
   */
  async applyOnPaymentInTx(
    tx: Prisma.TransactionClient,
    params: {
      organization_id: number;
      purchase_order_id: number;
      supplier_id: number | null;
      payment_id: number;
      payment_amount: number;
    },
  ): Promise<LatePaymentDeduction> {
    const candidates = await this.paymentCandidates(tx, params);
    if (candidates.length === 0) return EMPTY_DEDUCTION;

    let available = round2(params.payment_amount);
    const deduction: LatePaymentDeduction & { auto_not_applicable_ids: number[] } = {
      withholding_amount: 0,
      lines: [],
      late_withholding_ids: [],
      auto_not_applicable_ids: [],
    };

    for (const late of candidates) {
      const computed = await this.computeLines(late, tx);
      if (computed === null) continue; // aún falta la UVT → sigue igual

      if (computed.amount <= 0) {
        // Con la UVT del año no hay retención (base bajo el mínimo, régimen…).
        if (
          await this.tryClaimInOrganization(tx, late, {
            status: 'not_applicable',
            withholding_amount: new Prisma.Decimal(0),
            resolution_note: AUTO_NOT_APPLICABLE_NOTE,
            resolved_at: new Date(),
          })
        ) {
          deduction.auto_not_applicable_ids.push(late.id);
        }
        continue;
      }

      if (computed.amount > available + 0.005) continue; // el pago no la cubre

      // Cambio de estado CONDICIONADO al leído y ANTES de escribir el cálculo:
      // una diferida se busca por proveedor y cada pago solo bloquea su propia
      // orden, así que dos pagos simultáneos (o un pago y «asumir») pueden
      // leerla a la vez. El segundo espera el bloqueo de la fila, re-evalúa
      // el estado y no la toma: nunca se descuenta dos veces.
      const claimed = await this.tryClaimInOrganization(
        tx,
        late,
        {
          status: 'applied',
          withholding_amount: new Prisma.Decimal(computed.amount),
          applied_payment_id: params.payment_id,
          resolved_at: new Date(),
        },
      );
      if (!claimed) continue;

      await this.withholdingFlow.persistWithholdingLines({
        organization_id: late.organization_id,
        store_id: late.store_id,
        accounting_entity_id: late.accounting_entity_id,
        purchase_order_id: late.purchase_order_id,
        supplier_id: late.supplier_id,
        role: 'practiced',
        counterparty_type: computed.counterparty_type,
        uvt_value_used: computed.uvt_value_used,
        year: late.year,
        lines: computed.lines,
        client: tx,
      });

      available = round2(available - computed.amount);
      deduction.withholding_amount = round2(
        deduction.withholding_amount + computed.amount,
      );
      deduction.lines.push(...computed.lines);
      deduction.late_withholding_ids.push(late.id);
    }

    return deduction;
  }

  /**
   * QUI-1380 — cuánto descontaría {@link applyOnPaymentInTx} de este pago, sin
   * escribir nada: las mismas candidatas, en el mismo orden y con el mismo tope.
   */
  async previewOnPayment(params: {
    organization_id: number;
    purchase_order_id: number;
    supplier_id: number | null;
    payment_amount: number;
  }): Promise<number> {
    let available = round2(params.payment_amount);
    let withheld = 0;
    for (const { amount } of await this.paymentDeductions(params)) {
      if (amount > available + 0.005) continue;
      available = round2(available - amount);
      withheld = round2(withheld + amount);
    }
    return withheld;
  }

  /**
   * QUI-1422 — las retenciones que un pago de esta compra intentaría descontar,
   * en el orden en que lo hace. Cada una entera o nada, según lo que quede del
   * pago. Sin las que no tienen valor (falta la UVT o no hay retención).
   */
  async paymentDeductions(params: {
    organization_id: number;
    purchase_order_id: number;
    supplier_id: number | null;
  }): Promise<Array<{ amount: number; own: boolean }>> {
    const candidates = await this.paymentCandidates(
      this.prisma as unknown as Prisma.TransactionClient,
      params,
    );
    const deductions: Array<{ amount: number; own: boolean }> = [];
    for (const late of candidates) {
      const computed = await this.computeLines(late);
      if (!computed || computed.amount <= 0) continue;
      deductions.push({
        amount: computed.amount,
        own: late.purchase_order_id === params.purchase_order_id,
      });
    }
    return deductions;
  }

  /** Retenciones tardías que un pago puede descontar: ver {@link applyOnPaymentInTx}. */
  private async paymentCandidates(
    tx: Prisma.TransactionClient,
    params: {
      organization_id: number;
      purchase_order_id: number;
      supplier_id: number | null;
    },
  ): Promise<LateRow[]> {
    const deferred_store =
      params.supplier_id != null
        ? await this.deferredPayingStore(tx, params)
        : null;
    return LateWithholdingService.organizationWide(() =>
      tx.late_withholdings.findMany({
        where: {
          organization_id: params.organization_id,
          OR: [
            {
              purchase_order_id: params.purchase_order_id,
              status: 'pending',
            },
            ...(params.supplier_id != null && deferred_store !== null
              ? [
                  {
                    supplier_id: params.supplier_id,
                    status: 'deferred' as const,
                    ...(deferred_store !== 'organization'
                      ? { store_id: deferred_store }
                      : {}),
                  },
                ]
              : []),
          ],
        },
        orderBy: { id: 'asc' },
      }),
    );
  }

  /** Pendientes visibles (pantalla de la compra y Retenciones). */
  async list(params: {
    purchase_order_id?: number;
    include_resolved?: boolean;
  }): Promise<LateWithholdingView[]> {
    const rows = await this.prisma.late_withholdings.findMany({
      where: {
        ...(params.purchase_order_id != null
          ? { purchase_order_id: params.purchase_order_id }
          : {}),
        ...(params.include_resolved
          ? {}
          : { status: { in: ['pending', 'deferred'] } }),
      },
      include: {
        purchase_order: {
          select: { id: true, order_number: true, total_amount: true },
        },
        supplier: { select: { id: true, name: true } },
      },
      orderBy: { created_at: 'desc' },
    });

    const out: LateWithholdingView[] = [];
    for (const row of rows) {
      let balance: number;
      try {
        balance = await this.purchaseBalance(row.purchase_order_id);
      } catch {
        continue; // compra fuera del alcance de esta tienda
      }
      let estimated_amount: number | null = row.withholding_amount
        ? Number(row.withholding_amount)
        : null;
      if (row.status === 'pending' || row.status === 'deferred') {
        const computed = await this.computeLines(row);
        estimated_amount = computed ? computed.amount : null;
      }
      out.push({
        id: row.id,
        store_id: row.store_id,
        purchase_order_id: row.purchase_order_id,
        purchase_order_number: row.purchase_order?.order_number ?? null,
        supplier_name: row.supplier?.name ?? null,
        year: row.year,
        base_amount: Number(row.base_amount),
        reason: row.reason,
        status: row.status,
        estimated_amount,
        purchase_balance: balance,
        /** Las tres salidas del contador solo cuando la compra ya está pagada. */
        actions_available:
          row.status === 'pending' && balance <= 0.005
            ? (['defer', 'absorb', 'not_applicable'] as LateWithholdingAction[])
            : row.status === 'deferred'
              ? (['absorb', 'not_applicable'] as LateWithholdingAction[])
              : [],
        withholding_amount:
          row.withholding_amount != null ? Number(row.withholding_amount) : null,
        resolution_note: row.resolution_note,
        resolved_at: row.resolved_at,
        created_at: row.created_at,
      });
    }
    return out;
  }

  /** Decisión del contador sobre una retención de una compra ya pagada. */
  async resolve(
    id: number,
    action: LateWithholdingAction,
    note?: string,
  ): Promise<LateWithholdingView> {
    const user_id = RequestContextService.getUserId() ?? null;
    const trimmed = note?.trim() || null;

    const late = await this.prisma.late_withholdings.findFirst({
      where: { id },
      include: {
        supplier: { select: { id: true, name: true, tax_id: true } },
      },
    });
    if (!late) {
      // La consulta con alcance solo trae las de esta tienda (QUI-1142).
      throw new VendixHttpException(
        (await this.isFromAnotherStoreOfOrganization(id))
          ? ErrorCodes.WHT_LATE_OTHER_STORE
          : ErrorCodes.WHT_LATE_NOT_FOUND,
      );
    }
    const allowed =
      late.status === 'pending' ||
      (late.status === 'deferred' && action !== 'defer');
    if (!allowed) {
      throw new VendixHttpException(ErrorCodes.WHT_LATE_ALREADY_RESOLVED);
    }
    // Siempre se lee el saldo: además de la guarda de saldo, confirma que la
    // compra es visible para esta tienda (si no, WHT_LATE_NOT_FOUND), también
    // para las diferidas.
    const balance = await this.purchaseBalance(late.purchase_order_id);
    if (late.status === 'pending' && balance > 0.005) {
      throw new VendixHttpException(ErrorCodes.WHT_LATE_PURCHASE_HAS_BALANCE);
    }
    if (action === 'not_applicable' && !trimmed) {
      throw new VendixHttpException(ErrorCodes.WHT_LATE_NOTE_REQUIRED);
    }

    let absorbed: { amount: number; lines: WithholdingLine[] } | null = null;

    if (action === 'absorb') {
      // Asumirla exige la UVT: sin ella el error WHT_UVT_NOT_FOUND llega tal cual.
      const computed = await this.computeLines(late, undefined, true);
      if (!computed || computed.amount <= 0) {
        throw new VendixHttpException(ErrorCodes.WHT_LATE_NOTHING_TO_WITHHOLD);
      }
      await this.prisma.$transaction(async (tx) => {
        await this.claim(tx, late, {
          status: 'absorbed',
          withholding_amount: new Prisma.Decimal(computed.amount),
          resolution_note: trimmed,
          resolved_by_user_id: user_id,
          resolved_at: new Date(),
        });
        await this.withholdingFlow.persistWithholdingLines({
          organization_id: late.organization_id,
          store_id: late.store_id,
          accounting_entity_id: late.accounting_entity_id,
          purchase_order_id: late.purchase_order_id,
          supplier_id: late.supplier_id,
          role: 'practiced',
          counterparty_type: computed.counterparty_type,
          uvt_value_used: computed.uvt_value_used,
          year: late.year,
          lines: computed.lines,
          client: tx,
        });
      });
      absorbed = { amount: computed.amount, lines: computed.lines };
    } else {
      await this.prisma.$transaction(async (tx) => {
        await this.claim(tx, late, {
          status: action === 'defer' ? 'deferred' : 'not_applicable',
          resolution_note: trimmed,
          resolved_by_user_id: user_id,
          resolved_at: new Date(),
        });
      });
    }

    try {
      await this.auditService.logCustom(
        user_id ?? 0,
        'LATE_WITHHOLDING_RESOLVED',
        'late_withholdings',
        {
          action,
          purchase_order_id: late.purchase_order_id,
          previous_status: late.status,
          note: trimmed,
          amount: absorbed?.amount ?? null,
        },
        late.id,
      );
    } catch (error) {
      this.logger.error(
        `Failed to audit late withholding #${late.id}: ${(error as Error).message}`,
      );
    }

    if (absorbed) {
      this.eventEmitter.emit('withholding.late_absorbed', {
        late_withholding_id: late.id,
        purchase_order_id: late.purchase_order_id,
        organization_id: late.organization_id,
        store_id: late.store_id ?? undefined,
        accounting_entity_id: late.accounting_entity_id ?? undefined,
        amount: absorbed.amount,
        withholding_breakdown: absorbed.lines,
        user_id: user_id ?? undefined,
        supplier: late.supplier
          ? {
              id: late.supplier.id,
              name: late.supplier.name,
              tax_id: late.supplier.tax_id ?? undefined,
            }
          : undefined,
      });
    }

    const [row] = await this.list({
      purchase_order_id: late.purchase_order_id,
      include_resolved: true,
    });
    return row;
  }

  /**
   * QUI-1142 — `true` si la retención existe en la organización de la petición
   * pero la consulta con alcance de tienda no la trajo: es de otra tienda.
   * Lectura sin alcance acotada a propósito: filtra por la organización del
   * contexto y solo pide el `id`, así que nunca devuelve datos de la otra
   * tienda ni revela nada fuera de la organización (ahí sigue el 404).
   */
  private async isFromAnotherStoreOfOrganization(id: number): Promise<boolean> {
    const organization_id = RequestContextService.getOrganizationId();
    if (!organization_id) return false;
    const row = await this.prisma.withoutScope().late_withholdings.findFirst({
      where: { id, organization_id },
      select: { id: true },
    });
    return row != null;
  }

  /**
   * Cambio de estado condicionado al estado leído: dos decisiones simultáneas
   * (o una decisión y un pago) no pueden resolver la misma fila dos veces.
   */
  private async claim(
    tx: Prisma.TransactionClient,
    late: LateRow,
    data: Prisma.late_withholdingsUncheckedUpdateManyInput,
  ): Promise<void> {
    if (!(await this.tryClaim(tx, late, data))) {
      throw new VendixHttpException(ErrorCodes.WHT_LATE_ALREADY_RESOLVED);
    }
  }

  /**
   * `tryClaim` del pago: la candidata pudo venir de otra tienda de la
   * organización (una `deferred` del mismo proveedor), así que el reclamo
   * tampoco lleva el filtro de tienda. Sigue en `tx` y condicionado al estado.
   */
  private tryClaimInOrganization(
    tx: Prisma.TransactionClient,
    late: LateRow,
    data: Prisma.late_withholdingsUncheckedUpdateManyInput,
  ): Promise<boolean> {
    return LateWithholdingService.organizationWide(() =>
      this.tryClaim(tx, late, data),
    );
  }

  /**
   * QUI-1142 — corre `fn` en un contexto hijo de la petición SIN tienda.
   * `late_withholdings` queda filtrada solo por la organización (como antes
   * del aislamiento) y la consulta sigue en el cliente que se le pase: dentro
   * del pago, el mismo `tx`, así que ve lo que la transacción ya escribió.
   * `withoutScope()` no sirve aquí: es otro cliente, fuera de la transacción.
   *
   * Solo para lo que la regla de negocio hace en toda la organización: el
   * descuento de las aplazadas del mismo proveedor y el «una por compra» de
   * {@link registerPending}. La petición nunca cambia: el contexto se clona
   * (`runIsolated`), y al salir de `fn` todo vuelve a la tienda.
   *
   * El `await` va DENTRO del contexto hijo: una consulta de Prisma
   * (`PrismaPromise`) es perezosa y la extensión de alcance lee el contexto
   * cuando se ejecuta (`.then`), no cuando se llama. Devolverla sin esperar
   * la ejecutaría fuera, con el filtro de la tienda (revisión ronda 3, P1-1).
   */
  private static organizationWide<T>(fn: () => PromiseLike<T>): Promise<T> {
    const ctx = RequestContextService.asyncLocalStorage.getStore();
    if (ctx?.store_id == null) return Promise.resolve(fn());
    return RequestContextService.runIsolated(
      {
        ...ctx,
        roles: ctx.roles ? [...ctx.roles] : ctx.roles,
        permissions: ctx.permissions ? [...ctx.permissions] : ctx.permissions,
        store_id: undefined,
      },
      async () => await fn(),
    );
  }

  /**
   * QUI-1142 — de qué tiendas puede descontar aplazadas este pago:
   * `'organization'` con un NIT de organización; con NIT por tienda, el id de
   * la tienda que paga (la del contexto o, desde la organización, la de la
   * bodega de la compra). `null` si con NIT por tienda no se sabe qué tienda paga: no se
   * descuenta ninguna aplazada (la retención sigue «aplazada», no se pierde).
   */
  private async deferredPayingStore(
    tx: Prisma.TransactionClient,
    params: { organization_id: number; purchase_order_id: number },
  ): Promise<number | 'organization' | null> {
    const scope = this.fiscalScope
      ? await this.fiscalScope.getFiscalScope(params.organization_id)
      : 'ORGANIZATION';
    if (scope !== 'STORE') return 'organization';
    const context_store = RequestContextService.getStoreId();
    if (context_store != null) return context_store;
    const purchase = await tx.purchase_orders.findFirst({
      where: { id: params.purchase_order_id },
      select: { location: { select: { store_id: true } } },
    });
    // La compra no tiene tienda propia: la da su bodega. Una bodega central de
    // la organización no tiene tienda (`store_id` null) → no se descuenta.
    return purchase?.location?.store_id ?? null;
  }

  private async tryClaim(
    tx: Prisma.TransactionClient,
    late: LateRow,
    data: Prisma.late_withholdingsUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await tx.late_withholdings.updateMany({
      // También la base: una nota de ajuste pudo bajarla después de leerla.
      where: {
        id: late.id,
        status: late.status,
        base_amount: late.base_amount,
        iva_amount: late.iva_amount,
      },
      data,
    });
    return count === 1;
  }

  /**
   * Auditoría de lo que el pago hizo con las retenciones tardías. Se llama
   * DESPUÉS del commit del pago (la auditoría no participa de la transacción).
   */
  async auditPaymentDeduction(
    deduction: LatePaymentDeduction,
    payment: { purchase_order_id: number; payment_id: number },
  ): Promise<void> {
    const user_id = RequestContextService.getUserId() ?? 0;
    const entries: Array<[number, Record<string, unknown>]> = [
      ...deduction.late_withholding_ids.map(
        (id): [number, Record<string, unknown>] => [
          id,
          { action: 'applied_on_payment', ...payment },
        ],
      ),
      ...(deduction.auto_not_applicable_ids ?? []).map(
        (id): [number, Record<string, unknown>] => [
          id,
          { action: 'auto_not_applicable', note: AUTO_NOT_APPLICABLE_NOTE, ...payment },
        ],
      ),
    ];
    for (const [id, metadata] of entries) {
      try {
        await this.auditService.logCustom(
          user_id,
          'LATE_WITHHOLDING_RESOLVED',
          'late_withholdings',
          metadata,
          id,
        );
      } catch (error) {
        this.logger.error(
          `Failed to audit late withholding #${id}: ${(error as Error).message}`,
        );
      }
    }
  }

  /** Hubo retenciones tardías tocadas por el pago (para auditarlas). */
  static touched(deduction: LatePaymentDeduction | null | undefined): boolean {
    return (
      !!deduction &&
      (deduction.late_withholding_ids.length > 0 ||
        (deduction.auto_not_applicable_ids?.length ?? 0) > 0)
    );
  }

  /** Saldo de la compra: total − pagos registrados (nunca negativo). */
  private async purchaseBalance(purchase_order_id: number): Promise<number> {
    const [po, agg] = await Promise.all([
      this.prisma.purchase_orders.findFirst({
        where: { id: purchase_order_id },
        select: { total_amount: true },
      }),
      this.prisma.purchase_order_payments.aggregate({
        where: { purchase_order_id },
        _sum: { amount: true },
      }),
    ]);
    // Con el alcance de tienda, una compra de otra tienda no se ve: nunca se
    // trata como «ya pagada».
    if (!po) {
      throw new VendixHttpException(ErrorCodes.WHT_LATE_NOT_FOUND);
    }
    return Math.max(
      round2(Number(po.total_amount) - Number(agg._sum.amount ?? 0)),
      0,
    );
  }

  /**
   * Qué se compró y la fecha civil que decide qué versión de la tabla oficial
   * le tocaba (QUI-1208): del documento soporte o, sin él, de la compra. Fecha
   * `null` si no hay ninguna de su año gravable: rige la del cierre de ese año.
   *
   * Se lee en la tienda de la retención: con un solo NIT, el pago de una tienda
   * descuenta aplazadas de otra, y desde la que paga no se ve ese documento.
   */
  private async documentFacts(
    late: LateRow,
    client?: Prisma.TransactionClient,
  ): Promise<{ on_date: string | null; items: SufferedOperationItem[] }> {
    const db = client ?? this.prisma;
    return LateWithholdingService.inStoreOf(late, async () => {
      const timezone = await resolveStoreTimezoneOrDefault(
        db as StorePrismaService,
        late.store_id,
      );
      if (late.invoice_id != null) {
        const invoice = await db.invoices.findFirst({
          where: { id: late.invoice_id, organization_id: late.organization_id },
          select: {
            issue_date: true,
            invoice_items: {
              select: {
                total_amount: true,
                tax_amount: true,
                product: { select: { product_type: true } },
              },
            },
          },
        });
        if (invoice?.issue_date) {
          return {
            on_date: fiscalIssueDate(invoice.issue_date, timezone),
            items: (invoice.invoice_items ?? []).map((item) => ({
              product_type: item.product?.product_type ?? null,
              base: Number(item.total_amount) - Number(item.tax_amount),
              ivaAmount: Number(item.tax_amount),
            })),
          };
        }
      }
      const purchase = await db.purchase_orders.findFirst({
        where: {
          id: late.purchase_order_id,
          organization_id: late.organization_id,
        },
        select: {
          supplier_invoice_date: true,
          order_date: true,
          purchase_order_items: {
            select: {
              quantity_ordered: true,
              unit_cost: true,
              tax_amount: true,
              products: { select: { product_type: true } },
            },
          },
        },
      });
      const items = (purchase?.purchase_order_items ?? []).map((item) => ({
        product_type: item.products?.product_type ?? null,
        base: Number(item.unit_cost ?? 0) * item.quantity_ordered,
        ivaAmount: Number(item.tax_amount ?? 0),
      }));
      const bought_at = purchase?.supplier_invoice_date ?? purchase?.order_date;
      if (!bought_at) return { on_date: null, items };
      const on_date = fiscalIssueDate(bought_at, timezone);
      return {
        on_date: on_date.startsWith(`${late.year}-`) ? on_date : null,
        items,
      };
    });
  }

  /** Corre `fn` en un contexto hijo de la petición, en la tienda de la fila. */
  private static inStoreOf<T>(late: LateRow, fn: () => Promise<T>): Promise<T> {
    const ctx = RequestContextService.asyncLocalStorage.getStore();
    if (!ctx || late.store_id == null || ctx.store_id === late.store_id) {
      return fn();
    }
    return RequestContextService.runIsolated(
      {
        ...ctx,
        roles: ctx.roles ? [...ctx.roles] : ctx.roles,
        permissions: ctx.permissions ? [...ctx.permissions] : ctx.permissions,
        store_id: late.store_id,
      },
      async () => await fn(),
    );
  }

  /**
   * Calcula la retención con la UVT del año de la compra. `null` cuando aún
   * falta la UVT (salvo `rethrow`, que deja pasar ese error al usuario).
   */
  private async computeLines(
    late: LateRow,
    client?: Prisma.TransactionClient,
    rethrow = false,
  ): Promise<{
    amount: number;
    lines: WithholdingLine[];
    uvt_value_used: number;
    counterparty_type: string | null;
  } | null> {
    try {
      const { on_date, items } = await this.documentFacts(late, client);
      const resolution = await this.withholdingFlow.resolvePracticed({
        organization_id: late.organization_id,
        store_id: late.store_id,
        supplier_id: late.supplier_id,
        base: Number(late.base_amount),
        ivaAmount: Number(late.iva_amount),
        items,
        year: late.year,
        ...(on_date ? { on_date } : {}),
        ...(client ? { client } : {}),
      });
      const lines = resolution.lines.filter(
        (line) => typeof line.concept_id === 'number' && line.amount > 0,
      );
      const amount = round2(
        lines.reduce((sum, line) => sum + Number(line.amount), 0),
      );
      return {
        amount,
        lines,
        uvt_value_used: resolution.uvt_value_used,
        counterparty_type: resolution.counterparty_type,
      };
    } catch (error) {
      if (!rethrow && LateWithholdingService.isUvtMissing(error)) return null;
      throw error;
    }
  }
}
