import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { calculateVariantFinalPrice } from '../../../taxes/utils/final-price.util';
import {
  SellableProduct,
  sellableProducts,
  sellableVariantName,
  soldByMeasure,
  unitPrice,
} from './chat-catalog';
import { WorkflowActionInputError } from './workflow-action.types';

/**
 * QUI-1547 · The products of an order or quotation the AI of a chat asks for,
 * checked against the catalog. The errors are read by the AI, so they say what
 * to do next.
 */

/** One line as the AI sends it (`sanitizeChatLines` already bounded it). */
export interface ChatLine {
  product_id: number;
  product_variant_id?: number;
  quantity: number;
  notes?: string;
}

const MAX_NOTES = 500;
/** An identical order of the same chat this recent is the same order. */
const REPEATED_WITHIN_MS = 30 * 60_000;
const PHONE = /^\+?\d{8,15}$/;

const money = (value: number): number => Math.round(value * 100) / 100;

/** Lines of the map, or null when the action came with a single product. */
export function chatLinesOf(map: Record<string, unknown>): ChatLine[] | null {
  return Array.isArray(map['items']) ? (map['items'] as ChatLine[]) : null;
}

/** The same product, variant and note asked twice is one line. */
function joined(lines: readonly ChatLine[]): ChatLine[] {
  const out = new Map<string, ChatLine>();
  for (const line of lines) {
    const key = JSON.stringify([line.product_id, line.product_variant_id ?? null, line.notes ?? '']);
    const known = out.get(key);
    if (known) known.quantity += line.quantity;
    else out.set(key, { ...line });
  }
  return [...out.values()];
}

export interface ChatSaleLine {
  item: {
    product_id: number;
    product_variant_id?: number;
    product_name: string;
    quantity: number;
    unit_price: number;
    total_price: number;
    notes?: string;
  };
  product_type: string;
  /** What the customer pays for the line, tax included. */
  receipt: { name: string; quantity: number; total: number; notes?: string };
}

/** Each line with its catalog name and price; refuses what cannot be sold here. */
export async function chatSaleLines(
  prisma: StorePrismaService,
  lines: readonly ChatLine[],
  what: 'order' | 'quotation',
): Promise<ChatSaleLine[]> {
  if (!lines.length) throw new WorkflowActionInputError('Faltan los productos con su cantidad.');
  const wanted = joined(lines);
  const products = await sellableProducts(prisma, [...new Set(wanted.map((l) => l.product_id))]);
  return wanted.map((line) => {
    const product = products.get(line.product_id);
    if (!product) {
      throw new WorkflowActionInputError(
        `El producto ${line.product_id} no está entre los productos activos de la tienda. Búscalo otra vez y usa el id que devuelva la búsqueda.`,
      );
    }
    if (what === 'order' && product.requires_booking) {
      throw new WorkflowActionInputError(
        `«${product.name}» se agenda con fecha y hora: no va en un pedido.`,
      );
    }
    if (soldByMeasure(product)) {
      throw new WorkflowActionInputError(
        `«${product.name}» se vende por peso o medida: una persona de la tienda debe completar esa cantidad.`,
      );
    }
    const variant = variantOf(product, line);
    const name = variant ? `${product.name} - ${sellableVariantName(variant)}` : product.name;
    const price = unitPrice(product, variant);
    return {
      item: {
        product_id: product.id,
        ...(variant && { product_variant_id: variant.id }),
        product_name: name,
        quantity: line.quantity,
        unit_price: price,
        total_price: money(price * line.quantity),
        ...(line.notes && { notes: line.notes }),
      },
      product_type: product.product_type,
      receipt: {
        name,
        quantity: line.quantity,
        total: money(calculateVariantFinalPrice(variant, product) * line.quantity),
        ...(line.notes && { notes: line.notes }),
      },
    };
  });
}

function variantOf(product: SellableProduct, line: ChatLine) {
  const variants = product.product_variants;
  if (!variants.length) {
    if (line.product_variant_id === undefined) return null;
    throw new WorkflowActionInputError(`«${product.name}» no tiene variantes: no envíes product_variant_id.`);
  }
  const chosen =
    line.product_variant_id === undefined && variants.length === 1
      ? variants[0]
      : variants.find((v) => v.id === line.product_variant_id);
  if (chosen) return chosen;
  const options = variants.slice(0, 15).map((v) => `${v.id} = ${sellableVariantName(v)}`);
  throw new WorkflowActionInputError(
    `Falta elegir la variante de «${product.name}». Pregunta cuál quiere: ${options.join('; ')}.`,
  );
}

export interface ChatSaleContact {
  name: string | null;
  phone: string | null;
}

/** Who the sale is for: what they said, or what WhatsApp says of the chat. */
export async function chatSaleContact(
  prisma: StorePrismaService,
  storeId: number,
  conversationId: number | null,
  said: { name?: string; phone?: string },
): Promise<ChatSaleContact> {
  const chat = conversationId
    ? ((await prisma.crm_conversations.findFirst({
        where: { id: conversationId, store_id: storeId },
        select: { contact_name: true, contact_address: true },
      })) as { contact_name: string | null; contact_address: string | null } | null)
    : null;
  const address = chat?.contact_address ?? '';
  return {
    name: said.name?.trim() || chat?.contact_name?.trim() || null,
    phone: said.phone?.trim() || (PHONE.test(address) ? address : null),
  };
}

/** The agreement of the chat as the notes of the sale; whole in `internal` when it is long. */
export function chatSaleNotes(parts: Array<[label: string, value: string | null | undefined]>): {
  notes?: string;
  internal_notes?: string;
} {
  const text = parts
    .filter(([, value]) => !!value?.trim())
    .map(([label, value]) => `${label}: ${value!.trim()}`)
    .join('\n');
  if (!text) return {};
  if (text.length <= MAX_NOTES) return { notes: text };
  return { notes: `${text.slice(0, MAX_NOTES - 1)}…`, internal_notes: text };
}

interface RecentOrder {
  id: number;
  order_number: string;
  grand_total: unknown;
  order_items: Array<{ product_id: number | null; product_variant_id: number | null; quantity: unknown }>;
}

const linesKey = (
  items: ReadonlyArray<{ product_id?: number | null; product_variant_id?: number | null; quantity: unknown }>,
): string =>
  items
    .map((i) => `${i.product_id ?? ''}:${i.product_variant_id ?? ''}:${Number(i.quantity)}`)
    .sort()
    .join('|');

/**
 * The same order already created in this chat a moment ago: a customer that
 * answers «sí, gracias» must not get a second one.
 */
export async function recentSameOrder(
  prisma: StorePrismaService,
  storeId: number,
  conversationId: number | null,
  lines: readonly ChatSaleLine[],
): Promise<RecentOrder | null> {
  if (!conversationId) return null;
  const marks = (await prisma.crm_messages.findMany({
    where: {
      store_id: storeId,
      conversation_id: conversationId,
      business_ref_type: 'order',
      business_ref_id: { not: null },
      created_at: { gte: new Date(Date.now() - REPEATED_WITHIN_MS) },
    },
    select: { business_ref_id: true },
    take: 20,
  })) as Array<{ business_ref_id: number | null }>;
  if (!marks.length) return null;
  const orders = (await prisma.orders.findMany({
    where: {
      store_id: storeId,
      id: { in: marks.map((m) => Number(m.business_ref_id)) },
      state: { notIn: ['cancelled', 'refunded'] },
    },
    orderBy: { id: 'desc' },
    select: {
      id: true,
      order_number: true,
      grand_total: true,
      order_items: { select: { product_id: true, product_variant_id: true, quantity: true } },
    },
  })) as RecentOrder[];
  const wanted = linesKey(lines.map((l) => l.item));
  return orders.find((order) => linesKey(order.order_items) === wanted) ?? null;
}
