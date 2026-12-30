import type { StandardPrintDataModel, StandardPrintItem } from '../interfaces/standard-print-data.model';

/**
 * QUI-1443 · Comanda de cocina: el diseño por defecto.
 *
 * Sin logo, sin datos legales y sin precios (salvo que la tienda encienda el
 * valor de los productos, QUI-1506); la mesa en lo más grande y cada
 * plato en su propio bloque. Las medidas son las del diseño aprobado (px sobre
 * 560 de ancho en 80 mm y 410 en 58 mm) y se pasan a milímetros del ancho
 * imprimible real, así sale igual a 180 y a 203 puntos.
 *
 * Aquí solo se dibuja: los datos los arma `kitchen-ticket.provider.ts`. Una
 * comanda personalizada no pasa por aquí (`kitchen-sheet-definition.ts`).
 */

export type KitchenSheetMark = 'AGREGADO' | 'REENVÍO' | 'CANCELADO' | 'CORRECCIÓN';

/** Lo que la comanda sabe además del modelo común. Lo que falta no se imprime. */
export interface KitchenSheetInfo {
  area?: string;
  /** Hora de salida, ya en la zona horaria de la tienda. */
  time?: string;
  /** Mesa, para llevar, domicilio o estación. */
  place?: string;
  zone?: string;
  guests?: number;
  waiter?: string;
  /** Solo cuando no hay mesa: es lo que identifica el pedido. */
  customer?: string;
  order_number?: string;
  round?: number;
  mark?: KitchenSheetMark;
  /** En qué otra área sale el resto del pedido. */
  rest?: string;
  /** La hoja junta varias áreas: el total cuenta productos, no platos. */
  several_areas?: boolean;
  /** QUI-1512 — hoja de corrección: la nota de la orden, solo si cambió. */
  order_note?: { before: string | null; after: string | null };
}

export interface KitchenSheetItemInfo {
  mark?: KitchenSheetMark;
  /** Cancelación parcial: cuántos se cancelan, cuántos eran y cuántos quedan. */
  cancelled?: { units: number; before: number; left: number };
  /** Adicionales, término, acompañantes y lo que se quita, en orden. */
  lines?: string[];
  /** QUI-1506 — valor de la línea en esta comanda. Solo sale con `show_item_values`. */
  value?: number;
  /** QUI-1512 — hoja de corrección: qué cambió en la nota o en el empaque. */
  changes?: string[];
  /** QUI-1507 — no se prepara: va al final, bajo «Para entregar». */
  to_deliver?: boolean;
}

type Escape = (value: unknown) => string;

const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value).trim());

const quantity = (value: number): string =>
  (Math.round((Number(value) || 0) * 100) / 100).toString().replace('.', ',');

/** Barras donde solo salen bebidas; «Barra de sushi» prepara platos. */
const DRINKS_AREA = /^(la\s+)?(barra|bar)(\s+(\d+|principal|central))?$|bebida|c[oó]ctel|licor|jugo/i;

export const isDrinksArea = (name: string): boolean => DRINKS_AREA.test(name.trim());

const joinNames = (names: string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;

export function kitchenRestLabel(areas: readonly string[]): string | undefined {
  const names = [...new Set(areas.map(text).filter(Boolean))];
  const drinks = names.filter(isDrinksArea);
  const others = names.filter((name) => !isDrinksArea(name));
  const parts = [
    others.length ? `Resto: sale en ${joinNames(others)}` : '',
    drinks.length ? `Bebidas: salen en ${joinNames(drinks)}` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : undefined;
}

/** `ORD2612260128` → `128`: el consecutivo del día. Otros números salen completos. */
export function shortOrderNumber(value: unknown): string {
  const number = text(value).replace(/^#/, '');
  return /^ORD\d{6}0*([1-9]\d*)$/.exec(number)?.[1] ?? number;
}

const NBSP = '\u00a0';

/** `8:42 p. m.`, sin que la hora se parta en dos renglones. */
export function kitchenTime(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('es-CO', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone })
    .format(date)
    .replace(/\s+/g, NBSP);
}

// ---------------------------------------------------------------------- dibujo

/** Ancho en em de un texto en Arial negrita, redondeado hacia arriba. */
const textEm = (value: string): number =>
  [...value.normalize('NFD').replace(/[\u0300-\u036f]/g, '')].reduce((sum, char) => {
    if (/[MWmw@%]/.test(char)) return sum + 0.95;
    if (/[\sIijlt.,:;|!'()/-]/.test(char)) return sum + 0.34;
    return sum + (/[A-Z]/.test(char) ? 0.78 : 0.62);
  }, 0);

const widestWordEm = (value: string): number => Math.max(0.5, ...value.split(/\s+/).map(textEm));

/** Medidas del diseño aprobado, en sus propios píxeles. */
const WIDE = {
  base: 560, radius: 12, bar: 30, barPad: [9, 18], mark: 28, place: 78, sub: 25, side: 24,
  noteLabel: 20, note: 33, notePad: [11, 18], qtyW: 62, qtyH: 58, qty: 40, gap: 15, name: 37, namePad: 8,
  line: 27, box: 26, total: 28, rest: 24,
};
const NARROW: typeof WIDE = {
  base: 410, radius: 12, bar: 23, barPad: [7, 13], mark: 28, place: 56, sub: 19, side: 19,
  noteLabel: 16, note: 26, notePad: [8, 13], qtyW: 48, qtyH: 46, qty: 31, gap: 11, name: 28, namePad: 6,
  line: 21, box: 21, total: 23, rest: 19,
};

/** Tamaño de letra de la plantilla de fábrica: el editor agranda o achica desde aquí. */
const BASE_FONT_PT = 11;
/** Rollo de 80 mm como mucho: en una hoja carta la comanda no se estira. */
const MAX_WIDTH_MM = 76;

/** Título de los productos que no se preparan (QUI-1507). */
export const TO_DELIVER = 'Para entregar';

export class KitchenSheet {
  private readonly info: KitchenSheetInfo;
  private readonly size: typeof WIDE;
  private readonly unit: number;
  private readonly width: number;
  /** Cuánto agrandó o achicó la letra la tienda en el editor. */
  private readonly scale: number;
  /** Ancho disponible en px del diseño: con la letra más grande caben menos. */
  private readonly room: number;

  constructor(
    private readonly data: StandardPrintDataModel,
    contentWidthMm: number,
    fontSizePt: number | undefined,
    private readonly esc: Escape,
    /** QUI-1506 — la plantilla muestra el valor de cada producto. */
    private readonly showValues = false,
  ) {
    const doc = data.document ?? ({} as StandardPrintDataModel['document']);
    const extra = data.custom_variables ?? {};
    const own = data.kitchen ?? {};
    this.info = {
      ...own,
      area: text(own.area) || text(extra.kds_name) || 'Cocina',
      time: text(own.time) || text(doc.time),
      place: text(own.place) || text(doc.service_type_label) || text(doc.table_number),
      zone: text(own.zone ?? extra.table_zone),
      guests: Number(own.guests ?? extra.guests_count ?? doc.guests_count) || 0,
      waiter: text(own.waiter) || text(doc.waiter_name),
      order_number: shortOrderNumber(own.order_number ?? doc.order_number),
    };
    this.width = Math.min(contentWidthMm, MAX_WIDTH_MM);
    this.size = this.width >= 60 ? WIDE : NARROW;
    this.scale = (fontSizePt || BASE_FONT_PT) / BASE_FONT_PT;
    this.unit = (this.width / this.size.base) * this.scale;
    this.room = this.size.base / this.scale;
  }

  /**
   * Tamaño con el que la palabra más larga cabe entera en `width`. El piso es
   * papel, no letra: una palabra larguísima se parte antes que quedar ilegible.
   */
  private fit(value: string, px: number, width: number, floor = px * 0.6): number {
    const fitted = Math.floor((width / widestWordEm(value)) * 100) / 100;
    return Math.min(px, Math.max(fitted, floor / Math.max(1, this.scale)));
  }

  /** Solo escribe el tamaño cuando el de siempre no cabe. */
  private fitStyle(value: string, px: number, width: number): string {
    const size = this.fit(value, px, width);
    return size === px ? '' : ` style="font-size: ${this.mm(size)}"`;
  }

  /** Barra negra: a qué área va y a qué hora salió. */
  bar(sectionId: string): string {
    const { bar, barPad } = this.size;
    const area = text(this.info.area).toLocaleUpperCase('es-CO');
    // Área y hora comparten renglón y tamaño; la hora nunca se parte.
    const em = widestWordEm(area) + textEm(text(this.info.time));
    const size = Math.min(bar, Math.floor(((this.room - barPad[1] * 2 - 12) / em) * 100) / 100);
    const style = size === bar ? '' : ` style="font-size: ${this.mm(size)}"`;
    return `<div class="ks ks-bar ks-ink" data-section-id="${this.esc(sectionId)}"${style}><span>${this.esc(area)}</span><span class="ks-time">${this.esc(this.info.time)}</span></div>`;
  }

  /** AGREGADO, REENVÍO, CANCELADO o CORRECCIÓN; vacío en un pedido nuevo. */
  mark(): string {
    const { mark } = this.info;
    // Descuenta relleno, bordes y el espacio entre letras.
    return mark ? `<div class="ks ks-mark"${this.fitStyle(mark, this.size.mark, this.room - 18 - mark.length * 3)}>${mark}</div>` : '';
  }

  place(sectionId: string): string {
    const { info, size } = this;
    const order = info.order_number ? `Pedido #${info.order_number}` : '';
    const place = info.place || order;
    // Con cliente en la hoja, dos nombres sin rótulo no dicen quién es quién.
    const labelled = size === WIDE || !!text(info.customer);
    const waiter = info.waiter && labelled ? `Mesero: ${info.waiter}` : info.waiter;
    const side = [
      text(info.customer),
      info.zone,
      info.guests ? `${info.guests} ${info.guests === 1 ? 'persona' : 'personas'}` : '',
      waiter,
    ].filter(Boolean) as string[];
    const below = [info.round ? `Ronda ${info.round}` : '', info.place ? order : ''].filter(Boolean).join(' · ');
    if (!place && !side.length && !below) return '';
    const sideWidth = side.length
      ? Math.min(this.room * 0.45, Math.max(...side.map(textEm)) * size.side)
      : 0;
    const left = this.room - (side.length ? sideWidth + 14 : 0);
    const placeSize = this.fit(place, size.place, left, size.name);
    return `<div class="ks ks-head" data-section-id="${this.esc(sectionId)}"><div><div class="ks-place" style="font-size: ${this.mm(placeSize)}">${this.esc(place)}</div>${below ? `<div class="ks-sub"${this.fitStyle(below, size.sub, left)}>${this.esc(below)}</div>` : ''}</div>${side.length ? `<div class="ks-side">${side.map((line) => `<div${this.fitStyle(line, size.side, this.room * 0.45)}>${this.esc(line)}</div>`).join('')}</div>` : ''}</div>`;
  }

  /** Nota general de la orden (cuadro negro) y nota de la mesa (recuadro). Sin nota no hay nada. */
  notes(sectionId: string): string {
    if (this.info.mark === 'CANCELADO') return '';
    const id = this.esc(sectionId);
    // La corrección solo dice lo que cambió.
    const correction = this.info.mark === 'CORRECCIÓN';
    const change = correction ? this.info.order_note : undefined;
    if (correction && !change) return '';
    const order = change ? change.after || 'Sin nota' : text(this.data.document?.notes);
    const table = change?.before
      ? `Nota antes: ${change.before}`
      : correction ? '' : text(this.data.document?.table_note);
    return [
      order
        ? `<div class="ks ks-note ks-ink" data-section-id="${id}"><div class="ks-note-label">NOTA DE LA ORDEN${change ? ' · AHORA' : ''}</div><div class="ks-note-body"${this.fitStyle(order, this.size.note, this.room - this.size.notePad[1] * 2)}>${this.esc(order)}</div></div>`
        : '',
      table ? `<div class="ks ks-box" data-section-id="${id}"${this.fitStyle(table, this.size.box, this.room - 34)}>${change ? '' : 'Nota de la mesa: '}${this.esc(table)}</div>` : '',
    ].join('');
  }

  items(sectionId: string): string {
    const items = this.data.items ?? [];
    return `<div class="ks ks-items" data-section-id="${this.esc(sectionId)}">${items
      .map((item, at) => `${this.deliverTitle(items, at)}${this.item(item)}`)
      .join('')}${this.footer(items)}</div>`;
  }

  /** QUI-1507 — separa lo que se entrega sin preparar de los platos. */
  private deliverTitle(items: StandardPrintItem[], at: number): string {
    if (!items[at].kitchen?.to_deliver || items[at - 1]?.kitchen?.to_deliver) return '';
    return `<div class="ks-deliver"${this.fitStyle(TO_DELIVER, this.size.total, this.room)}>${TO_DELIVER}</div>`;
  }

  private item(item: StandardPrintItem): string {
    const { mark, cancelled, changes = [] } = item.kitchen ?? {};
    const gone = !!cancelled || mark === 'CANCELADO' || this.info.mark === 'CANCELADO';
    const qty = quantity(cancelled?.units ?? item.quantity);
    const qtyFont = this.size.qty * (qty.length < 3 ? 1 : Math.max(0.4, 2.3 / qty.length));
    const place = text(this.info.place).toLocaleUpperCase('es-CO');
    const packaging = text(item.packaging_label);
    // Si toda la orden es para llevar o a domicilio, ya lo dice arriba en grande.
    const packagingSaid = packaging === place || (packaging === 'ENVÍO' && place === 'DOMICILIO');
    const boxes = [
      mark ?? '',
      cancelled
        ? `${cancelled.before === 1 ? 'Era' : 'Eran'} ${quantity(cancelled.before)}, ${cancelled.left === 1 ? 'queda' : 'quedan'} ${quantity(cancelled.left)}`
        : '',
      ...changes.map(text),
      text(item.notes),
      packagingSaid ? '' : packaging,
    ].filter(Boolean);
    const { size } = this;
    const dish = this.room - size.qtyW - size.gap;
    const name = `<div class="ks-name${gone ? ' ks-gone' : ''}"${this.fitStyle(text(item.product_name), size.name, dish)}>${this.esc(item.product_name)}</div>`;
    const value = this.showValues && !gone && item.kitchen?.value !== undefined ? text(item.total_price_formatted) : '';
    const title = value
      ? `<div class="ks-top">${name}<div class="ks-value"${this.fitStyle(value, size.line, dish)}>${this.esc(value)}</div></div>`
      : name;
    return `<div class="ks-item"><div class="ks-qty ks-ink"${qtyFont === this.size.qty ? '' : ` style="font-size: ${this.mm(qtyFont)}"`}>${qty}</div><div class="ks-dish">${title}${this.lines(item)
      .map((line) => `<div class="ks-line"${this.fitStyle(line, size.line, dish - size.line * 0.4 - 9)}><span>•</span><span>${this.esc(line)}</span></div>`)
      .join('')}${boxes.map((box) => `<div class="ks-box"${this.fitStyle(box, size.box, dish - 34)}>${this.esc(box)}</div>`).join('')}</div></div>`;
  }

  private lines(item: StandardPrintItem): string[] {
    const lines =
      item.kitchen?.lines ??
      [
        text(item.variant_attributes),
        ...(item.addons ?? []).map((addon) => `Agregado: ${addon.name}${addon.note ? ` (${addon.note})` : ''}`),
        ...[item.modifiers ?? []].flat(),
      ];
    return lines.map((line) => text(line).replace(/^sin\s+/i, 'SIN ')).filter(Boolean);
  }

  private footer(items: StandardPrintItem[]): string {
    if (this.info.mark === 'CANCELADO' || this.info.mark === 'CORRECCIÓN') return '';
    // Lo «Para entregar» no se cuenta como plato; si no hay platos, se cuenta aparte.
    const dishes = items.filter((item) => !item.kitchen?.to_deliver);
    const total = (dishes.length ? dishes : items)
      .filter((item) => item.kitchen?.mark !== 'CANCELADO')
      .reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
    const noun =
      this.info.several_areas || !dishes.length
        ? 'producto'
        : isDrinksArea(text(this.info.area)) ? 'bebida' : 'plato';
    const count = `${quantity(total)} ${noun}${total === 1 ? '' : 's'}`;
    const rest = text(this.info.rest);
    const restWidth = this.room - textEm(count) * this.size.total - 14;
    return `<div class="ks-foot"><span>${count}</span>${rest ? `<span class="ks-rest"${this.fitStyle(rest, this.size.rest, restWidth)}>${this.esc(rest)}</span>` : ''}</div>`;
  }

  private mm(px: number): string {
    return `${Math.round(px * this.unit * 1000) / 1000}mm`;
  }

  /**
   * Los selectores ganan al bloque de rollo (todo negro sobre blanco): son los
   * únicos fondos negros de una hoja térmica. Solo 700: con 900 Windows cambia
   * Arial por Arial Black, mucho más ancha.
   */
  css(): string {
    const s = this.size;
    const mm = (px: number) => this.mm(px);
    return `
    .ks { max-width: ${this.width}mm; margin: ${mm(12)} auto 0; line-height: 1.25; }
    .ks:first-child { margin-top: 0; }
    body[class] .ks, body[class] .ks * { font-weight: 700 !important; }
    body[class] .ks-ink, body[class] .ks-ink * {
      background-color: #000 !important;
      color: #fff !important;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .ks-ink { border-radius: ${mm(s.radius)}; }
    .ks-bar { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: ${mm(12)}; align-items: center; padding: ${mm(s.barPad[0])} ${mm(s.barPad[1])}; font-size: ${mm(s.bar)}; }
    .ks-time { white-space: nowrap; }
    .ks-mark { border: ${mm(4)} solid #000; border-radius: ${mm(s.radius)}; padding: ${mm(5)}; text-align: center; font-size: ${mm(s.mark)}; letter-spacing: ${mm(3)}; }
    .ks-head { display: grid; grid-template-columns: minmax(0, 1fr) fit-content(45%); column-gap: ${mm(14)}; align-items: start; }
    .ks-place { line-height: 1; letter-spacing: -0.02em; }
    .ks-sub { margin-top: ${mm(8)}; font-size: ${mm(s.sub)}; }
    .ks-side { padding-top: ${mm(4)}; text-align: right; font-size: ${mm(s.side)}; line-height: 1.35; }
    .ks-note { padding: ${mm(s.notePad[0])} ${mm(s.notePad[1])}; }
    .ks-note-label { font-size: ${mm(s.noteLabel)}; letter-spacing: ${mm(1)}; }
    .ks-note-body { font-size: ${mm(s.note)}; white-space: pre-line; }
    .ks-items { margin-top: ${mm(18)}; border-top: ${mm(3)} dashed #000; }
    .ks-item { display: grid; grid-template-columns: ${mm(s.qtyW)} minmax(0, 1fr); column-gap: ${mm(s.gap)}; padding-top: ${mm(18)}; break-inside: avoid; }
    .ks-qty { display: flex; align-items: center; justify-content: center; height: ${mm(s.qtyH)}; font-size: ${mm(s.qty)}; line-height: 1; white-space: nowrap; }
    .ks-name { padding-top: ${mm(s.namePad)}; font-size: ${mm(s.name)}; line-height: 1.1; }
    .ks-gone { text-decoration: line-through; text-decoration-thickness: ${mm(4)}; }
    .ks-line { display: grid; grid-template-columns: auto minmax(0, 1fr); column-gap: ${mm(9)}; margin-top: ${mm(3)}; font-size: ${mm(s.line)}; }
    .ks-box { border: ${mm(3)} solid #000; border-radius: ${mm(10)}; padding: ${mm(8)} ${mm(14)}; font-size: ${mm(s.box)}; white-space: pre-line; break-inside: avoid; }
    .ks-dish .ks-box { margin-top: ${mm(10)}; }
    .ks-foot { display: flex; justify-content: space-between; align-items: baseline; column-gap: ${mm(14)}; margin-top: ${mm(20)}; border-top: ${mm(3)} dashed #000; padding-top: ${mm(13)}; font-size: ${mm(s.total)}; break-inside: avoid; }
    .ks-foot > span:first-child { flex: none; }
    .ks-rest { text-align: right; font-size: ${mm(s.rest)}; }${this.showValues ? this.valueCss() : ''}${
      this.data.items?.some((item) => item.kitchen?.to_deliver)
        ? `
    .ks-deliver { margin-top: ${mm(20)}; border-top: ${mm(3)} dashed #000; padding-top: ${mm(13)}; font-size: ${mm(s.total)}; break-after: avoid; }
    .ks-items > .ks-deliver:first-child { margin-top: 0; border-top: 0; }`
        : ''
    }`;
  }

  /**
   * El valor va a la derecha del nombre; si no caben los dos en el renglón,
   * baja al siguiente. Así el nombre conserva su letra y sus renglones.
   */
  private valueCss(): string {
    const { size } = this;
    return `
    .ks-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; column-gap: ${this.mm(size.gap)}; }
    .ks-top .ks-name { max-width: 100%; }
    .ks-value { margin-left: auto; font-size: ${this.mm(size.line)}; line-height: 1.25; white-space: nowrap; }`;
  }
}

/** «Ver variables» del editor: la misma hoja con el nombre de cada dato. */
export function kitchenSheetVariables(): StandardPrintDataModel {
  const variable = (path: string) => `{{${path}}}`;
  return {
    store: { name: '', tax_id: '' },
    document: {
      notes: variable('document.notes'),
      table_note: variable('document.table_note'),
    } as StandardPrintDataModel['document'],
    kitchen: {
      area: 'Cocina',
      time: variable('document.time'),
      place: variable('document.service_type_label'),
      waiter: variable('document.waiter_name'),
      order_number: variable('document.order_number'),
    },
    items: [
      {
        index: 1,
        product_name: variable('items[].product_name'),
        quantity: 1,
        unit_price: 0,
        total_price: 0,
        notes: variable('items[].notes'),
        packaging_label: variable('items[].packaging_label'),
        total_price_formatted: 'Valor',
        kitchen: { lines: [variable('items[].variant_attributes'), variable('items[].modifiers')], value: 0 },
      },
    ],
    taxes: [],
    totals: {} as StandardPrintDataModel['totals'],
  };
}
