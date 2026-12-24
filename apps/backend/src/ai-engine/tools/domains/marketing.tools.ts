import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { PromotionsService } from '../../../domains/store/promotions/promotions.service';
import { CreatePromotionDto } from '../../../domains/store/promotions/dto/create-promotion.dto';
import { CouponsService } from '../../../domains/store/coupons/coupons.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { readBack } from './read-back';
import { toolErrorMessage, toolFailure } from '../tool-error-guide';
import { pageInfo } from '../tool-page';

/**
 * Familia marketing de Vex (paso 8 del plan vex-agent).
 *
 * Wrappers finos sobre `PromotionsService` y `CouponsService`; sin SQL
 * directo. El scope tenant lo resuelven los servicios (StorePrismaService).
 *
 * Cadena: list_promotions/list_coupons (lecturas habilitantes) →
 * create/activate. validate_coupon es lectura (simula el descuento sin
 * consumir usos). Cada handler re-verifica sus precondiciones: el preview
 * es proyección, no transacción.
 *
 * Permisos verificados en `promotions.controller.ts` y
 * `coupons.controller.ts`.
 */

export interface MarketingToolDeps {
  promotionsService: PromotionsService;
  couponsService: CouponsService;
}

const PERM_PROMO_READ = 'store:promotions:read';
const PERM_PROMO_CREATE = 'store:promotions:create';
const PERM_COUPON_READ = 'store:coupons:read';
const PERM_COUPON_CREATE = 'store:coupons:create';
const PERM_COUPON_VALIDATE = 'store:coupons:validate';

const PROMO_STATES = [
  'draft',
  'scheduled',
  'active',
  'paused',
  'expired',
  'cancelled',
] as const;
const PROMO_TYPES = ['percentage', 'fixed_amount'] as const;
const PROMO_SCOPES = ['order', 'product', 'category'] as const;
const COUPON_DISCOUNT_TYPES = ['PERCENTAGE', 'FIXED_AMOUNT'] as const;

const guard =
  (
    fn: (
      args: Record<string, any>,
      context: ToolExecutionContext,
    ) => Promise<Record<string, any>>,
  ) =>
  async (
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<string> => {
    try {
      return JSON.stringify(await fn(args ?? {}, context));
    } catch (error: any) {
      return JSON.stringify(toolFailure(error, 'marketing'));
    }
  };

function previewError(
  target: string,
  message: string,
  domain = 'marketing',
): ToolPreview {
  return { status: 'error', target, changes: [], message, domain };
}

function clampLimit(value: unknown, fallback = 10): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(1, Math.floor(n)));
}

function clampPage(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

function toPositiveInt(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function isDateOnly(value: unknown): value is string {
  return (
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())
  );
}

/** Un valor numérico guardado, o `null`. */
function amount(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** Lo que se muestra de cada promoción de la lista. */
function compactPromotion(row: Record<string, any>) {
  return {
    id: row.id,
    name: row.name,
    code: row.code ?? null,
    type: row.type,
    value: amount(row.value),
    scope: row.scope,
    state: row.state,
    effective_state: row.effective_state,
    start_date: row.start_date ?? null,
    end_date: row.end_date ?? null,
    is_auto_apply: row.is_auto_apply,
    rule_type: row.rule_type,
    min_purchase_amount: amount(row.min_purchase_amount),
    max_discount_amount: amount(row.max_discount_amount),
    usage_count: row.usage_count,
    usage_limit: row.usage_limit ?? null,
    per_customer_limit: row.per_customer_limit ?? null,
    products_count: row._count?.promotion_products,
    categories_count: row._count?.promotion_categories,
    ...(row.promotion_quantity_tiers?.length
      ? { quantity_tiers: row.promotion_quantity_tiers }
      : {}),
  };
}

/** Lo que se muestra de un cupón (lista y recién creado). */
function compactCoupon(row: Record<string, any>) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    discount_type: row.discount_type,
    discount_value: amount(row.discount_value),
    valid_from: row.valid_from,
    valid_until: row.valid_until,
    is_active: row.is_active,
    applies_to: row.applies_to,
    min_purchase_amount: amount(row.min_purchase_amount),
    max_discount_amount: amount(row.max_discount_amount),
    max_uses: row.max_uses ?? null,
    current_uses: row.current_uses,
    max_uses_per_customer: row.max_uses_per_customer ?? null,
  };
}

/** Respuesta de una lista paginada por el servicio: total real y si hay más. */
function pagedResult(
  result: any,
  query: Record<string, any>,
  compact: (row: Record<string, any>) => Record<string, unknown>,
  noun: string,
) {
  const data = (result?.data ?? []).map(compact);
  const total = Number(result?.meta?.total ?? data.length);
  return {
    summary: `${total} ${noun} en total.`,
    data,
    meta: result?.meta,
    ...pageInfo({
      shown: data.length,
      total,
      offset: (query.page - 1) * query.limit,
      next: `page=${query.page + 1}`,
    }),
  };
}

/** Tope de productos o categorías por aprobación (decisión del 23-dic-2026). */
const MAX_PROMO_TARGETS = 100;

const SCOPE_LABEL: Record<string, string> = {
  order: 'Toda la compra',
  product: 'Productos elegidos',
  category: 'Categorías elegidas',
};

/** Campos opcionales que se guardan tal cual y se muestran en la tarjeta. */
const PROMO_OPTIONAL_FIELDS = [
  ['description', 'Descripción'],
  ['code', 'Código'],
  ['end_date', 'Fin'],
  ['min_purchase_amount', 'Compra mínima'],
  ['max_discount_amount', 'Tope del descuento'],
  ['usage_limit', 'Usos totales'],
  ['per_customer_limit', 'Usos por cliente'],
  ['is_auto_apply', 'Se aplica sola'],
] as const;

/** Arma y valida la promoción pedida: la misma regla en la tarjeta y al crear. */
function buildPromotionDraft(
  args: Record<string, any>,
): { dto: CreatePromotionDto } | { problem: string } {
  if (typeof args?.name !== 'string' || !args.name.trim()) {
    return { problem: 'Falta el nombre de la promoción: pídeselo a la persona.' };
  }
  if (!(PROMO_TYPES as readonly unknown[]).includes(args.type)) {
    return { problem: 'Falta el tipo de descuento: percentage (porcentaje) o fixed_amount (valor fijo).' };
  }
  const value = Number(args.value);
  if (args.value == null || !Number.isFinite(value) || value < 0) {
    return { problem: 'El valor del descuento debe ser un número mayor o igual que cero.' };
  }
  if (args.type === 'percentage' && value > 100) {
    return { problem: 'Un descuento en porcentaje no puede pasar de 100.' };
  }
  if (!isDateOnly(args.start_date)) {
    return { problem: 'La fecha de inicio debe ir como YYYY-MM-DD.' };
  }
  if (args.end_date != null) {
    if (!isDateOnly(args.end_date)) {
      return { problem: 'La fecha final debe ir como YYYY-MM-DD.' };
    }
    if (args.end_date.trim() < args.start_date.trim()) {
      return { problem: 'La promoción terminaría antes de empezar: revisa las fechas.' };
    }
  }
  const productIds: unknown[] = Array.isArray(args.product_ids) ? args.product_ids : [];
  const categoryIds: unknown[] = Array.isArray(args.category_ids) ? args.category_ids : [];
  if (productIds.length && categoryIds.length) {
    return {
      problem:
        'Una promoción va por productos o por categorías, no por ambos: elige product_ids o category_ids.',
    };
  }
  // Quien nombra productos quiere que valga solo para ellos: sin scope se
  // deduce; con un scope que los ignoraría, se rechaza en vez de callarlo.
  const implied = productIds.length ? 'product' : categoryIds.length ? 'category' : 'order';
  const scope = args.scope ?? implied;
  if (!(PROMO_SCOPES as readonly unknown[]).includes(scope)) {
    return { problem: 'El alcance debe ser order (toda la compra), product (productos) o category (categorías).' };
  }
  if (scope !== implied) {
    return {
      problem:
        scope === 'product'
          ? 'Falta decir a qué productos aplica: pasa product_ids (consíguelos con find_products).'
          : scope === 'category'
            ? 'Falta decir a qué categorías aplica: pasa category_ids (consíguelas con list_categories).'
            : 'Con scope=order la promoción vale para toda la compra y los productos o categorías nombrados no contarían: usa scope product o category.',
    };
  }
  const ids = scope === 'product' ? productIds : categoryIds;
  if (ids.length > MAX_PROMO_TARGETS) {
    return {
      problem: `Son ${ids.length} y el máximo por aprobación es ${MAX_PROMO_TARGETS}: divide la promoción.`,
    };
  }
  if (ids.some((id) => toPositiveInt(id) === null)) {
    return { problem: 'Hay productos o categorías con un número inválido: consíguelos con find_products o list_categories.' };
  }
  const dto: Record<string, unknown> = {
    name: args.name.trim(),
    type: args.type,
    value,
    start_date: args.start_date.trim(),
    scope,
  };
  for (const [key] of PROMO_OPTIONAL_FIELDS) {
    if (args[key] !== undefined && args[key] !== null) dto[key] = args[key];
  }
  if (scope === 'product') dto.product_ids = ids.map(Number);
  if (scope === 'category') dto.category_ids = ids.map(Number);
  return { dto: dto as unknown as CreatePromotionDto };
}

const PROMO_ENDED =
  'Con esas fechas la promoción ya terminó y no aplicaría: revisa la fecha de fin.';

type PromotionTargets = Awaited<ReturnType<PromotionsService['resolveDraftTargets']>>;

/** Lo que impide crearla después de mirar la tienda, o `null`. */
function promotionTargetsProblem(
  dto: CreatePromotionDto,
  resolved: PromotionTargets,
): string | null {
  if (resolved.code_problem) return resolved.code_problem;
  if (dto.scope !== 'order' && resolved.targets.length === 0) {
    return `Ninguno de los elegidos sirve: ${describeSkippedTargets(resolved)}.`;
  }
  return null;
}

function describeSkippedTargets(resolved: PromotionTargets): string {
  return resolved.skipped.map((s) => `${s.item} (${s.reason})`).join('; ');
}

/** Lo que quedó guardado, leído de nuevo. */
function savedPromotion(row: Record<string, any>) {
  return {
    promotion_id: row.id,
    nombre: row.name,
    estado: row.state,
    tipo: row.type,
    valor: Number(row.value),
    alcance: row.scope,
    productos: (row.promotion_products ?? []).map(
      (p: any) => p.products?.name ?? `#${p.product_id}`,
    ),
    categorias: (row.promotion_categories ?? []).map(
      (c: any) => c.categories?.name ?? `#${c.category_id}`,
    ),
    inicio: row.start_date ?? null,
    fin: row.end_date ?? null,
    codigo: row.code ?? null,
  };
}

export function createMarketingTools(
  deps: MarketingToolDeps,
): RegisteredTool[] {
  const activationOf = (dto: CreatePromotionDto) =>
    deps.promotionsService.previewActivation({
      start_date: String(dto.start_date),
      ...(dto.end_date && { end_date: String(dto.end_date) }),
    });

  return [
    // ─── list_promotions (READ) ──────────────────────────────────
    {
      name: 'list_promotions',
      version: '1',
      domain: 'marketing',
      readOnly: true,
      description:
        'Lista las promociones de la tienda con su estado y descuento. Úsala para «qué promociones tengo activas» o «qué descuentos hay programados». No la uses para cupones con código (list_coupons) ni para las promociones de un producto (get_product_promotions). No tiene requisitos. Devuelve una página (10 por defecto) con nombre, código, tipo, valor, alcance, estado guardado y efectivo, fechas y usos, con el total y si hay más. El filtro state mira el estado guardado. Ejemplo: state "active".',
      parameters: {
        type: 'object',
        properties: {
          search: { type: 'string', description: 'Nombre o código a buscar.' },
          state: {
            type: 'string',
            enum: [...PROMO_STATES],
            description: 'Estado de la promoción.',
          },
          type: {
            type: 'string',
            enum: [...PROMO_TYPES],
            description: 'Tipo de descuento.',
          },
          scope: {
            type: 'string',
            enum: [...PROMO_SCOPES],
            description: 'Alcance de la promoción.',
          },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Cuántos por página (por defecto 10, máximo 100).',
          },
        },
      },
      requiredPermissions: [PERM_PROMO_READ],
      handler: guard(async (args) => {
        const query: Record<string, any> = {
          page: clampPage(args.page),
          limit: clampLimit(args.limit),
        };
        if (typeof args.search === 'string' && args.search.trim()) {
          query.search = args.search.trim();
        }
        if (
          typeof args.state === 'string' &&
          (PROMO_STATES as readonly string[]).includes(args.state)
        ) {
          query.state = args.state;
        }
        if (
          typeof args.type === 'string' &&
          (PROMO_TYPES as readonly string[]).includes(args.type)
        ) {
          query.type = args.type;
        }
        if (
          typeof args.scope === 'string' &&
          (PROMO_SCOPES as readonly string[]).includes(args.scope)
        ) {
          query.scope = args.scope;
        }
        const result = await deps.promotionsService.findAll(query as any);
        return pagedResult(result, query, compactPromotion, 'promociones');
      }),
    },

    // ─── create_promotion (WRITE) ────────────────────────────────
    {
      name: 'create_promotion',
      version: '1',
      domain: 'marketing',
      description:
        'Crea una promoción de descuento; con activate: true queda creada y activa en la misma aprobación. Úsala para «pon 20 % en bebidas este fin de semana» o «haz una promo de apertura». No la uses para un cupón que el cliente canjea (create_coupon) ni para activar una ya creada (activate_promotion) ni para cambiar el precio de un producto (update_product_price). Requiere nombre, tipo, valor (porcentaje máximo 100), fecha de inicio y, si lleva código, que no lo use otra promoción ni un cupón. Para que valga solo en ciertos productos pasa product_ids (máximo 100, de find_products o list_products); en ciertas categorías, category_ids (de list_categories); sin ninguno vale para toda la compra, y no se mezclan. Los que no sirvan se apartan con su razón y se crea con el resto. Usa activate: true cuando la persona pida que empiece a valer; sin él nace sin activar y se activa con activate_promotion. Devuelve el id y lo que quedó guardado.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Nombre de la promoción.' },
          type: {
            type: 'string',
            enum: [...PROMO_TYPES],
            description: 'percentage (porcentaje) o fixed_amount (valor fijo).',
          },
          value: {
            type: 'number',
            description:
              'Valor del descuento (>= 0; porcentaje 0-100 si type=percentage).',
          },
          start_date: {
            type: 'string',
            description: 'Inicio (YYYY-MM-DD).',
          },
          description: { type: 'string', description: 'Descripción.' },
          code: { type: 'string', description: 'Código (opcional).' },
          scope: {
            type: 'string',
            enum: [...PROMO_SCOPES],
            description:
              'Alcance (opcional): order = toda la compra, product = productos, category = categorías. Sin él se deduce de los ids.',
          },
          product_ids: {
            type: 'array',
            items: { type: 'number' },
            description: 'Productos a los que aplica (máx 100).',
          },
          category_ids: {
            type: 'array',
            items: { type: 'number' },
            description: 'Categorías a las que aplica (máx 100).',
          },
          end_date: { type: 'string', description: 'Fin (YYYY-MM-DD).' },
          min_purchase_amount: {
            type: 'number',
            description: 'Compra mínima (opcional).',
          },
          max_discount_amount: {
            type: 'number',
            description: 'Tope del descuento (opcional).',
          },
          usage_limit: {
            type: 'number',
            description: 'Usos totales (opcional).',
          },
          per_customer_limit: {
            type: 'number',
            description: 'Usos por cliente (opcional).',
          },
          is_auto_apply: {
            type: 'boolean',
            description: 'Aplicación automática (opcional).',
          },
          activate: {
            type: 'boolean',
            description:
              'true: crear y activar de una vez. Por defecto queda sin activar.',
          },
        },
        required: ['name', 'type', 'value', 'start_date'],
      },
      requiredPermissions: [PERM_PROMO_CREATE],
      requiresConfirmation: true,
      preview: async (args) => {
        const draft = buildPromotionDraft(args ?? {});
        if ('problem' in draft) {
          return previewError('Nueva promoción', draft.problem);
        }
        const { dto } = draft;
        let resolved: PromotionTargets;
        try {
          resolved = await deps.promotionsService.resolveDraftTargets(dto);
        } catch (error: any) {
          return previewError(
            `Nueva promoción — ${dto.name}`,
            `No se pudo revisar la promoción: ${toolErrorMessage(error)}.`,
          );
        }
        const problem = promotionTargetsProblem(dto, resolved);
        if (problem) return previewError(`Nueva promoción — ${dto.name}`, problem);

        const deal = dto.type === 'percentage' ? `${dto.value}%` : `$${dto.value}`;
        let message = 'La promoción nace sin activar; actívala después.';
        const activate = args?.activate === true;
        if (activate) {
          const state = await activationOf(dto);
          if (state === 'expired') {
            return previewError(`Nueva promoción — ${dto.name}`, PROMO_ENDED);
          }
          message = [
            state === 'scheduled'
              ? `Queda programada: empieza a aplicar el ${dto.start_date}.`
              : 'Desde que la apruebes aplica descuentos en ventas.',
            dto.is_auto_apply
              ? ''
              : 'No se aplica sola: se elige en cada venta. Si debe aplicarse sola, dilo antes de aprobar.',
          ]
            .filter(Boolean)
            .join(' ');
        }
        return {
          status: resolved.skipped.length || activate ? 'warning' : 'ok',
          target: `Nueva promoción — ${dto.name} (${deal})`,
          changes: [
            { field: 'name', label: 'Nombre', from: null, to: dto.name },
            { field: 'type', label: 'Tipo', from: null, to: dto.type },
            { field: 'value', label: 'Valor', from: null, to: dto.value },
            {
              field: 'scope',
              label: 'Aplica a',
              from: null,
              to: SCOPE_LABEL[dto.scope ?? 'order'],
            },
            ...resolved.targets.map((target) => ({
              field: `target:${target.id}`,
              label: dto.scope === 'product' ? 'Producto' : 'Categoría',
              from: null,
              to: target.name,
            })),
            {
              field: 'start_date',
              label: 'Inicio',
              from: null,
              to: dto.start_date,
            },
            ...PROMO_OPTIONAL_FIELDS.flatMap(([field, label]) => {
              const to = dto[field];
              if (to === undefined) return [];
              return [
                {
                  field,
                  label,
                  from: null,
                  to: typeof to === 'boolean' ? (to ? 'Sí' : 'No') : to,
                },
              ];
            }),
            ...(activate
              ? [{ field: 'state', label: 'Activar', from: null, to: 'Sí' }]
              : []),
          ],
          message: resolved.skipped.length
            ? `Se apartan y no entran: ${describeSkippedTargets(resolved)}. ${message}`
            : message,
          domain: 'marketing',
          affectedRecords: resolved.targets.length,
        };
      },
      handler: guard(async (args) => {
        const draft = buildPromotionDraft(args);
        if ('problem' in draft) {
          return {
            error: draft.problem,
            next_step: 'Corrige el dato y vuelve a proponer la promoción.',
          };
        }
        const { dto } = draft;
        const resolved = await deps.promotionsService.resolveDraftTargets(dto);
        const problem = promotionTargetsProblem(dto, resolved);
        if (problem) {
          return {
            error: problem,
            next_step: 'Corrige el dato y vuelve a proponer la promoción.',
          };
        }
        const targetIds = resolved.targets.map((target) => target.id);
        if (dto.scope === 'product') dto.product_ids = targetIds;
        if (dto.scope === 'category') dto.category_ids = targetIds;
        const activate = args.activate === true;
        if (activate && (await activationOf(dto)) === 'expired') {
          return {
            error: PROMO_ENDED,
            error_code: 'NOT_APPLIED',
            next_step: 'Corrige las fechas y vuelve a proponer la promoción.',
          };
        }
        const created = await deps.promotionsService.create(dto);
        const name = created.name ?? dto.name;
        let resumen = `Promoción "${name}" creada, sin activar.`;
        let pending: string | null = null;
        if (activate) {
          // Crear y activar son dos escrituras: si la segunda falla, la
          // promoción ya existe y repetir todo la duplicaría.
          try {
            const { state } = await deps.promotionsService.activate(created.id);
            resumen =
              state === 'scheduled'
                ? `Promoción "${name}" creada y programada: empieza a aplicar en su fecha de inicio.`
                : `Promoción "${name}" creada y activa.`;
          } catch (error) {
            pending = `Quedó creada pero NO se pudo activar: ${toolErrorMessage(error)}. No la crees otra vez; actívala con activate_promotion.`;
          }
        }
        return {
          promotion_id: created.id,
          // Es la línea que muestra la tarjeta aplicada.
          summary: pending
            ? `Promoción "${String(name).slice(0, 80)}" creada, pero NO se pudo activar: todavía no aplica en ventas.`
            : resumen,
          resumen,
          ...(pending ? { next_step: pending } : {}),
          ...(resolved.skipped.length ? { apartados: resolved.skipped } : {}),
          ...(await readBack(
            () => deps.promotionsService.findOne(created.id),
            savedPromotion,
            'list_promotions',
          )),
        };
      }),
      // Un borrador no cambia nada en ventas; solo se deshace lo ya activado.
      compensate: {
        label: 'Pausar la promoción',
        capture: async (args) =>
          args?.activate === true ? { pause_created: true } : null,
        undo: async ({ handlerOutput }) => {
          const id = Number(/"promotion_id":(\d+)/.exec(handlerOutput)?.[1]);
          const promotion = id
            ? await deps.promotionsService.findOne(id)
            : null;
          if (
            !promotion ||
            !['active', 'scheduled'].includes(String(promotion.state))
          ) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
              'La promoción ya no está activa; no hay nada que deshacer.',
            );
          }
          await deps.promotionsService.pause(id);
          return `Promoción "${promotion.name}" pausada: ya no aplica en ventas.`;
        },
      },
    },

    // ─── activate_promotion (WRITE) ──────────────────────────────
    {
      name: 'activate_promotion',
      version: '1',
      domain: 'marketing',
      description:
        'Activa una promoción para que descuente en las ventas. Úsala para «activa la promo del viernes» o «reanuda la promoción pausada». No la uses para crearla (create_promotion) ni para ver cuáles hay (list_promotions). Requiere el id (de list_promotions, en borrador, programada o pausada), que no esté ya activa y que no esté cancelada: una cancelada no se reactiva, se crea otra. Devuelve el estado con que quedó; si su inicio es futuro queda programada y aún no descuenta.',
      parameters: {
        type: 'object',
        properties: {
          promotion_id: {
            type: 'number',
            description: 'ID de la promoción a activar.',
          },
        },
        required: ['promotion_id'],
      },
      requiredPermissions: [PERM_PROMO_CREATE],
      requiresConfirmation: true,
      preview: async (args) => {
        const id = toPositiveInt(args?.promotion_id);
        if (id === null) {
          return previewError(
            'Activar promoción',
            'Falta saber qué promoción activar: consigue su id con list_promotions.',
          );
        }
        let promotion: Record<string, any> | null;
        try {
          promotion = (await deps.promotionsService.findOne(
            id,
          )) as unknown as Record<string, any>;
        } catch (error: any) {
          return previewError(
            `Promoción #${id}`,
            `No se pudo leer la promoción: ${toolErrorMessage(error)}.`,
          );
        }
        if (!promotion) {
          return previewError(
            `Promoción #${id}`,
            'La promoción no existe en esta tienda: busca el id con list_promotions.',
          );
        }
        if (promotion.state === 'active') {
          return previewError(
            `Promoción "${promotion.name ?? `#${id}`}"`,
            'La promoción ya está activa.',
          );
        }
        if (promotion.state === 'cancelled') {
          return previewError(
            `Promoción "${promotion.name ?? `#${id}`}"`,
            'Una promoción cancelada no se puede reactivar; crea una nueva.',
          );
        }
        return {
          status: 'warning',
          target: `Activar promoción "${promotion.name ?? `#${id}`}"`,
          changes: [
            {
              field: 'state',
              label: 'Estado',
              from: promotion.state ?? 'actual',
              to: 'active',
            },
          ],
          message: 'Desde la activación aplica descuentos en ventas.',
          domain: 'marketing',
        };
      },
      handler: guard(async (args) => {
        const id = toPositiveInt(args?.promotion_id);
        if (id === null) {
          return {
            error: 'Falta saber qué promoción activar.',
            next_step: 'Consíguelo con list_promotions.',
          };
        }
        const activated = await deps.promotionsService.activate(id);
        const row = activated as unknown as Record<string, any>;
        return {
          resumen:
            row.state === 'scheduled'
              ? `Promoción "${row.name ?? `#${id}`}" programada: todavía no aplica, empieza en su fecha de inicio.`
              : `Promoción "${row.name ?? `#${id}`}" activada.`,
          promotion_id: row.id ?? id,
          ...(await readBack(
            () => deps.promotionsService.findOne(id),
            savedPromotion,
            'list_promotions',
          )),
        };
      }),
    },

    // ─── list_coupons (READ) ─────────────────────────────────────
    {
      name: 'list_coupons',
      version: '1',
      domain: 'marketing',
      readOnly: true,
      description:
        'Lista los cupones de la tienda. Úsala para «qué cupones tengo» o «busca el cupón BIENVENIDA». No la uses para promociones (list_promotions) ni para saber cuánto descuenta uno en una compra (validate_coupon). No tiene requisitos. Devuelve una página (10 por defecto) con código, nombre, descuento, vigencia, si está activo, usos y límites, con el total y si hay más. Que esté activo no significa que siga vigente: mira las fechas.',
      parameters: {
        type: 'object',
        properties: {
          search: { type: 'string', description: 'Texto a buscar.' },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Cuántos por página (por defecto 10, máximo 100).',
          },
        },
      },
      requiredPermissions: [PERM_COUPON_READ],
      handler: guard(async (args) => {
        const query: Record<string, any> = {
          page: clampPage(args.page),
          limit: clampLimit(args.limit),
        };
        if (typeof args.search === 'string' && args.search.trim()) {
          query.search = args.search.trim();
        }
        const result = await deps.couponsService.findAll(query as any);
        return pagedResult(result, query, compactCoupon, 'cupones');
      }),
    },

    // ─── create_coupon (WRITE) ───────────────────────────────────
    {
      name: 'create_coupon',
      version: '1',
      domain: 'marketing',
      description:
        'Crea un cupón con código que el cliente puede canjear. Úsala para «crea el cupón NAVIDAD10» o «un código de 5.000 de descuento para este mes». No la uses para descuentos que se aplican solos (create_promotion) ni para probar uno que ya existe (validate_coupon). Requiere un código de 3 caracteres o más que no use otro cupón ni una promoción, nombre, tipo, valor mayor que cero (porcentaje máximo 100) y que la fecha inicial sea anterior a la final. Vale para todos los productos. Devuelve el id y lo que quedó guardado.',
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: 'Código único del cupón (3+ caracteres).',
          },
          name: { type: 'string', description: 'Nombre del cupón.' },
          discount_type: {
            type: 'string',
            enum: [...COUPON_DISCOUNT_TYPES],
            description: 'PERCENTAGE o FIXED_AMOUNT.',
          },
          discount_value: {
            type: 'number',
            description: 'Valor del descuento (mayor que cero).',
          },
          valid_from: {
            type: 'string',
            description: 'Vigencia desde (YYYY-MM-DD).',
          },
          valid_until: {
            type: 'string',
            description: 'Vigencia hasta (YYYY-MM-DD).',
          },
          description: { type: 'string', description: 'Descripción.' },
          min_purchase_amount: {
            type: 'number',
            description: 'Compra mínima (opcional).',
          },
          max_discount_amount: {
            type: 'number',
            description: 'Tope del descuento (opcional).',
          },
          max_uses: {
            type: 'number',
            description: 'Usos totales (opcional).',
          },
          max_uses_per_customer: {
            type: 'number',
            description: 'Usos por cliente (opcional).',
          },
          is_active: {
            type: 'boolean',
            description: 'Activo desde la creación (opcional).',
          },
        },
        required: [
          'code',
          'name',
          'discount_type',
          'discount_value',
          'valid_from',
          'valid_until',
        ],
      },
      requiredPermissions: [PERM_COUPON_CREATE],
      requiresConfirmation: true,
      preview: async (args) => {
        if (typeof args?.code !== 'string' || args.code.trim().length < 3) {
          return previewError(
            'Nuevo cupón',
            'El código del cupón debe tener al menos 3 caracteres.',
          );
        }
        if (typeof args?.name !== 'string' || args.name.trim().length < 2) {
          return previewError(
            'Nuevo cupón',
            'El nombre del cupón debe tener al menos 2 caracteres.',
          );
        }
        if (
          typeof args?.discount_type !== 'string' ||
          !(COUPON_DISCOUNT_TYPES as readonly string[]).includes(
            args.discount_type,
          )
        ) {
          return previewError(
            'Nuevo cupón',
            'El tipo de descuento debe ser PERCENTAGE (porcentaje) o FIXED_AMOUNT (valor fijo).',
          );
        }
        const value = Number(args?.discount_value);
        if (!Number.isFinite(value) || value <= 0) {
          return previewError(
            'Nuevo cupón',
            'El valor del descuento debe ser mayor que cero.',
          );
        }
        if (!isDateOnly(args?.valid_from) || !isDateOnly(args?.valid_until)) {
          return previewError(
            'Nuevo cupón',
            'Las fechas de vigencia (desde y hasta) deben ir como YYYY-MM-DD.',
          );
        }
        const deal =
          args.discount_type === 'PERCENTAGE' ? `${value}%` : `$${value}`;
        return {
          status: 'ok',
          target: `Nuevo cupón ${args.code.trim().toUpperCase()} (${deal})`,
          changes: [
            {
              field: 'code',
              label: 'Código',
              from: null,
              to: args.code.trim().toUpperCase(),
            },
            {
              field: 'discount',
              label: 'Descuento',
              from: null,
              to: `${args.discount_type} ${value}`,
            },
            {
              field: 'validity',
              label: 'Vigencia',
              from: args.valid_from,
              to: args.valid_until,
            },
          ],
          domain: 'marketing',
        };
      },
      handler: guard(async (args) => {
        if (typeof args?.code !== 'string' || args.code.trim().length < 3) {
          return {
            error: 'El código del cupón debe tener al menos 3 caracteres.',
            next_step: 'Pasa el código único del cupón.',
          };
        }
        const value = Number(args?.discount_value);
        if (!Number.isFinite(value) || value <= 0) {
          return {
            error: 'El valor del descuento debe ser mayor que cero.',
            next_step: 'Pasa el valor del descuento.',
          };
        }
        if (!isDateOnly(args?.valid_from) || !isDateOnly(args?.valid_until)) {
          return {
            error: 'Las fechas de vigencia (desde y hasta) deben ir como YYYY-MM-DD.',
            next_step: 'Pasa la vigencia del cupón.',
          };
        }
        const dto: Record<string, any> = {
          code: args.code.trim(),
          name: args.name,
          discount_type: args.discount_type,
          discount_value: value,
          valid_from: args.valid_from,
          valid_until: args.valid_until,
        };
        for (const key of [
          'description',
          'min_purchase_amount',
          'max_discount_amount',
          'max_uses',
          'max_uses_per_customer',
          'is_active',
        ]) {
          if (args?.[key] !== undefined && args?.[key] !== null) {
            dto[key] = args[key];
          }
        }
        const created = await deps.couponsService.create(dto as any);
        const row = created as unknown as Record<string, any>;
        return {
          resumen: `Cupón ${row.code ?? dto.code} creado.`,
          coupon_id: row.id,
          resultado: compactCoupon(row),
          ...(await readBack(
            () => deps.couponsService.findOne(row.id),
            (saved: any) => ({
              codigo: saved.code,
              tipo: saved.discount_type,
              valor: Number(saved.discount_value),
              activo: saved.is_active,
            }),
            'list_coupons',
          )),
        };
      }),
    },

    // ─── validate_coupon (READ) ──────────────────────────────────
    {
      name: 'validate_coupon',
      version: '1',
      domain: 'marketing',
      readOnly: true,
      description:
        'Calcula cuánto descontaría un cupón en una compra, sin gastar usos. Úsala para «¿sirve el cupón VERANO para una compra de 80.000?». No la uses para ver la lista de cupones (list_coupons) ni para aplicarlo al cobrar (se hace en el POS). Requiere el código y el subtotal; el cupón debe estar activo, vigente, con usos y cumplir su compra mínima. Devuelve el descuento y los límites, o por qué no aplica.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Código del cupón.' },
          cart_subtotal: {
            type: 'number',
            description: 'Subtotal del carrito (>= 0).',
          },
          customer_id: {
            type: 'number',
            description: 'ID del cliente (opcional).',
          },
          product_ids: {
            type: 'array',
            items: { type: 'number' },
            description: 'IDs de productos (opcional).',
          },
          category_ids: {
            type: 'array',
            items: { type: 'number' },
            description: 'IDs de categorías (opcional).',
          },
        },
        required: ['code', 'cart_subtotal'],
      },
      requiredPermissions: [PERM_COUPON_VALIDATE],
      handler: guard(async (args) => {
        if (typeof args?.code !== 'string' || !args.code.trim()) {
          return {
            error: 'Falta el código del cupón.',
            next_step: 'Pasa el código del cupón.',
          };
        }
        const subtotal = Number(args?.cart_subtotal);
        if (!Number.isFinite(subtotal) || subtotal < 0) {
          return {
            error: `El subtotal de la compra no es válido: ${String(args?.cart_subtotal)}.`,
            next_step: 'Pasa el subtotal del carrito (>= 0).',
          };
        }
        const dto: Record<string, any> = {
          code: args.code.trim(),
          cart_subtotal: subtotal,
        };
        if (args?.customer_id !== undefined) {
          const customer_id = toPositiveInt(args.customer_id);
          if (customer_id === null) {
            return {
              error: `El id del cliente no es válido: ${String(args.customer_id)}.`,
              next_step: 'Busca el cliente con find_customer u omítelo.',
            };
          }
          dto.customer_id = customer_id;
        }
        for (const key of ['product_ids', 'category_ids']) {
          if (args?.[key] !== undefined) {
            if (
              !Array.isArray(args[key]) ||
              !args[key].every((v: unknown) => toPositiveInt(v) !== null)
            ) {
              return {
                error: `La lista ${key === 'product_ids' ? 'de productos' : 'de categorías'} trae un id inválido.`,
                next_step: 'Pasa IDs numéricos u omite el campo.',
              };
            }
            dto[key] = args[key].map(Number);
          }
        }
        const result = await deps.couponsService.validate(dto as any);
        return result as unknown as Record<string, any>;
      }),
    },
  ];
}
