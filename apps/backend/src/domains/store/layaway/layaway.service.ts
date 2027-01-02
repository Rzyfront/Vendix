import { assertSaleNatureLines } from '../products/services/product-usage-nature.util';
import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { MovementsService } from '../cash-registers/movements/movements.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { tracksNonCashPayments } from '../cash-registers/movements/cash-movement-policy.util';
import { WalletService } from '../wallet/wallet.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { payment_method_state_enum, Prisma } from '@prisma/client';
import { resolveTierSnapshotsForItems } from '../products/services/tier-snapshot.util';
import { resolvePackSize } from '../products/services/packaging.util';
import {
  resolveLineTotal,
  resolvePriceUnitScale,
} from '../products/services/price-unit.util';
import {
  CreateLayawayDto,
  LayawayQueryDto,
  MakeLayawayPaymentDto,
  ModifyInstallmentsDto,
  CancelLayawayDto,
  LayawayRefundMethod,
} from './dto';

/** source_type of the drawer row / wallet credit of a cancelled layaway refund. */
export const LAYAWAY_CANCEL_REFUND_SOURCE = 'layaway_cancel_refund';

/**
 * Amounts of a cancellation (reversal of the 2805 advance): what the customer
 * paid splits into the refund and the retained fee. Invariant for a balanced
 * entry: refund + fee == total_paid. Default: full refund, no fee.
 */
function resolveCancelAmounts(paidAmount: unknown, dto: CancelLayawayDto) {
  const total_paid = Number(paidAmount || 0);
  const cancellation_fee = Math.min(Number(dto.cancellation_fee ?? 0), total_paid);
  const refund_amount =
    dto.refund_amount != null
      ? Math.min(Number(dto.refund_amount), total_paid - cancellation_fee)
      : total_paid - cancellation_fee;
  return { total_paid, cancellation_fee, refund_amount };
}

/** QUI-893 P1-1 — states a layaway plan never leaves (no cancel, no complete). */
const TERMINAL_LAYAWAY_STATES = ['completed', 'cancelled'] as const;
const isTerminalLayawayState = (state: string | null | undefined): boolean =>
  (TERMINAL_LAYAWAY_STATES as readonly string[]).includes(state ?? '');

type LayawayEvent = [name: string, payload: Record<string, unknown>];

/** Se confirman o se descuentan en su propio flujo: aquí nadie recibe ese dinero. */
const METHODS_NOT_RECEIVED_HERE: readonly string[] = [
  'wallet',
  'wompi',
  'addi',
  'cash_on_delivery',
];

const PLAN_INCLUDE = {
  layaway_items: true,
  layaway_installments: { orderBy: { installment_number: 'asc' } },
  layaway_payments: { orderBy: { created_at: 'desc' } },
  customer: {
    select: { id: true, first_name: true, last_name: true, email: true },
  },
} satisfies Prisma.layaway_plansInclude;

/** Un envío de la pantalla: su reintento trae la misma clave y los mismos datos. */
interface LayawayAttempt {
  store_id: number;
  idempotency_key: string;
  body_hash: string;
}

const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

/** A plan that comes from the previous system, already begun (importer, u6-10). */
export interface OpeningLayaway {
  store_id: number;
  customer_id: number;
  total_amount: Prisma.Decimal;
  /** Paid before Vendix: it goes in the plan, never as a payment. */
  paid_amount: Prisma.Decimal;
  items: readonly {
    product_id: number;
    product_variant_id: number | null;
    product_name: string;
    variant_name: string | null;
    sku: string | null;
    quantity: number;
    unit_price: Prisma.Decimal;
    subtotal: Prisma.Decimal;
  }[];
  /** What is still owed. A partly paid one, for what is left of it. */
  installments: readonly { amount: Prisma.Decimal; due_date: Date }[];
  /** Día de la tienda, `AAAA-MM-DD`: vencida es la de un día anterior. */
  today: string;
  started_at: Date;
  currency: string | null;
  notes: string;
  internal_notes: string;
  created_by_user_id: number | null;
}

/** What the undo of an opening plan needs to know of it. */
export interface OpeningLayawayState {
  id: number;
  plan_number: string;
  customer_id: number;
  state: string;
  /** What it owed the customer when it came in. */
  opening_paid: Prisma.Decimal;
  /** Something was paid in Vendix. */
  has_payments: boolean;
}

@Injectable()
export class LayawayService {
  constructor(
    private prisma: StorePrismaService,
    private stockLevelManager: StockLevelManager,
    private eventEmitter: EventEmitter2,
    private movementsService: MovementsService,
    private sessionsService: SessionsService,
    private walletService: WalletService,
  ) {}

  /**
   * B04: el efectivo de la cuota inicial y de los abonos entra al cajón del
   * usuario que lo recibe, dentro de la tx del pago. QUI-1498: sin un medio de
   * pago de la tienda no se recibe dinero. Devuelve el tipo del método, que
   * decide si el asiento va a Caja o a Bancos.
   */
  private async recordCashIn(
    tx: Prisma.TransactionClient,
    input: {
      store_id: number;
      user_id: number | null | undefined;
      store_payment_method_id: number | null | undefined;
      amount: Prisma.Decimal;
      layaway_payment_id: number;
      plan_number: string;
      notes: string;
    },
  ): Promise<string> {
    const method = input.store_payment_method_id
      ? await tx.store_payment_methods.findFirst({
          where: {
            id: input.store_payment_method_id,
            store_id: input.store_id,
          },
          select: {
            state: true,
            system_payment_method: { select: { type: true } },
          },
        })
      : null;
    if (!method) {
      throw new VendixHttpException(ErrorCodes.LAY_PAYMENT_METHOD_REQUIRED_001);
    }
    const type = method.system_payment_method.type;
    if (
      method.state !== payment_method_state_enum.enabled ||
      METHODS_NOT_RECEIVED_HERE.includes(type)
    ) {
      throw new VendixHttpException(
        ErrorCodes.LAY_PAYMENT_METHOD_NOT_ALLOWED_001,
      );
    }
    if (input.user_id) {
      await this.movementsService.recordModuleCashMovement(tx, {
        store_id: input.store_id,
        user_id: input.user_id,
        direction: 'in',
        amount: input.amount.toNumber(),
        payment_method: type,
        source_type: 'layaway_payment',
        source_id: input.layaway_payment_id,
        reference: `${input.notes} ${input.plan_number}`,
      });
    }
    return type;
  }

  /**
   * Avisa después de guardar: quien escucha registra asientos y mensajes por su
   * cuenta, y un pago que se deshizo no puede dejar un asiento.
   */
  private emitAll(events: LayawayEvent[]): void {
    for (const [name, payload] of events) this.eventEmitter.emit(name, payload);
  }

  /**
   * Abonar, cancelar, completar, cambiar cuotas y deshacer su cargue van uno tras otro: cada uno lee
   * el saldo que dejó el anterior. La tx no filtra por tienda; se filtra aquí.
   */
  private async lockPlan(
    tx: Prisma.TransactionClient,
    plan_id: number,
  ): Promise<void> {
    const store_id = RequestContextService.getContext()?.store_id ?? null;
    const locked = await tx.$queryRaw<
      { id: number }[]
    >`SELECT id FROM layaway_plans WHERE id = ${plan_id} AND store_id = ${store_id} FOR UPDATE`;
    if (!locked.length) {
      throw new VendixHttpException(ErrorCodes.LAY_FIND_001);
    }
  }

  // ===== REINTENTOS =====

  private attemptOf(
    operation: string,
    request_key: string | undefined,
    store_id: number | undefined,
    body: unknown,
  ): LayawayAttempt | null {
    const key = request_key?.trim();
    if (!key || !store_id) return null;
    return {
      store_id,
      // Prefijo propio: la tabla es la misma del checkout de la tienda en línea.
      idempotency_key: `layaway:${sha256(`${operation}:${key}`)}`,
      body_hash: sha256(JSON.stringify(body)),
    };
  }

  /** Lo que ya guardó este mismo envío; `null` si todavía no se ha guardado. */
  private async savedByAttempt(
    attempt: LayawayAttempt | null,
  ): Promise<number | null> {
    if (!attempt) return null;
    const { store_id, idempotency_key, body_hash } = attempt;
    const row = await this.prisma.checkout_idempotency_keys.findUnique({
      where: { store_id_idempotency_key: { store_id, idempotency_key } },
      select: { response: true },
    });
    if (!row) return null;
    const saved = row.response as { id: number; body_hash: string };
    if (saved.body_hash !== body_hash) {
      throw new VendixHttpException(ErrorCodes.LAY_REQUEST_CHANGED_001);
    }
    return saved.id;
  }

  /**
   * Guarda una sola vez por envío. La clave se aparta en la misma transacción:
   * si algo falla se libera, y un envío simultáneo espera y recibe lo guardado.
   */
  private async saveOnce<T extends { id: number }>(
    attempt: LayawayAttempt | null,
    save: (tx: any) => Promise<T>,
    read: (id: number) => Promise<T | null>,
  ): Promise<T | null> {
    if (!attempt) return this.prisma.$transaction(save);
    const { store_id, idempotency_key, body_hash } = attempt;
    try {
      return await this.prisma.$transaction(async (tx: any) => {
        const claim = await tx.checkout_idempotency_keys.create({
          data: {
            store_id,
            idempotency_key,
            status: 'completed',
            expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
          },
        });
        const saved = await save(tx);
        await tx.checkout_idempotency_keys.update({
          where: { id: claim.id },
          data: { response: { id: saved.id, body_hash } },
        });
        return saved;
      });
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'P2002') throw error;
      const id = await this.savedByAttempt(attempt);
      if (id === null) throw error;
      return read(id);
    }
  }

  private readPlan(id: number) {
    return this.prisma.layaway_plans.findFirst({
      where: { id },
      include: PLAN_INCLUDE,
    });
  }

  private readPayment(id: number) {
    return this.prisma.layaway_payments.findFirst({ where: { id } });
  }

  private async nextPlanNumber(
    tx: Prisma.TransactionClient,
    store_id: number,
  ): Promise<string> {
    const last_plan = await tx.layaway_plans.findFirst({
      where: { store_id },
      orderBy: { id: 'desc' },
      select: { plan_number: true },
    });
    const next_number = last_plan
      ? parseInt(last_plan.plan_number.replace('LAY-', '')) + 1
      : 1;
    return `LAY-${String(next_number).padStart(5, '0')}`;
  }

  // ===== CREATE =====

  /** `request_key`: la misma en cada reintento del mismo envío (`Idempotency-Key`). */
  async create(dto: CreateLayawayDto, request_key?: string) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;

    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // Antes de cualquier regla: lo ya guardado se devuelve aunque la caja cerrara.
    const attempt = this.attemptOf('create', request_key, store_id, dto);
    const saved_id = await this.savedByAttempt(attempt);
    if (saved_id !== null) return this.readPlan(saved_id);

    // Un separado es una venta: Insumo / Uso interno no entran.
    await assertSaleNatureLines(this.prisma, dto.items);

    // QUI-893 — la cuota inicial es un cobro: gate único de caja antes de la tx.
    if (Number(dto.down_payment_amount ?? 0) > 0) {
      if (!dto.down_payment_method_id) {
        throw new VendixHttpException(
          ErrorCodes.LAY_PAYMENT_METHOD_REQUIRED_001,
        );
      }
      await this.sessionsService.assertSessionForSales(
        context?.user_id ?? undefined,
      );
    }

    const events: LayawayEvent[] = [];
    const created = await this.saveOnce(attempt, async (tx: any) => {
      // 1. Generar plan_number
      const plan_number = await this.nextPlanNumber(tx, store_id);

      /**
       * QUI-648 — el plan separé cobra con la MISMA aritmética que la venta.
       *
       * Antes reconstruía el total como `unit_price × quantity − descuento +
       * impuesto`, una fórmula que no conoce ni la escala de precio ni las
       * presentaciones. Sobre un cable publicado por metro y medido en
       * milímetros eso cobraba el precio del metro por cada milímetro: mil
       * veces de más, sin que nada lo frenara.
       *
       * Las dos correcciones son las mismas que en orders y en el cobro POS:
       *  - `price_unit_quantity` (escala): el precio publicado cubre N
       *    unidades de stock, así que el multiplicador es `quantity / N`. Sale
       *    del catálogo dentro de la transacción — nunca del cliente.
       *  - presentación aplicada: ahí `unit_price` ya es el precio del paquete
       *    y `quantity` cuenta paquetes, así que la escala NO aplica y el
       *    stock a reservar sale de la cascada de empaque
       *    (`stock_units_consumed`), no de `quantity`.
       *
       * El criterio de exclusión es la PRESENTACIÓN (`packSize > 1`), no "la
       * línea trae tarifa". Una tarifa de cliente (Mayorista) cambia el precio
       * pero lo sigue expresando por unidad de PRECIO, así que la escala sí
       * aplica: excluirla dejaba el plan en $9.000.000 por 2 metros de un cable
       * a $4.500 el metro (plan 36 en dev), y como las cuotas se validan contra
       * ese total, el comerciante recibía un plan de nueve millones.
       *
       * Con escala 1 y sin tarifa —todo lo que existe hoy— la fórmula colapsa
       * a la histórica y ningún plan cambia de total.
       */
      const tierSnapshots = await resolveTierSnapshotsForItems(
        tx,
        dto.items,
        context,
      );

      /** Una línea vendida por presentación: `unit_price` ya es el paquete. */
      const esPresentacion = (index: number): boolean =>
        resolvePackSize(
          tierSnapshots[index]?.units_per_package,
          tierSnapshots[index]?.override_units_per_package,
        ) > 1;

      // La escala solo interesa en las líneas SIN presentación. `tx` sale del
      // baseClient (sin la extensión de scoping), así que el filtro de tienda
      // va explícito: la escala es del catálogo de ESTA tienda.
      const scaledProductIds = Array.from(
        new Set(
          dto.items
            .map((item, index) =>
              esPresentacion(index) ? null : item.product_id,
            )
            .filter((id): id is number => typeof id === 'number'),
        ),
      );
      const scaleByProductId = new Map<number, number>();
      if (scaledProductIds.length > 0) {
        const rows = await tx.products.findMany({
          where: { id: { in: scaledProductIds }, store_id },
          select: { id: true, price_unit_quantity: true },
        });
        for (const row of rows) {
          const scale = resolvePriceUnitScale(row.price_unit_quantity);
          if (scale > 1) scaleByProductId.set(Number(row.id), scale);
        }
      }

      // 2. Calcular totales desde items
      let total_amount = new Prisma.Decimal(0);
      const items_data = dto.items.map((item, index) => {
        const tierSnap = tierSnapshots[index];
        const discount = new Prisma.Decimal(item.discount_amount || 0);
        const tax = new Prisma.Decimal(item.tax_amount || 0);
        const price_unit_quantity = esPresentacion(index)
          ? 1
          : (scaleByProductId.get(Number(item.product_id)) ?? 1);
        const line_total = resolveLineTotal(
          Number(item.unit_price),
          Number(item.quantity),
          price_unit_quantity,
        );
        const subtotal = new Prisma.Decimal(line_total)
          .minus(discount)
          .plus(tax);
        total_amount = total_amount.plus(subtotal);
        return {
          ...item,
          discount_amount: discount,
          tax_amount: tax,
          subtotal,
          price_unit_quantity,
          // Unidades REALES de stock que reserva la línea. `null` = sin
          // empaque, la cantidad ya está en unidades de stock.
          stock_units_consumed: tierSnap?.stock_units_consumed ?? null,
        };
      });

      const down_payment = new Prisma.Decimal(dto.down_payment_amount || 0);
      const remaining_after_down = total_amount.minus(down_payment);

      // 3. Validar que suma de cuotas + down_payment = total_amount
      const installments_sum = dto.installments.reduce(
        (sum, inst) => sum.plus(new Prisma.Decimal(inst.amount)),
        new Prisma.Decimal(0),
      );

      if (!installments_sum.equals(remaining_after_down)) {
        throw new VendixHttpException(ErrorCodes.LAY_INSTALLMENT_001);
      }

      // 4. Crear plan
      const plan = await tx.layaway_plans.create({
        data: {
          store_id,
          customer_id: dto.customer_id,
          plan_number,
          state: 'active',
          total_amount,
          down_payment_amount: down_payment,
          paid_amount: down_payment,
          remaining_amount: remaining_after_down,
          currency: dto.currency || null,
          num_installments: dto.installments.length,
          notes: dto.notes || null,
          internal_notes: dto.internal_notes || null,
          started_at: new Date(),
          created_by_user_id: context?.user_id || null,
        },
      });

      // 5. Crear items
      for (const item of items_data) {
        await tx.layaway_items.create({
          data: {
            layaway_plan_id: plan.id,
            product_id: item.product_id,
            product_variant_id: item.product_variant_id || null,
            product_name: item.product_name,
            variant_name: item.variant_name || null,
            sku: item.sku || null,
            quantity: item.quantity,
            unit_price: item.unit_price,
            discount_amount: item.discount_amount,
            tax_amount: item.tax_amount,
            subtotal: item.subtotal,
            location_id: item.location_id || null,
          },
        });
      }

      // 6. Crear installments
      for (let i = 0; i < dto.installments.length; i++) {
        await tx.layaway_installments.create({
          data: {
            layaway_plan_id: plan.id,
            installment_number: i + 1,
            amount: dto.installments[i].amount,
            due_date: new Date(dto.installments[i].due_date),
            state: 'pending',
          },
        });
      }

      // 7. Reservar stock para cada item (expires_at: null = no expira)
      for (const item of items_data) {
        const location_id =
          item.location_id ||
          (await this.stockLevelManager.getDefaultLocationForProduct(
            item.product_id,
            item.product_variant_id,
            tx,
          ));

        await this.stockLevelManager.reserveStock(
          item.product_id,
          item.product_variant_id,
          location_id,
          item.quantity,
          'layaway',
          plan.id,
          context?.user_id,
          true,
          tx,
          null, // expires_at: null = no expira
          false, // skip_reservation
          // Presentación aplicada: `quantity` cuenta paquetes, así que las
          // unidades a descontar son las del empaque. `null` deja la cantidad
          // tal cual, que es el comportamiento histórico.
          item.stock_units_consumed ?? undefined,
        );
      }

      // 8. Si hay down_payment, crear registro de pago
      if (down_payment.greaterThan(0)) {
        const down_row = await tx.layaway_payments.create({
          data: {
            layaway_plan_id: plan.id,
            amount: down_payment,
            currency: dto.currency || null,
            store_payment_method_id: dto.down_payment_method_id || null,
            state: 'succeeded',
            paid_at: new Date(),
            received_by_user_id: context?.user_id || null,
            notes: 'Cuota inicial (down payment)',
          },
        });
        const payment_method = await this.recordCashIn(tx, {
          store_id,
          user_id: context?.user_id,
          store_payment_method_id: dto.down_payment_method_id,
          amount: down_payment,
          layaway_payment_id: down_row.id,
          plan_number,
          notes: 'Cuota inicial separado',
        });
        // QUI-1498 — mismo asiento que un abono, con evento propio: crear el
        // separado ya tiene su aviso y no debe salir además el de «abono recibido».
        events.push([
          'layaway.down_payment_received',
          {
            store_id,
            organization_id: context?.organization_id,
            plan_id: plan.id,
            plan_number,
            payment_id: down_row.id,
            amount: down_payment.toNumber(),
            customer_id: dto.customer_id,
            payment_method,
          },
        ]);
      }

      // 9. Avisar al terminar la transacción
      events.push([
        'layaway.created',
        {
          store_id,
          organization_id: context?.organization_id,
          plan_id: plan.id,
          plan_number,
          customer_id: dto.customer_id,
          total_amount: total_amount.toNumber(),
        },
      ]);

      // 10. Retornar plan completo
      return tx.layaway_plans.findUnique({
        where: { id: plan.id },
        include: PLAN_INCLUDE,
      });
    }, (id) => this.readPlan(id));
    this.emitAll(events);
    return created;
  }

  // ===== OPENING (importador) =====

  /**
   * Plan que ya venía andando en el sistema anterior. Reserva como cualquier
   * plan, pero lo abonado entra como saldo de apertura: sin abono, sin caja,
   * sin medio de pago y sin eventos, así que nadie recibe un aviso. El
   * asiento lo publica quien lo carga, en esta misma transacción.
   */
  async createOpening(
    tx: Prisma.TransactionClient,
    input: OpeningLayaway,
  ): Promise<{ id: number; plan_number: string }> {
    const { store_id, total_amount, paid_amount } = input;
    const remaining = total_amount.minus(paid_amount);
    if (paid_amount.isNegative() || remaining.isNegative()) {
      throw new VendixHttpException(ErrorCodes.LAY_PAYMENT_001);
    }
    const owed = input.installments.reduce(
      (sum, i) => sum.plus(i.amount),
      new Prisma.Decimal(0),
    );
    if (!owed.equals(remaining)) {
      throw new VendixHttpException(ErrorCodes.LAY_INSTALLMENT_001);
    }

    const plan_number = await this.nextPlanNumber(tx, store_id);
    // Las vencidas entran vencidas y el plan en su estado final: el barrido de
    // cada hora no tiene nada que marcar, y por eso tampoco nada que avisar.
    // La que vence hoy todavía se puede pagar a tiempo.
    const states = input.installments.map((i) =>
      i.due_date.toISOString().slice(0, 10) < input.today
        ? ('overdue' as const)
        : ('pending' as const),
    );
    const plan = await tx.layaway_plans.create({
      data: {
        store_id,
        customer_id: input.customer_id,
        plan_number,
        state:
          states.length > 0 && states.every((s) => s === 'overdue')
            ? 'overdue'
            : 'active',
        total_amount,
        down_payment_amount: paid_amount,
        paid_amount,
        remaining_amount: remaining,
        currency: input.currency,
        num_installments: input.installments.length,
        notes: input.notes,
        internal_notes: input.internal_notes,
        started_at: input.started_at,
        created_by_user_id: input.created_by_user_id,
      },
    });
    await tx.layaway_installments.createMany({
      data: input.installments.map((installment, index) => ({
        layaway_plan_id: plan.id,
        installment_number: index + 1,
        amount: installment.amount,
        due_date: installment.due_date,
        state: states[index],
      })),
    });
    for (const item of input.items) {
      const gross = item.unit_price.times(item.quantity);
      const variant_id = item.product_variant_id ?? undefined;
      await tx.layaway_items.create({
        data: {
          ...item,
          layaway_plan_id: plan.id,
          discount_amount: gross.greaterThan(item.subtotal)
            ? gross.minus(item.subtotal)
            : 0,
        },
      });
      const location_id =
        await this.stockLevelManager.getDefaultLocationForProduct(
          item.product_id,
          variant_id,
          tx,
        );
      await this.stockLevelManager.reserveStock(
        item.product_id,
        variant_id,
        location_id,
        item.quantity,
        'layaway',
        plan.id,
        input.created_by_user_id ?? undefined,
        true,
        tx,
        null, // no expira
      );
    }
    return { id: plan.id, plan_number };
  }

  /** Planes de apertura tal como están; `lock`: ningún abono entra mientras se deshacen. */
  async openingStates(
    tx: Prisma.TransactionClient,
    store_id: number,
    ids: readonly number[],
    { lock = false } = {},
  ): Promise<Map<number, OpeningLayawayState>> {
    if (ids.length === 0) return new Map();
    if (lock) {
      await tx.$queryRaw`SELECT "id" FROM "layaway_plans" WHERE "id" = ANY(${[...ids]}::int[]) AND "store_id" = ${store_id} ORDER BY "id" FOR UPDATE`;
    }
    const plans = await tx.layaway_plans.findMany({
      where: { id: { in: [...ids] }, store_id },
      select: {
        id: true,
        plan_number: true,
        customer_id: true,
        state: true,
        paid_amount: true,
        down_payment_amount: true,
        _count: { select: { layaway_payments: true } },
      },
    });
    return new Map(
      plans.map((plan) => [
        plan.id,
        {
          id: plan.id,
          plan_number: plan.plan_number,
          customer_id: plan.customer_id,
          state: plan.state,
          opening_paid: plan.down_payment_amount,
          has_payments:
            plan._count.layaway_payments > 0 ||
            !plan.paid_amount.equals(plan.down_payment_amount),
        },
      ]),
    );
  }

  /**
   * Deshace un plan de apertura al que no le ha pasado nada (quien llama lo
   * tiene bloqueado con {@link openingStates}). No es `cancel`: no devuelve
   * plata, no toca la billetera y no avisa, porque Vendix nunca la recibió.
   */
  async revertOpening(
    tx: Prisma.TransactionClient,
    store_id: number,
    plan_id: number,
    reason: string,
  ): Promise<void> {
    const now = new Date();
    const { count } = await tx.layaway_plans.updateMany({
      where: {
        id: plan_id,
        store_id,
        state: { notIn: [...TERMINAL_LAYAWAY_STATES] },
      },
      data: {
        state: 'cancelled',
        cancelled_at: now,
        cancellation_reason: reason,
        updated_at: now,
      },
    });
    if (count !== 1) throw new VendixHttpException(ErrorCodes.LAY_STATE_001);
    await tx.layaway_installments.updateMany({
      where: {
        layaway_plan_id: plan_id,
        state: { in: ['pending', 'overdue'] },
      },
      data: { state: 'cancelled', updated_at: now },
    });
    await this.stockLevelManager.releaseReservationsByReference(
      'layaway',
      plan_id,
      'cancelled',
      tx,
    );
  }

  // ===== FIND ALL =====

  async findAll(query: LayawayQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      state,
      customer_id,
    } = query;
    const skip = (page - 1) * limit;
    const where: any = {};

    if (search) {
      where.OR = [
        { plan_number: { contains: search, mode: 'insensitive' } },
        { customer: { first_name: { contains: search, mode: 'insensitive' } } },
        { customer: { last_name: { contains: search, mode: 'insensitive' } } },
      ];
    }

    if (state) {
      where.state = state;
    }

    if (customer_id) {
      where.customer_id = customer_id;
    }

    const [data, total] = await Promise.all([
      this.prisma.layaway_plans.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: {
          customer: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              email: true,
            },
          },
          layaway_installments: {
            where: { state: 'pending' },
            orderBy: { due_date: 'asc' },
            take: 1,
          },
        },
      }),
      this.prisma.layaway_plans.count({ where }),
    ]);

    return {
      data,
      meta: { total, page, limit, total_pages: Math.ceil(total / limit) },
    };
  }

  // ===== FIND ONE =====

  async findOne(id: number) {
    const plan = await this.prisma.layaway_plans.findUnique({
      where: { id },
      include: {
        customer: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            email: true,
            phone: true,
          },
        },
        created_by: { select: { id: true, first_name: true, last_name: true } },
        layaway_items: {
          include: {
            products: { select: { id: true, name: true, sku: true } },
            product_variants: { select: { id: true, name: true, sku: true } },
            inventory_locations: {
              select: { id: true, name: true, code: true },
            },
          },
        },
        layaway_installments: { orderBy: { installment_number: 'asc' } },
        layaway_payments: {
          orderBy: { created_at: 'desc' },
          include: {
            store_payment_methods: {
              select: { id: true, display_name: true },
            },
            received_by: {
              select: { id: true, first_name: true, last_name: true },
            },
          },
        },
      },
    });

    if (!plan) {
      throw new VendixHttpException(ErrorCodes.LAY_FIND_001);
    }

    return plan;
  }

  // ===== STATS =====

  async getStats() {
    const [active, completed, overdue, total_receivable] = await Promise.all([
      this.prisma.layaway_plans.count({ where: { state: 'active' } }),
      this.prisma.layaway_plans.count({ where: { state: 'completed' } }),
      this.prisma.layaway_plans.count({ where: { state: 'overdue' } }),
      this.prisma.layaway_plans.aggregate({
        where: { state: { in: ['active', 'overdue'] } },
        _sum: { remaining_amount: true },
      }),
    ]);

    return {
      active,
      completed,
      overdue,
      total_receivable: total_receivable._sum.remaining_amount || 0,
    };
  }

  // ===== MAKE PAYMENT =====

  /** `request_key`: ver `create`. */
  async makePayment(
    plan_id: number,
    dto: MakeLayawayPaymentDto,
    request_key?: string,
  ) {
    const context = RequestContextService.getContext();

    const attempt = this.attemptOf(
      `payment:${plan_id}`,
      request_key,
      context?.store_id,
      dto,
    );
    const saved_id = await this.savedByAttempt(attempt);
    if (saved_id !== null) return this.readPayment(saved_id);

    if (!dto.store_payment_method_id) {
      throw new VendixHttpException(ErrorCodes.LAY_PAYMENT_METHOD_REQUIRED_001);
    }

    // QUI-893 — gate único de caja antes de la tx (cualquier método).
    await this.sessionsService.assertSessionForSales(
      context?.user_id ?? undefined,
    );

    const events: LayawayEvent[] = [];
    const received = await this.saveOnce(attempt, async (tx: any) => {
      // QUI-1498 — dos abonos a la vez van uno tras otro: el segundo lee la
      // cuota ya pagada y el saldo nuevo, y se rechaza en vez de duplicarse.
      await this.lockPlan(tx, plan_id);

      // 1. Obtener plan
      const plan = await tx.layaway_plans.findUnique({
        where: { id: plan_id },
        include: {
          layaway_installments: { orderBy: { installment_number: 'asc' } },
        },
      });

      if (!plan) {
        throw new VendixHttpException(ErrorCodes.LAY_FIND_001);
      }

      // 2. Validar estado
      if (!['active', 'overdue'].includes(plan.state)) {
        throw new VendixHttpException(ErrorCodes.LAY_STATE_001);
      }

      // 3. Validar monto
      const amount = new Prisma.Decimal(dto.amount);
      if (amount.greaterThan(plan.remaining_amount)) {
        throw new VendixHttpException(ErrorCodes.LAY_PAYMENT_001);
      }

      // 4. Determinar cuota a aplicar
      let target_installment:
        | (typeof plan.layaway_installments)[number]
        | undefined = undefined;
      if (dto.installment_id) {
        target_installment = plan.layaway_installments.find(
          (i) => i.id === dto.installment_id,
        );
        // Una cuota de otro plan (o inexistente) se ignoraba en silencio: el
        // `find` devolvía undefined, el pago se guardaba con
        // `layaway_installment_id: null` y el endpoint respondía 200. La plata
        // entraba al plan sin quedar imputada a ninguna cuota.
        if (!target_installment) {
          throw new VendixHttpException(
            ErrorCodes.LAY_INSTALLMENT_003,
            undefined,
            { installment_id: dto.installment_id, plan_id },
          );
        }
        if (target_installment.state === 'paid') {
          throw new VendixHttpException(ErrorCodes.LAY_INSTALLMENT_002);
        }
      } else {
        // Aplicar a la próxima cuota pendiente
        target_installment = plan.layaway_installments.find(
          (i) => i.state === 'pending' || i.state === 'overdue',
        );
      }

      // 5. Crear pago
      const payment = await tx.layaway_payments.create({
        data: {
          layaway_plan_id: plan_id,
          layaway_installment_id: target_installment?.id || null,
          amount,
          currency: plan.currency,
          store_payment_method_id: dto.store_payment_method_id,
          transaction_id: dto.transaction_id || null,
          state: 'succeeded',
          paid_at: new Date(),
          notes: dto.notes || null,
          received_by_user_id: context?.user_id || null,
        },
      });
      const payment_method = await this.recordCashIn(tx, {
        store_id: plan.store_id,
        user_id: context?.user_id,
        store_payment_method_id: dto.store_payment_method_id,
        amount,
        layaway_payment_id: payment.id,
        plan_number: plan.plan_number,
        notes: 'Abono separado',
      });

      // 6. Marcar cuota como pagada si aplica.
      // Se compara el ACUMULADO imputado a la cuota, no el pago suelto. Con la
      // comparación contra `amount` a secas, dos abonos de 2.250 sobre una
      // cuota de 4.500 la dejaban en `pending` con la plata ya cobrada, y el
      // cliente figuraba en mora de una cuota que había pagado completa; solo
      // el barrido de cierre del plan la corregía.
      if (target_installment) {
        const imputado = await tx.layaway_payments.aggregate({
          where: {
            layaway_installment_id: target_installment.id,
            state: 'succeeded',
          },
          _sum: { amount: true },
        });
        // El pago recién creado ya cuenta: se agrega dentro de la transacción.
        const acumulado = new Prisma.Decimal(imputado._sum.amount ?? 0);

        if (acumulado.greaterThanOrEqualTo(target_installment.amount)) {
          await tx.layaway_installments.update({
            where: { id: target_installment.id },
            data: { state: 'paid', paid_at: new Date(), updated_at: new Date() },
          });
        }
      }

      // 7. Actualizar plan
      const new_paid = new Prisma.Decimal(plan.paid_amount).plus(amount);
      const new_remaining = new Prisma.Decimal(plan.remaining_amount).minus(
        amount,
      );
      const is_completed = new_remaining.lessThanOrEqualTo(0);

      await tx.layaway_plans.update({
        where: { id: plan_id },
        data: {
          paid_amount: new_paid,
          remaining_amount: new_remaining.greaterThan(0)
            ? new_remaining
            : new Prisma.Decimal(0),
          ...(is_completed && {
            state: 'completed',
            completed_at: new Date(),
          }),
          updated_at: new Date(),
        },
      });

      // 8. Avisar al terminar la transacción
      events.push([
        'layaway.payment_received',
        {
          store_id: plan.store_id,
          organization_id: context?.organization_id,
          plan_id: plan.id,
          plan_number: plan.plan_number,
          payment_id: payment.id,
          amount: amount.toNumber(),
          customer_id: plan.customer_id,
          payment_method,
        },
      ]);

      if (is_completed) {
        // Entrega de los productos: baja stock con movimiento y cierra reserva.
        await this.consumeReservedStock(plan, tx);

        // Marcar todas las cuotas pendientes como pagadas
        await tx.layaway_installments.updateMany({
          where: {
            layaway_plan_id: plan_id,
            state: { in: ['pending', 'overdue'] },
          },
          data: { state: 'paid', paid_at: new Date(), updated_at: new Date() },
        });

        events.push([
          'layaway.completed',
          {
            store_id: plan.store_id,
            organization_id: context?.organization_id,
            plan_id: plan.id,
            plan_number: plan.plan_number,
            customer_id: plan.customer_id,
            total_amount: plan.total_amount,
          },
        ]);
      }

      return payment;
    }, (id) => this.readPayment(id));
    this.emitAll(events);
    return received;
  }

  /**
   * Entrega física del separado: baja el stock DEJANDO RASTRO.
   *
   * Antes se llamaba `releaseReservationsByReference(..., 'consumed')` a secas,
   * que baja `quantity_on_hand` escribiendo directo en `stock_levels`: la
   * mercancía salía de la bodega sin una sola fila en movimientos, así que
   * Movimientos, la valorización y el costo de venta nunca veían la entrega.
   *
   * El patrón correcto es el de `order-stock-commit`: primero `updateStock` por
   * línea reservada (ahí nace el movimiento y se consume la capa de costo) y
   * después se cierra la reserva con `decrementOnHand: false` para no descontar
   * dos veces.
   */
  private async consumeReservedStock(
    plan: { id: number; plan_number?: string | null },
    tx: any,
  ): Promise<void> {
    // Las reservas son la única fuente de qué salió y de qué ubicación salió.
    const reservations = await tx.stock_reservations.findMany({
      where: {
        reserved_for_type: 'layaway',
        reserved_for_id: plan.id,
        status: 'active',
      },
    });

    const userIdRaw = RequestContextService.getUserId();
    const userId = userIdRaw ? Number(userIdRaw) : undefined;

    for (const reservation of reservations) {
      if (!reservation.quantity || reservation.quantity <= 0) continue;

      await this.stockLevelManager.updateStock(
        {
          product_id: reservation.product_id,
          variant_id: reservation.product_variant_id ?? undefined,
          location_id: reservation.location_id,
          quantity_change: -reservation.quantity,
          movement_type: 'sale',
          reason: `Entrega de plan de separado ${plan.plan_number ?? `#${plan.id}`}`,
          source_module: 'layaway',
          user_id: userId,
          create_movement: true,
          // La disponibilidad ya se reclamó al reservar; volver a validarla acá
          // rechazaría la entrega justamente porque está reservada.
          validate_availability: false,
        },
        tx,
      );
    }

    await this.stockLevelManager.releaseReservationsByReference(
      'layaway',
      plan.id,
      'consumed',
      tx,
      { decrementOnHand: false },
    );
  }

  // ===== MODIFY INSTALLMENTS =====

  async modifyInstallments(plan_id: number, dto: ModifyInstallmentsDto) {
    return this.prisma.$transaction(async (tx: any) => {
      await this.lockPlan(tx, plan_id);
      const plan = await tx.layaway_plans.findUnique({
        where: { id: plan_id },
        include: {
          layaway_installments: { orderBy: { installment_number: 'asc' } },
        },
      });

      if (!plan) {
        throw new VendixHttpException(ErrorCodes.LAY_FIND_001);
      }

      if (plan.state !== 'active' && plan.state !== 'overdue') {
        throw new VendixHttpException(ErrorCodes.LAY_STATE_001);
      }

      // Validar que suma de nuevas cuotas = remaining_amount
      const new_sum = dto.installments.reduce(
        (sum, inst) => sum.plus(new Prisma.Decimal(inst.amount)),
        new Prisma.Decimal(0),
      );

      if (!new_sum.equals(new Prisma.Decimal(plan.remaining_amount))) {
        throw new VendixHttpException(ErrorCodes.LAY_INSTALLMENT_001);
      }

      // Eliminar cuotas pendientes/overdue actuales
      await tx.layaway_installments.deleteMany({
        where: {
          layaway_plan_id: plan_id,
          state: { in: ['pending', 'overdue'] },
        },
      });

      // Calcular el próximo número de cuota
      const paid_installments = plan.layaway_installments.filter(
        (i) => i.state === 'paid',
      );
      const next_number = paid_installments.length + 1;

      // Crear nuevas cuotas
      for (let i = 0; i < dto.installments.length; i++) {
        await tx.layaway_installments.create({
          data: {
            layaway_plan_id: plan_id,
            installment_number: next_number + i,
            amount: dto.installments[i].amount,
            due_date: new Date(dto.installments[i].due_date),
            state: 'pending',
          },
        });
      }

      // Actualizar num_installments
      await tx.layaway_plans.update({
        where: { id: plan_id },
        data: {
          num_installments: paid_installments.length + dto.installments.length,
          updated_at: new Date(),
        },
      });

      return this.findOne(plan_id);
    });
  }

  // ===== CANCEL =====

  async cancel(plan_id: number, dto: CancelLayawayDto) {
    const context = RequestContextService.getContext();
    const user_id = context?.user_id ?? undefined;

    // QUI-893 B2 — the refund leaves through a method the cashier picks, and a
    // method that books to the canceller's drawer needs it open: all checked
    // before the tx, so the cashier gets a clear message and nothing is opened.
    const current = await this.prisma.layaway_plans.findUnique({
      where: { id: plan_id },
      select: { paid_amount: true, state: true, store_id: true },
    });
    if (!current) {
      throw new VendixHttpException(ErrorCodes.LAY_FIND_001);
    }
    // QUI-893 P1-1 — a plan that already finished never refunds again.
    if (isTerminalLayawayState(current.state)) {
      throw new VendixHttpException(ErrorCodes.LAY_STATE_001);
    }
    if (resolveCancelAmounts(current.paid_amount, dto).refund_amount > 0) {
      if (!dto.refund_method) {
        throw new VendixHttpException(ErrorCodes.LAY_REFUND_METHOD_REQUIRED_001);
      }
      if (dto.refund_method === 'cash') {
        await this.sessionsService.assertSessionForSales(user_id);
      } else if (
        dto.refund_method !== 'wallet' &&
        user_id &&
        (await this.refundBooksNonCashToDrawer(current.store_id))
      ) {
        // QUI-893 P2-1 — transfer/card leave a `refund` row in the drawer when
        // the store tracks non-cash payments; without this the cancel failed
        // inside the transaction.
        await this.sessionsService.assertSessionForSales(user_id);
      }
    }

    const events: LayawayEvent[] = [];
    const cancelled = await this.prisma.$transaction(async (tx: any) => {
      // Un abono que está entrando termina primero, y su dinero también se devuelve.
      await this.lockPlan(tx, plan_id);
      const plan = await tx.layaway_plans.findUnique({
        where: { id: plan_id },
      });

      if (!plan) {
        throw new VendixHttpException(ErrorCodes.LAY_FIND_001);
      }

      if (isTerminalLayawayState(plan.state)) {
        throw new VendixHttpException(ErrorCodes.LAY_STATE_001);
      }

      // Amounts from the plan read inside the tx (a payment may have landed
      // since the pre-check): the money that leaves is what was really paid.
      const { total_paid, cancellation_fee, refund_amount } =
        resolveCancelAmounts(plan.paid_amount, dto);
      const refund_method: LayawayRefundMethod | undefined =
        refund_amount > 0 ? dto.refund_method : undefined;
      if (refund_amount > 0 && !refund_method) {
        throw new VendixHttpException(ErrorCodes.LAY_REFUND_METHOD_REQUIRED_001);
      }

      // 1. Marcar plan como cancelado. QUI-893 P1-1 — conditional transition:
      // of two concurrent cancels only one moves the row; the other waits on
      // its lock, matches nothing and rolls back before any refund or event.
      const transition = await tx.layaway_plans.updateMany({
        where: {
          id: plan_id,
          state: { notIn: [...TERMINAL_LAYAWAY_STATES] },
        },
        data: {
          state: 'cancelled',
          cancelled_at: new Date(),
          cancellation_reason: dto.cancellation_reason,
          updated_at: new Date(),
        },
      });
      if (transition.count !== 1) {
        throw new VendixHttpException(ErrorCodes.LAY_STATE_001);
      }

      // 2. Cancelar cuotas pendientes
      await tx.layaway_installments.updateMany({
        where: {
          layaway_plan_id: plan_id,
          state: { in: ['pending', 'overdue'] },
        },
        data: { state: 'cancelled', updated_at: new Date() },
      });

      // 3. Liberar reservas de stock
      await this.stockLevelManager.releaseReservationsByReference(
        'layaway',
        plan_id,
        'cancelled',
        tx,
      );

      // 4. QUI-893 B2 — the refund actually leaves, in this same tx.
      if (refund_amount > 0 && refund_method) {
        await this.recordCancelRefund(tx, {
          plan,
          amount: refund_amount,
          method: refund_method,
          user_id,
        });
      }

      // 5. Avisar al terminar la transacción (asiento: DR 2805 / CR según el método real)
      events.push(['layaway.cancelled', {
        store_id: plan.store_id,
        organization_id: context?.organization_id,
        plan_id: plan.id,
        plan_number: plan.plan_number,
        customer_id: plan.customer_id,
        paid_amount: plan.paid_amount,
        total_paid,
        refund_amount,
        cancellation_fee,
        refund_method,
        cancellation_reason: dto.cancellation_reason,
        user_id: context?.user_id,
      }]);

      return tx.layaway_plans.findUnique({
        where: { id: plan_id },
        include: {
          customer: { select: { id: true, first_name: true, last_name: true } },
        },
      });
    }, { timeout: 20_000, maxWait: 5_000 });
    this.emitAll(events);
    return cancelled;
  }

  /**
   * QUI-893 P2-1 — whether a transfer/card refund books an informative row to
   * the canceller's drawer: same conditions `recordModuleCashMovement` applies
   * (cash register on and `track_non_cash_payments` not off).
   */
  private async refundBooksNonCashToDrawer(store_id: number): Promise<boolean> {
    const row = await this.prisma.store_settings.findUnique({
      where: { store_id },
      select: { settings: true },
    });
    const enabled = (
      row?.settings as {
        pos?: { cash_register?: { enabled?: boolean } };
      } | null
    )?.pos?.cash_register?.enabled;
    return !!enabled && tracksNonCashPayments(row?.settings);
  }

  /**
   * QUI-893 B2 — where a cancelled layaway's refund goes:
   *  - cash: `cash_out` in the canceller's open session (the helper throws
   *    CASH_SESSION_REQUIRED_001 if it closed after the pre-check).
   *  - bank_transfer / card: informative `refund` row, only when the store
   *    tracks non-cash payments (`track_non_cash_payments`).
   *  - wallet: credit to the customer's wallet balance.
   * With the cash register off the helper writes nothing (no behavior change).
   */
  private async recordCancelRefund(
    tx: Prisma.TransactionClient,
    input: {
      plan: { id: number; store_id: number; customer_id: number; plan_number: string };
      amount: number;
      method: LayawayRefundMethod;
      user_id: number | undefined;
    },
  ) {
    const reference = `Devolución separé ${input.plan.plan_number}`;
    if (input.method === 'wallet') {
      await this.walletService.creditInTransaction(
        tx,
        input.plan.customer_id,
        input.amount,
        {
          reference_type: LAYAWAY_CANCEL_REFUND_SOURCE,
          reference_id: input.plan.id,
          description: reference,
          created_by: input.user_id,
        },
      );
      return;
    }
    // Without an actor there is no drawer to book to; cash already failed the
    // pre-check gate when the register is on.
    if (!input.user_id) return;
    await this.movementsService.recordModuleCashMovement(tx, {
      store_id: input.plan.store_id,
      user_id: input.user_id,
      direction: 'out',
      amount: input.amount,
      payment_method: input.method,
      source_type: LAYAWAY_CANCEL_REFUND_SOURCE,
      source_id: input.plan.id,
      reference,
      include_non_cash: true,
    });
  }

  // ===== COMPLETE (manual) =====

  async complete(plan_id: number) {
    const events: LayawayEvent[] = [];
    const completed = await this.prisma.$transaction(async (tx: any) => {
      await this.lockPlan(tx, plan_id);
      const plan = await tx.layaway_plans.findUnique({
        where: { id: plan_id },
      });

      if (!plan) {
        throw new VendixHttpException(ErrorCodes.LAY_FIND_001);
      }

      if (plan.state === 'completed' || plan.state === 'cancelled') {
        throw new VendixHttpException(ErrorCodes.LAY_STATE_001);
      }

      const remaining = new Prisma.Decimal(plan.remaining_amount);
      if (remaining.greaterThan(0)) {
        throw new VendixHttpException(ErrorCodes.LAY_PAYMENT_001);
      }

      await tx.layaway_plans.update({
        where: { id: plan_id },
        data: {
          state: 'completed',
          completed_at: new Date(),
          updated_at: new Date(),
        },
      });

      // Marcar cuotas pendientes como pagadas
      await tx.layaway_installments.updateMany({
        where: {
          layaway_plan_id: plan_id,
          state: { in: ['pending', 'overdue'] },
        },
        data: { state: 'paid', paid_at: new Date(), updated_at: new Date() },
      });

      // Entrega de los productos: baja stock con movimiento y cierra reserva.
      await this.consumeReservedStock(plan, tx);

      events.push(['layaway.completed', {
        store_id: plan.store_id,
        plan_id: plan.id,
        plan_number: plan.plan_number,
        customer_id: plan.customer_id,
        total_amount: plan.total_amount,
      }]);

      return tx.layaway_plans.findUnique({
        where: { id: plan_id },
        include: {
          customer: { select: { id: true, first_name: true, last_name: true } },
        },
      });
    });
    this.emitAll(events);
    return completed;
  }
}
