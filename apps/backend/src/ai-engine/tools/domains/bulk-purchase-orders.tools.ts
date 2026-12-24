import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { RequestContextService } from '../../../common/context/request-context.service';
import { resolvePurchaseLineTaxes } from '../../../common/money-kernel/purchase-line-taxes';
import { PurchaseOrdersService } from '../../../domains/store/orders/purchase-orders/purchase-orders.service';
import { CreatePurchaseOrderDto } from '../../../domains/store/orders/purchase-orders/dto/create-purchase-order.dto';
import {
  approvedState,
  asideNote,
  bulkPreviewError,
  describeAside,
  INTERRUPTED,
  isRefusal,
  listLabels,
  MAX_BULK_ITEMS,
  notApplied,
  pesos,
  plural,
  quantityText,
  SetAside,
  toNumberOrNull,
  toolError,
} from './bulk-write.helpers';
import { readBack } from './read-back';
import {
  cleanString,
  describeError,
  toPositiveInt,
  toValidatedDto,
} from './tool-write-helpers';

/**
 * Varias órdenes de compra en UNA aprobación: una por proveedor, todas en
 * borrador. La lista la dicta la persona o sale de lo que está por agotarse.
 *
 * Lo que se aprueba son cantidades y costos concretos, así que quedan firmados
 * con la propuesta: al aplicar no se vuelve a sugerir nada. Lo que mientras
 * tanto ya entró en otra orden se aparta, para no pedirlo dos veces.
 */

export interface BulkPurchaseOrderToolDeps {
  purchaseOrdersService: PurchaseOrdersService;
}

type Context = Awaited<
  ReturnType<PurchaseOrdersService['loadBulkPurchaseContextForAgent']>
>;
type LineTax = NonNullable<Context['last_costs'][number]['taxes']>[number];

const LABEL = 'Órdenes de compra';
const DOMAIN = 'purchasing';
const READ_STOCK = 'store:inventory:stock_levels:read';

interface PurchaseLine {
  key: string;
  productId: number;
  variantId: number | null;
  label: string;
  /** En unidad de compra, como la pide la orden. */
  quantity: number;
  unit: string | null;
  /** Cuántas unidades de inventario trae cada una. */
  factor: number;
  /** Costo por unidad de compra, sin impuestos. */
  price: number;
  /** Los que se suman al costo; `null` = nadie los ha confirmado. */
  taxes: LineTax[] | null;
  /** El costo sale del inventario y puede traer impuestos adentro. */
  referenceCost: boolean;
  /**
   * El costo del inventario por unidad de compra, cuando el de la última
   * compra se aleja mucho: pudo cambiar la unidad en que se compra.
   */
  oddAgainst: number | null;
  net: number;
  tax: number;
  /** Disponible hoy; solo cuando sale de lo que está por agotarse. */
  available: number | null;
  /** Órdenes sin terminar que ya traen el producto. */
  onOrder: Array<{ id: number; number: string }>;
}

interface PurchaseGroup {
  supplier: { id: number; name: string };
  lines: PurchaseLine[];
}

interface PurchasePlan {
  location: { id: number; name: string };
  groups: PurchaseGroup[];
  aside: SetAside[];
  /** Por agotarse que no cupieron en esta aprobación. */
  left: number;
}

type PlanResult =
  | { ok: true; plan: PurchasePlan }
  | { ok: false; message: string; nextStep?: string };

interface WantedLine {
  product_id: number;
  product_variant_id: number | null;
  supplier_id: number | null;
  /** `null`: la sugerida. */
  quantity: number | null;
  unit_price: number | null;
  /** `undefined`: los de la última compra a ese proveedor. */
  taxes?: LineTax[] | null;
  available: number | null;
  needed: number | null;
  /** La unidad que mostró la tarjeta: cantidad y costo solo valen en ella. */
  signed?: { unit: string | null; factor: number };
}

/** Lo firmado: exactamente lo que se va a pedir y lo ya pedido al proponerlo. */
interface ApprovedPurchase {
  location_id: number;
  lines: Array<
    [
      product: number,
      variant: number | null,
      supplier: number,
      quantity: number,
      price: number,
      taxes: LineTax[] | null,
      // Faltan en una tarjeta firmada antes de que se guardaran.
      unit?: string | null,
      factor?: number,
    ]
  >;
  on_order: Record<string, number[]>;
  /** Ya escrito y con tope: lo apartado puede ser miles. */
  aside: { count: number; text: string } | null;
}

const keyOf = (productId: number, variantId: number | null) =>
  `${productId}:${variantId ?? 0}`;

const CHECK_FIRST =
  'Las órdenes sin confirmar pudieron quedar guardadas: míralas con list_purchase_orders y NO las vuelvas a proponer hasta saber cuáles faltan.';

const round2 = (value: number) => Math.round(value * 100) / 100;
/** El costo unitario se guarda con cuatro decimales; los totales, con dos. */
const round4 = (value: number) => Math.round(value * 10_000) / 10_000;
const costText = (value: number) => `$${quantityText(value)}`;

/**
 * Desde cuántas veces de diferencia se pide confirmar el costo. Cambiar de
 * unidad lo mueve al menos al doble (libra y kilo); 1,5 lo alcanza a ver aunque
 * el costo del inventario traiga el IVA adentro.
 */
const ODD_COST_RATIO = 1.5;

/** Neto, impuestos y total, redondeados como los guarda la orden. */
function totalsOf(lines: readonly PurchaseLine[]) {
  const net = round2(lines.reduce((sum, line) => sum + line.net, 0));
  const tax = round2(lines.reduce((sum, line) => sum + line.tax, 0));
  return { net, tax, total: round2(net + tax) };
}

/** «$1.000 + $190 de impuestos = $1.190», o solo el valor si no hay. */
function totalsText(lines: readonly PurchaseLine[]): string {
  const { net, tax, total } = totalsOf(lines);
  return tax
    ? `${pesos(net)} + ${pesos(tax)} de impuestos = ${pesos(total)}`
    : pesos(total);
}

/** El IVA que dijo la persona, en porcentaje; `0` es «sin impuesto». */
const saidTax = (rate: number): LineTax[] =>
  rate > 0 ? [{ tax_type: 'iva', calc_mode: 'percent', tax_rate: rate }] : [];

const taxText = (tax: LineTax) =>
  tax.calc_mode === 'fixed_per_unit'
    ? `${tax.tax_type.toUpperCase()} ${pesos(tax.fixed_amount_per_unit ?? 0)} por unidad`
    : `${tax.tax_type.toUpperCase()} ${quantityText(tax.tax_rate ?? 0)} %`;

/** ¿Es un porcentaje? 0,19 sería un IVA de 0,19 %: casi siempre un error. */
const isPercent = (rate: number) => rate === 0 || (rate >= 1 && rate <= 100);

const allLines = (plan: PurchasePlan) =>
  plan.groups.flatMap((group) => group.lines);

/** Lo que la persona puede cambiar en un borrador, además de sus líneas. */
const DRAFT_FIELDS = [
  'supplier_id',
  'location_id',
  'expected_date',
  'order_type',
  'notes',
  'internal_notes',
  'payment_terms',
  'payment_plan',
  'payment_due_date',
  'shipping_method',
  'shipping_cost',
  'shipping_cost_allocation',
  'discount_amount',
  'supplier_invoice_number',
  'supplier_invoice_date',
  'total_amount',
];
const LINE_FIELDS = [
  'product_id',
  'product_variant_id',
  'quantity_ordered',
  'unit_price_net',
  'discount_amount',
  'tax_amount',
  'notes',
  'batch_number',
  'manufacturing_date',
  'expiration_date',
];

/**
 * Huella de la orden recién creada: si al deshacer es otra, alguien trabajó en
 * ese borrador. `updated_at` no sirve: editar la orden no lo mueve.
 */
function fingerprint(order: Record<string, any>): string {
  const pick = (row: Record<string, any>, fields: string[]) =>
    fields.map((field) => String(row[field] ?? ''));
  return createHash('sha256')
    .update(
      JSON.stringify([
        pick(order, DRAFT_FIELDS),
        (order.purchase_order_items as any[])
          .map((row) => JSON.stringify(pick(row, LINE_FIELDS)))
          .sort(),
      ]),
    )
    .digest('hex')
    .slice(0, 12);
}

function canReadStock(): boolean {
  const context = RequestContextService.getContext();
  if (!context) return false;
  if (context.is_super_admin) return true;
  const held = context.permissions?.length
    ? context.permissions
    : (context.roles ?? []);
  return held.includes(READ_STOCK);
}

/** ¿Falló solo porque el número de la orden ya existía? */
function isOrderNumberTaken(error: unknown): boolean {
  const e = error as {
    code?: string;
    meta?: {
      target?: unknown;
      driverAdapterError?: { cause?: { constraint?: unknown } };
    };
  } | null;
  return (
    e?.code === 'P2002' &&
    JSON.stringify([
      e.meta?.target,
      e.meta?.driverAdapterError?.cause?.constraint,
    ]).includes('order_number')
  );
}

function planLine(
  context: Context,
  wanted: WantedLine,
  /** IVA para lo que no trae uno propio ni de su última compra. */
  defaultTax: number | null,
): { supplierId: number; line: PurchaseLine } | SetAside {
  const product = context.products.find((row) => row.id === wanted.product_id);
  if (!product) {
    return {
      label: `Producto ${wanted.product_id || 'sin id'}`,
      reason: 'no se encontró en esta tienda',
    };
  }
  const variants: any[] = product.product_variants ?? [];
  const variant = variants.find((row) => row.id === wanted.product_variant_id);
  const base = product.sku ? `${product.name} (${product.sku})` : product.name;
  const label = variant
    ? `${base} — ${variant.name ?? variant.sku ?? `variante ${variant.id}`}`
    : String(base);
  const aside = (reason: string): SetAside => ({ label, reason });

  if (product.state === 'archived') return aside('está archivado');
  if (wanted.product_variant_id && !variant) {
    return aside(
      `la variante ${wanted.product_variant_id} no es de este producto`,
    );
  }
  if (variants.length && !variant) {
    return aside(
      `falta decir cuál variante (${variants
        .slice(0, 10)
        .map((row) => `${row.name ?? row.sku ?? 'variante'}, id ${row.id}`)
        .join('; ')})`,
    );
  }
  if (product.uom_block) {
    return aside(
      'no tiene bien configurada su unidad de compra, y así no se podría recibir',
    );
  }

  const links = context.supplier_links.filter(
    (row) => row.product_id === product.id,
  );
  const supplierId = wanted.supplier_id ?? links[0]?.supplier_id ?? null;
  if (!supplierId) return aside('no tiene proveedor: falta decir a cuál pedirlo');
  const supplier = context.suppliers.find((row) => row.id === supplierId);
  if (!supplier) {
    return aside(`el proveedor ${supplierId} no se encontró en esta tienda`);
  }
  if (supplier.state !== 'active') {
    return aside(`su proveedor ${supplier.name} no está activo`);
  }
  const link = links.find((row) => row.supplier_id === supplierId);

  const factor = Number(product.purchase_factor ?? 1);
  let { quantity } = wanted;
  if (quantity === null && wanted.needed !== null) {
    // Lo que falta está en unidades de inventario; la orden pide cajas o kilos.
    quantity = Math.max(
      Math.ceil(wanted.needed / factor),
      link?.min_order_qty ?? 1,
    );
  }
  if (quantity === null || !Number.isInteger(quantity) || quantity < 1) {
    return aside('la cantidad debe ser un número entero mayor que cero');
  }

  const variantId = variant ? variant.id : null;
  const bought = context.last_costs.filter(
    (row) =>
      row.product_id === product.id &&
      (row.product_variant_id ?? null) === variantId,
  );
  const last = bought.find((row) => row.supplier_id === supplierId);
  // Sin costo de este proveedor, el neto de la última compra a cualquier otro:
  // el costo del inventario puede traer el IVA adentro y se sumaría dos veces.
  const agreed = link?.cost_per_unit ? link.cost_per_unit * factor : null;
  const fromPurchase =
    last?.unit_price ??
    (agreed === null
      ? bought.find((row) => row.unit_price !== null)?.unit_price
      : null) ??
    null;
  const net = wanted.unit_price ?? fromPurchase ?? agreed;
  const stored =
    toNumberOrNull(variant?.cost_price) || toNumberOrNull(product.cost_price);
  const price = net ?? (stored ? stored * factor : null);
  if (price === null) return aside('no tiene costo registrado: falta decirlo');
  if (price < 0) return aside('el costo no puede ser negativo');
  // La compra no guarda en qué unidad se hizo: si después cambió, su costo
  // (por bulto) se leería como el de la unidad de hoy (por kilo).
  const inStock = stored ? stored * factor : null;
  const oddAgainst =
    wanted.unit_price === null &&
    fromPurchase !== null &&
    inStock !== null &&
    Math.max(fromPurchase / inStock, inStock / fromPurchase) >= ODD_COST_RATIO
      ? round4(inStock)
      : null;

  const taxes =
    wanted.taxes !== undefined
      ? wanted.taxes
      : (last?.taxes ?? (defaultTax === null ? null : saidTax(defaultTax)));
  // El mismo cálculo con el que la orden guarda sus totales.
  const amounts = resolvePurchaseLineTaxes({
    unit_price: round4(price),
    quantity,
    prices_include_tax: false,
    taxes: (taxes ?? []).map(({ tax_rate, ...tax }) => ({
      ...tax,
      rate: tax_rate,
    })),
  });

  const seen = new Map(
    context.on_order
      .filter(
        (row) =>
          row.product_id === product.id &&
          (row.product_variant_id ?? null) === variantId,
      )
      .map((row) => [row.purchase_order_id, row.order_number]),
  );
  return {
    supplierId,
    line: {
      key: keyOf(product.id, variantId),
      productId: product.id,
      variantId,
      label,
      quantity,
      unit: product.purchase_uom?.code ?? null,
      factor,
      price: round4(price),
      taxes,
      referenceCost: net === null && taxes?.length !== 0,
      oddAgainst,
      net: amounts.net_total,
      tax: amounts.tax_total,
      available: wanted.available,
      onOrder: [...seen].map(([id, number]) => ({ id, number })),
    },
  };
}

export function createBulkPurchaseOrderTools(
  deps: BulkPurchaseOrderToolDeps,
): RegisteredTool[] {
  const { purchaseOrdersService } = deps;

  async function resolvePlan(
    args: Record<string, any>,
    storeId: number | undefined,
    approved: ApprovedPurchase | null,
  ): Promise<PlanResult> {
    const fail = (message: string, nextStep?: string): PlanResult => ({
      ok: false,
      message,
      nextStep,
    });
    if (!storeId) {
      return fail(
        'Sin tienda en contexto: las órdenes de compra se crean siempre dentro de una tienda.',
      );
    }
    const items: any[] = Array.isArray(args.items) ? args.items : [];
    const fromLowStock = !approved && args.from_low_stock === true;
    if (!approved && !items.length === !fromLowStock) {
      return fail(
        'Di qué pedir: items (la lista) o from_low_stock: true (lo que está por agotarse), uno de los dos.',
      );
    }
    if (items.length > MAX_BULK_ITEMS) {
      return fail(
        `Caben hasta ${MAX_BULK_ITEMS} productos por aprobación y llegaron ${items.length}.`,
        `Parte la lista en grupos de ${MAX_BULK_ITEMS} y propón el primero.`,
      );
    }
    if (fromLowStock && !canReadStock()) {
      return fail(
        'Tu rol no permite ver las existencias, así que no puedo calcular qué está por agotarse.',
        'Pide la lista de productos y cantidades, o el permiso a quien administra los usuarios.',
      );
    }

    const defaultTax = toNumberOrNull(args.tax_rate);
    const oddTax = [defaultTax, ...items.map((i) => toNumberOrNull(i?.tax_rate))]
      .find((rate) => rate !== null && !isPercent(rate));
    if (!approved && oddTax != null) {
      return fail(
        `El IVA va en porcentaje, de 1 a 100 (19 es 19 %), o 0 si no tiene; llegó ${oddTax}.`,
      );
    }

    const onlySupplier = toPositiveInt(args.supplier_id);
    let wanted: WantedLine[] = approved
      ? approved.lines.map(
          ([
            product_id,
            product_variant_id,
            supplier_id,
            quantity,
            price,
            taxes,
            unit,
            factor,
          ]) => ({
            product_id,
            product_variant_id,
            supplier_id,
            quantity,
            unit_price: price,
            taxes,
            available: null,
            needed: null,
            ...(unit !== undefined &&
              factor !== undefined && { signed: { unit, factor } }),
          }),
        )
      : items.map((item) => ({
          taxes:
            toNumberOrNull(item?.tax_rate) === null
              ? undefined
              : saidTax(Number(item.tax_rate)),
          product_id: toPositiveInt(item?.product_id) ?? 0,
          product_variant_id: toPositiveInt(item?.product_variant_id),
          supplier_id: toPositiveInt(item?.supplier_id) ?? onlySupplier,
          quantity: toNumberOrNull(item?.quantity),
          unit_price: toNumberOrNull(item?.unit_price),
          available: null,
          needed: null,
        }));

    const context = await purchaseOrdersService.loadBulkPurchaseContextForAgent({
      product_ids: wanted.map((row) => row.product_id).filter(Boolean),
      supplier_ids: [
        ...wanted.map((row) => row.supplier_id),
        onlySupplier,
      ].filter((id): id is number => !!id),
      ...(fromLowStock && {
        low_stock: { category_id: toPositiveInt(args.category_id) },
      }),
    });

    const askedLocation = approved?.location_id ?? args.location_id;
    const location = askedLocation
      ? context.locations.find((row) => row.id === Number(askedLocation))
      : (context.locations.find((row) => row.is_default) ??
        (context.locations.length === 1 ? context.locations[0] : undefined));
    if (!location) {
      const options = context.locations
        .map((row) => `${row.name} (id ${row.id})`)
        .join('; ');
      return fail(
        askedLocation
          ? `La bodega ${askedLocation} no existe o no está activa en esta tienda.`
          : 'Falta saber en qué bodega se recibe la mercancía.',
        options
          ? `Pregunta en cuál y pasa su location_id: ${options}.`
          : 'La tienda no tiene bodegas activas: hay que crear una primero.',
      );
    }
    if (onlySupplier && !context.suppliers.some((r) => r.id === onlySupplier)) {
      return fail(
        `El proveedor ${onlySupplier} no existe en esta tienda.`,
        'Búscalo con find_supplier.',
      );
    }

    if (fromLowStock) {
      wanted = context.low_stock.map((row) => ({
        product_id: row.product_id,
        product_variant_id: row.product_variant_id,
        supplier_id: null,
        quantity: null,
        unit_price: null,
        available: row.available,
        needed: row.needed,
      }));
      if (onlySupplier) {
        const main = new Map<number, number>();
        for (const link of context.supplier_links) {
          if (!main.has(link.product_id)) {
            main.set(link.product_id, link.supplier_id);
          }
        }
        wanted = wanted.filter(
          (row) => main.get(row.product_id) === onlySupplier,
        );
      }
      if (!wanted.length) {
        return fail(
          `No hay productos por agotarse${onlySupplier ? ' de ese proveedor' : ''}: no hace falta pedir nada.`,
        );
      }
    }

    const plan: PurchasePlan = {
      location,
      groups: [],
      aside: [],
      left: 0,
    };
    const times = new Map<string, number>();
    const wantedKey = (row: WantedLine) =>
      keyOf(row.product_id, row.product_variant_id);
    for (const row of wanted) {
      times.set(wantedKey(row), (times.get(wantedKey(row)) ?? 0) + 1);
    }
    const groups = new Map<number, PurchaseGroup>();
    let count = 0;
    for (const row of wanted) {
      const outcome = planLine(context, row, defaultTax);
      if ('reason' in outcome) {
        plan.aside.push(outcome);
        continue;
      }
      const { line, supplierId } = outcome;
      const { signed } = row;
      if (signed && (signed.unit !== line.unit || signed.factor !== line.factor)) {
        plan.aside.push({
          label: line.label,
          reason:
            'cambió su unidad de compra después de la propuesta: la cantidad y el costo ya no significan lo mismo',
        });
        continue;
      }
      if ((times.get(wantedKey(row)) ?? 0) > 1) {
        if (!plan.aside.some((entry) => entry.label === line.label)) {
          plan.aside.push({
            label: line.label,
            reason: 'viene repetido en la lista',
          });
        }
        continue;
      }
      const known = approved?.on_order[line.key] ?? [];
      const added = line.onOrder.filter(({ id }) => !known.includes(id));
      // Lo sugerido nunca repite; lo que dictó la persona solo se le avisa.
      if (added.length && (fromLowStock || approved)) {
        plan.aside.push({
          label: line.label,
          reason: `ya viene en ${added.map(({ number }) => number).join(', ')}`,
        });
        continue;
      }
      if (count >= MAX_BULK_ITEMS) {
        plan.left += 1;
        continue;
      }
      count += 1;
      const group = groups.get(supplierId) ?? {
        supplier: context.suppliers.find((entry) => entry.id === supplierId)!,
        lines: [],
      };
      group.lines.push(line);
      groups.set(supplierId, group);
    }
    plan.groups = [...groups.values()].sort((a, b) =>
      a.supplier.name.localeCompare(b.supplier.name, 'es'),
    );
    if (!plan.groups.length) {
      return fail(
        `No hay nada para pedir. ${describeAside(plan.aside)}.`,
        'Aclara estas dudas con la persona en un solo mensaje y vuelve a llamar una vez con la lista completa.',
      );
    }
    return { ok: true, plan };
  }

  function buildDto(
    plan: PurchasePlan,
    group: PurchaseGroup,
    args: Record<string, any>,
  ) {
    return toValidatedDto(CreatePurchaseOrderDto, {
      supplier_id: group.supplier.id,
      location_id: plan.location.id,
      items: group.lines.map((line) => ({
        product_id: line.productId,
        ...(line.variantId && { product_variant_id: line.variantId }),
        quantity: line.quantity,
        unit_price: line.price,
        prices_include_tax: false,
        // Sin confirmar va sin tarifa: la orden queda con el dato pendiente.
        ...(line.taxes?.length
          ? { taxes: line.taxes }
          : line.taxes && { tax_rate: 0 }),
      })),
      ...(cleanString(args.expected_date) && {
        expected_date: cleanString(args.expected_date),
      }),
      ...(cleanString(args.notes) && { notes: cleanString(args.notes) }),
    });
  }

  function previewOf(
    plan: PurchasePlan,
    args: Record<string, any>,
  ): ToolPreview {
    const lines = allLines(plan);
    const repeated = lines.filter((line) => line.onOrder.length);
    const free = lines.filter((line) => line.price === 0);
    const untaxed = lines.filter((line) => line.taxes === null);
    const reference = lines.filter((line) => line.referenceCost);
    const odd = lines.filter((line) => line.oddAgainst !== null);
    const { net, tax, total } = totalsOf(lines);
    const warnings = [
      odd.length
        ? `⚠ Costo por confirmar (${odd.length}): ${listLabels(
            odd.map(
              (line) =>
                `${line.label} (última compra ${costText(line.price)}, inventario ${costText(line.oddAgainst!)}${line.unit ? ` por ${line.unit}` : ''})`,
            ),
          )}. Se alejan mucho: pudo cambiar la unidad en que se compra. Confirma el costo antes de aprobar.`
        : null,
      reference.length
        ? `⚠ Costo de referencia (${reference.length}): ${listLabels(reference.map((line) => line.label))}. No hay una compra anterior con su costo; sale del inventario y puede traer impuestos incluidos. Confirma el costo sin impuestos antes de aprobar.`
        : null,
      untaxed.length
        ? `⚠ Sin impuesto confirmado (${untaxed.length}): ${listLabels(untaxed.map((line) => line.label))}. Van sin IVA; si el proveedor lo cobra, dilo antes de aprobar o corrige el borrador antes de recibir: al recibir ya no se cambia y la deuda quedaría corta.`
        : null,
      repeated.length
        ? `⚠ Ya vienen en otra orden sin terminar: ${repeated
            .map(
              (line) =>
                `${line.label} (${line.onOrder.map(({ number }) => number).join(', ')})`,
            )
            .join('; ')}.`
        : null,
      free.length
        ? `⚠ Van con costo 0: ${free.map((line) => line.label).join(', ')}.`
        : null,
      plan.left
        ? `Quedan ${plan.left} por agotarse para otra tanda: caben ${MAX_BULK_ITEMS} por aprobación.`
        : null,
      asideNote(plan.aside),
    ].filter((note): note is string => note !== null);
    const orders = plural(
      plan.groups.length,
      'orden de compra en borrador',
      'órdenes de compra en borrador',
    );
    return {
      status: warnings.length ? 'warning' : 'ok',
      target: orders,
      label: `Crear ${orders}`,
      changes: plan.groups.flatMap((group) => [
        {
          field: `supplier:${group.supplier.id}`,
          label: `Orden para ${group.supplier.name}`,
          from: null,
          to: `${plural(group.lines.length, 'producto', 'productos')}, ${totalsText(group.lines)}`,
        },
        ...group.lines.map((line) => ({
          field: `line:${group.supplier.id}:${line.key}`,
          label: line.label,
          from:
            line.available === null
              ? null
              : `Quedan ${quantityText(line.available)}`,
          to: `Pedir ${quantityText(line.quantity)}${line.unit ? ` ${line.unit}` : ''} × ${costText(line.price)} = ${pesos(line.net)}${
            line.taxes === null
              ? ' (impuesto sin confirmar)'
              : line.taxes.length
                ? ` + ${line.taxes.map(taxText).join(' + ')} = ${pesos(totalsOf([line]).total)}`
                : ' (sin impuesto)'
          }`,
        })),
      ]),
      message: [
        `Se reciben en ${plan.location.name}. Subtotal ${pesos(net)}, impuestos ${pesos(tax)}, total ${pesos(total)}.${cleanString(args.expected_date) ? ` Entrega esperada: ${cleanString(args.expected_date)}.` : ''} Quedan en borrador: aprobarlas y recibirlas es otro paso.`,
        ...warnings,
      ].join(' '),
      domain: DOMAIN,
      affectedRecords: lines.length,
      approvedState: {
        location_id: plan.location.id,
        lines: plan.groups.flatMap((group) =>
          group.lines.map((line): ApprovedPurchase['lines'][number] => [
            line.productId,
            line.variantId,
            group.supplier.id,
            line.quantity,
            line.price,
            line.taxes,
            line.unit,
            line.factor,
          ]),
        ),
        on_order: Object.fromEntries(
          repeated.map((line) => [line.key, line.onOrder.map(({ id }) => id)]),
        ),
        aside: plan.aside.length
          ? { count: plan.aside.length, text: describeAside(plan.aside) }
          : null,
      } satisfies ApprovedPurchase as Record<string, unknown>,
    };
  }

  /**
   * El número de la orden lleva tres cifras al azar por día: con varias
   * seguidas puede salir uno usado. Ese choque revierte la orden completa, así
   * que repetirla es seguro.
   */
  async function createWithFreeNumber(dto: CreatePurchaseOrderDto) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await purchaseOrdersService.create(dto);
      } catch (error) {
        if (attempt >= 5 || !isOrderNumberTaken(error)) throw error;
      }
    }
  }

  /**
   * De las que se cayeron, las que sí alcanzaron a guardarse. Tiene que ser un
   * borrador nuevo con el mismo proveedor, bodega, cantidades y costos: uno que
   * otra persona hizo al tiempo no es este.
   */
  async function findSaved(
    plan: PurchasePlan,
    groups: PurchaseGroup[],
    createdIds: number[],
  ): Promise<Map<PurchaseGroup, number>> {
    const found = new Map<PurchaseGroup, number>();
    const lineText = (key: string, quantity: number, price: number) =>
      `${key}:${quantity}:${round4(price)}`;
    try {
      const { on_order } = await purchaseOrdersService.loadBulkPurchaseContextForAgent({
        product_ids: groups.flatMap((group) =>
          group.lines.map((line) => line.productId),
        ),
        supplier_ids: groups.map((group) => group.supplier.id),
      });
      const taken = new Set(createdIds);
      for (const group of groups) {
        const known = new Set(
          group.lines.flatMap((line) => line.onOrder.map(({ id }) => id)),
        );
        const keys = new Set(group.lines.map((line) => line.key));
        const candidates = new Set(
          on_order
            .filter((row) => keys.has(keyOf(row.product_id, row.product_variant_id)))
            .map((row) => row.purchase_order_id)
            .filter((id) => !known.has(id) && !taken.has(id)),
        );
        const wanted = group.lines
          .map((line) => lineText(line.key, line.quantity, line.price))
          .sort()
          .join();
        for (const id of candidates) {
          const order = await purchaseOrdersService.findOne(id);
          const saved = order.purchase_order_items
            .map((row) =>
              lineText(
                keyOf(row.product_id, row.product_variant_id),
                Number(row.quantity_ordered),
                Number(row.unit_price_net ?? row.unit_cost),
              ),
            )
            .sort()
            .join();
          if (
            order.status === 'draft' &&
            order.supplier_id === group.supplier.id &&
            order.location_id === plan.location.id &&
            saved === wanted
          ) {
            found.set(group, id);
            taken.add(id);
            break;
          }
        }
      }
    } catch {
      // Tampoco se pudo leer: lo que falte sigue sin confirmar.
    }
    return found;
  }

  /** NO es atómico: cada orden se guarda aparte y se dice cuál no quedó. */
  async function applyPlan(
    plan: PurchasePlan,
    args: Record<string, any>,
    /** Lo que ya se había apartado en la tarjeta. */
    before: ApprovedPurchase['aside'],
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const asideCount = plan.aside.length + (before?.count ?? 0);
    const asideText = [before?.text, describeAside(plan.aside)]
      .filter(Boolean)
      .join('. ');
    const created: Array<{ id: number; group: PurchaseGroup }> = [];
    const failed: SetAside[] = [];
    // Una falla que no sea un rechazo pudo alcanzar a guardar.
    const fallen: Array<SetAside & { group: PurchaseGroup }> = [];
    for (const group of plan.groups) {
      const label = `Orden para ${group.supplier.name}`;
      if (signal?.aborted) {
        failed.push({ label, reason: INTERRUPTED });
        continue;
      }
      try {
        const checked = buildDto(plan, group, args);
        if (!checked.ok) throw new BadRequestException(checked.message);
        const order = await createWithFreeNumber(checked.dto);
        created.push({ id: order.id, group });
      } catch (error) {
        const reason = describeError(error).message;
        if (isRefusal(error)) failed.push({ label, reason });
        else fallen.push({ label, reason, group });
      }
    }
    const unsure: SetAside[] = [];
    if (fallen.length) {
      const saved = await findSaved(
        plan,
        fallen.map(({ group }) => group),
        created.map(({ id }) => id),
      );
      for (const { label, reason, group } of fallen) {
        const id = saved.get(group);
        if (id) created.push({ id, group });
        else unsure.push({ label, reason });
      }
    }
    if (!created.length) {
      return unsure.length
        ? toolError(
            `No pude confirmar si se crearon ${plural(unsure.length, 'orden', 'órdenes')}. ${describeAside(unsure)}.${failed.length ? ` No se crearon: ${describeAside(failed)}.` : ''}`,
            CHECK_FIRST,
          )
        : notApplied(
            `No se creó ninguna orden. ${describeAside(failed)}.`,
            'Explica la razón; no repitas la misma propuesta sin corregirla.',
          );
    }
    const untaxed = created
      .flatMap(({ group }) => group.lines)
      .filter((line) => line.taxes === null);
    const orders: Array<Record<string, unknown>> = [];
    const prints: Record<string, string> = {};
    for (const { id, group } of created) {
      orders.push({
        purchase_order_id: id,
        proveedor: group.supplier.name,
        ...(await readBack(
          () => purchaseOrdersService.findOne(id),
          (saved) => {
            prints[id] = fingerprint(saved);
            return {
              numero: saved.order_number,
              estado: saved.status,
              productos: saved.purchase_order_items.length,
              total: Number(saved.total_amount ?? 0),
            };
          },
          'get_purchase_order',
        )),
      });
    }
    return JSON.stringify({
      // De primeros a propósito: `undo` los lee aunque la respuesta se recorte.
      purchase_order_ids: created.map(({ id }) => id),
      huellas: prints,
      summary: [
        `${created.length} de ${plural(plan.groups.length, 'orden quedó creada', 'órdenes quedaron creadas')} en borrador`,
        failed.length ? `${failed.length} no se crearon` : '',
        unsure.length ? `${unsure.length} sin confirmar` : '',
        asideCount ? `${asideCount} se apartaron` : '',
      ]
        .filter(Boolean)
        .join('; ')
        .concat('.'),
      ordenes: orders,
      ...(failed.length && { fallaron: describeAside(failed) }),
      ...(unsure.length && { sin_confirmar: describeAside(unsure) }),
      ...(asideCount && { apartados: asideText }),
      ...(untaxed.length && {
        sin_impuesto_confirmado: listLabels(untaxed.map((line) => line.label)),
      }),
      next_step:
        `Cuenta las órdenes creadas y lo que quedó por fuera.${untaxed.length ? ' Di cuáles van sin impuesto confirmado y pregunta si el proveedor cobra IVA ANTES de aprobar o recibir; se corrige en el borrador con manage_purchase_orders.' : ''} Se aprueban o reciben con approve_receive_purchase_order, solo si la persona lo pide.${unsure.length ? ` ${CHECK_FIRST}` : ''}`,
    });
  }

  return [
    {
      name: 'create_purchase_orders',
      version: '1',
      domain: DOMAIN,
      requiresConfirmation: true,
      revalidatesRows: true,
      description:
        'Arma de una vez las órdenes de compra de hasta 100 productos, una por proveedor, todas en borrador. Úsala para «pide lo que se está agotando», «hazme los pedidos de la semana» o una lista de productos de varios proveedores. No la uses para editar o cancelar una orden (manage_purchase_orders) ni para recibir mercancía (approve_receive_purchase_order). Requiere from_low_stock: true, o items con product_id y cantidad; proveedor, costo, impuestos y bodega se completan con lo que la tienda ya tiene (si no hay proveedor vinculado, el de la última compra). Devuelve cada orden con su número y total con impuestos; avisa cuáles van sin impuesto confirmado; aparta lo que no tiene proveedor o costo, y lo que ya viene en camino. Propónla como ÚNICO paso de propose_write_batch: así la tarjeta ofrece Deshacer.',
      parameters: {
        type: 'object',
        properties: {
          from_low_stock: {
            type: 'boolean',
            description:
              'true: pide lo que está en su mínimo o por debajo, con la cantidad de reorden de cada producto.',
          },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BULK_ITEMS,
            description:
              'La lista completa, en vez de from_low_stock. Se reparte sola por proveedor.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number' },
                product_variant_id: {
                  type: 'number',
                  description: 'Obligatorio si el producto tiene variantes.',
                },
                quantity: {
                  type: 'number',
                  description:
                    'Entero, en la unidad en que se compra (cajas, kilos).',
                },
                unit_price: {
                  type: 'number',
                  description:
                    'Costo sin impuestos. Si falta, el último que cobró ese proveedor.',
                },
                supplier_id: {
                  type: 'number',
                  description:
                    'Si falta, su proveedor preferido o el de su última compra.',
                },
                tax_rate: {
                  type: 'number',
                  description:
                    'Porcentaje de IVA (19 = 19 %; 0 = sin impuesto). Reemplaza los impuestos de la última compra a ese proveedor, que son los que se usan si falta.',
                },
              },
              required: ['product_id', 'quantity'],
            },
          },
          supplier_id: {
            type: 'number',
            description:
              'Con from_low_stock, solo lo de ese proveedor; con items, el proveedor de todos.',
          },
          tax_rate: {
            type: 'number',
            description:
              'Porcentaje de IVA solo para los que no tienen impuesto propio ni de una compra anterior. Pásalo cuando la persona lo diga; no lo supongas.',
          },
          category_id: {
            type: 'number',
            description: 'Con from_low_stock, solo esa categoría.',
          },
          location_id: {
            type: 'number',
            description:
              'Bodega donde se recibe. Si falta, la principal de la tienda.',
          },
          expected_date: {
            type: 'string',
            description: 'Entrega esperada (YYYY-MM-DD).',
          },
          notes: { type: 'string', description: 'Nota para todas.' },
        },
      },
      discovery: {
        examples: [
          {
            intent: 'Pedir a cada proveedor lo que está por agotarse',
            arguments: { from_low_stock: true },
          },
        ],
        dependencies: ['find_products', 'find_supplier'],
      },
      // Cancelar va incluido porque es lo que hace «Deshacer».
      requiredPermissions: [
        'store:orders:purchase_orders:create',
        'store:orders:purchase_orders:cancel',
      ],
      preview: async (args, context): Promise<ToolPreview> => {
        const resolved = await resolvePlan(args, context.store_id, null);
        if (!resolved.ok) {
          return bulkPreviewError(
            LABEL,
            DOMAIN,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
          );
        }
        for (const group of resolved.plan.groups) {
          const checked = buildDto(resolved.plan, group, args);
          if (!checked.ok) return bulkPreviewError(LABEL, DOMAIN, checked.message);
        }
        return previewOf(resolved.plan, args);
      },
      handler: async (args, context) => {
        try {
          const approved = approvedState<ApprovedPurchase>(args);
          const resolved = await resolvePlan(args, context.store_id, approved);
          if (!resolved.ok) {
            return notApplied(resolved.message, resolved.nextStep);
          }
          return await applyPlan(
            resolved.plan,
            args,
            approved?.aside ?? null,
            context.signal,
          );
        } catch (error) {
          return toolError(
            `No se pudieron crear las órdenes: ${describeError(error).message}`,
            'Comprueba con list_purchase_orders si alguna alcanzó a crearse antes de volver a proponer.',
          );
        }
      },
      compensate: {
        label: 'Cancelar las órdenes creadas',
        capture: async () => ({ cancel_created: true }),
        undo: async ({ handlerOutput }) => {
          const ids = (
            /"purchase_order_ids":\[([\d,]+)\]/.exec(handlerOutput)?.[1] ?? ''
          )
            .split(',')
            .filter(Boolean)
            .map(Number);
          const prints: Record<string, string> = JSON.parse(
            /"huellas":(\{[^}]*\})/.exec(handlerOutput)?.[1] ?? '{}',
          );
          const cancelled: string[] = [];
          const kept: string[] = [];
          for (const id of ids) {
            let number = String(id);
            try {
              const order = await purchaseOrdersService.findOne(id);
              number = order.order_number;
              // Aprobada, recibida o abonada: ya no es el borrador del lote.
              if (order.status !== 'draft' || order.payment_status !== 'unpaid') {
                kept.push(`${number} (ya no era un borrador sin pagos)`);
                continue;
              }
              if (prints[id] !== fingerprint(order)) {
                kept.push(
                  prints[id]
                    ? `${number} (la editaron después)`
                    : `${number} (no pude comprobar si la editaron)`,
                );
                continue;
              }
              await purchaseOrdersService.cancel(id, 'Deshecho desde Vex');
              cancelled.push(number);
            } catch (error) {
              kept.push(`${number} (${describeError(error).message})`);
            }
          }
          if (!cancelled.length) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
              `No cancelé ninguna orden: ${kept.join('; ') || 'ya no existen'}.`,
            );
          }
          return `${plural(cancelled.length, 'orden cancelada', 'órdenes canceladas')}.${kept.length ? ` Siguen igual: ${kept.join('; ')}.` : ''}`;
        },
      },
    },
  ];
}
