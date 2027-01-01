import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { calculateVariantFinalPrice } from '../../../taxes/utils/final-price.util';
import {
  SellableProduct,
  sellableProducts,
  sellableVariantName,
  soldByMeasure,
  unitPrice,
} from './chat-catalog';
import type { ProductOptionsService } from '../../../product-options/product-options.service';
import { matchText, wordSimilarity } from '../../../customers/crm/chat-orders/chat-order-match.util';
import { WorkflowActionInputError, WorkflowNeedsPersonError } from './workflow-action.types';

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
/** Separates the name and the phone in the «Contacto» of the notes. */
const CONTACT_SEPARATOR = ' · ';
/** A sale of the same chat this recent is the same one, or the one being corrected. */
export const REPEATED_WITHIN_MS = 30 * 60_000;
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
      throw new WorkflowNeedsPersonError(
        `«${product.name}» se agenda con fecha y hora: no va en un pedido.`,
      );
    }
    if (soldByMeasure(product)) {
      throw new WorkflowNeedsPersonError(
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

/** Words of an option that do not tell which one it is. */
const OPTION_FILLER = ['adicion', 'adicional', 'adicionales', 'extra', 'porcion', 'opcion'];
const SAME_WORD = 0.8;

/** The note asks for that option («con tocineta», never «sin tocineta»). */
function asksFor(option: string, note: string): boolean {
  const said = matchText(note);
  const wanted = said.tokens.filter((word) => !said.without.includes(word));
  return matchText(option)
    .tokens.filter((word) => !OPTION_FILLER.includes(word))
    .some((word) => wanted.some((other) => wordSimilarity(word, other) >= SAME_WORD));
}

/**
 * QUI-1547 · The AI neither asks for nor charges the options of a product. One
 * with a choice that is mandatory, or a note that asks for an addition with a
 * price, goes to a person: the sale never comes out for less than it costs.
 */
export async function refusePricedOptions(
  options: Pick<ProductOptionsService, 'isEnabled' | 'applicableForProduct'>,
  storeId: number,
  lines: readonly ChatSaleLine[],
  note: string | undefined,
): Promise<void> {
  if (!(await options.isEnabled(storeId))) return;
  for (const productId of new Set(lines.map((line) => line.item.product_id))) {
    const groups = await options.applicableForProduct(storeId, productId, { withCost: false });
    if (!groups.length) continue;
    const own = lines.filter((line) => line.item.product_id === productId);
    const name = own[0].item.product_name;
    const required = groups.find((group) => group.is_required || group.min_select > 0);
    if (required) {
      throw new WorkflowNeedsPersonError(
        `«${name}» pide elegir «${required.name}»: una persona de la tienda debe completar el pedido.`,
      );
    }
    const notes = [...own.map((line) => line.item.notes), note].filter((text): text is string => !!text);
    const priced = groups
      .flatMap((group) => group.options)
      .find((option) => Number(option.price_delta) !== 0 && notes.some((text) => asksFor(option.name, text)));
    if (priced) {
      throw new WorkflowNeedsPersonError(
        `«${name}» con «${priced.name}» tiene un valor adicional: una persona de la tienda debe completar el pedido.`,
      );
    }
  }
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

/** «Ana · +573001112233», as it is written in the notes of the sale. */
export const contactText = (contact: ChatSaleContact): string =>
  [contact.name, contact.phone].filter(Boolean).join(CONTACT_SEPARATOR);

/** What the notes of a sale of the chat say, one per line. */
export const SALE_NOTE_LABELS = ['Entrega', 'Dirección', 'Contacto', 'Medio de pago', 'Nota'] as const;
export type SaleNoteLabel = (typeof SALE_NOTE_LABELS)[number];

/** The agreement of the chat as the notes of the sale; whole in `internal` when it is long. */
export function chatSaleNotes(parts: Array<[label: SaleNoteLabel, value: string | null | undefined]>): {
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

interface RecentSale {
  id: number;
  number: string;
  grand_total: unknown;
  notes: string | null;
  internal_notes: string | null;
  items: Array<{
    product_id: number | null;
    product_variant_id: number | null;
    quantity: unknown;
    notes?: string | null;
  }>;
}

/** What the customer said this time besides the products; absent: nothing new. */
export interface SaidInSale {
  contact: { name?: string; phone?: string };
  notes: Partial<Record<Exclude<SaleNoteLabel, 'Contacto'>, string | null>>;
}

/** The same words: capitals, accents and punctuation do not make another address. */
const sameWords = (value: string | null | undefined): string =>
  (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const samePhone = (value: string | null | undefined): string => (value ?? '').replace(/\D/g, '').slice(-10);

/** One line of the notes `chatSaleNotes` wrote. */
export function savedNote(sale: Pick<RecentSale, 'notes' | 'internal_notes'>, label: SaleNoteLabel): string {
  const cut = sale.notes?.endsWith('…') && sale.internal_notes;
  const text = (cut ? sale.internal_notes : sale.notes) ?? '';
  const next = SALE_NOTE_LABELS.join('|');
  return new RegExp(`(?:^|\\n)${label}: ([\\s\\S]*?)(?=\\n(?:${next}): |$)`).exec(text)?.[1] ?? '';
}

/** What the customer says now and the sale already created does not have. */
function changedIn(sale: RecentSale, lines: readonly ChatSaleLine[], said: SaidInSale): string[] {
  const changed: string[] = [];
  if (linesKey(sale.items, true) !== linesKey(lines.map((l) => l.item), true)) changed.push('notas de los productos');
  for (const [label, value] of Object.entries(said.notes) as Array<[SaleNoteLabel, string | null | undefined]>) {
    if (value?.trim() && sameWords(value) !== sameWords(savedNote(sale, label))) changed.push(label.toLowerCase());
  }
  const contact = savedNote(sale, 'Contacto');
  const { name, phone } = said.contact;
  const savedName = contact.split(CONTACT_SEPARATOR)[0];
  if (
    (name?.trim() && sameWords(name) !== sameWords(savedName)) ||
    (phone?.trim() && samePhone(phone) !== samePhone(contact.split(CONTACT_SEPARATOR).at(-1)))
  ) {
    changed.push('contacto');
  }
  return changed;
}

const linesKey = (
  items: ReadonlyArray<{
    product_id?: number | null;
    product_variant_id?: number | null;
    quantity: unknown;
    notes?: string | null;
  }>,
  withNotes: boolean,
): string =>
  items
    .map((i) => `${i.product_id ?? ''}:${i.product_variant_id ?? ''}:${Number(i.quantity)}${withNotes ? `:${sameWords(i.notes)}` : ''}`)
    .sort()
    .join('|');

/**
 * The same order or quotation already created in this chat a moment ago: a
 * customer that answers «sí, gracias» must not get a second one. With the same
 * products but another address, note or contact it is neither that one nor
 * surely a new one: a person decides, so nothing the customer said is lost.
 *
 * «Mejor que sean 3», «agrégame una gaseosa» or «cámbiala por una pizza» right
 * after the order was created change that order, and nothing here can edit it:
 * a second one would charge and reserve twice. Any other order goes to a
 * person. A quotation charges nothing, so only one that repeats a product does.
 */
export async function recentSameSale(
  prisma: StorePrismaService,
  kind: 'order' | 'quotation',
  storeId: number,
  conversationId: number | null,
  lines: readonly ChatSaleLine[],
  said: SaidInSale,
): Promise<RecentSale | null> {
  if (!conversationId) return null;
  const marks = (await prisma.crm_messages.findMany({
    where: {
      store_id: storeId,
      conversation_id: conversationId,
      business_ref_type: kind,
      business_ref_id: { not: null },
      created_at: { gte: new Date(Date.now() - REPEATED_WITHIN_MS) },
    },
    select: { business_ref_id: true },
    take: 20,
  })) as Array<{ business_ref_id: number | null }>;
  if (!marks.length) return null;
  const where = { store_id: storeId, id: { in: marks.map((m) => Number(m.business_ref_id)) } };
  const items = { select: { product_id: true, product_variant_id: true, quantity: true, notes: true } };
  const notes = { notes: true, internal_notes: true };
  const recent: RecentSale[] =
    kind === 'order'
      ? (
          await prisma.orders.findMany({
            where: { ...where, state: { notIn: ['cancelled', 'refunded'] } },
            orderBy: { id: 'desc' },
            select: { id: true, order_number: true, grand_total: true, ...notes, order_items: items },
          })
        ).map((row) => ({
          id: row.id,
          number: row.order_number,
          grand_total: row.grand_total,
          notes: row.notes,
          internal_notes: row.internal_notes,
          items: row.order_items,
        }))
      : (
          await prisma.quotations.findMany({
            where: { ...where, status: { notIn: ['rejected', 'expired', 'cancelled'] } },
            orderBy: { id: 'desc' },
            select: { id: true, quotation_number: true, grand_total: true, ...notes, quotation_items: items },
          })
        ).map((row) => ({
          id: row.id,
          number: row.quotation_number,
          grand_total: row.grand_total,
          notes: row.notes,
          internal_notes: row.internal_notes,
          items: row.quotation_items,
        }));
  const wanted = linesKey(lines.map((l) => l.item), false);
  const alike = recent
    .filter((sale) => linesKey(sale.items, false) === wanted)
    .map((sale) => ({ sale, changed: changedIn(sale, lines, said) }));
  const same = alike.find(({ changed }) => !changed.length);
  if (same) return same.sale;
  const what = kind === 'order' ? 'el pedido' : 'la cotización';
  if (!alike.length) {
    const asked = new Set(lines.map((line) => line.item.product_id));
    const before = recent.find(
      (sale) => kind === 'order' || sale.items.some((item) => item.product_id !== null && asked.has(item.product_id)),
    );
    if (!before) return null;
    throw new WorkflowNeedsPersonError(
      `en este chat se acaba de crear ${what} ${before.number} y ahora cambian los productos o las cantidades. ` +
        `No se creó otro registro: una persona de la tienda debe corregir el que ya existe o confirmar que es aparte.`,
    );
  }
  throw new WorkflowNeedsPersonError(
    `en este chat ya existe ${what} ${alike[0].sale.number} con los mismos productos, pero ahora cambia: ${alike[0].changed.join(', ')}. ` +
      `Una persona de la tienda debe revisar si es otro o si se corrige el que ya existe.`,
  );
}
