import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { toolErrorMessage } from '../tool-error-guide';
import { pageInfo } from '../tool-page';
import { readBack } from './read-back';
import { SubscriptionAccessService } from '../../../domains/store/subscriptions/services/subscription-access.service';
import { SubscriptionBillingService } from '../../../domains/store/subscriptions/services/subscription-billing.service';
import { SubscriptionPaymentService } from '../../../domains/store/subscriptions/services/subscription-payment.service';
import { SubscriptionStateService } from '../../../domains/store/subscriptions/services/subscription-state.service';
import { SubscriptionProrationService } from '../../../domains/store/subscriptions/services/subscription-proration.service';
import { SubscriptionResolverService } from '../../../domains/store/subscriptions/services/subscription-resolver.service';
import { SubscriptionQueryDto } from '../../../domains/store/subscriptions/dto/subscription-query.dto';
import { PayDueDto } from '../../../domains/store/subscriptions/dto/pay-due.dto';
import { SubscribeDto } from '../../../domains/store/subscriptions/dto/subscribe.dto';
import { CancelDto } from '../../../domains/store/subscriptions/dto/cancel.dto';

export interface SubscriptionToolDeps {
  subscriptionAccessService: SubscriptionAccessService;
  subscriptionBillingService: SubscriptionBillingService;
  subscriptionPaymentService: SubscriptionPaymentService;
  subscriptionStateService: SubscriptionStateService;
  subscriptionProrationService: SubscriptionProrationService;
  subscriptionResolverService: SubscriptionResolverService;
}

// ─────────────────────────────────────────────────────────────────────────────
// Doctrina de lectura F-71.. (misma que `withholding.tools.ts`: los handlers NO
// lanzan, devuelven `{error, next_step}` en español; cero acceso directo a la
// base de datos aquí — toda lectura va al service dueño).
//
// Permisos verificados en código (paso 7, sin inventar):
// - `subscriptions:read` es el `@Permissions` de GET current,
//   GET current/dunning-state y GET current/invoices en
//   `store-subscriptions.controller.ts`.
// - GET current/invoices además exige `@Roles(OWNER, SUPER_ADMIN)`: el handler
//   de F-73 lo replica contra `context.roles` (fail-closed).
// - Reads puros sin gate de suscripción: el gate (`StoreOperationsGuard`) solo
//   cubre writes POST/PATCH/PUT/DELETE.
// ─────────────────────────────────────────────────────────────────────────────

const SUBSCRIPTIONS_READ = 'subscriptions:read';
// Verificados en código (paso 12, sin inventar):
// - `subscriptions:write` es el `@Permissions` de POST retry-payment,
//   subscribe y cancel (`store-subscriptions.controller.ts`) y de POST
//   preview/commit/retry-payment/pay-due (`subscription-checkout.controller.ts`).
// - `@Roles(OWNER, SUPER_ADMIN)`: en cada handler store (`retry-payment`,
//   `subscribe`, `cancel`, invoice detail) y a nivel de clase en el
//   checkout controller (cubre preview F-75 y pay-due F-77).
// - `GET current/access` y `GET usage` (`subscription-access.controller.ts`)
//   NO declaran `@Permissions` ni `@Roles` (solo auth + SkipSubscriptionGate):
//   F-80/F-81 los espejan sin `requiredPermissions`.
const SUBSCRIPTIONS_WRITE = 'subscriptions:write';
const OWNER_ROLES = ['owner', 'super_admin'];

/**
 * Espejo literal de `IRREVERSIBLE_DOMAINS['subscriptions']`
 * (`capability-registry.service.ts`, verificado en el paso 12): se copia y
 * no se importa para no arrastrar el grafo del bridge a esta familia; la
 * spec pinnea la igualdad para que no diverjan en silencio.
 */
const SUBSCRIPTIONS_IRREVERSIBLE_PHRASE =
  'Cambiar el plan modifica lo que el comercio paga por Vendix a partir del próximo periodo.';

function toPositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

/**
 * Valida un DTO ya construido como lo haría el `ValidationPipe` global del
 * HTTP (`whitelist` + `forbidNonWhitelisted`): las tools llaman a los
 * servicios directo, sin pasar por el pipe.
 */
function toValidatedDto<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (!errors.length) return { ok: true, dto };
  const details = errors
    .flatMap((entry) => Object.values(entry.constraints ?? {}))
    .join('; ');
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${details || 'revisa los campos enviados'}.`,
  };
}

/** Respuesta de fallo de un handler de lectura. Nunca se lanza. */
function readToolError(message: string, nextStep?: string): string {
  return JSON.stringify({
    error: message,
    ...(nextStep && { next_step: nextStep }),
  });
}

function requireStoreId(
  context: ToolExecutionContext,
): { ok: true; storeId: number } | { ok: false; response: string } {
  const storeId = toPositiveInt(context.store_id);
  if (!storeId) {
    return {
      ok: false,
      response: readToolError(
        'Sin tienda en contexto: la suscripción se resuelve siempre dentro de una tienda.',
        'Reintenta desde una sesión con tienda seleccionada.',
      ),
    };
  }
  return { ok: true, storeId };
}

/** Los writes devuelven la misma forma `{error, next_step}` que los reads. */
function writeToolError(message: string, nextStep?: string): string {
  return readToolError(message, nextStep);
}

/**
 * Réplica del `@Roles(OWNER, SUPER_ADMIN)` de los endpoints store/checkout.
 * Fail-closed: sin rol owner/super_admin la tool no propone ni ejecuta.
 */
function hasOwnerRole(context: ToolExecutionContext): boolean {
  const roles = context.roles ?? [];
  return roles.some((role) => OWNER_ROLES.includes(role));
}

function ownerRolePreviewError(target: string): ToolPreview {
  return {
    status: 'error',
    target,
    changes: [],
    message:
      'Solo el dueño de la tienda o un superadministrador puede hacer esto. Pídele al dueño de la tienda que lo ejecute.',
  };
}

function ownerRoleHandlerError(): string {
  return writeToolError(
    'Solo el dueño de la tienda o un superadministrador puede hacer esto.',
    'Pídele al dueño de la tienda que lo ejecute.',
  );
}

/** Nivel del banner, espejo de `SubscriptionAccessController.bannerLevel`. */
function bannerLevel(state: string): string {
  switch (state) {
    case 'active':
    case 'trial':
      return 'none';
    case 'grace_soft':
      return 'warning';
    case 'grace_hard':
    case 'suspended':
    case 'blocked':
    case 'cancelled':
    case 'expired':
      return 'danger';
    case 'draft':
    default:
      return 'info';
  }
}

function projectInvoice(invoice: Record<string, any>) {
  const plan = invoice.store_subscription?.plan ?? null;
  return {
    id: invoice.id,
    invoice_number: invoice.invoice_number ?? null,
    state: invoice.state ?? null,
    total: invoice.total ?? null,
    amount_paid: invoice.amount_paid ?? null,
    currency: invoice.currency ?? null,
    issued_at: invoice.issued_at ?? null,
    due_at: invoice.due_at ?? null,
    paid_at: invoice.paid_at ?? null,
    period_start: invoice.period_start ?? null,
    period_end: invoice.period_end ?? null,
    line_items: invoice.line_items ?? null,
    split_breakdown: invoice.split_breakdown ?? null,
    plan: plan
      ? {
          code: plan.code ?? null,
          name: plan.name ?? null,
          billing_cycle: plan.billing_cycle ?? null,
        }
      : null,
  };
}

const PLAN_FIELDS = [
  'id',
  'code',
  'name',
  'billing_cycle',
  'base_price',
  'currency',
  'is_free',
];

function pickFields(row: unknown, fields: string[]) {
  if (!row || typeof row !== 'object') return row;
  return Object.fromEntries(
    Object.entries(row).filter(([key]) => fields.includes(key)),
  );
}

/**
 * La suscripción sin la configuración de los planes. Los metadatos internos y
 * los códigos de canje no salen ni con detalle.
 */
function summarizeSnapshot(snapshot: Record<string, any>, detail: boolean) {
  if (!snapshot?.subscription) return snapshot;
  const { metadata, resolved_features, ...subscription } =
    snapshot.subscription;
  if (detail && resolved_features !== undefined) {
    subscription.resolved_features = resolved_features;
  }
  for (const key of ['plan', 'paid_plan', 'pending_plan']) {
    const plan = subscription[key];
    if (!plan) continue;
    if (detail) {
      const { redemption_code, ...rest } = plan;
      subscription[key] = rest;
    } else {
      subscription[key] = pickFields(plan, PLAN_FIELDS);
    }
  }
  const override = subscription.partner_override;
  if (override) {
    if (detail) {
      if (override.base_plan) {
        const { redemption_code, ...basePlan } = override.base_plan;
        subscription.partner_override = { ...override, base_plan: basePlan };
      }
    } else {
      subscription.partner_override = pickFields(override, [
        'id',
        'custom_code',
        'custom_name',
      ]);
    }
  }
  return { ...snapshot, subscription };
}

export function createSubscriptionTools(
  deps: SubscriptionToolDeps,
): RegisteredTool[] {
  const {
    subscriptionAccessService,
    subscriptionBillingService,
    subscriptionPaymentService,
    subscriptionStateService,
    subscriptionProrationService,
    subscriptionResolverService,
  } = deps;

  /**
   * Cadena habilitante de retry/pay_due (F-76/F-77): resuelve la factura
   * pagable desde el dunning. `which: 'latest'` espeja POST
   * retry-payment (issued_at desc); `'oldest'` espeja POST pay-due (id asc).
   * La usan `preview` y `handler` por igual (re-verificación).
   */
  const resolvePayableInvoice = async (
    storeId: number,
    which: 'latest' | 'oldest',
    invoiceId?: number,
  ): Promise<
    | {
        ok: true;
        invoice: {
          id: number;
          invoice_number: string | null;
          amount_due: number;
        };
        dunning: Record<string, any>;
      }
    | { ok: false; message: string; next_step: string }
  > => {
    let dunning: any;
    try {
      dunning =
        await subscriptionAccessService.getDunningStateForCurrentStore(storeId);
    } catch (error) {
      return {
        ok: false,
        message: `No pude leer la deuda: ${toolErrorMessage(error)}`,
        next_step: 'Consulta la deuda con get_subscription_status (view=debt).',
      };
    }
    const overdue: Array<{
      id: number;
      invoice_number: string | null;
      amount_due: number;
    }> = dunning.invoices_overdue ?? [];
    if (overdue.length === 0) {
      return {
        ok: false,
        message: 'La tienda no tiene facturas pendientes de pago.',
        next_step:
          'Verifica el estado con get_subscription_status; si esperabas deuda, revisa el módulo de suscripción.',
      };
    }
    if (invoiceId) {
      const match = overdue.find((entry) => entry.id === invoiceId);
      if (!match) {
        return {
          ok: false,
          message: `La factura #${invoiceId} no tiene saldo pendiente.`,
          next_step:
            'Elige una factura con saldo desde get_subscription_status (view=debt) u omite invoice_id para pagar la más antigua.',
        };
      }
      return { ok: true, invoice: match, dunning };
    }
    const picked =
      which === 'latest' ? overdue[overdue.length - 1] : overdue[0];
    return { ok: true, invoice: picked, dunning };
  };

  const subscriptionNow = (storeId: number) =>
    readBack(
      async () =>
        (
          await subscriptionAccessService.getCurrentSubscriptionSnapshot(
            storeId,
          )
        ).subscription,
      (sub: any) => ({
        estado: sub.state,
        plan: sub.plan?.code ?? null,
        precio:
          sub.effective_price == null ? null : Number(sub.effective_price),
        fin_periodo: sub.current_period_end ?? null,
        cancelacion_programada: sub.scheduled_cancel_at ?? null,
        renovacion_automatica: sub.auto_renew ?? null,
      }),
      'get_subscription_status',
    );

  const invoiceNow = (storeId: number, invoiceId: number) =>
    readBack(
      () => subscriptionBillingService.getStoreInvoice(storeId, invoiceId),
      (fresh) => ({
        invoice_id: fresh.id,
        numero: fresh.invoice_number ?? null,
        estado: fresh.state,
        total: fresh.total == null ? null : Number(fresh.total),
        pagado: fresh.amount_paid == null ? null : Number(fresh.amount_paid),
      }),
      'get_subscription_invoice',
    );

  return [
    // ─── F-71: get_subscription_status ───────────────────────────────────
    {
      name: 'get_subscription_status',
      version: '1',
      domain: 'subscriptions',
      readOnly: true,
      description:
        'Muestra cómo está la suscripción de la tienda en Vendix: estado, plan, periodo, alertas de renovación y la factura pendiente más antigua. Úsala para «¿qué plan tengo?» o «¿hasta cuándo está pago?»; con view=debt, para «¿cuánto le debo a Vendix?» o «¿cuándo me suspenden?». No la uses para el consumo de IA (get_ai_usage), el historial de facturas (list_subscription_invoices) ni para pagar (pay_subscription_due, retry_subscription_payment). No tiene requisitos. Devuelve la suscripción y las funciones del plan, o found=false si no hay; detail=true agrega la configuración completa de los planes. Con debt devuelve fechas de gracia, suspensión y cancelación, facturas con saldo, total adeudado, funciones que se pierden o se conservan y si el medio de pago falló.',
      parameters: {
        type: 'object',
        properties: {
          detail: {
            type: 'boolean',
            description:
              'Agrega la configuración completa de los planes (por defecto false).',
          },
          view: {
            type: 'string',
            enum: ['status', 'debt'],
            description:
              'status (por defecto): plan y periodo. debt: toda la deuda y qué pasa si no se paga.',
          },
        },
        required: [],
      },
      requiredPermissions: [SUBSCRIPTIONS_READ],
      handler: async (args, context: ToolExecutionContext) => {
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        try {
          const snapshot =
            await subscriptionAccessService.getCurrentSubscriptionSnapshot(
              store.storeId,
            );
          return JSON.stringify(
            summarizeSnapshot(snapshot, args?.detail === true),
          );
        } catch (error) {
          return readToolError(
            `No pude leer la suscripción: ${toolErrorMessage(error)}`,
            'Reintenta en unos segundos; si persiste, revisa el estado en el módulo de suscripción.',
          );
        }
      },
    },

    // ─── F-72: get_dunning_state ─────────────────────────────────────────
    {
      name: 'get_dunning_state',
      version: '1',
      domain: 'subscriptions',
      readOnly: true,
      mergedInto: {
        tool: 'get_subscription_status',
        preset: { view: 'debt' },
        when: (args) => args.view === 'debt',
      },
      description:
        'Muestra la deuda de la suscripción y qué pasa si no se paga. Úsala para «¿cuánto le debo a Vendix?» o «¿cuándo me suspenden?». No la uses para el historial de facturas (list_subscription_invoices) ni para pagar (pay_subscription_due, retry_subscription_payment). No tiene requisitos. Devuelve estado, fechas de gracia, suspensión y cancelación, facturas con saldo, total adeudado, funciones que se pierden o se conservan y si el medio de pago falló.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
      requiredPermissions: [SUBSCRIPTIONS_READ],
      handler: async (_args, context: ToolExecutionContext) => {
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        try {
          const state =
            await subscriptionAccessService.getDunningStateForCurrentStore(
              store.storeId,
            );
          return JSON.stringify(state);
        } catch (error) {
          return readToolError(
            `No pude leer el estado de cobranza (dunning): ${toolErrorMessage(error)}`,
            'Reintenta en unos segundos; si persiste, revisa el estado en el módulo de suscripción.',
          );
        }
      },
    },

    // ─── F-73: list_subscription_invoices ────────────────────────────────
    {
      name: 'list_subscription_invoices',
      version: '1',
      domain: 'subscriptions',
      readOnly: true,
      description:
        'Lista las facturas de la suscripción de Vendix, de la más reciente a la más antigua. Úsala para «muéstrame mis facturas de Vendix». No la uses para las facturas que la tienda emite a sus clientes (list_invoices) ni para ver solo lo que se debe (get_subscription_status). Requiere ser dueño de la tienda o superadministrador y tener una suscripción. Devuelve en data número, estado, total, pagado y fechas, con el total y has_more; detail=true agrega líneas y reparto.',
      parameters: {
        type: 'object',
        properties: {
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Cuántas por página (por defecto 20).',
          },
          detail: {
            type: 'boolean',
            description:
              'Agrega líneas y reparto de cada factura (por defecto false).',
          },
        },
        required: [],
      },
      requiredPermissions: [SUBSCRIPTIONS_READ],
      handler: async (args, context: ToolExecutionContext) => {
        const roles = context.roles ?? [];
        if (!roles.some((role) => OWNER_ROLES.includes(role))) {
          return readToolError(
            'Solo el dueño de la tienda o un superadministrador puede listar las facturas de la suscripción.',
            'Pídele al dueño de la tienda que consulte las facturas.',
          );
        }
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        const validated = toValidatedDto(SubscriptionQueryDto, {
          ...(args.page !== undefined && { page: args.page }),
          ...(args.limit !== undefined && { limit: args.limit }),
        });
        if (!validated.ok) {
          return readToolError(
            validated.message,
            'Revisa la paginación (page, limit).',
          );
        }
        try {
          const result = await subscriptionBillingService.listStoreInvoices(
            store.storeId,
            validated.dto,
          );
          const meta = result.meta;
          const page = pageInfo({
            shown: result.data.length,
            total: meta.total,
            offset: (meta.page - 1) * meta.limit,
            next: `page=${meta.page + 1}`,
          });
          const data =
            args.detail === true
              ? result.data
              : (result.data as Record<string, any>[]).map(
                  ({ line_items, split_breakdown, metadata, ...row }) => row,
                );
          return JSON.stringify({
            summary: `${page.total} factura(s) de la suscripción`,
            data,
            meta,
            ...page,
          });
        } catch (error) {
          return readToolError(
            `No pude listar las facturas: ${toolErrorMessage(error)}`,
            'Verifica que la tienda tenga una suscripción creada.',
          );
        }
      },
    },

    // ─── F-74: get_subscription_invoice ──────────────────────────────────
    {
      name: 'get_subscription_invoice',
      version: '1',
      domain: 'subscriptions',
      readOnly: true,
      description:
        'Muestra el detalle de una factura de la suscripción. Úsala para «¿qué me cobraron en la última factura de Vendix?». No la uses para listar facturas (list_subscription_invoices) ni para facturas a clientes (get_invoice_status). Requiere ser dueño o superadministrador y el id de la factura. Devuelve estado, totales, periodo, líneas, plan y reparto entre Vendix y el aliado.',
      parameters: {
        type: 'object',
        properties: {
          invoice_id: { type: 'number', description: 'ID de la factura.' },
        },
        required: ['invoice_id'],
      },
      requiredPermissions: [SUBSCRIPTIONS_READ],
      handler: async (args, context: ToolExecutionContext) => {
        if (!hasOwnerRole(context)) {
          return readToolError(
            'Solo el dueño de la tienda o un superadministrador puede ver las facturas de la suscripción.',
            'Pídele al dueño de la tienda que consulte la factura.',
          );
        }
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        const invoiceId = toPositiveInt(args.invoice_id);
        if (!invoiceId) {
          return readToolError(
            'invoice_id inválido: debe ser un entero positivo.',
            'Lista las facturas con list_subscription_invoices.',
          );
        }
        try {
          const invoice =
            await subscriptionBillingService.getStoreInvoice(
              store.storeId,
              invoiceId,
            );
          return JSON.stringify(projectInvoice(invoice));
        } catch (error) {
          return readToolError(
            `No pude leer la factura #${invoiceId}: ${toolErrorMessage(error)}`,
            'Verifica el ID con list_subscription_invoices.',
          );
        }
      },
    },

    // ─── F-75: preview_subscription_checkout ─────────────────────────────
    {
      name: 'preview_subscription_checkout',
      version: '1',
      domain: 'subscriptions',
      readOnly: true,
      description:
        'Calcula cuánto costaría cambiar de plan, sin guardar nada. Úsala para «¿cuánto pago si me paso al plan superior?». No la uses para suscribir una tienda sin plan (subscribe_plan) ni para pagar (pay_subscription_due). Requiere ser dueño o superadministrador, una suscripción existente y el id del plan destino. Devuelve lo que se cobra o queda a favor, los días que restan del periodo y la factura que se emitiría.',
      parameters: {
        type: 'object',
        properties: {
          plan_id: {
            type: 'number',
            description: 'ID del plan destino.',
          },
        },
        required: ['plan_id'],
      },
      requiredPermissions: [SUBSCRIPTIONS_READ],
      handler: async (args, context: ToolExecutionContext) => {
        if (!hasOwnerRole(context)) {
          return readToolError(
            'Solo el dueño de la tienda o un superadministrador puede previsualizar cambios de plan.',
            'Pídele al dueño de la tienda que lo consulte.',
          );
        }
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        const planId = toPositiveInt(args.plan_id);
        if (!planId) {
          return readToolError(
            'plan_id inválido: debe ser un entero positivo.',
            'Revisa el catálogo de planes en el módulo de suscripción.',
          );
        }
        try {
          const snapshot =
            await subscriptionAccessService.getCurrentSubscriptionSnapshot(
              store.storeId,
            );
          if (!snapshot.found || !snapshot.subscription) {
            return readToolError(
              'La tienda no tiene suscripción: no hay cambio de plan que previsualizar.',
              'Crea la suscripción con subscribe_plan.',
            );
          }
          const preview =
            await subscriptionProrationService.previewUpgrade(
              snapshot.subscription.id,
              planId,
            );
          return JSON.stringify(preview);
        } catch (error) {
          return readToolError(
            `No pude previsualizar el cambio de plan: ${toolErrorMessage(error)}`,
            'Verifica el plan destino y que la suscripción exista.',
          );
        }
      },
    },

    // ─── F-76: retry_subscription_payment (write) ────────────────────────
    {
      name: 'retry_subscription_payment',
      version: '1',
      domain: 'subscriptions',
      description:
        'Vuelve a cobrar la factura pendiente más reciente de la suscripción con el medio de pago guardado. Úsala para «ya puse saldo en la tarjeta, cóbrame otra vez». No la uses para pagar en el navegador con otro medio (pay_subscription_due) ni para pagos de clientes de la tienda (get_payment_status). Requiere ser dueño o superadministrador y que haya deuda (get_subscription_status). Devuelve el id del pago, la factura y su estado; si no hay medio cobrable, la factura sigue pendiente y la cobranza avanza.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
      requiredPermissions: [SUBSCRIPTIONS_WRITE],
      requiresConfirmation: true,
      preview: async (
        _args,
        context: ToolExecutionContext,
      ): Promise<ToolPreview> => {
        if (!hasOwnerRole(context)) {
          return ownerRolePreviewError('Reintentar cobro de suscripción');
        }
        const store = requireStoreId(context);
        if (!store.ok) {
          return {
            status: 'error',
            target: 'Reintentar cobro de suscripción',
            changes: [],
            message: JSON.parse(store.response).error,
          };
        }
        const gate = await resolvePayableInvoice(store.storeId, 'latest');
        if (!gate.ok) {
          return {
            status: 'error',
            target: 'Reintentar cobro de suscripción',
            changes: [],
            message: `${gate.message} ${gate.next_step}`,
          };
        }
        return {
          status: 'ok',
          target: `Reintentar cobro de ${gate.invoice.invoice_number ?? `factura #${gate.invoice.id}`} · saldo ${gate.invoice.amount_due}`,
          changes: [
            {
              field: 'cobro',
              label: 'Cobro',
              from: 'pendiente',
              to: `charge a la factura #${gate.invoice.id} (medio guardado)`,
            },
          ],
          message:
            'Hay deuda pendiente verificada. El cobro usa el medio guardado; si no hay medio cobrable, la factura sigue pendiente y la cobranza avanza.',
          domain: 'subscriptions',
        };
      },
      handler: async (_args, context: ToolExecutionContext) => {
        if (!hasOwnerRole(context)) return ownerRoleHandlerError();
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        const gate = await resolvePayableInvoice(store.storeId, 'latest');
        if (!gate.ok) {
          return writeToolError(gate.message, gate.next_step);
        }
        try {
          const payment = await subscriptionPaymentService.charge(
            gate.invoice.id,
          );
          return JSON.stringify({
            payment_id: (payment as any).id,
            invoice_id: gate.invoice.id,
            state: (payment as any).state,
            ...(await invoiceNow(store.storeId, gate.invoice.id)),
          });
        } catch (error) {
          return writeToolError(
            `No pude reintentar el cobro de la factura #${gate.invoice.id}: ${toolErrorMessage(error)}`,
            'Revisa el medio de pago y la deuda con get_subscription_status (view=debt).',
          );
        }
      },
    },

    // ─── F-77: pay_subscription_due (write) ──────────────────────────────
    {
      name: 'pay_subscription_due',
      version: '1',
      domain: 'subscriptions',
      description:
        'Prepara el pago en el navegador de lo que se debe de la suscripción. Úsala para «quiero pagar mi factura de Vendix». No la uses para reintentar el cobro con el medio guardado (retry_subscription_payment) ni para cambiar de plan (preview_subscription_checkout solo lo calcula). Requiere ser dueño o superadministrador y una factura con saldo (get_subscription_status); sin invoice_id toma la más antigua. Las facturas en cero se resuelven solas. Devuelve los datos del formulario de pago de Wompi y la factura; el pago lo completa la persona en el navegador.',
      parameters: {
        type: 'object',
        properties: {
          invoice_id: {
            type: 'number',
            description:
              'ID de la factura a pagar (opcional; por defecto la más antigua con saldo).',
          },
          return_url: {
            type: 'string',
            description: 'Dirección a la que vuelve la persona después de pagar (opcional).',
          },
          customer_email: {
            type: 'string',
            description: 'Correo para prellenar el formulario de pago (opcional).',
          },
        },
        required: [],
      },
      requiredPermissions: [SUBSCRIPTIONS_WRITE],
      requiresConfirmation: true,
      irreversible: true,
      preview: async (
        args,
        context: ToolExecutionContext,
      ): Promise<ToolPreview> => {
        if (!hasOwnerRole(context)) {
          return ownerRolePreviewError('Pagar deuda de suscripción');
        }
        const store = requireStoreId(context);
        if (!store.ok) {
          return {
            status: 'error',
            target: 'Pagar deuda de suscripción',
            changes: [],
            message: JSON.parse(store.response).error,
          };
        }
        const validated = toValidatedDto(PayDueDto, {
          ...(args.invoice_id !== undefined && { invoiceId: args.invoice_id }),
          ...(args.return_url !== undefined && {
            returnUrl: args.return_url,
          }),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Pagar deuda de suscripción',
            changes: [],
            message: `${validated.message} Revisa invoice_id y return_url.`,
          };
        }
        const gate = await resolvePayableInvoice(
          store.storeId,
          'oldest',
          validated.dto.invoiceId,
        );
        if (!gate.ok) {
          return {
            status: 'error',
            target: 'Pagar deuda de suscripción',
            changes: [],
            message: `${gate.message} ${gate.next_step}`,
          };
        }
        let prorationNote = '';
        try {
          const snapshot =
            await subscriptionAccessService.getCurrentSubscriptionSnapshot(
              store.storeId,
            );
          const pendingPlanId = (snapshot.subscription as any)
            ?.pending_plan_id;
          if (snapshot.found && pendingPlanId) {
            const proration =
              await subscriptionProrationService.previewUpgrade(
                (snapshot.subscription as any).id,
                pendingPlanId,
              );
            prorationNote = ` Hay un cambio de plan pendiente: prorrata ${proration.proration_amount} (${proration.kind}).`;
          }
        } catch {
          prorationNote = '';
        }
        return {
          status: 'ok',
          target: `Pagar ${gate.invoice.invoice_number ?? `factura #${gate.invoice.id}`} · saldo ${gate.invoice.amount_due}`,
          changes: [
            {
              field: 'pago',
              label: 'Pago',
              from: 'deuda pendiente',
              to: `widget Wompi para la factura #${gate.invoice.id}`,
            },
          ],
          message: `Hay deuda pendiente verificada.${prorationNote} El pago se completa en el navegador con el widget devuelto.`,
          domain: 'subscriptions',
        };
      },
      handler: async (args, context: ToolExecutionContext) => {
        if (!hasOwnerRole(context)) return ownerRoleHandlerError();
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        const validated = toValidatedDto(PayDueDto, {
          ...(args.invoice_id !== undefined && { invoiceId: args.invoice_id }),
          ...(args.return_url !== undefined && {
            returnUrl: args.return_url,
          }),
        });
        if (!validated.ok) {
          return writeToolError(
            validated.message,
            'Revisa invoice_id y return_url.',
          );
        }
        const gate = await resolvePayableInvoice(
          store.storeId,
          'oldest',
          validated.dto.invoiceId,
        );
        if (!gate.ok) {
          return writeToolError(gate.message, gate.next_step);
        }
        try {
          const { widget } =
            await subscriptionPaymentService.prepareWidgetCharge(
              gate.invoice.id,
              {
                customerEmail: args.customer_email,
                redirectUrl: validated.dto.returnUrl,
              },
            );
          const saved = await invoiceNow(store.storeId, gate.invoice.id);
          return JSON.stringify({
            widget,
            invoice: {
              id: gate.invoice.id,
              invoice_number: gate.invoice.invoice_number,
              amount_due: gate.invoice.amount_due,
            },
            next_step:
              'Completa el pago en el navegador con el widget devuelto.',
            ...saved,
            // Aquí no se cobró nada: solo se preparó el formulario.
            ...(!saved.verificado && {
              nota: 'El pago quedó preparado, pero no pude volver a leer la factura. No lo repitas: si ya se pagó, compruébalo con get_subscription_invoice.',
            }),
          });
        } catch (error) {
          return writeToolError(
            `No pude preparar el pago de la factura #${gate.invoice.id}: ${toolErrorMessage(error)}`,
            'Revisa la deuda con get_subscription_status (view=debt).',
          );
        }
      },
    },

    // ─── F-78: subscribe_plan (write, confirmación fuerte) ───────────────
    {
      name: 'subscribe_plan',
      version: '1',
      domain: 'subscriptions',
      description:
        'Suscribe a un plan una tienda que todavía no tiene ninguno, con su precio final. Úsala para «actívame el plan básico». No la uses para cambiar de plan (se hace en la pantalla de Suscripción) ni para cancelar (cancel_subscription). Requiere ser dueño o superadministrador, que no exista suscripción (get_subscription_status) y un plan a la venta. Cambia lo que el comercio paga por Vendix y lo activa en el periodo. Devuelve estado, plan, precio y periodo.',
      parameters: {
        type: 'object',
        properties: {
          plan_id: {
            type: 'number',
            description: 'ID del plan a suscribir.',
          },
          partner_override_id: {
            type: 'number',
            description: 'ID de la oferta del aliado sobre el plan (opcional).',
          },
        },
        required: ['plan_id'],
      },
      requiredPermissions: [SUBSCRIPTIONS_WRITE],
      requiresConfirmation: true,
      preview: async (
        args,
        context: ToolExecutionContext,
      ): Promise<ToolPreview> => {
        if (!hasOwnerRole(context)) {
          return ownerRolePreviewError('Suscribir plan');
        }
        const store = requireStoreId(context);
        if (!store.ok) {
          return {
            status: 'error',
            target: 'Suscribir plan',
            changes: [],
            message: JSON.parse(store.response).error,
          };
        }
        const validated = toValidatedDto(SubscribeDto, {
          planId: args.plan_id,
          ...(args.partner_override_id !== undefined && {
            partnerOverrideId: args.partner_override_id,
          }),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Suscribir plan',
            changes: [],
            message: `${validated.message} Revisa plan_id y partner_override_id.`,
          };
        }
        try {
          const snapshot =
            await subscriptionAccessService.getCurrentSubscriptionSnapshot(
              store.storeId,
            );
          if (snapshot.found && snapshot.subscription) {
            return {
              status: 'error',
              target: 'Suscribir plan',
              changes: [],
              message:
                'La tienda ya tiene una suscripción: subscribe_plan es solo para tiendas sin plan. Para cambiar de plan usa el checkout (preview_subscription_checkout calcula el costo). Verifica con get_subscription_status.',
            };
          }
          const pricing =
            await subscriptionBillingService.previewNewSubscription(
              validated.dto.planId,
              validated.dto.partnerOverrideId,
            );
          return {
            status: 'warning',
            target: `Suscribir plan ${pricing.plan.name} (${pricing.plan.code}) · ${pricing.effective_price} ${pricing.plan.currency}/${pricing.plan.billing_cycle}`,
            changes: [
              {
                field: 'suscripcion',
                label: 'Suscripción',
                from: 'sin plan',
                to: `active · ${pricing.plan.name}`,
              },
              {
                field: 'precio_efectivo',
                label: 'Precio efectivo',
                from: null,
                to: `${pricing.effective_price} ${pricing.plan.currency} (base ${pricing.base_price} + margen ${pricing.margin_amount} + recargo ${pricing.fixed_surcharge})`,
              },
            ],
            message: `${SUBSCRIPTIONS_IRREVERSIBLE_PHRASE} La tienda no tiene suscripción; plan vendible con precio efectivo resuelto.`,
            domain: 'subscriptions',
          };
        } catch (error) {
          return {
            status: 'error',
            target: 'Suscribir plan',
            changes: [],
            message: `${toolErrorMessage(error)} Verifica el plan y el estado con get_subscription_status.`,
          };
        }
      },
      handler: async (args, context: ToolExecutionContext) => {
        if (!hasOwnerRole(context)) return ownerRoleHandlerError();
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        const validated = toValidatedDto(SubscribeDto, {
          planId: args.plan_id,
          ...(args.partner_override_id !== undefined && {
            partnerOverrideId: args.partner_override_id,
          }),
        });
        if (!validated.ok) {
          return writeToolError(
            validated.message,
            'Revisa plan_id y partner_override_id.',
          );
        }
        try {
          const snapshot =
            await subscriptionAccessService.getCurrentSubscriptionSnapshot(
              store.storeId,
            );
          if (snapshot.found && snapshot.subscription) {
            return writeToolError(
              'La tienda ya tiene una suscripción: subscribe_plan es solo para tiendas sin plan.',
              'El cambio de plan se hace en la pantalla de Suscripción; calcula el costo con preview_subscription_checkout.',
            );
          }
          const created =
            await subscriptionBillingService.createStoreSubscription(
              store.storeId,
              {
                planId: validated.dto.planId,
                partnerOverrideId: validated.dto.partnerOverrideId,
              },
              context.user_id,
            );
          let cacheWarning: string | null = null;
          try {
            await subscriptionAccessService.invalidateCache(store.storeId);
          } catch {
            cacheWarning =
              'La suscripción se creó pero el caché de features tardará ~60s en refrescarse.';
          }
          return JSON.stringify({
            id: (created as any).id,
            state: (created as any).state,
            plan_code: (created as any).plan?.code ?? null,
            effective_price: (created as any).effective_price ?? null,
            currency: (created as any).currency ?? null,
            current_period_start:
              (created as any).current_period_start ?? null,
            current_period_end: (created as any).current_period_end ?? null,
            ...(cacheWarning && { cache_warning: cacheWarning }),
            ...(await subscriptionNow(store.storeId)),
          });
        } catch (error) {
          return writeToolError(
            `No pude crear la suscripción: ${toolErrorMessage(error)}`,
            'Verifica el plan y que la tienda siga sin suscripción.',
          );
        }
      },
    },

    // ─── F-79: cancel_subscription (write, confirmación fuerte) ──────────
    {
      name: 'cancel_subscription',
      version: '1',
      domain: 'subscriptions',
      description:
        'Cancela la suscripción de la tienda en Vendix, ya o al final del periodo pagado. Úsala para «quiero cancelar mi plan». No la uses para cambiar de plan (pantalla de Suscripción) ni para anular una venta (cancel_order). Requiere ser dueño o superadministrador y una suscripción (get_subscription_status). De inmediato corta el servicio pago; con end_of_cycle=true sigue hasta el fin del periodo y apaga la renovación automática. Devuelve el estado y, si se programó, la fecha.',
      parameters: {
        type: 'object',
        properties: {
          end_of_cycle: {
            type: 'boolean',
            description:
              'true = programa la cancelación a fin de ciclo; false/omitido = cancela de inmediato.',
          },
          reason: {
            type: 'string',
            description: 'Motivo (opcional, queda en la auditoría).',
          },
        },
        required: [],
      },
      requiredPermissions: [SUBSCRIPTIONS_WRITE],
      requiresConfirmation: true,
      irreversible: true,
      preview: async (
        args,
        context: ToolExecutionContext,
      ): Promise<ToolPreview> => {
        if (!hasOwnerRole(context)) {
          return ownerRolePreviewError('Cancelar suscripción');
        }
        const store = requireStoreId(context);
        if (!store.ok) {
          return {
            status: 'error',
            target: 'Cancelar suscripción',
            changes: [],
            message: JSON.parse(store.response).error,
          };
        }
        const validated = toValidatedDto(CancelDto, {
          ...(args.end_of_cycle !== undefined && {
            end_of_cycle: args.end_of_cycle,
          }),
          ...(args.reason !== undefined && { reason: args.reason }),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Cancelar suscripción',
            changes: [],
            message: `${validated.message} Revisa end_of_cycle y reason.`,
          };
        }
        try {
          const snapshot =
            await subscriptionAccessService.getCurrentSubscriptionSnapshot(
              store.storeId,
            );
          if (!snapshot.found || !snapshot.subscription) {
            return {
              status: 'error',
              target: 'Cancelar suscripción',
              changes: [],
              message:
                'La tienda no tiene suscripción que cancelar. Verifica con get_subscription_status.',
            };
          }
          const sub = snapshot.subscription as any;
          const scheduled = validated.dto.end_of_cycle === true;
          if (scheduled && !sub.current_period_end) {
            return {
              status: 'error',
              target: 'Cancelar suscripción',
              changes: [],
              message:
                'No hay período de facturación activo para programar la cancelación. Verifica con get_subscription_status.',
            };
          }
          return {
            status: 'warning',
            target: scheduled
              ? `Programar fin de la suscripción ${sub.plan?.code ?? ''} al cierre del ciclo`
              : `Cancelar de inmediato la suscripción ${sub.plan?.code ?? ''}`,
            changes: scheduled
              ? [
                  {
                    field: 'cancelacion_programada',
                    label: 'Cancelación programada',
                    from: null,
                    to: sub.current_period_end,
                  },
                  {
                    field: 'auto_renew',
                    label: 'Auto-renovación',
                    from: true,
                    to: false,
                  },
                ]
              : [
                  {
                    field: 'estado',
                    label: 'Estado',
                    from: sub.state,
                    to: 'cancelled',
                  },
                ],
            message: `${SUBSCRIPTIONS_IRREVERSIBLE_PHRASE} La suscripción está en ${sub.state}. ${scheduled ? 'El servicio pago sigue hasta fin de ciclo y luego se corta.' : 'La cancelación inmediata corta el servicio pago ahora.'}`,
            domain: 'subscriptions',
          };
        } catch (error) {
          return {
            status: 'error',
            target: 'Cancelar suscripción',
            changes: [],
            message: `${toolErrorMessage(error)} Verifica con get_subscription_status.`,
          };
        }
      },
      handler: async (args, context: ToolExecutionContext) => {
        if (!hasOwnerRole(context)) return ownerRoleHandlerError();
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        const validated = toValidatedDto(CancelDto, {
          ...(args.end_of_cycle !== undefined && {
            end_of_cycle: args.end_of_cycle,
          }),
          ...(args.reason !== undefined && { reason: args.reason }),
        });
        if (!validated.ok) {
          return writeToolError(
            validated.message,
            'Revisa end_of_cycle y reason.',
          );
        }
        try {
          const snapshot =
            await subscriptionAccessService.getCurrentSubscriptionSnapshot(
              store.storeId,
            );
          if (!snapshot.found || !snapshot.subscription) {
            return writeToolError(
              'La tienda no tiene suscripción que cancelar.',
              'Verifica con get_subscription_status.',
            );
          }
          const sub = snapshot.subscription as any;
          const scheduled = validated.dto.end_of_cycle === true;
          if (scheduled) {
            if (!sub.current_period_end) {
              return writeToolError(
                'No hay período de facturación activo para programar la cancelación.',
                'Verifica con get_subscription_status.',
              );
            }
            const updated = await subscriptionStateService.scheduleCancel(
              store.storeId,
              new Date(sub.current_period_end),
              {
                reason:
                  validated.dto.reason ?? 'user_initiated_schedule_cancel',
                triggeredByUserId: context.user_id,
              },
            );
            return JSON.stringify({
              state: (updated as any).state,
              scheduled_cancel_at:
                (updated as any).scheduled_cancel_at ?? null,
              auto_renew: (updated as any).auto_renew ?? null,
              ...(await subscriptionNow(store.storeId)),
            });
          }
          const updated = await subscriptionStateService.transition(
            store.storeId,
            'cancelled',
            {
              reason: validated.dto.reason ?? 'user_initiated_cancel',
              triggeredByUserId: context.user_id,
            },
          );
          return JSON.stringify({
            state: (updated as any).state,
            ...(await subscriptionNow(store.storeId)),
          });
        } catch (error) {
          return writeToolError(
            `No pude cancelar la suscripción: ${toolErrorMessage(error)}`,
            'Verifica el estado con get_subscription_status.',
          );
        }
      },
    },

    // ─── F-80: get_subscription_access ───────────────────────────────────
    {
      name: 'get_subscription_access',
      access: 'public',
      accessReason:
        "Mirror of the subscription HTTP reads that only require authentication: every store member's panel reads them for the banner and paywall.",
      version: '1',
      domain: 'subscriptions',
      readOnly: true,
      description:
        'Dice qué permite hoy la suscripción: estado, plan, funciones activas y si hay aviso. Úsala para «¿mi plan incluye esta función?». No la uses para fechas de cobro o facturas (get_subscription_status, list_subscription_invoices) ni para el consumo de IA (get_ai_usage). No tiene requisitos. Devuelve estado, código del plan, funciones, fin del periodo, promoción vigente y nivel del aviso.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
      handler: async (_args, context: ToolExecutionContext) => {
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        try {
          const resolved =
            await subscriptionResolverService.resolveSubscription(
              store.storeId,
            );
          if (!resolved.found) {
            return JSON.stringify({
              found: false,
              state: 'draft',
              planCode: '',
              features: {},
              currentPeriodEnd: null,
              overlayActive: false,
              overlayExpiresAt: null,
              bannerLevel: 'info',
            });
          }
          return JSON.stringify({
            found: true,
            state: resolved.state,
            planCode: resolved.planCode,
            features: resolved.features,
            currentPeriodEnd: resolved.currentPeriodEnd
              ? resolved.currentPeriodEnd.toISOString()
              : null,
            overlayActive: resolved.overlayActive,
            overlayExpiresAt: resolved.overlayExpiresAt
              ? resolved.overlayExpiresAt.toISOString()
              : null,
            bannerLevel: bannerLevel(resolved.state),
          });
        } catch (error) {
          return readToolError(
            `No pude leer el acceso de la suscripción: ${toolErrorMessage(error)}`,
            'Reintenta en unos segundos; si persiste, revisa el módulo de suscripción.',
          );
        }
      },
    },

    // ─── F-81: get_ai_usage ──────────────────────────────────────────────
    {
      name: 'get_ai_usage',
      access: 'public',
      accessReason:
        "Mirror of the subscription HTTP reads that only require authentication: every store member's panel reads them for the banner and paywall.",
      version: '1',
      domain: 'subscriptions',
      readOnly: true,
      description:
        'Muestra cuánta IA ha usado la tienda frente al límite del plan, sin gastar nada. Úsala para «¿cuánto me queda de IA este mes?». No la uses para saber qué funciones incluye el plan (get_subscription_access) ni para la deuda (get_subscription_status). No tiene requisitos. Devuelve por cada función lo usado, el límite y si el periodo es diario o mensual.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
      handler: async (_args, context: ToolExecutionContext) => {
        const store = requireStoreId(context);
        if (!store.ok) return store.response;
        try {
          const snapshot =
            await subscriptionAccessService.getAIUsageSnapshot(store.storeId);
          return JSON.stringify(snapshot);
        } catch (error) {
          return readToolError(
            `No pude leer el uso de IA: ${toolErrorMessage(error)}`,
            'Reintenta en unos segundos; si persiste, revisa el módulo de suscripción.',
          );
        }
      },
    },
  ];
}
