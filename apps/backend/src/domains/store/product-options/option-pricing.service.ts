import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { ProductOptionsService } from './product-options.service';

/** Snapshot congelado que se guarda en `order_item_options`. */
export interface OrderItemOptionSnapshot {
  option_id: number;
  group_name: string;
  option_name: string;
  scope: 'per_unit' | 'per_line';
  price_delta: Prisma.Decimal;
  component_type: 'ingredient' | 'recipe' | 'product';
  component_product_id: number;
  component_variant_id: number | null;
  quantity: Prisma.Decimal;
  uom: string | null;
  /** Nota de la adición elegida (POS); ausente si no se escribió. */
  note?: string | null;
}

export interface ResolvedOptions {
  /** Suma a aplicar sobre el precio UNITARIO de la línea. */
  unit_price_delta: Prisma.Decimal;
  snapshots: OrderItemOptionSnapshot[];
}

interface GroupRules {
  id: number;
  name: string;
  min_select: number;
  max_select: number;
  is_required: boolean;
  scope: 'per_unit' | 'per_line';
  options: Array<{
    id: number;
    name: string;
    price_delta: Prisma.Decimal;
    component_type: 'ingredient' | 'recipe' | 'product';
    component_product_id: number;
    component_variant_id: number | null;
    quantity: Prisma.Decimal;
    uom: string | null;
  }>;
}

/** QUI-1396: lo leído una vez y compartido entre las líneas de una petición. */
export interface OptionResolveMemo {
  enabled?: Promise<boolean>;
}

const EMPTY: ResolvedOptions = { unit_price_delta: new Prisma.Decimal(0), snapshots: [] };

/** Mensaje de la regla que falla, igual al que ve el cajero en el selector. */
function minMessage(group: GroupRules, min: number): string {
  return `Elige ${min} ${min === 1 ? 'opción' : 'opciones'} en ${group.name}`;
}

/**
 * Núcleo puro: valida la selección contra las reglas de los grupos y calcula
 * el delta. El cliente solo envía ids; el precio lo calcula el servidor.
 * `per_line` reparte su precio en el unitario: la suma de las opciones por
 * línea ÷ cantidad, redondeada al centavo hacia arriba para que la línea
 * nunca cobre menos que el precio configurado (exacto con cantidad 1).
 */
export function resolveOptionSelection(
  groups: GroupRules[],
  option_ids: number[],
  line_quantity: number,
): ResolvedOptions {
  if (new Set(option_ids).size !== option_ids.length) {
    throw new VendixHttpException(ErrorCodes.OPT_SELECTION_INVALID, 'Una adición está repetida.');
  }
  const byOption = new Map<number, { group: GroupRules; option: GroupRules['options'][number] }>();
  for (const group of groups) {
    for (const option of group.options) byOption.set(option.id, { group, option });
  }
  for (const id of option_ids) {
    if (!byOption.has(id)) {
      throw new VendixHttpException(
        ErrorCodes.OPT_SELECTION_INVALID,
        'Una de las adiciones elegidas no está disponible para este producto.',
      );
    }
  }

  let unit = new Prisma.Decimal(0);
  let per_line_total = new Prisma.Decimal(0);
  const quantity = Math.max(1, line_quantity);
  const snapshots: OrderItemOptionSnapshot[] = [];

  for (const group of groups) {
    const chosen = group.options.filter((o) => option_ids.includes(o.id));
    const min = group.is_required ? Math.max(1, group.min_select) : group.min_select;
    if (chosen.length < min) {
      throw new VendixHttpException(ErrorCodes.OPT_SELECTION_INVALID, minMessage(group, min));
    }
    if (chosen.length > group.max_select) {
      throw new VendixHttpException(
        ErrorCodes.OPT_SELECTION_INVALID,
        `Puedes elegir máximo ${group.max_select} en ${group.name}`,
      );
    }
    for (const option of chosen) {
      const delta = new Prisma.Decimal(option.price_delta);
      if (group.scope === 'per_line') per_line_total = per_line_total.add(delta);
      else unit = unit.add(delta);
      snapshots.push({
        option_id: option.id,
        group_name: group.name,
        option_name: option.name,
        scope: group.scope,
        price_delta: delta,
        component_type: option.component_type,
        component_product_id: option.component_product_id,
        component_variant_id: option.component_variant_id,
        quantity: new Prisma.Decimal(option.quantity),
        uom: option.uom,
      });
    }
  }

  const per_line_unit = per_line_total.div(quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_CEIL);
  return { unit_price_delta: unit.add(per_line_unit).toDecimalPlaces(2), snapshots };
}

/**
 * QUI-994: copia la nota de cada adición elegida a su snapshot. Sin notas el
 * resultado no cambia (los cobros viejos guardan lo mismo de siempre); la nota
 * de una opción no elegida se ignora.
 */
export function applyOptionNotes(
  resolved: ResolvedOptions,
  notes: Array<{ option_id: number; note?: string | null }> | undefined,
): ResolvedOptions {
  if (!notes?.length || !resolved.snapshots.length) return resolved;
  const byOption = new Map<number, string>();
  for (const n of notes) {
    const text = n.note?.trim();
    if (text) byOption.set(Number(n.option_id), text);
  }
  return {
    ...resolved,
    snapshots: resolved.snapshots.map((s) => ({ ...s, note: byOption.get(s.option_id) ?? null })),
  };
}

export type OnlineOptions = Awaited<
  ReturnType<ProductOptionsService['onlineGroupsForProducts']>
>;

@Injectable()
export class OptionPricingService {
  constructor(private readonly productOptions: ProductOptionsService) {}

  /** Una sola lectura de adiciones para todas las líneas de un carrito en línea. */
  loadOnline(store_id: number, product_ids: number[]): Promise<OnlineOptions> {
    return this.productOptions.onlineGroupsForProducts(store_id, product_ids);
  }

  /**
   * Única validación de adiciones para todos los canales (caja, mesa, QR de
   * mesa, tienda en línea y pedidos programados): pertenencia al producto y a
   * la tienda, grupo obligatorio, mínimo, máximo y precio (QUI-1277). Ningún
   * canal tiene reglas propias; solo cambia dónde se descuenta el insumo.
   *
   * Con el ajuste apagado (o fuera de restaurante) la línea se vende sola y
   * los ids enviados se rechazan con OPT_DISABLED.
   *
   * Los grupos obligatorios se exigen solo a quien puede elegir: la petición
   * trae `option_ids` (aunque sea vacío; así lo mandan los clientes web con
   * selector) o es un pedido programado (`scheduled`, como siempre). Sin el
   * campo —app móvil, Vexi, escáner— el producto se vende solo, como antes.
   *
   * QUI-1005: `channel: 'ecommerce'` marca la tienda en línea. Con
   * «Permitir adiciones en la tienda en línea» apagado, ids enviados →
   * OPT_ONLINE_DISABLED y, sin ids, el producto se vende solo (sin exigir
   * grupos obligatorios). Sin `channel` (POS y canales internos) no se lee.
   */
  async resolve(
    store_id: number,
    product_id: number | null | undefined,
    option_ids: number[] | undefined,
    line_quantity: number,
    options: {
      client?: Prisma.TransactionClient;
      /** Sales channel; only the online store honours `allow_online`. */
      channel?: 'ecommerce';
      /** Scheduled order: required groups apply even without `option_ids`. */
      scheduled?: boolean;
      /** Same object for every line of one request: the store switch is read once. */
      memo?: OptionResolveMemo;
      /** Ajustes y grupos ya leídos para todo el carrito (`loadOnline`). */
      preloaded?: OnlineOptions;
    } = {},
  ): Promise<ResolvedOptions> {
    const ids = option_ids ?? [];
    const { client, channel, scheduled, memo = {}, preloaded } = options;
    if (!product_id) {
      if (ids.length) throw new VendixHttpException(ErrorCodes.OPT_SELECTION_INVALID);
      return EMPTY;
    }
    // Cliente sin selector: nada que validar ni cobrar.
    if (option_ids === undefined && !scheduled) return EMPTY;
    const enabled = preloaded
      ? preloaded.enabled
      : await (memo.enabled ??= this.productOptions.isEnabled(store_id));
    if (!enabled) {
      if (ids.length) throw new VendixHttpException(ErrorCodes.OPT_DISABLED);
      return EMPTY;
    }
    if (
      channel === 'ecommerce' &&
      !(preloaded
        ? preloaded.allowed_online
        : await this.productOptions.isAllowedOnline(store_id))
    ) {
      if (ids.length) throw new VendixHttpException(ErrorCodes.OPT_ONLINE_DISABLED);
      return EMPTY;
    }
    const groups = (preloaded
      ? (preloaded.groupsByProduct.get(product_id) ?? [])
      : await this.productOptions.applicableForProduct(store_id, product_id, {
          withCost: false,
          client,
        })) as unknown as GroupRules[];
    if (!groups.length && !ids.length) return EMPTY;
    return resolveOptionSelection(groups, ids, line_quantity);
  }
}
