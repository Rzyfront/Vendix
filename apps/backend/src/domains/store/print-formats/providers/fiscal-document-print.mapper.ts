import { Logger } from '@nestjs/common';
import { StandardPrintDataModel } from '../interfaces/standard-print-data.model';
import { mapUserAddress } from '../lib/customer-address';
import {
  ORDER_SHIPPING_SELECT,
  invoiceShippingFields,
} from '../lib/order-shipping-address';
import { ORDER_REFERENCE_SELECT, invoiceOrderReferenceText } from '../lib/order-reference';
import { RESOLUTION_PUBLIC_SELECT } from '../../invoicing/utils/technical-key.util';
import { normalizeInvoiceTaxRateNumber } from '../../invoicing/utils/invoice-tax-rate.util';
import { amountToSpanishWords } from '@common/utils/amount-in-words.util';
import { resolveFiscalIssuerForPrint } from '../services/fiscal-issuer-identity';
import { roundMoney2 } from '../../taxes/utils/final-price.util';
import {
  DEFAULT_STORE_TIMEZONE,
  formatStoreDate,
} from '@common/utils/store-timezone.util';
import {
  PRINTED_STORE_ADDRESS_WHERE,
  declaresSellingStore,
} from '../../invoicing/utils/establishment-address.util';

/**
 * A.3 (CP-facturacion-impuesto-incluido-redondeo, F-066) — el mapeador es una
 * función pura sin DI, así que el log estructurado del fallback sale por un
 * `Logger` de módulo. Dispara SOLO cuando el snapshot falta y se recompone:
 * carta/tirilla mostrando un recompute mientras el snapshot y el CUFE dicen
 * otro es exactamente lo que B.2 verifica que no pase en silencio.
 */
const fallbackLogger = new Logger('FiscalDocumentPrintMapper');

/**
 * UNA sola proyección `invoices` → modelo de impresión, compartida por los dos
 * proveedores fiscales (factura y nota de crédito).
 *
 * Está extraída y no duplicada a propósito. La versión anterior tenía la
 * proyección entera dentro de `fiscal-invoice.provider.ts` y la nota de crédito
 * no la tenía en absoluto: devolvía una muestra fabricada en el camino REAL de
 * impresión (`print-gateway.service.ts:174`), o sea que imprimir una nota de
 * crédito real entregaba al cliente un documento fiscal con el NIT de un tercero
 * («Compañía Minera y Comercial del Pacífico S.A.», `800.123.987-6`) y un CUFE
 * inexistente, con formato impecable. Copiar la proyección habría dejado dos
 * implementaciones del mismo contrato, que es exactamente el patrón que ya
 * produjo divergencias medidas en este dominio.
 */
/**
 * Los campos de cada relación abajo son EXACTAMENTE los que el mapeador lee
 * más abajo — no una lista adivinada. Medido leyendo el `return` completo de
 * `mapFiscalDocumentToPrintData` (E.9, 2026-08-25): antes, `organization` y
 * `store` entraban con `include` completo (36 y 23 columnas para leer 7 y 6)
 * y `customer` era `true` — la relación es `customer users?` (comprobado en
 * `schema.prisma`), o sea las **31 columnas de `users`, incluidas `password`
 * y `two_factor_secret`**, en cada render fiscal, para leer 4. Hoy no era una
 * fuga (`StandardPrintDataModel` es una proyección explícita de 4 campos y no
 * hay `console.`/`logger.`/`JSON.stringify` del objeto crudo en estos
 * proveedores — comprobado con `grep`), pero el hash quedaba en el montón de
 * un proceso que compone HTML, a un `logger.debug(invoice)` futuro de
 * convertirse en fuga real. `resolution` ya usaba `select` con
 * `RESOLUTION_PUBLIC_SELECT` — el idioma correcto ya vivía en este mismo
 * archivo, sólo en dos de las cuatro relaciones.
 *
 * Verificado contra los TRES consumidores de este `include`
 * (`fiscal-invoice.provider.ts`, `credit-note.provider.ts`,
 * `fiscal-credit-note.provider.ts`): ninguno toca `organization`/`store`/
 * `customer` por su cuenta, todos pasan el `invoice`/`note` completo a este
 * mapeador. Angostar aquí no les rompe nada; si alguno empieza a leer un
 * campo nuevo de estas relaciones, el `select` de abajo es lo primero que hay
 * que tocar, no lo último.
 */
export const FISCAL_DOCUMENT_PRINT_INCLUDE = {
  invoice_items: {
    include: {
      product: {
        select: {
          sku: true,
          barcode: true,
        },
      },
      product_variant: {
        select: {
          sku: true,
          barcode: true,
        },
      },
      invoice_taxes: {
        select: {
          tax_name: true,
          tax_rate: true,
          tax_amount: true,
          // F-212 — el desambiguador de magnitud mira el TIPO antes que el
          // valor: sin `tax_type` no se puede distinguir un IVA con fracción
          // colada (0.19) de un ICA legítimo sub-1 %.
          tax_type: true,
        },
      },
    },
  },
  invoice_taxes: true,
  resolution: { select: RESOLUTION_PUBLIC_SELECT },
  organization: {
    select: {
      name: true,
      legal_name: true,
      tax_id: true,
      phone: true,
      email: true,
      logo_url: true,
      // E.11 casilla 1 — campos que `resolveFiscalIssuerForPrint` necesita para
      // alimentar el resolvedor único de identidad fiscal: el alcance decide
      // de qué settings sale `fiscal_data`, y las columnas son el respaldo.
      fiscal_scope: true,
      document_type: true,
      person_type: true,
      organization_settings: { select: { settings: true } },
      addresses: {
        take: 1,
        select: {
          address_line1: true,
          city: true,
          state_province: true,
          municipality_code: true,
          postal_code: true,
          phone_number: true,
        },
      },
    },
  },
  // `stores` NO tiene columnas `phone` ni `email` — comprobado contra
  // `schema.prisma` (el modelo no las declara) tras un 500
  // (`PrismaClientValidationError`) al pedirlas en `select`. Con el `include`
  // completo anterior ya salían `undefined` en silencio por la misma razón
  // (Prisma sólo devuelve columnas que existen); el mapeador ya asume esa
  // ausencia con `store.phone || org.phone` y `store.email || org.email`, así
  // que el `select` no cambia ningún dato mostrado — sólo hace explícito lo
  // que ya era cierto.
  store: {
    select: {
      name: true,
      legal_name: true,
      tax_id: true,
      logo_url: true,
      // E.11 casilla 1 — bajo `fiscal_scope = 'STORE'` la identidad que firmó
      // el XML vive aquí (`settings.fiscal_data`).
      store_settings: { select: { settings: true } },
      // Sin `take`: con NIT de la organización se elige la del local que vende.
      addresses: {
        where: PRINTED_STORE_ADDRESS_WHERE,
        orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
        select: {
          id: true,
          type: true,
          is_primary: true,
          country_code: true,
          address_line1: true,
          city: true,
          state_province: true,
          municipality_code: true,
          postal_code: true,
          phone_number: true,
        },
      },
    },
  },
  customer: {
    select: {
      first_name: true,
      last_name: true,
      // A NIT customer keeps its business name only here (`JuridicaNameRule`).
      legal_name: true,
      document_number: true,
      phone: true,
      email: true,
      // CP-print-token-flow A.2 — dirección del adquirente. Solo las
      // columnas que `mapUserAddress` lee (`addresses` NO tiene `country`,
      // solo `country_code` — ver schema.prisma `model addresses`).
      addresses: {
        take: 1,
        select: {
          address_line1: true,
          address_line2: true,
          city: true,
          state_province: true,
          country_code: true,
        },
      },
    },
  },
} as const;

/** QUI-1526 — las facturas de venta también leen el envío y el código de su pedido. */
export const FISCAL_INVOICE_PRINT_INCLUDE = {
  ...FISCAL_DOCUMENT_PRINT_INCLUDE,
  order: { select: { ...ORDER_SHIPPING_SELECT, ...ORDER_REFERENCE_SELECT } },
};

export interface FiscalDocumentPrintOptions {
  /** PNG del QR ya generado, en base64. Se pasa hecho porque generarlo es I/O. */
  qrBase64?: string;
  /** Etiqueta de estado cuando la DIAN aceptó el documento. */
  acceptedLabel?: string;
  /** Etiqueta de estado mientras no hay aceptación. */
  pendingLabel?: string;
  /**
   * Número del documento que este documento referencia. En una nota de crédito
   * es la factura corregida, y el anexo exige que aparezca impresa: una nota sin
   * referencia no es verificable contra nada.
   */
  referenceDocumentNumber?: string;
  /**
   * URL YA FIRMADA del logo (o `undefined` si no hay logo / la firma falló).
   * Este mapeador es una función pura sin DI, así que no puede llamar a
   * `S3Service` por su cuenta — cada provider llamante resuelve la key cruda
   * con `resolveRawLogoKey()` (abajo) y la firma antes de invocar
   * `mapFiscalDocumentToPrintData`, igual que ya hacía con `qrBase64`. Sin
   * este campo, el `logo_url` que llega al compositor sería la KEY desnuda
   * de S3, el `<img>` daría 404 y el papel mostraría `alt="Logo"` literal.
   */
  signedLogoUrl?: string;
  /**
   * C.2 (CP-pos-exclusive-tax-double-charge, ADR-12) — base monetaria que
   * declara el PROVIDER llamante, NUNCA este mapeador ni la plantilla
   * (`print-gateway.service.ts:714-721` fusiona columnas por `id`). Nombrado
   * en snake_case a propósito, igual que el campo del modelo
   * (`StandardPrintDataModel.money_basis`): sin traducción, para que quede
   * trivial auditar que el mapeador reenvía exactamente lo que el provider
   * decidió.
   *
   * OPCIONAL: `profile-preview.service.ts:644` (fuera del alcance de C.2 —
   * dominio `invoicing/profiles`, no `print-formats`) llama a este mapeador
   * sin este campo. Si se vuelve requerido, ese call site deja de compilar
   * y arreglarlo excede el alcance de este paso. El default vive en
   * `mapFiscalDocumentToPrintData` (`?? 'taxable_base'`, R-2 de ADR-12); los
   * cuatro providers de este dominio SÍ lo pasan explícito siempre.
   */
  money_basis?: 'gross' | 'taxable_base';
  /**
   * C.2 (ADR-12) — espejo backend de `selectPrintsVatBreakdown`, ya resuelto
   * por el provider llamante con `resolvePrintsVatBreakdownForPrint(org, store)`
   * sobre las filas que su propio `include` trae en memoria
   * (`FISCAL_DOCUMENT_PRINT_INCLUDE` ya las declara para los cuatro).
   *
   * OPCIONAL por el mismo motivo que `money_basis` — ver comentario arriba.
   * Default `?? false` (R-2 de ADR-12: fail-closed, "un papel no se retracta").
   */
  prints_vat_breakdown?: boolean;
  /**
   * B17 — zona horaria de la tienda, resuelta por el provider llamante vía
   * `resolveStoreTimezone()` (una sola vez por documento, igual que
   * `signedLogoUrl`/`qrBase64`). Este mapeador es una función pura sin DI y
   * no puede resolverla por su cuenta. Sin este campo cae a
   * `DEFAULT_STORE_TIMEZONE` (America/Bogota) — mismo fallback que el resto
   * del módulo de analítica/impresión.
   */
  tz?: string;
}

/**
 * Key cruda de S3 del logo del emisor: tienda primero, organización como
 * fallback — misma prioridad que usaba el `logo_url` de abajo antes de que
 * la firma se moviera al provider. Exportada para que cada provider pueda
 * resolverla, firmarla con `S3Service`, y pasar el resultado como
 * `signedLogoUrl`.
 */
export function resolveRawLogoKey(invoice: any): string | undefined {
  const store = invoice?.store || {};
  const org = invoice?.organization || {};
  return store.logo_url || org.logo_url || undefined;
}

/**
 * A.3 — contrato decimal del papel, pineado como `CurrencyFormatService`:
 * `minimum/maximumFractionDigits: 2` siempre. Sin el pineado, `toLocaleString`
 * usa 0–3 decimales según la magnitud y `$3000` se imprime `$3.000` mientras
 * el XML declara `3000.00`: el adquiriente suma distinto que la factura.
 *
 * F-007 — helper compartido: el override fiscal de
 * `pos-sale-ticket.provider.ts` lo reusa para que la tirilla con snapshot
 * pinte la misma precisión que el documento fiscal (mismo modelo, una sola
 * precisión: `'$5.000,00'`).
 */
export const formatFiscalMoney = (n: number) =>
  `$${Number(n || 0).toLocaleString('es-CO', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

export function mapFiscalDocumentToPrintData(
  invoice: any,
  options: FiscalDocumentPrintOptions = {},
): StandardPrintDataModel {
  const store = invoice.store || {};
  const org = invoice.organization || {};
  const cust = invoice.customer || ({} as any);
  const res = invoice.resolution || ({} as any);
  // B17 — antes formateaba con `toLocaleDateString('es-CO')`, que usa la
  // zona del CONTENEDOR (UTC), no la de la tienda.
  const tz = options.tz ?? DEFAULT_STORE_TIMEZONE;

  const items = (invoice.invoice_items || []).map((it: any, idx: number) => {
    const rawUnitPrice = Number(it.unit_price ?? it.price ?? 0);
    const lineTaxAmount = Number(it.tax_amount || 0);
    const lineQuantity = Number(it.quantity || 1);
    const snapshotLineTotal = it.total_amount ?? it.total_price ?? it.total;
    // C.7 — el documento fiscal declara `money_basis: 'taxable_base'` y su pie
    // imprime `Subtotal:` desde `invoices.subtotal_amount`, que es la BASE. La
    // columna de total de línea leía `invoice_items.total_amount`, que es el
    // BRUTO: verificado sobre la factura 66, línea 145 = 289.000 × 1 + 54.910
    // de IVA = 343.910. Asi que Σ(columna) daba 5.577.530 contra
    // `Subtotal: $4.687.000`, y la condición negativa de C.3 —si hay fila
    // `Subtotal`, Σ líneas la iguala sin residuo— fallaba en los cuatro
    // documentos que pasan por este mapeador. Se imprime la base de línea
    // (`total_amount − tax_amount`); el impuesto ya viaja en la fila
    // `Impuestos:` y en la DISCRIMINACIÓN DE IMPUESTOS, y contarlo dos veces
    // en el mismo papel es exactamente lo que este plan persigue.
    //
    // Sin snapshot se conserva el fallback histórico intacto (`unitario ×
    // cantidad`, que ya es base para una línea exclusiva): restarle impuesto
    // a un total que nadie persistió sería inventar una base.
    const totalPrice =
      snapshotLineTotal === null || snapshotLineTotal === undefined
        ? rawUnitPrice * lineQuantity
        : roundMoney2(Number(snapshotLineTotal) - lineTaxAmount);
    // `invoice_items.is_inclusive` marca la línea cuyo `unit_price` YA lleva el
    // impuesto dentro: bajo base gravable ese unitario contradice su propia
    // columna de total, así que se deriva de la base de línea.
    const unitPrice =
      it.is_inclusive === true && lineQuantity > 0
        ? roundMoney2(totalPrice / lineQuantity)
        : rawUnitPrice;
    const variantSku =
      it.sku ||
      it.product_variant?.sku ||
      it.product?.sku ||
      it.product_variant?.barcode ||
      it.product?.barcode ||
      (it.product_id ? String(it.product_id) : String(idx + 1));

    // F-212 — las filas ya escritas con la FRACCIÓN colada (`0.19` en una
    // columna cuyo contrato es PORCENTAJE) no se corrigen en la base: decisión
    // del dueño del producto, «lo que se pudrió podrido queda» (ADR-15 §7). Por
    // eso la tolerancia vive en el lector: sin ella la factura 67 y la nota 170
    // seguirían imprimiendo «0.19 %» para siempre. El escritor ya no puede
    // producir filas nuevas así (`normalizeInvoiceTaxRate` en
    // `buildInvoiceTaxCreateInput` y en `credit-notes.service.ts`).
    let taxRate = Number(it.tax_rate || 0);
    if (!taxRate && it.invoice_taxes && it.invoice_taxes.length > 0) {
      taxRate = normalizeInvoiceTaxRateNumber(
        it.invoice_taxes[0].tax_rate,
        it.invoice_taxes[0].tax_type,
      );
    } else if (
      !taxRate &&
      invoice.invoice_taxes &&
      invoice.invoice_taxes.length === 1 &&
      Number(it.tax_amount) > 0
    ) {
      taxRate = normalizeInvoiceTaxRateNumber(
        invoice.invoice_taxes[0].tax_rate,
        invoice.invoice_taxes[0].tax_type,
      );
    }

    const discountAmt = Number(it.discount_amount || 0);

    return {
      index: idx + 1,
      product_name: it.description || it.name || 'Ítem',
      variant_sku: variantSku,
      quantity: Number(it.quantity || 1),
      unit_price: unitPrice,
      unit_price_formatted: formatFiscalMoney(unitPrice),
      discount_amount: discountAmt,
      discount_formatted:
        discountAmt > 0 ? `-${formatFiscalMoney(discountAmt)}` : undefined,
      tax_rate: taxRate,
      tax_amount: Number(it.tax_amount || 0),
      total_price: totalPrice,
      total_price_formatted: formatFiscalMoney(totalPrice),
    };
  });

  const taxesMap = new Map<string, { name: string; rate: number; base_amount: number; tax_amount: number }>();
  for (const t of invoice.invoice_taxes || []) {
    const name = t.tax_name || 'IVA';
    // F-212 — misma tolerancia que arriba: la fila vieja con `0.19` se lee
    // como 19 % en el papel sin que nadie toque el dato persistido.
    const rate = normalizeInvoiceTaxRateNumber(t.tax_rate, t.tax_type);
    const key = `${name}_${rate}`;
    const base = Number(t.taxable_amount || 0);
    const amt = Number(t.tax_amount || 0);
    const existing = taxesMap.get(key);
    if (existing) {
      existing.base_amount += base;
      existing.tax_amount += amt;
    } else {
      taxesMap.set(key, { name, rate, base_amount: base, tax_amount: amt });
    }
  }
  const taxes = Array.from(taxesMap.values()).map((t) => ({
    ...t,
    base_formatted: formatFiscalMoney(t.base_amount),
    tax_formatted: formatFiscalMoney(t.tax_amount),
  }));

  const subtotal = Number(invoice.subtotal_amount ?? 0);
  const discount = Number(invoice.discount_amount ?? 0);
  const tax = Number(invoice.tax_amount ?? 0);
  // E.11 casilla 1 — la retención viaja al papel. INFORMATIVA: no resta del
  // total (`invoice-calculator.service.ts`: «Retenciones ... NUNCA restan del
  // total»), igual que la fila «Retencion:» del builder PDF.
  const withholding = Number(invoice.withholding_amount ?? 0);
  // F-050: `??`, no `||`. Una factura de valor CERO (`total_amount = 0`) es
  // legal y es falsy: con `||` el mapeador la RECALCULABA en floats por la
  // ruta que se supone que «nunca recalcula». Solo lo ausente recompone.
  const snapshotTotal = invoice.total_amount;
  const total =
    snapshotTotal === null || snapshotTotal === undefined
      ? subtotal - discount + tax
      : Number(snapshotTotal);
  if (snapshotTotal === null || snapshotTotal === undefined) {
    // F-066: cada disparo del fallback deja traza estructurada (factura +
    // snapshot vs recompute) para que B.2 distinga «imprimió el snapshot» de
    // «imprimió un recompute».
    fallbackLogger.warn({
      event: 'fiscal_print_total_fallback',
      invoice_id: invoice?.id ?? null,
      invoice_number: invoice?.invoice_number ?? null,
      snapshot: {
        subtotal_amount: invoice?.subtotal_amount ?? null,
        discount_amount: invoice?.discount_amount ?? null,
        tax_amount: invoice?.tax_amount ?? null,
        total_amount: null,
      },
      recomputed_total: total,
    });
  }

  const accepted = invoice.dian_status === 'accepted';

  // E.11 casilla 1 — el emisor ya NO es `org.tax_id` crudo: pasa por el
  // resolvedor único de identidad fiscal con la MISMA asimetría estricta que
  // `generatePdf` (documento electrónico → estricto; recibo interno o borrador
  // → permisivo). Si el resolvedor falla para un documento electrónico, el
  // carril del PDF legal también falla hoy: el HTML deja de imprimir un NIT
  // divergente y falla IGUAL — paridad por construcción.
  const issuer = resolveFiscalIssuerForPrint(
    org,
    store,
    invoice.dian_status !== 'not_applicable',
    declaresSellingStore(invoice.invoice_type),
    invoice.xml_document,
  );

  const PAYMENT_MEANS_LABELS: Record<string, string> = {
    '10': 'Efectivo',
    '42': 'Consignación / Transferencia',
    '47': 'Transferencia Débito Bancaria',
    '48': 'Tarjeta de Crédito',
    '49': 'Tarjeta de Débito',
    '20': 'Cheque',
    '1': 'Instrumento no definido',
    'ZZZ': 'Acuerdo mutuo',
  };

  const formLabel =
    invoice.payment_form === '2'
      ? 'Crédito'
      : invoice.payment_form === '1'
        ? 'Contado'
        : undefined;
  const meansLabel = invoice.payment_means_code
    ? PAYMENT_MEANS_LABELS[invoice.payment_means_code] || invoice.payment_means_code
    : undefined;
  const paymentMethod =
    formLabel && meansLabel
      ? `${formLabel} (${meansLabel})`
      : formLabel || meansLabel || undefined;

  return {
    store: {
      // Nombre comercial: el del dueño del alcance, como el trade_name del PDF.
      name:
        issuer.trade_name || store.name || org.name || issuer.legal_name || 'Vendix',
      legal_name: issuer.legal_name || store.legal_name || org.legal_name,
      tax_id: issuer.nit_display !== 'N/A' ? issuer.nit_display : undefined,
      phone: issuer.phone,
      email: issuer.email,
      address: issuer.fiscal_address || undefined,
      city: issuer.city || undefined,
      logo_url: options.signedLogoUrl,
      fiscal_qualities: issuer.fiscal_qualities,
      fiscal_responsibilities: issuer.tax_responsibilities.length
        ? issuer.tax_responsibilities
        : undefined,
    },
    customer: {
      // The invoice acquirer snapshot is what the XML and the legal PDF use;
      // the live customer record is only the fallback. A NIT customer has its
      // name in `legal_name` with empty first/last names, so composing first +
      // last alone printed "Consumidor Final" on a company invoice.
      name:
        invoice.customer_name?.trim() ||
        cust.legal_name?.trim() ||
        `${cust.first_name || ''} ${cust.last_name || ''}`.trim() ||
        'Consumidor Final',
      tax_id:
        invoice.customer_tax_id || cust.document_number || '222222222222',
      phone: invoice.customer_phone || cust.phone,
      email: invoice.customer_email || cust.email,
      // CP-print-token-flow A.2 — dirección del adquirente desde
      // `users.addresses[0]` (los providers la incluyen). Sin direcciones
      // `mapUserAddress` devuelve `{}` y el compositor no emite la fila
      // (invariante 1): NO se fabrica un domicilio en Bogotá para el
      // Consumidor Final — eso mandaba a la DIAN la ubicación de un
      // adquirente que nadie capturó.
      ...mapUserAddress(cust.addresses?.[0]),
    },
    document: {
      id: invoice.id,
      // `invoices` NO tiene columna `prefix`: comprobado contra el esquema vivo
      // el 2026-08-24 (`information_schema.columns` devuelve 0 filas) y
      // `schema.prisma` no la declara. Compilaba porque los getters de
      // StorePrismaService devuelven `any` (`private scoped_client: any`), o sea
      // que el acceso a campo no se typechequea: leer una columna inexistente da
      // `undefined` en silencio.
      //
      // El prefijo YA viene dentro de `invoice_number`. Por eso `prefix` se deja
      // fuera a propósito en vez de rellenarlo desde la resolución: el
      // compositor imprime `doc.prefix ? doc.prefix + '-' : ''` antes del
      // número, así que poblarlo daría `QA-#QA107` — el prefijo dos veces.
      number: invoice.invoice_number
        ? String(invoice.invoice_number)
        : String(invoice.id),
      date: invoice.issue_date
        ? new Date(invoice.issue_date).toISOString()
        : new Date().toISOString(),
      date_formatted: invoice.issue_date
        ? formatStoreDate(new Date(invoice.issue_date), tz)
        : formatStoreDate(new Date(), tz),
      valid_until: invoice.due_date
        ? new Date(invoice.due_date).toISOString()
        : undefined,
      valid_until_formatted: invoice.due_date
        ? formatStoreDate(new Date(invoice.due_date), tz)
        : undefined,
      payment_method: paymentMethod,
      state: invoice.dian_status || 'draft',
      state_label: accepted
        ? options.acceptedLabel || 'Aprobada por DIAN'
        : options.pendingLabel || 'Pendiente',
      notes: invoice.notes || undefined,
      reference_document_number: options.referenceDocumentNumber,
      order_reference: invoiceOrderReferenceText(invoice),
      // QUI-1526 — envío del pedido, informativo: no toca `customer` (el
      // adquirente que va en el XML) ni los totales. Sin envío, sin claves.
      ...invoiceShippingFields(invoice),
    },
    // C.2 (ADR-12) — reenvío literal de lo que el provider decidió: este
    // mapeador no elige, no convierte, sólo coloca lo recibido en el modelo.
    // El `??` sólo protege al llamante fuera de alcance que no declara nada
    // (`profile-preview.service.ts:644`) con el default seguro de R-2; los
    // cuatro providers de este dominio siempre pasan un valor explícito.
    money_basis: options.money_basis ?? 'taxable_base',
    prints_vat_breakdown: options.prints_vat_breakdown ?? false,
    fiscal: {
      cufe: invoice.cufe || undefined,
      qr_code_content: invoice.qr_code || undefined,
      qr_code_png_base64: options.qrBase64,
      resolution_number: res.resolution_number,
      resolution_prefix: res.prefix,
      resolution_range_from: res.range_from,
      resolution_range_to: res.range_to,
      resolution_date: res.resolution_date
        ? formatStoreDate(new Date(res.resolution_date), tz)
        : undefined,
      resolution_valid_from: res.valid_from
        ? formatStoreDate(new Date(res.valid_from), tz)
        : undefined,
      resolution_valid_to: res.valid_to
        ? formatStoreDate(new Date(res.valid_to), tz)
        : undefined,
    },
    items,
    taxes,
    totals: {
      subtotal,
      subtotal_formatted: formatFiscalMoney(subtotal),
      discount_total: discount,
      discount_total_formatted: formatFiscalMoney(discount),
      shipping_total: 0,
      shipping_total_formatted: '$0',
      tax_total: tax,
      tax_total_formatted: formatFiscalMoney(tax),
      withholding_total: withholding,
      withholding_total_formatted: formatFiscalMoney(withholding),
      grand_total: total,
      grand_total_formatted: formatFiscalMoney(total),
      // Mismo `total` que la fila en cifras: una segunda fuente aquí sería una
      // contradicción interna del documento legal.
      grand_total_in_words: Number.isFinite(total)
        ? amountToSpanishWords(total, { suffix: 'M/CTE' })
        : undefined,
    },
  };
}
