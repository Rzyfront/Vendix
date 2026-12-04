import { Prisma } from '@prisma/client';

import { SubscriptionFiscalService } from './subscription-fiscal.service';
import { ProviderInvoiceData } from '../../../store/invoicing/providers/invoice-provider.interface';
import { create } from 'xmlbuilder2';
import {
  UblCommonBuilder,
  UblDocumentLine,
} from '../../../store/invoicing/providers/dian-direct/xml/ubl-common.builder';
import { DianTotalsValidator } from '../../../store/invoicing/providers/dian-direct/xml/dian-totals.validator';
import { UBL_NAMESPACES } from '../../../store/invoicing/providers/dian-direct/xml/xml-namespaces';
import { SUBSCRIPTION_VAT_EXCLUSION_NOTE } from '../../../store/subscriptions/types/subscription-invoice-fiscal.contract';
import { dianLineExtensionTotal } from '../../../../common/money-kernel/dian-money';

jest.mock('../../../../common/helpers/invoice-control.helper', () => ({
  resolveInvoiceControl: jest.fn().mockReturnValue(undefined),
}));

/**
 * IVA REAL EN LA FACTURA DE SUSCRIPCIÓN (S13 / F-A A2).
 *
 * `issueInvoice` ya persiste la línea gravada (`vat_excluded: false` +
 * `tax_rate_pct`) y cobra el IVA en `tax_amount`/`total`. El emisor fiscal la
 * declaraba igual como EXCLUIDA: sin filas de impuesto, con la leyenda del art.
 * 476 y un documento que no cerraba contra el total cobrado.
 *
 * Se ejercita `buildProviderData` —el único armado del payload por el que pasan
 * todas las facturas de suscripción, de tienda o de organización— sobre un
 * servicio sin dependencias: el tramo sólo usa `logger` y `technicalKeyVault`.
 */

interface Internals {
  logger: { warn: jest.Mock; log: jest.Mock };
  technicalKeyVault: { reveal: jest.Mock };
  buildProviderData(
    invoice: unknown,
    fiscalNumber: string,
    resolution: unknown,
  ): ProviderInvoiceData;
}

function makeService(): Internals {
  const service = Object.create(
    SubscriptionFiscalService.prototype,
  ) as unknown as Internals;
  service.logger = { warn: jest.fn(), log: jest.fn() };
  service.technicalKeyVault = { reveal: jest.fn().mockReturnValue('k') };
  return service;
}

interface InvoiceInput {
  unitPrice: string;
  taxRatePct?: string;
  taxAmount: string;
  total: string;
  subtotal: string;
  credit?: string;
}

function makeInvoice(input: InvoiceInput) {
  const line: Record<string, unknown> = {
    description: 'Suscripción Vendix Pro',
    quantity: 1,
    unit_price: input.unitPrice,
    total: input.unitPrice,
    item_code: 'VDX-PRO',
    unit_code: 'LUN',
    vat_excluded: true,
    meta: { plan_id: 1, plan_code: 'pro', billing_cycle: 'monthly' },
  };
  if (input.taxRatePct) {
    line.vat_excluded = false;
    line.tax_rate_pct = input.taxRatePct;
  }
  return {
    id: 1,
    invoice_number: 'SAAS-0001',
    state: 'issued',
    issued_at: new Date('2026-12-01T15:00:00Z'),
    due_at: new Date('2026-12-08T15:00:00Z'),
    period_start: new Date('2026-12-01T15:00:00Z'),
    period_end: new Date('2027-01-01T15:00:00Z'),
    subtotal: new Prisma.Decimal(input.subtotal),
    tax_amount: new Prisma.Decimal(input.taxAmount),
    total: new Prisma.Decimal(input.total),
    currency: 'COP',
    line_items: [line],
    metadata: input.credit
      ? { credit_applied: input.credit, document_discount: input.credit }
      : { credit_applied: '0.00', document_discount: '0.00' },
    store_id: 1,
    store_subscription_id: 1,
    payments: [],
    store_subscription: {
      plan: { name: 'Pro', code: 'pro', billing_cycle: 'monthly' },
      store: { id: 1, name: 'Tienda', organizations: null },
    },
  };
}

const RESOLUTION = { id: 1, resolution_number: '1876', document_type: 'invoice' };

function build(input: InvoiceInput) {
  const service = makeService();
  const data = service.buildProviderData(
    makeInvoice(input),
    'SETP990000001',
    RESOLUTION,
  );
  return { service, data, items: data.items as UblDocumentLine[] };
}

/** Lo que la DIAN recompone: Σ líneas + impuestos − descuento de documento. */
function declaredTotal(data: ProviderInvoiceData): string {
  return new Prisma.Decimal(dianLineExtensionTotal(data.items as UblDocumentLine[]))
    .plus(data.tax_amount)
    .minus(data.discount_amount ?? 0)
    .toFixed(2);
}

describe('Factura de suscripción · IVA del plan', () => {
  it('tarifa 0: la línea sigue EXCLUIDA, sin filas de IVA y con la leyenda del art. 476', () => {
    const { data, items, service } = build({
      unitPrice: '100000.00',
      subtotal: '100000.00',
      taxAmount: '0.00',
      total: '100000.00',
    });

    expect(items).toHaveLength(1);
    expect(items[0].omit_tax_total).toBe(true);
    expect(items[0].tax_amount).toBe('0.00');
    expect(items[0].total_amount).toBe('100000.00');
    expect(items[0].discount_amount).toBe('0.00');
    expect(data.taxes).toEqual([]);
    expect(data.tax_amount).toBe('0.00');
    expect(data.subtotal_amount).toBe('100000.00');
    expect(data.discount_amount).toBe('0.00');
    expect(data.total_amount).toBe('100000.00');
    expect(data.notes).toBe(
      `Factura electrónica generada desde la factura SaaS SAAS-0001. ${SUBSCRIPTION_VAT_EXCLUSION_NOTE}`,
    );
    expect(service.logger.warn).not.toHaveBeenCalled();
  });

  it('tarifa 0 con crédito por cambio de plan: el descuento sigue siendo de DOCUMENTO', () => {
    const { data, items } = build({
      unitPrice: '100000.00',
      subtotal: '70000.00',
      taxAmount: '0.00',
      total: '70000.00',
      credit: '30000.00',
    });

    expect(items[0].discount_amount).toBe('0.00');
    expect(items[0].total_amount).toBe('100000.00');
    expect(data.discount_amount).toBe('30000.00');
    expect(data.subtotal_amount).toBe('100000.00');
    expect(declaredTotal(data)).toBe('70000.00');
  });

  it('tarifa 19: la línea es GRAVADA, declara su IVA y el total = subtotal + IVA', () => {
    const { data, items, service } = build({
      unitPrice: '100000.00',
      taxRatePct: '19.00',
      subtotal: '100000.00',
      taxAmount: '19000.00',
      total: '119000.00',
    });

    expect(items[0].omit_tax_total).toBe(false);
    expect(items[0].tax_amount).toBe('19000.00');
    expect(items[0].total_amount).toBe('119000.00');
    expect(data.taxes).toEqual([
      {
        tax_name: 'IVA',
        tax_type: 'iva',
        tax_rate: '19.00',
        taxable_amount: '100000.00',
        tax_amount: '19000.00',
      },
    ]);
    expect(data.subtotal_amount).toBe('100000.00');
    expect(data.tax_amount).toBe('19000.00');
    expect(data.total_amount).toBe('119000.00');
    expect(declaredTotal(data)).toBe('119000.00');
    expect(data.notes).toBe(
      'Factura electrónica generada desde la factura SaaS SAAS-0001.',
    );
    expect(data.notes).not.toContain('476');
    expect(service.logger.warn).not.toHaveBeenCalled();
  });

  it('tarifa 19 con centavos: IVA redondeado a 2 decimales como lo cobró la facturación', () => {
    // 49.999,99 × 19 % = 9.499,9981 → 9.500,00
    const { data, items, service } = build({
      unitPrice: '49999.99',
      taxRatePct: '19.00',
      subtotal: '49999.99',
      taxAmount: '9500.00',
      total: '59499.99',
    });

    expect(items[0].tax_amount).toBe('9500.00');
    expect(data.taxes[0].taxable_amount).toBe('49999.99');
    expect(data.tax_amount).toBe('9500.00');
    expect(declaredTotal(data)).toBe('59499.99');
    expect(service.logger.warn).not.toHaveBeenCalled();
  });

  it('tarifa 19 con crédito: el crédito baja a la línea y el IVA se calcula sobre el neto', () => {
    // Neto 70.000,55 × 19 % = 13.300,1045 → 13.300,10
    const { data, items, service } = build({
      unitPrice: '100000.55',
      taxRatePct: '19.00',
      subtotal: '70000.55',
      taxAmount: '13300.10',
      total: '83300.65',
      credit: '30000.00',
    });

    expect(items[0].discount_amount).toBe('30000.00');
    expect(items[0].tax_amount).toBe('13300.10');
    expect(items[0].total_amount).toBe('83300.65');
    expect(data.discount_amount).toBe('0.00');
    expect(data.subtotal_amount).toBe('70000.55');
    expect(data.taxes[0].taxable_amount).toBe('70000.55');
    expect(data.tax_amount).toBe('13300.10');
    expect(declaredTotal(data)).toBe('83300.65');
    expect(service.logger.warn).not.toHaveBeenCalled();
  });

  /**
   * El payload entero por el builder UBL real y la compuerta de totales que
   * corre antes de firmar (FAU04/FAU06/FAU14 y cuota de línea). Mismo armado que
   * `ubl-fau04-header-line-agreement.spec.ts`.
   */
  describe('el XML que resulta pasa la compuerta de totales DIAN', () => {
    function emitXml(data: ProviderInvoiceData): string {
      const doc = create({ version: '1.0', encoding: 'UTF-8' }).ele(
        UBL_NAMESPACES.INVOICE,
        'Invoice',
        {
          'xmlns:cac': UBL_NAMESPACES.CAC,
          'xmlns:cbc': UBL_NAMESPACES.CBC,
          'xmlns:ext': UBL_NAMESPACES.EXT,
        },
      );
      const items = data.items as UblDocumentLine[];
      UblCommonBuilder.buildTaxTotals(doc, data.taxes, 'COP');
      UblCommonBuilder.buildLegalMonetaryTotal(
        doc,
        {
          discount_amount: data.discount_amount ?? '0.00',
          tax_amount: data.tax_amount,
          items,
          taxes: data.taxes,
        },
        'COP',
      );
      UblCommonBuilder.buildInvoiceLines(doc, items, data.taxes, 'COP');
      return doc.end({ prettyPrint: false });
    }

    function payable(xml: string): string | undefined {
      return /<cbc:PayableAmount currencyID="COP">([^<]*)</.exec(xml)?.[1];
    }

    function expectClean(xml: string): void {
      const result = DianTotalsValidator.validate(xml);
      expect(result.violations.map((v) => `${v.rule}: ${v.message}`)).toEqual([]);
      expect(result.valid).toBe(true);
    }

    it('tarifa 0: sin grupos de impuesto y paga el total de siempre', () => {
      const { data } = build({
        unitPrice: '100000.00',
        subtotal: '100000.00',
        taxAmount: '0.00',
        total: '100000.00',
      });
      const xml = emitXml(data);
      expect(xml).not.toContain('cac:TaxTotal');
      expect(payable(xml)).toBe('100000.00');
      expectClean(xml);
    });

    it('tarifa 19 con crédito y centavos: IVA de línea y cabecera cuadran', () => {
      const { data } = build({
        unitPrice: '100000.55',
        taxRatePct: '19.00',
        subtotal: '70000.55',
        taxAmount: '13300.10',
        total: '83300.65',
        credit: '30000.00',
      });
      const xml = emitXml(data);
      expect(xml).toContain('<cbc:Percent>19.00</cbc:Percent>');
      expect(payable(xml)).toBe('83300.65');
      expectClean(xml);
    });
  });
});
