import type {
  OrderItemRestockCostEvent,
  RefundRestockCostEvent,
} from '../../orders/shared/refund-restock-cost.event';
import type { ReturnDecisionCostEvent } from '../../orders/shared/return-decision-cost.event';
import type { CostExit, ExitRef } from '../../orders/shared/cost-exit';
import { AuditResource } from '@common/audit/audit.service';
import { PARTIAL_DISPOSITION_ACTION } from '../../kitchen-fire/partial-disposition.util';
import { findProductionOrderForLine } from '../../production/production-order-pairing.util';
import {
  REFUND_INTEREST_SELECT,
  decidedInterestOf,
} from '../../orders/shared/credit-interest-return.util';
import { unbookedRefundAmount } from './manual-refund-accounting.util';
import { readManualItems } from '../../invoicing/credit-notes/manual-return-note.util';
import { createHash } from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { resolvePaymentInvoiceBranch } from './payment-invoice-branch.util';
import {
  financialAccountEntityId,
  hasPreviousBooks,
  layawayEntityId,
  lodgingReservationEntityId,
  orderCollectionEntityId,
  orderSaleEntityId,
  payableBalance,
  payableEntityId,
  dispatchNoteEntityId,
  postedOriginEntityId,
  previousProvisionBook,
  purchaseOrderPayableByBook,
  supplierAdvanceByBook,
  serviceDepositEntityId,
  walletSpendByBook,
} from './origin-entity.util';
import {
  ADVANCE_DEDUCTION_CARRY,
  RECARRIED_SOURCE,
  advanceDeductionDocument,
  bookedAdvanceDeductions,
} from './advance-deduction-books.util';
import { vatSharesOfStoreBooks } from './vat-settlement-books.util';
import { Prisma, invoice_type_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { RequestContextService } from '@common/context/request-context.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import {
  transferReceivedCost,
  transferUnitCost,
} from '../../orders/stock-transfers/transfer-cost';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { TaxBreakdownItem } from '@common/interfaces/tax-breakdown.interface';
import {
  WithholdingLine,
  splitWithholdingByRole,
} from '@common/interfaces/withholding-breakdown.interface';
import { AccountingEntryFailureService, WAITS_FOR_ENTRY } from './accounting-entry-failure.service';
import {
  PAYROLL_REAPPROVED_SOURCE,
  livePayrollAccrualWhere,
  payrollRunDocument,
} from './payroll-accrual.util';
import {
  MappingOrigin,
  RETEFUENTE_PRACTICED_KEY,
  decideMappingAccount,
} from '../account-mappings/account-mapping-resolver';
import {
  mappingConceptLabel,
  PLAN_ACCOUNT_SELECT,
  PlanAccount,
  toPlanAccountMap,
} from '../account-mappings/account-mapping.service';
import { structuralMismatch, meaningMismatchText } from '../../../../common/services/data/system-account-meanings.data';
import { RETEFUENTE_ACCOUNT_BY_APPLIES_TO } from '../../../../common/services/data/default-account-mappings.data';
import { isLineClosed } from '../../orders/shared/emptied-order.util';
import { resolveOrderLineTaxTotal } from '../../taxes/utils/final-price.util';
import { projectOrderDiscountedTaxes } from '../../payments/utils/order-sale-tax-payload.util';
import {
  type Cents,
  type ReturnedChargeSale,
  type ReturnedSaleParts,
  UNTYPED,
  centsOfParts,
  closingSale,
  minus,
  partsOf,
  plus,
  readReturnedCharge,
  slice,
  splitSigned,
  total as totalOf,
} from '../../payments/utils/returned-charge-parts.util';
import {
  BOOKED_SALE_CORRECTED,
  type BookedSaleCorrectedEvent,
  readSaleCorrections,
} from '../../payments/utils/booked-sale-correction.util';
import {
  COMPLETED_REFUNDS_NET_SELECT,
  refundedOnCancelledLines,
} from '../../orders/shared/refund-cancelled-lines.util';
import { proportionalShippingTaxCents } from '../../shipping/utils/shipping-tax.util';
import { allocateFinancialAccountShippingTax } from '../../shipping/utils/financial-account-shipping-tax.util';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import {
  DocumentRef,
  SourceDocumentResolverService,
} from '../source-documents/source-document-resolver.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from '../../subscriptions/services/plan-feature-gate.service';
import {
  allocateMatrix,
  proportional,
  getCents,
  formatCents,
} from '../../tables/utils/split-allocation.util';
import { entryLineStoreId } from '../shared/entry-line-store';
import {
  FiscalMonthPeriod,
  ensureFiscalMonthPeriodInTx,
  findClosedPeriodCovering,
  findLockedYear,
  yearsOfRange,
} from '../fiscal-periods/fiscal-period-lifecycle.service';
import { revenueAccountCandidates } from './revenue-account-candidates';
import {
  LineIdentity,
  RETURN_ROUNDING_CENTS,
  ReturnDocument,
  ReturnDocumentLine,
  SHIPPING_LINE,
  ValueComponents,
  addComponents,
  lineIdentityResolver,
  returnedUnionCents,
  separateReturns,
  sharedReturnValue,
  splitOwnCents,
  toCents,
} from './sale-return-union.util';
import {
  ANY_POSTABLE_ACCOUNT_RULE,
  EntityAccountRule,
  EXPENSE_CATEGORY_ACCOUNT_RULE,
  VENDOR_SUPPORT_DOCUMENT_ACCOUNT_RULE,
  FIXED_ASSET_COST_ACCOUNT_RULE,
  FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE,
  FIXED_ASSET_EXPENSE_ACCOUNT_RULE,
  PRODUCT_CATEGORY_ACCOUNT_RULE,
  BANK_ACCOUNT_LEDGER_RULE,
  allocateAgainstLedger,
  matchesEntityRule,
  normalizeAccountCode,
  resolveEntityAccountCode,
  organizationWideAccountConflict,
  withholdingConceptAccountRule,
} from '../shared/entity-account-code';
import {
  SUPPORT_ADJUSTMENT_ENTRY_SOURCE,
  SUPPORT_DOCUMENT_ENTRIES,
  SUPPORT_DOCUMENT_LINE,
  SupportAdjustmentAmounts,
  SupportDocumentStep,
  assignSupportDocumentVendor,
  findSupportDocumentEntries,
  supportAdjustmentLines,
  supportDocumentEntryFilters,
  supportDocumentStep,
  supportDocumentThirdParty,
} from './support-document-entry';
import {
  isAcceptedAdjustment,
  loadAdjustments,
} from '../../../superadmin/invoicing/vendor-support-documents/vendor-support-adjustment.records';

/**
 * QUI-1092: entries posted in the Vendix platform organization's own books
 * (SaaS revenue side). They never follow a customer plan's
 * `auto_accounting_enabled`. The customer side of a SaaS charge
 * (`saas_subscription_expense`) does follow it.
 */
/**
 * FQ3 r1 · P1-1: advisory-lock namespace that serializes a payroll run's
 * accrual (approval and payment can request it at the same time).
 */
const PAYROLL_ACCRUAL_LOCK_KEY = 471207;

/**
 * QUI-1419 — una nómina en estos estados no lleva causación: se canceló o se revirtió
 * su aprobación mientras el asiento esperaba.
 */
const PAYROLL_WITHOUT_ACCRUAL: readonly string[] = ['draft', 'calculated', 'cancelled'];

/**
 * QUI-1419 — asientos que «Revertir aprobación» anula y la aprobación siguiente registra
 * otra vez: con qué origen entra el nuevo y por cuál documento se encuentra.
 */
const REPLACING_ENTRY: Record<
  string,
  {
    source_type: string;
    document: (id: number) => { source_document_type: string; source_document_id: number };
  }
> = {
  'payroll.approved': { source_type: PAYROLL_REAPPROVED_SOURCE, document: payrollRunDocument },
  ...Object.fromEntries(
    Object.entries(RECARRIED_SOURCE).map(([carried, source_type]) => [
      carried,
      { source_type, document: advanceDeductionDocument },
    ]),
  ),
};

/**
 * QUI-1307: advisory-lock namespace that serializes the uncharged $0 sale
 * entry of one order (two devices may finish the same order at once).
 */
const ZERO_TOTAL_SALE_LOCK_KEY = 471210;

/**
 * QUI-1280: advisory-lock namespace that serializes the credit notes and the
 * refunds of one order: each one reads what the other already reversed.
 */
const ORDER_RETURN_LOCK_KEY = 471211;

/**
 * QUI-1280: returns this process posts at once under that lock. Each one uses
 * two connections (lock and writes), so the pool must never fill with locks.
 */
const ORDER_RETURN_LOCK_SLOTS = 4;

/**
 * QUI-1359 — what the per-unit tax rounding can add to a refund over the sum of its
 * lines: under a cent per returned unit, so the limit grows with the quantity (never
 * below $1). Anything above it is not rounding.
 */
const refundLineRoundingCents = (lines: { quantity?: number | null }[]): bigint =>
  BigInt(Math.max(100, lines.reduce((units, line) => units + Number(line.quantity ?? 0), 0)));

/**
 * r7 H1 — liabilities that the payroll payment drains. Each one is debited
 * with the SAME mapping key that credited it in the accrual
 * (`buildPayrollAccrualLinesForItem`), so every 2505/2370/2380 auxiliary the
 * accrual opened goes back to zero, whatever the merchant mapped it to. The
 * amount is the same expression the accrual books for that key.
 */
/** r8 H9 — where to leave the notice when an entity's account is not used. */
type EntityFallbackNotice = {
  /** Mapping key the line falls back to. */
  mapping_key: string;
  source_id: number | null | undefined;
  description: string;
};

/**
 * r8 H3 — what the `expense_id` of an `expense.*` event identifies: a store
 * expense (`expenses` row, default) or a platform vendor support document.
 */
export type ExpenseEventKind = 'expense' | 'vendor_support_document';

/** QUI-1423: where the money of an expense came from; absent = never asked. */
interface ExpensePaymentOrigin {
  payment_source?: string | null;
  bank_account_id?: number | null;
}

/**
 * QUI-1399 — dinero de un anticipo a un empleado: entrega, pago manual o
 * cancelación. `amount` es lo que se mueve en ESE paso.
 */
export interface EmployeeAdvanceMoneyEvent extends ExpensePaymentOrigin {
  advance_id: number;
  advance_number: string;
  organization_id: number;
  store_id?: number;
  amount: number;
  employee: { id: number; name?: string; tax_id?: string };
  user_id?: number;
  /** Solo en el pago: `employee_advance_payments.id` y su fecha. */
  payment_id?: number;
  payment_date?: string;
  /** Solo en la entrega y la cancelación: cuándo ocurrió. */
  occurred_at?: Date | string;
}

export type EmployeeAdvanceStep = 'delivered' | 'payment' | 'cancelled';

/** Dónde quedó (o quedará, si está en la bandeja) la entrega de un anticipo. */
interface AdvanceDelivery {
  /** Se omitió (contabilidad apagada, cuenta sin configurar): espera a mano. */
  skipped?: boolean;
  /** Medio de la entrega, si falló antes de tener cuentas. */
  origin?: ExpensePaymentOrigin;
  store_id?: number;
  accounting_entity_id?: number;
  /** Día de su asiento; sin él, sigue en la bandeja. */
  entry_date?: Date;
  receivable?: AdvanceDeliveryAccount;
  money?: AdvanceDeliveryAccount;
}
type AdvanceDeliveryAccount = Pick<
  AutoEntryLine,
  'account_code' | 'mapping' | 'unresolved' | 'posted_account'
>;

/** La cuenta que acredita el descuento por nómina: todo el anticipo va ahí. */
const EMPLOYEE_ADVANCE_KEY = 'payroll.approved.advance_deduction';

/** Fecha del pago, solo día: medianoche UTC es la convención del asiento. */
const advancePaymentDay = (payment_date: string): Date =>
  new Date(`${payment_date.slice(0, 10)}T00:00:00.000Z`);

const roundCents = (value: number): number => Math.round(value * 100) / 100;

/** IVA y retenciones de un documento soporte de la plataforma ya aprobado. */
export interface SupportDocumentAmounts {
  tax_amount: number;
  withholding_breakdown?: WithholdingLine[];
}

type PayrollDrainSource = {
  net_pay: number;
  deductions: Record<string, unknown>;
  employer_costs: Record<string, unknown>;
};
const positive = (value: unknown): number => Math.max(0, Number(value ?? 0));
export const PAYROLL_DRAINED_PAYABLES: ReadonlyArray<{
  key: string;
  description: string;
  amount: (item: PayrollDrainSource) => number;
}> = [
  {
    key: 'payroll.approved.salaries_payable',
    description: 'Pago nómina por pagar',
    amount: (i) => positive(i.net_pay),
  },
  {
    key: 'payroll.approved.health_payable',
    description: 'Pago EPS empleado',
    amount: (i) => positive(i.deductions.health),
  },
  {
    key: 'payroll.approved.pension_payable',
    description: 'Pago AFP empleado',
    // r8 H1: the FSP is accrued on this same payable (pension + FSP).
    amount: (i) => positive(i.deductions.pension) + positive(i.deductions.fsp),
  },
  {
    key: 'payroll.approved.health_employer_payable',
    description: 'Pago EPS empleador',
    amount: (i) => positive(i.employer_costs.health),
  },
  {
    key: 'payroll.approved.pension_employer_payable',
    description: 'Pago AFP empleador',
    amount: (i) => positive(i.employer_costs.pension),
  },
  {
    key: 'payroll.approved.arl_payable',
    description: 'Pago ARL',
    amount: (i) => positive(i.employer_costs.arl),
  },
  {
    key: 'payroll.approved.sena_payable',
    description: 'Pago SENA',
    amount: (i) => positive(i.employer_costs.sena),
  },
  {
    key: 'payroll.approved.icbf_payable',
    description: 'Pago ICBF',
    amount: (i) => positive(i.employer_costs.icbf),
  },
  {
    key: 'payroll.approved.compensation_fund_payable',
    description: 'Pago caja de compensación',
    amount: (i) => positive(i.employer_costs.compensation_fund),
  },
];

/**
 * r7 H5 — descriptions of the VAT settlement lines, written by
 * `buildVatSettlementLines` (the same texts since before this branch). A
 * re-approval reads the OLD generated/deductible amounts by these roles, never
 * by the account code the mapping resolves to today (it may have changed, or
 * the original line may sit in the suspense account).
 */
const VAT_SETTLEMENT_LINE = {
  generated: 'IVA Generado por Ventas (liquidación)',
  deductible: 'IVA Descontable en Compras (liquidación)',
  payable: 'IVA por Pagar - Liquidación',
  favor: 'Saldo a Favor en IVA',
  /** QUI-1451 — IVA neto que pasa del libro de una tienda al que declara. */
  moved_in: 'IVA recibido del libro de una tienda',
  moved_out: 'IVA trasladado al libro de la organización',
} as const;

/** Lo que una declaración de IVA liquida en un libro (QUI-1451). */
interface VatBook {
  entity_id: number;
  store_id?: number;
  /** Libro de una tienda, distinto del que declara. */
  is_store: boolean;
  generated: number;
  deductible: number;
  /** Neto que llega (+) de otros libros o que sale (−) hacia el que declara. */
  moved: number[];
}

/**
 * r7 H5 — the mirror of posted lines: per account, the net balance they left
 * (debit − credit) booked on the opposite side. Accounts that net to zero are
 * skipped. The result always balances when the posted lines did.
 */
function mirrorPostedLines(
  posted: ReadonlyArray<{
    debit_amount: unknown;
    credit_amount: unknown;
    account?: { code: string } | null;
  }>,
  description: string,
): AutoEntryLine[] {
  const net = new Map<string, number>();
  for (const l of posted) {
    const code = l.account?.code;
    if (!code) continue;
    net.set(
      code,
      (net.get(code) ?? 0) + Number(l.debit_amount ?? 0) - Number(l.credit_amount ?? 0),
    );
  }
  const lines: AutoEntryLine[] = [];
  for (const [code, value] of net) {
    const amount = Math.round(Math.abs(value) * 100) / 100;
    if (amount < 0.005) continue;
    lines.push({
      account_code: code,
      description,
      debit_amount: value < 0 ? amount : 0,
      credit_amount: value > 0 ? amount : 0,
      posted_account: true,
    });
  }
  return lines;
}

/**
 * r7 H5 (same type) — description prefixes of the tip and discount lines of a
 * sale entry (`Propina por pagar…`, `Descuento en venta…`, `Descuento venta a
 * crédito…`), unchanged since develop.
 */
const SALE_LINE_ROLE = {
  tip: 'Propina por pagar',
  discounts: ['Descuento en venta', 'Descuento venta a crédito'],
} as const;

/** Roles of refund lines that do not reverse the sale (QUI-1231). */
const COVERED_BY_NOTE_LINE = 'Reverso ya contabilizado por nota crédito';
/** QUI-1311 — money of a sale nobody recorded: it goes back to the receivable. */
const UNSOLD_COLLECTION_LINE = 'Devuelve recaudo de una venta que no se registró';
const addMoney = (a: unknown, b: unknown): number =>
  Number(toCents(a as number) + toCents(b as number)) / 100;
/** QUI-1397 — a charge given back to the receivable, and its undoing. */
const RETURNED_COLLECTION_LINE = 'Devuelve recaudo a cartera';
const DISCOUNTED_COLLECTION_LINE = 'Cartera que quedó como descuento';
const UNCOLLECTED_LINE = 'Cartera que ya no se cobrará (devolución)';
/** Suffix of the line that undoes an earlier reversal of that same sale. */
const UNSOLD_REVERSAL_SUFFIX = ' · venta que no se registró';
/** QUI-1397 — suffix of the line that gives back what earlier refunds took in excess. */
const CORRECTION_SUFFIX = ' · corrige devoluciones anteriores';
const RECEIVABLE_COLLECTION_ENTRY = 'Recaudo factura';
const RECEIVABLE_COLLECTION_LINE = 'Recaudo CxC';
const INVOICE_RECEIVABLE_LINE = 'Accounts Receivable';
const CREDIT_RECEIVABLE_LINE = 'CxC venta a crédito';
const REFUND_TIP_LINE = `${SALE_LINE_ROLE.tip} (reversa)`;
const REFUND_REVENUE_LINE = 'Devoluciones en ventas (reversa)';
const REFUND_SHIPPING_LINE = 'Ingreso por fletes (reversa)';
const REFUND_TAX_LINE = 'IVA (reversa devolución)';
const NOTE_TAX_LINE = 'Impuesto por Pagar (reversa nota crédito)';

/** Component of the sale a reversal line takes back (see `ValueComponents`). */
function reversalComponent(description: string): string {
  if (description === REFUND_SHIPPING_LINE) return 'shipping';
  const label = [REFUND_TAX_LINE, NOTE_TAX_LINE].find((tax) => description.startsWith(tax));
  if (!label) return 'base';
  // `resolveTaxLines`: «label (TYPE)», or just the label without a breakdown.
  const type = /^ \((\w+)\)$/.exec(description.slice(label.length))?.[1];
  return `tax:${(type ?? 'iva').toLowerCase()}`;
}

/**
 * Sale value a refund or note line takes back; negative when it undoes an
 * earlier reversal. `null` = tip, payout or receivable: not the sale.
 */
function saleReversalLine(line: {
  description: string;
  debit_amount: number;
  credit_amount: number;
}): { label: string; cents: bigint } | null {
  const { description } = line;
  const undoing = [UNSOLD_REVERSAL_SUFFIX, CORRECTION_SUFFIX].find((suffix) =>
    description.endsWith(suffix),
  );
  if (undoing) {
    return {
      label: description.slice(0, -undoing.length),
      cents: -toCents(line.credit_amount),
    };
  }
  if (
    [COVERED_BY_NOTE_LINE, REFUND_TIP_LINE, UNSOLD_COLLECTION_LINE, RETURNED_COLLECTION_LINE].includes(
      description,
    )
  )
    return null;
  const cents = toCents(line.debit_amount);
  return cents > 0n ? { label: description, cents } : null;
}

interface TaxRow {
  tax_type?: string | null;
  tax_amount: unknown;
  tax_rate?: unknown;
}

/** Net value plus its tax, spread over the types of `rows`. */
function valueComponents(
  kind: 'base' | 'shipping',
  gross_cents: bigint,
  tax_cents: bigint,
  rows: readonly TaxRow[],
): ValueComponents {
  const components: ValueComponents = new Map([[kind, gross_cents - tax_cents]]);
  if (tax_cents <= 0n) return components;
  const typed = rows.filter((row) => toCents(row.tax_amount) > 0n);
  if (!typed.length) return components.set('tax:iva', tax_cents);
  proportional(tax_cents, typed.map((row) => toCents(row.tax_amount))).forEach(
    (cents, index) =>
      addComponents(
        components,
        new Map([[`tax:${typed[index].tax_type ?? 'iva'}`, cents]]),
      ),
  );
  return components;
}

/** Shipping has no product; invoices name its line «Envio». */
const SHIPPING_ITEM = /env[ií]o|flete|domicilio/i;

function invoiceItemComponents(
  item: {
    product_id: number | null;
    description: string;
    total_amount: unknown;
    tax_amount: unknown;
    invoice_taxes?: readonly TaxRow[];
  },
  document_taxes: readonly TaxRow[],
  identity: LineIdentity,
): ValueComponents {
  const gross = toCents(item.total_amount);
  const tax = toCents(item.tax_amount);
  let rows = item.invoice_taxes ?? [];
  if (!rows.length && tax > 0n && gross > tax) {
    // Taxes kept on the document only: the row whose rate fits the line.
    const rate = (Number(tax) * 100) / Number(gross - tax);
    const distance = (row: TaxRow) => Math.abs(Number(row.tax_rate ?? 0) - rate);
    rows = [...document_taxes].sort((a, b) => distance(a) - distance(b)).slice(0, 1);
  }
  const is_shipping =
    identity.key === SHIPPING_LINE.key ||
    (identity.product_id == null &&
      !identity.key &&
      SHIPPING_ITEM.test(item.description ?? ''));
  return valueComponents(is_shipping ? 'shipping' : 'base', gross, tax, rows);
}

const BILLED_LINE_SELECT = {
  product_id: true,
  product_variant_id: true,
  description: true,
  quantity: true,
  financial_source_line: { select: { source_order_item_id: true, kind: true } },
} as const;

const SOLD_LINE_SELECT = {
  id: true,
  product_id: true,
  product_variant_id: true,
  product_name: true,
} as const;

/** Units of a document line; `undefined` when it does not say them. */
const unitsOf = (quantity: unknown): number | undefined =>
  Number(quantity) > 0 ? Number(quantity) : undefined;

type ReturnReader = Pick<
  Prisma.TransactionClient,
  | 'invoices'
  | 'refunds'
  | 'return_orders'
  | 'invoice_data_requests'
  | 'accounting_entries'
  | 'accounting_entry_failures'
  | 'accounts_receivable'
  | 'order_events'
  | 'payments'
  | 'orders'
  | 'order_items'
>;

/** `credit_sale.voided` / `credit_sale.reactivated` (QUI-1361). */
export interface CreditSaleLifecycleEvent {
  order_id: number;
  order_number?: string;
  organization_id: number;
  store_id?: number;
  user_id?: number;
}

/**
 * Tray row of a cancellation or reactivation that failed before it had an entry
 * to post. `source_id` is the order; its retry reads the order again.
 */
export const CREDIT_SALE_LIFECYCLE_SOURCE = 'credit_sale.lifecycle';

/**
 * Rest of a cancellation: the part it left to a refund that was closed as failed
 * afterwards. `source_id` is the cancellation, or the previous rest.
 */
const CREDIT_SALE_VOID_REST_SOURCE = 'credit_sale.voided_rest';

/**
 * A product of a credit sale was cancelled and its value is no longer owed.
 * `source_id` is the `credit_debt_reduced` event of the order: one entry each.
 */
const CREDIT_SALE_REDUCED_SOURCE = 'credit_sale.reduced';
const CREDIT_DEBT_REDUCED_EVENT = 'credit_debt_reduced';

/**
 * QUI-1398 — interest of a credit sale, recognized with the sale (`source_id` is
 * the order) in an entry of its own, so the one of the sale does not change.
 */
export const CREDIT_SALE_INTEREST_SOURCE = 'credit_sale.interest';
/**
 * Interest that stopped being owed, or is owed again, when the sale is cancelled,
 * emptied or reactivated. `source_id` is the interest entry it follows.
 */
const CREDIT_SALE_INTEREST_ADJUSTED_SOURCE = 'credit_sale.interest_adjusted';
const CREDIT_SALE_INTEREST_LINE = 'Intereses venta a crédito';
/** Takes out of the returns the interest a refund had booked there as products. */
const REFUNDED_INTEREST_LINE = 'Intereses devueltos al cliente';
/** QUI-1398 — interest money given back when products are returned. `source_id` = refund. */
const REFUND_INTEREST_SOURCE = 'refund.interest';

/**
 * Its id as a `ReturnDocument`: refunds use theirs and return orders the negative
 * one, so this takes a range neither of them reaches.
 */
const reductionDocumentId = (event_id: number) => -1_000_000_000_000 - event_id;

/** What the `credit_debt_reduced` event says left the sale. `null` = nothing to book. */
function readCreditReduction(raw: unknown) {
  const payload = (raw ?? {}) as {
    order_item_ids?: number[];
    sale_amount?: number;
    tax_amount?: number;
    tip_amount?: number;
    tax_breakdown?: TaxBreakdownItem[];
    closes_sale?: boolean;
  };
  const total = toCents(payload.sale_amount);
  const tax = toCents(payload.tax_amount);
  const tip = toCents(payload.tip_amount);
  const base = total - tax - tip;
  if (total <= 0n || base < 0n) return null;
  return {
    order_item_ids: payload.order_item_ids ?? [],
    total,
    tax,
    tip,
    base,
    tax_breakdown: payload.tax_breakdown,
    /** The order was left at zero: nothing of the sale stays in the books. */
    closes_sale: payload.closes_sale === true,
  };
}

interface CreditSaleEntryLine {
  description: string | null;
  debit_amount: Prisma.Decimal | number;
  credit_amount: Prisma.Decimal | number;
  third_party_id: number | null;
  third_party_type: string | null;
  third_party_name: string | null;
  third_party_tax_id: string | null;
  account: { code: string };
}

/** Entry of a credit sale, or of its cancellation or reactivation. */
interface CreditSaleEntry {
  id: number;
  store_id: number | null;
  accounting_entity_id: number | null;
  created_at: Date | null;
  accounting_entry_lines: CreditSaleEntryLine[];
}

/** The entry that held the sale and since when. */
interface CreditSaleLive {
  live: CreditSaleEntry;
  since: Date | null;
  since_entry_id: number;
}

/**
 * One that no longer does: the entry that cancelled it, if there was something
 * left to cancel, and the one that brought the sale back.
 */
interface CreditSaleCycle extends CreditSaleLive {
  voided: CreditSaleEntry | null;
  back: CreditSaleEntry;
}

/** Description prefixes of the lines `onCreditSaleCreated` posts. */
const CREDIT_SALE_LINE = {
  receivable: 'CxC venta a crédito',
  revenue: 'Ingreso venta a crédito',
  shipping: 'Ingreso por flete',
} as const;

/** Entry of a document, posted (`entry_id`) or waiting in the tray. */
interface DocumentEntry {
  entry_id: number | null;
  /** Libro del asiento; en la bandeja, el que pide. Sin él, irá al vigente. */
  accounting_entity_id?: number | null;
  source_type: string;
  source_id: number | null;
  description: string;
  lines: {
    account_code: string;
    description: string;
    debit_amount: number;
    credit_amount: number;
    third_party?: AutoEntryThirdParty;
  }[];
}

/**
 * Document being posted; `cents` = sale value a refund takes back. `reduction`: a
 * cancelled product of a credit sale, by the id of its `credit_debt_reduced` event.
 */
interface CurrentReturn {
  kind: 'note' | 'refund' | 'return_order' | 'reduction';
  id: number;
  cents?: bigint;
}

interface OrderReturns {
  invoices: {
    id: number;
    status: string;
    total_amount: Prisma.Decimal;
    tax_amount: Prisma.Decimal;
    accounting_status: string;
    invoice_taxes: TaxRow[];
  }[];
  notes: (ReturnDocument & { invoice_id: number | null; skipped: boolean })[];
  /** `billed_in`: first invoice that bills a line of the refund. */
  refunds: (ReturnDocument & { billed_in?: number | null })[];
  /** Products of a credit sale cancelled after they were billed. */
  reductions: (ReturnDocument & { event_id: number })[];
  /** What `invoices` billed, by product and units (QUI-1342). */
  sold: ReturnDocumentLine[];
  /** Does a return made on this date belong to `invoices`? */
  covers: (date: Date | null | undefined) => boolean;
  /** Charges given back that the customer paid again (QUI-1397). */
  repaid: RepaidReturns;
}

/**
 * QUI-1397 — a charge given back that left the order owing reversed its part of the
 * sale; the charge that paid it again booked that part once more. What was paid again
 * is a live sale, not a return.
 */
interface RepaidReturns {
  /** Per refund: `gross` as its entry debits it, `sale` without the tip. */
  refunds: Map<number, { gross: bigint; sale: bigint }>;
  /** The refund being posted was already paid again: its event arrived late. */
  current: boolean;
}

/**
 * QUI-1419 — asientos del mismo documento que deben entrar antes. Sin la aprobación, el
 * pago dejaría «por pagar» en contra y el gasto no aparecería.
 */
const ENTRY_WAITS_FOR: Record<string, readonly string[]> = {
  'expense.paid': ['expense.approved'],
  'expense.refunded': ['expense.approved', 'expense.paid'],
  'expense.cancelled': ['expense.approved'],
  'payroll.paid': ['payroll.approved'],
  'settlement.paid': ['settlement.approved'],
  'loyalty.credit_reverted': ['loyalty.credit_granted'],
};

/**
 * QUI-1419 — asientos que regresan el costo de una venta: entran bajo el candado de
 * devoluciones del pedido y hasta el costo que de verdad se cargó. `dispatch_note.void`
 * es anular una devolución de cliente (deshace lo que ella regresó, no más) o una entrega
 * (regresa el costo que ella cargó).
 */
const RETURNED_COST_SOURCES: readonly string[] = [
  'refund.restocked',
  'order_item.restocked',
  'order_item.restocked_units',
  'return_decision.returned',
  'dispatch_note.received',
  'dispatch_note.void',
];

/**
 * QUI-1419 — destino de un plato que se cancela o se devuelve: con una fila por línea, por
 * unidades canceladas (el id de su auditoría) o por reembolso (el de su `refund_items`).
 */
const DISH_SOURCE = {
  line: 'order_item.prepared_disposition',
  cancelled_units: PARTIAL_DISPOSITION_ACTION,
  refund: 'order_item.refund_dish_disposition',
} as const;
const DISH_SOURCES: readonly string[] = Object.values(DISH_SOURCE);
/** Así empieza la descripción de lo que se desechó: va a pérdida, no regresa al inventario. */
const DISH_WASTE = 'Merma';

/** De qué venta es un costo devuelto: su pedido o, si no tiene, la remisión que la entregó. */
interface ReturnedCostSale {
  order_id: number | null;
  sale_note_id: number | null;
  /** Se anula una devolución de cliente: deshace lo que cargó su recepción. */
  voids_return?: boolean;
}

const AWAITED_ENTRY_NAME: Record<string, string> = {
  'expense.approved': 'la aprobación del gasto',
  'expense.paid': 'el pago del gasto',
  'payroll.approved': 'la causación de la nómina',
  'settlement.approved': 'la causación de la liquidación',
  'loyalty.credit_granted': 'la entrega del premio en saldo a favor',
};

/** QUI-1492 — premio en saldo a favor que entró o se retiró. */
export type LoyaltyCreditEntryData = {
  reward_id: number;
  organization_id: number;
  /** La sede donde se ganó: ahí está el saldo. */
  store_id: number;
  amount: number;
  occurred_at: Date;
};

type ExpenseRefundData = {
  expense_id: number;
  organization_id: number;
  store_id?: number;
  amount: number;
  user_id?: number;
  /** QUI-1419: momento en que devolvieron el dinero. */
  refunded_at?: Date | null;
} & ExpensePaymentOrigin;

interface PendingEntry {
  source_type: string;
  source_id: number | null;
  accounting_entity_id: number | null;
  description: string;
  lines: {
    account_code: string;
    description: string;
    debit_amount: number;
    credit_amount: number;
  }[];
}

interface SaleReversalEntry {
  /** `null` = still in the failures tray. */
  entry_id: number | null;
  source_type: string;
  source_id: number | null;
  sale_cents: bigint;
  components: ValueComponents;
  counterpart_code: string | null;
}

/** Part of a document that another one already reversed (QUI-1231). */
interface OwnSaleReversal {
  /** Entry this same event already posted (a repeated event). */
  posted_entry_id: number | null;
  value_cents: bigint;
  own_cents: bigint;
  /** What the covered part is made of. */
  shared: ValueComponents;
  /** Invoiced minus reversed; `base` is all the income, shipping included. */
  left: ValueComponents;
  /** Account the note credited: the covered part of the payout debits it. */
  counterpart_code: string | null;
  covering_entry_ids: number[];
}

/** Money of a platform invoice, in or out. `paid_at` is the day it moved. */
interface PlatformInvoiceCashMovement {
  organization_id: number;
  accounting_entity_id: number;
  evidence_id: number;
  transmission_id?: number;
  document_number: string;
  amount: number;
  payment_method: string;
  paid_at: string;
  reference?: string | null;
  user_id?: number | null;
}

const PLATFORM_BOOK_SOURCE_TYPES: ReadonlySet<string> = new Set([
  'saas_revenue',
  'saas_refund',
  'saas_bad_debt',
  'saas_partner_payout',
  // Documento soporte: compras de Vendix, no de un comercio.
  'vendor_support_document.approved',
  'vendor_support_document.paid',
  'vendor_support_document.voided',
  'vendor_support_document.payment_voided',
  SUPPORT_ADJUSTMENT_ENTRY_SOURCE,
]);

/**
 * L7 — `<base><suffix>` as a notice `source_type` in the `VarChar(50)` column
 * WITHOUT cutting its suffix (`.fallback`, `.equivalent`, `.payment_method`):
 * a longer value shortens only the base, which keeps its head and ends in an
 * 8-char hash of the full value, so the suffix survives and two distinct
 * values never collapse into the same truncated string.
 */
export function fitNoticeType(base: string, suffix: string): string {
  const full = `${base}${suffix}`;
  if (full.length <= 50) return full;
  const hash = createHash('sha1').update(full).digest('hex').slice(0, 8);
  return `${base.slice(0, 50 - suffix.length - 9)}~${hash}${suffix}`;
}

/**
 * r14 H14 — `source_type` of the suspense notice of one mapping key. It must
 * carry the DOCUMENT type: the withholding keys are the same in an invoice, a
 * payment and a purchase order, so «key + source_id» alone made invoice 12 and
 * payment 12 overwrite each other's notice. A key that already belongs to the
 * document (`invoice.validated.*` in `invoice.validated`) keeps the historic
 * `<key>.suspense`. The column is `VarChar(50)`: a longer value keeps its head
 * and ends in an 8-char hash of the full value, so two distinct pairs never
 * collapse into the same truncated string.
 */
export function suspenseNoticeType(source_type: string, key: string): string {
  const own = key === source_type || key.startsWith(`${source_type}.`);
  const full = own ? `${key}.suspense` : `${source_type}:${key}.suspense`;
  if (full.length <= 50) return full;
  return `${full.slice(0, 41)}~${createHash('sha1').update(full).digest('hex').slice(0, 8)}`;
}

/**
 * QUI-1419: día de una fecha guardada sin hora (`expense_date`, `period_end`).
 * No se convierte a la zona de la tienda: eso la correría al día anterior.
 */
export function dateOnlyEntryDate(date?: Date | null): Date | undefined {
  if (!date) return undefined;
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

/** The two entries of a transfer between stores with separate books. */
export const INTERCOMPANY_SHIPPED_SOURCE = 'intercompany_transfer.shipped';
export const INTERCOMPANY_RECEIVED_SOURCE = 'intercompany_transfer.received';

/**
 * QUI-1452 — lo que se perdió de un traslado, o apareció después, cuando la
 * tienda que asume la pérdida no es la que tiene (o recibe) la mercancía.
 * `source_id` es `stock_transfer_events.id`, no el traslado.
 */
export const TRANSFER_LOSS_CHARGED_SOURCE = 'stock_transfer.loss_charged';
export const TRANSFER_LOSS_ASSUMED_SOURCE = 'stock_transfer.loss_assumed';
export const TRANSFER_RECOVERY_CHARGED_SOURCE =
  'stock_transfer.recovery_charged';
export const TRANSFER_RECOVERY_RECEIVED_SOURCE =
  'stock_transfer.recovery_received';

const INTERCOMPANY_LEGS = {
  // La que recibe asume la pérdida: la que envió le cobra lo que salió.
  [TRANSFER_LOSS_CHARGED_SOURCE]: {
    counterpart: TRANSFER_LOSS_ASSUMED_SOURCE,
    side: 'sender',
    of_event: true,
    description: 'Pérdida en traslado cobrada a la otra tienda',
    debit: {
      key: 'intercompany_transfer.shipped.receivable',
      description: 'Cuenta por cobrar intercompany',
    },
    credit: {
      key: 'intercompany_transfer.shipped.inventory',
      description: 'Inventario perdido en el traslado',
    },
  },
  [TRANSFER_LOSS_ASSUMED_SOURCE]: {
    counterpart: TRANSFER_LOSS_CHARGED_SOURCE,
    side: 'receiver',
    of_event: true,
    description: 'Pérdida en traslado asumida',
    debit: {
      key: 'inventory.adjusted.shrinkage',
      description: 'Pérdida de inventario en traslado',
    },
    credit: {
      key: 'intercompany_transfer.received.payable',
      description: 'Cuenta por pagar intercompany',
    },
  },
  // La que envió había asumido la pérdida y la mercancía llegó a la otra.
  [TRANSFER_RECOVERY_CHARGED_SOURCE]: {
    counterpart: TRANSFER_RECOVERY_RECEIVED_SOURCE,
    side: 'sender',
    of_event: true,
    description: 'Mercancía perdida que llegó a la otra tienda',
    debit: {
      key: 'intercompany_transfer.shipped.receivable',
      description: 'Cuenta por cobrar intercompany',
    },
    credit: {
      key: 'inventory.adjusted.shrinkage',
      description: 'Pérdida de inventario que se corrige',
    },
  },
  [TRANSFER_RECOVERY_RECEIVED_SOURCE]: {
    counterpart: TRANSFER_RECOVERY_CHARGED_SOURCE,
    side: 'receiver',
    of_event: true,
    description: 'Mercancía que llegó después de darse por perdida',
    debit: {
      key: 'intercompany_transfer.received.inventory',
      description: 'Inventario recibido',
    },
    credit: {
      key: 'intercompany_transfer.received.payable',
      description: 'Cuenta por pagar intercompany',
    },
  },
  [INTERCOMPANY_SHIPPED_SOURCE]: {
    side: 'sender',
    of_event: false,
    counterpart: INTERCOMPANY_RECEIVED_SOURCE,
    description: 'Transferencia intercompany enviada',
    debit: {
      key: 'intercompany_transfer.shipped.receivable',
      description: 'Cuenta por cobrar intercompany',
    },
    credit: {
      key: 'intercompany_transfer.shipped.inventory',
      description: 'Inventario transferido',
    },
  },
  [INTERCOMPANY_RECEIVED_SOURCE]: {
    side: 'receiver',
    of_event: false,
    counterpart: INTERCOMPANY_SHIPPED_SOURCE,
    description: 'Transferencia intercompany recibida',
    debit: {
      key: 'intercompany_transfer.received.inventory',
      description: 'Inventario recibido',
    },
    credit: {
      key: 'intercompany_transfer.received.payable',
      description: 'Cuenta por pagar intercompany',
    },
  },
} as const;
type IntercompanySource = keyof typeof INTERCOMPANY_LEGS;

/** QUI-1452 — lo perdido en un traslado, o lo que apareció después. */
export interface TransferLossBooking {
  event_id: number;
  kind: 'lost' | 'recovered';
  loss_bearer: 'sender' | 'receiver';
  amount: number;
  transfer_id: number;
  transfer_number: string;
  organization_id: number;
  from_store_id?: number;
  to_store_id?: number;
  user_id?: number;
  /** Solo en el reintento: cuándo se registró, para no cambiar el asiento de mes. */
  occurred_at?: Date;
}

/**
 * QUI-1452 — pérdida de un traslado, o su corrección, que quedó pendiente por no
 * tener costo o por fallar antes de tener líneas: al reintentarla se arma de nuevo.
 */
export const isTransferLossToRebuild = (payload: {
  source_type: string;
  lines?: unknown[] | null;
}): boolean =>
  !payload.lines?.length &&
  (payload.source_type === 'stock_transfer.lost' ||
    payload.source_type === 'stock_transfer.recovered');

export const isIntercompanySource = (
  source_type: string,
): source_type is IntercompanySource => source_type in INTERCOMPANY_LEGS;

export interface AutoEntryEventData {
  /** Replanned under a per-account lock, including retry-queue replay. */
  financial_account_id?: number;
  financial_event?: 'payment' | 'invoice';
  financial_customer?: AutoEntryThirdParty;
  source_type: string;
  source_id: number;
  /**
   * FT1 · RT1.6: documento de negocio del asiento cuando el emisor lo conoce
   * mejor que el catálogo (si no, se deriva de source_type/source_id).
   */
  source_document?: DocumentRef | null;
  organization_id: number;
  store_id?: number;
  accounting_entity_id?: number;
  /**
   * Fecha del asiento. Si se omite, `createAutoEntry` la deriva de la zona
   * horaria de la tienda (`resolveEntryDate`) para que un asiento generado
   * de noche (COT = UTC-5) no caiga al día/mes siguiente en UTC crudo.
   */
  entry_date?: Date;
  description: string;
  /** Number the person knows the document by; only names the pending row. */
  document_number?: string;
  lines: (AutoEntryLine | null)[];
  user_id?: number;
  /**
   * Platform document (Vendix as DIAN issuer): `source_id` is a
   * `fiscal_transmissions.id`, not an `invoices` row, and there is no store
   * context. The entry links back to that transmission instead of `invoices`.
   */
  platform_transmission_id?: number;
  /**
   * Only in payloads stored by `AccountingEntryFailureService`: the lines come
   * from the engine that validates accounts (#1836). Absent = older payload.
   */
  accounts_validated?: true;
  /** What `source_id` identifies in an `expense.*` entry; kept for retries. */
  expense_kind?: ExpenseEventKind;
  /** QUI-1419: de qué salidas es el costo que regresa este asiento; se guarda para el reintento. */
  cost_exits?: CostExit[];
  /** QUI-1419: al anular una devolución de cliente, el costo con el que entró a la bodega. */
  received_cost?: number;
  /**
   * QUI-1451 — el mismo documento deja un asiento en el libro de cada tienda:
   * cada uno tiene su propia fila en la bandeja de pendientes.
   */
  one_per_store?: true;
  /** QUI-1440 — lo mismo por libro: el documento deja un asiento en más de uno. */
  one_per_book?: true;
  /**
   * QUI-1399: solo en la bandeja, sin líneas. El paso de un anticipo falló antes
   * de armar su asiento: el reintento lo repite entero.
   */
  employee_advance?: { step: EmployeeAdvanceStep; event: EmployeeAdvanceMoneyEvent };
  /**
   * QUI-1451 — el cobro usó saldo a favor: si su asiento falla, el reintento
   * también traslada la parte que esté en otro libro.
   */
  paid_advance?: PaidAdvance;
  debited_wallet?: DebitedWallet;
}

/** Cobro que pudo pagarse con el saldo a favor del cliente. */
interface PaidAdvance {
  payment_id: number;
  organization_id: number;
  store_id?: number;
  payment_method?: string;
  amount: number;
  customer?: { id: number; name?: string; tax_id?: string };
  user_id?: number;
}

/** Parte de un saldo a favor que venía de un medio de pago. */
export interface WalletCreditPart {
  payment_method?: string;
  amount: number;
}

/** Ajuste que bajó el saldo de una billetera. */
interface DebitedWallet {
  wallet_id: number;
  wallet_transaction_id?: number;
  organization_id: number;
  store_id: number;
  amount: number;
  user_id?: number;
}

/**
 * Snapshot histórico del tercero (cliente/proveedor/empleado) ligado a una
 * línea de asiento. Se persiste TAL CUAL en `accounting_entry_lines` — nunca
 * se relee por FK en reportes, para no mutar la identidad fiscal exhibida en
 * asientos ya posteados (exigencia exógena art. 631 ET: el NIT histórico no
 * cambia aunque el tercero actualice sus datos después).
 *
 * `type` sigue la convención ya usada por la migración M2 de backfill
 * (`20260702100002_backfill_third_party_accounting_entry_lines`): 'customer'
 * | 'supplier' | 'employee'. Debe viajar en el payload del evento — está
 * PROHIBIDO resolverlo con un lookup por línea (N+1).
 */
export interface AutoEntryThirdParty {
  /** `null` si el tercero no tiene ficha propia (documento soporte de la plataforma). */
  id: number | null;
  type: 'customer' | 'supplier' | 'employee' | string;
  name?: string;
  tax_id?: string;
  /** FT1 · M5: si no viene, se toma del tercero al contabilizar. */
  dv?: string | null;
  document_type?: string | null;
}

export interface AutoEntryLine {
  account_code: string;
  description?: string;
  debit_amount: number;
  credit_amount: number;
  /**
   * Tercero asociado a ESTA línea (no al asiento completo — un mismo asiento
   * puede tener líneas con terceros distintos, p.ej. AR de cliente vs CxP de
   * un proveedor en el mismo movimiento). Opcional: los handlers que no
   * reciban el tercero en el payload del evento simplemente omiten el campo
   * y la línea se postea igual que hoy (sin regresión).
   */
  third_party?: AutoEntryThirdParty;
  /**
   * F9 · M5a: store of THIS line when it differs from the header (e.g. the
   * origin and destination of a transfer between stores). Omitted = the
   * line copies the header store (`entryLineStoreId`).
   */
  store_id?: number | null;
  /** FV6 fix1 (P-FV6.2 = A): centro de costo opcional de la línea. */
  cost_center_id?: number | null;
  /**
   * D3/S4 — set on every line whose code comes from a mapping key (through
   * `AccountMappingService.resolveForPosting`). `postAutoEntry` runs the
   * single resolver decision on it before posting: a system code that does
   * not mean the concept in this plan goes to its single equivalent or to the
   * suspense account «Partidas por Clasificar» with a notice (P1 = B).
   */
  mapping?: { key: string; origin: MappingOrigin };
  /**
   * r13 H11 — the line has NO account at all (e.g. a typed tax whose mapping
   * key does not exist): `account_code` is a placeholder and `postAutoEntry`
   * sends it to the suspense account «Partidas por Clasificar» with a notice
   * that carries `reason_text`. Never posted on another concept's account.
   */
  unresolved?: { key: string; reason_text: string };
  /**
   * The code was copied from an already POSTED line (reversals): it must hit
   * that same account so the balance goes back to zero. Entries posted before
   * the grouping-account check sit in grouping accounts (1105, 4135, 5195…),
   * so `postAutoEntry` accepts the account as is. Never set it on a line whose
   * code comes from a mapping or an entity.
   */
  posted_account?: true;
  /**
   * Retry of a payload stored by the engine before #1836: its lines only keep
   * the account code, never the mapping key, so the auxiliary cannot be worked
   * out. `postAutoEntry` accepts a grouping account as that engine did; an
   * inactive account still goes to the suspense account. Set only by
   * `AccountingEntryRetryProcessor`.
   */
  legacy_account?: true;
}

/**
 * Detalle por empleado usado para construir la CAUSACIÓN detallada de nómina y
 * el asiento de PAGO. Se hidrata desde `payroll_items` (columnas de control +
 * blobs JSON `earnings`/`deductions`/`employer_costs`/`provisions`). Los
 * totales de control (`total_earnings`/`total_deductions`) se prefieren sobre
 * los del blob para GARANTIZAR el cuadre débito=crédito del bloque de devengo.
 */
export interface PayrollAccrualItem {
  payroll_item_id: number;
  employee_id: number;
  cost_center: string;
  /** FV6 fix1: centro de costo del empleado; sella todas sus líneas. */
  cost_center_id?: number | null;
  employee_name?: string;
  employee_document?: string;
  /**
   * F7-R13 · F9 M5a: active primary store of the employee when the accrual is
   * booked. Stamped on the lines of a run WITHOUT a store (organization run),
   * so the cost keeps its establishment even if the employee moves later.
   */
  primary_store_id?: number | null;
  total_earnings: number;
  total_deductions: number;
  net_pay: number;
  earnings: any | null;
  deductions: any | null;
  employer_costs: any | null;
  provisions: any | null;
}

/** El consecutivo del asiento lo tomó otro asiento guardado al mismo tiempo. */
const isEntryNumberTaken = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === 'P2002' &&
  /entity_number_uidx|entry_number/.test(
    `${(error as Error).message} ${JSON.stringify((error as { meta?: unknown }).meta ?? '')}`,
  );

/** Part of a refund that left through one channel. */
export interface RefundPayoutPart {
  effective_channel: string;
  amount: number;
}

/** The whole refund through its channel, or each part of `payouts` through its own. */
function refundPayoutParts(data: {
  amount: number;
  effective_channel?: string;
  refund_method?: string;
  payouts?: RefundPayoutPart[];
}): { amount: number; effective_channel?: string; refund_method?: string }[] {
  const { amount, effective_channel, refund_method, payouts } = data;
  const whole = [{ amount, effective_channel, refund_method }];
  if (!payouts?.length) return whole;
  const sum = payouts.reduce((total, part) => total + toCents(part.amount), 0n);
  return sum === toCents(amount) ? payouts : whole;
}

/**
 * AutoEntryService - Hub for automatic journal entry creation.
 *
 * This service listens to events from other modules (invoicing, payments,
 * expenses, payroll, orders, refunds, purchases, inventory) and creates
 * corresponding journal entries automatically.
 *
 * Account codes are resolved via AccountMappingService which supports
 * store-level overrides, organization-level mappings, and PUC defaults.
 */
@Injectable()
export class AutoEntryService {
  private readonly logger = new Logger(AutoEntryService.name);

  /**
   * F-111 — tolerancia de la compuerta de `resolveTaxLines`, en centavos
   * enteros. Ver el docblock de `resolveTaxLines` para la justificación
   * completa del número.
   */
  private static readonly TAX_MISMATCH_TOLERANCE_CENTS = 3;

  /**
   * Cache en memoria de la zona horaria por `store_id`. La timezone de una
   * tienda no cambia en runtime, así que evitamos consultar `stores` en cada
   * asiento. `null` = tienda sin timezone configurada (usa el fallback).
   */
  private readonly store_tz_cache = new Map<number, string | null>();

  /** FT1 · RT1.1: catálogo y resolvedor del documento origen (sin dependencias). */
  private readonly source_documents = new SourceDocumentResolverService();

  /** Errors `createAutoEntry` already left in the failures tray. */
  private readonly errors_in_tray = new WeakSet<Error>();

  private order_return_slots = ORDER_RETURN_LOCK_SLOTS;
  private readonly order_return_queue: (() => void)[] = [];

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly account_mapping_service: AccountMappingService,
    private readonly fiscal_scope_service: FiscalScopeService,
    private readonly fiscal_gate: FiscalGateService,
    private readonly entry_failure_service: AccountingEntryFailureService,
    // QUI-1092: plan switch `auto_accounting_enabled`. Optional (AccessModule
    // and SubscriptionsModule are @Global): absent = fail-open, as today.
    @Optional() private readonly plan_features?: PlanFeatureGateService,
  ) {
    warnIfPlanFeatureGateMissing(plan_features, AutoEntryService.name);
  }

  /**
   * QUI-1092: `false` when the plan in force has automatic accounting off
   * (`auto_accounting_enabled`). Store events read the store's plan; events
   * without store (organization scope) use the organization union rule (off
   * only when EVERY active store has it off). Vendix's own platform books
   * (`PLATFORM_BOOK_SOURCE_TYPES`, `platform_*`) never depend on a customer
   * plan. Never throws: the gate fails open.
   */
  private async autoAccountingAllowed(
    event_data: AutoEntryEventData,
  ): Promise<boolean> {
    if (!this.plan_features) return true;
    const source_type = event_data.source_type ?? '';
    if (
      source_type.startsWith('platform_') ||
      PLATFORM_BOOK_SOURCE_TYPES.has(source_type)
    ) {
      return true;
    }
    if (event_data.store_id) {
      return this.plan_features.isEnabled('auto_accounting', event_data.store_id);
    }
    return this.plan_features.isEnabledForOrganization(
      'auto_accounting',
      event_data.organization_id,
    );
  }

  /**
   * C6 — single account cascade for catalog entities: the entity's own
   * account (expense category, product category, fixed-asset category…)
   * when it is still an active auxiliary of the right class; otherwise the
   * account mapping (store → organization → system default). Never throws:
   * a stale entity account degrades to the mapping with a warning, so the
   * business event always gets its entry. The entity account is checked in
   * the PUC of the entry's accounting entity (the same one `createAutoEntry`
   * resolves), so a code that only exists in a sibling store's entity falls
   * back to the mapping instead of failing the entry. Order per flow is
   * documented in `accounting/shared/entity-account-code.ts`.
   */
  private async resolveEntityOrMappingLine(params: {
    org_id: number;
    entity_account_code?: string | null;
    /** Entity of the entry when the caller already knows it. */
    accounting_entity_id?: number | null;
    rule: EntityAccountRule;
    mapping_key: string;
    description: string;
    debit_amount: number;
    credit_amount: number;
    store_id?: number;
    third_party?: AutoEntryThirdParty;
    /**
     * r3 H6 — business document of the entry (expense, fixed asset). When the
     * entity account falls back to the mapping, a notice is left in the
     * accounting failures tray under `<mapping_key>.fallback` / this id.
     */
    source_id?: number | null;
    /**
     * r9 H2 — the entity is shared by the whole organization (expense and
     * fixed-asset categories): it stores only the code, so the code must
     * still name the same account in every chart of the organization when
     * posting, not only when it was saved. A chart created or imported later
     * with that number for another concept sends the line to the mapping,
     * with a notice.
     */
    organization_wide?: boolean;
  }): Promise<AutoEntryLine | null> {
    let entity_code = normalizeAccountCode(params.entity_account_code)
      ? await resolveEntityAccountCode(
          this.prisma.withoutScope(),
          params.org_id,
          params.entity_account_code,
          params.rule,
          params.accounting_entity_id ??
            (await this.entryAccountingEntityId(params.org_id, params.store_id)),
        )
      : null;
    let conflict: string | null = null;
    if (entity_code && params.organization_wide) {
      conflict = await organizationWideAccountConflict(
        this.prisma,
        params.org_id,
        entity_code,
      );
      if (conflict) entity_code = null;
    }
    if (params.entity_account_code && !entity_code) {
      this.logger.warn(
        `Entity account '${params.entity_account_code}' is not usable for ${params.mapping_key} (org=${params.org_id}); falling back to the mapping`,
      );
      if (params.source_id != null) {
        const code = params.entity_account_code.trim();
        // Best-effort (never throws): the entry is still posted on the mapping.
        await this.entry_failure_service.recordSkip({
          organization_id: params.org_id,
          store_id: params.store_id ?? null,
          source_type: fitNoticeType(params.mapping_key, '.fallback'),
          source_id: params.source_id,
          cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
          detail: conflict
            ? `la cuenta ${code} de la entidad significa cosas distintas en los planes de tu organización ` +
              `(${conflict}); la línea «${params.description}» se registró en la cuenta por defecto ` +
              `del mapeo ${params.mapping_key}. Elige en la entidad una cuenta que sea la misma en todos los planes`
            : `la cuenta ${code} de la entidad no es una auxiliar activa ` +
              `en el plan de cuentas de esta contabilidad; la línea «${params.description}» ` +
              `se registró en la cuenta por defecto del mapeo ${params.mapping_key}`,
        });
      }
    }
    if (entity_code) {
      return {
        account_code: entity_code,
        description: params.description,
        debit_amount: params.debit_amount,
        credit_amount: params.credit_amount,
        ...(params.third_party && { third_party: params.third_party }),
      };
    }
    return this.resolveAccountLine(
      params.org_id,
      params.mapping_key,
      params.description,
      params.debit_amount,
      params.credit_amount,
      params.store_id,
      params.third_party,
    );
  }

  /**
   * The accounting entity `createAutoEntry` will post to when the caller
   * does not pass one. Null when it cannot be resolved (createAutoEntry then
   * reports the real error); the entity lookup is then organization-wide.
   */
  private async entryAccountingEntityId(
    organization_id: number,
    store_id?: number,
  ): Promise<number | null> {
    try {
      const entity =
        await this.fiscal_scope_service.resolveAccountingEntityForFiscal({
          organization_id,
          store_id,
        });
      return entity?.id ?? null;
    } catch {
      return null;
    }
  }

  /**
   * H2 — posted totals per account of the given entries on one side
   * (`debit` or `credit`), ignoring voided entries. Used by reversals so they
   * cancel the balance where it was posted.
   */
  private async postedLedger(
    organization_id: number,
    entries: Prisma.accounting_entriesWhereInput,
    side: 'debit' | 'credit',
  ): Promise<Map<string, number>> {
    const amount_field = side === 'debit' ? 'debit_amount' : 'credit_amount';
    const rows = await this.prisma.withoutScope().accounting_entry_lines.findMany({
      where: {
        [amount_field]: { gt: 0 },
        entry: { organization_id, status: { not: 'voided' }, ...entries },
      },
      select: {
        debit_amount: true,
        credit_amount: true,
        account: { select: { code: true } },
      },
    });
    const ledger = new Map<string, number>();
    for (const row of rows) {
      const code = row.account?.code;
      if (!code) continue;
      ledger.set(code, (ledger.get(code) ?? 0) + Number(row[amount_field] ?? 0));
    }
    return ledger;
  }

  /**
   * H2 — reversal lines: first against the posted ledger (where the original
   * entry left the balance), then the uncovered remainder through the normal
   * cascade. Always sums exactly `amount` on the requested side.
   */
  private async reversalLines(params: {
    ledger: Map<string, number>;
    amount: number;
    side: 'debit' | 'credit';
    description: string;
    fallback: (amount: number) => Promise<AutoEntryLine | null>;
  }): Promise<(AutoEntryLine | null)[]> {
    const { allocations, remainder } = allocateAgainstLedger(
      params.ledger,
      params.amount,
    );
    const lines: (AutoEntryLine | null)[] = allocations.map((a) => ({
      account_code: a.code,
      description: params.description,
      debit_amount: params.side === 'debit' ? a.amount : 0,
      credit_amount: params.side === 'credit' ? a.amount : 0,
      posted_account: true,
    }));
    if (remainder > 0) lines.push(await params.fallback(remainder));
    return lines;
  }

  /**
   * H2 — accumulated depreciation posted for this asset, per account: the
   * credit lines of its depreciation entries (per-period entries are keyed by
   * the `depreciation_entries` row, legacy ones by the asset id).
   */
  private async assetDepreciationLedger(
    organization_id: number,
    asset_id: number,
  ): Promise<Map<string, number>> {
    const periods = await this.prisma
      .withoutScope()
      .depreciation_entries.findMany({
        where: { fixed_asset_id: asset_id },
        select: { id: true },
      });
    return this.postedLedger(
      organization_id,
      {
        OR: [
          { source_type: 'depreciation.monthly', source_id: asset_id },
          {
            source_type: 'depreciation.period',
            source_id: { in: periods.map((p) => p.id) },
          },
        ],
      },
      'credit',
    );
  }

  /** C5 — the fixed-asset category's own accounts, if any (null = mapping). */
  private async fixedAssetCategoryAccounts(
    asset_id: number,
    organization_id: number,
  ): Promise<{
    depreciation_account_code: string | null;
    expense_account_code: string | null;
    /** S12: asset cost account credited on disposal. */
    asset_account_code: string | null;
  }> {
    // r8 H3: inside the event's organization (withoutScope crosses tenants).
    const asset = await this.prisma.withoutScope().fixed_assets.findFirst({
      where: { id: asset_id, organization_id },
      select: {
        category: {
          select: {
            depreciation_account_code: true,
            expense_account_code: true,
            asset_account_code: true,
          },
        },
      },
    });
    return {
      depreciation_account_code:
        asset?.category?.depreciation_account_code ?? null,
      expense_account_code: asset?.category?.expense_account_code ?? null,
      asset_account_code: asset?.category?.asset_account_code ?? null,
    };
  }

  /**
   * H2 — where the approval of this expense left its debit. Only the expense
   * side (debit lines) of `expense.approved`: the credit is accounts payable.
   */
  private expenseApprovalLedger(data: {
    expense_id: number;
    organization_id: number;
  }): Promise<Map<string, number>> {
    return this.postedLedger(
      data.organization_id,
      { source_type: 'expense.approved', source_id: data.expense_id },
      'debit',
    );
  }

  /**
   * C4 — the expense category's own account, if any (null = mapping).
   *
   * r8 H3: the expense is read inside the event's organization (and store,
   * when the event carries one), never by id alone: `withoutScope` crosses
   * tenants. A platform vendor support document reuses the event
   * `expense.approved` with ITS id as `expense_id` (`expense_kind`): it is not an `expenses`
   * row; r9 H3: its own `account_code` (chosen by the superadmin and shown
   * on the document) plays the category's role, with the same rule and the
   * same fallback to the mapping with notice.
   */
  private async expenseCategoryAccountCode(data: {
    expense_id: number;
    organization_id: number;
    store_id?: number;
    expense_kind?: ExpenseEventKind;
  }): Promise<string | null> {
    if (data.expense_kind === 'vendor_support_document') {
      const doc = await this.prisma.withoutScope().vendor_support_documents.findFirst({
        where: { id: data.expense_id, organization_id: data.organization_id },
        select: { account_code: true },
      });
      return doc?.account_code ?? null;
    }
    const expense = await this.prisma
      .withoutScope()
      .expenses.findFirst({
        where: {
          id: data.expense_id,
          organization_id: data.organization_id,
          ...(data.store_id != null && { store_id: data.store_id }),
        },
        select: { expense_categories: { select: { account_code: true } } },
      });
    return expense?.expense_categories?.account_code ?? null;
  }

  async resolveAccountLine(
    org_id: number,
    mapping_key: string,
    description: string,
    debit_amount: number,
    credit_amount: number,
    store_id?: number,
    third_party?: AutoEntryThirdParty,
  ): Promise<AutoEntryLine | null> {
    const mapping = await this.account_mapping_service.resolveForPosting(
      org_id,
      mapping_key,
      store_id,
    );
    if (!mapping) return null;
    return {
      account_code: mapping.account_code,
      description,
      debit_amount,
      credit_amount,
      ...(third_party && { third_party }),
      mapping: { key: mapping_key, origin: mapping.origin },
    };
  }

  /**
   * F-111 (CP-pos-exclusive-tax-double-charge) — segunda red de detección,
   * INDEPENDIENTE del cálculo que ya hizo el POS/facturación al escribir
   * `order_item_taxes`/`invoice_taxes`. El asiento contable absorbía el IVA
   * inflado y "cuadraba" igual (`|debit-credit| > 0.001` es invariante ante
   * inflar ambas patas), así que el balance del asiento NUNCA pudo detectar
   * este defecto — hace falta un segundo cálculo desde una fuente distinta.
   *
   * `item.taxable_amount` viene de `Σ order_items.total_price` (el ESCRITOR
   * de la línea) y `item.tax_amount` viene del ESCRITOR del impuesto — son
   * dos columnas escritas por dos pasos de código distintos, por eso
   * contrastarlas detecta una duplicación en uno de los dos sin depender del
   * otro. Si esta comparación derivara la base desde el propio `tax_amount`
   * sería tautológica y no detectaría nada.
   *
   * Comparación en CENTAVOS ENTEROS (F-222): `Math.abs(a-b) >= 0.01` en
   * float falla (13603.13-13603.12 da 0.00999999999839...) y el defecto NO
   * dispara. `Math.round(x*100)` colapsa el binario antes de comparar.
   *
   * Tolerancia: `TAX_MISMATCH_TOLERANCE_CENTS` = 3¢. Cada `order_item`
   * redondea su `tax_amount_item`/`tax_amount` al centavo de forma
   * independiente (`Decimal(12,2)`), así que el error máximo introducido por
   * el redondeo de UNA línea es 0.5¢; una ficha POS con un puñado de líneas
   * del mismo (tipo, tarifa) no debería acumular más de un par de centavos
   * de deriva legítima. 3¢ cubre ese ruido sin diluir la sensibilidad: el
   * defecto real en producción (asientos 3122/3229/3247) desvió ~303 COP =
   * 30.300¢, cien veces el umbral. NO se calibra para "pasar" un test: se
   * calibra por la física del redondeo y luego se verifica que SÍ dispara
   * contra la forma real del defecto.
   *
   * REGISTRA, NUNCA LANZA (decisión del dueño del producto): una desviación
   * fiscal se deja en `accounting_entry_failures` vía `recordSkip` con causa
   * `DETECTED_TAX_MISMATCH` (best-effort, no bloquea) y la línea se emite
   * IGUAL — la venta ya se completó, no hay nada que revertir acá. El job de
   * `accounting-entry-failures-alert.job.ts` es quien la saca a la luz.
   * `recordSkip` envuelve toda su escritura en `try/catch` y sólo registra en
   * el log, así que ni un fallo de base de datos puede hacer subir una
   * excepción por acá y tumbar el cobro.
   *
   * La fila se archiva bajo un `source_type` PROPIO
   * (`<evento>.tax_mismatch.<tipo>`), no el del evento, porque `recordSkip`
   * deduplica por esa clave y pisa el mensaje al chocar — ver el comentario
   * en el cuerpo.
   *
   * Si `item.tax_rate` o `item.taxable_amount` faltan (7 llamadores
   * históricos que no los traen, o `scaleBreakdownToTotal` que los descarta
   * a propósito en reembolsos parciales) la compuerta simplemente no se
   * arma — comportamiento idéntico al de hoy, sin ruido.
   *
   * Build one journal line per fiscal tax type from a typed `tax_breakdown`,
   * routing each type to its own mapping key (`<prefix>.<type>_<suffix>`, e.g.
   * `invoice.validated.inc_payable` → 2436). This is what separates IVA, INC and
   * ICA into distinct PUC accounts instead of collapsing everything into 2408.
   *
   * Resilience guarantees (so the entry always balances):
   * - If `breakdown` is absent/empty, falls back to a single line on `legacyKey`
   *   for the scalar `total` (back-compat with flows that don't emit a breakdown).
   * - If a per-type mapping is missing (e.g. icui/ibua have no typed key), the
   *   line goes to the suspense account with a notice (`unresolved`), never to
   *   `legacyKey`: that is the IVA account, another tax (r13 H11).
   *
   * @param suffix logical role of the line (`payable` for sales, `deductible` for purchases)
   * @param side which column carries the amount (`credit` for payable, `debit` for deductible)
   */
  private async resolveTaxLines(params: {
    organization_id: number;
    store_id?: number;
    prefix: string; // e.g. 'invoice.validated'
    suffix: 'payable' | 'deductible';
    side: 'credit' | 'debit';
    total: number; // scalar fallback total
    breakdown?: TaxBreakdownItem[];
    legacyKey: string; // e.g. 'invoice.validated.vat_payable'
    label: string;
    // F-111 — contexto de origen SÓLO para poder dejar rastro en
    // `accounting_entry_failures` si la compuerta detecta una desviación.
    // Opcional: un llamador que no lo traiga simplemente no arma la
    // compuerta (mismo criterio que un breakdown sin tarifa/base).
    source_type?: string;
    source_id?: number | null;
  }): Promise<(AutoEntryLine | null)[]> {
    const {
      organization_id,
      store_id,
      prefix,
      suffix,
      side,
      total,
      breakdown,
      legacyKey,
      label,
      source_type,
      source_id,
    } = params;

    const makeLine = (amount: number, key: string, desc: string) =>
      this.resolveAccountLine(
        organization_id,
        key,
        desc,
        side === 'debit' ? amount : 0,
        side === 'credit' ? amount : 0,
        store_id,
      );

    if (breakdown && breakdown.length > 0) {
      const out: (AutoEntryLine | null)[] = [];
      for (const item of breakdown) {
        const amount = Number(item.tax_amount || 0);
        if (amount <= 0) continue;

        // F-111 — compuerta de detección. Ver docblock del método.
        if (
          source_type &&
          item.tax_rate != null &&
          item.tax_rate > 0 &&
          item.taxable_amount != null
        ) {
          const expected_amount = item.taxable_amount * item.tax_rate;
          const declared_cents = Math.round(amount * 100);
          const expected_cents = Math.round(expected_amount * 100);
          const delta_cents = Math.abs(declared_cents - expected_cents);
          if (delta_cents > AutoEntryService.TAX_MISMATCH_TOLERANCE_CENTS) {
            // F-111 — `source_type` PROPIO, no el del evento. `recordSkip`
            // deduplica por `(organization_id, source_type, source_id,
            // resolved_at: null)` y en caso de choque hace UPDATE, pisando
            // `error_message`. Con el `source_type` del evento la fila de
            // detección competiría por la misma clave que las de omisión: una
            // factura que además cae en `SKIPPED_MISSING_MAPPING` (mismo
            // evento, unas líneas más abajo, cosa nada rara en tiendas mal
            // mapeadas) borraría la detección fiscal y nadie se enteraría de
            // la desviación. El `tax_type` va en la clave por lo mismo: dos
            // tributos desviados en el mismo documento son dos hallazgos, no
            // uno que pisa al otro. Cabe en `VarChar(50)` con los tipos
            // fiscales actuales; el `slice` es cinturón por si aparece uno
            // más largo, porque pasarse trunca en Postgres, no falla.
            const mismatch_source_type = `${source_type}.tax_mismatch.${item.tax_type}`.slice(
              0,
              50,
            );
            await this.entry_failure_service.recordSkip({
              organization_id,
              store_id,
              source_type: mismatch_source_type,
              source_id,
              cause: 'DETECTED_TAX_MISMATCH',
              detail:
                // El evento va en el texto porque ya no va en `source_type`.
                `evento=${source_type} tipo=${item.tax_type} tarifa=${item.tax_rate} ` +
                `base_gravable=${item.taxable_amount.toFixed(2)} ` +
                `impuesto_declarado=${amount.toFixed(2)} ` +
                `impuesto_esperado=${expected_amount.toFixed(2)} ` +
                `delta_centavos=${delta_cents}`,
            });
          }
        }

        const typed_key = `${prefix}.${item.tax_type}_${suffix}`;
        const desc = `${label} (${item.tax_type.toUpperCase()})`;
        let line = await makeLine(amount, typed_key, desc);
        if (!line) {
          // r13 H11: no mapping key for this tax type (e.g. icui/ibua). Never
          // post it on the legacy IVA key (a different tax): it goes to the
          // suspense account with a notice, and the entry stays balanced.
          line = {
            account_code: '',
            description: desc,
            debit_amount: side === 'debit' ? amount : 0,
            credit_amount: side === 'credit' ? amount : 0,
            unresolved: {
              key: typed_key,
              reason_text:
                `el impuesto ${item.tax_type.toUpperCase()} no tiene una cuenta definida en los mapeos`,
            },
          };
        }
        out.push(line);
      }
      return out;
    }

    // No typed breakdown: single legacy line for the scalar total.
    if (total > 0) {
      return [await makeLine(total, legacyKey, label)];
    }
    return [];
  }

  /**
   * Build one journal line per withholding line carried on a typed
   * `withholding_breakdown` (Block B). Mirrors `resolveTaxLines`, but routes via
   * the withholding `account_role` mapping key (`withholding.<role>.<type>_<suffix>`)
   * and honors a per-concept PUC leaf override.
   *
   * Account resolution per line (mirrors how a posted line is validated later in
   * `createAutoEntry`, which checks the `account_code` exists in
   * `chart_of_accounts` for the org/entity):
   *   1. PREFER `line.account_code` (raw PUC leaf from `withholding_concepts`)
   *      when present AND it resolves to an existing chart_of_accounts account
   *      for the org. This is the per-concept override (e.g. 236515 honorarios).
   *      QUI-576: SOLO para roles de PASIVO (`practiced`, `self`). La columna
   *      `withholding_concepts.account_code` es única por concepto y guarda la
   *      cuenta del RETENEDOR (2365/2367/2368). Aplicada a `suffered` debitaba
   *      un pasivo por una retención que nos practican, que es un ACTIVO
   *      (anticipo de impuesto, 1355xx). La sufrida va siempre por el mapping.
   *   2. ELSE fall back to the mapping of its role (`resolveAccountLine`):
   *      store override → org base → DEFAULT_ACCOUNT_MAPPINGS, validated by
   *      meaning in `postAutoEntry` (equivalent or suspense, never foreign).
   *
   * Side:
   *   - practiced (retenedor) → liability credit (2365/2367/2368) → `side='credit'`
   *   - suffered  (retenido)  → asset debit (1355xx)              → `side='debit'`
   *
   * Empty/undefined breakdown → returns `[]` (zero lines), guaranteeing zero
   * regression for flows that don't carry a breakdown yet.
   */
  private async resolveWithholdingLines(params: {
    organization_id: number;
    store_id?: number;
    breakdown?: WithholdingLine[];
    side: 'debit' | 'credit';
    /**
     * Business document of the entry (invoice, payment, purchase order,
     * refund…), required so a concept account that is rejected and falls back
     * to the mapping always leaves a notice in the accounting failures tray
     * under `<account_role>.fallback` / this id.
     */
    source_id: number;
    /**
     * r14 H1 — which roles the call books. Default (`false`): the counterparty
     * roles (`practiced` / `suffered`); `self` lines are IGNORED, an
     * autorretención is never the debit of the sufrida nor the credit of the
     * practicada. `true`: ONLY the `self` lines (the self-withholding entry).
     */
    self_only?: boolean;
  }): Promise<AutoEntryLine[]> {
    const { organization_id, store_id, breakdown, side, source_id } = params;
    if (!breakdown || breakdown.length === 0) return [];

    const out: AutoEntryLine[] = [];
    let entity_id: number | null | undefined;
    for (const item of breakdown) {
      if (params.self_only ? item.role !== 'self' : item.role === 'self') continue;
      const amount = Number(item.amount || 0);
      if (amount <= 0) continue;

      const desc = `Retención ${item.withholding_type.toUpperCase()} (${item.concept_code})`;

      // 1. Per-concept PUC leaf override — only when it actually exists in the
      //    org's chart_of_accounts (the same validation createAutoEntry applies)
      //    and only for liability roles (QUI-576). Written positively, same
      //    criterion as `buildWithholdingAccountRole`: a future role falls to
      //    the mapping key, never to a retenedor's liability account.
      // L1 (r15 H1): `self` (autorretención) is NEVER overridden by the
      // concept's account: its credit always goes through the
      // `withholding.self.<tipo>_payable` mapping (resolveAccountLine), so the
      // merchant's choice in Mapeos governs and a concept's practiced 2365xx
      // auxiliary is never used for it.
      const override_allowed = item.role === 'practiced';
      let account_code: string | null = null;

      // r7 H4: an account the SYSTEM gave the concept (seed, migration or
      // «crear concepto» without an account; `account_origin` 'system') is a
      // number, not a choice: it is judged by meaning in the plan of THIS
      // entry, like a mapping with origin 'system'. The line carries the
      // system auxiliary of its `applies_to` and `postAutoEntry` uses it when
      // it means that concept here, else its single equivalent, else the
      // suspense account with a notice. An account the merchant chose
      // (origin 'user') keeps the structural check below.
      if (
        override_allowed &&
        item.account_code &&
        item.withholding_type === 'retefuente'
      ) {
        const concept = await this.retefuenteConcept(
          organization_id,
          item.concept_id,
        );
        if (concept?.account_origin === 'system' && concept.system_code) {
          // The merchant's own choice in Mapeos beats a number the system
          // wrote on the concept: the line carries the mapping with origin
          // 'user', so `postAutoEntry` uses that account, or the suspense
          // account with a notice when it is no longer usable — never the
          // system auxiliary in silence.
          const mapped = await this.resolveAccountLine(
            organization_id,
            item.account_role,
            desc,
            side === 'debit' ? amount : 0,
            side === 'credit' ? amount : 0,
            store_id,
          );
          if (mapped?.mapping?.origin === 'user') {
            out.push(mapped);
            continue;
          }
          out.push({
            account_code: concept.system_code,
            description: desc,
            debit_amount: side === 'debit' ? amount : 0,
            credit_amount: side === 'credit' ? amount : 0,
            mapping: { key: RETEFUENTE_PRACTICED_KEY, origin: 'system' },
          });
          continue;
        }
      }

      if (override_allowed && item.account_code) {
        // C1/C6: the concept account must be an active AUXILIARY of the
        // entry's accounting entity (r3 H3) AND belong to the branch of its
        // withholding type (r7 H2: 2365 retefuente, 2367 ReteIVA, 2368
        // ReteICA), the same rule enforced when the concept is saved. A
        // grouping account (the legacy '2365'), one that only exists in a
        // sibling entity, or a legacy free-text code of another branch falls
        // through to the mapping of its type.
        const rule = withholdingConceptAccountRule(item.withholding_type);
        let usable = false;
        if (matchesEntityRule(item.account_code, rule)) {
          if (entity_id === undefined) {
            entity_id = await this.entryAccountingEntityId(organization_id, store_id);
          }
          usable = await this.isPostableForEntry(
            organization_id,
            item.account_code,
            entity_id,
            rule,
          );
        }
        // r9 H2: a legacy concept without accounting entity is shared by
        // every chart of the organization and stores only the code: it must
        // still name the same account in all of them when posting.
        let conflict: string | null = null;
        if (
          usable &&
          (await this.conceptSharedByOrganization(organization_id, item.concept_id))
        ) {
          conflict = await organizationWideAccountConflict(
            this.prisma,
            organization_id,
            item.account_code,
          );
          if (conflict) usable = false;
        }
        if (usable) {
          account_code = item.account_code;
        } else {
          this.logger.warn(
            `Withholding concept ${item.concept_code} account '${item.account_code}' is not usable ` +
              `for ${item.withholding_type} (org=${organization_id}); falling back to ${item.account_role}`,
          );
          // Best-effort (never throws): the entry is still posted on the mapping.
          await this.entry_failure_service.recordSkip({
            organization_id,
            store_id: store_id ?? null,
            source_type: fitNoticeType(item.account_role, '.fallback'),
            source_id,
            cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
            detail: conflict
              ? `la cuenta ${item.account_code} del concepto de retención ${item.concept_code} significa ` +
                `cosas distintas en los planes de tu organización (${conflict}); la línea «${desc}» se ` +
                `registró en la cuenta por defecto del mapeo ${item.account_role}`
              : `la cuenta ${item.account_code} del concepto de retención ${item.concept_code} no es ` +
                `una auxiliar activa de ${rule.allowed_prefixes.join('/')} (rama de su tipo) en el plan ` +
                `de cuentas de esta contabilidad; la línea «${desc}» se registró en la cuenta por ` +
                `defecto del mapeo ${item.account_role}`,
          });
        }
      }

      // 2. Fallback to the mapping key of its role (r11 H1: through the
      //    resolver, so a system code with another meaning in this plan is
      //    validated in `postAutoEntry` like any other mapping line).
      if (!account_code) {
        let line = await this.resolveAccountLine(
          organization_id,
          item.account_role,
          desc,
          side === 'debit' ? amount : 0,
          side === 'credit' ? amount : 0,
          store_id,
        );
        // r6 H2: the system default of the retefuente key is «Compras»
        // (236525). A practiced retefuente of another concept (honorarios,
        // servicios, arrendamientos…) must not land there by number: the
        // system account is the auxiliary of the concept's `applies_to`, and
        // `postAutoEntry` judges it by ITS meaning (`keySystemCodes`): it is
        // used when it means that in the plan, else its single equivalent,
        // else the suspense account with a notice. A mapping the merchant
        // chose (origin 'user') is respected.
        if (
          line?.mapping?.origin === 'system' &&
          item.role === 'practiced' &&
          item.withholding_type === 'retefuente'
        ) {
          const concept_code = await this.retefuenteAppliesToCode(
            organization_id,
            item.concept_id,
          );
          if (concept_code && concept_code !== line.account_code) {
            line = { ...line, account_code: concept_code };
          }
        }
        // r14 H1: a withholding key with no account (e.g. a role/type pair the
        // catalog does not carry) never yields a `null` line, which unbalanced
        // the entry and left the document without it: it goes to the suspense
        // account with a notice, like an uncatalogued tax (r13 H11).
        out.push(
          line ??
            this.unresolvedLine(
              item.account_role,
              desc,
              side === 'debit' ? amount : 0,
              side === 'credit' ? amount : 0,
              `la retención ${item.withholding_type.toUpperCase()} (${item.concept_code}) no tiene una cuenta definida en los mapeos`,
            ),
        );
        continue;
      }

      out.push({
        account_code,
        description: desc,
        debit_amount: side === 'debit' ? amount : 0,
        credit_amount: side === 'credit' ? amount : 0,
      });
    }
    return out;
  }

  /** Placeholder line for a key with no account: `postAutoEntry` sends it to the suspense account with a notice. */
  private unresolvedLine(
    key: string,
    description: string,
    debit_amount: number,
    credit_amount: number,
    reason_text: string,
  ): AutoEntryLine {
    return {
      account_code: '',
      description,
      debit_amount,
      credit_amount,
      unresolved: { key, reason_text },
    };
  }

  /**
   * r14 H1 — own entry of the autorretención (`role: 'self'` lines):
   *   DR `withholding.self.<type>_advance` (anticipo de impuesto, 1355xx)
   *   CR `withholding.self.<type>_payable` (liability with the DIAN, always the
   *      account mapped in Mapeos for that key, never the concept's own account)
   * A key with no account goes to the suspense account with a notice. It never
   * touches the receivable. Best-effort relative to the sale: `createAutoEntry`
   * already records the failure for retry, and the sale entry is not lost.
   */
  private async postSelfWithholdingEntry(params: {
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    source_type: string;
    source_id: number;
    description: string;
    breakdown: WithholdingLine[];
    user_id?: number;
  }): Promise<void> {
    const { organization_id, store_id, breakdown } = params;
    const credits = await this.resolveWithholdingLines({
      organization_id,
      store_id,
      breakdown,
      side: 'credit',
      source_id: params.source_id,
      self_only: true,
    });
    const lines: AutoEntryLine[] = [];
    for (const item of breakdown) {
      const amount = Number(item.amount || 0);
      if (item.role !== 'self' || amount <= 0) continue;
      const key = `withholding.self.${item.withholding_type}_advance`;
      const desc = `Anticipo autorretención ${item.withholding_type.toUpperCase()} (${item.concept_code})`;
      lines.push(
        (await this.resolveAccountLine(
          organization_id,
          key,
          desc,
          amount,
          0,
          store_id,
        )) ??
          this.unresolvedLine(
            key,
            desc,
            amount,
            0,
            `la autorretención ${item.withholding_type.toUpperCase()} no tiene una cuenta de anticipo definida en los mapeos`,
          ),
      );
    }
    if (lines.length === 0) return;
    try {
      await this.createAutoEntry({
        source_type: params.source_type,
        source_id: params.source_id,
        organization_id,
        store_id,
        accounting_entity_id: params.accounting_entity_id,
        description: params.description,
        lines: [...lines, ...credits],
        user_id: params.user_id,
      });
    } catch (error) {
      this.logger.error(
        `${params.source_type} #${params.source_id}: el asiento de autorretención falló ` +
          `(queda en la bandeja de contabilidad para reintento): ${
            error instanceof Error ? error.message : String(error)
          }`,
      );
    }
  }

  private static readonly SELF_REVERSAL_SOURCES = [
    'credit_note.self_withholding_reversal',
    'refund.self_withholding_reversal',
    'return_order.self_withholding_reversal',
  ] as const;

  private static selfReversalTag(original_invoice_id: number): string {
    return `(factura #${original_invoice_id})`;
  }

  private async guardedSelfWithholdingReversal(
    run: () => Promise<void>,
    origin: {
      organization_id: number;
      store_id?: number;
      source_type: string;
      source_id: number;
    },
    transaction?: Prisma.TransactionClient,
  ): Promise<void> {
    try {
      await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `la reversa de autorretención no pudo prepararse: ${message}`,
      );
      // R6: the failure must be visible to the merchant, not only in the log.
      const notice = {
        organization_id: origin.organization_id,
        store_id: origin.store_id ?? null,
        source_type: origin.source_type,
        source_id: origin.source_id,
        cause: 'SKIPPED_SELF_WITHHOLDING_REVERSAL_FAILED' as const,
        detail:
          `no se pudo preparar la reversa de la autorretención (${message}); ` +
          `revisar el asiento de autorretención de la factura y reclasificar con un asiento manual`,
      };
      if (!transaction) {
        await this.entry_failure_service.recordSkip(notice);
        return;
      }
      // QUI-1243: the notice lives and dies with the caller's transaction. If
      // it cannot be written, a database error already aborted it: the caller
      // must see the original error, not go on over a dead transaction.
      try {
        await this.entry_failure_service.recordSkip(notice, transaction);
      } catch {
        throw error;
      }
    }
  }

  /**
   * L2 — proportional reversal of the autorretención of a self-withholding
   * invoice when a credit note / refund / return takes value back:
   *   DR `withholding.self.<type>_payable` / CR `withholding.self.<type>_advance`
   * It reverses the accounts where the original `invoice.self_withholding`
   * entry left the balance (`postedLedger`). Without that entry (invoice
   * without self-withholding) it does nothing. QUI-1244: each lane (note,
   * refund, return) reverses up to the value returned so far on the invoice
   * minus what is already reversed, and never more than its own share.
   * Best-effort relative to the note: a failure is logged and the entry lands
   * in the failures tray.
   */
  private async reverseSelfWithholdingForNote(params: {
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    original_invoice_id: number;
    original_total: number;
    returned_total: number;
    current: CurrentReturn;
    source_type: string;
    source_id: number;
    description: string;
    user_id?: number;
    /** Returns of the order, when the caller already read them. */
    returns?: OrderReturns;
  }, transaction?: Prisma.TransactionClient): Promise<void> {
    const original_cents = getCents(params.original_total);
    if (original_cents <= 0n) return;
    const returned_cents = getCents(params.returned_total);
    if (returned_cents <= 0n) return;
    const ratioOf = (cents: bigint) =>
      cents >= original_cents ? 1 : Number(cents) / Number(original_cents);
    const origin = {
      source_type: 'invoice.self_withholding',
      source_id: params.original_invoice_id,
    };
    const [advance, payable] = await Promise.all([
      this.postedLedger(params.organization_id, origin, 'debit'),
      this.postedLedger(params.organization_id, origin, 'credit'),
    ]);
    if (advance.size === 0 && payable.size === 0) {
      // QUI-1230: the original may still wait in the tray. Its retry posts it
      // whole, so it counts as posted, like the pending reversals below.
      const [original] = await this.pendingEntries(params.organization_id, origin);
      for (const line of original?.lines ?? []) {
        for (const [ledger, amount] of [
          [advance, line.debit_amount],
          [payable, line.credit_amount],
        ] as const) {
          if (amount > 0)
            ledger.set(line.account_code, (ledger.get(line.account_code) ?? 0) + amount);
        }
      }
      if (advance.size === 0 && payable.size === 0) return;
    }

    // Cumulative cap: what earlier reversals of THIS invoice already took
    // back (tagged in their description) is never reversed again, so the sum
    // of reversals never exceeds the original entry.
    const tag = AutoEntryService.selfReversalTag(params.original_invoice_id);
    const done = {
      source_type: { in: [...AutoEntryService.SELF_REVERSAL_SOURCES] },
      description: { contains: tag },
    };
    const [reversed_payable, reversed_advance, pending, returned] =
      await Promise.all([
        this.postedLedger(params.organization_id, done, 'debit'),
        this.postedLedger(params.organization_id, done, 'credit'),
        this.pendingEntries(params.organization_id, {
          source_type: { in: [...AutoEntryService.SELF_REVERSAL_SOURCES] },
        }),
        this.returnedOnInvoice(
          params.organization_id,
          params.original_invoice_id,
          params.current,
          transaction,
          params.returns,
        ),
      ]);
    // A reversal waiting in the tray posts its stored lines when retried.
    for (const entry of pending) {
      if (!entry.description.includes(tag)) continue;
      for (const line of entry.lines) {
        for (const [ledger, amount] of [
          [reversed_payable, line.debit_amount],
          [reversed_advance, line.credit_amount],
        ] as const) {
          if (amount > 0)
            ledger.set(line.account_code, (ledger.get(line.account_code) ?? 0) + amount);
        }
      }
    }
    const own_ratio = ratioOf(returned_cents);
    const returned_ratio = ratioOf(
      returned.cents > returned_cents ? returned.cents : returned_cents,
    );
    // The return that completes the invoice also takes the cents that rounding
    // left behind (at most one per earlier document).
    const rounding = returned_ratio === 1 ? returned.documents : 0;
    const scale = (
      ledger: Map<string, number>,
      reversed: Map<string, number>,
    ) =>
      [...ledger.entries()]
        .map(([code, amount]) => {
          const remaining = Math.max(
            0,
            Math.round(amount * returned_ratio * 100) -
              Math.round((reversed.get(code) ?? 0) * 100),
          );
          return {
            code,
            cents: Math.min(
              remaining,
              Math.round(amount * own_ratio * 100) + rounding,
            ),
          };
        })
        .filter((row) => row.cents > 0);
    const debits = scale(payable, reversed_payable);
    const credits = scale(advance, reversed_advance);
    const sum = (rows: { cents: number }[]) =>
      rows.reduce((acc, row) => acc + row.cents, 0);
    // Keep the entry balanced: the heavier side gives the difference back
    // (only ever lowers an amount, so the cap still holds).
    const diff = sum(debits) - sum(credits);
    if (diff !== 0 && debits.length > 0 && credits.length > 0) {
      const heavier = diff > 0 ? debits : credits;
      const target = heavier.reduce((a, b) => (b.cents > a.cents ? b : a));
      target.cents -= Math.abs(diff);
    }
    const live = (rows: { code: string; cents: number }[]) =>
      rows.filter((row) => row.cents > 0);
    if (live(debits).length === 0 || live(credits).length === 0) return;

    try {
      await this.createAutoEntry({
        source_type: params.source_type,
        source_id: params.source_id,
        organization_id: params.organization_id,
        store_id: params.store_id,
        accounting_entity_id: params.accounting_entity_id,
        description: `${params.description} ${tag}`,
        lines: [
          ...live(debits).map((row) => ({
            account_code: row.code,
            description: 'Reversa autorretención (pasivo)',
            debit_amount: row.cents / 100,
            credit_amount: 0,
            posted_account: true as const,
          })),
          ...live(credits).map((row) => ({
            account_code: row.code,
            description: 'Reversa autorretención (anticipo)',
            debit_amount: 0,
            credit_amount: row.cents / 100,
            posted_account: true as const,
          })),
        ],
        user_id: params.user_id,
      }, transaction);
    } catch (error) {
      // Inside a caller transaction `createAutoEntry` records no failure
      // itself: `guardedSelfWithholdingReversal` decides.
      if (transaction) throw error;
      this.logger.error(
        `${params.source_type} #${params.source_id}: la reversa de autorretención falló ` +
          `(queda en la bandeja de contabilidad para reintento): ${
            error instanceof Error ? error.message : String(error)
          }`,
      );
    }
  }

  /** L2/R3/QUI-1230 — autorretención taken back by an accepted credit note. */
  private async reverseSelfWithholdingForCreditNote(data: {
    invoice_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    total: number;
    user_id?: number;
  }): Promise<void> {
    const source = {
      organization_id: data.organization_id,
      store_id: data.store_id,
      source_type: 'credit_note.self_withholding_reversal',
      source_id: data.invoice_id,
    };
    await this.guardedSelfWithholdingReversal(async () => {
      const related = await this.prisma.withoutScope().invoices.findFirst({
        where: { id: data.invoice_id, organization_id: data.organization_id },
        select: {
          related_invoice: { select: { id: true, total_amount: true } },
        },
      });
      if (!related?.related_invoice) return;
      await this.reverseSelfWithholdingForNote({
        ...source,
        accounting_entity_id: data.accounting_entity_id,
        original_invoice_id: related.related_invoice.id,
        original_total: Number(related.related_invoice.total_amount ?? 0),
        returned_total: data.total,
        current: { kind: 'note', id: data.invoice_id },
        description: `Reversa autorretención nota crédito #${data.invoice_id}`,
        user_id: data.user_id,
      });
    }, source);
  }

  /**
   * Failed entries still waiting in the tray, with the lines their retry will
   * post. They count as posted when deciding how much is left to reverse;
   * omissions (`SKIPPED_*`) and notices (`DETECTED_*`) will not post anything.
   */
  private async pendingEntries(
    organization_id: number,
    where: Prisma.accounting_entry_failuresWhereInput,
    db: ReturnReader = this.prisma.withoutScope(),
  ): Promise<PendingEntry[]> {
    const rows = await db.accounting_entry_failures.findMany({
      where: {
        organization_id,
        resolved_at: null,
        NOT: [
          { error_message: { startsWith: 'SKIPPED' } },
          { error_message: { startsWith: 'DETECTED' } },
        ],
        ...where,
      },
      select: { source_type: true, source_id: true, event_payload: true },
    });
    return rows.map((row) => {
      const payload = row.event_payload as unknown as Partial<AutoEntryEventData> | null;
      const lines = Array.isArray(payload?.lines) ? payload.lines : [];
      return {
        source_type: String(row.source_type ?? ''),
        source_id: row.source_id,
        accounting_entity_id: payload?.accounting_entity_id ?? null,
        description: String(payload?.description ?? ''),
        lines: lines
          .filter((line): line is AutoEntryLine => !!line)
          .map((line) => ({
            account_code: line.account_code,
            description: line.description ?? '',
            debit_amount: Number(line.debit_amount ?? 0),
            credit_amount: Number(line.credit_amount ?? 0),
          })),
      };
    });
  }

  /**
   * QUI-1419 — motivo por el que este asiento debe esperar: uno anterior del mismo
   * documento sigue en la bandeja y no está en los libros. `null` si puede entrar.
   */
  private async awaitedEntryReason(
    event: Pick<AutoEntryEventData, 'source_type' | 'source_id' | 'organization_id' | 'expense_kind'>,
  ): Promise<string | null> {
    const awaited = ENTRY_WAITS_FOR[event.source_type ?? ''];
    if (!awaited || !event.source_id || event.expense_kind === 'vendor_support_document') {
      return null;
    }
    const source = { source_type: { in: [...awaited] }, source_id: event.source_id };
    const pending = await this.pendingEntries(event.organization_id, source);
    if (pending.length === 0) return null;
    // La causación de una nómina aprobada de nuevo tiene otro origen.
    if (
      event.source_type === 'payroll.paid' &&
      (await this.findPayrollAccrualEntryId(event.source_id, this.prisma.withoutScope()))
    ) {
      return null;
    }
    const posted = await this.prisma.withoutScope().accounting_entries.findMany({
      where: { organization_id: event.organization_id, status: { not: 'voided' }, ...source },
      select: { source_type: true },
    });
    const missing = awaited.find(
      (type) =>
        pending.some((entry) => entry.source_type === type) &&
        !posted.some((entry) => entry.source_type === type),
    );
    return missing
      ? `${WAITS_FOR_ENTRY}: espera a ${AWAITED_ENTRY_NAME[missing]}, que sigue pendiente en Contabilidad. ` +
          `Reintenta primero ese asiento; este entra después.`
      : null;
  }

  /** Contabiliza en orden: si falta el asiento anterior, este queda en la bandeja. */
  private async createEntryInOrder(event: AutoEntryEventData) {
    const reason = await this.awaitedEntryReason(event);
    if (!reason) return this.createAutoEntry(event);
    const error = new Error(reason);
    await this.entry_failure_service.recordFailure(event, error);
    // El que esperaba pudo entrar mientras se guardaba: nadie más avisaría.
    if (!(await this.awaitedEntryReason(event))) {
      await this.entry_failure_service.retryWaiting({
        organization_id: event.organization_id,
        source_id: event.source_id!,
        source_types: [event.source_type!],
      });
    }
    throw error;
  }

  /**
   * QUI-1419 — lo que se comprobó al contabilizar se comprueba otra vez al reintentar.
   * Devuelve el motivo por el que todavía no puede entrar, o `null`.
   */
  async retryHoldReason(event: AutoEntryEventData): Promise<string | null> {
    const sale = await this.returnedCostSale(event);
    if (!sale) return this.awaitedEntryReason(event);
    return (await this.returnableCost(event, sale)).limit > 0
      ? null
      : `SKIPPED_SALE_COST_NOT_BOOKED: ${AutoEntryService.noCostToReturn(event)}`;
  }

  /**
   * ¿Un aviso de la bandeja que espera a su origen todavía puede dejar un asiento? Mira hoy
   * lo mismo que «Reintentar», sin escribir nada: el origen ya entró a los libros, o está él
   * mismo pendiente. Un aviso que no se reconoce cuenta como que sí.
   */
  async noticeCanPost(notice: {
    organization_id: number;
    source_type: string | null;
    error_message: string;
    event_payload: unknown;
  }): Promise<boolean> {
    const { organization_id, event_payload } = notice;
    const ar_payment = AutoEntryService.arPaymentReplayEvent(event_payload);
    if (notice.source_type === 'ar_payment' && ar_payment) {
      const { source_type, source_id } = ar_payment;
      if ((await this.resolveArPaymentOrigin(ar_payment)).posted) return true;
      if (!source_id || !AutoEntryService.AR_PAYMENT_SALE_ORIGINS.has(source_type)) return false;
      return this.hasOpenEntry(organization_id, [
        `credit_sale.created#${source_id}`,
        `${CREDIT_SALE_LIFECYCLE_SOURCE}#${source_id}`,
        `lodging.folio_sale#${source_id}`,
      ]);
    }
    const event = event_payload as AutoEntryEventData | null;
    if (event?.employee_advance && event.employee_advance.step !== 'delivered') {
      return !!(await this.advanceDelivery(event.employee_advance.event));
    }
    if (!event || !notice.error_message.startsWith('SKIPPED_SALE_COST_NOT_BOOKED')) return true;
    const sale = await this.returnedCostSale(event);
    if (!sale || (await this.returnableCost(event, sale)).limit > 0) return true;
    return this.hasOpenEntry(
      organization_id,
      sale.voids_return
        ? [`dispatch_note.received#${event.source_id}`]
        : [...(await this.costEntriesOfSale(event, sale)).charges],
    );
  }

  /** ¿Alguno de estos asientos (`origen#id`) sigue abierto en la bandeja, también omitido? */
  private async hasOpenEntry(organization_id: number, keys: string[]): Promise<boolean> {
    if (keys.length === 0) return false;
    const rows = await this.prisma.withoutScope().accounting_entry_failures.findMany({
      where: {
        organization_id,
        resolved_at: null,
        NOT: {
          OR: [
            { error_message: { startsWith: 'DETECTED_' } },
            // Una devolución que espera su costo no es el origen de otra: si puede entrar, cuenta ella.
            { error_message: { startsWith: 'SKIPPED_SALE_COST_NOT_BOOKED' } },
          ],
        },
        OR: keys.map((key) => {
          const [source_type, id] = key.split('#');
          return { source_type, source_id: { in: [Number(id)] } };
        }),
      },
      select: { id: true },
      take: 1,
    });
    return rows.length > 0;
  }

  private static noCostToReturn(event: AutoEntryEventData): string {
    return event.source_type === 'dispatch_note.void'
      ? 'Esta remisión no tiene asiento de costo: no hay costo que reversar.'
      : 'La venta no tiene asiento de costo: no hay costo que devolver.';
  }

  /** La venta cuyo costo regresa este asiento; `null` si no regresa el costo de una venta. */
  private async returnedCostSale(event: AutoEntryEventData): Promise<ReturnedCostSale | null> {
    const { source_type, source_id, organization_id } = event;
    // Un plato reembolsado o reversado dice de qué salidas es; uno cancelado en cocina, no.
    const is_dish = DISH_SOURCES.includes(source_type) && !!event.cost_exits;
    if (!source_id || !(is_dish || RETURNED_COST_SOURCES.includes(source_type ?? ''))) return null;
    const db = this.prisma.withoutScope();
    if (source_type === 'dispatch_note.received' || source_type === 'dispatch_note.void') {
      const note = await db.dispatch_notes.findFirst({
        where: {
          id: source_id,
          store: { organization_id },
          subtype:
            source_type === 'dispatch_note.void'
              ? { in: ['customer_return', 'customer_delivery'] }
              : 'customer_return',
        },
        select: {
          subtype: true,
          order_id: true,
          related_dispatch_id: true,
          related_dispatch: { select: { order_id: true } },
        },
      });
      if (note?.subtype === 'customer_delivery') {
        return { order_id: note.order_id, sale_note_id: source_id };
      }
      const order_id = note?.order_id ?? note?.related_dispatch?.order_id ?? null;
      const sale_note_id = note?.related_dispatch_id ?? null;
      if (note && source_type === 'dispatch_note.void') {
        return { order_id, sale_note_id, voids_return: true };
      }
      // Sin pedido ni remisión de origen no se sabe de qué venta es: sigue como antes.
      return order_id || sale_note_id ? { order_id, sale_note_id } : null;
    }
    if (source_type === DISH_SOURCE.refund) {
      const row = await db.refund_items.findFirst({
        where: { id: source_id },
        select: { refunds: { select: { order_id: true } } },
      });
      return { order_id: row?.refunds.order_id ?? null, sale_note_id: null };
    }
    // Unidades canceladas de un plato: su origen es la auditoría, no la línea.
    if (source_type === DISH_SOURCE.cancelled_units) {
      const audit = await db.audit_logs.findFirst({
        where: { id: source_id },
        select: { resource_id: true },
      });
      return { order_id: audit?.resource_id ?? null, sale_note_id: null };
    }
    const query = { where: { id: source_id }, select: { order_id: true } } as const;
    const returned =
      source_type === 'refund.restocked'
        ? await db.refunds.findFirst(query)
        : source_type === 'order_item.restocked_units'
          ? await db.order_events.findFirst(query)
          : source_type === 'order_item.restocked' || is_dish
            ? await db.order_items.findFirst(query)
            : await db.order_return_decisions.findFirst(query);
    return { order_id: returned?.order_id ?? null, sale_note_id: null };
  }

  /**
   * QUI-1419 — calcula cuánto costo puede regresar este asiento y lo contabiliza, una
   * devolución del pedido a la vez: dos juntas no cuentan con el mismo costo. `post` no
   * puede tomar otra vez el candado del pedido.
   */
  private async withReturnableCost<T>(
    event: AutoEntryEventData,
    sale: ReturnedCostSale,
    post: (event: AutoEntryEventData) => Promise<T>,
    nothing_to_return: () => Promise<T | null>,
  ): Promise<T | null> {
    const run = async () => {
      const { limit, entity_id } = await this.returnableCost(event, sale);
      if (limit <= 0) return nothing_to_return();
      // QUI-1451: el costo vuelve al libro donde se cargó.
      const own =
        entity_id != null && event.accounting_entity_id == null
          ? { ...event, accounting_entity_id: entity_id }
          : event;
      return post(limit === Infinity ? own : AutoEntryService.cappedCost(own, limit));
    };
    return sale.order_id ? this.withOrderReturnLock(sale.order_id, undefined, run) : run();
  }

  private static cappedCost(event: AutoEntryEventData, limit: number): AutoEntryEventData {
    return {
      ...event,
      // Ya trae solo lo que cargó la recepción: el reintento no lo reparte otra vez.
      ...(event.received_cost ? { received_cost: 0 } : {}),
      lines: event.lines.map(
        (line) =>
          line && {
            ...line,
            debit_amount: Math.min(Number(line.debit_amount), limit),
            credit_amount: Math.min(Number(line.credit_amount), limit),
          },
      ),
    };
  }

  /** Contabiliza un costo devuelto. Sin costo que devolver, deja constancia en la bandeja. */
  private async createReturnedCostEntry(event: AutoEntryEventData, order_id?: number) {
    const sale = order_id
      ? { order_id, sale_note_id: null }
      : await this.returnedCostSale(event);
    if (!sale) return this.createAutoEntry(event);
    return this.withReturnableCost(
      event,
      sale,
      (capped) => this.createAutoEntry(capped),
      async () => {
        if (await this.autoAccountingAllowed(event)) {
          await this.entry_failure_service.recordSkip({
            organization_id: event.organization_id,
            store_id: event.store_id,
            source_type: event.source_type,
            source_id: event.source_id,
            cause: 'SKIPPED_SALE_COST_NOT_BOOKED',
            detail: AutoEntryService.noCostToReturn(event),
            event_payload: event,
          });
        }
        return null;
      },
    );
  }

  /**
   * Retry that keeps the day of the document. When its month was closed meanwhile it
   * is registered today, as any late entry, instead of staying pending forever.
   */
  private async postLateEntry(event: AutoEntryEventData) {
    try {
      return await this.postAutoEntry(event);
    } catch (error) {
      if (
        !event.entry_date ||
        !(error instanceof VendixHttpException) ||
        error.errorCode !== ErrorCodes.FISCAL_PERIOD_CLOSED.code
      ) {
        throw error;
      }
      return this.postAutoEntry({ ...event, entry_date: undefined });
    }
  }

  /**
   * QUI-1419 — reintento de un asiento de la bandeja. Un costo devuelto entra hasta el tope
   * de ese momento; `null` si ya no queda: la fila sigue abierta y no se cambia.
   */
  async postRetriedEntry(event: AutoEntryEventData) {
    if (['stock_transfer.lost', 'stock_transfer.recovered'].includes(event.source_type)) {
      return this.postLateEntry(event);
    }
    const sale = await this.returnedCostSale(event);
    if (!sale) return this.postAutoEntry(await this.inAwaitedBook(event));
    return this.withReturnableCost(
      event,
      sale,
      (capped) => this.postAutoEntry(capped),
      async () => null,
    );
  }

  /**
   * QUI-1451 — un pago o una anulación que esperó a su causación se armó sin saber en qué
   * libro quedaría: al reintentarlo va al de ella, aunque ya no sea el vigente.
   */
  private async inAwaitedBook(event: AutoEntryEventData): Promise<AutoEntryEventData> {
    const awaited = ENTRY_WAITS_FOR[event.source_type ?? ''];
    if (
      !awaited ||
      !event.source_id ||
      event.accounting_entity_id != null ||
      event.expense_kind === 'vendor_support_document'
    ) {
      return event;
    }
    const accounting_entity_id = await postedOriginEntityId(
      this.prisma.withoutScope(),
      event.organization_id,
      [{ source_type: [...awaited], ids: [event.source_id] }],
    );
    return accounting_entity_id == null ? event : { ...event, accounting_entity_id };
  }

  /**
   * QUI-1419 — un gasto o una nómina que esperaba desde antes de guardar su fecha: al
   * reintentarlo la toma de su documento, con la misma regla que los nuevos. La fila de
   * la bandeja no se cambia. Un documento de la plataforma no es un gasto: sigue igual.
   */
  async withDocumentDate(event: AutoEntryEventData): Promise<AutoEntryEventData> {
    const { source_type, source_id, organization_id, store_id } = event;
    if (event.entry_date || !source_id) return event;
    const db = this.prisma.withoutScope();
    let entry_date: Date | undefined;
    if (source_type === 'expense.approved' || source_type === 'expense.paid') {
      if (event.expense_kind === 'vendor_support_document' || !store_id) return event;
      const expense = await db.expenses.findFirst({
        where: { id: source_id, organization_id, store_id },
        select: { expense_date: true, paid_at: true },
      });
      entry_date =
        source_type === 'expense.approved'
          ? dateOnlyEntryDate(expense?.expense_date)
          : await this.instantEntryDate(expense?.paid_at, store_id);
    } else if (source_type === 'payroll.approved' || source_type === 'payroll.paid') {
      const run = await db.payroll_runs.findFirst({
        where: { id: source_id, organization_id },
        select: { period_end: true, payment_date: true },
      });
      entry_date =
        source_type === 'payroll.approved'
          ? dateOnlyEntryDate(run?.period_end)
          : await this.instantEntryDate(run?.payment_date, store_id);
    }
    return entry_date ? { ...event, entry_date } : event;
  }

  /**
   * QUI-1419 — un asiento de la bandeja acaba de entrar: sigue lo que lo esperaba.
   * Nunca lanza: lo contabilizado ya quedó y lo demás sigue en la bandeja.
   */
  async retryEntriesWaitingFor(
    event: Pick<AutoEntryEventData, 'source_type' | 'source_id' | 'organization_id' | 'expense_kind'>,
  ): Promise<void> {
    const source_types = Object.keys(ENTRY_WAITS_FOR).filter((type) =>
      ENTRY_WAITS_FOR[type].includes(event.source_type ?? ''),
    );
    if (
      source_types.length === 0 ||
      !event.source_id ||
      event.expense_kind === 'vendor_support_document'
    ) {
      return;
    }
    try {
      await this.entry_failure_service.retryWaiting({
        organization_id: event.organization_id,
        source_id: event.source_id,
        source_types,
      });
    } catch (error) {
      this.logger.error(
        `${event.source_type}#${event.source_id}: what waited for it was not retried: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Returns of an order: its live sale invoices and every credit note and
   * refund that takes value back from them, plus the one being posted.
   *
   *  - An invoice replaced by a re-issue is not live: the note that took it
   *    back is not a return and later refunds belong to the new invoice. A
   *    document of the replaced one only sees that invoice.
   *  - A refund made before the invoice was never billed in it (QUI-1261),
   *    unless one of its credit notes says so (`refund_id`, `refund_answers`).
   */
  private async orderReturns(
    organization_id: number,
    order_id: number,
    current: CurrentReturn,
    db: ReturnReader,
  ): Promise<OrderReturns> {
    const sale_types = [...AutoEntryService.SALE_RECOGNITION_INVOICE_TYPES];
    const [sale_invoices, note_rows, refund_rows, requests] = await Promise.all([
      db.invoices.findMany({
        where: {
          order_id,
          organization_id,
          invoice_type: { in: sale_types },
          status: { notIn: ['cancelled', 'voided', 'rejected'] },
        },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          status: true,
          financial_account_id: true,
          total_amount: true,
          tax_amount: true,
          accounting_status: true,
          created_at: true,
          invoice_taxes: { select: { tax_type: true, tax_amount: true } },
          invoice_items: { select: BILLED_LINE_SELECT },
        },
      }),
      db.invoices.findMany({
        where: {
          organization_id,
          invoice_type: 'credit_note',
          related_invoice: { order_id, organization_id },
          OR: [
            { status: 'accepted' },
            ...(current.kind === 'note' ? [{ id: current.id }] : []),
          ],
        },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          total_amount: true,
          refund_id: true,
          refund_answers: { select: { refund_id: true, is_included: true } },
          return_resolution: { select: { id: true } },
          return_manual_notes: { select: { items: true } },
          related_invoice_id: true,
          accounting_status: true,
          invoice_taxes: {
            select: { tax_type: true, tax_amount: true, tax_rate: true },
          },
          invoice_items: {
            select: {
              ...BILLED_LINE_SELECT,
              source_invoice_item_id: true,
              total_amount: true,
              tax_amount: true,
              invoice_taxes: { select: { tax_type: true, tax_amount: true } },
            },
          },
        },
      }),
      db.refunds.findMany({
        where: { order_id, state: { notIn: ['failed', 'cancelled'] } },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          state: true,
          amount: true,
          subtotal_refund: true,
          tax_refund: true,
          shipping_refund: true,
          refund_method: true,
          order_effect: true,
          gateway_response: true,
          created_at: true,
          refund_items: {
            select: {
              quantity: true,
              route_returned_quantity: true,
              refund_amount: true,
              tax_amount: true,
              order_items: {
                select: {
                  ...SOLD_LINE_SELECT,
                  order_item_taxes: { select: { tax_type: true, tax_amount: true } },
                },
              },
            },
          },
          orders: {
            select: {
              shipping_cost: true,
              shipping_tax_amount: true,
              shipping_tax_type: true,
              order_items: {
                select: {
                  ...SOLD_LINE_SELECT,
                  order_item_taxes: { select: { tax_type: true, tax_amount: true } },
                },
              },
            },
          },
        },
      }),
      db.invoice_data_requests.findMany({
        where: { order_id, status: { in: ['processing', 'completed'] } },
        select: { status: true, invoice_id: true, new_invoice_id: true },
      }),
    ]);

    const cancelled =
      note_rows.length && (await this.isBookedAsCreditSale(order_id, organization_id, db))
        ? await this.creditSaleReductions(order_id, db)
        : { events: [], sold: [] };

    type SaleInvoice = (typeof sale_invoices)[number];
    /**
     * `null` = live. Replaced = its accepted notes cover its total and it was
     * billed again: through a data request, or with a later invoice of the same
     * account (`assertNotAlreadyInvoiced` frees the order for it). The later
     * one has to come after the notes: invoices that were live at the same
     * time, or of other split accounts, do not replace each other.
     */
    const replacementOf = (invoice: SaleInvoice): { at: Date | null } | null => {
      let credited = 0n;
      const closing = note_rows.find((note) => {
        if (note.related_invoice_id !== invoice.id) return false;
        credited += toCents(note.total_amount);
        return credited + 1n >= toCents(invoice.total_amount);
      });
      if (!closing) return null;
      const request = requests.find(
        (row) =>
          (row.invoice_id == null || row.invoice_id === invoice.id) &&
          (row.status === 'processing' || (row.new_invoice_id ?? 0) > invoice.id),
      );
      const next = sale_invoices.find((row) =>
        request
          ? row.id === request.new_invoice_id
          : row.id > closing.id &&
            row.status !== 'draft' &&
            (row.financial_account_id ?? null) === (invoice.financial_account_id ?? null),
      );
      return request || next ? { at: next?.created_at ?? null } : null;
    };
    const replaced = sale_invoices.flatMap((invoice) => {
      const replacement = replacementOf(invoice);
      return replacement ? [{ invoice, until: replacement.at }] : [];
    });
    const notesOfRefund = (refund_id: number) =>
      note_rows.filter(
        (note) =>
          note.refund_id === refund_id ||
          note.refund_answers?.some((row) => row.is_included && row.refund_id === refund_id),
      );
    const current_date =
      (current.kind === 'reduction'
        ? cancelled.events.find((event) => event.id === current.id)
        : refund_rows.find((row) => current.kind === 'refund' && row.id === current.id)
      )?.created_at ?? null;
    // The current document may belong to a replaced invoice: by its note, or
    // (its event arrived late) because the refund is older than the new one.
    const closed = replaced.find(({ invoice, until }) => {
      if (current.kind === 'note') {
        return note_rows.some(
          (note) => note.id === current.id && note.related_invoice_id === invoice.id,
        );
      }
      if (current.kind === 'return_order') return false;
      const linked = current.kind === 'refund' ? notesOfRefund(current.id) : [];
      if (linked.length) return linked.some((note) => note.related_invoice_id === invoice.id);
      return (
        !!until &&
        !!current_date &&
        !!invoice.created_at &&
        current_date >= invoice.created_at &&
        current_date < until
      );
    });
    const invoices = closed
      ? [closed.invoice]
      : sale_invoices.filter((row) => !replaced.some(({ invoice }) => invoice.id === row.id));

    const billed_from = invoices[0]?.created_at ?? null;
    const billed_until = closed?.until ?? null;
    // QUI-1397: a charge given back to the receivable returned no sale.
    const reopened = refund_rows.filter(
      (row) => readReturnedCharge(row.gateway_response)?.left_debt && row.id !== current.id,
    );
    const reopened_entries = reopened.length
      ? await this.documentEntries(
          organization_id,
          [{ source_type: 'refund.completed', ids: reopened.map((row) => row.id) }],
          db,
        )
      : [];
    const no_sale = new Set(
      reopened_entries
        .filter((entry) => entry.lines.some((line) => line.description === RETURNED_COLLECTION_LINE))
        .map((entry) => entry.source_id),
    );
    const repaid = await this.repaidReturns(
      {
        organization_id,
        order_id,
        reversals: reopened_entries.filter((entry) => !no_sale.has(entry.source_id)),
        invoice_ids: invoices.map((invoice) => invoice.id),
        current:
          current.kind === 'refund'
            ? refund_rows.find((row) => row.id === current.id)?.gateway_response
            : null,
      },
      db,
    );
    const covers = (date: Date | null | undefined) =>
      !date ||
      ((!billed_from || date >= billed_from) && (!billed_until || date < billed_until));
    const invoice_ids = new Set(invoices.map((invoice) => invoice.id));
    const isCurrent = (id: number) => current.kind === 'refund' && current.id === id;
    const billed_refunds = refund_rows.filter((row) => {
      if (isCurrent(row.id)) return true;
      if (no_sale.has(row.id)) return false;
      // Change given back on a delivery route: no sale value returns.
      if (row.refund_method === 'cash_on_route') return false;
      return (
        covers(row.created_at) ||
        notesOfRefund(row.id).some((note) => invoice_ids.has(note.related_invoice_id ?? 0))
      );
    });
    const linkable = new Set(billed_refunds.map((row) => row.id));
    const identity = lineIdentityResolver(
      [
        ...(refund_rows[0]?.orders?.order_items ?? []),
        ...cancelled.sold,
        ...refund_rows.flatMap((row) => row.refund_items.flatMap((item) => item.order_items ?? [])),
      ].filter((line, index, all) => all.findIndex((row) => row.id === line.id) === index),
      [...invoices, ...note_rows].flatMap((row) => row.invoice_items ?? []),
    );
    const refunds: OrderReturns['refunds'] = billed_refunds
      .filter((row) => isCurrent(row.id) || row.state === 'completed')
      .map((row) => {
        const value =
          toCents(row.subtotal_refund) +
          toCents(row.tax_refund) +
          toCents(row.shipping_refund);
        const charge = readReturnedCharge(row.gateway_response);
        const shipping_gross = toCents(row.shipping_refund);
        const shipping_cost = toCents(row.orders?.shipping_cost);
        const shipping = valueComponents(
          'shipping',
          shipping_gross,
          BigInt(
            proportionalShippingTaxCents(
              Number(shipping_cost),
              Number(toCents(row.orders?.shipping_tax_amount)),
              Number(shipping_gross),
            ),
          ),
          [{ tax_type: row.orders?.shipping_tax_type, tax_amount: 1 }],
        );
        const components = valueComponents(
          'base',
          toCents(row.subtotal_refund) + toCents(row.tax_refund),
          toCents(row.tax_refund),
          (row.orders?.order_items ?? []).flatMap((item) => item.order_item_taxes),
        );
        addComponents(components, shipping);
        const lines = [
          ...row.refund_items.map((item) => ({
            ...(item.order_items
              ? identity.ofRefundedItem(item.order_items)
              : { product_id: null, product_variant_id: null }),
            units: unitsOf(item.quantity),
            route_units: item.route_returned_quantity ?? undefined,
            cents: toCents(item.refund_amount),
            // Old rows do not say their tax: the note does.
            components:
              item.tax_amount == null
                ? undefined
                : valueComponents(
                    'base',
                    toCents(item.refund_amount),
                    toCents(item.tax_amount),
                    item.order_items?.order_item_taxes ?? [],
                  ),
          })),
          // Only shipping came back: that is known even without product lines.
          ...(row.refund_items.length || (shipping_gross > 0n && value === shipping_gross)
            ? [
                {
                  ...identity.refunded_shipping,
                  cents: shipping_gross,
                  components: shipping,
                },
              ]
            : []),
        ];
        // The goods say which split account billed them; shipping, only alone.
        const goods = lines.filter((line) => line.key !== SHIPPING_LINE.key);
        const told = (goods.length ? goods : lines).filter((line) => line.cents > 0n);
        const billed_in = invoices.find(
          (invoice) =>
            invoice.status !== 'draft' && identity.bills(invoice.invoice_items ?? [], told),
        )?.id;
        return {
          id: row.id,
          billed_in,
          components,
          ...(row.order_effect && !row.refund_items.length ? { is_money_only: true } : {}),
          cents: isCurrent(row.id)
            ? current.cents ?? 0n
            : // `amount` may also carry the tip, which is not sale value.
              value > 0n
              ? value
              : charge
                ? toCents(charge.amount) - toCents(charge.tip_amount)
                : toCents(row.amount),
          lines,
        };
      });
    if (current.kind === 'refund' && !refunds.some((doc) => doc.id === current.id)) {
      refunds.push({ id: current.id, cents: current.cents ?? 0n, lines: [] });
    }
    // Cancelled before the invoice: it was never billed, so no note takes it back.
    const reductions: OrderReturns['reductions'] = cancelled.events
      .filter((event) => covers(event.created_at))
      .map(({ id, reduction }) => ({
        id: reductionDocumentId(id),
        event_id: id,
        cents: reduction.total - reduction.tip,
        components: valueComponents(
          'base',
          reduction.base + reduction.tax,
          reduction.tax,
          (reduction.tax_breakdown ?? []) as TaxRow[],
        ),
        lines: cancelled.sold
          .filter((item) => reduction.order_item_ids.includes(item.id))
          .map((item) => {
            const tax = toCents(resolveOrderLineTaxTotal(item));
            const cents = toCents(item.total_price) + tax;
            return {
              ...identity.ofRefundedItem(item),
              // Only some units of a line that is still sold: nobody says how many.
              units: item.cancelled_at ? unitsOf(item.quantity) : undefined,
              cents,
              components: valueComponents('base', cents, tax, item.order_item_taxes),
            };
          }),
      }));
    return {
      invoices,
      repaid,
      reductions,
      sold: invoices
        .filter((invoice) => invoice.status !== 'draft')
        .flatMap((invoice) => invoice.invoice_items ?? [])
        .map((item) => ({
          ...identity.ofBilled(item),
          units: item.financial_source_line ? undefined : unitsOf(item.quantity),
          // Only the units count here; without value the line would be ignored.
          cents: 1n,
        })),
      covers: (date) => !replaced.length || covers(date),
      notes: note_rows.map((row) => {
        // QUI-1383: units of a route return a hand-made note carries, by line.
        const by_route = new Map<number, number>();
        for (const item of (row.return_manual_notes ?? []).flatMap((link) =>
          readManualItems(link.items),
        )) {
          const id = item.source_invoice_item_id;
          by_route.set(id, (by_route.get(id) ?? 0) + item.quantity);
        }
        return {
          id: row.id,
          cents: toCents(row.total_amount),
          refund_id:
            row.refund_id != null && linkable.has(row.refund_id) ? row.refund_id : null,
          refund_answers: new Map(
            (row.refund_answers ?? []).map((answer) => [answer.refund_id, answer.is_included]),
          ),
          is_route_return: !!row.return_resolution,
          lines: row.invoice_items.flatMap((item) => {
            const line = identity.ofBilled(item);
            const quantity = Number(item.quantity);
            const total = toCents(item.total_amount);
            const noteLine = (units: number, cents: bigint, is_part: boolean) => ({
              ...line,
              units: item.financial_source_line ? undefined : unitsOf(units),
              unit_cents:
                (is_part || row.return_resolution) && units > 0 ? Number(cents) / units : undefined,
              ...(is_part ? { by_route: true } : {}),
              cents,
              components: invoiceItemComponents(item, row.invoice_taxes, line),
            });
            const source_id = item.source_invoice_item_id;
            const pending = (source_id != null && by_route.get(source_id)) || 0;
            const units = Math.min(pending, quantity);
            if (!(units > 0)) return [noteLine(quantity, total, false)];
            by_route.set(source_id!, pending - units);
            const cents = BigInt(Math.round((Number(total) * units) / quantity));
            return [
              noteLine(units, cents, true),
              ...(quantity - units > 1e-6 ? [noteLine(quantity - units, total - cents, false)] : []),
            ];
          }),
          invoice_id: row.related_invoice_id,
          skipped: row.accounting_status === 'not_applicable',
        };
      }),
      // What was paid again is not returned any more.
      refunds: refunds.flatMap((doc) => {
        const again = repaid.refunds.get(doc.id)?.sale ?? 0n;
        if (again <= 0n) return [doc];
        const cents = doc.cents - again;
        return cents > RETURN_ROUNDING_CENTS ? [{ ...doc, cents }] : [];
      }),
    };
  }

  /** Products cancelled from a credit sale, and the lines of the order. */
  private async creditSaleReductions(order_id: number, db: ReturnReader) {
    const rows = await db.order_events.findMany({
      where: { order_id, event_type: CREDIT_DEBT_REDUCED_EVENT },
      orderBy: { id: 'asc' },
      select: { id: true, payload: true, created_at: true },
    });
    const events = rows.flatMap((row) => {
      const reduction = readCreditReduction(row.payload);
      return reduction ? [{ id: row.id, created_at: row.created_at, reduction }] : [];
    });
    const sold = events.length
      ? await db.order_items.findMany({
          where: { order_id },
          select: {
            ...SOLD_LINE_SELECT,
            cancelled_at: true,
            quantity: true,
            weight: true,
            price_unit_quantity: true,
            total_price: true,
            tax_amount_item: true,
            order_item_taxes: { select: { tax_type: true, tax_amount: true } },
          },
        })
      : [];
    return { events, sold };
  }

  /**
   * How much of each returned charge was paid again: what the charges booked over the
   * sale of the order (the rule of `saleReturnedBefore`), oldest refund first. A charge
   * that pays what was still owed since the beginning is not one of them. An invoice
   * issued with a pending balance booked that part itself, without the tip.
   */
  private async repaidReturns(
    params: {
      organization_id: number;
      order_id: number;
      /** `refund.completed` entries of the charges that left the order owing. */
      reversals: readonly DocumentEntry[];
      /** Live sale invoices of the order; none when the charges booked the whole sale. */
      invoice_ids?: number[];
      /** `gateway_response` of the refund being posted, if it is one. */
      current?: unknown;
    },
    db: ReturnReader,
  ): Promise<RepaidReturns> {
    const { organization_id, order_id, reversals, invoice_ids = [] } = params;
    const refunds: RepaidReturns['refunds'] = new Map();
    const charge = readReturnedCharge(params.current);
    if (!reversals.length && !charge?.left_debt) return { refunds, current: false };
    const [order, booked, invoice_entries] = await Promise.all([
      db.orders.findFirst({
        where: { id: order_id },
        select: { grand_total: true, tip_amount: true, refunds: COMPLETED_REFUNDS_NET_SELECT },
      }),
      this.bookedPosSale(organization_id, order_id, db),
      this.documentEntries(
        organization_id,
        [{ source_type: 'invoice.validated', ids: invoice_ids }],
        db,
      ),
    ]);
    if (!order) return { refunds, current: false };
    const invoiced = invoice_entries
      .flatMap((entry) => entry.lines)
      .reduce((sum, line) => sum + toCents(line.credit_amount), 0n);
    // With a part booked by the invoice, everything is compared without the tip.
    const without_tip = invoiced > 0n;
    let left =
      (without_tip ? booked.sale + invoiced : booked.gross) -
      (toCents(order.grand_total) - (without_tip ? toCents(order.tip_amount) : 0n)) -
      toCents(refundedOnCancelledLines(order.refunds).amount);
    for (const entry of [...reversals].sort((a, b) => (a.source_id ?? 0) - (b.source_id ?? 0))) {
      if (left <= RETURN_ROUNDING_CENTS) break;
      const sale = entry.lines.reduce((sum, line) => sum + (saleReversalLine(line)?.cents ?? 0n), 0n);
      const whole = entry.lines
        .filter((line) => line.description !== COVERED_BY_NOTE_LINE)
        .reduce((sum, line) => sum + toCents(line.debit_amount), 0n);
      if (entry.source_id == null || sale <= 0n || whole <= 0n) continue;
      const value = without_tip ? sale : whole;
      const again = left + RETURN_ROUNDING_CENTS >= value ? value : left;
      refunds.set(entry.source_id, {
        gross: (whole * again) / value,
        sale: (sale * again) / value,
      });
      left -= again;
    }
    const current = charge?.left_debt
      ? toCents(charge.amount) - (without_tip ? toCents(charge.tip_amount) : 0n)
      : 0n;
    return { refunds, current: current > 0n && left + RETURN_ROUNDING_CENTS >= current };
  }

  /** Sale the charges of an order booked themselves («Venta POS»); `gross` has the tip. */
  private async bookedPosSale(
    organization_id: number,
    order_id: number,
    db: ReturnReader,
  ): Promise<{ gross: bigint; sale: bigint }> {
    const payments = await db.payments.findMany({ where: { order_id }, select: { id: true } });
    const entries = await this.documentEntries(
      organization_id,
      [{ source_type: 'payment.received', ids: payments.map((row) => row.id) }],
      db,
    );
    const lines = entries
      .filter((entry) => AutoEntryService.recognizesSale(entry))
      .flatMap((entry) => entry.lines);
    const gross = lines
      .filter((line) => !SALE_LINE_ROLE.discounts.some((role) => line.description.startsWith(role)))
      .reduce((sum, line) => sum + toCents(line.debit_amount), 0n);
    const tip = lines
      .filter((line) => line.description.startsWith(SALE_LINE_ROLE.tip))
      .reduce((sum, line) => sum + toCents(line.credit_amount), 0n);
    return { gross, sale: gross - tip };
  }

  /** The entries without the part of the sale that was paid again. */
  private static withoutRepaid(
    entries: readonly SaleReversalEntry[],
    repaid: RepaidReturns,
  ): SaleReversalEntry[] {
    return entries.map((entry) => {
      const again =
        entry.source_type === 'refund.completed' && entry.source_id != null
          ? repaid.refunds.get(entry.source_id)?.sale ?? 0n
          : 0n;
      if (again <= 0n) return entry;
      const sale_cents = entry.sale_cents - again;
      const parts = [...entry.components];
      const scaled = proportional(sale_cents, parts.map(([, cents]) => cents));
      return {
        ...entry,
        sale_cents,
        components: new Map(parts.map(([key], index) => [key, scaled[index]])),
      };
    });
  }

  /**
   * QUI-1397 — credit note of a POS sale nobody was asked about, after refunds that
   * already reversed part of it: it cannot take back more sale than the books still
   * have. `null` = the note fits whole.
   */
  private async standingPosSaleLane(
    params: { organization_id: number; order_id: number; note_id: number; note_cents: bigint },
    repaid: RepaidReturns,
    db: ReturnReader,
  ): Promise<OwnSaleReversal | null> {
    const { organization_id, order_id, note_id, note_cents } = params;
    const [booked, documents, refunds, return_orders] = await Promise.all([
      this.bookedPosSale(organization_id, order_id, db),
      db.invoices.findMany({
        where: {
          organization_id,
          OR: [
            { order_id, invoice_type: { in: [...AutoEntryService.SALE_RECOGNITION_INVOICE_TYPES] } },
            { invoice_type: 'credit_note', related_invoice: { order_id, organization_id } },
          ],
          status: { notIn: ['cancelled', 'voided', 'rejected', 'draft'] },
        },
        select: {
          id: true,
          invoice_type: true,
          total_amount: true,
          tax_amount: true,
          invoice_taxes: { select: { tax_type: true, tax_amount: true } },
        },
      }),
      db.refunds.findMany({ where: { order_id }, select: { id: true } }),
      db.return_orders.findMany({
        where: { related_order_id: order_id, organization_id },
        select: { id: true },
      }),
    ]);
    const notes = documents.filter((row) => row.invoice_type === 'credit_note');
    const invoices = documents.filter((row) => row.invoice_type !== 'credit_note');
    const [entries, own_invoices] = await Promise.all([
      this.saleReversalEntries(
        organization_id,
        [
          {
            source_type: 'credit_note.accepted',
            ids: notes.map((row) => row.id).filter((id) => id !== note_id),
          },
          { source_type: 'refund.completed', ids: refunds.map((row) => row.id) },
          {
            source_type: AutoEntryService.RETURNED_MONEY_DISCOUNT_SOURCE,
            ids: refunds.map((row) => row.id),
          },
          {
            source_type: AutoEntryService.RETURN_ORDER_REFUND_SOURCE,
            ids: return_orders.map((row) => row.id),
          },
        ],
        db,
      ),
      // Another invoice of the order may have booked its own sale.
      this.documentEntries(
        organization_id,
        [{ source_type: 'invoice.validated', ids: invoices.map((row) => row.id) }],
        db,
      ),
    ]);
    // One still in the tray will find this note when it is posted.
    const reversals = AutoEntryService.withoutRepaid(
      entries.filter((entry) => entry.entry_id != null),
      repaid,
    );
    const paid_again = [...repaid.refunds.values()].reduce((sum, row) => sum + row.sale, 0n);
    const standing =
      booked.sale -
      paid_again +
      own_invoices
        .flatMap((entry) => entry.lines)
        .reduce((sum, line) => sum + toCents(line.credit_amount), 0n) -
      reversals.reduce((sum, entry) => sum + entry.sale_cents, 0n);
    if (standing <= RETURN_ROUNDING_CENTS || standing + RETURN_ROUNDING_CENTS >= note_cents) {
      return null;
    }

    const billed: ValueComponents = new Map();
    for (const invoice of invoices) {
      addComponents(
        billed,
        valueComponents(
          'base',
          toCents(invoice.total_amount),
          toCents(invoice.tax_amount),
          invoice.invoice_taxes,
        ),
      );
    }
    const shared: ValueComponents = new Map();
    for (const entry of reversals) addComponents(shared, entry.components);
    const left: ValueComponents = new Map(billed);
    for (const [key, cents] of shared) {
      addComponents(left, new Map([[key === 'shipping' ? 'base' : key, -cents]]));
    }
    // The invoices bill exactly what the charges booked: the note closes it at zero.
    const rest = [...left.values()].reduce((sum, cents) => sum + cents, 0n);
    const gap = rest > standing ? rest - standing : standing - rest;
    const closes = gap <= RETURN_ROUNDING_CENTS;
    return {
      posted_entry_id: null,
      value_cents: note_cents,
      own_cents: closes ? rest : standing,
      shared,
      left: closes ? left : billed,
      counterpart_code: null,
      covering_entry_ids: reversals
        .filter((entry) => entry.sale_cents > 0n)
        .map((entry) => entry.entry_id as number),
    };
  }

  /** {@link repaidReturns} of the refunds an order already has. */
  private async orderRepaidReturns(
    organization_id: number,
    order_id: number,
    db: ReturnReader,
  ): Promise<RepaidReturns> {
    const rows = (
      await db.refunds.findMany({
        where: { order_id, state: 'completed' },
        select: { id: true, gateway_response: true },
      })
    ).filter((row) => readReturnedCharge(row.gateway_response)?.left_debt);
    const entries = await this.documentEntries(
      organization_id,
      [{ source_type: 'refund.completed', ids: rows.map((row) => row.id) }],
      db,
    );
    return this.repaidReturns(
      {
        organization_id,
        order_id,
        reversals: entries.filter(
          (entry) => !entry.lines.some((line) => line.description === RETURNED_COLLECTION_LINE),
        ),
      },
      db,
    );
  }

  /**
   * Invoice a refund takes value from: the one of its note, else the one that
   * billed what came back (split accounts), else the first live one.
   */
  private static invoiceOfRefund(
    returns: OrderReturns,
    refund_id: number,
  ): number | null {
    return (
      returns.notes.find((note) => note.refund_id === refund_id)?.invoice_id ??
      returns.notes.find((note) => note.refund_answers?.get(refund_id))?.invoice_id ??
      returns.refunds.find((refund) => refund.id === refund_id)?.billed_in ??
      returns.invoices[0]?.id ??
      null
    );
  }

  /** Value taken back so far from one invoice, the current document included. */
  private async returnedOnInvoice(
    organization_id: number,
    invoice_id: number,
    current: CurrentReturn,
    transaction?: Prisma.TransactionClient,
    known_returns?: OrderReturns,
  ): Promise<{ cents: bigint; documents: number }> {
    const db: ReturnReader = transaction ?? this.prisma.withoutScope();
    const invoice = await db.invoices.findFirst({
      where: { id: invoice_id, organization_id },
      select: { order_id: true },
    });
    if (!invoice?.order_id) {
      // Without an order there are no refunds, only notes.
      const rows = await db.invoices.findMany({
        where: {
          organization_id,
          invoice_type: 'credit_note',
          related_invoice_id: invoice_id,
          OR: [{ status: 'accepted' }, { id: current.id }],
        },
        select: { total_amount: true },
      });
      return {
        cents: rows.reduce((sum, row) => sum + toCents(row.total_amount), 0n),
        documents: rows.length,
      };
    }
    const returns =
      known_returns ??
      (await this.orderReturns(organization_id, invoice.order_id, current, db));
    const invoice_notes = returns.notes.filter((note) => note.invoice_id === invoice_id);
    const refunds = returns.refunds.filter(
      (refund) => AutoEntryService.invoiceOfRefund(returns, refund.id) === invoice_id,
    );
    const notes = (await this.isBookedAsCreditSale(invoice.order_id, organization_id, db))
      ? separateReturns(invoice_notes, refunds, returns.sold)
      : invoice_notes;
    if (returns.invoices[0]?.id === invoice_id) {
      refunds.push(
        ...(await this.bookedReturnOrders(
          organization_id,
          invoice.order_id,
          current,
          db,
          returns.covers,
        )),
      );
    }
    return {
      cents: returnedUnionCents(notes, refunds),
      documents: notes.length + refunds.length,
    };
  }

  /**
   * Return orders keep no amount: their value is the one of their entry, plus
   * the current one. Negative ids: their id space is not the one of refunds.
   */
  private async bookedReturnOrders(
    organization_id: number,
    order_id: number,
    current: CurrentReturn,
    db: ReturnReader,
    covers: OrderReturns['covers'],
  ): Promise<ReturnDocument[]> {
    const isCurrent = (id: number) =>
      current.kind === 'return_order' && current.id === id;
    const rows = await db.return_orders.findMany({
      where: { related_order_id: order_id, organization_id },
      select: { id: true, created_at: true },
    });
    const ids = rows
      .filter((row) => !isCurrent(row.id) && covers(row.created_at))
      .map((row) => row.id);
    const entries = ids.length
      ? await db.accounting_entries.findMany({
          where: {
            organization_id,
            status: 'posted',
            source_type: {
              in: [
                AutoEntryService.RETURN_ORDER_REFUND_SOURCE,
                AutoEntryService.RETURN_ORDER_RECLASSIFICATION_SOURCE,
              ],
            },
            source_id: { in: ids },
          },
          select: { source_id: true, total_credit: true },
        })
      : [];
    return [
      ...entries.map((entry) => ({
        id: -(entry.source_id ?? 0),
        cents: toCents(entry.total_credit),
        lines: [],
      })),
      ...(current.kind === 'return_order'
        ? [{ id: -current.id, cents: current.cents ?? 0n, lines: [] }]
        : []),
    ];
  }

  /** Entries of the given documents, posted or waiting in the tray. */
  private async documentEntries(
    organization_id: number,
    sources: { source_type: string; ids: number[] }[],
    db: ReturnReader,
  ): Promise<DocumentEntry[]> {
    const OR = sources
      .filter((source) => source.ids.length)
      .map(({ source_type, ids }) => ({ source_type, source_id: { in: ids } }));
    if (!OR.length) return [];
    const [posted, pending] = await Promise.all([
      db.accounting_entries.findMany({
        where: { organization_id, status: 'posted', OR },
        select: {
          id: true,
          source_type: true,
          source_id: true,
          accounting_entity_id: true,
          description: true,
          accounting_entry_lines: {
            select: {
              description: true,
              debit_amount: true,
              credit_amount: true,
              account: { select: { code: true } },
              third_party_id: true,
              third_party_type: true,
              third_party_name: true,
              third_party_tax_id: true,
            },
          },
        },
        orderBy: { id: 'asc' },
      }),
      this.pendingEntries(organization_id, { OR }, db),
    ]);
    return [
      ...posted.map((entry) => ({
        entry_id: entry.id as number | null,
        source_type: entry.source_type ?? '',
        source_id: entry.source_id,
        accounting_entity_id: entry.accounting_entity_id,
        description: entry.description ?? '',
        lines: entry.accounting_entry_lines.map((line) => ({
          account_code: line.account?.code ?? '',
          description: line.description ?? '',
          debit_amount: Number(line.debit_amount ?? 0),
          credit_amount: Number(line.credit_amount ?? 0),
          ...(line.third_party_id != null
            ? {
                third_party: {
                  id: line.third_party_id,
                  type: line.third_party_type,
                  name: line.third_party_name ?? undefined,
                  tax_id: line.third_party_tax_id ?? undefined,
                } as AutoEntryThirdParty,
              }
            : {}),
        })),
      })),
      ...pending.map((entry) => ({ ...entry, entry_id: null })),
    ];
  }

  /** Sale value and components each of those entries takes back. */
  private async saleReversalEntries(
    organization_id: number,
    sources: { source_type: string; ids: number[] }[],
    db: ReturnReader,
  ): Promise<SaleReversalEntry[]> {
    const all = await this.documentEntries(organization_id, sources, db);
    return all.map((entry) => {
      const reclassified =
        entry.source_type === AutoEntryService.REFUND_RECLASSIFICATION_SOURCE ||
        entry.source_type === AutoEntryService.RETURN_ORDER_RECLASSIFICATION_SOURCE;
      const counterpart = entry.lines
        .filter((line) => line.credit_amount > 0)
        .sort((a, b) => b.credit_amount - a.credit_amount)[0];
      const components: ValueComponents = new Map();
      for (const line of reclassified ? [] : entry.lines) {
        const reversal = saleReversalLine(line);
        if (reversal)
          addComponents(components, new Map([[reversalComponent(reversal.label), reversal.cents]]));
      }
      return {
        entry_id: entry.entry_id,
        source_type: entry.source_type,
        source_id: entry.source_id,
        sale_cents: [...components.values()].reduce((sum, cents) => sum + cents, 0n),
        components,
        counterpart_code: counterpart?.account_code || null,
      };
    });
  }

  /**
   * QUI-1231 — single reversal lane of an invoice that booked its own revenue
   * (the POS lane, `not_applicable`, keeps its own rules). QUI-1280: also of an
   * invoice whose revenue `credit_sale.created` booked against the receivable.
   * The credit note and the refund of one return arrive in any order: each one
   * reverses the value returned so far minus what the ledger already reversed,
   * up to its own value. So does a product cancelled from a credit sale already
   * billed (`credit_sale.reduced`), whose note may come before or after. `null` = nothing shared with the other lane: post the
   * whole entry.
   */
  private async ownSaleReversal(params: {
    organization_id: number;
    order_id: number;
    current: CurrentReturn;
    transaction?: Prisma.TransactionClient;
    /** Returns of the order, when the caller already read them. */
    returns?: OrderReturns;
    /** Also the invoices of a POS sale (QUI-1370, see `answered`). */
    pos_sale?: boolean;
  }): Promise<OwnSaleReversal | null> {
    const { organization_id, order_id, current } = params;
    const db: ReturnReader = params.transaction ?? this.prisma.withoutScope();
    const credit_sale = await this.isBookedAsCreditSale(order_id, organization_id, db);
    const any_invoice = credit_sale || params.pos_sale === true;
    const has_notes = await db.invoices.findFirst({
      where: {
        organization_id,
        invoice_type: 'credit_note',
        related_invoice: {
          order_id,
          organization_id,
          ...(any_invoice ? {} : { accounting_status: { not: 'not_applicable' } }),
        },
      },
      select: { id: true },
    });
    if (!has_notes) return null;

    const returns =
      params.returns ?? (await this.orderReturns(organization_id, order_id, current, db));
    if (
      current.kind === 'reduction' &&
      !returns.reductions.some((row) => row.event_id === current.id)
    )
      return null;
    const invoices = returns.invoices.filter(
      (invoice) => any_invoice || invoice.accounting_status !== 'not_applicable',
    );
    const invoice_ids = new Set(invoices.map((invoice) => invoice.id));
    const undone = credit_sale
      ? await this.undoneNotesFor(order_id, organization_id, current, db)
      : [];
    const live_notes = returns.notes.filter(
      (note) =>
        note.invoice_id != null && invoice_ids.has(note.invoice_id) && !undone.includes(note.id),
    );
    const notes = credit_sale
      ? separateReturns(live_notes, [...returns.refunds, ...returns.reductions], returns.sold)
      : live_notes;
    const value_cents =
      current.kind === 'note'
        ? notes.find((note) => note.id === current.id)?.cents ?? 0n
        : current.cents ?? 0n;
    if (!notes.length || value_cents <= 0n) return null;

    const return_orders = await db.return_orders.findMany({
      where: { related_order_id: order_id, organization_id },
      select: { id: true },
    });
    const refund_ids = returns.refunds.map((refund) => refund.id);
    const return_ids = return_orders.map((row) => row.id);
    const entries = await this.saleReversalEntries(
      organization_id,
      [
        { source_type: 'credit_note.accepted', ids: notes.map((note) => note.id) },
        { source_type: 'refund.completed', ids: refund_ids },
        { source_type: AutoEntryService.RETURNED_MONEY_DISCOUNT_SOURCE, ids: refund_ids },
        {
          source_type: AutoEntryService.REFUND_RECLASSIFICATION_SOURCE,
          ids: refund_ids,
        },
        { source_type: AutoEntryService.RETURN_ORDER_REFUND_SOURCE, ids: return_ids },
        {
          source_type: AutoEntryService.RETURN_ORDER_RECLASSIFICATION_SOURCE,
          ids: return_ids,
        },
        {
          source_type: CREDIT_SALE_REDUCED_SOURCE,
          ids: returns.reductions.map((row) => row.event_id),
        },
      ],
      db,
    );
    const kindOf = (entry: SaleReversalEntry): CurrentReturn['kind'] =>
      entry.source_type === 'credit_note.accepted'
        ? 'note'
        : entry.source_type === CREDIT_SALE_REDUCED_SOURCE
          ? 'reduction'
          : entry.source_type.startsWith('return_order.')
            ? 'return_order'
            : 'refund';
    const isCurrent = (entry: SaleReversalEntry) =>
      kindOf(entry) === current.kind && entry.source_id === current.id;
    const posted = entries.find((entry) => isCurrent(entry) && entry.entry_id != null);
    if (posted) {
      // The whole note entry is deduplicated by `postAutoEntry`.
      if (current.kind === 'note') return null;
      return {
        posted_entry_id: posted.entry_id,
        value_cents,
        own_cents: 0n,
        shared: new Map(),
        left: new Map(),
        counterpart_code: null,
        covering_entry_ids: [],
      };
    }
    // Its sale is already booked again: it is reversed whole.
    if (current.kind === 'refund' && returns.repaid.current) return null;
    const others = AutoEntryService.withoutRepaid(
      entries.filter((entry) => !isCurrent(entry)),
      returns.repaid,
    );
    const booked = (kind: CurrentReturn['kind'], id: number) =>
      others.some((entry) => kindOf(entry) === kind && entry.source_id === id);

    // Only documents that already went through the ledger: one whose event has
    // not arrived (or whose flow is off) covers nothing yet.
    const processed_notes = notes.filter(
      (note) =>
        (current.kind === 'note' && note.id === current.id) ||
        note.skipped ||
        booked('note', note.id),
    );
    const processed_refunds: ReturnDocument[] = [
      ...returns.refunds.filter(
        (refund) =>
          (current.kind === 'refund' && refund.id === current.id) ||
          booked('refund', refund.id),
      ),
      ...(await this.bookedReturnOrders(
        organization_id,
        order_id,
        current,
        db,
        returns.covers,
      )),
      ...returns.reductions.filter((row) => booked('reduction', row.event_id)),
    ];
    // One a note already covered whole has no entry, but that note is spent on it.
    const other_notes = processed_notes.filter(
      (note) => current.kind !== 'note' || note.id !== current.id,
    );
    for (const row of returns.reductions) {
      if (booked('reduction', row.event_id)) continue;
      if (current.kind === 'reduction' && row.event_id === current.id) continue;
      const added =
        returnedUnionCents(other_notes, [...processed_refunds, row]) -
        returnedUnionCents(other_notes, processed_refunds);
      if (added <= RETURN_ROUNDING_CENTS) processed_refunds.push(row);
    }
    if (current.kind === 'reduction') {
      processed_refunds.push(
        ...returns.reductions.filter((row) => row.event_id === current.id),
      );
    }
    if (
      current.kind === 'note' ? !processed_refunds.length : !processed_notes.length
    )
      return null;

    // A refund may also take back what a POS invoice of the order billed.
    const billed_cents = returns.invoices
      .filter((invoice) => invoice.status !== 'draft')
      .reduce((sum, invoice) => sum + toCents(invoice.total_amount), 0n);
    const union = returnedUnionCents(processed_notes, processed_refunds);
    const returned = union < billed_cents ? union : billed_cents;
    const reversed = others.reduce((sum, entry) => sum + entry.sale_cents, 0n);
    let own_cents = returned - reversed;
    if (own_cents <= RETURN_ROUNDING_CENTS) own_cents = 0n;
    if (own_cents + RETURN_ROUNDING_CENTS >= value_cents) own_cents = value_cents;
    if (own_cents === value_cents) return null;

    const note_entries = others.filter((entry) => kindOf(entry) === 'note');
    const linked = notes.find(
      (note) =>
        current.kind === 'refund' &&
        (note.refund_id === current.id || note.refund_answers?.get(current.id)),
    );
    const counterpart_code =
      (
        note_entries.find((entry) => entry.source_id === linked?.id) ??
        note_entries[0]
      )?.counterpart_code ?? null;
    // Nothing to debit for the covered part: reverse the whole refund.
    // A cancelled product pays nothing out: it has no counterpart to look for.
    if (current.kind !== 'note' && current.kind !== 'reduction' && !counterpart_code) return null;

    // What the current document adds to the value both lanes share.
    const shared = sharedReturnValue(processed_notes, processed_refunds).components;
    const current_id =
      current.kind === 'return_order'
        ? -current.id
        : current.kind === 'reduction'
          ? reductionDocumentId(current.id)
          : current.id;
    const before = sharedReturnValue(
      processed_notes.filter((doc) => current.kind !== 'note' || doc.id !== current_id),
      processed_refunds.filter((doc) => current.kind === 'note' || doc.id !== current_id),
    ).components;
    for (const [key, cents] of before) addComponents(shared, new Map([[key, -cents]]));
    const left: ValueComponents = new Map();
    for (const invoice of returns.invoices) {
      if (invoice.status === 'draft') continue;
      addComponents(
        left,
        valueComponents(
          'base',
          toCents(invoice.total_amount),
          toCents(invoice.tax_amount),
          invoice.invoice_taxes,
        ),
      );
    }
    for (const entry of others) {
      for (const [key, cents] of entry.components) {
        addComponents(left, new Map([[key === 'shipping' ? 'base' : key, -cents]]));
      }
    }
    return {
      posted_entry_id: null,
      value_cents,
      own_cents,
      shared,
      left,
      counterpart_code,
      covering_entry_ids: others
        .filter((entry) => entry.sale_cents > 0n && entry.entry_id != null)
        .map((entry) => entry.entry_id as number),
    };
  }

  /**
   * QUI-1361 — a return made after a credit sale was reactivated reverses the
   * sale by itself: the note of the earlier cancellation does not cover it. One
   * made before (its event arrived late) is still covered.
   */
  private async undoneNotesFor(
    order_id: number,
    organization_id: number,
    current: CurrentReturn,
    db: ReturnReader,
  ): Promise<number[]> {
    const standing = await this.creditSaleStanding(order_id, organization_id);
    // Also after another cancellation, for a refund completed later.
    if (!standing?.since) return [];
    const where = { id: current.id };
    const select = { created_at: true } as const;
    const document =
      current.kind === 'note'
        ? await db.invoices.findFirst({ where, select })
        : current.kind === 'refund'
          ? await db.refunds.findFirst({ where, select })
          : current.kind === 'reduction'
            ? await db.order_events.findFirst({ where, select })
            : await db.return_orders.findFirst({ where, select });
    const last = document?.created_at
      ? await this.lastReactivation(order_id, document.created_at)
      : null;
    if (last) return this.notesUndoneByReactivation(order_id, organization_id, last);
    const reactivated_at = await this.reactivatedAt(order_id, standing.live.created_at);
    if (document?.created_at && document.created_at < reactivated_at) return [];
    return this.notesUndoneByReactivation(order_id, organization_id, reactivated_at);
  }

  /**
   * QUI-1311 — an order collected while it had a draft credits the receivable
   * (1305) and waits for the invoice. Once it has no active items that draft can
   * no longer be issued, so the sale is never recorded and reversing it here
   * would leave 1305 and the returns account (4175) open for good.
   *
   * Returns the lines that give that money back to the receivable: this refund's
   * part (`cents`) and, if earlier refunds of the order already reversed the
   * unrecorded sale, the lines that undo it. `null` = nothing like that: the
   * order still sells, its sale is in the ledger, or it was a credit sale.
   */
  private async unsoldCollection(
    params: {
      organization_id: number;
      order_id: number;
      refund_id: number;
      value_cents: bigint;
      returns?: OrderReturns;
    },
    db: ReturnReader,
  ): Promise<{ cents: bigint; lines: AutoEntryLine[] } | null> {
    const { organization_id, order_id, refund_id } = params;
    const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);
    const payments = await db.payments.findMany({ where: { order_id }, select: { id: true } });
    const collections = await this.documentEntries(
      organization_id,
      [{ source_type: 'payment.received', ids: payments.map((row) => row.id) }],
      db,
    );
    const collected = collections
      .filter((entry) => entry.description.startsWith(RECEIVABLE_COLLECTION_ENTRY))
      .flatMap((entry) => entry.lines)
      .filter(
        (line) =>
          line.credit_amount > 0 && line.description.startsWith(RECEIVABLE_COLLECTION_LINE),
      );
    if (!collected.length) return null;
    const order_lines = await db.order_items.findMany({
      where: { order_id },
      select: { cancelled_at: true, quantity: true, refunded_qty: true },
    });
    if (!order_lines.length || !order_lines.every(isLineClosed)) return null;
    if (await this.isBookedAsCreditSale(order_id, organization_id, db)) return null;

    // Only an accepted invoice books its sale; `not_applicable` = a payment did.
    const returns =
      params.returns ??
      (await this.orderReturns(organization_id, order_id, { kind: 'refund', id: refund_id }, db));
    const invoices = returns.invoices.filter(
      (invoice) =>
        invoice.status === 'accepted' && invoice.accounting_status !== 'not_applicable',
    );
    const invoice_entries = await this.documentEntries(
      organization_id,
      [{ source_type: 'invoice.validated', ids: invoices.map((invoice) => invoice.id) }],
      db,
    );
    const billed = sum(
      invoices.map((invoice) => {
        const entry = invoice_entries.find((row) => row.source_id === invoice.id);
        if (!entry) return toCents(invoice.total_amount);
        return sum(
          entry.lines
            .filter((line) => line.description === INVOICE_RECEIVABLE_LINE)
            .map((line) => toCents(line.debit_amount)),
        );
      }),
    );
    const refunds = await db.refunds.findMany({ where: { order_id }, select: { id: true } });
    const earlier = (
      await this.documentEntries(
        organization_id,
        [
          {
            source_type: 'refund.completed',
            ids: refunds.map((row) => row.id).filter((id) => id !== refund_id),
          },
        ],
        db,
      )
    ).flatMap((entry) => entry.lines);
    const open =
      sum(collected.map((line) => toCents(line.credit_amount))) -
      billed -
      sum(
        earlier
          .filter((line) =>
            [UNSOLD_COLLECTION_LINE, RETURNED_COLLECTION_LINE].includes(line.description),
          )
          .map((line) => toCents(line.debit_amount)),
      );
    const cents = open < params.value_cents ? open : params.value_cents;
    if (cents <= 0n) return null;

    const sold =
      billed +
      sum(
        collections
          .filter((entry) => AutoEntryService.recognizesSale(entry))
          .flatMap((entry) => entry.lines)
          .map((line) => {
            if (line.description.startsWith(SALE_LINE_ROLE.tip)) return 0n;
            return SALE_LINE_ROLE.discounts.some((role) => line.description.startsWith(role))
              ? -toCents(line.debit_amount)
              : toCents(line.credit_amount);
          }),
      );
    const reversed = new Map<string, { account_code: string; label: string; cents: bigint }>();
    for (const line of earlier) {
      const reversal = saleReversalLine(line);
      if (!reversal) continue;
      const key = `${line.account_code}|${reversal.label}`;
      reversed.set(key, {
        account_code: line.account_code,
        label: reversal.label,
        cents: (reversed.get(key)?.cents ?? 0n) + reversal.cents,
      });
    }
    const undoable = [...reversed.values()].filter((row) => row.cents > 0n);
    const excess = sum(undoable.map((row) => row.cents)) - sold;
    const rest = open - cents;
    const undo = excess < rest ? excess : rest;
    const undone = undo > 0n ? proportional(undo, undoable.map((row) => row.cents)) : [];

    const receivable = collected[collected.length - 1];
    return {
      cents,
      lines: [
        {
          account_code: receivable.account_code,
          description: UNSOLD_COLLECTION_LINE,
          debit_amount: Number(formatCents(cents + (undo > 0n ? undo : 0n))),
          credit_amount: 0,
          posted_account: true,
          ...(receivable.third_party ? { third_party: receivable.third_party } : {}),
        },
        ...undone.flatMap((value, index) =>
          value > 0n
            ? [
                {
                  account_code: undoable[index].account_code,
                  description: `${undoable[index].label}${UNSOLD_REVERSAL_SUFFIX}`,
                  debit_amount: 0,
                  credit_amount: Number(formatCents(value)),
                  posted_account: true as const,
                },
              ]
            : [],
        ),
      ],
    };
  }

  /** Leaves in the sale lines of a document only what it still has to reverse. */
  private static keepOwnPart(
    sale_lines: readonly AutoEntryLine[],
    lane: OwnSaleReversal,
  ): AutoEntryLine[] {
    const cents = splitOwnCents({
      own_cents: lane.own_cents,
      lines: sale_lines.map((line) => ({
        component: reversalComponent(line.description ?? ''),
        cents: toCents(line.debit_amount),
      })),
      shared: lane.shared,
      left: lane.left,
    });
    return sale_lines
      .map((line, index) => ({ ...line, debit_amount: Number(formatCents(cents[index])) }))
      .filter((line) => line.debit_amount > 0);
  }

  /**
   * r6 H2 — system auxiliary of a retefuente concept by its `applies_to`
   * (`RETEFUENTE_ACCOUNT_BY_APPLIES_TO`: honorarios 236515, servicios 236520,
   * arrendamientos 236530…). Read from the concept row, so every caller and
   * every replayed payload gets it. Null without a concept or `applies_to`.
   */
  private async retefuenteAppliesToCode(
    organization_id: number,
    concept_id: number | undefined,
  ): Promise<string | null> {
    return (
      (await this.retefuenteConcept(organization_id, concept_id))
        ?.system_code ?? null
    );
  }

  /**
   * r9 H2 — a withholding concept without accounting entity (legacy rows) is
   * shared by every chart of the organization.
   */
  private async conceptSharedByOrganization(
    organization_id: number,
    concept_id: number | undefined,
  ): Promise<boolean> {
    if (concept_id == null) return false;
    const concept = await this.prisma.withoutScope().withholding_concepts.findFirst({
      where: { id: concept_id, organization_id },
      select: { accounting_entity_id: true },
    });
    return !!concept && concept.accounting_entity_id == null;
  }

  /**
   * r7 H4 — the concept row as the engine needs it: the system auxiliary of
   * its `applies_to` and who gave its account (`account_origin`). Read from
   * the row, never from the payload, so replays use the current origin.
   */
  private async retefuenteConcept(
    organization_id: number,
    concept_id: number | undefined,
  ): Promise<{ system_code: string | null; account_origin: string } | null> {
    if (concept_id == null) return null;
    const concept = await this.prisma.withoutScope().withholding_concepts.findFirst({
      where: { id: concept_id, organization_id },
      select: { applies_to: true, account_origin: true },
    });
    if (!concept) return null;
    const applies_to = concept.applies_to as
      | keyof typeof RETEFUENTE_ACCOUNT_BY_APPLIES_TO
      | null
      | undefined;
    return {
      system_code:
        (applies_to && RETEFUENTE_ACCOUNT_BY_APPLIES_TO[applies_to]) || null,
      account_origin: concept.account_origin ?? 'user',
    };
  }

  /**
   * r3 H3 — post-time check for entity overrides (withholding concept,
   * variant/product/category revenue account): the code must be an active
   * auxiliary in the PUC of the entry's accounting entity, or a legacy row
   * without entity — exactly what `createAutoEntry` accepts. A code that only
   * exists in a sibling entity falls back to the mapping instead of sending
   * the whole entry to the failure queue. Without a resolvable entity it keeps
   * the organization-wide check. r7 H2: `rule` narrows the allowed PUC
   * branch (the withholding concept passes the rule of its type).
   */
  private async isPostableForEntry(
    organization_id: number,
    code: string,
    accounting_entity_id: number | null,
    rule: EntityAccountRule = ANY_POSTABLE_ACCOUNT_RULE,
  ): Promise<boolean> {
    if (!matchesEntityRule(code, rule)) return false;
    if (!accounting_entity_id) {
      return this.accountCodeExistsForOrg(organization_id, code, true);
    }
    const usable = await resolveEntityAccountCode(
      this.prisma.withoutScope(),
      organization_id,
      code,
      rule,
      accounting_entity_id,
    );
    return usable !== null;
  }

  /**
   * Returns true when a raw PUC leaf code exists in `chart_of_accounts` for the
   * organization (any of its accounting entities). Used to validate a
   * per-concept withholding `account_code` override before preferring it over
   * the mapping-key default.
   *
   * `require_accepts_entries` (default `false`) endurece la comprobación para
   * los overrides de CATÁLOGO nuevos (`products.account_code`,
   * `product_variants.account_code`): además de existir, la cuenta debe estar
   * activa y aceptar movimientos.
   *
   * POR QUÉ EL DEFAULT SIGUE EN `false`: desde la migración
   * `20270310085000_account_mapping_defaults_to_auxiliaries` todos los defaults
   * de mapeo son auxiliares, pero un mapeo personalizado antiguo puede seguir en
   * una agrupación sin hija postable (la pantalla de Mapeos lo marca en rojo) y
   * endurecer el posteo global dejaría ese flujo sin asiento. Los overrides de
   * ENTIDAD (producto, variante, concepto de retención, categorías) sí exigen
   * auxiliar activa y, si no lo es, caen al mapeo.
   */
  private async accountCodeExistsForOrg(
    organization_id: number,
    code: string,
    require_accepts_entries = false,
  ): Promise<boolean> {
    const account = await this.prisma.chart_of_accounts.findFirst({
      where: {
        organization_id,
        code,
        ...(require_accepts_entries && {
          is_active: true,
          accepts_entries: true,
        }),
      },
      select: { id: true },
    });
    return !!account;
  }

  /**
   * Valida que un `account_code` escrito a mano sobre un producto o una
   * variante sea CONTABILIZABLE en la organización, y lanza con un mensaje
   * accionable en español cuando no lo es.
   *
   * Pensado para el camino de ESCRITURA (guardar un producto), no para el de
   * posteo: el objetivo es que el error salga cuando el humano teclea la cuenta
   * y todavía puede corregirla, en vez de dejarlo pasar y descubrirlo semanas
   * después con un asiento roto o mal clasificado.
   *
   * Distingue los tres fallos porque exigen acciones distintas:
   *   · la cuenta no existe            → hay que crearla en el PUC
   *   · existe pero está INACTIVA      → hay que activarla
   *   · existe pero es de AGRUPACIÓN   → hay que bajar a una subcuenta hija
   *
   * `code` vacío/`null` ⇒ no hay nada que validar (limpiar el override es
   * legítimo: devuelve el producto al ingreso por defecto).
   *
   * QUIÉN LO LLAMA (antes: NADIE — la validación existía y no se ejecutaba):
   *   · `ProductsService.create()` / `.update()`     ← producto + sus variantes
   *   · `ProductVariantService.createVariant()` / `.updateVariant()`
   *
   * Los dos últimos NO validan cuando reciben una `tx`: en ese caso quien abrió
   * la transacción es `ProductsService`, que ya validó el lote entero ANTES de
   * abrirla. Repetir la lectura dentro de la transacción sería una consulta por
   * variante contra el pool ya comprometido.
   *
   * Valida TODOS los códigos de un guardado (producto + sus variantes) con
   * UNA sola query sobre `chart_of_accounts`.
   *
   * Existe por rendimiento, no por estética. Un producto con 50 variantes que
   * declaran su propia subcuenta haría 50 lecturas idénticas si se validara
   * código a código, dentro del camino caliente de guardar un producto. El
   * `Set` deduplica antes de consultar, así que 50 variantes con la misma
   * subcuenta cuestan exactamente una fila leída.
   *
   * `null` / `undefined` / cadena vacía se descartan en silencio: limpiar el
   * override es legítimo y devuelve el producto al ingreso por defecto.
   *
   * El ORDEN del reporte es el de entrada, para que el mensaje señale siempre el
   * primer código que el usuario escribió mal y no uno arbitrario del `Set`.
   *
   * r5 H2 — `already_stored`: códigos que el registro editado (producto o sus
   * variantes) ya tiene guardados. No se vuelven a juzgar: el formulario
   * reenvía siempre `account_code`, y un producto con una cuenta anterior a
   * esta regla (p. ej. fuera de 41/42) debe poder editarse en precio o stock.
   * Solo se exige la regla a quien escribe un código nuevo.
   *
   * QUI-1235 — `store_id`: tienda del producto. El código se juzga solo en el
   * plan de la entidad contable donde se registrarán sus ventas (más las filas
   * heredadas sin entidad), igual que `postAutoEntry`; nunca en el plan de una
   * entidad hermana de la misma organización.
   */
  async validateProductAccountCodes(
    organization_id: number,
    codes: ReadonlyArray<string | null | undefined>,
    opts: {
      already_stored?: ReadonlyArray<string | null | undefined>;
      store_id?: number | null;
    } = {},
  ): Promise<void> {
    const wanted: string[] = [];
    const seen = new Set<string>(
      (opts.already_stored ?? [])
        .map((c) => (c ?? '').trim())
        .filter((c) => c !== ''),
    );
    for (const raw of codes) {
      const trimmed = (raw ?? '').trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      wanted.push(trimmed);
    }
    if (wanted.length === 0) return;

    // Read-only lookup: saving a product never creates the accounting entity.
    const accounting_entity_id =
      await this.fiscal_scope_service.findFiscalAccountingEntityId({
        organization_id,
        store_id: opts.store_id,
      });
    const rows = await this.prisma.chart_of_accounts.findMany({
      where: {
        organization_id,
        code: { in: wanted },
        OR: [
          ...(accounting_entity_id != null ? [{ accounting_entity_id }] : []),
          { accounting_entity_id: null },
        ],
      },
      select: {
        code: true,
        name: true,
        is_active: true,
        accepts_entries: true,
        accounting_entity_id: true,
      },
    });
    // L5: the same code may exist in the entity's plan and as a legacy row
    // without entity (`null`); the entity's row is the one that posts, so it
    // always wins in the lookup, whatever order the rows come in.
    const by_code = new Map<
      string,
      {
        code: string;
        name: string;
        is_active: boolean;
        accepts_entries: boolean;
        accounting_entity_id: number | null;
      }
    >();
    for (const row of rows) {
      const current = by_code.get(row.code);
      if (current && current.accounting_entity_id !== null) continue;
      if (current && row.accounting_entity_id === null) continue;
      by_code.set(row.code, row);
    }

    for (const code of wanted) {
      const account = by_code.get(code);

      if (!account) {
        throw new VendixHttpException(
          ErrorCodes.PROD_ACCOUNT_CODE_NOT_FOUND_001,
          `La cuenta contable '${code}' no existe en el plan de cuentas (PUC) de esta organización. ` +
            `Créala en Contabilidad → Plan de Cuentas, elige una cuenta existente, o deja el campo vacío ` +
            `para que el producto use la cuenta de ingreso por defecto.`,
          { account_code: code, reason: 'not_found' },
        );
      }

      if (!account.is_active) {
        throw new VendixHttpException(
          ErrorCodes.PROD_ACCOUNT_CODE_INACTIVE_001,
          `La cuenta contable '${code}' (${account.name}) está inactiva y no puede recibir movimientos. ` +
            `Actívala en Contabilidad → Plan de Cuentas, o elige otra cuenta.`,
          { account_code: code, account_name: account.name, reason: 'inactive' },
        );
      }

      if (!account.accepts_entries) {
        throw new VendixHttpException(
          ErrorCodes.PROD_ACCOUNT_CODE_NOT_POSTABLE_001,
          `La cuenta contable '${code}' (${account.name}) es una cuenta de agrupación y no admite movimientos: ` +
            `un asiento no se puede registrar sobre ella. Elige en Contabilidad → Plan de Cuentas una de sus ` +
            `subcuentas (tienen 6 dígitos o más, por ejemplo '${code}05').`,
          {
            account_code: code,
            account_name: account.name,
            reason: 'not_postable',
          },
        );
      }

      // S9 / D6: the override replaces the revenue line, so it must be a
      // revenue account like the product category's (41/42, without 4175).
      if (!matchesEntityRule(code, PRODUCT_CATEGORY_ACCOUNT_RULE)) {
        throw new VendixHttpException(
          ErrorCodes.PROD_ACCOUNT_CODE_TYPE_001,
          `La cuenta contable '${code}' (${account.name}) no es una cuenta de ingreso: ` +
            `la venta del producto se registraría en ella. Elige una subcuenta de ingresos ` +
            `(41 o 42, sin 4175 devoluciones) o deja el campo vacío para usar el ingreso por defecto.`,
          { account_code: code, account_name: account.name, reason: 'not_revenue' },
        );
      }
    }
  }

  /**
   * Reparte a céntimos exactos `total_cents` entre `weights`, por el método del
   * RESTO MAYOR (Hamilton): cada peso recibe su parte entera y los céntimos que
   * sobran se entregan de a uno a los pesos con mayor parte fraccionaria.
   *
   * Garantía dura: `suma(resultado) === total_cents`, SIEMPRE. Es lo que evita
   * que agrupar y redondear por cuenta descuadre el asiento contra el total de
   * la factura (y que `postAutoEntry` lo rechace, con razón).
   *
   * El desempate por índice ascendente hace el reparto DETERMINISTA: el mismo
   * asiento reprocesado dos veces produce exactamente las mismas cifras.
   */
  private static allocateByLargestRemainder(
    total_cents: number,
    weights: number[],
  ): number[] {
    const sum = weights.reduce((a, b) => a + b, 0);
    if (sum <= 0) return weights.map(() => 0);

    const exact = weights.map((w) => (total_cents * w) / sum);
    const out = exact.map((e) => Math.floor(e));
    let left = total_cents - out.reduce((a, b) => a + b, 0);

    const by_remainder = exact
      .map((e, i) => ({ i, frac: e - Math.floor(e) }))
      .sort((a, b) => b.frac - a.frac || a.i - b.i);

    for (let k = 0; k < by_remainder.length && left > 0; k++, left--) {
      out[by_remainder[k].i] += 1;
    }
    return out;
  }

  /**
   * ASIENTO MIXTO — construye UNA línea de asiento por cuenta de ingreso
   * resuelta, en vez de acreditar una sola cuenta para toda la factura.
   *
   * Hoy el asiento de venta acredita `invoice.validated.revenue` (4135) y punto.
   * Un PUC real separa líneas de negocio en subcuentas distintas, así que este
   * método agrupa las líneas de la factura por la cuenta que cada una resuelve y
   * emite una línea de asiento por grupo. Las líneas con subcuenta propia
   * conviven con las que caen al ingreso por defecto: de ahí el asiento mixto.
   *
   * ORDEN DE RESOLUCIÓN POR LÍNEA (el primero no nulo GANA):
   *   1. `invoice_items.account_code`      ← SNAPSHOT al momento de facturar
   *   2. `product_variants.account_code`   ← catálogo vivo, unidad vendida
   *   3. `products.account_code`           ← catálogo vivo, producto padre
   *   4. `categories.account_code`         ← primera categoría del producto
   *                                          (menor id) que declare cuenta (C6)
   *   5. mapping `invoice.validated.revenue` (por defecto 413505)
   *
   * El snapshot manda sobre el catálogo A PROPÓSITO: que el producto se remapee
   * mañana NO debe reescribir un asiento ya contabilizado. El asiento tiene que
   * poder reconstruirse desde el documento, no desde el catálogo vivo.
   *
   * "El primero CONTABILIZABLE gana": si un eslabón declara una cuenta que no
   * sirve (inexistente, inactiva, de agrupación o fuera de 41/42 sin 4175), se
   * deja un aviso (`DETECTED_ENTITY_ACCOUNT_FALLBACK`, por documento) y se
   * prueba el SIGUIENTE eslabón (`splitRevenueByDeclaredAccount`); solo si
   * ninguno sirve la línea cae al mapeo, con ese mismo aviso. Nunca cae
   * callada. La devolución NO usa esta cascada: debita
   * `refund.completed.revenue` (417505) con su base neta de impuesto.
   *
   * ═══ CÓMO SE RESUELVE EL REDONDEO (lo que impide descuadrar el asiento) ═══
   * El ancla es `revenue_total`: el MISMO escalar que la implementación legacy
   * acreditaba en una sola línea. Nunca se recalcula sumando las líneas de la
   * factura — sumar céntimos línea a línea diverge del total del documento.
   *
   *   · Cada grupo con cuenta PROPIA toma su base exacta (suma de sus líneas,
   *     neta de impuesto), en céntimos enteros.
   *   · El grupo POR DEFECTO toma el RESTO: `revenue_total − Σ(overrides)`.
   *     No se calcula, se despeja. Así el cuadre es exacto por construcción y
   *     cualquier deriva (redondeo, flete, descuentos de cabecera que no bajan a
   *     las líneas) queda absorbida por la cuenta de ingreso genérica, que es
   *     justo donde un contador espera encontrarla.
   *   · Si los overrides reclaman MÁS que `revenue_total` (p.ej. alguien puso un
   *     snapshot en la línea de flete, que se acredita aparte en 414505), no se
   *     inventa ingreso: se reparte `revenue_total` entre TODOS los grupos por
   *     resto mayor. Sigue cuadrando al céntimo.
   *
   * Toda la aritmética va en CÉNTIMOS ENTEROS, no en float: `0.1 + 0.2 !== 0.3`
   * y el guard de balance de `postAutoEntry` tolera 0.001, no más.
   *
   * ═══ CERO REGRESIÓN ═══
   * Sin líneas, sin overrides, o con todos los overrides apuntando a la cuenta
   * por defecto, devuelve UNA sola línea por `revenue_total` — byte por byte lo
   * que emitía la implementación anterior.
   */
  private async resolveInvoiceRevenueLines(params: {
    organization_id: number;
    store_id?: number;
    invoice_id: number;
    /** Ingreso a repartir (subtotal − flete). Es el ANCLA del cuadre. */
    revenue_total: number;
    default_mapping_key: string;
    label: string;
    /** `invoice_id` is a platform transmission id: no `invoice_items` to split. */
    platform_transmission?: boolean;
  }): Promise<(AutoEntryLine | null)[]> {
    const { organization_id, invoice_id, platform_transmission } = params;
    return this.splitRevenueByDeclaredAccount({
      ...params,
      side: 'credit',
      source_ref: `Invoice #${invoice_id}`,
      source_id: platform_transmission ? null : invoice_id,
      load_items: platform_transmission
        ? async () => []
        : async () => {
            // Se lee SIN scope y con el predicado de tenant explícito: corre
            // dentro de un listener, donde el ALS de tienda puede estar vacío.
            const items = await this.prisma
              .withoutScope()
              .invoice_items.findMany({
                where: { invoice_id, invoice: { organization_id } },
                select: {
                  id: true,
                  total_amount: true,
                  tax_amount: true,
                  account_code: true,
                  product: {
                    select: {
                      account_code: true,
                      product_categories: {
                        select: {
                          categories: { select: { account_code: true, state: true } },
                        },
                        orderBy: { category_id: 'asc' },
                      },
                    },
                  },
                  product_variant: { select: { account_code: true } },
                },
                orderBy: { id: 'asc' },
              });
            // Base de ingreso de la línea = total NETO de impuesto.
            // `invoicing.service` construye `total_amount = (cantidad *
            // precio − descuento) + tax`, así que restar `tax_amount` devuelve
            // la base gravable con precio con o sin impuesto incluido.
            return items.map((item) => ({
              base: Number(item.total_amount ?? 0) - Number(item.tax_amount ?? 0),
              declared: revenueAccountCandidates({
                line: item.account_code,
                variant: item.product_variant?.account_code,
                product: item.product?.account_code,
                product_categories: item.product?.product_categories,
              }),
            }));
          },
    });
  }

  /**
   * C6 (r2 H4) — the same revenue cascade for the flows that recognize revenue
   * without an invoice (POS direct sale, credit sale, layaway). A refund is a
   * sales return and debits its own returns key (4175), like the credit note.
   * Per line:
   *   variant > product > first product category with account > mapping.
   * There is no line snapshot here (only invoices have one), so the live
   * catalog is read. Same anchor and rounding rules as the invoice. A level
   * whose account is not postable leaves a notice and the next level is
   * tried; if none is usable the line goes to the mapping (with that notice).
   * If reading the items fails twice, all the revenue goes to the mapping AND a
   * `DETECTED_ENTITY_ACCOUNT_FALLBACK` notice carries the document id (r13 H5).
   */
  private async resolveSaleRevenueLines(params: {
    organization_id: number;
    store_id?: number;
    source:
      | { kind: 'order'; order_id?: number | null }
      | { kind: 'layaway'; plan_id: number };
    revenue_total: number;
    default_mapping_key: string;
    label: string;
    side?: 'credit' | 'debit';
  }): Promise<(AutoEntryLine | null)[]> {
    const { organization_id, source } = params;
    const product_select = {
      select: {
        account_code: true,
        product_categories: {
          select: { categories: { select: { account_code: true, state: true } } },
          orderBy: { category_id: 'asc' as const },
        },
      },
    };
    const cascade = (item: {
      products?: {
        account_code: string | null;
        product_categories?: Array<{
          categories: { account_code: string | null; state?: string | null } | null;
        }>;
      } | null;
      product_variants?: { account_code: string | null } | null;
    }) =>
      revenueAccountCandidates({
        variant: item.product_variants?.account_code,
        product: item.products?.account_code,
        product_categories: item.products?.product_categories,
      });

    const load_items = async (): Promise<
      Array<{ base: number; declared: string[] }>
    > => {
      const db = this.prisma.withoutScope();
      if (source.kind === 'order') {
        if (!source.order_id) return [];
        const items = await db.order_items.findMany({
          where: {
            order_id: source.order_id,
            // Lines cancelled (e.g. from the kitchen) are not sold revenue.
            cancelled_at: null,
            orders: { stores: { organization_id } },
          },
          select: {
            // Gross base before discount: these flows debit the discount
            // apart (4175), so the anchor is the gross subtotal too.
            total_price: true,
            products: product_select,
            product_variants: { select: { account_code: true } },
          },
          orderBy: { id: 'asc' },
        });
        return items.map((i) => ({
          base: Number(i.total_price ?? 0),
          declared: cascade(i),
        }));
      }
      const items = await db.layaway_items.findMany({
        where: {
          layaway_plan_id: source.plan_id,
          layaway_plan: { stores: { organization_id } },
        },
        select: {
          subtotal: true,
          products: product_select,
          product_variants: { select: { account_code: true } },
        },
        orderBy: { id: 'asc' },
      });
      return items.map((i) => ({
        base: Number(i.subtotal ?? 0),
        declared: cascade(i),
      }));
    };

    const source_document_id =
      source.kind === 'order' ? (source.order_id ?? null) : source.plan_id;
    const ref =
      source.kind === 'order'
        ? `Order #${source.order_id ?? '-'}`
        : `Layaway #${source.plan_id}`;
    const attempt = () =>
      this.splitRevenueByDeclaredAccount({
        ...params,
        side: params.side ?? 'credit',
        source_ref: ref,
        source_id: source_document_id,
        // r5 H1 — POS legs and split bills anchor on a share of the order.
        proportional_to_anchor: source.kind === 'order',
        load_items,
      });
    // The lines are computed BEFORE `createAutoEntry`, so a throw here has no
    // event payload to retry from: the listeners only log it (or, for
    // `payment.received`, break the payment). The entry must still post, but
    // never silently on the default key (r13 H5): one retry for a transient
    // read error, then a merchant-visible notice with the document id.
    try {
      return await attempt();
    } catch (first_err) {
      this.logger.warn(
        `${ref}: la cascada de ingreso falló (${(first_err as Error).message}); se reintenta una vez`,
      );
      try {
        return await attempt();
      } catch (err) {
        this.logger.warn(
          `${ref}: no se pudo aplicar la cascada de ingreso; se usa el mapeo ` +
            `'${params.default_mapping_key}': ${(err as Error).message}`,
        );
        if (source_document_id != null) {
          await this.entry_failure_service.recordSkip({
            organization_id,
            store_id: params.store_id ?? null,
            source_type: fitNoticeType(params.default_mapping_key, '.fallback'),
            source_id: source_document_id,
            cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
            detail:
              `no se pudieron leer las líneas de ${ref} para repartir el ingreso por la cuenta de ` +
              `variante, producto o categoría (${(err as Error).message}); todo el ingreso se registró ` +
              `en la cuenta por defecto del mapeo ${params.default_mapping_key}. Revisa el asiento y ` +
              `reclasifica el ingreso a las cuentas de sus productos si corresponde.`,
          });
        }
        return this.splitRevenueByDeclaredAccount({
          ...params,
          side: params.side ?? 'credit',
          source_ref: ref,
          load_items: async () => [],
        });
      }
    }
  }

  /**
   * Core of the revenue cascade (see {@link resolveInvoiceRevenueLines}):
   * groups the lines by their declared account and splits `revenue_total`
   * among them; the default mapping takes the remainder.
   */
  private async splitRevenueByDeclaredAccount(params: {
    organization_id: number;
    store_id?: number;
    revenue_total: number;
    default_mapping_key: string;
    label: string;
    side: 'credit' | 'debit';
    source_ref: string;
    /**
     * `declared` = account codes of the line, most specific first
     * (`revenueAccountCandidates`); the first usable one governs the line.
     */
    load_items: () => Promise<Array<{ base: number; declared: string[] }>>;
    /**
     * r5 H2 — business document of the entry. When a declared account is not
     * usable, a notice is left in the accounting failures tray under
     * `<default_mapping_key>.fallback` / this id, as expenses and fixed assets do.
     */
    source_id?: number | null;
    /**
     * r5 H1 — the anchor is only a SHARE of the document (one leg of a
     * multi-method POS payment, one part of a split table bill), while the
     * items are the whole order. Then every group, the default included,
     * takes `revenue_total` in proportion to its base, so the legs add up to
     * the same split as a single payment. Off for the invoice, whose anchor is
     * the whole document and whose drift (freight, header discounts) belongs
     * to the default account.
     */
    proportional_to_anchor?: boolean;
  }): Promise<(AutoEntryLine | null)[]> {
    const {
      organization_id,
      store_id,
      revenue_total,
      default_mapping_key,
      label,
      side,
      source_ref,
      source_id,
      proportional_to_anchor,
    } = params;
    const amounts = (value: number) =>
      side === 'credit'
        ? { debit_amount: 0, credit_amount: value }
        : { debit_amount: value, credit_amount: 0 };

    const default_mapping = await this.account_mapping_service.resolveForPosting(
      organization_id,
      default_mapping_key,
      store_id,
    );
    const default_account = default_mapping?.account_code ?? null;
    // S4 — the default bucket is a mapping line: validated in postAutoEntry.
    const default_meta = default_mapping
      ? { mapping: { key: default_mapping_key, origin: default_mapping.origin } }
      : {};

    // Línea única por el total — el comportamiento histórico exacto, incluida
    // la línea en cero (que NO se filtra: `postAutoEntry` sólo descarta nulls, y
    // cuenta para el mínimo de 2 líneas).
    const legacy_single_line = (): (AutoEntryLine | null)[] => [
      default_account
        ? {
            account_code: default_account,
            description: label,
            ...amounts(revenue_total),
            ...default_meta,
          }
        : null,
    ];

    if (!default_account || !(revenue_total > 0)) {
      return legacy_single_line();
    }

    const items = await params.load_items();

    if (items.length === 0) return legacy_single_line();

    // Una consulta por código distinto, no por línea: una factura de 50 líneas
    // del mismo producto valida su cuenta UNA vez.
    const postable_cache = new Map<string, boolean>();
    let entity_id: number | null | undefined;
    const isPostable = async (code: string): Promise<boolean> => {
      const cached = postable_cache.get(code);
      if (cached !== undefined) return cached;
      if (entity_id === undefined) {
        entity_id = await this.entryAccountingEntityId(organization_id, store_id);
      }
      // r2 H4: the same rule as when the product, variant or category is
      // saved (D6: 41/42 without 4175). A code saved before that rule (1105,
      // 2805, 4175…) falls back to the mapping with the notice below.
      const ok = await this.isPostableForEntry(
        organization_id,
        code,
        entity_id,
        PRODUCT_CATEGORY_ACCOUNT_RULE,
      );
      postable_cache.set(code, ok);
      if (!ok) {
        this.logger.warn(
          `${source_ref}: cuenta de ingreso '${code}' inexistente, inactiva, de agrupación o fuera de 41/42 ` +
            `en la organización #${organization_id}; esas líneas se acreditan en la cuenta por ` +
            `defecto '${default_account}'. Corrige la cuenta del producto/variante en el PUC.`,
        );
        if (source_id != null) {
          // Best-effort (never throws) and deduplicated per document by
          // `recordSkip`: every leg of the same sale leaves a single notice.
          await this.entry_failure_service.recordSkip({
            organization_id,
            store_id: store_id ?? null,
            source_type: fitNoticeType(default_mapping_key, '.fallback'),
            source_id,
            cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
            detail:
              `la cuenta de ingreso ${code} (variante, producto o categoría) no es una auxiliar ` +
              `de ingresos activa (41 o 42, sin 4175 devoluciones) en el plan de cuentas de esta ` +
              `contabilidad; el ingreso de ${source_ref} ` +
              `se registró en la cuenta por defecto del mapeo ${default_mapping_key}`,
          });
        }
      }
      return ok;
    };

    const toCents = (n: number) => Math.round(Number(n || 0) * 100);

    const override_base_cents = new Map<string, number>();
    let has_default_bucket = false;
    let default_base_cents = 0;

    for (const item of items) {
      const base_cents = toCents(item.base);
      // The first usable level wins; a level skipped as unusable leaves its
      // notice (`isPostable`) and the next level is tried before the mapping.
      let trimmed = '';
      for (const candidate of item.declared) {
        if (await isPostable(candidate)) {
          trimmed = candidate;
          break;
        }
      }

      // r2 H4: a declared code is the merchant's choice even when it equals
      // the mapping default: it stays its own bucket (posted as declared, not
      // re-judged by the system meaning of the default line).
      if (!trimmed) {
        has_default_bucket = true;
        default_base_cents += base_cents;
        continue;
      }

      override_base_cents.set(
        trimmed,
        (override_base_cents.get(trimmed) ?? 0) + base_cents,
      );
    }

    // Ninguna línea declaró cuenta propia contabilizable ⇒ legacy exacto.
    if (override_base_cents.size === 0) return legacy_single_line();

    const revenue_cents = toCents(revenue_total);
    // Orden estable por código de cuenta: el mismo asiento reprocesado produce
    // las líneas en el mismo orden.
    const override_codes = [...override_base_cents.keys()].sort();
    const override_cents = override_codes.map(
      (c) => override_base_cents.get(c) ?? 0,
    );
    const override_total = override_cents.reduce((a, b) => a + b, 0);

    const makeLine = (code: string, cents: number, is_default: boolean): AutoEntryLine => ({
      account_code: code,
      description: is_default ? label : `${label} (${code})`,
      ...amounts(cents / 100),
      ...(is_default ? default_meta : {}),
    });

    // r5 H1 — ancla parcial (un tramo del pago): cada grupo, el default
    // incluido, toma su parte del ancla en proporción a su base. Con una sola
    // forma de pago Σ bases = ancla y el resultado es el del camino normal.
    if (proportional_to_anchor) {
      const default_weight = Math.max(0, default_base_cents);
      const override_weights = override_cents.map((c) => Math.max(0, c));
      const items_total =
        default_weight + override_weights.reduce((a, b) => a + b, 0);
      if (items_total > 0 && items_total !== revenue_cents) {
        const allocated = AutoEntryService.allocateByLargestRemainder(
          revenue_cents,
          [default_weight, ...override_weights],
        );
        const lines = [default_account, ...override_codes]
          .map((code, i) => makeLine(code, allocated[i], i === 0))
          .filter((l) => l.credit_amount + l.debit_amount !== 0);
        return lines.length > 0 ? lines : legacy_single_line();
      }
    }

    // Caso patológico: los overrides reclaman más ingreso del que la factura
    // reconoce (una línea de flete con snapshot, bases de línea que no suman el
    // subtotal, un override negativo). NO se inventa ingreso: se reparte el
    // ancla entre todos los grupos por resto mayor.
    if (override_total <= 0 || override_total > revenue_cents) {
      this.logger.warn(
        `${source_ref}: las cuentas de ingreso propias suman ${override_total / 100} ` +
          `y el ingreso reconocido es ${revenue_total}; se reparte proporcionalmente para no ` +
          `inventar ingreso. Revisa las cuentas de las líneas.`,
      );
      const codes = has_default_bucket
        ? [default_account, ...override_codes]
        : override_codes;
      // Pesos SIEMPRE clampeados a ≥ 0: una base negativa (línea con descuento
      // mayor que el precio) produciría una acreditación negativa, que no es una
      // línea de asiento válida.
      const weights = (
        has_default_bucket
          ? [revenue_cents - override_total, ...override_cents]
          : override_cents
      ).map((c) => Math.max(0, c));
      const allocated = AutoEntryService.allocateByLargestRemainder(
        revenue_cents,
        weights,
      );
      const lines = codes
        .map((code, i) => makeLine(code, allocated[i], has_default_bucket && i === 0))
        .filter((l) => l.credit_amount + l.debit_amount !== 0);
      // Todo el peso en cero (factura 100% descontada, p.ej.): cae al legacy.
      return lines.length > 0 ? lines : legacy_single_line();
    }

    // Camino normal: cada override toma su base exacta y el DEFAULT despeja el
    // resto. Σ === revenue_cents por construcción.
    const remainder_cents = revenue_cents - override_total;
    const lines: AutoEntryLine[] = [];

    if (remainder_cents > 0) {
      lines.push(makeLine(default_account, remainder_cents, true));
    }
    override_codes.forEach((code, i) => {
      lines.push(makeLine(code, override_cents[i], false));
    });

    return lines;
  }

  /**
   * Create an automatic journal entry from event data.
   * Validates accounts exist, finds the appropriate fiscal period,
   * creates a balanced entry and auto-posts it.
   */
  /**
   * Deriva la fecha del asiento como la MEDIANOCHE del día calendario vigente
   * en la zona horaria de la tienda, expresada como instante UTC.
   *
   * Motivo: los handlers generaban `entry_date` con `new Date()` (instante UTC
   * del momento de proceso). En Colombia (UTC-5) un asiento creado entre las
   * 19:00–23:59 locales caía al DÍA siguiente en UTC — y en el borde de fin de
   * mes, al MES/período siguiente. Al anclar en la medianoche local convertida
   * a UTC, `ensureMonthlyFiscalPeriod` (que lee `getUTC*`) resuelve el mes
   * calendario correcto para la tienda.
   *
   * Fallback `America/Bogota` cuando no hay `store_id` (asiento a nivel de
   * organización) o la tienda no tiene `timezone` configurada. Ante una zona
   * inválida, `Intl` lanza y caemos a UTC — nunca dejamos de fechar el asiento.
   */
  private static readonly DEFAULT_TIMEZONE = 'America/Bogota';

  private async resolveStoreTimezone(store_id?: number): Promise<string> {
    if (!store_id) return AutoEntryService.DEFAULT_TIMEZONE;
    if (this.store_tz_cache.has(store_id)) {
      return (
        this.store_tz_cache.get(store_id) ?? AutoEntryService.DEFAULT_TIMEZONE
      );
    }
    const store = await this.prisma.withoutScope().stores.findUnique({
      where: { id: store_id },
      select: { timezone: true },
    });
    const tz = store?.timezone ?? null;
    this.store_tz_cache.set(store_id, tz);
    return tz ?? AutoEntryService.DEFAULT_TIMEZONE;
  }

  private async resolveEntryDate(
    store_id?: number,
    /** Instante a convertir al día local de la tienda (por defecto, ahora). */
    now: Date = new Date(),
  ): Promise<Date> {
    const timezone = await this.resolveStoreTimezone(store_id);
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(now);
      const get = (type: string) =>
        Number(parts.find((p) => p.type === type)?.value);
      const year = get('year');
      const month = get('month'); // 1-based
      const day = get('day');
      if (!year || !month || !day) return now;
      return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
    } catch {
      // Zona horaria inválida: no dejamos el asiento sin fecha.
      return now;
    }
  }

  /** QUI-1419: día del asiento para un instante (`paid_at`), en hora de la tienda. */
  private async instantEntryDate(
    instant: Date | null | undefined,
    store_id?: number,
  ): Promise<Date | undefined> {
    return instant ? this.resolveEntryDate(store_id, instant) : undefined;
  }

  /**
   * Garantiza (crea si falta) el período fiscal MENSUAL abierto que contiene
   * `date` para la entidad contable dada.
   *
   * C1 (Parte C, r1 H2): delega en el ÚNICO creador de meses
   * (`ensureFiscalMonthPeriodInTx`, el mismo de
   * `FiscalPeriodLifecycleService.ensureMonthPeriod`), que toma el bloqueo
   * del año, reutiliza por cobertura, es tolerante a carreras y rechaza crear
   * un mes dentro de un año con cierre anual. Se llama a la función (no al
   * servicio) para no añadir un proveedor al constructor ni tocar módulos.
   *
   * Un año cerrado se traduce a `FISCAL_PERIOD_CLOSED` (decisión
   * conservadora): es el código que `AccountingEntryFailureService` ya trata
   * como NO reintentable, igual que un mes cerrado; el asiento queda
   * registrado como fallo y no se reintenta en bucle sobre un año
   * irreversible (C. Comercio art. 57).
   *
   * `fiscal_periods` no tiene `store_id`: se escribe sin scope de tienda
   * (org/entidad van explícitos), en su propia transacción corta.
   */
  private async ensureMonthlyFiscalPeriod(
    organization_id: number,
    accounting_entity_id: number,
    date: Date,
  ): Promise<FiscalMonthPeriod> {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const name = `${year}-${String(month).padStart(2, '0')}`;
    let period: FiscalMonthPeriod;
    try {
      period = await this.prisma
        .withoutScope()
        .$transaction((tx) =>
          ensureFiscalMonthPeriodInTx(tx as Prisma.TransactionClient, {
            organization_id,
            accounting_entity_id,
            year,
            month,
          }),
        );
    } catch (error) {
      if (
        error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.FISCAL_PERIOD_YEAR_LOCKED.code
      ) {
        this.logger.error(
          `Cannot post auto-entry: year ${year} of entity #${accounting_entity_id} ` +
            `is closed; fiscal period '${name}' will not be created`,
        );
        throw new VendixHttpException(
          ErrorCodes.FISCAL_PERIOD_CLOSED,
          `Year ${year} is closed (FISCAL_PERIOD_YEAR_LOCKED); fiscal period '${name}' ` +
            `cannot be opened for organization #${organization_id} entity #${accounting_entity_id}.`,
        );
      }
      // Mismo contrato que antes: un Error plano (reintentable) cuyo mensaje
      // nombra el período, para que el fallo quede registrado y legible.
      const detail = (error as Error).message;
      this.logger.error(
        `Failed to auto-create fiscal period '${name}' for organization ` +
          `#${organization_id}: ${detail}`,
      );
      throw new Error(`Cannot post auto-entry: fiscal period '${name}' ${detail}`);
    }
    if (period.status !== 'open') {
      // Ya existe un período que cubre el mes y no está abierto: postear en
      // él rompería el cierre.
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_CLOSED,
        `Fiscal period (id ${period.id}) covering ${name} is ${period.status}; ` +
          `auto-entry cannot be posted.`,
      );
    }
    return period;
  }

  /**
   * Punto de entrada de todos los handlers `on*()`. Envuelve `postAutoEntry`
   * para NO perder el asiento en silencio: si el posteo lanza (mapping/cuenta
   * faltante, período cerrado, error de BD), se persiste el fallo + se encola
   * un reintento automático, y luego se re-lanza el error original para
   * preservar el logging del AccountingEventsListener. El reintento reejecuta
   * `postAutoEntry` directamente (ver AccountingEntryRetryProcessor) para no
   * volver a registrar el mismo fallo.
   */
  async createAutoEntry(event_data: AutoEntryEventData, transaction?: Prisma.TransactionClient) {
    // Manual refund delivery owns failure recording and acknowledgement in its
    // locked transaction. Other event paths retain their existing behavior.
    if (transaction) return this.postAutoEntry(event_data, transaction);
    try {
      return await this.postAutoEntry(event_data);
    } catch (error) {
      await this.entry_failure_service.recordFailure(
        event_data,
        error as Error,
      );
      if (error instanceof Error) this.errors_in_tray.add(error);
      throw error;
    }
  }

  async postAutoEntry(
    event_data: AutoEntryEventData,
    transaction?: Prisma.TransactionClient,
    financialPrepared = false,
  ): Promise<Awaited<ReturnType<AutoEntryService['postInBook']>>> {
    const previous_book = await this.previousBook(event_data);
    if (!previous_book) {
      return this.postInBook(event_data, transaction, financialPrepared);
    }
    const { entity_id, store_id } = previous_book;
    // Las cuentas elegidas para ese libro: son las que hay que saldar.
    const lines = await Promise.all(
      event_data.lines.map(async (line) => {
        if (!line?.mapping) return line;
        const own = await this.account_mapping_service.resolveForPreviousBook(
          event_data.organization_id,
          line.mapping.key,
          store_id,
        );
        return own
          ? {
              ...line,
              account_code: own.account_code,
              mapping: { ...line.mapping, origin: own.origin },
            }
          : line;
      }),
    );
    const post = () =>
      this.postInBook({ ...event_data, lines }, transaction, financialPrepared);
    // El cliente con scope solo ve el libro vigente: sin esto no encontraría ni
    // el plan de cuentas ni los periodos del anterior.
    const context = RequestContextService.getContext();
    return context
      ? RequestContextService.runIsolated(
          {
            ...context,
            store_id: store_id ?? context.store_id,
            previous_book_entity_id: entity_id,
          },
          post,
        )
      : post();
  }

  /**
   * QUI-1451 — el libro que dejó de ser el vigente al cambiar de modo fiscal, si es
   * a donde va este asiento: el de la tienda tras pasar a la organización, o el de
   * la organización (`store_id: null`) tras volver a «cada tienda con su NIT».
   * `null`: el libro vigente, como siempre.
   */
  private async previousBook(
    event_data: AutoEntryEventData,
  ): Promise<{ entity_id: number; store_id: number | null } | null> {
    const { accounting_entity_id, organization_id } = event_data;
    if (!accounting_entity_id) return null;
    const entity = await this.prisma.withoutScope().accounting_entities.findFirst({
      where: { id: accounting_entity_id, organization_id },
      select: { id: true, scope: true, store_id: true },
    });
    const of_store = entity?.scope === 'STORE' && entity.store_id != null;
    const of_organization = entity?.scope === 'ORGANIZATION' && entity.store_id == null;
    if (!entity || (!of_store && !of_organization)) return null;
    const scope = await this.fiscal_scope_service.getFiscalScope(organization_id);
    return scope === (of_store ? 'ORGANIZATION' : 'STORE')
      ? { entity_id: entity.id, store_id: entity.store_id }
      : null;
  }

  private async postInBook(
    event_data: AutoEntryEventData,
    transaction?: Prisma.TransactionClient,
    financialPrepared = false,
  ) {
    // QUI-1092: plan without automatic accounting → the business operation
    // completes without its automatic entry. Manual entries never pass here,
    // and the accounting module stays visible. No failure row on purpose: it
    // is a plan decision, not a defect to retry (and it would flood the
    // failures screen with one row per sale).
    if (!(await this.autoAccountingAllowed(event_data))) {
      this.logger.log(
        `Auto-entry SKIPPED (plan auto_accounting off) for ${event_data.source_type}#${
          event_data.source_id ?? '?'
        } org=${event_data.organization_id} store=${event_data.store_id ?? 'n/a'}`,
      );
      return null;
    }
    if (event_data.financial_account_id && !financialPrepared) {
      // Retry jobs re-enter here with the ORIGINAL event, not stale journal
      // lines calculated before a concurrent invoice/payment was posted.
      return this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(471206, ${event_data.financial_account_id}::integer)`;
        return this.postFinancialAccountEntry(event_data, tx);
      }, { timeout: 30000 });
    }
    const db = transaction ?? this.prisma;
    const {
      source_type,
      source_id,
      organization_id,
      store_id,
      accounting_entity_id,
      description,
      lines,
      user_id,
    } = event_data;

    // Fecha del asiento: la del evento si viene explícita (p.ej. depreciación
    // con `period_date`, o flujos SaaS), o la medianoche del día vigente en la
    // zona horaria de la tienda. Nunca `new Date()` UTC crudo (ver
    // resolveEntryDate) para no descuadrar día/mes en husos negativos.
    const entry_date =
      event_data.entry_date ?? (await this.resolveEntryDate(store_id));

    // Default ESTRICTO: no materializar entidades/asientos contables si el área
    // `accounting` no está activa para la organización. Red de seguridad para
    // orígenes que no pasen por AccountingEventsListener (que ya gatea antes).
    const accounting_enabled = await this.fiscal_gate.isAreaEnabled(
      organization_id,
      store_id ?? null,
      'accounting',
    );
    if (!accounting_enabled) {
      // C.9 — camino 3 de 4. Devolver `null` aquí era indistinguible de un
      // asiento creado: el listener imprimía «Auto-entry created» igual. La
      // fila es la única evidencia que sobrevive al `docker rm` del despliegue.
      await this.entry_failure_service.recordSkip({
        organization_id,
        store_id,
        source_type,
        source_id,
        cause: 'SKIPPED_AREA_INACTIVE',
        detail:
          `El área fiscal 'accounting' está inactiva para la organización #${organization_id}` +
          `${store_id ? ` (tienda #${store_id})` : ''}. La operación se completó sin asiento.`,
        event_payload: event_data,
      });
      return null;
    }

    const accounting_entity = accounting_entity_id
      ? await (transaction ?? this.prisma.withoutScope()).accounting_entities.findFirst({
          where: {
            id: accounting_entity_id,
            organization_id,
            is_active: true,
          },
        })
      : await this.fiscal_scope_service.resolveAccountingEntityForFiscal({
          organization_id,
          store_id,
        });

    if (!accounting_entity) {
      throw new Error(
        `Unable to resolve accounting entity for organization #${organization_id}`,
      );
    }

    if (
      store_id &&
      accounting_entity.scope === 'STORE' &&
      accounting_entity.store_id !== store_id
    ) {
      throw new Error(
        `Accounting entity #${accounting_entity.id} does not belong to store #${store_id}`,
      );
    }

    // Filter out null lines (from unconfigured mappings)
    const valid_lines = lines.filter(Boolean) as AutoEntryLine[];

    // Need at least 2 lines for a valid entry (debit + credit)
    if (valid_lines.length < 2) {
      // C.9 — camino 4 de 4, y el más peligroso: NO es una decisión de
      // configuración sino un defecto. Falta la clave de mapeo o la cuenta PUC
      // a la que apunta, y el asiento se descartaba entero sin dejar rastro.
      await this.entry_failure_service.recordSkip({
        organization_id,
        store_id,
        source_type,
        source_id,
        cause: 'SKIPPED_MISSING_MAPPING',
        detail:
          `Solo ${valid_lines.length} de ${lines.length} líneas resolvieron su cuenta PUC ` +
          `(se necesitan al menos 2). Falta la clave de mapeo contable o la cuenta a la que apunta. ` +
          `Asiento omitido: ${description}`,
        event_payload: event_data,
      });
      return null;
    }

    // Validate lines balance
    const total_debit = valid_lines.reduce(
      (sum, l) => sum + Number(l.debit_amount),
      0,
    );
    const total_credit = valid_lines.reduce(
      (sum, l) => sum + Number(l.credit_amount),
      0,
    );

    if (Math.abs(total_debit - total_credit) > 0.001) {
      this.logger.error(
        `Auto-entry balance error for ${source_type}#${source_id}: ` +
          `debit=${total_debit}, credit=${total_credit}`,
      );
      throw new Error(
        `Auto-entry lines do not balance: debit=${total_debit}, credit=${total_credit}`,
      );
    }

    // C2: Guard de período cerrado NO-reintenable.
    // Si el `entry_date` cae dentro de un período CERRADO (ya liquidado por
    // el contador), el asiento NO debe postearse ni encolarse para reintento:
    // postear retroactivamente sobre un mes cerrado rompe el cierre contable
    // (declaraciones, exógena, informes ya emitidos). Lanzamos
    // `VendixHttpException` (no `BadRequestException`) con código
    // `FISCAL_PERIOD_CLOSED` para que `AccountingEntryFailureService`
    // detecte el código en el mensaje y omita el enqueue del reintento.
    const closed_period = await db.fiscal_periods.findFirst({
      where: {
        organization_id,
        OR: [
          { accounting_entity_id: accounting_entity.id },
          { accounting_entity_id: null },
        ],
        status: 'closed',
        start_date: { lte: entry_date },
        end_date: { gte: entry_date },
      },
      orderBy: { accounting_entity_id: 'desc' },
      select: { id: true, name: true, start_date: true, end_date: true },
    });
    if (closed_period) {
      this.logger.error(
        `Cannot post auto-entry for ${source_type}#${source_id}: ` +
          `fiscal period '${closed_period.name}' covering ${entry_date.toISOString()} is closed`,
      );
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_CLOSED,
        `Fiscal period '${closed_period.name}' (id ${closed_period.id}) covering ` +
          `${entry_date.toISOString()} is closed; auto-entry ${source_type}#${source_id} rejected. ` +
          `Open a corrective period or reverse the original business transaction.`,
      );
    }

    // C1 (r4 H3): a closed annual close is irreversible (art. 57 C. Comercio)
    // whatever period row would receive the entry. The lookup above also
    // matches legacy periods with `accounting_entity_id = NULL`, which the
    // lifecycle can never close, so the year of the date is checked against
    // the entity itself (same helper as `isRangeLocked`).
    const locked_year = await findLockedYear(
      transaction ?? this.prisma.withoutScope(),
      accounting_entity.id,
      yearsOfRange(entry_date, entry_date),
    );
    if (locked_year !== null) {
      this.logger.error(
        `Cannot post auto-entry for ${source_type}#${source_id}: ` +
          `year ${locked_year} of entity #${accounting_entity.id} is closed`,
      );
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_CLOSED,
        `Year ${locked_year} is closed (FISCAL_PERIOD_YEAR_LOCKED); auto-entry ` +
          `${source_type}#${source_id} rejected for entity #${accounting_entity.id}. ` +
          `Open a corrective period or reverse the original business transaction.`,
      );
    }

    // Find the open fiscal period for the entry date
    let fiscal_period: { id: number } | null = await db.fiscal_periods.findFirst({
      where: {
        organization_id,
        OR: [
          { accounting_entity_id: accounting_entity.id },
          { accounting_entity_id: null },
        ],
        status: 'open',
        start_date: { lte: entry_date },
        end_date: { gte: entry_date },
      },
      orderBy: { accounting_entity_id: 'desc' },
    });

    // Auto-apertura del período mensual que contiene `entry_date` cuando no
    // existe uno abierto. Cierra el gap de INTEGRIDAD por el que, al rotar el
    // mes sin período creado, `createAutoEntry` lanzaba y el try/catch del
    // AccountingEventsListener tragaba el fallo → el asiento se perdía en
    // silencio (venta/cierre/nómina exitosos pero SIN contabilizar).
    if (!fiscal_period) {
      fiscal_period = await this.ensureMonthlyFiscalPeriod(
        organization_id,
        accounting_entity.id,
        entry_date,
      );
    }

    // Resolve account codes to IDs (with the parent name: short PUC
    // subaccount names such as «Nacionales» only mean something under it).
    const loadAccounts = async (codes: string[]) =>
      toPlanAccountMap(
        await db.chart_of_accounts.findMany({
          where: {
            organization_id,
            OR: [
              { accounting_entity_id: accounting_entity.id },
              { accounting_entity_id: null },
            ],
            code: { in: codes },
          },
          select: PLAN_ACCOUNT_SELECT,
          orderBy: { accounting_entity_id: 'desc' },
        }),
        accounting_entity.id,
      );
    const account_map: Map<string, PlanAccount> = await loadAccounts(
      valid_lines.map((l) => l.account_code),
    );

    // D3/S4 + P1 = B — single resolver decision on every mapping line (and the
    // structural check on every other line): a system code that does not mean
    // the concept in this plan uses the plan's single equivalent; otherwise,
    // and for any account that cannot take movements (grouping, inactive) or a
    // mapping code missing from the plan, the line goes to the suspense
    // account «Partidas por Clasificar» and a notice says which flow, which
    // key, why, and how to reclassify. Never posted silently to a foreign or
    // grouping account; the entry always posts.
    const account_notices: Parameters<
      AccountingEntryFailureService['recordSkip']
    >[0][] = [];
    const suspense_groups = new Map<
      string,
      {
        concept: string;
        reason_text: string;
        suspense: { code: string; name: string };
        debit: number;
        credit: number;
        descriptions: string[];
      }
    >();
    for (let i = 0; i < valid_lines.length; i++) {
      const line = valid_lines[i];
      const account = account_map.get(line.account_code) ?? null;
      let reason_text: string | null = null;
      if (line.unresolved) {
        reason_text = line.unresolved.reason_text;
      } else if (line.mapping) {
        const quick = decideMappingAccount({
          mapping_key: line.mapping.key,
          code: line.account_code,
          origin: line.mapping.origin,
          account,
        });
        if (quick.status === 'ok') continue;
        const decision =
          line.mapping.origin === 'system'
            ? await this.account_mapping_service.decideInPlan(
                organization_id,
                accounting_entity.id,
                line.mapping.key,
                line.account_code,
                'system',
              )
            : quick;
        if (decision.status === 'ok') continue;
        if (decision.status === 'equivalent' && decision.account) {
          account_map.set(decision.account.code, decision.account);
          valid_lines[i] = { ...line, account_code: decision.account.code };
          // One informative row per key and accounting entity (r8 H11: the
          // equivalent depends on the entity's plan): deduplicated.
          account_notices.push({
            organization_id,
            store_id,
            source_type: fitNoticeType(line.mapping.key, '.equivalent'),
            source_id: accounting_entity.id,
            cause: 'DETECTED_DEFAULT_EQUIVALENT',
            detail:
              `«${mappingConceptLabel(line.mapping.key)}» (clave ${line.mapping.key}): ` +
              `${decision.reason_text}. Se usa ${decision.account.code} «${decision.account.name}», ` +
              `la cuenta equivalente de tu plan. Puedes confirmarla o cambiarla en Mapeos.`,
          });
          continue;
        }
        reason_text = decision.reason_text ?? 'la cuenta configurada no es válida';
      } else if (account && !line.posted_account) {
        const reason = structuralMismatch(account);
        if (!reason) continue;
        if (reason === 'not_postable' && line.legacy_account) continue;
        reason_text = meaningMismatchText(reason, line.account_code, account);
      } else {
        // Reversal of a posted line (same account, as is), or a missing
        // non-mapping account (the error path below).
        continue;
      }

      const suspense = await this.account_mapping_service.ensureSuspenseAccount(
        db,
        organization_id,
        accounting_entity.id,
      );
      const concept = line.unresolved
        ? `la clave ${line.unresolved.key}`
        : line.mapping
        ? `«${mappingConceptLabel(line.mapping.key)}» (clave ${line.mapping.key})`
        : `la línea «${line.description ?? line.account_code}»`;
      if (!suspense) {
        const detail =
          `Asiento ${source_type} #${source_id ?? '?'} · ${concept}: ${reason_text}. ` +
          `No se pudo crear la cuenta transitoria «Partidas por Clasificar» en este plan ` +
          `(no tiene la clase 2 Pasivo como agrupación); elige la subcuenta correcta en Mapeos y reintenta.`;
        this.logger.error(detail);
        throw new Error(detail);
      }
      account_map.set(suspense.code, suspense);
      valid_lines[i] = { ...line, account_code: suspense.code };
      // r8 H11: several lines of one key in the same entry (one per product,
      // per tax rate…) share one notice row (same source_type/source_id):
      // their amounts are summed so the notice says the whole amount to move.
      const notice_type = suspenseNoticeType(
        source_type,
        line.unresolved?.key ?? line.mapping?.key ?? source_type,
      );
      const group = suspense_groups.get(notice_type) ?? {
        concept,
        reason_text,
        suspense,
        debit: 0,
        credit: 0,
        descriptions: [] as string[],
      };
      group.debit += Number(line.debit_amount) || 0;
      group.credit += Number(line.credit_amount) || 0;
      const label = line.description ?? '';
      if (!group.descriptions.includes(label)) group.descriptions.push(label);
      suspense_groups.set(notice_type, group);
    }
    for (const [notice_type, g] of suspense_groups) {
      const net = Math.abs(g.debit - g.credit);
      const side = g.debit >= g.credit ? 'débito' : 'crédito';
      account_notices.push({
        organization_id,
        store_id,
        source_type: notice_type,
        source_id,
        cause: 'DETECTED_ACCOUNT_SUSPENSE',
        detail:
          `Asiento ${source_type} #${source_id ?? '?'} · ${g.concept}: ${g.reason_text}. ` +
          `Los ${net.toFixed(2)} (${side}) de «${g.descriptions.join('», «')}» se registraron en ` +
          `${g.suspense.code} «${g.suspense.name}». Para reclasificar: elige la subcuenta correcta ` +
          `en Contabilidad → Configuración → Mapeos (los siguientes asientos ya la usarán) y ` +
          `traslada este saldo con un asiento manual de ${g.suspense.code} a esa cuenta.`,
      });
    }

    // Validate all account codes exist
    for (const code of valid_lines.map((l) => l.account_code)) {
      if (!account_map.has(code)) {
        this.logger.error(
          `Account code '${code}' not found for auto-entry ${source_type}#${source_id}`,
        );
        throw new Error(
          `Account code '${code}' not found in chart of accounts`,
        );
      }
    }

    // Map entry type from source_type
    const entry_type_map: Record<string, string> = {
      'invoice.validated': 'auto_invoice',
      'credit_note.accepted': 'auto_return',
      'support_document.accepted': 'auto_purchase',
      'payment.received': 'auto_payment',
      [BOOKED_SALE_CORRECTED]: 'auto_payment',
      'platform_invoice.payment_received': 'auto_payment',
      'platform_invoice.payment_refunded': 'auto_payment',
      'financial_account.payment_revenue': 'auto_payment',
      'financial_account.payment_receivable': 'auto_payment',
      'expense.approved': 'auto_expense',
      'expense.paid': 'auto_expense',
      'payroll.approved': 'auto_payroll',
      'payroll.paid': 'auto_payroll',
      'employee_advance.delivered': 'auto_payroll',
      'employee_advance.payment': 'auto_payroll',
      'employee_advance.cancelled': 'auto_payroll',
      'order.completed': 'auto_inventory',
      'production.completed': 'auto_inventory',
      'production.sale_waste': 'auto_inventory',
      'production.sale_cogs': 'auto_inventory',
      'refund.completed': 'auto_return',
      'refund.reclassification': 'auto_return',
      'refund.discounted': 'auto_return',
      [REFUND_INTEREST_SOURCE]: 'auto_return',
      'return_order.refund': 'auto_return',
      'return_order.reclassification': 'auto_return',
      'purchase_order.received': 'auto_purchase',
      'purchase_order.payment': 'auto_purchase',
      // Anticipo a proveedores (pago de OC sin recepciones) y su reclasificación
      // al recibir. El pago es una compra (activo por anticipo); la
      // reclasificación es un ajuste entre CxP y el anticipo.
      'purchase_order.advance_payment': 'auto_purchase',
      'purchase_order.advance_reclass': 'adjustment',
      purchase_vat: 'auto_purchase',
      purchase_vat_contribution: 'auto_purchase',
      'inventory.adjusted': 'auto_inventory',
      'credit_sale.voided': 'auto_return',
      [CREDIT_SALE_VOID_REST_SOURCE]: 'auto_return',
      [CREDIT_SALE_REDUCED_SOURCE]: 'auto_return',
      'credit_sale.reinstated': 'auto_invoice',
      [CREDIT_SALE_INTEREST_SOURCE]: 'auto_invoice',
      [CREDIT_SALE_INTEREST_ADJUSTED_SOURCE]: 'adjustment',
      'credit_sale.created': 'auto_invoice', // Uses auto_invoice type (revenue recognition without payment)
      installment_payment: 'auto_installment_payment',
      'installment_payment.unapplied': 'auto_installment_payment',
      'credit_surplus.returned': 'auto_installment_payment',
      'credit_surplus.applied': 'auto_installment_payment',
      'layaway.payment': 'auto_payment',
      'layaway.completed': 'auto_payment',
      // QUI-1451 — anticipo del cliente que pasa del libro de la tienda al vigente.
      'customer_advance.carried_out': 'adjustment',
      'customer_advance.carried_in': 'adjustment',
      'credit_surplus.carried_out': 'adjustment',
      'credit_surplus.carried_in': 'adjustment',
      'loyalty.credit_granted': 'adjustment',
      'loyalty.credit_reverted': 'adjustment',
      'wallet.carried_out': 'adjustment',
      'wallet.carried_in': 'adjustment',
      'lodging.carried_out': 'adjustment',
      'lodging.carried_in': 'adjustment',
      // Prestaciones de un empleado, anticipo a proveedor y deuda de una compra.
      'settlement.carried_out': 'adjustment',
      'settlement.carried_in': 'adjustment',
      [`${ADVANCE_DEDUCTION_CARRY}.carried_out`]: 'adjustment',
      [`${ADVANCE_DEDUCTION_CARRY}.carried_in`]: 'adjustment',
      'supplier_advance.carried_out': 'adjustment',
      'supplier_advance.carried_in': 'adjustment',
      'purchase_payment.carried_out': 'adjustment',
      'purchase_payment.carried_in': 'adjustment',
      'ap_payment.carried_out': 'adjustment',
      'ap_payment.carried_in': 'adjustment',
      'ap_write_off.carried_out': 'adjustment',
      'ap_write_off.carried_in': 'adjustment',
      'lodging.folio_payment': 'auto_payment',
      'lodging.folio_settlement': 'auto_invoice',
      'lodging.folio_sale': 'auto_invoice',
      'lodging.folio_sale_settlement': 'auto_invoice',
      // QUI-1307 — venta de $0 sin cobro: reconoce la venta sin pago.
      'order.zero_total_sale': 'auto_invoice',
      'lodging.deposit': 'auto_payment',
      'lodging.deposit_retained': 'auto_payment',
      'service_deposit.received': 'auto_payment',
      'service_deposit.refunded': 'auto_payment',
      'lodging.reservation_payment_retained': 'auto_payment',
      'depreciation.monthly': 'auto_depreciation',
      'depreciation.period': 'auto_depreciation',
      'disposal.fixed_asset': 'auto_depreciation',
      'withholding.applied': 'auto_expense',
      'invoice.self_withholding': 'auto_invoice',
      'credit_note.self_withholding_reversal': 'auto_invoice',
      'refund.self_withholding_reversal': 'auto_invoice',
      'return_order.self_withholding_reversal': 'auto_invoice',
      'withholding.late_absorbed': 'auto_expense',
      payroll_item: 'auto_payroll',
      'settlement.approved': 'auto_payroll',
      'settlement.paid': 'auto_payroll',
      'layaway.cancelled': 'auto_payment',
      'dispatch_route.closed': 'adjustment',
      ar_write_off: 'adjustment',
      // u3-21 (Q23 = B) — abono registrado en Cartera (sin `payment_id`).
      ar_payment: 'auto_payment',
      ap_payment: 'auto_purchase',
      ap_write_off: 'adjustment',
      commission: 'auto_expense',
      stock_transfer: 'auto_inventory',
      'intercompany_transfer.shipped': 'auto_inventory',
      'intercompany_transfer.received': 'auto_inventory',
      'stock_transfer.lost': 'auto_inventory',
      'stock_transfer.recovered': 'auto_inventory',
      [TRANSFER_LOSS_CHARGED_SOURCE]: 'auto_inventory',
      [TRANSFER_LOSS_ASSUMED_SOURCE]: 'auto_inventory',
      [TRANSFER_RECOVERY_CHARGED_SOURCE]: 'auto_inventory',
      [TRANSFER_RECOVERY_RECEIVED_SOURCE]: 'auto_inventory',
      // Remisiones bidireccionales (Fase 4)
      'dispatch_note.delivered': 'auto_inventory',
      'dispatch_note.received': 'auto_inventory',
      'return_decision.delivered': 'auto_inventory',
      'return_decision.returned': 'auto_inventory',
      'refund.restocked': 'auto_inventory',
      'order_item.restocked': 'auto_inventory',
      'order_item.restocked_units': 'auto_inventory',
      [DISH_SOURCE.refund]: 'auto_inventory',
      'dispatch_note.void': 'adjustment',
      cash_register_opened: 'adjustment',
      cash_register_closed: 'adjustment',
      cash_register_movement: 'adjustment',
      'expense.refunded': 'auto_expense',
      'expense.cancelled': 'auto_expense',
      'vendor_support_document.approved': 'auto_expense',
      'vendor_support_document.paid': 'auto_expense',
      'vendor_support_document.voided': 'auto_expense',
      'vendor_support_document.payment_voided': 'auto_expense',
      [SUPPORT_ADJUSTMENT_ENTRY_SOURCE]: 'auto_expense',
      // F5 — Liquidación de IVA, su reversa y su corrección. Reutilizan el tipo
      // 'adjustment' del enum accounting_entry_type_enum (no es venta/compra/pago,
      // es un ajuste de cierre de las cuentas de IVA generado/descontable). La
      // corrección (2b) reconcilia una re-aprobación tras recálculo posteando el
      // neto reversa-viejo + aplica-nuevo como asiento append-only aparte.
      vat_declaration: 'adjustment',
      vat_declaration_reversal: 'adjustment',
      vat_declaration_correction: 'adjustment',
    };
    const entry_type = entry_type_map[source_type] || 'manual';

    // Generate entry number
    const year = new Date().getFullYear();
    const prefix = `AE-${year}-`;
    const nextEntryNumber = async (): Promise<string> => {
      const latest = await db.accounting_entries.findFirst({
        where: {
          organization_id,
          accounting_entity_id: accounting_entity.id,
          entry_number: { startsWith: prefix },
        },
        orderBy: { entry_number: 'desc' },
      });

      let sequence = 1;
      if (latest) {
        const last_number = parseInt(latest.entry_number.replace(prefix, ''), 10);
        if (!isNaN(last_number)) {
          sequence = last_number + 1;
        }
      }
      return `${prefix}${String(sequence).padStart(6, '0')}`;
    };
    let entry_number = await nextEntryNumber();

    // QUI-1376: sin `source_id` no hay documento que comparar. Buscar por NULL
    // encontraba el primer asiento sin documento de ese tipo y descartaba todos
    // los siguientes (solo el primer recaudo de ruta quedaba en el libro).
    const existing_entry =
      source_id == null
        ? null
        : await db.accounting_entries.findFirst({
            where: {
              organization_id,
              source_type,
              source_id,
              accounting_entity_id: accounting_entity.id,
            },
          });
    // QUI-1419: una nómina revertida deja anulados su causación y sus traslados entre
    // libros; aprobarla de nuevo registra otros, que reemplazan a los últimos anulados.
    const replacing =
      existing_entry?.status === 'voided' ? REPLACING_ENTRY[source_type] : undefined;
    const last_replacement = replacing
      ? await db.accounting_entries.findFirst({
          where: {
            organization_id,
            accounting_entity_id: accounting_entity.id,
            source_type: replacing.source_type,
            ...replacing.document(source_id!),
          },
          orderBy: { id: 'desc' },
        })
      : null;
    const posted_entry = last_replacement ?? existing_entry;
    if (posted_entry && !(replacing && posted_entry.status === 'voided')) {
      this.logger.warn(
        `Skipping duplicate auto-entry for ${source_type}#${source_id} ` +
          `(entry #${posted_entry.id})`,
      );
      return posted_entry;
    }

    // FT1 · RT1.6: documento origen y tercero completo (DV, tipo de documento)
    // del asiento nuevo. Resolver nunca bloquea el asiento: si falla, quedan
    // NULL y se resuelven al leer como los viejos.
    const source_document = await this.source_documents.describeForWrite(
      db as any,
      organization_id,
      source_type,
      source_id,
      event_data.source_document ?? null,
    );
    const third_party_identities =
      await this.source_documents.thirdPartyIdentities(
        db as any,
        valid_lines
          .filter((line) => !line.third_party?.dv || !line.third_party?.document_type)
          .map((line) => line.third_party),
      );

    // Create the entry and lines in a transaction, auto-posted
    const writeEntry = async (tx: any) => {
      const created_entry = await tx.accounting_entries.create({
        data: {
          organization_id,
          store_id: store_id || null,
          accounting_entity_id: accounting_entity.id,
          entry_number,
          entry_type: entry_type as any,
          status: 'posted',
          fiscal_period_id: fiscal_period.id,
          entry_date,
          description,
          source_type,
          source_id,
          ...source_document,
          ...(replacing && {
            source_type: replacing.source_type,
            source_id: posted_entry!.id,
            ...replacing.document(source_id!),
          }),
          total_debit: new Prisma.Decimal(total_debit),
          total_credit: new Prisma.Decimal(total_credit),
          created_by_user_id: user_id || null,
          posted_by_user_id: user_id || null,
          posted_at: new Date(),
        },
      });

      await tx.accounting_entry_lines.createMany({
        data: valid_lines.map((line) => {
          const account = account_map.get(line.account_code) as PlanAccount;
          const identity = line.third_party
            ? third_party_identities.get(`${line.third_party.type}:${line.third_party.id}`)
            : undefined;
          return {
            entry_id: created_entry.id,
            account_id: account.id,
            description: line.description || null,
            debit_amount: new Prisma.Decimal(line.debit_amount),
            credit_amount: new Prisma.Decimal(line.credit_amount),
            // Snapshot histórico del tercero — viaja en el payload del evento
            // (nunca se resuelve por lookup aquí). Ver AutoEntryThirdParty.
            third_party_id: line.third_party?.id ?? null,
            third_party_type: line.third_party?.type ?? null,
            third_party_name: line.third_party?.name ?? null,
            third_party_tax_id: line.third_party?.tax_id ?? null,
            third_party_dv: line.third_party?.dv ?? identity?.dv ?? null,
            third_party_document_type:
              line.third_party?.document_type ?? identity?.document_type ?? null,
            // F9 · M5a: its own store when it brings one, else the header's.
            store_id: entryLineStoreId(line.store_id, created_entry.store_id),
            // FV6 fix1: centro de costo de la línea (opcional).
            ...(line.cost_center_id != null && { cost_center_id: line.cost_center_id }),
          };
        }),
      });

      if (event_data.platform_transmission_id) {
        // Platform document: no `invoices` row and no store context (the
        // store-scoped `invoices` client throws and rolls the entry back).
        await tx.fiscal_transmissions.updateMany({
          where: {
            id: event_data.platform_transmission_id,
            accounting_entity_id: accounting_entity.id,
          },
          data: { accounting_status: 'posted' },
        });
      } else if (
        source_type === 'invoice.validated' ||
        source_type === 'credit_note.accepted' ||
        source_type === 'support_document.accepted'
      ) {
        await tx.invoices.updateMany({
          where: {
            id: source_id,
            organization_id,
            accounting_entity_id: accounting_entity.id,
          },
          data: {
            accounting_entry_id: created_entry.id,
            accounting_status: 'posted',
          },
        });
        await tx.fiscal_transmissions.updateMany({
          where: {
            source_type: 'invoice',
            source_id,
            accounting_entity_id: accounting_entity.id,
          },
          data: { accounting_status: 'posted' },
        });
      }

      if (source_type === 'payroll.approved') {
        await tx.payroll_runs.updateMany({
          where: {
            id: source_id,
            organization_id,
            accounting_entity_id: accounting_entity.id,
          },
          data: {
            accounting_entry_id: created_entry.id,
            accounting_status: 'posted',
          },
        });
        await tx.payroll_items.updateMany({
          where: {
            payroll_run_id: source_id,
            accounting_entity_id: accounting_entity.id,
            dian_status: 'accepted',
          },
          data: { accounting_status: 'posted' },
        });
      }

      return created_entry;
    };
    // QUI-1376: un mismo cobro dispara a la vez su asiento, el de la comisión y
    // el del costo; si otro tomó el consecutivo, se pide el siguiente.
    const writeWithFreeNumber = async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await this.prisma.$transaction(writeEntry);
        } catch (error) {
          if (attempt >= 5 || !isEntryNumberTaken(error)) throw error;
          entry_number = await nextEntryNumber();
        }
      }
    };
    const entry = transaction
      ? await writeEntry(transaction)
      : await writeWithFreeNumber();

    // Notices of lines sent to the equivalent or the suspense account: only
    // once the entry exists (best-effort, never throws).
    for (const notice of account_notices) {
      await this.entry_failure_service.recordSkip({
        ...notice,
        detail: `${notice.detail} Asiento ${entry_number}.`,
      });
    }

    this.logger.log(
      `Auto journal entry created: ${entry_number} for ${source_type}#${source_id} ` +
        `(debit=${total_debit}, credit=${total_credit})`,
    );

    return entry;
  }

  // ===== Event Handler Methods =====
  // These can be called directly by other services or wired via @OnEvent()

  /**
   * C6 — revenue of a split (financial) account goes through the same cascade
   * as every other sale: per item line, variant > product > first product
   * category with account > mapping. `revenue_total` is only the share this
   * payment or invoice recognizes, so it is prorated against the line bases
   * (the gross subtotal of each item line, the same base the revenue
   * component is built from). The total credited never changes; it is only
   * split by account. Invalid declared accounts fall back to the mapping with
   * a notice, exactly as in {@link splitRevenueByDeclaredAccount}.
   */
  private async resolveFinancialAccountRevenueLines(params: {
    organization_id: number;
    store_id: number;
    source_id: number;
    source_ref: string;
    default_mapping_key: string;
    label: string;
    revenue_total: number;
    item_lines: ReadonlyArray<{
      subtotal_amount?: Prisma.Decimal | string | number | null;
      source_order_item?: {
        products?: {
          account_code: string | null;
          product_categories?: Array<{
            categories: { account_code: string | null; state?: string | null } | null;
          }>;
        } | null;
        product_variants?: { account_code: string | null } | null;
      } | null;
    }>;
    third_party?: AutoEntryThirdParty;
  }): Promise<(AutoEntryLine | null)[]> {
    const { item_lines, third_party } = params;
    const revenue_lines = await this.splitRevenueByDeclaredAccount({
      organization_id: params.organization_id,
      store_id: params.store_id,
      revenue_total: params.revenue_total,
      default_mapping_key: params.default_mapping_key,
      label: params.label,
      side: 'credit',
      source_ref: params.source_ref,
      source_id: params.source_id,
      proportional_to_anchor: true,
      load_items: async () =>
        item_lines.map((line) => {
          const item = line.source_order_item;
          return {
            base: Number(line.subtotal_amount ?? 0),
            declared: revenueAccountCandidates({
              variant: item?.product_variants?.account_code,
              product: item?.products?.account_code,
              product_categories: item?.products?.product_categories,
            }),
          };
        }),
    });
    // Keep the customer on every revenue line, as the single line had it.
    return third_party
      ? revenue_lines.map((line) => (line ? { ...line, third_party } : line))
      : revenue_lines;
  }

  /**
   * Financial-account events share one database transaction/advisory lock.
   * The journal, not the order-wide invoice lookup or a timestamp, determines
   * whether this money already recognized revenue. Retry payloads come through
   * this planner again so an invoice posted meanwhile cannot double revenue.
   */
  private async postFinancialAccountEntry(
    event: AutoEntryEventData,
    transaction: Prisma.TransactionClient,
  ) {
    const tx: any = transaction;
    if (!event.store_id || !event.financial_event) {
      throw new Error('Financial accounting requires store and event identity');
    }
    // A fiscal invoice can be enabled while accounting is intentionally off.
    // Missing historical journals are only a defect in an active accounting area.
    if (
      !(await this.fiscal_gate.isAreaEnabled(
        event.organization_id,
        event.store_id,
        'accounting',
      ))
    ) {
      await this.entry_failure_service.recordSkip({
        organization_id: event.organization_id,
        store_id: event.store_id,
        source_type: event.source_type,
        source_id: event.source_id,
        cause: 'SKIPPED_AREA_INACTIVE',
        detail:
          'Financial account event omitted because the accounting area is inactive.',
        event_payload: event,
      });
      return { id: null, skipped: true, reason: 'accounting_area_inactive' };
    }
    const account = await tx.order_financial_accounts.findFirst({
      where: {
        id: event.financial_account_id,
        store_id: event.store_id,
        store: { organization_id: event.organization_id },
      },
      include: {
        split: {
          select: {
            source_order_id: true,
            original_payment_ids: true,
            // Copia congelada del impuesto del envío (contrato
            // shipping-rate-tax): la cuenta sólo guarda su parte BRUTA.
            source_order: {
              select: {
                shipping_cost: true,
                shipping_tax_type: true,
                shipping_tax_rate: true,
                shipping_tax_amount: true,
              },
            },
            accounts: {
              orderBy: { ordinal: 'asc' },
              select: { id: true, shipping_cost: true },
            },
          },
        },
        lines: {
          orderBy: { id: 'asc' },
          include: {
            taxes: { orderBy: { id: 'asc' } },
            // Revenue cascade (variant > product > category > mapping).
            source_order_item: {
              select: {
                products: {
                  select: {
                    account_code: true,
                    product_categories: {
                      select: {
                        categories: {
                          select: { account_code: true, state: true },
                        },
                      },
                      orderBy: { category_id: 'asc' },
                    },
                  },
                },
                product_variants: { select: { account_code: true } },
              },
            },
          },
        },
        payments: { select: { id: true, amount: true } },
      },
    });
    if (!account)
      throw new Error('Financial account does not belong to the event tenant');

    const directSource = 'financial_account.payment_revenue';
    const settlementSource = 'financial_account.payment_receivable';
    const entryScope = {
      organization_id: event.organization_id,
      store_id: event.store_id,
      status: 'posted',
    };
    let invoice: any = null;
    let payment: any = null;
    if (event.financial_event === 'invoice') {
      invoice = await tx.invoices.findFirst({
        where: {
          id: event.source_id,
          financial_account_id: account.id,
          order_id: account.split.source_order_id,
          organization_id: event.organization_id,
          store_id: event.store_id,
          invoice_type: 'sales_invoice',
          status: 'accepted',
        },
        select: { id: true, accounting_entity_id: true },
      });
      if (!invoice)
        throw new Error('Financial invoice is not accepted for this account');
      const posted = await tx.accounting_entries.findFirst({
        where: {
          ...entryScope,
          source_type: 'invoice.validated',
          source_id: invoice.id,
        },
      });
      if (posted) return posted;
    } else {
      payment = await tx.payments.findFirst({
        where: {
          id: event.source_id,
          financial_account_id: account.id,
          order_id: account.split.source_order_id,
          state: { in: ['succeeded', 'captured'] },
        },
        include: {
          store_payment_method: { include: { system_payment_method: true } },
        },
      });
      if (!payment)
        throw new Error('Financial payment is not settled for this account');
      const posted = await tx.accounting_entries.findFirst({
        where: {
          ...entryScope,
          source_type: { in: [directSource, settlementSource] },
          source_id: payment.id,
        },
      });
      if (posted) return posted;
    }

    const markInvoiceCovered = async () => {
      await tx.invoices.updateMany({
        where: {
          id: invoice.id,
          organization_id: event.organization_id,
          financial_account_id: account.id,
        },
        data: { accounting_status: 'not_applicable' },
      });
      await tx.fiscal_transmissions.updateMany({
        where: {
          source_type: 'invoice',
          source_id: invoice.id,
          accounting_entity_id: invoice.accounting_entity_id,
        },
        data: { accounting_status: 'not_applicable' },
      });
      return {
        id: null,
        skipped: true,
        reason: 'financial_account_already_recognized',
      };
    };
    if (account.role === 'paid_original') {
      if (!invoice)
        throw new Error('Original paid portion cannot receive a new payment');
      // Historical payments and their accounting remain intact. Issuing this
      // document is not another sale and must not create a new receivable.
      // Do not equate a settled gateway transaction with a posted journal:
      // recover missing ORIGINAL events instead of inventing invoice revenue.
      const originalIds: number[] = account.split.original_payment_ids ?? [];
      const originalPayments = await tx.payments.findMany({
        where: {
          id: { in: originalIds },
          order_id: account.split.source_order_id,
          financial_account_id: null,
          state: { in: ['succeeded', 'captured'] },
        },
        select: { id: true, amount: true },
      });
      if (
        !originalIds.length ||
        originalPayments.length !== originalIds.length ||
        originalPayments.reduce(
          (sum: bigint, row: any) => sum + getCents(row.amount),
          0n,
        ) !== getCents(account.grand_total)
      ) {
        throw new Error(
          'Retained account original payment evidence does not reconcile',
        );
      }
      const originalEntries = await tx.accounting_entries.findMany({
        where: {
          ...entryScope,
          source_type: 'payment.received',
          source_id: { in: originalIds },
        },
        select: { source_id: true },
      });
      const recordedIds = new Set(
        originalEntries.map((entry: any) => entry.source_id),
      );
      const missingIds = originalIds.filter((id) => !recordedIds.has(id));
      if (missingIds.length) {
        throw new Error(
          `Retained account requires recovery of ORIGINAL payment.received events [${missingIds.join(', ')}]; invoice recognition is forbidden`,
        );
      }
      return markInvoiceCovered();
    }

    const asMoney = (value: bigint) => Number(formatCents(value));
    const total = getCents(account.grand_total);
    // Descuento de ORDEN repartido en la cuenta: el snapshot de líneas trae el
    // impuesto PRE-descuento. Misma proyección que los asientos POS
    // (`projectOrderDiscountedTaxes`, 3f658ffc5): cada impuesto por su cuota
    // proyectada, 4175 sólo por la parte de base del descuento, ingreso por la
    // base bruta; envío y propina sin descuento. Sin descuento (o si no
    // reconcilia, con aviso) los componentes son los históricos.
    const itemLines = account.lines.filter((line: any) => line.kind === 'item');
    const discountedTaxes =
      getCents(account.discount_amount) > 0n &&
      itemLines.every((line: any) =>
        (line.taxes ?? []).every((row: any) => !row.is_compound),
      )
        ? projectOrderDiscountedTaxes(
            itemLines.map((line: any) => ({
              quantity: 1,
              total_price: line.subtotal_amount,
              tax_amount_item: line.tax_amount,
              order_item_taxes: line.taxes ?? [],
            })),
            {
              id: account.id,
              discount_amount: account.discount_amount,
              tax_amount: account.tax_amount,
              subtotal_amount: account.subtotal_amount,
            },
            'cuenta financiera',
          )
        : null;
    if (
      !discountedTaxes &&
      getCents(account.discount_amount) > 0n &&
      itemLines.some((line: any) =>
        (line.taxes ?? []).some((row: any) => row.is_compound),
      )
    ) {
      this.logger.warn(
        `Descuento de cuenta financiera sin proyección fiscal (impuesto_compuesto); el asiento usa el impuesto pre-descuento. {"id":${account.id}}`,
      );
    }
    const discount = discountedTaxes
      ? BigInt(discountedTaxes.discount_cents)
      : getCents(account.discount_amount);
    const netRevenue = getCents(account.subtotal_amount) - discount;
    const taxRows = discountedTaxes
      ? discountedTaxes.product_breakdown
      : account.lines.flatMap((line: any) => line.taxes ?? []);
    const expectedTax = discountedTaxes
      ? BigInt(discountedTaxes.product_tax_cents)
      : getCents(account.tax_amount);
    const shippingTax = this.financialAccountShippingTax(account);
    const components: Array<{
      kind: 'revenue' | 'tax' | 'shipping' | 'tip';
      amount: bigint;
      tax_type?: TaxBreakdownItem['tax_type'];
    }> = [
      { kind: 'revenue', amount: netRevenue },
      ...taxRows.map((row: any) => ({
        kind: 'tax' as const,
        amount: getCents(row.tax_amount),
        tax_type: row.tax_type ?? 'iva',
      })),
      // Envío con impuesto incluido: 414505 por la base y el impuesto como
      // componente tipado propio, igual que el carril POS. Sin copia ⇒ la
      // línea de flete es la bruta de siempre.
      ...(shippingTax
        ? [
            {
              kind: 'tax' as const,
              amount: shippingTax.amount,
              tax_type: shippingTax.tax_type,
            },
          ]
        : []),
      {
        kind: 'shipping',
        amount: getCents(account.shipping_cost) - (shippingTax?.amount ?? 0n),
      },
      { kind: 'tip', amount: getCents(account.tip_amount) },
    ];
    const sumCents = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);
    if (
      components.some((row) => row.amount < 0n) ||
      discount < 0n ||
      sumCents(components.map((row) => row.amount)) !== total ||
      sumCents(
        components.filter((row) => row.kind === 'tax').map((row) => row.amount),
      ) !== expectedTax + (shippingTax?.amount ?? 0n)
    ) {
      throw new Error('Financial account components do not reconcile');
    }

    // Replay the ORDER OF POSTED DIRECT PAYMENTS, not gateway timestamps or
    // callback arrival assumptions. Allocating each remaining snapshot avoids
    // the non-monotone cent changes of subtracting independent rounded ratios.
    const previous = await tx.accounting_entries.findMany({
      where: {
        ...entryScope,
        source_type: directSource,
        source_id: { in: account.payments.map((row: any) => row.id) },
      },
      orderBy: { id: 'asc' },
      select: { source_id: true },
    });
    const paymentAmounts = new Map<number, bigint>(
      account.payments.map((row: any) => [row.id, getCents(row.amount)]),
    );
    let remaining = components.map((row) => row.amount);
    let remainingDiscount = discount;
    const take = (amount: bigint) => {
      const available = sumCents(remaining);
      if (amount <= 0n || amount > available)
        throw new Error('Financial recognition exceeds the remaining account');
      const matrix = allocateMatrix(remaining, [amount, available - amount]);
      const taken = matrix.map((row) => row[0]);
      const leftover = matrix.map((row) => row[1]);
      const discounts = proportional(
        remainingDiscount,
        remaining[0] > 0n
          ? [taken[0], leftover[0]]
          : [amount, available - amount],
      );
      remaining = leftover;
      remainingDiscount = discounts[1];
      return { amounts: taken, discount: discounts[0] };
    };
    for (const entry of previous) {
      const amount = paymentAmounts.get(entry.source_id);
      if (amount === undefined)
        throw new Error('Recognized payment is missing from financial account');
      take(amount);
    }

    let hasPostedInvoice = false;
    if (payment) {
      const accepted = await tx.invoices.findMany({
        where: {
          financial_account_id: account.id,
          order_id: account.split.source_order_id,
          organization_id: event.organization_id,
          store_id: event.store_id,
          invoice_type: 'sales_invoice',
          status: 'accepted',
        },
        select: { id: true },
      });
      if (accepted.length) {
        hasPostedInvoice = !!(await tx.accounting_entries.findFirst({
          where: {
            ...entryScope,
            source_type: 'invoice.validated',
            source_id: { in: accepted.map((row: any) => row.id) },
          },
          select: { id: true },
        }));
      }
    }

    const amount = payment ? getCents(payment.amount) : sumCents(remaining);
    if (payment && (amount <= 0n || amount > total))
      throw new Error('Invalid settled financial payment amount');
    if (invoice && amount === 0n) return markInvoiceCovered();
    const sourceType = invoice
      ? 'invoice.validated'
      : hasPostedInvoice
        ? settlementSource
        : directSource;
    const description = `Cuenta financiera #${account.id} - ${invoice ? 'Factura' : 'Pago'} #${event.source_id}`;
    const lines: (AutoEntryLine | null)[] = [];
    lines.push(
      await this.resolveAccountLine(
        event.organization_id,
        payment
          ? this.resolveCashBankKey(
              payment.store_payment_method?.system_payment_method?.type,
            )
          : 'invoice.validated.accounts_receivable',
        description,
        asMoney(amount),
        0,
        event.store_id,
        invoice ? event.financial_customer : undefined,
      ),
    );
    if (hasPostedInvoice) {
      lines.push(
        await this.resolveAccountLine(
          event.organization_id,
          'payment.received.accounts_receivable',
          description,
          0,
          asMoney(amount),
          event.store_id,
          event.financial_customer,
        ),
      );
    } else {
      const recognized = take(amount);
      const prefix = invoice ? 'invoice.validated' : 'payment.received';
      if (recognized.discount > 0n)
        lines.push(
          await this.resolveAccountLine(
            event.organization_id,
            'payment.received.sales_discount',
            description,
            asMoney(recognized.discount),
            0,
            event.store_id,
            event.financial_customer,
          ),
        );
      lines.push(
        ...(await this.resolveFinancialAccountRevenueLines({
          organization_id: event.organization_id,
          store_id: event.store_id,
          source_id: event.source_id,
          source_ref: `Cuenta financiera #${account.id}`,
          default_mapping_key: `${prefix}.revenue`,
          label: description,
          revenue_total: asMoney(recognized.amounts[0] + recognized.discount),
          item_lines: itemLines,
          third_party: event.financial_customer,
        })),
      );
      const taxBreakdown: TaxBreakdownItem[] = [];
      components.forEach((component, index) => {
        if (component.kind === 'tax' && recognized.amounts[index] > 0n) {
          taxBreakdown.push({
            tax_type: component.tax_type!,
            tax_amount: asMoney(recognized.amounts[index]),
          });
        }
      });
      lines.push(
        ...(await this.resolveTaxLines({
          organization_id: event.organization_id,
          store_id: event.store_id,
          prefix,
          suffix: 'payable',
          side: 'credit',
          total: taxBreakdown.reduce((sum, row) => sum + row.tax_amount, 0),
          breakdown: taxBreakdown,
          legacyKey: `${prefix}.vat_payable`,
          label: 'Impuesto de participación financiera',
          source_type: sourceType,
          source_id: event.source_id,
        })),
      );
      for (let index = 0; index < components.length; index += 1) {
        const kind = components[index].kind;
        if (
          (kind === 'shipping' || kind === 'tip') &&
          recognized.amounts[index] > 0n
        ) {
          lines.push(
            await this.resolveAccountLine(
              event.organization_id,
              kind === 'tip'
                ? 'payment.received.tip_payable'
                : `${prefix}.shipping_income`,
              kind === 'tip' ? 'Propina por pagar' : 'Ingreso por flete',
              0,
              asMoney(recognized.amounts[index]),
              event.store_id,
            ),
          );
        }
      }
    }
    const entry = await this.postAutoEntry(
      {
        ...event,
        source_type: sourceType,
        accounting_entity_id:
          invoice?.accounting_entity_id ??
          (await financialAccountEntityId(tx, {
            organization_id: event.organization_id,
            order_id: account.split.source_order_id,
            financial_account_id: account.id,
          })) ??
          event.accounting_entity_id,
        description,
        lines,
      },
      transaction,
      true,
    );
    if (!entry) throw new Error('Financial account journal was not posted');
    return entry;
  }

  /**
   * Impuesto del envío que corresponde a UNA cuenta financiera. La cuenta
   * guarda sólo su parte BRUTA del flete (`shipping_cost`); la copia congelada
   * (`orders.shipping_tax_*`) vive en la orden. Se reparte el impuesto de la
   * orden entre las cuentas de la división por su flete (mayor residuo): Σ
   * cuentas = impuesto de la orden al centavo. Si las cuentas no suman el
   * flete de la orden, proporción directa contra el flete de la orden.
   *
   * `null` sin copia (o copia ilegible): el asiento es el histórico.
   */
  private financialAccountShippingTax(
    account: any,
  ): { amount: bigint; tax_type: TaxBreakdownItem['tax_type'] } | null {
    // Definición única compartida con la factura de la cuenta
    // (`projectFinancialAccountInvoice`): factura = asiento al centavo.
    const shipping = allocateFinancialAccountShippingTax(account);
    return shipping
      ? { amount: shipping.amount, tax_type: shipping.row.tax_type }
      : null;
  }

  /**
   * Fiscal invoice acceptance: Debit Accounts Receivable, Credit Revenue + VAT Payable.
   * Mapping/source keys keep the legacy invoice.validated name for compatibility.
   *
   * TODO[FASE-4 plan despacho-economia]: split `subtotal` between product income
   * (`4135`) and shipping income (`414505` — Transporte Terrestre) when
   * `shipping_amount > 0`. Flete excluido de IVA por defecto (tax_amount=0).
   * Ver plan paso 14 — el fix cablea `shipping_amount` desde
   * `invoicing.service.ts:590` y emite dos líneas en este método.
   */
  async onInvoiceValidated(data: {
    financial_account_id?: number;
    invoice_id: number;
    organization_id: number;
    store_id?: number;
    subtotal: number;
    tax_amount: number;
    /**
     * Plan Despacho Economía — FASE 4 paso 14. Monto del flete facturado (excluido
     * de IVA, separado en cuenta 414505). Cuando > 0 se desdobla la línea de
     * ingresos: subtotal_producto = subtotal - shipping_amount → 4135,
     * shipping_amount → 414505. shipping_amount = 0 ⇒ comportamiento legacy.
     */
    shipping_amount?: number;
    tax_breakdown?: TaxBreakdownItem[];
    withholding_breakdown?: WithholdingLine[];
    total: number;
    user_id?: number;
    accounting_entity_id?: number;
    /**
     * Snapshot del cliente al momento de la venta. Debe venir ya resuelto por
     * el emisor (p.ej. `updated.customer` en invoice-flow.service.ts, ya
     * cargado vía INVOICE_INCLUDE) — PROHIBIDO resolverlo aquí por lookup.
     */
    customer?: { id: number; name?: string; tax_id?: string };
    /** `invoice_id` is a platform `fiscal_transmissions.id` (see AutoEntryEventData). */
    platform_transmission?: boolean;
    /** Mapping key of the income when this sale has its own (platform). */
    revenue_mapping_key?: string;
  }) {
    // r14 H1 — the autorretención (`self`) is NOT a withholding suffered: it
    // never lowers the receivable nor is debited as 1355 in the sale entry. It
    // is booked on its own (DR advance of tax / CR 2365xx), before the sale
    // paths below so it is posted even when the sale was recognised elsewhere.
    const { self: self_withholding, others: counterparty_withholding } =
      splitWithholdingByRole(data.withholding_breakdown);
    data = { ...data, withholding_breakdown: counterparty_withholding };
    // Also for open-account invoices (`financial_account_id`): the
    // autorretención depends on the issuer, not on how the sale is collected.
    if (self_withholding.length > 0) {
      await this.postSelfWithholdingEntry({
        organization_id: data.organization_id,
        store_id: data.store_id,
        accounting_entity_id: data.accounting_entity_id,
        source_type: 'invoice.self_withholding',
        source_id: data.invoice_id,
        description: `Autorretención factura #${data.invoice_id}`,
        breakdown: self_withholding,
        user_id: data.user_id,
      });
    }

    if (data.financial_account_id) {
      return this.createAutoEntry({
        source_type: 'invoice.validated', source_id: data.invoice_id,
        organization_id: data.organization_id, store_id: data.store_id,
        accounting_entity_id: data.accounting_entity_id,
        financial_account_id: data.financial_account_id, financial_event: 'invoice',
        financial_customer: data.customer ? { ...data.customer, type: 'customer' } : undefined,
        description: `Financial account invoice #${data.invoice_id}`, lines: [], user_id: data.user_id,
      });
    }

    // Venta ya reconocida por el carril POS (doble conteo). `payment.received`
    // sale ANTES de que exista la factura (payments.service emite el pago y
    // luego POS_SALE_COMPLETED_EVENT crea la factura), así que el asiento del
    // pago toma la rama «sin factura» y acredita ingreso + impuestos. Lo mismo
    // hace `credit_sale.created` con la CxC. Si aquí se volviera a acreditar
    // ingreso + impuestos contra 1305, la venta quedaría DOS veces en 4135 /
    // 2408 / 2436 / 414505 y la 1305 nunca se cruzaría.
    // A platform transmission id is not an `invoices` id: the POS/credit-sale
    // recognition lookup does not apply and could match an unrelated invoice.
    const prior = data.platform_transmission
      ? null
      : await this.findPriorSaleRecognition({
      invoice_id: data.invoice_id,
      organization_id: data.organization_id,
      invoice_total: data.total,
      store_id: data.store_id,
    });
    // QUI-1342 — a credit note took this credit sale out of the books and it is
    // billed again: this invoice books it again.
    const billed_again = prior
      ? await this.creditSaleToBookAgain(
          data.invoice_id,
          data.organization_id,
          prior.order_id,
          prior.recognized_payment_cents,
        )
      : null;
    if (prior?.covered && billed_again == null) {
      this.logger.log(
        `invoice.validated #${data.invoice_id}: la venta de la orden #${prior.order_id} ` +
          `ya se reconoció en ${prior.entry_ids.length} asiento(s) ` +
          `[${prior.entry_ids.join(', ')}] por ${formatCents(prior.recognized_cents)}; ` +
          `se omite el asiento de ingreso/impuestos de la factura.`,
      );
      await this.markInvoiceRecognizedElsewhere(
        data.invoice_id,
        data.organization_id,
      );
      return {
        id: null,
        skipped: true,
        reason: 'sale_already_recognized',
        covering_entry_ids: prior.entry_ids,
      };
    }
    // Cobertura PARCIAL (orden a medio pagar al aceptarse la factura): los
    // pagos ya reconocieron su porción de venta. La factura sólo reconoce lo
    // NO cubierto (DR 1305 / CR ingreso + impuestos proporcionales) y el cobro
    // posterior cruza esa 1305. Postearla completa duplicaba lo ya reconocido.
    let uncovered_cents: bigint | null = null;
    if (billed_again != null) {
      if (billed_again < getCents(data.total)) uncovered_cents = billed_again;
    } else if (prior && prior.entry_ids.length > 0) {
      const invoice_cents = getCents(data.total);
      uncovered_cents = invoice_cents - prior.recognized_payment_cents;
      if (uncovered_cents <= 0n) {
        await this.markInvoiceRecognizedElsewhere(
          data.invoice_id,
          data.organization_id,
        );
        return {
          id: null,
          skipped: true,
          reason: 'sale_already_recognized',
          covering_entry_ids: prior.entry_ids,
        };
      }
      this.logger.warn(
        `invoice.validated #${data.invoice_id}: la orden #${prior.order_id} ya ` +
          `reconoció ${formatCents(prior.recognized_payment_cents)} en ` +
          `[${prior.entry_ids.join(', ')}]; la factura (${data.total}) sólo ` +
          `reconoce el saldo ${formatCents(uncovered_cents)}.`,
      );
    }

    const customer_third_party: AutoEntryThirdParty | undefined = data.customer
      ? {
          id: data.customer.id,
          type: 'customer',
          name: data.customer.name,
          tax_id: data.customer.tax_id,
        }
      : undefined;

    // Caso 2 (retenido): the customer withholds part of the payment. Recognize
    // the withholding as an asset (1355) at revenue recognition and reduce the
    // receivable by the same amount. Empty breakdown → identical to legacy.
    const wh_total = (data.withholding_breakdown ?? []).reduce(
      (sum, l) => sum + Number(l.amount || 0),
      0,
    );
    const accounts_receivable = Math.max(0, Number(data.total || 0) - wh_total);

    // Plan Despacho Economía — FASE 4 paso 14. Split del ingreso:
    //   subtotal_producto = subtotal − shipping_amount → 4135 (revenue)
    //   shipping_amount                  → 414505 (shipping_income)
    const shipping_amount = Math.max(0, Number(data.shipping_amount || 0));
    const product_revenue = Math.max(0, Number(data.subtotal || 0) - shipping_amount);

    const lines: (AutoEntryLine | null)[] = await Promise.all([
      // The sale debits the receivable (1305): the collection is booked apart
      // in `payment.received` (DR cash/bank / CR 1305). L3: the old optional
      // `settlement` counterpart had no caller and was removed.
      this.resolveAccountLine(
        data.organization_id,
        'invoice.validated.accounts_receivable',
        INVOICE_RECEIVABLE_LINE,
        accounts_receivable,
        0,
        data.store_id,
        customer_third_party,
      ),
      // Plan Despacho Economía — FASE 4 paso 14. Línea de flete separada.
      // Solo se materializa si shipping_amount > 0 (idempotente con el legacy).
      ...(shipping_amount > 0
        ? [
            this.resolveAccountLine(
              data.organization_id,
              'invoice.validated.shipping_income',
              'Shipping Income (Transporte Terrestre)',
              0,
              shipping_amount,
              data.store_id,
            ),
          ]
        : []),
    ]);

    // ASIENTO MIXTO — una línea de ingreso por cuenta PUC resuelta, en vez de
    // una sola línea a 4135. Ancla el reparto en `product_revenue`, el mismo
    // escalar que la implementación anterior acreditaba de una sola vez, así que
    // el cuadre del asiento no cambia. Sin cuentas propias devuelve una sola
    // línea: cero regresión.
    lines.push(
      ...(await this.resolveInvoiceRevenueLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        invoice_id: data.invoice_id,
        revenue_total: product_revenue,
        default_mapping_key: data.revenue_mapping_key ?? 'invoice.validated.revenue',
        label: 'Revenue',
        platform_transmission: data.platform_transmission,
      })),
    );

    lines.push(
      ...(await this.resolveTaxLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        prefix: 'invoice.validated',
        suffix: 'payable',
        side: 'credit',
        total: data.tax_amount,
        breakdown: data.tax_breakdown,
        legacyKey: 'invoice.validated.vat_payable',
        label: 'VAT Payable',
        source_type: 'invoice.validated',
        source_id: data.invoice_id,
      })),
    );

    // Caso 2: asset debit per withholding type (135510/135515/135517).
    const withholding_lines = await this.resolveWithholdingLines({
      organization_id: data.organization_id,
      store_id: data.store_id,
      breakdown: data.withholding_breakdown,
      side: 'debit',
      source_id: data.invoice_id,
    });
    lines.push(...withholding_lines);

    let posted_lines = lines;
    if (uncovered_cents != null) {
      const scaled = this.scaleEntryLines(
        lines,
        uncovered_cents,
        new Set(withholding_lines.filter((l): l is AutoEntryLine => !!l)),
      );
      if (!scaled) {
        // Sin escalar no hay forma honesta de postear: la factura completa
        // duplicaría lo ya reconocido por los pagos. Se registra la omisión
        // para reproceso cuando se corrija el mapeo.
        const missing_account = lines.some((line) => !line);
        const detail =
          `Cobertura parcial de la factura #${data.invoice_id} (orden ` +
          `#${prior!.order_id}): el asiento no se puede escalar al saldo ` +
          `${formatCents(uncovered_cents)} (` +
          (missing_account
            ? 'línea sin cuenta PUC resuelta'
            : 'asiento descuadrado o retención mayor que el saldo') +
          `). Asiento omitido.`;
        this.logger.error(`invoice.validated #${data.invoice_id}: ${detail}`);
        await this.entry_failure_service.recordSkip({
          organization_id: data.organization_id,
          store_id: data.store_id,
          source_type: 'invoice.validated',
          source_id: data.invoice_id,
          cause: missing_account
            ? 'SKIPPED_MISSING_MAPPING'
            : 'SKIPPED_PARTIAL_COVERAGE_UNSCALABLE',
          detail,
          event_payload: data,
        });
        return {
          id: null,
          skipped: true,
          reason: 'partial_coverage_unscalable',
        };
      }
      posted_lines = scaled;
    }

    return this.createAutoEntry({
      source_type: 'invoice.validated',
      source_id: data.invoice_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: data.accounting_entity_id,
      description:
        uncovered_cents != null
          ? `Invoice validated #${data.invoice_id} (${billed_again != null ? 'venta a crédito vuelta a facturar' : 'saldo no reconocido por pagos'})`
          : `Invoice validated #${data.invoice_id}`,
      lines: posted_lines,
      user_id: data.user_id,
      ...(data.platform_transmission
        ? { platform_transmission_id: data.invoice_id }
        : {}),
    });
  }

  /**
   * Escala un asiento cuadrado al saldo no cubierto `target_cents`.
   *
   * - Líneas `fixed` (retenciones DR 1355 de la factura): quedan COMPLETAS —
   *   los pagos previos no llevaron retención, así que toda la retención es
   *   del saldo.
   * - Resto del DR (la contrapartida 1305): `target − Σ fixed`.
   * - CR (ingreso, impuestos, flete): `target`, por mayor residuo.
   *
   * Así DR = CR = target al centavo y el cobro posterior (total − retención −
   * lo ya pagado) deja la 1305 en cero. `null` si alguna línea no resolvió su
   * cuenta, si el asiento de entrada no cuadra, o si la retención no cabe en
   * el saldo.
   */
  private scaleEntryLines(
    lines: (AutoEntryLine | null)[],
    target_cents: bigint,
    fixed: ReadonlySet<AutoEntryLine> = new Set(),
  ): AutoEntryLine[] | null {
    if (lines.some((l) => !l)) return null;
    const present = lines as AutoEntryLine[];
    const sumOf = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);
    const debits = present.map((l) => getCents(l.debit_amount ?? 0));
    const credits = present.map((l) => getCents(l.credit_amount ?? 0));
    if (sumOf(debits) !== sumOf(credits) || sumOf(debits) <= 0n) return null;
    const fixed_debit = sumOf(
      present.map((l, i) => (fixed.has(l) ? debits[i] : 0n)),
    );
    const variable_debits = present.map((l, i) => (fixed.has(l) ? 0n : debits[i]));
    const variable_target = target_cents - fixed_debit;
    if (variable_target < 0n) return null;
    if (variable_target > 0n && sumOf(variable_debits) <= 0n) return null;
    const scaled_variable = proportional(variable_target, variable_debits);
    const scaled_credits = proportional(target_cents, credits);
    return present
      .map((line, index) => ({
        ...line,
        debit_amount: Number(
          formatCents(fixed.has(line) ? debits[index] : scaled_variable[index]),
        ),
        credit_amount: Number(formatCents(scaled_credits[index])),
      }))
      .filter((line) => line.debit_amount > 0 || line.credit_amount > 0);
  }

  /**
   * Tipos de documento que reconocen una VENTA de la orden. Las notas (crédito,
   * débito, de ajuste) mueven el saldo de una venta ya reconocida y nunca se
   * omiten por esta regla.
   */
  /** Reclasificación caja/banco de un refund cuya venta ya reversó una NC. */
  /** QUI-1397 — a refund the order owed became a discount of the sale. By `refunds.id`. */
  static readonly RETURNED_MONEY_DISCOUNT_SOURCE = 'refund.discounted';
  private static readonly REFUND_RECLASSIFICATION_SOURCE =
    'refund.reclassification';
  /** Reversa de venta de una devolución (`return_orders.id`). */
  private static readonly RETURN_ORDER_REFUND_SOURCE = 'return_order.refund';
  /** Reclasificación de una devolución cuya venta ya reversó una NC. */
  private static readonly RETURN_ORDER_RECLASSIFICATION_SOURCE =
    'return_order.reclassification';

  private static readonly SALE_RECOGNITION_INVOICE_TYPES: readonly invoice_type_enum[] =
    ['sales_invoice', 'export_invoice', 'pos_equivalent_document'];

  /**
   * Lane marker of `payment.received` (review r6 H1). `onPaymentReceived`
   * writes it as the entry description of the «sin factura» lane, the one
   * that recognizes the sale (revenue + taxes); the invoiced lane writes
   * «Recaudo factura - Pago #…» and only settles the receivable. The sale is
   * detected by this ORIGIN, never by the class of the credited account: with
   * P1 = B the revenue may sit in the suspense account (289590, a liability)
   * when the plan has no account with the revenue meaning. Same text since
   * develop, so historical entries are recognized too.
   */
  static readonly POS_SALE_ENTRY_DESCRIPTION_PREFIX = 'Venta POS #';

  /**
   * Does this posted entry recognize a sale? By origin: `credit_sale.created`,
   * the lodging folio sale, the uncharged $0 sale (`order.zero_total_sale`)
   * and the «Venta POS» lane of `payment.received`.
   */
  static recognizesSale(entry: {
    source_type?: string | null;
    description?: string | null;
  }): boolean {
    if (
      entry.source_type === 'credit_sale.created' ||
      entry.source_type === 'lodging.folio_sale' ||
      // QUI-1307: $0 order (100 % coupon) closed without a payment.
      entry.source_type === AutoEntryService.ZERO_TOTAL_SALE_SOURCE
    )
      return true;
    if (
      entry.source_type === 'payment.received' &&
      String(entry.description ?? '').startsWith(
        AutoEntryService.POS_SALE_ENTRY_DESCRIPTION_PREFIX,
      )
    )
      return true;
    // L10 (contract §5.1): recognised by origin only; no class-4 guess.
    return false;
  }

  /**
   * ¿La venta que documenta esta factura ya se reconoció en el libro por otro
   * carril? Busca, para la orden de la factura:
   *
   *  - `credit_sale.created` con `source_id = orders.id` (venta a crédito POS:
   *    DR 1305 / CR ingreso + impuestos), y
   *  - `payment.received` con `source_id ∈ payments.id` de la orden que
   *    reconocieron INGRESO (rama «sin factura»: alguna línea CR en clase 4 del
   *    PUC). Los asientos de «Recaudo factura» (DR caja / CR 1305) no cuentan:
   *    sólo cruzan cartera.
   *
   * `covered` exige que Σ total_credit de esos asientos alcance el total de la
   * factura (tolerancia de 1 centavo). Es una cota segura: cada asiento de
   * venta POS se construye con los totales de la ORDEN y sólo se postea si
   * cuadra, y su total_credit incluye además descuento bruto y propina; por eso
   * nunca queda por debajo del total de una factura de la misma orden. Si no
   * alcanza (orden facturada por más de lo reconocido), NO se omite nada.
   *
   * Lecturas sin scope con predicado de tenant explícito: corre dentro de un
   * listener, sin AsyncLocalStorage de tienda garantizado.
   */
  private async findPriorSaleRecognition(params: {
    invoice_id: number;
    organization_id: number;
    invoice_total: number;
    store_id?: number;
  }): Promise<{
    order_id: number;
    entry_ids: number[];
    recognized_cents: bigint;
    /**
     * Porción de VENTA ya reconocida (comparable con el total de la factura):
     * Σ CR del asiento − CR propina por pagar − DR descuento 4175.
     */
    recognized_payment_cents: bigint;
    covered: boolean;
  } | null> {
    const db = this.prisma.withoutScope();
    const invoice = await db.invoices.findFirst({
      where: {
        id: params.invoice_id,
        organization_id: params.organization_id,
      },
      select: { order_id: true, invoice_type: true, total_amount: true },
    });
    if (
      !invoice?.order_id ||
      !AutoEntryService.SALE_RECOGNITION_INVOICE_TYPES.includes(
        invoice.invoice_type,
      )
    ) {
      return null;
    }
    const order_id = invoice.order_id;

    const payments = await db.payments.findMany({
      where: { order_id },
      select: { id: true },
    });
    const payment_ids = payments.map((row: any) => row.id);

    const candidates = await db.accounting_entries.findMany({
      where: {
        organization_id: params.organization_id,
        status: 'posted',
        OR: [
          { source_type: 'credit_sale.created', source_id: order_id },
          // Folio closed without e-invoicing: the check-out already sold it.
          { source_type: 'lodging.folio_sale', source_id: order_id },
          // QUI-1307: $0 order closed without a payment (no `payments` row).
          {
            source_type: AutoEntryService.ZERO_TOTAL_SALE_SOURCE,
            source_id: order_id,
          },
          ...(payment_ids.length
            ? [
                {
                  source_type: 'payment.received',
                  source_id: { in: payment_ids },
                },
              ]
            : []),
        ],
      },
      select: {
        id: true,
        source_type: true,
        source_id: true,
        description: true,
        total_credit: true,
        accounting_entry_lines: {
          select: {
            description: true,
            debit_amount: true,
            credit_amount: true,
            account: { select: { code: true } },
          },
        },
      },
      orderBy: { id: 'asc' },
    });

    const sale_entries = candidates.filter((entry: any) =>
      AutoEntryService.recognizesSale(entry),
    );
    const recognized_cents = sale_entries.reduce(
      (sum: bigint, entry: any) => sum + getCents(entry.total_credit ?? 0),
      0n,
    );
    const invoice_cents = getCents(
      invoice.total_amount ?? params.invoice_total ?? 0,
    );

    // Porción de VENTA reconocida, comparable con el total de la factura: el
    // total acreditado incluye la propina (pasivo, fuera de la factura) y se
    // infla con el DR 4175 del descuento (la factura va neta). Ni el monto del
    // pago (trae propina) ni total_credit sirven solos.
    // Reader: the account the engine posted to for each key (resolver).
    const codeOf = async (key: string) =>
      (
        await this.account_mapping_service.resolve({
          organization_id: params.organization_id,
          mapping_key: key,
          store_id: params.store_id,
        })
      )?.account_code ?? null;
    const [tip_code, ...discount_codes] = await Promise.all([
      codeOf('payment.received.tip_payable'),
      codeOf('payment.received.sales_discount'),
      codeOf('credit_sale.created.sales_discount'),
    ]);
    const discounts = new Set(discount_codes.filter(Boolean) as string[]);
    // r7 H5 (same type): a tip or discount line is also recognised by its ROLE
    // (the description the engine writes, the same texts since develop), so a
    // line that went to the suspense account (the resolver returns null) or
    // was posted before the merchant changed the mapping still counts.
    const isTipLine = (l: any) => {
      const description = String(l.description ?? '');
      return (
        (!!tip_code && l.account?.code === tip_code) ||
        (description.startsWith(SALE_LINE_ROLE.tip) &&
          !description.includes('(reversa)'))
      );
    };
    const isDiscountLine = (l: any) => {
      const description = String(l.description ?? '');
      return (
        discounts.has(String(l.account?.code ?? '')) ||
        SALE_LINE_ROLE.discounts.some((prefix) => description.startsWith(prefix))
      );
    };
    const recognized_payment_cents = sale_entries.reduce(
      (sum: bigint, entry: any) => {
        const lines = entry.accounting_entry_lines ?? [];
        const tip = lines
          .filter(isTipLine)
          .reduce((a: bigint, l: any) => a + getCents(l.credit_amount ?? 0), 0n);
        const discount = lines
          .filter(isDiscountLine)
          .reduce((a: bigint, l: any) => a + getCents(l.debit_amount ?? 0), 0n);
        return sum + getCents(entry.total_credit ?? 0) - tip - discount;
      },
      0n,
    );

    return {
      order_id,
      entry_ids: sale_entries.map((entry: any) => entry.id),
      recognized_cents,
      recognized_payment_cents,
      covered:
        sale_entries.length > 0 &&
        recognized_payment_cents + 1n >= invoice_cents,
    };
  }

  /**
   * QUI-1342 — value of a credit sale its new invoice has to book again: what
   * the credit notes of its previous invoices took out of the books and no
   * later invoice put back. `null` = nothing (the usual sale, or a re-issue to
   * another holder, whose note posts no entry).
   */
  private async creditSaleToBookAgain(
    invoice_id: number,
    organization_id: number,
    order_id: number,
    sold_cents: bigint,
  ): Promise<bigint | null> {
    const db: ReturnReader = this.prisma.withoutScope();
    if (!(await this.isBookedAsCreditSale(order_id, organization_id, db))) return null;
    const invoice = await db.invoices.findFirst({
      where: { id: invoice_id, organization_id },
      select: { total_amount: true, created_at: true },
    });
    const notes = await db.invoices.findMany({
      where: {
        organization_id,
        invoice_type: 'credit_note',
        status: 'accepted',
        // Same rule as `replacementOf`: the new invoice comes after the note.
        id: { lt: invoice_id },
        related_invoice: { order_id, organization_id, id: { lt: invoice_id } },
      },
      select: { id: true, created_at: true },
    });
    if (!invoice || !notes.length) return null;
    const standing = await this.creditSaleStanding(order_id, organization_id);
    if (!standing || standing.voided) return null;
    // A reactivated sale is back in the books: only what came later counts.
    const since = standing.since;
    const undone = since
      ? await this.notesUndoneByReactivation(order_id, organization_id, since)
      : [];
    const counts = (date: Date | null) =>
      (!since || !date || date >= since) &&
      (!invoice.created_at || !date || date <= invoice.created_at);
    const [invoices, refunds, return_orders, reductions] = await Promise.all([
      db.invoices.findMany({
        where: {
          order_id,
          organization_id,
          id: { lt: invoice_id },
          invoice_type: { in: [...AutoEntryService.SALE_RECOGNITION_INVOICE_TYPES] },
        },
        select: { id: true, created_at: true },
      }),
      db.refunds.findMany({
        where: { order_id, state: { notIn: ['failed', 'cancelled'] } },
        select: { id: true, created_at: true },
      }),
      db.return_orders.findMany({
        where: { related_order_id: order_id, organization_id },
        select: { id: true, created_at: true },
      }),
      db.order_events.findMany({
        where: { order_id, event_type: CREDIT_DEBT_REDUCED_EVENT },
        select: { id: true, created_at: true },
      }),
    ]);
    const idsOf = (rows: { id: number; created_at: Date | null }[]) =>
      rows.filter((row) => counts(row.created_at)).map((row) => row.id);
    const refund_ids = idsOf(refunds);
    const return_ids = idsOf(return_orders);
    const [reversals, booked] = await Promise.all([
      this.saleReversalEntries(
        organization_id,
        [
          {
            source_type: 'credit_note.accepted',
            ids: idsOf(notes).filter((id) => !undone.includes(id)),
          },
          { source_type: 'refund.completed', ids: refund_ids },
          { source_type: AutoEntryService.RETURNED_MONEY_DISCOUNT_SOURCE, ids: refund_ids },
          { source_type: AutoEntryService.RETURN_ORDER_REFUND_SOURCE, ids: return_ids },
          { source_type: CREDIT_SALE_REDUCED_SOURCE, ids: idsOf(reductions) },
        ],
        db,
      ),
      this.documentEntries(
        organization_id,
        [{ source_type: 'invoice.validated', ids: idsOf(invoices) }],
        db,
      ),
    ]);
    const total = (rows: SaleReversalEntry[]) =>
      rows.reduce((sum, row) => sum + row.sale_cents, 0n);
    const by_notes = total(
      reversals.filter((row) => row.source_type === 'credit_note.accepted'),
    );
    const billed_again = booked
      .flatMap((entry) => entry.lines)
      .reduce((sum, line) => sum + toCents(line.credit_amount), 0n);
    const invoice_cents = toCents(invoice.total_amount);
    const missing = invoice_cents - (sold_cents + billed_again - total(reversals));
    const own = [missing, by_notes, invoice_cents].reduce((a, b) => (a < b ? a : b));
    if (own <= RETURN_ROUNDING_CENTS) return null;
    return own + RETURN_ROUNDING_CENTS >= invoice_cents ? invoice_cents : own;
  }

  /**
   * La factura no genera asiento propio porque su venta ya está en el libro:
   * mismo estado terminal que usa la cuenta financiera
   * (`financial_account_already_recognized`), para que no quede `blocked`
   * pareciendo un asiento pendiente.
   */
  private async markInvoiceRecognizedElsewhere(
    invoice_id: number,
    organization_id: number,
  ) {
    const db = this.prisma.withoutScope();
    await db.invoices.updateMany({
      where: { id: invoice_id, organization_id },
      data: { accounting_status: 'not_applicable' },
    });
    await db.fiscal_transmissions.updateMany({
      where: { source_type: 'invoice', source_id: invoice_id, organization_id },
      data: { accounting_status: 'not_applicable' },
    });
  }

  /** Did `credit_sale.created` book the sale of this order (against 1305)? */
  private async isBookedAsCreditSale(
    order_id: number,
    organization_id: number,
    db: ReturnReader,
  ): Promise<boolean> {
    const entry = await db.accounting_entries.findFirst({
      where: {
        organization_id,
        source_type: 'credit_sale.created',
        source_id: order_id,
        status: 'posted',
      },
      select: { id: true },
    });
    return !!entry;
  }

  /**
   * Para una NC: ¿su factura de origen se omitió porque la venta la reconoció
   * `payment.received` (venta POS pagada)? Devuelve la orden. `null` ⇒ carril
   * histórico (CR 1305). Una venta a crédito (`credit_sale.created`) también
   * devuelve `null`: ahí la 1305 SÍ existe.
   *
   * R1: the lane is decided by the ORIGIN of the collection entry
   * (`recognizesSale`), never by the cash/bank account it debited. Entries
   * posted before a mapping moved (migration or Mapeos) hold the account the
   * keys used then, so matching by account code sent those notes to the
   * receivable lane, which the sale never debited.
   */
  private async findPosRecognizedSaleForCreditNote(
    credit_note_id: number,
    organization_id: number,
    _store_id?: number,
  ): Promise<{ order_id: number } | null> {
    const db = this.prisma.withoutScope();
    const note = await db.invoices.findFirst({
      where: { id: credit_note_id, organization_id },
      select: {
        related_invoice: {
          select: { order_id: true, accounting_status: true },
        },
      },
    });
    const original = (note as any)?.related_invoice;
    if (!original?.order_id || original.accounting_status !== 'not_applicable')
      return null;
    const order_id: number = original.order_id;

    if (await this.isBookedAsCreditSale(order_id, organization_id, db)) return null;

    const payments = await db.payments.findMany({
      where: { order_id },
      select: { id: true },
    });
    if (!payments.length) return null;
    const entries = await db.accounting_entries.findMany({
      where: {
        organization_id,
        source_type: 'payment.received',
        source_id: { in: payments.map((row) => row.id) },
        status: 'posted',
      },
      select: { id: true, source_type: true, description: true },
      orderBy: { id: 'asc' },
    });
    // r6 H1: the sale lane by origin, not by a class-4 credit (the revenue
    // may sit in the suspense account).
    return entries.some((entry) => AutoEntryService.recognizesSale(entry))
      ? { order_id }
      : null;
  }

  /**
   * ¿La NC es el espejo de una re-emisión nominativa
   * (`invoice-data-requests` → `credit_note_reissue`)? Sólo aplica cuando la
   * factura de origen NO contabilizó (`not_applicable`: su venta la reconoció
   * `payment.received` o `credit_sale.created`); si la factura de origen sí
   * posteó, NC + factura nueva contabilizan normal y el neto ya es una venta.
   *
   * Exige además que la NC reverse TODA su factura de origen y que la orden
   * tenga la SOLICITUD de datos que la originó, apuntando a esa factura (o sin
   * factura fijada):
   *   · `processing` — la conversión está en curso (la NC se emite y puede
   *     aceptarse antes de crear la factura nueva);
   *   · `completed` con `new_invoice_id` = una factura de venta vigente
   *     posterior a la de origen (la factura nominativa de ESA solicitud).
   * Una factura posterior cualquiera de la orden no basta.
   */
  private async isReissueMirrorCreditNote(
    credit_note_id: number,
    organization_id: number,
    credit_note_total: number,
  ): Promise<boolean> {
    const db = this.prisma.withoutScope();
    const note = await db.invoices.findFirst({
      where: { id: credit_note_id, organization_id },
      select: {
        related_invoice: {
          select: {
            id: true,
            order_id: true,
            total_amount: true,
            accounting_status: true,
          },
        },
      },
    });
    const original = (note as any)?.related_invoice;
    if (!original?.order_id || original.accounting_status !== 'not_applicable')
      return false;
    if (getCents(credit_note_total) + 1n < getCents(original.total_amount ?? 0))
      return false;
    const requests = await db.invoice_data_requests.findMany({
      where: {
        order_id: original.order_id,
        status: { in: ['processing', 'completed'] },
        OR: [{ invoice_id: null }, { invoice_id: original.id }],
      },
      select: { status: true, new_invoice_id: true },
    });
    if (requests.some((row: any) => row.status === 'processing')) return true;
    const reissued_ids = requests
      .filter(
        (row: any) =>
          row.status === 'completed' &&
          typeof row.new_invoice_id === 'number' &&
          row.new_invoice_id > original.id,
      )
      .map((row: any) => row.new_invoice_id as number);
    if (!reissued_ids.length) return false;
    const reissued = await db.invoices.findFirst({
      where: {
        organization_id,
        order_id: original.order_id,
        id: { in: reissued_ids },
        invoice_type: {
          in: [...AutoEntryService.SALE_RECOGNITION_INVOICE_TYPES],
        },
        status: { notIn: ['cancelled', 'voided', 'rejected'] },
      },
      select: { id: true },
    });
    return !!reissued;
  }

  /**
   * Σ de las reversas de venta posteadas para una orden: `refund.completed` de
   * sus `refunds` y `return_order.refund` de sus devoluciones (`return_orders`
   * con `related_order_id`). Cada uno en su propio espacio de ids, así que un
   * `refunds.id` nunca choca con un `return_orders.id`. Las reclasificaciones
   * posteriores a una NC tienen source_type propio y no cuentan.
   */
  private async sumPostedRefundEntries(
    order_id: number,
    organization_id: number,
  ): Promise<{ cents: bigint; entry_ids: number[] }> {
    const db = this.prisma.withoutScope();
    const [refunds, returns] = await Promise.all([
      db.refunds.findMany({ where: { order_id }, select: { id: true } }),
      db.return_orders.findMany({
        where: { related_order_id: order_id, organization_id },
        select: { id: true },
      }),
    ]);
    const sources = [
      ...(refunds.length
        ? [
            {
              source_type: 'refund.completed',
              source_id: { in: refunds.map((row: any) => row.id) },
            },
          ]
        : []),
      ...(returns.length
        ? [
            {
              source_type: AutoEntryService.RETURN_ORDER_REFUND_SOURCE,
              source_id: { in: returns.map((row: any) => row.id) },
            },
          ]
        : []),
    ];
    if (!sources.length) return { cents: 0n, entry_ids: [] };
    const entries = await db.accounting_entries.findMany({
      where: { organization_id, status: 'posted', OR: sources },
      select: { id: true, total_credit: true },
    });
    return {
      cents: entries.reduce(
        (sum: bigint, e: any) => sum + getCents(e.total_credit ?? 0),
        0n,
      ),
      entry_ids: entries.map((e: any) => e.id),
    };
  }

  /**
   * NC de venta POS ya posteadas para la orden (carril NC primero): devuelve
   * el total reversado y la cuenta de caja/banco que acreditaron. `null` si
   * ninguna NC tomó el carril, o si la venta fue a crédito (QUI-1280): esa NC
   * acreditó la 1305 y su carril es `ownSaleReversal`.
   */
  private async findPostedPosCreditNoteReversal(
    order_id: number,
    organization_id: number,
    transaction?: Prisma.TransactionClient,
  ): Promise<{
    cents: bigint;
    entry_ids: number[];
    cash_account_code: string;
    /** Posted before the grouping-account check (e.g. 1105): not postable today. */
    cash_account_is_grouping: boolean;
    /** The person said which refunds a note of the order includes (QUI-1370). */
    answered: boolean;
  } | null> {
    const db = transaction ?? this.prisma.withoutScope();
    const notes = await db.invoices.findMany({
      where: {
        organization_id,
        invoice_type: 'credit_note',
        related_invoice: { order_id, accounting_status: 'not_applicable' },
      },
      select: {
        id: true,
        status: true,
        refund_answers: { select: { id: true }, take: 1 },
      },
    });
    if (!notes.length) return null;
    if (await this.isBookedAsCreditSale(order_id, organization_id, db)) return null;
    const entries = await db.accounting_entries.findMany({
      where: {
        organization_id,
        source_type: 'credit_note.accepted',
        source_id: { in: notes.map((row: any) => row.id) },
        status: 'posted',
      },
      select: {
        id: true,
        total_credit: true,
        accounting_entry_lines: {
          select: {
            credit_amount: true,
            account: { select: { code: true, accepts_entries: true } },
          },
        },
      },
      orderBy: { id: 'asc' },
    });
    if (!entries.length) return null;
    const credit_line = (entries as any[])
      .flatMap((e) => e.accounting_entry_lines ?? [])
      .filter((l: any) => getCents(l.credit_amount ?? 0) > 0n)
      .sort((a: any, b: any) =>
        getCents(b.credit_amount) > getCents(a.credit_amount) ? 1 : -1,
      )[0];
    if (!credit_line?.account?.code) return null;
    return {
      cents: (entries as any[]).reduce(
        (sum: bigint, e: any) => sum + getCents(e.total_credit ?? 0),
        0n,
      ),
      entry_ids: (entries as any[]).map((e) => e.id),
      cash_account_code: String(credit_line.account.code),
      cash_account_is_grouping: credit_line.account.accepts_entries === false,
      answered: notes.some(
        (note) => note.status === 'accepted' && !!note.refund_answers?.length,
      ),
    };
  }

  /**
   * QUI-1370 — did the person say which refunds the credit notes of this order
   * include? Then a POS sale is reversed document by document, like any other,
   * instead of comparing the totals of the order. `credit_note_id` counts even
   * if its acceptance is not visible yet.
   */
  private async hasRefundAnswers(
    order_id: number,
    organization_id: number,
    credit_note_id: number,
  ): Promise<boolean> {
    const note = await this.prisma.withoutScope().invoices.findFirst({
      where: {
        organization_id,
        invoice_type: 'credit_note',
        related_invoice: { order_id, organization_id },
        refund_answers: { some: {} },
        OR: [{ status: 'accepted' }, { id: credit_note_id }],
      },
      select: { refund_answers: { select: { id: true }, take: 1 } },
    });
    return !!note?.refund_answers?.length;
  }

  private async ownSaleReversalForNote(
    credit_note_id: number,
    organization_id: number,
    pos_sale = false,
  ) {
    const note = await this.prisma.withoutScope().invoices.findFirst({
      where: { id: credit_note_id, organization_id },
      select: {
        related_invoice: { select: { order_id: true } },
      },
    });
    const order_id = note?.related_invoice?.order_id;
    if (!order_id) return null;
    return this.ownSaleReversal({
      organization_id,
      order_id,
      current: { kind: 'note', id: credit_note_id },
      pos_sale,
    });
  }

  /**
   * QUI-1280: runs one return document of the order at a time, so a credit note
   * and a refund posted at once do not both reverse the same sale. Without the
   * caller's `transaction`, a separate one only holds the lock: `run` keeps its
   * own writes, which are committed before the lock is released. If the lock
   * cannot be taken the entry is still posted: a missing entry is worse than
   * the unlikely overlap.
   */
  private async withOrderReturnLock<T>(
    order_id: number,
    transaction: Prisma.TransactionClient | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const lock = (tx: Prisma.TransactionClient) =>
      tx.$executeRaw`SELECT pg_advisory_xact_lock(${ORDER_RETURN_LOCK_KEY}::integer, ${order_id}::integer)`;
    if (transaction) {
      await lock(transaction);
      return run();
    }
    if (this.order_return_slots > 0) this.order_return_slots--;
    else await new Promise<void>((resolve) => this.order_return_queue.push(resolve));
    let running: Promise<T> | undefined;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await lock(tx);
          running = run();
          return running;
        },
        { maxWait: 10000, timeout: 30000 },
      );
    } catch (error) {
      // Already running: its own outcome counts, never a second run.
      if (running) return await running;
      this.logger.warn(
        `No se pudo tomar el candado de devoluciones de la orden #${order_id}: ` +
          `${error instanceof Error ? error.message : String(error)}; se contabiliza sin él.`,
      );
      return await run();
    } finally {
      // The slot goes straight to the next one in line.
      const next = this.order_return_queue.shift();
      if (next) next();
      else this.order_return_slots++;
    }
  }

  /** {@link postCreditNoteAccepted}, one return of the order at a time. */
  async onCreditNoteAccepted(
    data: Parameters<AutoEntryService['postCreditNoteAccepted']>[0],
  ) {
    const run = () => this.postCreditNoteAccepted(data);
    // Platform notes: `invoice_id` is not an `invoices.id`, and have no refunds.
    if (data.platform_transmission) return run();
    const note = await this.prisma.withoutScope().invoices.findFirst({
      where: { id: data.invoice_id, organization_id: data.organization_id },
      select: { related_invoice: { select: { order_id: true } } },
    });
    const order_id = note?.related_invoice?.order_id;
    return order_id ? this.withOrderReturnLock(order_id, undefined, run) : run();
  }

  /**
   * Credit note acceptance (nota crédito DIAN): mirror reversal of the sale
   * entry posted by `onInvoiceValidated`.
   *
   *   DR 4175 Devoluciones en Ventas (subtotal)
   *   DR 2408/2436/2412 tax liability per typed `tax_breakdown`
   *   CR 1305 Cuentas por Cobrar (total)
   *
   * Tax routing reuses `resolveTaxLines` with `side='debit'` so each fiscal
   * type reverses its own liability account (`credit_note.accepted.<type>_payable`).
   * Rows without a typed mapping (or breakdown-less events) fall back to the
   * IVA key, matching the `tax_type null → iva` contract of buildTaxBreakdown.
   */
  private async postCreditNoteAccepted(data: {
    invoice_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    subtotal: number;
    tax_amount: number;
    tax_breakdown?: TaxBreakdownItem[];
    total: number;
    user_id?: number;
    /** `invoice_id` is a platform `fiscal_transmissions.id` (see AutoEntryEventData). */
    platform_transmission?: boolean;
  }) {
    // L2: a credit note over a self-withholding invoice reverses its
    // autorretención, whatever happens to the sale below. QUI-1230: the mirror
    // note of a nominative re-issue posts no sale entry, but the original
    // invoice and the new one each booked their own autorretención.
    if (!data.platform_transmission) {
      await this.reverseSelfWithholdingForCreditNote(data);
    }

    // Factura de origen omitida porque su venta ya se reconoció en el carril POS
    // (`not_applicable`, ver findPriorSaleRecognition): la 1305 nunca se debitó,
    // así que la NC no puede acreditarla. Un solo carril reversa la venta por
    // orden — el primero que postea — y el otro se abstiene:
    //   · refund.completed ya posteado para la orden y cubre la NC ⇒ la NC NO
    //     postea (el refund ya reversó ingreso/impuestos y sacó el dinero).
    //   · si no ⇒ la NC reversa contra la cuenta de caja/banco que REALMENTE
    //     recibió el cobro (línea DR del asiento payment.received), y un
    //     refund.completed posterior de la orden sólo reclasifica esa cuenta
    //     contra su canal (ver onRefundCompleted).
    // Platform notes have no POS sale nor reissue mirror: both lookups read
    // `invoices` by id, which is not the transmission id.
    const pos_sale = data.platform_transmission
      ? null
      : await this.findPosRecognizedSaleForCreditNote(
      data.invoice_id,
      data.organization_id,
      data.store_id,
    );
    // Venta a crédito (factura de origen omitida por credit_sale.created)
    // re-emitida a nombre del cliente: la NC espejo no reversa nada. Postearla
    // (DR 4175 / CR 1305) dejaría ingreso y cartera en cero con la factura
    // nueva también omitida, y el cobro posterior llevaría la 1305 a negativo.
    if (
      !data.platform_transmission &&
      !pos_sale &&
      (await this.isReissueMirrorCreditNote(
        data.invoice_id,
        data.organization_id,
        data.total,
      ))
    ) {
      this.logger.log(
        `credit_note.accepted #${data.invoice_id}: NC espejo de re-emisión sobre ` +
          `una factura sin asiento propio; la venta sigue reconocida, sin asiento.`,
      );
      await this.markInvoiceRecognizedElsewhere(
        data.invoice_id,
        data.organization_id,
      );
      return {
        id: null,
        skipped: true,
        reason: 'reissue_mirror_credit_note',
      };
    }
    const answered =
      !!pos_sale &&
      (await this.hasRefundAnswers(pos_sale.order_id, data.organization_id, data.invoice_id));
    let standing_lane: OwnSaleReversal | null = null;
    if (pos_sale) {
      const refunded = await this.sumPostedRefundEntries(
        pos_sale.order_id,
        data.organization_id,
      );
      // QUI-1397: what the customer paid again is not returned any more.
      const db = this.prisma.withoutScope();
      const repaid: RepaidReturns =
        !answered && refunded.cents > 0n
          ? await this.orderRepaidReturns(data.organization_id, pos_sale.order_id, db)
          : { refunds: new Map(), current: false };
      for (const row of repaid.refunds.values()) refunded.cents -= row.gross;
      if (!answered && refunded.cents > 0n && refunded.cents + 1n >= getCents(data.total)) {
        this.logger.log(
          `credit_note.accepted #${data.invoice_id}: la orden #${pos_sale.order_id} ya ` +
            `reversó la venta en refund.completed [${refunded.entry_ids.join(', ')}]; ` +
            `la nota crédito no postea un segundo reverso.`,
        );
        await this.markInvoiceRecognizedElsewhere(
          data.invoice_id,
          data.organization_id,
        );
        return {
          id: null,
          skipped: true,
          reason: 'sale_reversal_already_posted_by_refund',
          covering_entry_ids: refunded.entry_ids,
        };
      }
      if (refunded.cents > 0n) {
        if (!answered) {
          standing_lane = await this.standingPosSaleLane(
            {
              organization_id: data.organization_id,
              order_id: pos_sale.order_id,
              note_id: data.invoice_id,
              note_cents: toCents(data.total),
            },
            repaid,
            db,
          );
          this.logger.warn(
            `credit_note.accepted #${data.invoice_id}: refund.completed de la orden ` +
              `#${pos_sale.order_id} [${refunded.entry_ids.join(', ')}] reversó ` +
              `${formatCents(refunded.cents)}, menos que la NC (${data.total}); ` +
              (standing_lane
                ? `se postea lo que queda de la venta: ${formatCents(standing_lane.own_cents)}.`
                : `se postea la NC completa: revisar reverso parcial duplicado.`),
          );
        }
      } else if (
        await this.isReissueMirrorCreditNote(
          data.invoice_id,
          data.organization_id,
          data.total,
        )
      ) {
        // Re-emisión nominativa (NC espejo + factura nueva de la misma orden)
        // sin dinero devuelto: la venta sigue viva y ya está en el libro por
        // payment.received. La NC no reversa nada y la factura nueva se omite
        // por findPriorSaleRecognition ⇒ efecto neto cero, caja intacta.
        this.logger.log(
          `credit_note.accepted #${data.invoice_id}: NC espejo de re-emisión de la ` +
            `orden #${pos_sale.order_id}; la venta sigue reconocida, sin asiento.`,
        );
        await this.markInvoiceRecognizedElsewhere(
          data.invoice_id,
          data.organization_id,
        );
        return {
          id: null,
          skipped: true,
          reason: 'reissue_mirror_credit_note',
        };
      }
    }

    // QUI-1361: cancelling the credit sale already reversed all that was left.
    const voided_sale =
      data.platform_transmission || pos_sale
        ? null
        : await this.voidedCreditSaleOfNote(data.invoice_id, data.organization_id);
    if (voided_sale) {
      this.logger.log(
        `credit_note.accepted #${data.invoice_id}: la cancelación de la venta a crédito ya ` +
          `reversó lo pendiente en [${voided_sale.id ?? 'bandeja'}]; la nota no postea un segundo reverso.`,
      );
      await this.markInvoiceRecognizedElsewhere(data.invoice_id, data.organization_id);
      return {
        id: null,
        skipped: true,
        reason: 'sale_reversal_already_posted_by_cancellation',
        covering_entry_ids: voided_sale.id == null ? [] : [voided_sale.id],
      };
    }

    // QUI-1231: an invoice that booked its own revenue has the same single lane,
    // and so does a credit sale (QUI-1280).
    const lane =
      data.platform_transmission || (pos_sale && !answered)
        ? standing_lane
        : await this.ownSaleReversalForNote(
            data.invoice_id,
            data.organization_id,
            answered,
          );
    if (lane?.own_cents === 0n) {
      this.logger.log(
        `credit_note.accepted #${data.invoice_id}: la devolución ya se reversó en ` +
          `[${lane.covering_entry_ids.join(', ')}]; la nota no postea un segundo reverso.`,
      );
      await this.markInvoiceRecognizedElsewhere(
        data.invoice_id,
        data.organization_id,
      );
      return {
        id: null,
        skipped: true,
        reason: 'sale_reversal_already_posted_by_refund',
        covering_entry_ids: lane.covering_entry_ids,
      };
    }

    const lines: (AutoEntryLine | null)[] = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'credit_note.accepted.sales_returns',
        'Devoluciones en Ventas (nota crédito)',
        data.subtotal,
        0,
        data.store_id,
      ),
      // Venta POS ya cobrada, sin refund: la NC NO saca dinero de caja. Queda
      // un saldo a favor del cliente (2805) que el refund.completed posterior
      // cruza (DR 2805 / CR canal real, ver onRefundCompleted).
      pos_sale
        ? this.resolveAccountLine(
            data.organization_id,
            'credit_note.accepted.customer_refund_payable',
            'Saldo a favor del cliente (nota crédito POS)',
            0,
            data.total,
            data.store_id,
          )
        : this.resolveAccountLine(
            data.organization_id,
            'credit_note.accepted.accounts_receivable',
            'Cuentas por Cobrar (reversa nota crédito)',
            0,
            data.total,
            data.store_id,
          ),
    ]);

    lines.push(
      ...(await this.resolveTaxLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        prefix: 'credit_note.accepted',
        suffix: 'payable',
        side: 'debit',
        total: data.tax_amount,
        breakdown: data.tax_breakdown,
        legacyKey: 'credit_note.accepted.iva_payable',
        label: NOTE_TAX_LINE,
        source_type: 'credit_note.accepted',
        source_id: data.invoice_id,
      })),
    );

    // Partly reversed by a refund: the note only books what is missing.
    let posted_lines = lines;
    const present = lines.filter((line): line is AutoEntryLine => !!line);
    const sumCents = (side: 'debit_amount' | 'credit_amount') =>
      present.reduce((sum, line) => sum + toCents(line[side]), 0n);
    // An incomplete or unbalanced note goes whole, so that its failure shows.
    if (
      lane &&
      present.length === lines.length &&
      sumCents('debit_amount') === sumCents('credit_amount')
    ) {
      posted_lines = [
        ...AutoEntryService.keepOwnPart(
          present.filter((line) => line.debit_amount > 0),
          lane,
        ),
        ...present
          .filter((line) => line.credit_amount > 0)
          .map((line) => ({ ...line, credit_amount: Number(formatCents(lane.own_cents)) })),
      ];
    }

    return this.createAutoEntry({
      source_type: 'credit_note.accepted',
      source_id: data.invoice_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: data.accounting_entity_id,
      description: `Credit note accepted #${data.invoice_id}`,
      lines: posted_lines,
      user_id: data.user_id,
      ...(data.platform_transmission
        ? { platform_transmission_id: data.invoice_id }
        : {}),
    });
  }

  /**
   * Support document acceptance: debit purchase/expense and deductible VAT,
   * credit supplier payable and withholding payable when applicable.
   *
   * QUI-1382: an adjustment note returns part of the purchase, so its entry is
   * the same one with debits and credits swapped.
   *
   * QUI-1421: with `purchase_order_id` the reception already booked inventory,
   * VAT and supplier, so only the withholding is left to post.
   */
  async onSupportDocumentAccepted(data: {
    invoice_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    subtotal: number;
    discount_amount?: number;
    tax_amount: number;
    withholding_amount?: number;
    withholding_breakdown?: WithholdingLine[];
    total: number;
    user_id?: number;
    is_adjustment_note?: boolean;
    /** Expense account chosen on the document; empty uses the mapping. */
    expense_account_code?: string | null;
    tax_breakdown?: TaxBreakdownItem[];
    /** Part of the document that lowers a payable already written off. */
    written_off_amount?: number;
    /** Purchase this document comes from, booked when it is received. */
    purchase_order_id?: number;
  }) {
    // r14 H1: an autorretención (`self`) never moves this document's counterparty balance.
    data = {
      ...data,
      withholding_breakdown: splitWithholdingByRole(data.withholding_breakdown).others,
    };
    // Only IVA is deductible, as in the VAT return: any other tax of the purchase
    // (INC) is part of its cost.
    const other_taxes = (data.tax_breakdown ?? [])
      .filter((item) => item.tax_type !== 'iva')
      .reduce((sum, item) => sum + Number(item.tax_amount || 0), 0);
    const deductible_vat = Math.max(
      0,
      roundCents(Number(data.tax_amount || 0) - other_taxes),
    );
    // The stored subtotal is already net of line discounts: the base comes from
    // the total so the entry balances with and without them.
    const purchase_base = Math.max(
      0,
      roundCents(Number(data.total || 0) - deductible_vat),
    );
    const debit = (amount: number): [number, number] =>
      data.is_adjustment_note ? [0, amount] : [amount, 0];
    const credit = (amount: number): [number, number] =>
      data.is_adjustment_note ? [amount, 0] : [0, amount];
    const [expense_debit, expense_credit] = debit(purchase_base);

    // Typed breakdown (Block C1) takes precedence over the scalar amount: it
    // splits the single 2365 credit into per-type liability lines (2365/2367/
    // 2368) and uses its summed amount to reduce accounts payable.
    const has_breakdown =
      !!data.withholding_breakdown && data.withholding_breakdown.length > 0;
    const breakdown_total = has_breakdown
      ? data.withholding_breakdown!.reduce(
          (sum, l) => sum + Number(l.amount || 0),
          0,
        )
      : 0;
    const withholding = has_breakdown
      ? breakdown_total
      : Math.max(0, Number(data.withholding_amount || 0));
    const on_purchase = !!data.purchase_order_id && !data.is_adjustment_note;
    if (on_purchase && withholding <= 0) {
      await this.markInvoiceRecognizedElsewhere(
        data.invoice_id,
        data.organization_id,
      );
      return null;
    }
    // What the supplier is owed for the document; for a purchase, what the
    // withholding takes out of the debt the reception booked.
    const net_payable = on_purchase
      ? withholding
      : Math.max(0, Number(data.total || 0) - withholding);
    const payable_side = on_purchase ? debit : credit;
    // The write-off already took this part out of the supplier payable and into
    // income: the note takes it back from that income, not from the payable again.
    const written_off = Math.min(
      net_payable,
      Math.max(0, Number(data.written_off_amount || 0)),
    );
    const accounts_payable = roundCents(net_payable - written_off);
    const lines: (AutoEntryLine | null)[] = await Promise.all([
      ...(on_purchase
        ? []
        : [
            this.resolveEntityOrMappingLine({
              org_id: data.organization_id,
              entity_account_code: data.expense_account_code,
              accounting_entity_id: data.accounting_entity_id,
              rule: VENDOR_SUPPORT_DOCUMENT_ACCOUNT_RULE,
              mapping_key: 'support_document.accepted.expense',
              description: 'Support Document Purchase/Expense',
              debit_amount: expense_debit,
              credit_amount: expense_credit,
              store_id: data.store_id,
              source_id: data.invoice_id,
            }),
          ]),
      ...(accounts_payable > 0 || written_off === 0
        ? [
            this.resolveAccountLine(
              data.organization_id,
              'support_document.accepted.accounts_payable',
              'Accounts Payable',
              ...payable_side(accounts_payable),
              data.store_id,
            ),
          ]
        : []),
    ]);

    if (written_off > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'ap.write_off.other_income',
          'Otros Ingresos (reversa castigo CxP)',
          ...payable_side(written_off),
          data.store_id,
        ),
      );
    }

    if (deductible_vat > 0 && !on_purchase) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'support_document.accepted.vat_deductible',
          'Deductible VAT',
          ...debit(deductible_vat),
          data.store_id,
        ),
      );
    }

    if (has_breakdown) {
      // Per-type withholding credits (practiced → liability credit).
      lines.push(
        ...(await this.resolveWithholdingLines({
          organization_id: data.organization_id,
          store_id: data.store_id,
          breakdown: data.withholding_breakdown,
          side: data.is_adjustment_note ? 'debit' : 'credit',
          source_id: data.invoice_id,
        })),
      );
    } else if (withholding > 0) {
      // Legacy scalar path (back-compat): single 2365 credit.
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'support_document.accepted.withholding_payable',
          'Withholding Payable',
          ...credit(withholding),
          data.store_id,
        ),
      );
    }

    return this.createAutoEntry({
      source_type: 'support_document.accepted',
      source_id: data.invoice_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: data.accounting_entity_id,
      description: data.is_adjustment_note
        ? `Support document adjustment note accepted #${data.invoice_id}`
        : `Support document accepted #${data.invoice_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * Medio de pago CANÓNICO (`system_payment_methods.name`, que es estable y no
   * lo edita el tenant) → mapping key de la cuenta que recibe el dinero.
   *
   * Es el mismo patrón explícito que `resolveRefundCreditKey` ya usa bien: un
   * switch declarado, no una comparación de substrings sobre una etiqueta que
   * cualquiera puede renombrar.
   *
   * Todas las keys de este mapa YA EXISTEN en `DEFAULT_ACCOUNT_MAPPINGS` — esta
   * generalización no introduce ninguna key nueva, así que no hay que
   * re-sincronizar las etiquetas del
   * frontend (el trío que el skill `vendix-auto-entries` advierte que ya está
   * desalineado).
   */
  private static readonly PAYMENT_METHOD_MAPPING_KEYS: Record<string, string> =
    {
      cash: 'payment.received.cash', // 1105 Caja
      cash_on_delivery: 'payment.received.cash', // 1105 — el repartidor recibe efectivo
      bank_transfer: 'payment.received.bank', // 1110 Bancos
      stripe_card: 'payment.received.bank', // 1110
      paypal: 'payment.received.bank', // 1110
      payment_vouchers: 'payment.received.bank', // 1110
      wompi: 'payment.received.wompi', // 1110 (key propia para override)
      addi: 'payment.received.bank', // 1110 — Addi le consigna a la tienda
      wallet: 'wallet.debit.customer_advance', // 2805 — drena el anticipo, no es caja
    };

  /**
   * Aliases para RECUPERAR el código canónico cuando lo único que llega es una
   * ETIQUETA legible.
   *
   * Por qué hace falta: los emisores (`payments.service.ts`,
   * `table-sessions.service.ts`, …) mandan hoy
   * `store_payment_method.system_payment_method.display_name` — o sea
   * "Efectivo", "Wompi (Nequi, PSE, Tarjetas, Bancolombia)", "Pago Contra
   * Entrega". Ese texto es EDITABLE por el tenant vía
   * `store_payment_methods.display_name`, que es exactamente la fragilidad que
   * esta tabla acota: mientras la etiqueta siga siendo reconocible, la cuenta no
   * se mueve; y cuando deja de serlo, se cae al comportamiento histórico en vez
   * de a una cuenta arbitraria.
   *
   * EL ORDEN IMPORTA: `cash_on_delivery` va ANTES que `cash` porque "Cash on
   * Delivery" contiene "cash" y se lo llevaría el patrón equivocado.
   */
  private static readonly PAYMENT_METHOD_ALIASES: ReadonlyArray<
    readonly [RegExp, string]
  > = [
    [/contra\s*entrega|contraentrega|cash[\s_-]*on[\s_-]*delivery|\bcod\b/, 'cash_on_delivery'],
    [/wompi|nequi|\bpse\b|bancolombia/, 'wompi'],
    [/\baddi\b/, 'addi'],
    [/wallet|monedero|prepago|saldo\s*a\s*favor/, 'wallet'],
    [/\befectivo\b|\bcash\b/, 'cash'],
    [/transferencia|^transfer$|bank[\s_-]*transfer|consignaci/, 'bank_transfer'],
    [/paypal/, 'paypal'],
    [/stripe|tarjeta|\bcard\b|cr[eé]dito|d[eé]bito/, 'stripe_card'],
    // La etiqueta visible de `payment_vouchers` es ahora "Datáfono" (llega ya
    // sin tilde: "datafono"). Va DESPUÉS de `stripe_card`, que no la captura.
    [/voucher|bono|datafono/, 'payment_vouchers'],
  ];

  /**
   * Normaliza un medio de pago a su código canónico. Acepta tanto el código ya
   * canónico (`cash`, `wompi`, …) como la etiqueta legible. Devuelve `null`
   * cuando no reconoce nada — el llamador decide el fallback.
   */
  private normalizePaymentMethodCode(raw?: string | null): string | null {
    if (!raw) return null;
    const norm = raw
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '') // quita tildes: "Crédito" → "credito"
      .toLowerCase()
      .trim();
    if (!norm) return null;

    if (AutoEntryService.PAYMENT_METHOD_MAPPING_KEYS[norm]) return norm;

    for (const [pattern, code] of AutoEntryService.PAYMENT_METHOD_ALIASES) {
      if (pattern.test(norm)) return code;
    }
    return null;
  }

  /**
   * Resuelve la mapping key de la cuenta que recibe el dinero, por SWITCH
   * explícito sobre el medio de pago canónico.
   *
   * Reemplaza la comparación por substrings (`includes('cash') ||
   * includes('efectivo')`) que decidía la contabilidad a partir de una etiqueta
   * renombrable: bastaba con que un tenant llamara "Contado" a su método de
   * efectivo para que el dinero empezara a entrar en Bancos, en silencio.
   *
   * DOS CORRECCIONES DELIBERADAS DE COMPORTAMIENTO (antes caían en 1110 Bancos
   * porque su etiqueta no contenía "cash" ni "efectivo"):
   *   · `cash_on_delivery` → 1105 Caja. El repartidor recibe efectivo; nunca
   *     entró a un banco.
   *   · `wallet` → 2805 Anticipos de Clientes. Pagar con saldo prepago no
   *     ingresa dinero: DRENA un pasivo que el cliente ya había pagado antes.
   *     Contabilizarlo como banco duplicaba el ingreso de caja.
   *     OJO al solaparse con `onWalletDebited` (evento `wallet.debited`), que
   *     postea DR 2805 / CR ingresos por su cuenta. Hoy ese evento SÓLO lo
   *     emite `wallet.service.ts` en un ajuste manual de saldo, no en un cobro
   *     de POS/checkout, así que no hay doble conteo — pero si alguien cablea
   *     `wallet.debited` al flujo de pago, los dos caminos escribirían el mismo
   *     asiento y hay que dejar UNO solo.
   * El resto de los medios conocidos resuelven a la MISMA cuenta que antes
   * (1105 efectivo / 1110 lo demás), así que no hay reclasificación masiva.
   *
   * Fallback idéntico al histórico cuando la etiqueta no se reconoce: sin dato
   * ⇒ Caja; con dato irreconocible ⇒ Bancos.
   */
  private resolveCashBankKey(
    payment_method?: string,
    /**
     * r14 H14 — document that is booking the payment. When the label is not
     * recognised and the money goes to Bancos, a notice is left in the
     * accounting tray (best-effort) so the fallback is never silent.
     */
    notice?: {
      organization_id: number;
      store_id?: number | null;
      source_type: string;
      source_id?: number | null;
    },
  ): string {
    const canonical = this.normalizePaymentMethodCode(payment_method);
    if (canonical) {
      return AutoEntryService.PAYMENT_METHOD_MAPPING_KEYS[canonical];
    }
    if (payment_method && notice) {
      void Promise.resolve(
        this.entry_failure_service.recordSkip({
          organization_id: notice.organization_id,
          store_id: notice.store_id ?? null,
          source_type: fitNoticeType(notice.source_type, '.payment_method'),
          source_id: notice.source_id ?? null,
          cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
          detail:
            `el medio de pago «${payment_method}» del documento ${notice.source_type} ` +
            `#${notice.source_id ?? '?'} no es uno que el sistema reconozca; el dinero se ` +
            `registró en Bancos (payment.received.bank). Revisa el medio de pago de la tienda ` +
            `y, si corresponde, reclasifica el asiento.`,
        }),
      ).catch(() => undefined);
    }
    return payment_method
      ? 'payment.received.bank'
      : 'payment.received.cash';
  }

  /**
   * payment.received:
   * - WITH invoice: Debit Cash/Bank, Credit Accounts Receivable (invoice already recognized revenue)
   * - WITHOUT invoice (POS direct sale): Debit Cash/Bank, Credit Revenue + VAT + Shipping Income if applicable
   *
   * Plan Despacho Economía — FASE 4 paso 15. Cierra el gap diagnosticado en el
   * comentario previo: cuando el pago POS directo tiene `shipping_cost > 0` y
   * SIN factura, se acredita también el ingreso de flete en cuenta 414505
   * para que el guard de balance cuadre.
   */
  async onPaymentReceived(data: {
    financial_account_id?: number;
    payment_id: number;
    organization_id: number;
    store_id?: number;
    order_id?: number;
    order_number?: string;
    payment_method?: string;
    amount: number;
    subtotal_amount?: number;
    tax_amount?: number;
    /**
     * Plan Despacho Economía — FASE 4 paso 15. Monto del flete. Se acredita
     * como CR separado en 414505 cuando NO hay factura asociada (POS directo
     * con `order.shipping_cost > 0`).
     */
    shipping_amount?: number;
    tax_breakdown?: TaxBreakdownItem[];
    withholding_breakdown?: WithholdingLine[];
    discount_amount?: number;
    /**
     * GAP-6 — propina (sin IVA). El DR caja ya la incluye (amount = grand_total
     * con propina); esta línea CR pasivo custodio la equilibra. Solo aplica en
     * la rama sin factura (venta POS directa).
     */
    tip_amount?: number;
    user_id?: number;
    /**
     * Route (planilla) collection of an invoiced COD order: the customer's
     * withholding settles part of the receivable, so the invoiced branch also
     * books DR retención and credits CxC for cash + withholding. Other callers
     * keep ignoring the withholding on invoiced orders.
     */
    route_collection?: boolean;
    /**
     * QUI-1311 — cobro de una orden sin ítems activos: `bookEmptiedOrderPayment`
     * ya decidió, con la orden bloqueada, que la venta no está facturada (un
     * borrador no cuenta). Sus montos se asientan como venta directa.
     */
    emptied_order?: boolean;
    /**
     * Snapshot del cliente que paga. El emisor ya tiene `order.customer_id`
     * en scope (ver payments.service.ts) — PROHIBIDO resolverlo aquí.
     */
    customer?: { id: number; name?: string; tax_id?: string };
  }) {
    // r14 H1: an autorretención (`self`) never moves this document's counterparty balance.
    data = {
      ...data,
      withholding_breakdown: splitWithholdingByRole(data.withholding_breakdown).others,
    };
    if (data.financial_account_id) {
      const financial_entry = await this.createAutoEntry({
        source_type: 'payment.received', source_id: data.payment_id,
        organization_id: data.organization_id, store_id: data.store_id,
        financial_account_id: data.financial_account_id, financial_event: 'payment',
        financial_customer: data.customer ? { ...data.customer, type: 'customer' } : undefined,
        description: `Financial account payment #${data.payment_id}`, lines: [], user_id: data.user_id,
        ...this.paidAdvance(data),
      });
      await this.carryPaidAdvance(data, financial_entry);
      return financial_entry;
    }
    // QUI-1160: el cobro de una venta de $0 (servicio «Sin costo») no mueve
    // dinero ni reconoce ingreso. Sin esta salida `createAutoEntry` posteaba
    // un asiento con todas sus líneas en cero (solo filtra líneas null). Un
    // cupón del 100 % NO entra aquí: trae subtotal y descuento, y su asiento
    // (DR descuento / CR ingreso) se conserva tal cual.
    const withheld_total = (data.withholding_breakdown ?? []).reduce(
      (sum, line) => sum + Math.max(0, Number(line.amount || 0)),
      0,
    );
    const has_value = [
      data.amount,
      data.subtotal_amount,
      data.tax_amount,
      data.discount_amount,
      data.shipping_amount,
      data.tip_amount,
      withheld_total,
    ].some((value) => Number(value || 0) > 0);
    if (!has_value) {
      await this.entry_failure_service.recordSkip({
        organization_id: data.organization_id,
        store_id: data.store_id,
        source_type: 'payment.received',
        source_id: data.payment_id,
        cause: 'SKIPPED_ZERO_AMOUNT',
        detail:
          `Cobro de $0 del pago #${data.payment_id}` +
          `${data.order_number ? ` (orden ${data.order_number})` : ''}: venta sin costo, no hay dinero ni ingreso que asentar.`,
        event_payload: data,
      });
      return null;
    }
    const customer_third_party: AutoEntryThirdParty | undefined = data.customer
      ? {
          id: data.customer.id,
          type: 'customer',
          name: data.customer.name,
          tax_id: data.customer.tax_id,
        }
      : undefined;

    // Check if this payment's order has an associated invoice. Criterio
    // compartido con `OrderFlowService` (no retener en un cobro que cae aquí).
    const branch = await resolvePaymentInvoiceBranch(this.prisma, {
      order_id: data.emptied_order ? null : data.order_id,
      organization_id: data.organization_id,
    });
    const { has_real_invoice, has_credit_sale } = branch;
    // QUI-1397: it pays again what a refund took out of the sale, not the invoice.
    const has_invoice =
      branch.has_invoice &&
      !(
        !has_credit_sale &&
        data.order_id &&
        (await this.booksReturnedSaleAgain({
          organization_id: data.organization_id,
          order_id: data.order_id,
          payment_id: data.payment_id,
          cents: toCents(data.amount) + toCents(withheld_total),
        }))
      );

    const payment_desc = data.payment_method
      ? `Pago ${data.payment_method}`
      : 'Pago recibido';
    const order_ref = data.order_number ? ` - Orden ${data.order_number}` : '';

    const cash_bank_key = this.resolveCashBankKey(data.payment_method, {
      organization_id: data.organization_id,
      store_id: data.store_id,
      source_type: 'payment.received',
      source_id: data.payment_id,
    });
    let lines: (AutoEntryLine | null)[];

    if (has_invoice) {
      // Invoice exists: Debit Cash/Bank, Credit AR (invoice.validated already recognized revenue+IVA)
      // La propina NO está en la factura (ni en su 1305): con factura, la
      // porción de propina del cobro va a su pasivo y la 1305 sólo cruza la
      // venta. Sin esto la 1305 queda negativa por la propina. Si la venta la
      // reconoció `credit_sale.created`, la propina ya está en su 1305 y en el
      // pasivo: el cobro cruza la 1305 completa.
      const collection_tip = has_real_invoice && !has_credit_sale
        ? Math.min(
            Math.max(0, Number(data.tip_amount || 0)),
            Number(data.amount || 0),
          )
        : 0;
      const route_withholding_lines = data.route_collection
        ? await this.resolveWithholdingLines({
            organization_id: data.organization_id,
            store_id: data.store_id,
            breakdown: data.withholding_breakdown,
            side: 'debit',
            source_id: data.payment_id,
          })
        : [];
      const route_withholding_total = data.route_collection
        ? Math.round(
            (data.withholding_breakdown ?? []).reduce(
              (sum, w) => sum + Math.max(Number(w.amount || 0), 0),
              0,
            ) * 100,
          ) / 100
        : 0;
      lines = await Promise.all([
        this.resolveAccountLine(
          data.organization_id,
          cash_bank_key,
          `${payment_desc}${order_ref}`,
          data.amount,
          0,
          data.store_id,
        ),
        ...route_withholding_lines,
        this.resolveAccountLine(
          data.organization_id,
          'payment.received.accounts_receivable',
          `${RECEIVABLE_COLLECTION_LINE}${order_ref}`,
          0,
          Math.round(
            (Number(data.amount) - collection_tip + route_withholding_total) *
              100,
          ) / 100,
          data.store_id,
          customer_third_party,
        ),
        ...(collection_tip > 0
          ? [
              this.resolveAccountLine(
                data.organization_id,
                'payment.received.tip_payable',
                `Propina por pagar${order_ref}`,
                0,
                collection_tip,
                data.store_id,
              ),
            ]
          : []),
      ]);
    } else {
      // No invoice (POS direct sale): Debit Cash/Bank + Discount, Credit Revenue + VAT + Shipping Income.
      const tax = Number(data.tax_amount || 0);
      const discount = Number(data.discount_amount || 0);
      // Plan Despacho Economía — FASE 4 paso 15. El subtotal ya viene sin flete;
      // el flete se acredita como línea separada en 414505.
      const shipping_amount = Math.max(0, Number(data.shipping_amount || 0));
      const subtotal =
        data.subtotal_amount != null
          ? Number(data.subtotal_amount)
          : data.amount + discount - tax - shipping_amount; // fallback

      lines = [
        await this.resolveAccountLine(
          data.organization_id,
          cash_bank_key,
          `${payment_desc}${order_ref}`,
          data.amount,
          0,
          data.store_id,
        ),
        // DR descuento (4175), CR ingreso, CR flete y CR impuestos tipados.
        ...(await this.resolveDirectSaleLines({
          organization_id: data.organization_id,
          store_id: data.store_id,
          order_id: data.order_id,
          order_ref,
          subtotal,
          discount,
          shipping_amount,
          tax,
          tax_breakdown: data.tax_breakdown,
          source_type: 'payment.received',
          source_id: data.payment_id,
        })),
      ];

      // Caso 2 (retenido) on POS-direct sale (QUI-576, decisión 1-dic-2026):
      // the POS collects the NET (`data.amount` = porción bruta − retención del
      // tramo, ver `processPosPaymentTransaction`), while the sale share
      // (subtotal/IVA/flete/propina) is the GROSS portion of this leg. The
      // withheld amount is an advance-tax asset (1355xx), so
      // DR caja (neto) + DR 1355 (retención) = CR ingreso + CR IVA (bruto).
      lines.push(
        ...(await this.resolveWithholdingLines({
          organization_id: data.organization_id,
          store_id: data.store_id,
          breakdown: data.withholding_breakdown,
          side: 'debit',
          source_id: data.payment_id,
        })),
      );

      // GAP-6 — Propina (tip): pasivo custodio, SIN IVA, NO ingreso. El DR caja
      // ya incluye la propina (amount = grand_total con tip), por lo que sin
      // esta línea CR el asiento NO cuadraría por el monto del tip y el guard de
      // balance (Math.abs(debit-credit) > 0.001) lanzaría, revirtiendo el pago.
      // Balance: DR(caja=subtotal+iva-desc+tip) + DR(desc) = CR(ingreso=subtotal)
      //          + CR(iva) + CR(tip). Cuenta por defecto: 238005 "Acreedores
      //          Varios" (pasivo custodio, no toca P&L). Mapping key
      //          `payment.received.tip_payable` — dual-source (const + seed).
      const tip = Number(data.tip_amount || 0);
      if (tip > 0) {
        lines.push(
          await this.resolveAccountLine(
            data.organization_id,
            'payment.received.tip_payable',
            `Propina por pagar${order_ref}`,
            0,
            tip,
            data.store_id,
          ),
        );
      }
    }

    // The «Venta POS» text is the lane marker read by `recognizesSale`.
    const description = has_invoice
      ? `${RECEIVABLE_COLLECTION_ENTRY} - Pago #${data.payment_id}${order_ref}`
      : `${AutoEntryService.POS_SALE_ENTRY_DESCRIPTION_PREFIX}${data.payment_id}${order_ref}`;

    const entry = await this.createAutoEntry({
      source_type: 'payment.received',
      source_id: data.payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(has_invoice &&
        branch.receivable_entity_id != null && {
          accounting_entity_id: branch.receivable_entity_id,
        }),
      description,
      lines,
      user_id: data.user_id,
      ...this.paidAdvance(data),
    });
    await this.carryPaidAdvance(data, entry);
    return entry;
  }

  // ===== ANTICIPOS DE CLIENTES ENTRE LIBROS (QUI-1451) =====

  /**
   * Lo que el asiento de este cobro guarda en la bandeja si falla, para repetir su
   * traslado. Vacío si no se pagó con saldo a favor.
   */
  private paidAdvance(data: PaidAdvance): Pick<AutoEntryEventData, 'paid_advance'> {
    if (this.resolveCashBankKey(data.payment_method) !== 'wallet.debit.customer_advance') {
      return {};
    }
    const { payment_id, organization_id, store_id, payment_method, amount, customer, user_id } =
      data;
    return {
      paid_advance: {
        payment_id,
        organization_id,
        store_id,
        payment_method,
        amount: Number(amount),
        customer,
        user_id,
      },
    };
  }

  /**
   * El asiento de un documento quedó al reintentarlo desde la bandeja: falta el
   * traslado entre libros que sigue a ese asiento. Cada traslado se registra una
   * sola vez, así que repetirlo no duplica. Lanza si no puede leer los saldos: la
   * fila sigue abierta y se reintenta.
   */
  async carryAfterRetry(
    event: AutoEntryEventData,
    entry: { accounting_entity_id?: number | null; created_at?: Date | null },
  ): Promise<void> {
    const { organization_id, source_id, user_id } = event;
    if (event.paid_advance) await this.movePaidAdvance(event.paid_advance, entry);
    if (event.debited_wallet) await this.carryDebitedWallet(event.debited_wallet, entry);
    if (event.source_type === 'payroll.approved') {
      await this.moveDeductedAdvances({ organization_id, user_id, payroll_run_id: source_id });
    }
    if (event.source_type === 'employee_advance.delivered') {
      await this.moveDeductedAdvances({ organization_id, user_id, advance_id: source_id });
    }
  }

  /** {@link movePaidAdvance} sin lanzar: el cobro ya quedó registrado. */
  private async carryPaidAdvance(
    data: PaidAdvance,
    entry: { accounting_entity_id?: number | null } | null | undefined,
  ): Promise<void> {
    try {
      await this.movePaidAdvance(data, entry);
    } catch (error) {
      this.logger.error(
        `Could not carry the customer advance of payment #${data.payment_id} between books: ${(error as Error).message}`,
      );
    }
  }

  /**
   * El cliente paga con dinero que está en otro libro: una venta nueva con lo que
   * quedó en el de antes, o una venta a crédito de antes con lo que recargó
   * después. Vale en los dos sentidos del cambio de modo. Se traslada esa parte,
   * así ambos quedan sin saldo por ese anticipo.
   */
  private async movePaidAdvance(
    data: PaidAdvance,
    entry: { accounting_entity_id?: number | null } | null | undefined,
  ): Promise<void> {
    const to_entity_id = entry?.accounting_entity_id;
    if (
      !to_entity_id ||
      !data.store_id ||
      this.resolveCashBankKey(data.payment_method) !== 'wallet.debit.customer_advance'
    ) {
      return;
    }
    const { organization_id, store_id, payment_id } = data;
    const common = {
      organization_id,
      store_id,
      to_entity_id,
      customer: data.customer ? { ...data.customer, type: 'customer' as const } : undefined,
      user_id: data.user_id,
    };
    const db = this.prisma.withoutScope();
    if (!(await hasPreviousBooks(db, organization_id))) return;
    // El anticipo de una reserva o sesión sabe en qué libro entró.
    const deposit = await db.service_deposits.findFirst({
      where: { payment_id, store_id },
      select: { booking_id: true, session_id: true },
    });
    if (deposit) {
      const from_entity_id = await serviceDepositEntityId(db, {
        organization_id,
        store_id,
        ...deposit,
      });
      if (from_entity_id == null) return;
      await this.carryAdvance({
        ...common,
        from_entity_id,
        amount: Number(data.amount),
        source: 'customer_advance',
        source_id: payment_id,
        reference: `pago #${payment_id}`,
      });
      return;
    }
    const spend = await walletSpendByBook(db, {
      organization_id,
      store_id,
      usage: { payment_id },
    });
    // La parte que ya está en el libro del cobro no se traslada. Con una venta a
    // crédito de antes, la que se traslada es la del libro vigente.
    for (const part of spend?.parts ?? []) {
      await this.carryAdvance({
        ...common,
        from_entity_id: part.entity_id,
        amount: part.amount,
        source: 'wallet',
        source_id: spend!.wallet_transaction_id,
        reference: `pago #${payment_id}`,
      });
    }
  }

  /** Pasa un anticipo de un cliente (2805) de un libro a otro ({@link carryBetweenBooks}). */
  private async carryAdvance(data: {
    organization_id: number;
    store_id: number;
    from_entity_id: number;
    to_entity_id: number;
    amount: number;
    source: 'customer_advance' | 'credit_surplus' | 'wallet' | 'lodging';
    source_id: number;
    reference: string;
    customer?: AutoEntryThirdParty;
    user_id?: number;
  }): Promise<void> {
    await this.carryBetweenBooks({
      ...data,
      concept: 'Anticipo del cliente',
      balances: [
        {
          key: 'wallet.debit.customer_advance',
          label: 'Anticipo',
          amount: data.amount,
          third_party: data.customer,
        },
      ],
    });
  }

  /**
   * Pasa saldos de un libro a otro de la misma empresa, contra las cuentas entre
   * vinculados, para que lo que los usa los encuentre en su propio libro.
   * - Un pasivo (anticipo de cliente, prestaciones, proveedores): DR pasivo / CR
   *   por pagar donde estaba; DR por cobrar / CR pasivo donde se usa.
   * - Un activo (`asset`: anticipo a proveedor): DR por cobrar / CR activo donde
   *   estaba; DR activo / CR por pagar donde se usa.
   */
  private async carryBetweenBooks(data: {
    organization_id: number;
    store_id?: number;
    from_entity_id: number;
    /** Tienda del libro de donde sale; por defecto, la del documento. */
    from_store_id?: number;
    to_entity_id: number;
    source: string;
    source_id: number;
    reference: string;
    concept: string;
    asset?: boolean;
    balances: Array<{
      key: string;
      label: string;
      amount: number;
      third_party?: AutoEntryThirdParty;
      /** Cuenta donde está de verdad el saldo en el libro de donde sale. */
      from_account?: AdvanceDeliveryAccount;
    }>;
    /** Tienda de las líneas donde entra, si el documento no es de una tienda. */
    to_line_store_id?: number;
    /**
     * Día del documento que usa el saldo; sin él, hoy. Un lado cuyo mes ya está
     * cerrado en su libro se registra hoy, para que no quede sin trasladar.
     */
    entry_date?: Date | null;
    user_id?: number;
  }): Promise<void> {
    const { organization_id, store_id, reference, concept } = data;
    const balances = data.balances.filter((balance) => balance.amount > 0);
    if (data.from_entity_id === data.to_entity_id || balances.length === 0) return;
    const total =
      Math.round(balances.reduce((sum, balance) => sum + balance.amount, 0) * 100) / 100;
    const leg = async (out: boolean): Promise<AutoEntryEventData> => {
      const leg_store_id = out ? (data.from_store_id ?? store_id) : store_id;
      // El saldo sale por el lado contrario al suyo y entra por el suyo.
      const debits_balance = out !== !!data.asset;
      const line = (
        key: string,
        description: string,
        amount: number,
        debit: boolean,
        third_party?: AutoEntryThirdParty,
      ) =>
        this.resolveAccountLine(
          organization_id,
          key,
          description,
          debit ? amount : 0,
          debit ? 0 : amount,
          leg_store_id,
          third_party,
        );
      const own = balances.map(({ key, label, amount, third_party, from_account }) => {
        const description = `${label} ${out ? 'trasladado' : 'recibido'} - ${reference}`;
        return out && from_account
          ? {
              ...from_account,
              description,
              debit_amount: debits_balance ? amount : 0,
              credit_amount: debits_balance ? 0 : amount,
              third_party,
            }
          : line(key, description, amount, debits_balance, third_party);
      });
      const between = debits_balance
        ? line('intercompany_transfer.received.payable', `Por pagar entre libros de la empresa - ${reference}`, total, false)
        : line('intercompany_transfer.shipped.receivable', `Por cobrar entre libros de la empresa - ${reference}`, total, true);
      const lines = await Promise.all(debits_balance ? [...own, between] : [between, ...own]);
      const line_store_id = out ? undefined : data.to_line_store_id;
      const accounting_entity_id = out ? data.from_entity_id : data.to_entity_id;
      const closed =
        data.entry_date &&
        (await findClosedPeriodCovering(this.prisma.withoutScope(), {
          organization_id,
          accounting_entity_id,
          date: data.entry_date,
        }));
      return {
        source_type: `${data.source}.${out ? 'carried_out' : 'carried_in'}`,
        source_id: data.source_id,
        organization_id,
        store_id: leg_store_id,
        accounting_entity_id,
        // Siempre con día: si espera en la bandeja, no toma el del reintento (QUI-1419).
        entry_date:
          data.entry_date && !closed
            ? data.entry_date
            : await this.resolveEntryDate(leg_store_id),
        description: `${concept} ${out ? 'trasladado a' : 'recibido de'} otro libro de la empresa - ${reference}`,
        lines:
          line_store_id == null
            ? lines
            : lines.map((row) => row && { ...row, store_id: line_store_id }),
        user_id: data.user_id,
      };
    };
    // Cada lado se registra por separado. Si uno falla queda en la bandeja y no
    // detiene el asiento del documento, que es el que mueve la plata.
    for (const event of [await leg(true), await leg(false)]) {
      try {
        await this.createAutoEntry(event);
      } catch (error) {
        this.logger.error(
          `Could not post ${event.source_type}#${event.source_id}: ${(error as Error).message}`,
        );
      }
    }
  }

  /** {@link moveDeductedAdvances} sin lanzar: la nómina ya quedó registrada. */
  private async carryDeductedAdvances(
    data: Parameters<AutoEntryService['moveDeductedAdvances']>[0],
  ): Promise<void> {
    try {
      await this.moveDeductedAdvances(data);
    } catch (error) {
      this.logger.error(
        `Could not carry the employee advances of payroll #${data.payroll_run_id ?? '-'} ` +
          `(advance #${data.advance_id ?? '-'}) between books: ${(error as Error).message}`,
      );
    }
  }

  /**
   * QUI-1451 — el anticipo que descuenta una nómina se debe en el libro donde se
   * entregó. Si la nómina se causó en el otro (el de la organización o el de la
   * tienda), esa parte pasa a su libro: en los dos queda en cero. Un traslado por
   * descuento (`employee_advance_payments.id`), para poder mezclar en una nómina
   * anticipos de varios libros. Sin entrega o sin causación registradas no hay
   * nada que trasladar.
   */
  private async moveDeductedAdvances(data: {
    organization_id: number;
    user_id?: number;
    payroll_run_id?: number;
    advance_id?: number;
  }): Promise<void> {
    const { organization_id, payroll_run_id, advance_id } = data;
    if (payroll_run_id == null && advance_id == null) return;
    const db = this.prisma.withoutScope();
    if (!(await hasPreviousBooks(db, organization_id))) return;
    const deductions = await bookedAdvanceDeductions(db, {
      organization_id,
      payroll_run_id,
      advance_id,
    });
    for (const deduction of deductions) {
      const { advance, accrual } = deduction;
      const delivery = await this.advanceDelivery({ advance_id: advance.id, organization_id });
      const from_entity_id = delivery?.accounting_entity_id;
      if (!delivery || from_entity_id == null || from_entity_id === accrual.entity_id) continue;
      // Solo entre el libro de una tienda y el de la organización: lo que hay entre
      // dos tiendas no viene del cambio de modo.
      const organization_books = await db.accounting_entities.count({
        where: {
          id: { in: [from_entity_id, accrual.entity_id] },
          organization_id,
          store_id: null,
        },
      });
      if (organization_books !== 1) continue;
      await this.carryBetweenBooks({
        organization_id,
        store_id: accrual.store_id ?? undefined,
        from_entity_id,
        from_store_id: delivery.store_id,
        to_entity_id: accrual.entity_id,
        // La causación de la organización lleva cada empleado a su tienda.
        to_line_store_id:
          accrual.store_id == null ? (deduction.primary_store_id ?? undefined) : undefined,
        source: ADVANCE_DEDUCTION_CARRY,
        source_id: deduction.id,
        reference: advance.number,
        concept: 'Anticipo a empleado',
        asset: true,
        balances: [
          {
            key: EMPLOYEE_ADVANCE_KEY,
            label: 'Anticipo a empleado',
            amount: deduction.amount,
            third_party: { ...advance.employee, type: 'employee' },
            from_account: delivery.receivable,
          },
        ],
        // El día de la causación (QUI-1419), o el de la entrega si fue después: ese mes
        // no queda con un anticipo descontado que sigue en el otro libro.
        entry_date:
          delivery.entry_date && delivery.entry_date > accrual.entry_date
            ? delivery.entry_date
            : accrual.entry_date,
        user_id: data.user_id,
      });
    }
  }

  /**
   * QUI-1397 — the charges booked this sale themselves («Venta POS») and returning
   * one of them took its part out again. The charge that pays it books it once more,
   * even if the order was invoiced meanwhile: that invoice booked nothing.
   */
  private async booksReturnedSaleAgain(params: {
    organization_id: number;
    order_id: number;
    payment_id: number;
    cents: bigint;
  }): Promise<boolean> {
    const { organization_id, order_id, payment_id, cents } = params;
    const db = this.prisma.withoutScope();
    const refunds = (
      await db.refunds.findMany({
        where: { order_id, state: 'completed' },
        select: { id: true, gateway_response: true },
      })
    ).filter((row) => readReturnedCharge(row.gateway_response)?.left_debt);
    if (!refunds.length) return false;
    const payments = await db.payments.findMany({ where: { order_id }, select: { id: true } });
    const entries = await this.documentEntries(
      organization_id,
      [
        { source_type: 'refund.completed', ids: refunds.map((row) => row.id) },
        {
          source_type: 'payment.received',
          ids: payments.map((row) => row.id).filter((id) => id !== payment_id),
        },
      ],
      db,
    );
    // One that only gave back tip never touched the sale.
    const reversals = entries.filter(
      (entry) =>
        entry.source_type === 'refund.completed' &&
        !entry.lines.some((line) => line.description === RETURNED_COLLECTION_LINE) &&
        entry.lines.some((line) => saleReversalLine(line)),
    );
    if (!reversals.length) return false;
    const first = Math.min(...reversals.map((entry) => entry.entry_id ?? Infinity));
    const valueOf = (rows: DocumentEntry[]) =>
      rows
        .flatMap((entry) => entry.lines)
        .filter((line) => !SALE_LINE_ROLE.discounts.some((role) => line.description.startsWith(role)))
        .reduce((sum, line) => sum + toCents(line.debit_amount), 0n);
    const again = entries.filter(
      (entry) => AutoEntryService.recognizesSale(entry) && (entry.entry_id ?? Infinity) > first,
    );
    return cents <= valueOf(reversals) - valueOf(again) + 1n;
  }

  /**
   * QUI-1397 — a refund without products undoes what its charge booked. A charge
   * that settled an invoice («Recaudo factura») goes back to the receivable while
   * the order owes it, or if that sale never reached the books. `null` = the sale
   * itself is reversed (`refund.completed` as always): the charge was the sale, the
   * order was closed as returned, or it is a credit sale whose debt does not grow
   * (it only does when the person chose so).
   *
   * `uncollected`: the receivable that earlier refunds reopened, nobody paid again and
   * closing the sale leaves uncollected, however this charge was booked: its account and
   * its part of the sale. What was never collected at all stays in the receivable.
   */
  private async returnedChargeLane(
    params: {
      organization_id: number;
      order_id: number;
      refund_id: number;
      charge: ReturnedChargeSale;
    },
    db: ReturnReader,
  ): Promise<{
    receivable: AutoEntryLine | null;
    uncollected: { account_code: string; parts: ReturnedSaleParts } | null;
    /** The receivable of a credit sale already holds the tip. */
    with_tip?: boolean;
  }> {
    const { organization_id, order_id, refund_id, charge } = params;
    const none = { receivable: null, uncollected: null };
    if (await this.isBookedAsCreditSale(order_id, organization_id, db)) {
      // Solo queda debiendo cuando la persona lo eligió: vuelve a la cartera de la venta.
      const [sale] = charge.left_debt
        ? await this.documentEntries(
            organization_id,
            [{ source_type: 'credit_sale.created', ids: [order_id] }],
            db,
          )
        : [];
      const owed = sale?.lines.find(
        (line) => line.debit_amount > 0 && line.description.startsWith(CREDIT_RECEIVABLE_LINE),
      );
      if (charge.left_debt && !owed) throw new Error('Credit sale receivable is not booked');
      return { receivable: owed ?? null, uncollected: null, with_tip: true };
    }
    const [invoices, refunds, payments] = await Promise.all([
      db.invoices.findMany({
        where: {
          order_id,
          organization_id,
          invoice_type: { in: [...AutoEntryService.SALE_RECOGNITION_INVOICE_TYPES] },
          status: { notIn: ['cancelled', 'voided', 'rejected'] },
        },
        select: { id: true },
      }),
      db.refunds.findMany({
        where: { order_id, state: 'completed', id: { not: refund_id } },
        select: { id: true, gateway_response: true },
      }),
      db.payments.findMany({ where: { order_id }, select: { id: true } }),
    ]);
    const entries = await this.documentEntries(
      organization_id,
      [
        { source_type: 'payment.received', ids: payments.map((row) => row.id) },
        { source_type: 'invoice.validated', ids: invoices.map((row) => row.id) },
        { source_type: 'refund.completed', ids: refunds.map((row) => row.id) },
      ],
      db,
    );
    const collectedLine = (entry: DocumentEntry) =>
      entry.source_type === 'payment.received' &&
      entry.description.startsWith(RECEIVABLE_COLLECTION_ENTRY)
        ? entry.lines.find(
            (line) =>
              line.credit_amount > 0 && line.description.startsWith(RECEIVABLE_COLLECTION_LINE),
          )
        : undefined;
    const own = entries.find(
      (entry) => entry.source_type === 'payment.received' && entry.source_id === charge.payment_id,
    );
    const collected = own && collectedLine(own);
    const invoice_booked = entries.some((entry) => entry.source_type === 'invoice.validated');
    if (collected && (charge.left_debt || !invoice_booked)) {
      return { receivable: collected, uncollected: null };
    }
    const owed = charge.uncollected;
    if (!owed || !invoice_booked) return none;

    // In the order they were booked: a refund reopens, a later collection pays it again.
    let account_code: string | null = null;
    let open: Cents = {};
    for (const entry of [...entries].sort(
      (a, b) => (a.entry_id ?? Infinity) - (b.entry_id ?? Infinity) || 0,
    )) {
      const paid = Number(toCents(collectedLine(entry)?.credit_amount ?? 0));
      if (paid > 0) {
        const left = Math.max(totalOf(open) - paid, 0);
        open = left > 0 ? slice(open, paid, left) : {};
      }
      if (entry.source_type !== 'refund.completed') continue;
      const line = entry.lines.find((row) => row.description === RETURNED_COLLECTION_LINE);
      const saved = readReturnedCharge(
        refunds.find((row) => row.id === entry.source_id)?.gateway_response,
      );
      // Una que después quedó como descuento ya salió de esa cartera.
      if (!line || !saved?.left_debt) continue;
      account_code = line.account_code;
      const parts = { ...centsOfParts(saved), tip: 0 };
      open = plus(open, slice(parts, 0, Number(toCents(line.debit_amount))));
    }
    const owed_cents = Number(toCents(owed.amount));
    const cents = Math.min(totalOf(open), owed_cents);
    if (!account_code || cents <= 0) return none;
    return {
      receivable: null,
      uncollected: {
        account_code,
        parts: cents === owed_cents ? owed : partsOf(slice(open, 0, cents)),
      },
    };
  }

  /**
   * Sale lines of a POS direct sale (the «sin factura» lane): DR discount
   * (4175), CR revenue, CR shipping income (414505) and CR typed taxes, in
   * this order. Shared by `payment.received` (after its DR cash/bank line)
   * and the uncharged $0 sale (`onZeroTotalSale`, QUI-1307), so both
   * recognize the sale with the same mapping keys and line labels.
   */
  private async resolveDirectSaleLines(params: {
    organization_id: number;
    store_id?: number;
    order_id?: number;
    order_ref: string;
    subtotal: number;
    discount: number;
    shipping_amount: number;
    tax: number;
    tax_breakdown?: TaxBreakdownItem[];
    source_type: string;
    source_id: number;
  }): Promise<(AutoEntryLine | null)[]> {
    const { organization_id, store_id, order_ref } = params;
    const lines: (AutoEntryLine | null)[] = [];

    // Discount line (debit contra-revenue account 4175)
    if (params.discount > 0) {
      lines.push(
        await this.resolveAccountLine(
          organization_id,
          'payment.received.sales_discount',
          `Descuento en venta${order_ref}`,
          params.discount,
          0,
          store_id,
        ),
      );
    }

    lines.push(
      ...(await this.resolveSaleRevenueLines({
        organization_id,
        store_id,
        source: { kind: 'order', order_id: params.order_id },
        revenue_total: params.subtotal,
        default_mapping_key: 'payment.received.revenue',
        label: `Venta directa${order_ref}`,
      })),
    );

    // Plan Despacho Economía — FASE 4 paso 15. Línea separada de flete
    // (414505). Sin esta línea el asiento NO cuadraría cuando
    // `order.shipping_cost > 0` (POS directo sin factura).
    if (params.shipping_amount > 0) {
      lines.push(
        await this.resolveAccountLine(
          organization_id,
          'payment.received.shipping_income',
          `Ingreso por flete${order_ref}`,
          0,
          params.shipping_amount,
          store_id,
        ),
      );
    }

    // Separate tax lines per fiscal type (IVA→2408, INC→2436, ICA→241205)
    lines.push(
      ...(await this.resolveTaxLines({
        organization_id,
        store_id,
        prefix: 'payment.received',
        suffix: 'payable',
        side: 'credit',
        total: params.tax,
        breakdown: params.tax_breakdown,
        legacyKey: 'payment.received.vat_payable',
        label: `IVA venta directa${order_ref}`,
        source_type: params.source_type,
        source_id: params.source_id,
      })),
    );

    return lines;
  }

  /** Source of the uncharged $0 sale entry (QUI-1307), keyed by `orders.id`. */
  static readonly ZERO_TOTAL_SALE_SOURCE = 'order.zero_total_sale';

  /**
   * QUI-1307 — a $0 order (100 % coupon) closed WITHOUT a payment from the
   * order detail («Finalizar Orden» / «Procesar orden completa»). The POS
   * keeps a $0 payment whose `payment.received` books DR discount / CR
   * revenue; here there is no payment, so the order is the source: the same
   * direct-sale lines (`resolveDirectSaleLines`) under
   * `(order.zero_total_sale, order_id)`. `recognizesSale` counts it as the
   * sale, so the $0 invoice that follows does not recognize it again.
   *
   * No entry when: the sale has no value («Sin costo» service), the order
   * already has this entry (a retried close never duplicates it), or it has
   * a live invoice (the invoice recognizes the sale, as in the invoiced lane
   * of `payment.received`).
   *
   * Two «Finalizar» of the same order at once both reach here: they are
   * serialized per order with `pg_advisory_xact_lock` (same namespace idea as
   * `postPayrollAccrual`), and the lookup runs inside the lock, so the second
   * one sees the first entry instead of booking it again or hitting the
   * unique source index (a false row on the failures screen).
   */
  async onZeroTotalSale(data: {
    order_id: number;
    organization_id: number;
    store_id?: number;
    order_number?: string;
    subtotal_amount: number;
    tax_amount: number;
    tax_breakdown?: TaxBreakdownItem[];
    discount_amount: number;
    shipping_amount?: number;
    user_id?: number;
  }) {
    const source_type = AutoEntryService.ZERO_TOTAL_SALE_SOURCE;
    const subtotal = Number(data.subtotal_amount || 0);
    const discount = Number(data.discount_amount || 0);
    const tax = Number(data.tax_amount || 0);
    const shipping_amount = Math.max(0, Number(data.shipping_amount || 0));
    const order_ref = data.order_number ? ` - Orden ${data.order_number}` : '';

    if (![subtotal, discount, tax, shipping_amount].some((value) => value > 0)) {
      await this.entry_failure_service.recordSkip({
        organization_id: data.organization_id,
        store_id: data.store_id,
        source_type,
        source_id: data.order_id,
        cause: 'SKIPPED_ZERO_AMOUNT',
        detail:
          `Venta de $0 sin valor de la orden #${data.order_id}${order_ref}: ` +
          'no hay descuento ni ingreso que asentar.',
        event_payload: data,
      });
      return null;
    }

    // Same single-transaction pattern as `postPayrollAccrual`: hold the
    // per-order advisory lock, re-check inside the lock, and write the entry
    // on `tx` so commit releases the lock atomically and never grabs a second
    // pool connection. Failures still land in `accounting_entry_failures`.
    const pending: { event?: AutoEntryEventData } = {};
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ZERO_TOTAL_SALE_LOCK_KEY}::integer, ${data.order_id}::integer)`;

          const existing = await tx.accounting_entries.findFirst({
            where: {
              organization_id: data.organization_id,
              source_type,
              source_id: data.order_id,
            },
            select: { id: true },
          });
          if (existing) {
            this.logger.log(
              `${source_type} #${data.order_id}: ya existe el asiento #${existing.id}; no se duplica.`,
            );
            return null;
          }

          const { has_invoice } = await resolvePaymentInvoiceBranch(
            { invoices: tx.invoices, withoutScope: () => tx },
            {
              order_id: data.order_id,
              organization_id: data.organization_id,
            },
          );
          if (has_invoice) {
            this.logger.log(
              `${source_type} #${data.order_id}: la orden ya tiene factura o venta a crédito; ella reconoce la venta.`,
            );
            return null;
          }

          const lines = await this.resolveDirectSaleLines({
            organization_id: data.organization_id,
            store_id: data.store_id,
            order_id: data.order_id,
            order_ref,
            subtotal,
            discount,
            shipping_amount,
            tax,
            tax_breakdown: data.tax_breakdown,
            source_type,
            source_id: data.order_id,
          });

          const event_data: AutoEntryEventData = {
            source_type,
            source_id: data.order_id,
            organization_id: data.organization_id,
            store_id: data.store_id,
            description: `Venta sin cobro #${data.order_id}${order_ref}`,
            lines,
            user_id: data.user_id,
          };
          pending.event = event_data;
          return this.createAutoEntry(event_data, tx);
        },
        { timeout: 30000 },
      );
    } catch (error) {
      // Same contract as `createAutoEntry`: never lose the entry silently.
      if (pending.event) {
        await this.entry_failure_service.recordFailure(
          pending.event,
          error as Error,
        );
      }
      throw error;
    }
  }

  /**
   * payment.voided — reversa el asiento de `payment.received` al anular un
   * pago ya asentado (`OrderFlowService.cancelPayment`). El evento NO trae el
   * desglose de impuestos/descuento/envío/propina que armó el asiento
   * original (el branching has_invoice/has_credit_sale de `onPaymentReceived`
   * de arriba), así que la reversa NO se recalcula desde cero: se LEE el
   * asiento ya posteado — `source_type='payment.received', source_id=
   * payment_id`, la misma clave que fija `onPaymentReceived` — y se invierte
   * cada línea débito↔crédito 1:1, preservando cuenta PUC y snapshot de
   * tercero. El espejo postea con `source_type='payment.voided'` (mismo
   * patrón que `dispatch_note.void` / `vat_declaration_reversal`);
   * `createAutoEntry` dedupea por (organization_id, source_type, source_id,
   * accounting_entity_id), así que un segundo `payment.voided` para el mismo
   * pago es no-op silencioso vía su propio guard — igual reforzado aquí con
   * un chequeo explícito para no depender solo de esa red de seguridad.
   *
   * QUI-1287 — el abono de una venta a crédito (y su cuota inicial) se asienta
   * como `installment_payment`: si no hay `payment.received`, se revierte ese.
   *
   * Idempotente y NUNCA lanza hacia el listener: si el pago nunca se asentó
   * (contabilidad inactiva, mapping faltante, etc. — no hay asiento
   * `payment.received` que reversar) o ya fue revertido, solo deja un log
   * debug y no hace nada. La anulación del pago de negocio ya se completó y
   * no debe deshacerse por un fallo o no-op contable.
   */
  async onPaymentVoided(data: {
    payment_id: number;
    organization_id: number;
    store_id?: number;
    order_id?: number;
    user_id?: number;
  }) {
    const db = this.prisma.withoutScope();
    const findPosted = (source_type: string) => db.accounting_entries.findFirst({
      where: {
        organization_id: data.organization_id,
        source_type,
        source_id: data.payment_id,
        status: 'posted',
      },
      select: {
        id: true,
        source_type: true,
        description: true,
        accounting_entity_id: true,
        accounting_entry_lines: {
          select: {
            debit_amount: true,
            credit_amount: true,
            third_party_id: true,
            third_party_type: true,
            third_party_name: true,
            third_party_tax_id: true,
            account: { select: { code: true } },
          },
        },
      },
    });
    const original =
      (await findPosted('payment.received')) ??
      (await findPosted('installment_payment'));

    if (!original) {
      this.logger.debug(
        `Skipping payment.voided reversal for payment #${data.payment_id}: ` +
          `no hay asiento posteado de ese pago (contabilidad ` +
          `inactiva al momento del cobro, o el pago nunca se asentó)`,
      );
      return null;
    }

    const already_reversed = await db.accounting_entries.findFirst({
      where: {
        organization_id: data.organization_id,
        source_type: 'payment.voided',
        source_id: data.payment_id,
        accounting_entity_id: original.accounting_entity_id ?? undefined,
      },
      select: { id: true },
    });
    if (already_reversed) {
      this.logger.debug(
        `Skipping payment.voided reversal for payment #${data.payment_id}: ` +
          `ya revertido (entry #${already_reversed.id})`,
      );
      return already_reversed;
    }

    const description = `Anulación de pago #${data.payment_id}${
      data.order_id ? ` de orden #${data.order_id}` : ''
    }`;

    const lines: AutoEntryLine[] = (
      original.accounting_entry_lines as Array<{
        debit_amount: any;
        credit_amount: any;
        third_party_id: number | null;
        third_party_type: string | null;
        third_party_name: string | null;
        third_party_tax_id: string | null;
        account: { code: string };
      }>
    ).map((line) => ({
      account_code: line.account.code,
      description,
      // Reversa: invierte débito↔crédito de la línea original 1:1.
      debit_amount: Number(line.credit_amount),
      credit_amount: Number(line.debit_amount),
      posted_account: true,
      third_party: line.third_party_id
        ? {
            id: line.third_party_id,
            type: (line.third_party_type as AutoEntryThirdParty['type']) || 'customer',
            name: line.third_party_name ?? undefined,
            tax_id: line.third_party_tax_id ?? undefined,
          }
        : undefined,
    }));
    // QUI-1440: lo que se corrigió después de este cobro también se deshace.
    const corrected = AutoEntryService.recognizesSale(original)
      ? await this.bookedCorrectionsOf(data.payment_id, data.organization_id, original.accounting_entity_id)
      : {};
    const undo_lines = await this.saleChangeLines(data, minus({}, corrected), description);

    return this.createAutoEntry({
      source_type: 'payment.voided',
      source_id: data.payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: original.accounting_entity_id ?? undefined,
      description,
      lines: [...lines, ...undo_lines],
      user_id: data.user_id,
    });
  }

  /**
   * QUI-1440 — payment.sale_corrected: a delivered product was cancelled and its account had
   * partial payments, each booked with its share of the old account. Moves the difference
   * between the sale and its taxes; no money moves. Only the payments that booked the sale
   * count: the ones that settled an invoice («Recaudo factura»), or have no entry, did not.
   * Each correction goes to the book of the payments it corrects: one entry per book.
   */
  async onBookedSaleCorrected(data: BookedSaleCorrectedEvent) {
    const { organization_id, store_id, order_id, event_id } = data;
    const entries = await this.documentEntries(
      organization_id,
      [{ source_type: 'payment.received', ids: data.payments.map((row) => row.payment_id) }],
      this.prisma.withoutScope(),
    );
    const book_of = new Map(
      entries
        .filter((entry) => AutoEntryService.recognizesSale(entry))
        .map((entry) => [entry.source_id, entry.accounting_entity_id ?? null] as const),
    );
    const by_book = new Map<number | null, Cents>();
    for (const row of data.payments) {
      const book = book_of.get(row.payment_id);
      if (book === undefined) continue;
      by_book.set(book, plus(by_book.get(book) ?? {}, row.change));
    }
    // A payment still in the tray names no book: it will enter the current one.
    const unnamed = by_book.get(null);
    if (unnamed && by_book.size > 1) {
      const current = await this.fiscal_scope_service.resolveAccountingEntityForFiscal({
        organization_id,
        store_id,
      });
      by_book.delete(null);
      by_book.set(current.id, plus(by_book.get(current.id) ?? {}, unnamed));
    }
    const description = `Producto cancelado con abonos - Orden ${data.order_number ?? `#${order_id}`}`;
    let entry: Awaited<ReturnType<AutoEntryService['createAutoEntry']>> = null;
    let failure: unknown = null;
    for (const [book, change] of by_book) {
      const lines = await this.saleChangeLines(data, change, description);
      if (!lines.length) continue;
      try {
        entry = await this.createAutoEntry({
          source_type: BOOKED_SALE_CORRECTED,
          source_id: event_id,
          source_document: { type: 'order', id: order_id },
          organization_id,
          store_id,
          ...(book !== null && { accounting_entity_id: book }),
          ...(by_book.size > 1 && { one_per_book: true as const }),
          description,
          lines,
          user_id: data.user_id,
        });
      } catch (error) {
        // It waits in the tray; the other book still gets its own.
        failure ??= error;
      }
    }
    if (failure) throw failure;
    return entry;
  }

  /** Corrections of a payment that reached its book, posted or waiting in the tray. */
  private async bookedCorrectionsOf(
    payment_id: number,
    organization_id: number,
    book: number | null,
  ): Promise<Cents> {
    const db = this.prisma.withoutScope();
    const payment = await db.payments?.findFirst({
      where: { id: payment_id },
      select: { gateway_response: true },
    });
    const corrections = readSaleCorrections(payment?.gateway_response);
    if (!corrections.length) return {};
    const entries = await this.documentEntries(
      organization_id,
      [{ source_type: BOOKED_SALE_CORRECTED, ids: corrections.map((row) => row.event_id) }],
      db,
    );
    // The same cancellation may leave an entry in the book of another payment.
    const booked = new Set(
      entries
        .filter((entry) => !book || !entry.accounting_entity_id || entry.accounting_entity_id === book)
        .map((entry) => entry.source_id),
    );
    return corrections
      .filter((row) => booked.has(row.event_id))
      .reduce<Cents>((sum, row) => plus(sum, row.change), {});
  }

  /** CR what the sale recognizes now and DR what it no longer does, in the accounts of a charge. */
  private async saleChangeLines(
    { organization_id, store_id }: { organization_id: number; store_id?: number },
    change: Cents,
    label: string,
  ): Promise<(AutoEntryLine | null)[]> {
    const { back: more, correction: less } = splitSigned(change);
    const lines: (AutoEntryLine | null)[] = [];
    for (const side of ['debit', 'credit'] as const) {
      const part = partsOf(side === 'debit' ? less : more);
      for (const [key, amount] of [
        ['payment.received.revenue', part.subtotal],
        ['payment.received.shipping_income', part.shipping],
        ['payment.received.tip_payable', part.tip_amount],
      ] as const) {
        if (amount <= 0) continue;
        lines.push(
          await this.resolveAccountLine(
            organization_id,
            key,
            label,
            side === 'debit' ? amount : 0,
            side === 'credit' ? amount : 0,
            store_id,
          ),
        );
      }
      if (part.tax_amount <= 0) continue;
      lines.push(
        ...(await this.resolveTaxLines({
          organization_id,
          store_id,
          prefix: 'payment.received',
          suffix: 'payable',
          side,
          total: part.tax_amount,
          breakdown: part.tax_breakdown,
          legacyKey: 'payment.received.vat_payable',
          label,
        })),
      );
    }
    return lines;
  }

  /**
   * Entry that holds the credit sale of an order today: `credit_sale.created`,
   * or the last link of its cancellations (`voided`, reverses the previous one)
   * and reactivations (`reinstated`, reverses the cancellation). Each link has
   * the id of the entry it reverses as `source_id`, so it is posted only once.
   * A sale a credit note had already reversed leaves nothing for the
   * cancellation, so its reactivation follows the live entry directly.
   * `pending`: the next link failed and waits in the tray, where a retry would
   * post it; `pending_rebook`, the same for that direct reactivation. `live`:
   * the last entry that held the sale. `since`: when that one was reactivated
   * (documents before it belong to the previous cancellation). A cancellation
   * carries the lines of its rests (`voided_rest`); `rest_id` is the last one of
   * that chain and `past`, the cancellations already undone.
   */
  private async creditSaleStanding(order_id: number, organization_id: number) {
    const find = (source_type: string, source_id: number) =>
      this.postedCreditSaleEntry(organization_id, source_type, source_id);
    type SaleEntry = NonNullable<Awaited<ReturnType<typeof find>>>;
    const sale = await find('credit_sale.created', order_id);
    if (!sale) return null;
    let entry: SaleEntry = sale;
    let live: SaleEntry = sale;
    let voided = false;
    let since: Date | null = null;
    let since_entry_id = sale.id;
    let rest_id = sale.id;
    const past: CreditSaleCycle[] = [];
    for (;;) {
      const next: SaleEntry | null = await find(
        voided ? 'credit_sale.reinstated' : 'credit_sale.voided',
        entry.id,
      );
      if (next) {
        if (voided) {
          past.push({ live, since, since_entry_id, voided: entry, back: next });
          since = entry.created_at;
          since_entry_id = entry.id;
          live = next;
        }
        entry = next;
        voided = !voided;
        rest_id = entry.id;
        while (voided) {
          const rest: SaleEntry | null = await find(CREDIT_SALE_VOID_REST_SOURCE, rest_id);
          if (!rest) break;
          rest_id = rest.id;
          entry = {
            ...entry,
            accounting_entry_lines: [
              ...entry.accounting_entry_lines,
              ...rest.accounting_entry_lines,
            ],
          };
        }
        continue;
      }
      const rebooked: SaleEntry | null = voided
        ? null
        : await find('credit_sale.reinstated', entry.id);
      if (rebooked) {
        past.push({ live, since, since_entry_id, voided: null, back: rebooked });
        since = await this.reactivatedAt(order_id, rebooked.created_at);
        since_entry_id = rebooked.id;
        entry = live = rebooked;
        continue;
      }
      const waiting = await this.pendingEntries(organization_id, {
        source_type: { in: ['credit_sale.voided', 'credit_sale.reinstated'] },
        source_id: entry.id,
      });
      const waits = (source_type: string) => waiting.some((row) => row.source_type === source_type);
      return {
        entry,
        live,
        voided,
        since,
        since_entry_id,
        rest_id,
        past,
        reinstated: !voided && entry.id !== sale.id,
        pending: waits(voided ? 'credit_sale.reinstated' : 'credit_sale.voided'),
        pending_rebook: !voided && waits('credit_sale.reinstated'),
      };
    }
  }

  private postedCreditSaleEntry(organization_id: number, source_type: string, source_id: number) {
    return this.prisma.withoutScope().accounting_entries.findFirst({
      where: { organization_id, source_type, source_id, status: 'posted' },
      select: {
        id: true,
        store_id: true,
        created_at: true,
        accounting_entity_id: true,
        accounting_entry_lines: {
          select: {
            description: true,
            debit_amount: true,
            credit_amount: true,
            third_party_id: true,
            third_party_type: true,
            third_party_name: true,
            third_party_tax_id: true,
            account: { select: { code: true } },
          },
        },
      },
    });
  }

  /** Last time the order was reactivated, up to `until`; `until` if unknown. */
  private async reactivatedAt(order_id: number, until: Date | null): Promise<Date> {
    const limit = until ?? new Date();
    return (await this.lastReactivation(order_id, limit)) ?? limit;
  }

  private async lastReactivation(order_id: number, until: Date): Promise<Date | null> {
    const event = await this.prisma.withoutScope().order_events.findFirst({
      where: { order_id, from_state: 'cancelled', created_at: { lte: until } },
      orderBy: { created_at: 'desc' },
      select: { created_at: true },
    });
    return event?.created_at ?? null;
  }

  /**
   * QUI-1361 — credit notes that cancelled the whole invoice of a credit sale
   * and are older than its reactivation: the sale is owed again, so they no
   * longer take value from it. A note of a refund is a real return and stays.
   */
  private async notesUndoneByReactivation(
    order_id: number,
    organization_id: number,
    reactivated_at: Date,
  ): Promise<number[]> {
    const notes = await this.prisma.withoutScope().invoices.findMany({
      where: {
        organization_id,
        invoice_type: 'credit_note',
        refund_id: null,
        created_at: { lt: reactivated_at },
        related_invoice: { order_id, organization_id },
      },
      select: {
        id: true,
        total_amount: true,
        related_invoice: { select: { total_amount: true } },
      },
    });
    return notes
      .filter(
        (note) =>
          toCents(note.total_amount) + 1n >= toCents(note.related_invoice?.total_amount),
      )
      .map((note) => note.id);
  }

  /**
   * Takes out of the tray the next link of a credit sale that no longer applies
   * (the sale was reactivated, or cancelled again, before it could be posted),
   * so a later retry does not post it.
   */
  private async dropPendingCreditSaleLink(
    organization_id: number,
    source_type:
      | 'credit_sale.voided'
      | 'credit_sale.reinstated'
      | typeof CREDIT_SALE_INTEREST_ADJUSTED_SOURCE
      | typeof CREDIT_SALE_VOID_REST_SOURCE,
    entry_id: number,
  ): Promise<void> {
    await this.prisma.withoutScope().accounting_entry_failures.updateMany({
      where: { organization_id, source_type, source_id: entry_id, resolved_at: null },
      data: { resolved_at: new Date() },
    });
    this.logger.log(`${source_type} #${entry_id}: retirado de la bandeja, ya no aplica`);
  }

  /**
   * Cancellation of the credit sale a credit note belongs to, if any: posted, or
   * waiting in the tray (`id: null`), which counts as posted. Also when the sale
   * was reactivated before the note was accepted: it is owed again.
   */
  private async voidedCreditSaleOfNote(credit_note_id: number, organization_id: number) {
    const note = await this.prisma.withoutScope().invoices.findFirst({
      where: { id: credit_note_id, organization_id },
      select: { related_invoice: { select: { order_id: true } } },
    });
    const order_id = note?.related_invoice?.order_id;
    if (!order_id) return null;
    const standing = await this.creditSaleStanding(order_id, organization_id);
    if (!standing) return null;
    if (standing.voided !== standing.pending) {
      return { id: standing.voided ? standing.entry.id : null };
    }
    if (!standing.voided && !standing.reinstated) return null;
    const undone = await this.notesUndoneByReactivation(
      order_id,
      organization_id,
      await this.reactivatedAt(order_id, new Date()),
    );
    return undone.includes(credit_note_id) ? { id: standing.entry.id } : null;
  }

  /**
   * QUI-1361 — what the returns of a credit sale take back from its entry:
   * booked (or waiting in the tray) and still to be booked by a refund.
   * `since`: a reactivated sale only answers for the documents after the
   * cancellation it undid (its own entry may have been posted late, by a retry).
   * `undone`: what the sale would have returned `before` its reactivation without
   * those credit notes; the refunds they covered count by themselves.
   * `until`: only what the cancellation `entry_id` could take into account.
   */
  private async creditSaleReturned(
    order_id: number,
    organization_id: number,
    since: Date | null,
    since_entry_id: number,
    undone?: { notes: number[]; before: Date },
    until?: { at: Date | null; entry_id: number },
  ) {
    const db: ReturnReader = this.prisma.withoutScope();
    const created_at = AutoEntryService.createdBetween(since, undone?.before ?? until?.at);
    const [notes, refunds, return_orders, receivables, reductions] = await Promise.all([
      db.invoices.findMany({
        where: {
          organization_id,
          invoice_type: 'credit_note',
          related_invoice: { order_id, organization_id },
          ...(undone ? { id: { notIn: undone.notes } } : {}),
          ...created_at,
        },
        select: { id: true },
      }),
      db.refunds.findMany({
        where: { order_id, state: { notIn: ['failed', 'cancelled'] }, ...created_at },
        select: {
          id: true,
          amount: true,
          subtotal_refund: true,
          tax_refund: true,
          shipping_refund: true,
          refund_method: true,
          withholding_reversed: true,
          notes: true,
          gateway_response: true,
          payments: { select: { amount: true, gateway_response: true } },
          orders: { select: { shipping_cost: true, shipping_tax_amount: true } },
        },
      }),
      db.return_orders.findMany({
        where: { related_order_id: order_id, organization_id, ...created_at },
        select: { id: true },
      }),
      db.accounts_receivable.findMany({
        where: { source_id: order_id, source_type: { in: ['credit_sale', 'order'] } },
        select: { id: true },
      }),
      db.order_events.findMany({
        where: { order_id, event_type: CREDIT_DEBT_REDUCED_EVENT, ...created_at },
        select: { id: true, payload: true },
      }),
    ]);
    const refund_ids = refunds.map((row) => row.id);
    const return_ids = return_orders.map((row) => row.id);
    const entries = await this.documentEntries(
      organization_id,
      [
        { source_type: 'credit_note.accepted', ids: notes.map((row) => row.id) },
        { source_type: 'refund.completed', ids: refund_ids },
        { source_type: AutoEntryService.RETURNED_MONEY_DISCOUNT_SOURCE, ids: refund_ids },
        { source_type: AutoEntryService.REFUND_RECLASSIFICATION_SOURCE, ids: refund_ids },
        { source_type: AutoEntryService.RETURN_ORDER_REFUND_SOURCE, ids: return_ids },
        { source_type: AutoEntryService.RETURN_ORDER_RECLASSIFICATION_SOURCE, ids: return_ids },
        { source_type: 'ar_write_off', ids: receivables.map((row) => row.id) },
        { source_type: CREDIT_SALE_REDUCED_SOURCE, ids: reductions.map((row) => row.id) },
      ],
      db,
    );

    const debits = new Map<string, bigint>();
    const credits = new Map<string, bigint>();
    let booked_cents = 0n;
    let write_off_cents = 0n;
    let note_cents = 0n;
    let covered_cents = 0n;
    const covered_refunds = new Map<number, bigint>();
    const reduced = new Map<number | null, bigint>();
    for (const entry of entries) {
      const write_off = entry.source_type === 'ar_write_off';
      if (write_off && since && (entry.entry_id ?? Infinity) < since_entry_id) continue;
      if (write_off && until && (entry.entry_id ?? 0) > until.entry_id) continue;
      for (const line of entry.lines) {
        const debit = toCents(line.debit_amount);
        const credit = toCents(line.credit_amount);
        if (line.description === COVERED_BY_NOTE_LINE) {
          covered_cents += debit;
          if (undone && entry.source_type.startsWith('refund.') && entry.source_id != null) {
            covered_refunds.set(entry.source_id, debit);
          }
          continue;
        }
        booked_cents += debit;
        if (entry.source_type === 'credit_note.accepted') note_cents += debit;
        if (entry.source_type === CREDIT_SALE_REDUCED_SOURCE) {
          reduced.set(entry.source_id, (reduced.get(entry.source_id) ?? 0n) + debit);
        }
        // A write-off credits the receivable against an expense: it takes
        // value from the sale, not from its taxes or withholdings.
        if (write_off) {
          write_off_cents += debit;
          continue;
        }
        addComponents(debits, new Map([[line.account_code, debit]]));
        addComponents(credits, new Map([[line.account_code, credit]]));
      }
    }

    // A refund still to be booked (the gateway has not answered) will reverse
    // its own part. Change given back on a delivery route returns no sale.
    const booked = new Set(
      entries
        .filter((entry) => entry.source_type.startsWith('refund.'))
        .map((entry) => entry.source_id),
    );
    const waiting = refunds.filter(
      (row) => !booked.has(row.id) && row.refund_method !== 'cash_on_route',
    );
    let waiting_cents = 0n;
    let waiting_tax = 0n;
    let waiting_tip = 0n;
    let waiting_withholding = 0n;
    for (const row of waiting) {
      // QUI-1311 — money that never had an entry is given back without one.
      const unbooked = toCents(unbookedRefundAmount(row));
      const amount = toCents(row.amount) - unbooked;
      const parts =
        toCents(row.subtotal_refund) +
        toCents(row.tax_refund) +
        toCents(row.shipping_refund) -
        unbooked;
      if (amount <= 0n) continue;
      waiting_cents += amount;
      waiting_tax +=
        toCents(row.tax_refund) +
        BigInt(
          proportionalShippingTaxCents(
            Number(toCents(row.orders?.shipping_cost)),
            Number(toCents(row.orders?.shipping_tax_amount)),
            Number(toCents(row.shipping_refund)),
          ),
        );
      if (parts > 0n && amount > parts) waiting_tip += amount - parts;
      waiting_withholding += toCents(row.withholding_reversed);
    }
    // Already paid out against a note that no longer counts: the value they took
    // back is still theirs. Tip and withholding are in their own entry.
    for (const row of refunds) {
      const covered = covered_refunds.get(row.id);
      if (!covered) continue;
      const parts =
        toCents(row.subtotal_refund) + toCents(row.tax_refund) + toCents(row.shipping_refund);
      waiting_cents += covered;
      covered_cents -= covered;
      const tax = toCents(row.tax_refund);
      waiting_tax += parts > covered ? (tax * covered) / parts : tax;
    }
    // The same with a cancelled product: what its entry left out, a note took back.
    for (const row of reductions) {
      const reduction = readCreditReduction(row.payload);
      if (!reduction) continue;
      const goods = reduction.base + reduction.tax;
      const covered = reduction.total - (reduced.get(row.id) ?? 0n);
      if (covered <= 0n || goods <= 0n) continue;
      if (!undone) {
        covered_cents += covered;
        continue;
      }
      waiting_cents += covered;
      waiting_tax += (reduction.tax * covered) / goods;
    }
    // The part a credit note already reversed is not reversed by the refund.
    const by_note = note_cents > covered_cents ? note_cents - covered_cents : 0n;
    const own_waiting = waiting_cents > by_note ? waiting_cents - by_note : 0n;
    const share = (cents: bigint) =>
      waiting_cents > 0n ? (cents * own_waiting) / waiting_cents : 0n;
    return {
      cents: booked_cents + own_waiting,
      write_off_cents,
      debits,
      credits,
      waiting: {
        tax: share(waiting_tax),
        tip: share(waiting_tip),
        withholding: share(waiting_withholding),
      },
    };
  }

  private static createdBetween(from?: Date | null, before?: Date | null) {
    if (!from && !before) return {};
    return {
      created_at: { ...(from ? { gte: from } : {}), ...(before ? { lt: before } : {}) },
    };
  }

  /** A refund made before that date was closed as failed: it returns nothing. */
  private async hasFailedRefund(order_id: number, before: Date | null): Promise<boolean> {
    const failed = await this.prisma.withoutScope().refunds.findFirst({
      where: {
        order_id,
        state: { in: ['failed', 'cancelled'] },
        ...AutoEntryService.createdBetween(null, before),
      },
      select: { id: true },
    });
    return failed !== null;
  }

  /**
   * QUI-1361 — what a cancellation left for a refund that failed afterwards, so
   * nobody reversed it: what it should have reversed, minus what it did. `[]`
   * if nothing is missing. `mirror`: the sale it cancelled. Without `voided` (a
   * credit note had already reversed everything) it is seen from `back`, the
   * entry of the reactivation.
   */
  private async missingFromVoid(
    order_id: number,
    organization_id: number,
    { since, since_entry_id }: CreditSaleLive,
    voided: CreditSaleEntry | null,
    mirror: AutoEntryLine[],
    back?: CreditSaleEntry,
  ): Promise<AutoEntryLine[]> {
    const limit = voided ?? back;
    if (!limit) return [];
    const at = voided
      ? voided.created_at
      : await this.reactivatedAt(order_id, limit.created_at);
    if (!(await this.hasFailedRefund(order_id, at))) return [];
    const returned = await this.creditSaleReturned(
      order_id,
      organization_id,
      since,
      since_entry_id,
      undefined,
      { at, entry_id: limit.id },
    );
    return AutoEntryService.netLines([
      ...AutoEntryService.remainingCreditSaleLines(mirror, returned),
      // Mirror of the cancellation: takes out what it already reversed.
      ...(voided ? AutoEntryService.mirrorLines(voided) : []),
    ]);
  }

  /**
   * Mirror of the sale as it is in the books today: its live entry, plus what an
   * undone cancellation had left for a refund that failed after the sale came
   * back (the entry that brought it back does not have that part).
   */
  private async creditSaleMirror(
    order_id: number,
    organization_id: number,
    standing: { live: CreditSaleEntry; past: CreditSaleCycle[] },
  ): Promise<AutoEntryLine[]> {
    let mirror: AutoEntryLine[] | null = null;
    for (const cycle of standing.past) {
      const missing = await this.missingFromVoid(
        order_id,
        organization_id,
        cycle,
        cycle.voided,
        mirror ?? AutoEntryService.mirrorLines(cycle.live),
        cycle.back,
      );
      mirror = missing.length
        ? AutoEntryService.netLines([...AutoEntryService.mirrorLines(cycle.back), ...missing])
        : null;
    }
    return mirror ?? AutoEntryService.mirrorLines(standing.live);
  }

  /** One line per account, text and customer, with the balance of all of them. */
  private static netLines(lines: AutoEntryLine[]): AutoEntryLine[] {
    const net = new Map<string, { line: AutoEntryLine; cents: bigint }>();
    for (const line of lines) {
      const key = JSON.stringify([
        line.account_code,
        line.description ?? '',
        line.third_party?.type ?? null,
        line.third_party?.id ?? null,
      ]);
      const cents = toCents(line.debit_amount) - toCents(line.credit_amount);
      const found = net.get(key);
      if (found) found.cents += cents;
      else net.set(key, { line, cents });
    }
    return [...net.values()]
      .filter(({ cents }) => cents !== 0n)
      .map(({ line, cents }) => ({
        ...line,
        debit_amount: cents > 0n ? Number(formatCents(cents)) : 0,
        credit_amount: cents < 0n ? Number(formatCents(-cents)) : 0,
      }));
  }

  /**
   * QUI-1361 — credit_sale.voided: cancelling a credit sale leaves the customer
   * owing nothing, so whatever its entry still holds is reversed, once: the sale
   * minus what refunds, credit notes and write-offs already took from it. The
   * accounts are the ones the sale used. Without a sale entry there is nothing
   * to reverse (accounting off, or the invoice booked the sale). The same event
   * arrives when a refund it was waiting for is closed as failed: that part is
   * reversed then, also once.
   */
  async onCreditSaleVoided(data: CreditSaleLifecycleEvent) {
    return this.withCreditSaleInterest(data, () => this.voidCreditSale(data));
  }

  private async voidCreditSale(data: CreditSaleLifecycleEvent) {
    const entry = await this.postCreditSaleVoid(data);
    // Processed after the reactivation, which found nothing to undo then: the
    // sale is alive, so it goes back to the books. Posts nothing if it is there.
    const order = await this.prisma.withoutScope().orders.findFirst({
      where: { id: data.order_id, stores: { organization_id: data.organization_id } },
      select: { state: true },
    });
    if (order && order.state !== 'cancelled') await this.reactivateCreditSale(data);
    return entry;
  }

  /**
   * QUI-1398 — runs a step of a credit sale and then leaves its interest as the
   * sale is now, also when the entry of the step failed: that one waits in the
   * tray by itself. Throws the error that is not there yet, if any.
   */
  private async withCreditSaleInterest<T>(
    data: CreditSaleLifecycleEvent,
    run: () => Promise<T>,
  ): Promise<T> {
    let result: T | undefined;
    const errors: unknown[] = [];
    try {
      result = await run();
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.syncCreditSaleInterest(data);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) {
      throw errors.find((error) => !this.errors_in_tray.has(error as Error)) ?? errors[0];
    }
    return result as T;
  }

  /**
   * QUI-1398 — posts the difference between the interest in the books and the one
   * the sale keeps today: all of it while the sale is alive (cancelling a product
   * keeps what was agreed) except what somebody chose to take off when products were
   * returned, none when it is cancelled or left without products. The interest given
   * back in money has its own entry (`onReturnedInterest`) and does not count here.
   * What the customer no longer owes leaves the receivable; what was paid and
   * given back leaves the returns, where the refund booked it as products.
   * Sales without an interest entry (no interest, or sold before it existed) are
   * not touched. Repeating it posts nothing.
   */
  async syncCreditSaleInterest(data: CreditSaleLifecycleEvent) {
    const { order_id, organization_id } = data;
    const find = (source_type: string, source_id: number) =>
      this.postedCreditSaleEntry(organization_id, source_type, source_id);
    const first = await find(CREDIT_SALE_INTEREST_SOURCE, order_id);
    if (!first) return null;
    return this.withOrderReturnLock(order_id, undefined, async () => {
      const db = this.prisma.withoutScope();
      const order = await db.orders.findFirst({
        where: { id: order_id, stores: { organization_id } },
        select: { state: true },
      });
      if (!order) return null;
      const chosen = decidedInterestOf(
        await db.refunds.findMany({
          where: { order_id, state: 'completed' },
          select: REFUND_INTEREST_SELECT,
        }),
      );
      const creditOf = (entry: CreditSaleEntry, label: string) =>
        entry.accounting_entry_lines
          .filter((line) => (line.description ?? '').startsWith(label))
          .reduce((sum, line) => sum + toCents(line.credit_amount) - toCents(line.debit_amount), 0n);
      const booked_interest = creditOf(first, CREDIT_SALE_INTEREST_LINE);
      const given_back = BigInt(chosen.refunded);
      const agreed = booked_interest > given_back ? booked_interest - given_back : 0n;
      const forgiven = BigInt(chosen.forgiven);
      let last: CreditSaleEntry = first;
      const booked = { unowed: 0n, refunded: 0n };
      for (;;) {
        const next = await find(CREDIT_SALE_INTEREST_ADJUSTED_SOURCE, last.id);
        if (!next) break;
        last = next;
        const refunded = creditOf(next, REFUNDED_INTEREST_LINE);
        booked.refunded += refunded;
        booked.unowed -= creditOf(next, CREDIT_SALE_INTEREST_LINE) + refunded;
      }
      // One waiting in the tray is replaced by today's difference.
      const waiting = await this.pendingEntries(organization_id, {
        source_type: CREDIT_SALE_INTEREST_ADJUSTED_SOURCE,
        source_id: last.id,
      });
      if (waiting.length) {
        await this.dropPendingCreditSaleLink(
          organization_id,
          CREDIT_SALE_INTEREST_ADJUSTED_SOURCE,
          last.id,
        );
      }
      const today =
        order.state === 'cancelled'
          ? await this.interestOutOfCancelledSale(order_id, organization_id, agreed)
          : {
              // Reactivating the sale does not take back the money given to the customer.
              refunded: booked.refunded,
              unowed: (await this.creditSaleEmptied(order_id))
                ? agreed - booked.refunded
                : forgiven < agreed ? forgiven : agreed,
            };
      const unowed = today.unowed - booked.unowed;
      const refunded = today.refunded - booked.refunded;
      if (unowed === 0n && refunded === 0n) return null;
      const out = unowed + refunded;
      const store_id = first.store_id ?? data.store_id;
      const amount = (cents: bigint) => Number(formatCents(cents > 0n ? cents : 0n));
      // The mirror debits the income and credits the receivable.
      const lines: (AutoEntryLine | null)[] = AutoEntryService.mirrorLines(first).flatMap((line) => {
        const credit = line.debit_amount > 0 ? -out : unowed;
        return credit === 0n
          ? []
          : [{ ...line, debit_amount: amount(-credit), credit_amount: amount(credit) }];
      });
      if (refunded !== 0n) {
        lines.push(
          await this.resolveAccountLine(
            organization_id,
            'refund.completed.revenue',
            REFUNDED_INTEREST_LINE,
            amount(-refunded),
            amount(refunded),
            store_id,
          ),
        );
      }
      return this.createAutoEntry({
        source_type: CREDIT_SALE_INTEREST_ADJUSTED_SOURCE,
        source_id: last.id,
        source_document: { type: 'order', id: order_id },
        organization_id,
        store_id,
        accounting_entity_id: first.accounting_entity_id ?? undefined,
        description: `${out < 0n ? 'Intereses' : 'Reversa de intereses'} de venta a crédito${data.order_number ? ` - Orden ${data.order_number}` : ` #${order_id}`}`,
        lines,
        user_id: data.user_id,
      });
    });
  }

  /**
   * QUI-1398 — interest the customer had paid and got back with the products: it stops
   * being income and leaves through the channel of the refund. A sale from before its
   * interest was booked never had that income: what was paid is still in the receivable.
   */
  async onReturnedInterest(
    data: {
      refund_id: number;
      order_id: number;
      organization_id: number;
      store_id?: number;
      user_id?: number;
      amount: number;
      payouts: RefundPayoutPart[];
    },
    transaction?: Prisma.TransactionClient,
  ) {
    const { order_id, organization_id, store_id, amount } = data;
    if (!(amount > 0)) return null;
    const sale = await this.postedCreditSaleEntry(
      organization_id, CREDIT_SALE_INTEREST_SOURCE, order_id,
    );
    const is_income =
      sale !== null ||
      (await this.pendingEntries(organization_id, {
        source_type: CREDIT_SALE_INTEREST_SOURCE,
        source_id: order_id,
      })).length > 0;
    const income = sale
      ? AutoEntryService.mirrorLines(sale).find((line) => line.debit_amount > 0)
      : undefined;
    return this.createAutoEntry(
      {
        source_type: REFUND_INTEREST_SOURCE,
        source_id: data.refund_id,
        organization_id,
        store_id,
        // QUI-1451: se deshacen en el libro donde quedó la venta, como su devolución.
        accounting_entity_id:
          sale?.accounting_entity_id ??
          (await orderSaleEntityId(transaction ?? this.prisma.withoutScope(), {
            organization_id,
            order_id,
          })),
        description: `Intereses devueltos - Devolución #${data.refund_id}`,
        lines: [
          income
            ? { ...income, description: REFUNDED_INTEREST_LINE, debit_amount: amount, credit_amount: 0 }
            : await this.resolveAccountLine(
                organization_id,
                is_income
                  ? 'credit_sale.created.interest_income'
                  : 'credit_sale.created.accounts_receivable',
                REFUNDED_INTEREST_LINE,
                amount,
                0,
                store_id,
              ),
          ...(await this.refundChannelLines({ organization_id, store_id, amount, payouts: data.payouts,
            effective_channel: data.payouts[0]?.effective_channel })),
        ],
        user_id: data.user_id,
      },
      transaction,
    );
  }

  /** The last product was cancelled: nobody owes anything of the sale any more. */
  private async creditSaleEmptied(order_id: number): Promise<boolean> {
    const reductions = await this.prisma.withoutScope().order_events.findMany({
      where: { order_id, event_type: CREDIT_DEBT_REDUCED_EVENT },
      select: { payload: true },
    });
    return reductions.some(
      (row) => (row.payload as { closes_sale?: boolean } | null)?.closes_sale === true,
    );
  }

  /**
   * How the interest of a cancelled sale stops being income. What refunds, notes
   * and write-offs take back is first of the sale, and what exceeds it is
   * interest: `refunded` if it was money given back; if a write-off took it out
   * of the receivable, it stays as income, against its expense. The rest is
   * `unowed`: the customer never paid it.
   */
  private async interestOutOfCancelledSale(
    order_id: number,
    organization_id: number,
    agreed: bigint,
  ): Promise<{ unowed: bigint; refunded: bigint }> {
    const standing = await this.creditSaleStanding(order_id, organization_id);
    // The sale waits in the tray: its retry comes back here.
    if (!standing) return { unowed: agreed, refunded: 0n };
    const returned = await this.creditSaleReturned(
      order_id,
      organization_id,
      standing.since,
      standing.since_entry_id,
    );
    const sale = (await this.creditSaleMirror(order_id, organization_id, standing))
      .filter(
        (line) =>
          !SALE_LINE_ROLE.discounts.some((text) => (line.description ?? '').startsWith(text)),
      )
      .reduce((sum, line) => sum + toCents(line.credit_amount), 0n);
    /** Part of the interest in what exceeds the sale. */
    const beyondSale = (cents: bigint) => {
      const beyond = cents > sale ? cents - sale : 0n;
      return beyond < agreed ? beyond : agreed;
    };
    return {
      unowed: agreed - beyondSale(returned.cents),
      refunded: beyondSale(returned.cents - returned.write_off_cents),
    };
  }

  private async postCreditSaleVoid(data: CreditSaleLifecycleEvent) {
    return this.withOrderReturnLock(data.order_id, undefined, async () => {
      let standing = await this.creditSaleStanding(data.order_id, data.organization_id);
      // The reversal waiting in the tray still leaves out a refund that failed.
      if (
        standing &&
        !standing.voided &&
        standing.pending &&
        (await this.hasFailedRefund(data.order_id, null))
      ) {
        await this.dropPendingCreditSaleLink(
          data.organization_id,
          'credit_sale.voided',
          standing.entry.id,
        );
        // Its retry may have posted it meanwhile.
        standing = await this.creditSaleStanding(data.order_id, data.organization_id);
      }
      if (!standing || standing.voided) {
        this.logger.debug(
          `credit_sale.voided #${data.order_id}: ` +
            (standing ? `ya reversada (asiento #${standing.entry.id})` : 'la venta no tiene asiento'),
        );
        if (standing?.pending) {
          await this.dropPendingCreditSaleLink(
            data.organization_id,
            'credit_sale.reinstated',
            standing.entry.id,
          );
        }
        if (!standing) return null;
        return (await this.postCreditSaleVoidRest(data, standing)) ?? standing.entry;
      }
      if (standing.pending_rebook) {
        await this.dropPendingCreditSaleLink(
          data.organization_id,
          'credit_sale.reinstated',
          standing.entry.id,
        );
      }
      if (standing.pending) {
        this.logger.debug(`credit_sale.voided #${data.order_id}: la reversa ya espera en la bandeja`);
        return null;
      }
      const { entry } = standing;
      // What was cancelled before has its own entry; the cancellation takes the rest.
      await this.postCreditSaleReductions(data, standing);
      const returned = await this.creditSaleReturned(
        data.order_id,
        data.organization_id,
        standing.since,
        standing.since_entry_id,
      );
      const lines = AutoEntryService.remainingCreditSaleLines(
        await this.creditSaleMirror(data.order_id, data.organization_id, standing),
        returned,
      );
      if (!lines.length) {
        this.logger.log(
          `credit_sale.voided #${data.order_id}: las devoluciones ya reversaron toda la venta; sin asiento.`,
        );
        return null;
      }
      return this.createAutoEntry({
        source_type: 'credit_sale.voided',
        source_id: entry.id,
        source_document: { type: 'order', id: data.order_id },
        organization_id: data.organization_id,
        store_id: entry.store_id ?? data.store_id,
        accounting_entity_id: entry.accounting_entity_id ?? undefined,
        description: `Cancelación de venta a crédito${data.order_number ? ` - Orden ${data.order_number}` : ` #${data.order_id}`}`,
        lines,
        user_id: data.user_id,
      });
    });
  }

  /**
   * credit_sale.reduced: a product of a credit sale was cancelled, so its value
   * leaves the income, the taxes and the receivable, once. Nothing to do if the
   * sale has no entry (accounting off, or still in the tray: its retry comes
   * back here) or was already cancelled whole.
   */
  async onCreditSaleReduced(data: CreditSaleLifecycleEvent) {
    return this.withCreditSaleInterest(data, () =>
      this.withOrderReturnLock(data.order_id, undefined, async () => {
        const standing = await this.creditSaleStanding(data.order_id, data.organization_id);
        // A cancellation in the tray already left these out of its lines.
        if (!standing || standing.voided || standing.pending) return;
        await this.postCreditSaleReductions(data, standing);
      }),
    );
  }

  /**
   * Posts every reduction of the live sale that has no entry yet, without the part
   * a credit note of the same product already took back.
   */
  private async postCreditSaleReductions(
    data: CreditSaleLifecycleEvent,
    standing: CreditSaleLive & { past: CreditSaleCycle[] },
  ): Promise<void> {
    const { order_id, organization_id } = data;
    const db: ReturnReader = this.prisma.withoutScope();
    const events = await db.order_events.findMany({
      where: {
        order_id,
        event_type: CREDIT_DEBT_REDUCED_EVENT,
        ...AutoEntryService.createdBetween(standing.since),
      },
      orderBy: { id: 'asc' },
      select: { id: true, payload: true },
    });
    if (!events.length) return;
    const booked = new Set(
      (
        await this.documentEntries(
          organization_id,
          [{ source_type: CREDIT_SALE_REDUCED_SOURCE, ids: events.map((event) => event.id) }],
          db,
        )
      ).map((entry) => entry.source_id),
    );
    const { live } = standing;
    const store_id = live.store_id ?? data.store_id;
    const debit = (key: string, label: string, cents: bigint) =>
      this.resolveAccountLine(organization_id, key, label, Number(formatCents(cents)), 0, store_id);
    for (const event of events) {
      if (booked.has(event.id)) continue;
      const reduction = readCreditReduction(event.payload);
      if (!reduction) continue;
      const { tax, tip, base } = reduction;
      const sale_lines = [
        ...(base > 0n ? [await debit('refund.completed.revenue', REFUND_REVENUE_LINE, base)] : []),
        ...(await this.resolveTaxLines({
          organization_id,
          store_id,
          prefix: 'refund.completed',
          suffix: 'payable',
          side: 'debit',
          total: Number(formatCents(tax)),
          breakdown: reduction.tax_breakdown,
          legacyKey: 'refund.completed.vat_payable',
          label: REFUND_TAX_LINE,
        })),
      ];
      const present = sale_lines.filter((line): line is AutoEntryLine => !!line);
      // A credit note may have taken back this product already, whole or in part.
      // Without one of its accounts it goes whole, so that its failure shows.
      const lane =
        present.length === sale_lines.length
          ? await this.ownSaleReversal({
              organization_id,
              order_id,
              current: { kind: 'reduction', id: event.id, cents: base + tax },
            })
          : null;
      const total = (lane?.own_cents ?? base + tax) + tip;
      const own_lines =
        total > 0n
          ? [
              ...(lane ? AutoEntryService.keepOwnPart(present, lane) : sale_lines),
              ...(tip > 0n ? [await debit('payment.received.tip_payable', REFUND_TIP_LINE, tip)] : []),
              ...AutoEntryService.reducedCreditLines(live, total),
            ]
          : [];
      const rest = reduction.closes_sale
        ? await this.restOfClosedSale(data, standing, own_lines)
        : [];
      if (total <= 0n && !rest.length) {
        this.logger.log(
          `credit_sale.reduced #${event.id}: una nota crédito ya reversó el producto cancelado; ` +
            `sin segundo reverso [${lane?.covering_entry_ids.join(', ')}].`,
        );
        continue;
      }
      await this.createAutoEntry({
        source_type: CREDIT_SALE_REDUCED_SOURCE,
        source_id: event.id,
        source_document: { type: 'order', id: order_id },
        organization_id,
        store_id,
        accounting_entity_id: live.accounting_entity_id ?? undefined,
        description: `Producto cancelado de venta a crédito${data.order_number ? ` - Orden ${data.order_number}` : ` #${order_id}`}`,
        lines: [...own_lines, ...rest],
        user_id: data.user_id,
      });
    }
  }

  /**
   * The last product was cancelled: what the sale still holds after `own_lines`
   * and its returns. It is there when a product left the order without lowering
   * the debt («Modificar»), and nobody owes it any more. Named like any other
   * reversal, so that a later credit note does not take it back again.
   */
  private async restOfClosedSale(
    { order_id, organization_id }: CreditSaleLifecycleEvent,
    standing: CreditSaleLive & { past: CreditSaleCycle[] },
    own_lines: (AutoEntryLine | null)[],
  ): Promise<AutoEntryLine[]> {
    const own = own_lines.filter((line): line is AutoEntryLine => !!line);
    // Without one of its accounts the entry has to fail as it is.
    if (own.length !== own_lines.length) return [];
    const returned = await this.creditSaleReturned(
      order_id,
      organization_id,
      standing.since,
      standing.since_entry_id,
    );
    for (const line of own) {
      const debited = toCents(line.debit_amount);
      returned.cents += debited;
      addComponents(returned.debits, new Map([[line.account_code, debited]]));
      addComponents(
        returned.credits,
        new Map([[line.account_code, toCents(line.credit_amount)]]),
      );
    }
    const rest = AutoEntryService.remainingCreditSaleLines(
      await this.creditSaleMirror(order_id, organization_id, standing),
      returned,
    );
    return rest.map((line) => {
      if (!(line.debit_amount > 0)) return line;
      const text = line.description ?? '';
      const description = text.startsWith(CREDIT_SALE_LINE.shipping)
        ? REFUND_SHIPPING_LINE
        : text.startsWith(CREDIT_SALE_LINE.revenue)
          ? REFUND_REVENUE_LINE
          : text.startsWith(SALE_LINE_ROLE.tip)
            ? REFUND_TIP_LINE
            : `${REFUND_TAX_LINE}${/ \(\w+\)$/.exec(text)?.[0] ?? ''}`;
      return { ...line, description };
    });
  }

  /**
   * What a cancelled product stops being owed: the receivable of the sale, and
   * its share of what the customer was going to withhold, in the same accounts.
   */
  private static reducedCreditLines(live: CreditSaleEntry, total: bigint): AutoEntryLine[] {
    const credits = AutoEntryService.mirrorLines(live).filter(
      (line) =>
        line.credit_amount > 0 &&
        !SALE_LINE_ROLE.discounts.some((text) => (line.description ?? '').startsWith(text)),
    );
    const parts = proportional(total, credits.map((line) => toCents(line.credit_amount)));
    return credits.flatMap((line, index) =>
      parts[index] > 0n ? [{ ...line, credit_amount: Number(formatCents(parts[index])) }] : [],
    );
  }

  /** Completes a posted cancellation with what a failed refund left behind. */
  private async postCreditSaleVoidRest(
    data: CreditSaleLifecycleEvent,
    standing: CreditSaleLive & {
      entry: CreditSaleEntry;
      past: CreditSaleCycle[];
      rest_id: number;
    },
  ) {
    const { entry, rest_id } = standing;
    const { order_id, organization_id } = data;
    const lines = await this.missingFromVoid(
      order_id,
      organization_id,
      standing,
      entry,
      await this.creditSaleMirror(order_id, organization_id, standing),
    );
    if (!lines.length) return null;
    // An earlier try that waits in the tray is replaced by today's lines.
    await this.dropPendingCreditSaleLink(
      data.organization_id,
      CREDIT_SALE_VOID_REST_SOURCE,
      rest_id,
    );
    return this.createAutoEntry({
      source_type: CREDIT_SALE_VOID_REST_SOURCE,
      source_id: rest_id,
      source_document: { type: 'order', id: data.order_id },
      organization_id: data.organization_id,
      store_id: entry.store_id ?? data.store_id,
      accounting_entity_id: entry.accounting_entity_id ?? undefined,
      description: `Cancelación de venta a crédito, reembolso fallido${data.order_number ? ` - Orden ${data.order_number}` : ` #${data.order_id}`}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * QUI-1451 — libro de una venta a crédito, o de sus intereses, que se reintenta:
   * el de la otra parte si ya está registrada. Los abonos bajan una sola cartera, y
   * partida en dos libros ninguno quedaría en cero.
   */
  async creditSaleBook(payload: AutoEntryEventData): Promise<number | undefined> {
    const { organization_id, source_id: order_id, accounting_entity_id } = payload;
    if (accounting_entity_id != null || !order_id) return accounting_entity_id;
    const db = this.prisma.withoutScope();
    return payload.source_type === CREDIT_SALE_INTEREST_SOURCE
      ? orderSaleEntityId(db, { organization_id, order_id })
      : postedOriginEntityId(db, organization_id, [
          { source_type: CREDIT_SALE_INTEREST_SOURCE, ids: [order_id] },
        ]);
  }

  /**
   * QUI-1361 — the entry of a credit sale had failed and its retry has just
   * posted it. If the sale, or one of its products, was cancelled meanwhile, the
   * cancellation found nothing to reverse: it is reversed now. The order is read after posting, so
   * a cancellation that arrives later finds the entry by itself.
   */
  async voidRetriedCreditSale(data: { order_id: number; organization_id: number; user_id?: number }) {
    const order = await this.prisma.withoutScope().orders.findFirst({
      where: { id: data.order_id, stores: { organization_id: data.organization_id } },
      select: { state: true, order_number: true, store_id: true },
    });
    if (!order) return null;
    const event = { ...data, order_number: order.order_number, store_id: order.store_id };
    if (order.state === 'cancelled') return this.onCreditSaleVoided(event);
    await this.onCreditSaleReduced(event);
    return null;
  }

  /**
   * QUI-1361 — a cancellation or reactivation failed. If its entry is not in the
   * tray yet (reading the sale or its returns failed), the event itself goes
   * there, so the sale does not stay in the books unnoticed. Never throws.
   */
  async recordCreditSaleLifecycleFailure(event: CreditSaleLifecycleEvent, error: unknown) {
    const cause = error instanceof Error ? error : new Error(String(error));
    if (this.errors_in_tray.has(cause)) return;
    await this.entry_failure_service.recordFailure(
      {
        source_type: CREDIT_SALE_LIFECYCLE_SOURCE,
        source_id: event.order_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        user_id: event.user_id,
        description: `Cancelación o reactivación de venta a crédito${event.order_number ? ` - Orden ${event.order_number}` : ` #${event.order_id}`}`,
        lines: [],
      },
      cause,
    );
  }

  /**
   * Retry of that row. The sale may have been reactivated or cancelled again
   * since: the state of the order today decides, and both paths post only what
   * is missing.
   */
  async retryCreditSaleLifecycle(data: { order_id: number; organization_id: number; user_id?: number }) {
    const order = await this.prisma.withoutScope().orders.findFirst({
      where: { id: data.order_id, stores: { organization_id: data.organization_id } },
      select: { state: true, order_number: true, store_id: true },
    });
    if (!order) return;
    const enabled = await this.fiscal_gate.isSubflowEnabled(
      data.organization_id,
      order.store_id,
      'credit_sales',
    );
    if (!enabled) return;
    const event = { ...data, order_number: order.order_number, store_id: order.store_id };
    if (order.state === 'cancelled') await this.onCreditSaleVoided(event);
    else {
      await this.onCreditSaleReactivated(event);
      await this.onCreditSaleReduced(event);
    }
  }

  /**
   * QUI-1361 — credit_sale.reactivated: undoes the entry of the cancellation. If
   * a total credit note had taken the sale out of the books, it comes back for
   * what the cancellation would have reversed without that note, which is what
   * the order and its receivable owe again.
   */
  async onCreditSaleReactivated(data: CreditSaleLifecycleEvent) {
    return this.withCreditSaleInterest(data, () => this.reactivateCreditSale(data));
  }

  private async reactivateCreditSale(data: CreditSaleLifecycleEvent) {
    return this.withOrderReturnLock(data.order_id, undefined, async () => {
      let standing = await this.creditSaleStanding(data.order_id, data.organization_id);
      if (standing && !standing.voided && standing.pending) {
        await this.dropPendingCreditSaleLink(
          data.organization_id,
          'credit_sale.voided',
          standing.entry.id,
        );
        // Its retry may have posted it meanwhile.
        standing = await this.creditSaleStanding(data.order_id, data.organization_id);
      }
      if (standing?.voided) {
        await this.dropPendingCreditSaleLink(
          data.organization_id,
          CREDIT_SALE_VOID_REST_SOURCE,
          standing.rest_id,
        );
        standing = await this.creditSaleStanding(data.order_id, data.organization_id);
      }
      if (!standing) return null;
      const { entry } = standing;
      const lines =
        (await this.linesTakenByUndoneNotes(data, standing)) ??
        (standing.voided ? AutoEntryService.netLines(AutoEntryService.mirrorLines(entry)) : []);
      if (!lines.length) return null;
      return this.createAutoEntry({
        source_type: 'credit_sale.reinstated',
        source_id: entry.id,
        source_document: { type: 'order', id: data.order_id },
        organization_id: data.organization_id,
        store_id: entry.store_id ?? data.store_id,
        accounting_entity_id: entry.accounting_entity_id ?? undefined,
        description: `Reactivación de venta a crédito${data.order_number ? ` - Orden ${data.order_number}` : ` #${data.order_id}`}`,
        lines,
        user_id: data.user_id,
      });
    });
  }

  /**
   * The sale a reactivation books again when a total credit note had reversed it
   * (whole or in part). `null`: no such note in the books.
   */
  private async linesTakenByUndoneNotes(
    data: CreditSaleLifecycleEvent,
    standing: NonNullable<Awaited<ReturnType<AutoEntryService['creditSaleStanding']>>>,
  ): Promise<AutoEntryLine[] | null> {
    const { order_id, organization_id } = data;
    const before = await this.reactivatedAt(order_id, new Date());
    const candidates = await this.notesUndoneByReactivation(order_id, organization_id, before);
    if (!candidates.length) return null;
    const db: ReturnReader = this.prisma.withoutScope();
    const current = await db.invoices.findMany({
      where: {
        id: { in: candidates },
        ...(standing.since ? { created_at: { gte: standing.since } } : {}),
      },
      select: { id: true },
    });
    const notes = current.map((row) => row.id);
    const booked = await this.documentEntries(
      organization_id,
      [{ source_type: 'credit_note.accepted', ids: notes }],
      db,
    );
    if (!booked.length) return null;
    const returned = await this.creditSaleReturned(
      order_id,
      organization_id,
      standing.since,
      standing.since_entry_id,
      { notes, before },
    );
    return AutoEntryService.remainingCreditSaleLines(
      await this.creditSaleMirror(order_id, organization_id, standing),
      returned,
    ).map((line) => ({
      ...line,
      debit_amount: line.credit_amount,
      credit_amount: line.debit_amount,
    }));
  }

  private static mirrorLines(entry: CreditSaleEntry): AutoEntryLine[] {
    return entry.accounting_entry_lines.map((line) => AutoEntryService.mirrorLine(line));
  }

  /** Posted line with debit and credit swapped: same account, text and customer. */
  private static mirrorLine(line: CreditSaleEntryLine): AutoEntryLine {
    return {
      account_code: line.account.code,
      description: line.description ?? '',
      debit_amount: Number(line.credit_amount),
      credit_amount: Number(line.debit_amount),
      posted_account: true,
      third_party: line.third_party_id
        ? {
            id: line.third_party_id,
            type: (line.third_party_type as AutoEntryThirdParty['type']) || 'customer',
            name: line.third_party_name ?? undefined,
            tax_id: line.third_party_tax_id ?? undefined,
          }
        : undefined,
    };
  }

  /**
   * Of the mirror of a credit sale, the part its returns have not taken back.
   * Taxes, tip and withholdings go down to exactly zero in their own accounts;
   * the income takes the rest, net of the discount, as the refunds do (they
   * debit the returns account, not the one of the income).
   */
  private static remainingCreditSaleLines(
    mirror: AutoEntryLine[],
    returned: {
      cents: bigint;
      debits: Map<string, bigint>;
      credits: Map<string, bigint>;
      waiting: { tax: bigint; tip: bigint; withholding: bigint };
    },
  ): AutoEntryLine[] {
    if (returned.cents <= 0n) return mirror;
    const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);
    const least = (a: bigint, b: bigint) => (a < b ? a : b);
    const starts = (line: AutoEntryLine, prefixes: readonly string[]) =>
      prefixes.some((prefix) => (line.description ?? '').startsWith(prefix));

    const debit_lines = mirror.filter((line) => line.debit_amount > 0);
    const credit_lines = mirror.filter(
      (line) => line.credit_amount > 0 && !starts(line, SALE_LINE_ROLE.discounts),
    );
    const total = sum(credit_lines.map((line) => toCents(line.credit_amount)));
    const left = total - returned.cents;
    if (left <= 0n) return [];

    /** What each line still holds, after what its account already gave back. */
    const holds = (lines: AutoEntryLine[], side: 'debit_amount' | 'credit_amount', used: Map<string, bigint>) => {
      const pool = new Map(used);
      return lines.map((line) => {
        const cents = toCents(line[side]);
        const taken = least(cents, pool.get(line.account_code) ?? 0n);
        pool.set(line.account_code, (pool.get(line.account_code) ?? 0n) - taken);
        return cents - taken;
      });
    };
    /** Takes `cents` from the values, in proportion. */
    const take = (values: bigint[], cents: bigint) => {
      const amount = least(cents, sum(values));
      if (amount <= 0n) return values;
      const parts = proportional(amount, values);
      return values.map((value, index) => value - parts[index]);
    };
    /** `cents` spread over the lines by what they hold. */
    const spread = (values: bigint[], cents: bigint, fallback: bigint[]) =>
      proportional(cents, sum(values) > 0n ? values : fallback);

    const isIncome = (line: AutoEntryLine) =>
      starts(line, [CREDIT_SALE_LINE.revenue, CREDIT_SALE_LINE.shipping]);
    const income = debit_lines.filter(isIncome);
    const tips = debit_lines.filter((line) => starts(line, [SALE_LINE_ROLE.tip]));
    const taxes = debit_lines.filter((line) => !income.includes(line) && !tips.includes(line));
    const liabilities = [...taxes, ...tips];
    let owed = [
      ...take(holds(taxes, 'debit_amount', returned.debits), returned.waiting.tax),
      ...take(holds(tips, 'debit_amount', returned.debits), returned.waiting.tip),
    ];
    if (sum(owed) > left || !income.length) {
      owed = spread(owed, left, liabilities.map((line) => toCents(line.debit_amount)));
    }
    const income_cents = left - sum(owed);
    const earned = income_cents > 0n
      ? spread(
          holds(income, 'debit_amount', returned.debits),
          income_cents,
          income.map((line) => toCents(line.debit_amount)),
        )
      : income.map(() => 0n);

    const named = credit_lines.filter((line) => starts(line, [CREDIT_SALE_LINE.receivable]));
    const receivable = named.length
      ? named
      : [...credit_lines].sort((a, b) => b.credit_amount - a.credit_amount).slice(0, 1);
    const withheld = credit_lines.filter((line) => !receivable.includes(line));
    let suffered = take(
      holds(withheld, 'credit_amount', returned.credits),
      returned.waiting.withholding,
    );
    if (sum(suffered) > left) suffered = take(suffered, sum(suffered) - left);
    const receivable_cents = left - sum(suffered);
    const owing = receivable_cents > 0n
      ? proportional(receivable_cents, receivable.map((line) => toCents(line.credit_amount)))
      : receivable.map(() => 0n);

    const debits = new Map<AutoEntryLine, bigint>();
    liabilities.forEach((line, index) => debits.set(line, owed[index]));
    income.forEach((line, index) => debits.set(line, earned[index]));
    const credits = new Map<AutoEntryLine, bigint>();
    receivable.forEach((line, index) => credits.set(line, owing[index]));
    withheld.forEach((line, index) => credits.set(line, suffered[index]));
    return mirror.flatMap((line) => {
      const debit = debits.get(line) ?? 0n;
      const credit = credits.get(line) ?? 0n;
      if (debit <= 0n && credit <= 0n) return [];
      return [
        {
          ...line,
          debit_amount: Number(formatCents(debit)),
          credit_amount: Number(formatCents(credit)),
        },
      ];
    });
  }

  /**
   * QUI-1398 — interest of a credit sale: Debit Accounts Receivable, Credit
   * Interest income. Recognized with the sale, which is when the customer starts
   * owing it in Cartera; the abonos then lower one single receivable.
   */
  async onCreditSaleInterest(data: {
    order_id: number;
    organization_id: number;
    store_id?: number;
    order_number?: string;
    interest_amount: number;
    user_id?: number;
  }) {
    const { order_id, organization_id, store_id, interest_amount } = data;
    if (!(interest_amount > 0)) return null;
    const order_ref = data.order_number ? ` - Orden ${data.order_number}` : '';
    const entry = await this.createAutoEntry({
      source_type: CREDIT_SALE_INTEREST_SOURCE,
      source_id: order_id,
      organization_id,
      store_id,
      description: `Intereses de venta a crédito #${order_id}${order_ref}`,
      lines: [
        await this.resolveAccountLine(
          organization_id,
          'credit_sale.created.accounts_receivable',
          `CxC intereses${order_ref}`,
          interest_amount,
          0,
          store_id,
        ),
        await this.resolveAccountLine(
          organization_id,
          'credit_sale.created.interest_income',
          `${CREDIT_SALE_INTEREST_LINE}${order_ref}`,
          0,
          interest_amount,
          store_id,
        ),
      ],
      user_id: data.user_id,
    });
    // A cancellation processed just before found no interest to take out.
    try {
      await this.syncCreditSaleInterest(data);
    } catch (error) {
      await this.recordCreditSaleLifecycleFailure(data, error);
    }
    return entry;
  }

  /**
   * credit_sale.created: Debit Accounts Receivable, Credit Revenue + VAT Payable
   * For POS credit sales (requires_payment = false)
   */
  async onCreditSaleCreated(data: {
    order_id: number;
    organization_id: number;
    store_id?: number;
    /** Libro de la venta, si no es el vigente (QUI-1451). */
    accounting_entity_id?: number;
    order_number?: string;
    subtotal_amount: number;
    tax_amount: number;
    tax_breakdown?: TaxBreakdownItem[];
    withholding_breakdown?: WithholdingLine[];
    discount_amount?: number;
    /**
     * Plan Despacho Economía — FASE 4. Flete de la venta a crédito. En crédito
     * `subtotal_amount` YA excluye el flete y `total_amount` lo incluye, por lo
     * que el flete se acredita como línea separada (414505) SIN restarlo del
     * revenue; así CR (subtotal + IVA + flete) = DR CxC (grand_total).
     */
    shipping_amount?: number;
    total_amount: number;
    /**
     * Propina de la orden (sin IVA). `total_amount` (= grand_total) ya la
     * incluye en el DR 1305; se acredita al mismo pasivo custodio que
     * payment.received (`payment.received.tip_payable`) para que cuadre.
     */
    tip_amount?: number;
    user_id?: number;
    /** Snapshot del cliente de la venta a crédito. Ver onPaymentReceived. */
    customer?: { id: number; name?: string; tax_id?: string };
    /** Override opcional (venta de folio hotelero): por defecto `credit_sale.created`. */
    source_type?: string;
    /** Override opcional de la descripción del asiento. */
    description?: string;
  }) {
    // r14 H1: an autorretención (`self`) never moves this document's counterparty balance.
    data = {
      ...data,
      withholding_breakdown: splitWithholdingByRole(data.withholding_breakdown).others,
    };
    const sale_source_type = data.source_type ?? 'credit_sale.created';
    const customer_third_party: AutoEntryThirdParty | undefined = data.customer
      ? {
          id: data.customer.id,
          type: 'customer',
          name: data.customer.name,
          tax_id: data.customer.tax_id,
        }
      : undefined;

    const order_ref = data.order_number ? ` - Orden ${data.order_number}` : '';
    const discount = Number(data.discount_amount || 0);

    // Caso 2 (retenido): reduce receivable by withholding, recognize asset 1355.
    const wh_total = (data.withholding_breakdown ?? []).reduce(
      (sum, l) => sum + Number(l.amount || 0),
      0,
    );
    const accounts_receivable = Math.max(
      0,
      Number(data.total_amount || 0) - wh_total,
    );

    const lines: (AutoEntryLine | null)[] = [
      await this.resolveAccountLine(
        data.organization_id,
        'credit_sale.created.accounts_receivable',
        `${CREDIT_RECEIVABLE_LINE}${order_ref}`,
        accounts_receivable,
        0,
        data.store_id,
        customer_third_party,
      ),
    ];

    // Discount line (debit contra-revenue account 4175)
    if (discount > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'credit_sale.created.sales_discount',
          `Descuento venta a crédito${order_ref}`,
          discount,
          0,
          data.store_id,
        ),
      );
    }

    lines.push(
      ...(await this.resolveSaleRevenueLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        source: { kind: 'order', order_id: data.order_id },
        revenue_total: data.subtotal_amount,
        default_mapping_key: 'credit_sale.created.revenue',
        label: `Ingreso venta a crédito${order_ref}`,
      })),
    );

    // Plan Despacho Economía — FASE 4. Línea separada de flete (414505). En
    // crédito, `subtotal_amount` YA excluye el flete y `total_amount` (=DR CxC)
    // lo incluye; SOLO se añade la línea CR de flete (no se resta del revenue),
    // de lo contrario el asiento no cuadra cuando `shipping_amount > 0`.
    const shipping_amount = Math.max(0, Number(data.shipping_amount || 0));
    if (shipping_amount > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'credit_sale.created.shipping_income',
          `Ingreso por flete${order_ref}`,
          0,
          shipping_amount,
          data.store_id,
        ),
      );
    }

    lines.push(
      ...(await this.resolveTaxLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        prefix: 'credit_sale.created',
        suffix: 'payable',
        side: 'credit',
        total: data.tax_amount,
        breakdown: data.tax_breakdown,
        legacyKey: 'credit_sale.created.vat_payable',
        label: `IVA venta a crédito${order_ref}`,
        source_type: sale_source_type,
        source_id: data.order_id,
      })),
    );

    // Caso 2: asset debit per withholding type (135510/135515/135517).
    lines.push(
      ...(await this.resolveWithholdingLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        breakdown: data.withholding_breakdown,
        side: 'debit',
        source_id: data.order_id,
      })),
    );

    // Propina: la 1305 (grand_total) la incluye; sin este CR el asiento no
    // cuadra y el guard de balance lo rechaza. Mismo pasivo que el carril POS.
    const tip = Number(data.tip_amount || 0);
    if (tip > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'payment.received.tip_payable',
          `Propina por pagar${order_ref}`,
          0,
          tip,
          data.store_id,
        ),
      );
    }

    return this.createAutoEntry({
      source_type: sale_source_type,
      source_id: data.order_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(data.accounting_entity_id != null && {
        accounting_entity_id: data.accounting_entity_id,
      }),
      description: data.description ?? `Venta a crédito #${data.order_id}${order_ref}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * expense.approved: Debit Expense account, Credit Accounts Payable
   */
  async onExpenseApproved(data: {
    expense_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    user_id?: number;
    /** QUI-1419: fecha del gasto (solo día); sin ella, el asiento queda con la de hoy. */
    expense_date?: Date | null;
    /** r8 H3: what `expense_id` identifies (default: an `expenses` row). */
    expense_kind?: ExpenseEventKind;
    /**
     * Solo el documento soporte de la plataforma lo trae: separa el IVA
     * descontable y las retenciones como lo hace el de las tiendas. Un gasto
     * normal no lo trae y su asiento no cambia.
     */
    support_document?: SupportDocumentAmounts;
    /**
     * Snapshot del proveedor/acreedor del gasto. NOTA: el modelo `expenses`
     * genérico no tiene `supplier_id` propio (confirmado — solo
     * `vendor_support_documents`, un flujo DIAN aparte, liga a `suppliers`).
     * Se deja el campo opcional listo para el día que expense-flow.service.ts
     * lo resuelva desde `expense_categories`/vendor y lo agregue al payload;
     * hoy siempre llega `undefined` y la línea se postea igual que antes.
     */
    supplier?: { id: number; name?: string; tax_id?: string };
  }) {
    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;
    const category_account_code = await this.expenseCategoryAccountCode(data);
    const vat = Number(data.support_document?.tax_amount ?? 0);
    const breakdown = data.support_document?.withholding_breakdown ?? [];
    const withheld = breakdown.reduce(
      (sum, line) => sum + Number(line.amount || 0),
      0,
    );

    const lines: (AutoEntryLine | null)[] = await Promise.all([
      this.resolveEntityOrMappingLine({
        org_id: data.organization_id,
        entity_account_code: category_account_code,
        rule: EXPENSE_CATEGORY_ACCOUNT_RULE,
        organization_wide: true,
        mapping_key: 'expense.approved.expense',
        description: 'Expense',
        debit_amount: vat > 0 ? roundCents(data.amount - vat) : data.amount,
        credit_amount: 0,
        store_id: data.store_id,
        source_id: data.expense_id,
      }),
      this.resolveAccountLine(
        data.organization_id,
        'expense.approved.accounts_payable',
        SUPPORT_DOCUMENT_LINE.payable,
        0,
        withheld > 0 ? roundCents(data.amount - withheld) : data.amount,
        data.store_id,
        supplier_third_party,
      ),
    ]);
    if (vat > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'support_document.accepted.vat_deductible',
          SUPPORT_DOCUMENT_LINE.vat,
          vat,
          0,
          data.store_id,
        ),
      );
    }
    if (withheld > 0) {
      lines.push(
        ...(await this.resolveWithholdingLines({
          organization_id: data.organization_id,
          store_id: data.store_id,
          breakdown,
          side: 'credit',
          source_id: data.expense_id,
        })),
      );
    }

    return this.createExpenseEntry(data, {
      source_type: 'expense.approved',
      source_id: data.expense_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      entry_date: dateOnlyEntryDate(data.expense_date),
      description: `Expense approved #${data.expense_id}`,
      lines,
      user_id: data.user_id,
    });
  }


  /**
   * platform_invoice.payment_received: DR Caja/Bancos → CR Cuentas por Cobrar.
   * Cobro (total o parcial) de una factura de PLATAFORMA emitida a crédito: el
   * asiento `invoice.accepted` dejó DR 1305; cada cobro cierra esa CxC.
   * `source_id` = id de la evidencia del pago (un asiento por cobro; los
   * abonos parciales NO colisionan). Sin `store_id`: corre a nivel de
   * organización con la entidad contable del payload. Fecha = `paid_at`
   * ancla en medianoche UTC del día calendario (misma convención que
   * `resolveEntryDate`, TZ Bogotá).
   */
  async onPlatformInvoicePaymentReceived(data: PlatformInvoiceCashMovement) {
    return this.postPlatformInvoiceCash('platform_invoice.payment_received', data);
  }

  /**
   * platform_invoice.payment_refunded: DR Cuentas por Cobrar → CR Caja/Bancos.
   * El dinero de un cobro ya registrado volvió al cliente: es su espejo, contra
   * las mismas cuentas. No toca el ingreso ni «Devoluciones»: eso lo reversa la
   * nota crédito de la factura, que además cierra la CxC que queda abierta acá.
   * `source_id` = id de la evidencia del cobro (una salida por cobro).
   */
  async onPlatformInvoicePaymentRefunded(data: PlatformInvoiceCashMovement) {
    return this.postPlatformInvoiceCash('platform_invoice.payment_refunded', data);
  }

  private async postPlatformInvoiceCash(
    source_type: 'platform_invoice.payment_received' | 'platform_invoice.payment_refunded',
    data: PlatformInvoiceCashMovement,
  ) {
    const is_refund = source_type === 'platform_invoice.payment_refunded';
    const existing = await this.prisma
      .withoutScope()
      .accounting_entries.findFirst({
        where: {
          organization_id: data.organization_id,
          source_type,
          source_id: data.evidence_id,
          accounting_entity_id: data.accounting_entity_id,
        },
      });
    if (existing) {
      this.logger.warn(
        `Auto-entry ${source_type}#${data.evidence_id} already exists; skipping duplicate`,
      );
      return existing;
    }

    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(data.paid_at ?? '');
    const entry_date = match
      ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
      : undefined;

    const cash_bank_key = this.resolveCashBankKey(data.payment_method, {
      organization_id: data.organization_id,
      source_type,
      source_id: data.evidence_id,
    });
    const ref = data.reference ? ` (${data.reference})` : '';
    const label = `${is_refund ? 'Devolución del cobro' : 'Cobro'} factura ${data.document_number}${ref}`;

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        cash_bank_key,
        label,
        is_refund ? 0 : data.amount,
        is_refund ? data.amount : 0,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'payment.received.accounts_receivable',
        is_refund ? `CxC ${label}` : `Recaudo CxC ${label}`,
        is_refund ? data.amount : 0,
        is_refund ? 0 : data.amount,
      ),
    ]);

    return this.createAutoEntry({
      source_type,
      source_id: data.evidence_id,
      organization_id: data.organization_id,
      accounting_entity_id: data.accounting_entity_id,
      entry_date,
      description: label,
      lines,
      user_id: data.user_id ?? undefined,
    });
  }

  /**
   * expense.paid: Debit Accounts Payable, Credit Cash/Bank
   */
  async onExpensePaid(data: {
    expense_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    user_id?: number;
    /** QUI-1419: momento en que se pagó. */
    paid_at?: Date | null;
    /** Snapshot del proveedor/acreedor. Ver onExpenseApproved. */
    supplier?: { id: number; name?: string; tax_id?: string };
    expense_kind?: ExpenseEventKind;
  } & ExpensePaymentOrigin) {
    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;

    // El documento soporte de la plataforma no nace en una tienda.
    const accounting_entity_id =
      data.expense_kind === 'vendor_support_document'
        ? undefined
        : await this.expenseEntityId(data);
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'expense.paid.accounts_payable',
        'Accounts Payable',
        data.amount,
        0,
        data.store_id,
        supplier_third_party,
      ),
      this.expenseMoneyLine(data, {
        cash_key: 'expense.paid.cash',
        description: 'Cash/Bank',
        side: 'credit',
        amount: data.amount,
        accounting_entity_id,
      }),
    ]);

    return this.createExpenseEntry(data, {
      source_type: 'expense.paid',
      source_id: data.expense_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      entry_date: await this.instantEntryDate(data.paid_at, data.store_id),
      description: `Expense paid #${data.expense_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /** QUI-1451 — entidad donde se aprobó el gasto, que es donde está su deuda. */
  private expenseEntityId(data: {
    expense_id: number;
    organization_id: number;
  }): Promise<number | undefined> {
    return postedOriginEntityId(
      this.prisma.withoutScope(),
      data.organization_id,
      [{ source_type: 'expense.approved', ids: [data.expense_id] }],
    );
  }

  /**
   * QUI-1423 — the money side of an expense: the account of where it came
   * from. Bank account → its own ledger account (or Bancos when it has none);
   * other means → the clearing account; drawer, or an expense whose origin was
   * never asked → the cash mapping, as always.
   */
  private async expenseMoneyLine(
    data: {
      expense_id: number;
      organization_id: number;
      store_id?: number;
    } & ExpensePaymentOrigin,
    line: {
      cash_key: string;
      description: string;
      side: 'debit' | 'credit';
      amount: number;
      /** Libro del asiento, si no es el vigente (QUI-1451). */
      accounting_entity_id?: number;
    },
    label = `Gasto #${data.expense_id}`,
  ): Promise<AutoEntryLine | null> {
    const debit_amount = line.side === 'debit' ? line.amount : 0;
    const credit_amount = line.side === 'credit' ? line.amount : 0;
    if (data.payment_source === 'bank' && data.bank_account_id) {
      const account_code = await this.resolveBankAccountChartCode(
        data.bank_account_id,
        data.organization_id,
        data.store_id,
        {
          mapping_key: 'payment.received.bank',
          source_id: data.expense_id,
          description: label,
        },
        line.accounting_entity_id,
      );
      if (account_code) {
        return {
          account_code,
          description: line.description,
          debit_amount,
          credit_amount,
        };
      }
    }
    const mapping_key =
      data.payment_source === 'bank'
        ? 'payment.received.bank'
        : data.payment_source === 'other'
          ? 'expense.paid.other'
          : line.cash_key;
    return this.resolveAccountLine(
      data.organization_id,
      mapping_key,
      line.description,
      debit_amount,
      credit_amount,
      data.store_id,
    );
  }

  // ===== ANTICIPOS A EMPLEADOS (QUI-1399) =====

  async bookEmployeeAdvance(step: EmployeeAdvanceStep, event: EmployeeAdvanceMoneyEvent) {
    const entry = await (step === 'delivered'
      ? this.onEmployeeAdvanceDelivered(event)
      : step === 'payment'
        ? this.onEmployeeAdvancePayment(event)
        : this.onEmployeeAdvanceCancelled(event));
    if (entry) {
      const { organization_id, source_type, source_id } =
        this.employeeAdvanceReplay(step, event);
      await this.entry_failure_service.releaseReserved({
        organization_id,
        source_type,
        source_id,
      });
    }
    return entry;
  }

  /**
   * Falló un paso de un anticipo. Si su asiento no alcanzó a quedar en la bandeja
   * (falló al leer la entrega o las cuentas), se guarda el aviso. No lanza.
   */
  async recordEmployeeAdvanceFailure(
    step: EmployeeAdvanceStep,
    event: EmployeeAdvanceMoneyEvent,
    error: unknown,
  ): Promise<void> {
    const cause = error instanceof Error ? error : new Error(String(error));
    if (this.errors_in_tray.has(cause)) return;
    await this.entry_failure_service.recordFailure(
      this.employeeAdvanceReplay(step, event),
      cause,
    );
  }

  /** Fila de la bandeja que al reintentarse repite el paso entero. */
  private employeeAdvanceReplay(
    step: EmployeeAdvanceStep,
    event: EmployeeAdvanceMoneyEvent,
  ) {
    const labels = { delivered: 'Entrega', payment: 'Pago', cancelled: 'Cancelación' };
    return {
      source_type: `employee_advance.${step}`,
      source_id: (step === 'payment' && event.payment_id) || event.advance_id,
      organization_id: event.organization_id,
      store_id: event.store_id,
      user_id: event.user_id,
      description: `${labels[step]} de anticipo ${event.advance_number}`,
      lines: [],
      employee_advance: { step, event },
    };
  }

  /**
   * La entrega de este pago o cancelación, si ya se puede asentar. Si no, el
   * movimiento queda en la bandeja y al reintentarlo se vuelve a comprobar:
   * - la entrega se omitió: asentarlo dejaría la cuenta del empleado en negativo;
   * - la nómina contable de la tienda que entregó está apagada.
   */
  private async bookableDelivery(
    step: EmployeeAdvanceStep,
    event: EmployeeAdvanceMoneyEvent,
  ): Promise<AdvanceDelivery | null> {
    const delivery = await this.advanceDelivery(event);
    if (!delivery) return null;
    const store_id = delivery.store_id ?? event.store_id;
    const enabled = await this.fiscal_gate.isSubflowEnabled(
      event.organization_id,
      store_id ?? null,
      'payroll',
    );
    if (enabled && !delivery.skipped) return delivery;
    const replay = this.employeeAdvanceReplay(step, event);
    await this.entry_failure_service.recordSkip({
      organization_id: replay.organization_id,
      store_id,
      source_type: replay.source_type,
      source_id: replay.source_id,
      ...(delivery.skipped
        ? {
            cause: 'SKIPPED_ORIGIN_UNPOSTED' as const,
            detail:
              `La entrega del anticipo ${event.advance_number} no está en la contabilidad. ` +
              'Reintenta primero la entrega y después este movimiento.',
          }
        : {
            cause: 'SKIPPED_FLOW_DISABLED' as const,
            detail:
              `${replay.description}: la nómina contable está apagada. ` +
              'Enciéndela y reintenta este movimiento.',
          }),
      event_payload: replay,
    });
    return null;
  }

  /** Reintento de esa fila. `true` = no queda nada pendiente. */
  async retryEmployeeAdvance(
    step: EmployeeAdvanceStep,
    event: EmployeeAdvanceMoneyEvent,
  ): Promise<boolean> {
    // Con la nómina contable apagada no se asienta nada: la fila espera. El pago
    // y la cancelación lo comprueban con la tienda que entregó.
    if (
      step === 'delivered' &&
      !(await this.fiscal_gate.isSubflowEnabled(
        event.organization_id,
        event.store_id ?? null,
        'payroll',
      ))
    ) {
      return false;
    }
    if (await this.bookEmployeeAdvance(step, event)) return true;
    // Sin asiento: solo está bien si la entrega nunca pasó por la contabilidad.
    return step !== 'delivered' && !(await this.advanceDelivery(event));
  }

  /**
   * Aparta en la bandeja el asiento de un paso, en la misma transacción que
   * mueve el dinero: si el servidor se detiene no se pierde, y un pago o una
   * cancelación inmediatos ya encuentran la entrega. `books` viene de
   * `employeeAdvanceBooks`.
   */
  async reserveEmployeeAdvance(
    step: EmployeeAdvanceStep,
    event: EmployeeAdvanceMoneyEvent,
    books: { store_id?: number },
    transaction: Prisma.TransactionClient,
  ): Promise<void> {
    await this.entry_failure_service.reserve(
      { ...this.employeeAdvanceReplay(step, event), store_id: books.store_id },
      transaction,
    );
  }

  /**
   * Tienda en cuyos libros va ese paso, o `null` si no se registra. El pago y la
   * cancelación van donde está la entrega, aunque la nómina contable esté
   * apagada: entonces esperan en la bandeja.
   */
  async employeeAdvanceBooks(
    step: EmployeeAdvanceStep,
    data: { advance_id: number; organization_id: number; store_id?: number },
  ): Promise<{ store_id?: number } | null> {
    const { organization_id } = data;
    let store_id = data.store_id;
    if (step === 'delivered') {
      const enabled = await this.fiscal_gate.isSubflowEnabled(
        organization_id,
        store_id ?? null,
        'payroll',
      );
      if (!enabled) return null;
    } else {
      const delivery = await this.advanceDelivery(data);
      if (!delivery) return null;
      store_id = delivery.store_id ?? store_id;
    }
    const allowed = await this.autoAccountingAllowed({
      source_type: `employee_advance.${step}`,
      source_id: data.advance_id,
      organization_id,
      store_id,
      description: '',
      lines: [],
    });
    return allowed ? { store_id } : null;
  }

  /**
   * Por qué ese paso no se podría asentar bien, para avisar antes de mover el
   * dinero. `closed_period`: el mes (o el año) de esa fecha está cerrado en los
   * libros de la entrega. `other_store`: el efectivo entraría a la caja de una
   * tienda con otros libros que la que entregó.
   */
  async employeeAdvanceBlock(
    step: EmployeeAdvanceStep,
    data: {
      advance_id: number;
      organization_id: number;
      store_id?: number;
      /** Día del pago, o el momento de la entrega o cancelación. */
      date: string | Date;
      payment_source?: string | null;
    },
  ): Promise<'closed_period' | 'other_store' | null> {
    const { organization_id, store_id } = data;
    const books = await this.employeeAdvanceBooks(step, data);
    if (
      !books ||
      !(await this.fiscal_gate.isAreaEnabled(
        organization_id,
        books.store_id ?? null,
        'accounting',
      ))
    ) {
      return null;
    }
    const delivery: AdvanceDelivery | null =
      step === 'delivered' ? { store_id } : await this.advanceDelivery(data);
    if (!delivery) return null;
    const booksOf = async (id?: number) =>
      (
        await this.fiscal_scope_service.resolveAccountingEntityForFiscal({
          organization_id,
          store_id: id,
        })
      ).id;
    const accounting_entity_id =
      delivery.accounting_entity_id ?? (await booksOf(delivery.store_id));
    if (
      step === 'payment' &&
      // Sin medio (solo por la API) también se asienta en Caja.
      !['bank', 'other'].includes(data.payment_source ?? '') &&
      delivery.store_id !== store_id &&
      (await booksOf(store_id)) !== accounting_entity_id
    ) {
      return 'other_store';
    }
    // Apagada, el movimiento espera en la bandeja: el mes no lo frena.
    if (
      !(await this.fiscal_gate.isSubflowEnabled(
        organization_id,
        books.store_id ?? null,
        'payroll',
      ))
    ) {
      return null;
    }
    const closed = await findClosedPeriodCovering(this.prisma.withoutScope(), {
      organization_id,
      accounting_entity_id,
      date:
        typeof data.date === 'string'
          ? advancePaymentDay(data.date)
          : await this.resolveEntryDate(delivery.store_id, data.date),
    });
    return closed ? 'closed_period' : null;
  }

  /**
   * Día del hecho en la tienda, no el del reintento: una entrega que esperó en
   * la bandeja conserva su mes. Desde la bandeja el momento llega como texto.
   */
  private advanceEntryDate(
    data: EmployeeAdvanceMoneyEvent,
    store_id?: number,
  ): Promise<Date> {
    return this.resolveEntryDate(
      store_id,
      data.occurred_at ? new Date(data.occurred_at) : undefined,
    );
  }

  /**
   * employee_advance.delivered: DR Anticipos a trabajadores (el empleado lo
   * debe) → CR caja, banco o el medio elegido. La cuenta es la misma que
   * acredita el descuento por nómina, así que al terminar queda en cero.
   */
  async onEmployeeAdvanceDelivered(data: EmployeeAdvanceMoneyEvent) {
    const label = `Anticipo ${data.advance_number}`;
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        EMPLOYEE_ADVANCE_KEY,
        `${label} entregado`,
        data.amount,
        0,
        data.store_id,
        this.advanceEmployee(data),
      ),
      this.advanceMoneyLine(data, 'credit', data.advance_id),
    ]);
    const entry = await this.createAutoEntry({
      source_type: 'employee_advance.delivered',
      source_id: data.advance_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      entry_date: await this.advanceEntryDate(data, data.store_id),
      description: `Entrega de anticipo ${data.advance_number}`,
      lines,
      user_id: data.user_id,
    });
    // Esperó en la bandeja mientras una nómina ya lo descontaba.
    if (entry) {
      await this.carryDeductedAdvances({
        organization_id: data.organization_id,
        advance_id: data.advance_id,
        user_id: data.user_id,
      });
    }
    return entry;
  }

  /**
   * employee_advance.payment: DR caja/banco → CR Anticipos a trabajadores, en
   * los mismos libros de la entrega. `source_id` = id del pago.
   */
  async onEmployeeAdvancePayment(data: EmployeeAdvanceMoneyEvent) {
    if (!data.payment_id) return null;
    const delivery = await this.bookableDelivery('payment', data);
    if (!delivery) return null;
    const booked = { ...data, store_id: delivery.store_id };
    const lines = await Promise.all([
      this.advanceMoneyLine(
        booked,
        'debit',
        data.payment_id,
        delivery.accounting_entity_id,
      ),
      this.advanceReceivableCredit(
        booked,
        delivery,
        `Pago de anticipo ${data.advance_number}`,
      ),
    ]);
    return this.createAutoEntry({
      source_type: 'employee_advance.payment',
      source_id: data.payment_id,
      organization_id: data.organization_id,
      store_id: delivery.store_id,
      accounting_entity_id: delivery.accounting_entity_id,
      ...(data.payment_date && {
        entry_date: advancePaymentDay(data.payment_date),
      }),
      description: `Pago de anticipo ${data.advance_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * employee_advance.cancelled: reversa lo que el empleado todavía debía, en las
   * cuentas donde quedó la entrega. Lo ya descontado o pagado no se toca.
   */
  async onEmployeeAdvanceCancelled(data: EmployeeAdvanceMoneyEvent) {
    const delivery = await this.bookableDelivery('cancelled', data);
    if (!delivery) return null;
    const booked = { ...data, ...delivery.origin, store_id: delivery.store_id };
    const label = `Cancelación de anticipo ${data.advance_number}`;
    const lines = await Promise.all([
      delivery.money
        ? {
            ...delivery.money,
            description: label,
            debit_amount: data.amount,
            credit_amount: 0,
          }
        : this.advanceMoneyLine(
            booked,
            'debit',
            data.advance_id,
            delivery.accounting_entity_id,
          ),
      this.advanceReceivableCredit(booked, delivery, label),
    ]);
    return this.createAutoEntry({
      source_type: 'employee_advance.cancelled',
      source_id: data.advance_id,
      organization_id: data.organization_id,
      store_id: delivery.store_id,
      accounting_entity_id: delivery.accounting_entity_id,
      entry_date: await this.advanceEntryDate(data, delivery.store_id),
      description: label,
      lines,
      user_id: data.user_id,
    });
  }

  private advanceEmployee(data: EmployeeAdvanceMoneyEvent): AutoEntryThirdParty {
    return { ...data.employee, type: 'employee' };
  }

  private advanceMoneyLine(
    data: EmployeeAdvanceMoneyEvent,
    side: 'debit' | 'credit',
    source_id: number,
    /** Libro de la entrega: el banco se busca en su plan (QUI-1451). */
    accounting_entity_id?: number,
  ): Promise<AutoEntryLine | null> {
    const label = `Anticipo ${data.advance_number}`;
    return this.expenseMoneyLine(
      { ...data, expense_id: source_id },
      {
        cash_key: 'payment.received.cash',
        description: label,
        side,
        amount: data.amount,
        accounting_entity_id,
      },
      label,
    );
  }

  private async advanceReceivableCredit(
    data: EmployeeAdvanceMoneyEvent,
    delivery: AdvanceDelivery,
    description: string,
  ): Promise<AutoEntryLine | null> {
    const third_party = this.advanceEmployee(data);
    if (delivery.receivable) {
      return {
        ...delivery.receivable,
        description,
        debit_amount: 0,
        credit_amount: data.amount,
        third_party,
      };
    }
    return this.resolveAccountLine(
      data.organization_id,
      EMPLOYEE_ADVANCE_KEY,
      description,
      0,
      data.amount,
      data.store_id,
      third_party,
    );
  }

  /**
   * Libros y cuentas donde quedó la entrega: su asiento o, si falló, el que
   * espera en la bandeja (al reintentarse los dos, cuadran). `null` = la entrega
   * nunca pasó por la contabilidad (anticipos anteriores a QUI-1399, o con la
   * nómina contable apagada): su pago o cancelación tampoco se registra, porque
   * acreditaría una deuda que no está en los libros. `skipped` = se omitió y su
   * fila no se reintenta sola: el movimiento espera con ella en la bandeja.
   */
  private async advanceDelivery(
    data: Pick<EmployeeAdvanceMoneyEvent, 'advance_id' | 'organization_id'>,
  ): Promise<AdvanceDelivery | null> {
    const db = this.prisma.withoutScope();
    const where = {
      organization_id: data.organization_id,
      source_type: 'employee_advance.delivered',
      source_id: data.advance_id,
    };
    const findEntry = () =>
      db.accounting_entries.findFirst({
        where: { ...where, status: { not: 'voided' } },
        select: {
          store_id: true,
          accounting_entity_id: true,
          entry_date: true,
          accounting_entry_lines: {
            select: { debit_amount: true, account: { select: { code: true } } },
          },
        },
      });
    let entry = await findEntry();
    const pending = entry
      ? null
      : await db.accounting_entry_failures.findFirst({
          where: { ...where, resolved_at: null },
          select: { store_id: true, event_payload: true },
        });
    // Pudo asentarse y cerrar su fila entre las dos lecturas.
    if (!entry && !pending) entry = await findEntry();
    if (entry) {
      const { accounting_entry_lines } = entry;
      const posted = (debit: boolean): AdvanceDeliveryAccount | undefined => {
        const code = accounting_entry_lines.find(
          (line) => Number(line.debit_amount) > 0 === debit,
        )?.account?.code;
        return code ? { account_code: code, posted_account: true } : undefined;
      };
      return {
        store_id: entry.store_id ?? undefined,
        accounting_entity_id: entry.accounting_entity_id ?? undefined,
        entry_date: entry.entry_date,
        receivable: posted(true),
        money: posted(false),
      };
    }

    const payload =
      pending?.event_payload as unknown as
        | (Partial<AutoEntryEventData> & { skip_cause?: string })
        | null;
    const lines = payload?.lines;
    if (!pending || !Array.isArray(lines)) {
      this.logger.log(
        `Anticipo #${data.advance_id}: su entrega no está en la contabilidad; ` +
          `este movimiento tampoco se registra.`,
      );
      return null;
    }
    const waiting = (debit: boolean): AdvanceDeliveryAccount | undefined => {
      const line = lines.find((l) => l && Number(l.debit_amount) > 0 === debit);
      if (!line) return undefined;
      return {
        account_code: line.account_code,
        mapping: line.mapping,
        unresolved: line.unresolved,
      };
    };
    return {
      skipped: !!payload?.skip_cause,
      store_id: pending.store_id ?? undefined,
      receivable: waiting(true),
      money: waiting(false),
      ...(payload?.employee_advance && {
        origin: {
          payment_source: payload.employee_advance.event.payment_source,
          bank_account_id: payload.employee_advance.event.bank_account_id,
        },
      }),
    };
  }

  /**
   * CAUSACIÓN de nómina (única por corrida). Se dispara desde
   * `payroll.dian_accepted` / `payroll.approved` y construye el asiento de
   * devengo DETALLADO por empleado. Idempotente por `payroll_run_id` (no por
   * `source_type`): si la corrida ya tiene `accounting_entry_id`, no re-emite.
   *
   * El payload consolidado histórico (total_earnings, cost_center_breakdown,
   * etc.) se conserva por compatibilidad con el emisor pero YA NO se usa para
   * armar el asiento — el detalle se hidrata desde `payroll_items`, único lugar
   * con el desglose de aportes patronales, provisiones y reembolsables
   * necesario para la clasificación PUC (Decreto 2650).
   */
  async onPayrollApproved(data: {
    payroll_run_id: number;
    organization_id: number;
    store_id?: number;
    total_earnings?: number;
    total_employer_costs?: number;
    total_deductions?: number;
    total_net_pay?: number;
    health_deduction?: number;
    pension_deduction?: number;
    total_retention?: number;
    accounting_entity_id?: number;
    user_id?: number;
    cost_center_breakdown?: Record<
      string,
      { earnings: number; employer_costs: number }
    >;
  }) {
    return this.postPayrollAccrual({
      payroll_run_id: data.payroll_run_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: data.accounting_entity_id,
      user_id: data.user_id,
    });
  }

  /**
   * Hidrata el detalle por empleado de una corrida desde `payroll_items`.
   * Usa `withoutScope()` con filtro explícito por `payroll_run_id` (id global
   * único) — mismo patrón que la resolución de `accounting_entities` en
   * `postAutoEntry`, evitando sorpresas de scope/ALS en el contexto de evento.
   */
  private async loadPayrollAccrualItems(
    payroll_run_id: number,
  ): Promise<PayrollAccrualItem[]> {
    const rows = await this.prisma.withoutScope().payroll_items.findMany({
      where: { payroll_run_id },
      include: {
        employee: {
          select: {
            id: true,
            cost_center: true,
            cost_center_id: true,
            first_name: true,
            last_name: true,
            document_number: true,
            employee_stores: {
              where: { is_primary: true, status: 'active' },
              select: { store_id: true },
              take: 1,
            },
          },
        },
      },
    });
    return rows.map((r) => ({
      payroll_item_id: r.id,
      employee_id: r.employee_id,
      primary_store_id: r.employee?.employee_stores?.[0]?.store_id ?? null,
      cost_center: r.employee?.cost_center || 'administrative',
      cost_center_id: r.employee?.cost_center_id ?? null,
      employee_name: r.employee
        ? `${r.employee.first_name} ${r.employee.last_name}`.trim()
        : undefined,
      employee_document: r.employee?.document_number ?? undefined,
      total_earnings: Number(r.total_earnings ?? 0),
      total_deductions: Number(r.total_deductions ?? 0),
      net_pay: Number(r.net_pay ?? 0),
      earnings: r.earnings ?? null,
      deductions: r.deductions ?? null,
      employer_costs: r.employer_costs ?? null,
      provisions: r.provisions ?? null,
    }));
  }

  /**
   * Payroll EXPENSE line by cost center (admin→51xx, sales→52xx,
   * operational→72xx). Every `${base_key}.${cost_center}` variant has a system
   * default, so the choice is made on configured ROWS (store or organization,
   * the scope the resolver uses). A row the merchant chose (origin `user`)
   * beats a system proposal row (the published wizard saved one per key):
   *  1. the variant has a merchant row → the variant;
   *  2. the base key has a merchant row → the base (the merchant edited
   *     «Gastos de Personal» in Mapeos or in the wizard); for the sales and
   *     operational cost centers only if the base account is of their own
   *     class (52xx / 72xx), never moving selling or production cost to
   *     administration;
   *  3. the variant has a system row → the variant; then the base's;
   *  4. otherwise → the variant default (or the base default if the variant
   *     key does not exist).
   * The chosen key still goes through `resolveAccountLine`, so the meaning
   * decision in `createAutoEntry` validates it like any other mapping line.
   */
  private async resolvePayrollCostCenterLine(
    org_id: number,
    base_key: string,
    cost_center: string,
    description: string,
    debit_amount: number,
    credit_amount: number,
    store_id?: number,
    third_party?: AutoEntryThirdParty,
  ): Promise<AutoEntryLine | null> {
    const cc = cost_center || 'administrative';
    const variant_key = `${base_key}.${cc}`;
    const [variant, base] = await Promise.all([
      this.account_mapping_service.configuredMapping(
        org_id,
        variant_key,
        store_id,
      ),
      this.account_mapping_service.configuredMapping(org_id, base_key, store_id),
    ]);
    const has_row = (m: typeof variant) => !!m && m.source !== 'default';
    const chosen = (m: typeof variant) => has_row(m) && m?.origin === 'user';
    // «Gastos de Personal» is the administration expense: a merchant row on it
    // covers the sales and operational cost centers only when its account
    // sits in the same class (52xx / 72xx) as the variant's own account;
    // otherwise it would move selling or production cost to administration.
    const base_fits_cost_center = (code?: string | null): boolean =>
      cc === 'administrative' ||
      (!!code && !!variant && code.slice(0, 2) === variant.account_code.slice(0, 2));
    let key: string;
    if (chosen(variant)) key = variant_key;
    else if (chosen(base) && base_fits_cost_center(base?.account_code)) key = base_key;
    else if (has_row(variant)) key = variant_key;
    else if (has_row(base) && base_fits_cost_center(base?.account_code)) key = base_key;
    else key = variant ? variant_key : base_key;
    return this.resolveAccountLine(
      org_id,
      key,
      description,
      debit_amount,
      credit_amount,
      store_id,
      third_party,
    );
  }

  /**
   * Arma las líneas de causación de UN empleado. El asiento cuadra por
   * construcción en tres bloques independientes y balanceados:
   *  - Devengo: DÉBITO (gasto de personal por CC + reembolsable 1355) === total
   *    devengado; CRÉDITO (neto 2505 + EPS 2370 + pensión 2380 + retefuente
   *    236505 + anticipo 1330 + otras deducciones 237095) === total devengado;
   *    el FSP va con la pensión del empleado (238030).
   *  - Aportes patronales: DÉBITO gasto (5105/5205/7205 subcuentas) === CRÉDITO
   *    por pagar (2370/2380) por cada aporte.
   *  - Provisiones prestacionales: DÉBITO gasto === CRÉDITO pasivo 2510/2515/
   *    2520/2525 por cada provisión.
   */
  private async buildPayrollAccrualLinesForItem(
    org_id: number,
    store_id: number | undefined,
    item: PayrollAccrualItem,
  ): Promise<(AutoEntryLine | null)[]> {
    const lines: (AutoEntryLine | null)[] = [];
    const cc = item.cost_center || 'administrative';
    const e = (item.earnings ?? {}) as any;
    const d = (item.deductions ?? {}) as any;
    const ec = (item.employer_costs ?? {}) as any;
    const p = (item.provisions ?? {}) as any;

    const employee_tp: AutoEntryThirdParty = {
      id: item.employee_id,
      type: 'employee',
      name: item.employee_name,
      tax_id: item.employee_document,
    };

    // Totales de control (columnas) para garantizar el cuadre del devengo.
    const gross = Math.max(0, Number(item.total_earnings ?? e.total ?? 0));
    const ded_total = Math.max(
      0,
      Number(item.total_deductions ?? d.total ?? 0),
    );
    const net = Math.max(0, Number(item.net_pay ?? 0));

    const transport = Math.max(0, Number(e.transport_subsidy ?? 0));
    // Reembolsables incapacidad/licencia (EPS día 3+ / ARL) → CxC 1355.
    const sumReimbursable = (arr: any[] | undefined) =>
      (arr ?? []).reduce(
        (s: number, x: any) => s + Math.max(0, Number(x?.reimbursable_amount ?? 0)),
        0,
      );
    let reimbursable =
      sumReimbursable(e.disabilities) + sumReimbursable(e.licenses);
    reimbursable = Math.max(
      0,
      Math.min(reimbursable, Math.max(0, gross - transport)),
    );
    const salary_expense = Math.max(0, gross - transport - reimbursable);

    // Deducciones itemizadas.
    const health = Math.max(0, Number(d.health ?? 0));
    const pension = Math.max(0, Number(d.pension ?? 0));
    const retention = Math.max(0, Number(d.retention ?? 0));
    const advance = Math.max(0, Number(d.advance_deduction ?? 0));
    // r8 H1: the Fondo de Solidaridad Pensional is collected by the pension
    // fund with the employee's pension (PILA), so it is credited on the same
    // pension payable and drained with it (`PAYROLL_DRAINED_PAYABLES`). It is
    // never a withholding at source (2365).
    const fsp = Math.max(0, Number(d.fsp ?? 0));
    const other_ded = Math.max(
      0,
      ded_total - (health + pension + fsp + retention + advance),
    );

    // ── Bloque devengo: DÉBITOS ──
    if (salary_expense > 0) {
      lines.push(
        await this.resolvePayrollCostCenterLine(
          org_id,
          'payroll.approved.payroll_expense',
          cc,
          'Devengado nómina',
          salary_expense,
          0,
          store_id,
        ),
      );
    }
    if (transport > 0) {
      lines.push(
        await this.resolveAccountLine(
          org_id,
          'payroll.approved.transport_subsidy',
          'Aux. transporte',
          transport,
          0,
          store_id,
        ),
      );
    }
    if (reimbursable > 0) {
      lines.push(
        await this.resolveAccountLine(
          org_id,
          'payroll.approved.reimbursable_receivable',
          'Incapacidad/Licencia por cobrar (EPS/ARL)',
          reimbursable,
          0,
          store_id,
          employee_tp,
        ),
      );
    }

    // ── Bloque devengo: CRÉDITOS ──
    if (net > 0) {
      lines.push(
        await this.resolveAccountLine(
          org_id,
          'payroll.approved.salaries_payable',
          'Nómina por pagar',
          0,
          net,
          store_id,
          employee_tp,
        ),
      );
    }
    if (health > 0) {
      lines.push(
        await this.resolveAccountLine(
          org_id,
          'payroll.approved.health_payable',
          'EPS empleado',
          0,
          health,
          store_id,
        ),
      );
    }
    if (pension + fsp > 0) {
      lines.push(
        await this.resolveAccountLine(
          org_id,
          'payroll.approved.pension_payable',
          fsp > 0 ? 'AFP empleado (pensión y FSP)' : 'AFP empleado',
          0,
          pension + fsp,
          store_id,
        ),
      );
    }
    if (retention > 0) {
      lines.push(
        await this.resolveAccountLine(
          org_id,
          'payroll.approved.labor_withholding',
          'Retención en la Fuente - Laboral',
          0,
          retention,
          store_id,
        ),
      );
    }
    if (advance > 0) {
      lines.push(
        await this.resolveAccountLine(
          org_id,
          'payroll.approved.advance_deduction',
          'Descuento anticipo',
          0,
          advance,
          store_id,
          // QUI-1399: baja la deuda de ESTE empleado.
          employee_tp,
        ),
      );
    }
    if (other_ded > 0.001) {
      lines.push(
        await this.resolveAccountLine(
          org_id,
          'payroll.approved.withholdings',
          // r8 H1: libranzas, embargos, cooperativas… are owed to third
          // parties (2370), never withholdings at source (2365).
          'Otras deducciones de nómina',
          0,
          other_ded,
          store_id,
        ),
      );
    }

    // ── Bloque aportes patronales (auto-balanceado por componente) ──
    const employer_contributions: Array<[string, string, number]> = [
      [
        'payroll.approved.health_employer',
        'payroll.approved.health_employer_payable',
        Math.max(0, Number(ec.health ?? 0)),
      ],
      [
        'payroll.approved.pension_employer',
        'payroll.approved.pension_employer_payable',
        Math.max(0, Number(ec.pension ?? 0)),
      ],
      [
        'payroll.approved.arl_expense',
        'payroll.approved.arl_payable',
        Math.max(0, Number(ec.arl ?? 0)),
      ],
      [
        'payroll.approved.sena_expense',
        'payroll.approved.sena_payable',
        Math.max(0, Number(ec.sena ?? 0)),
      ],
      [
        'payroll.approved.icbf_expense',
        'payroll.approved.icbf_payable',
        Math.max(0, Number(ec.icbf ?? 0)),
      ],
      [
        'payroll.approved.compensation_fund_expense',
        'payroll.approved.compensation_fund_payable',
        Math.max(0, Number(ec.compensation_fund ?? 0)),
      ],
    ];
    for (const [expense_key, payable_key, amount] of employer_contributions) {
      if (amount > 0) {
        lines.push(
          await this.resolvePayrollCostCenterLine(
            org_id,
            expense_key,
            cc,
            'Aporte patronal',
            amount,
            0,
            store_id,
          ),
        );
        lines.push(
          await this.resolveAccountLine(
            org_id,
            payable_key,
            'Aporte patronal por pagar',
            0,
            amount,
            store_id,
          ),
        );
      }
    }

    // ── Bloque provisiones prestacionales (auto-balanceado por componente) ──
    const provisions: Array<[string, string, number, string]> = [
      [
        'payroll.approved.provision_severance',
        'payroll.approved.severance_payable',
        Math.max(0, Number(p.severance ?? 0)),
        'Cesantías',
      ],
      [
        'payroll.approved.provision_severance_interest',
        'payroll.approved.severance_interest_payable',
        Math.max(0, Number(p.severance_interest ?? 0)),
        'Intereses cesantías',
      ],
      [
        'payroll.approved.provision_vacation',
        'payroll.approved.vacation_payable',
        Math.max(0, Number(p.vacation ?? 0)),
        'Vacaciones',
      ],
      [
        'payroll.approved.provision_bonus',
        'payroll.approved.bonus_payable',
        Math.max(0, Number(p.bonus ?? 0)),
        'Prima de servicios',
      ],
    ];
    for (const [expense_key, payable_key, amount, label] of provisions) {
      if (amount > 0) {
        lines.push(
          await this.resolvePayrollCostCenterLine(
            org_id,
            expense_key,
            cc,
            `Provisión ${label}`,
            amount,
            0,
            store_id,
          ),
        );
        lines.push(
          await this.resolveAccountLine(
            org_id,
            payable_key,
            `Provisión ${label} por pagar`,
            0,
            amount,
            store_id,
          ),
        );
      }
    }

    return lines;
  }

  /**
   * Postea la CAUSACIÓN detallada de una corrida (una sola por
   * `payroll_run_id`). `source_type` constante ('payroll.approved') +
   * `source_id`=run_id es la llave de idempotencia.
   *
   * FQ3 r1 · P1-1: aprobar y «Marcar pagada» pueden pedir la causación a la vez
   * («Procesar completo»). Sin candado, los dos lectores veían
   * `accounting_entry_id` nulo y posteaban dos causaciones (no hay `@@unique`
   * por origen en `accounting_entries`). Por eso todo ocurre en UNA transacción
   * serializada por corrida con `pg_advisory_xact_lock`, y la existencia se
   * relee DENTRO del candado: el segundo en llegar ve el asiento del primero.
   */
  private async postPayrollAccrual(data: {
    payroll_run_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    user_id?: number;
  }) {
    // Holder (not a narrowed `let`): assigned inside the transaction callback.
    const pending: { event?: AutoEntryEventData } = {};
    let entry: Awaited<ReturnType<AutoEntryService['postAutoEntry']>>;
    try {
      entry = await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYROLL_ACCRUAL_LOCK_KEY}::integer, ${data.payroll_run_id}::integer)`;

          const run = await tx.payroll_runs.findFirst({
            where: { id: data.payroll_run_id },
            select: {
              id: true,
              accounting_entry_id: true,
              accounting_entity_id: true,
              payroll_number: true,
              period_end: true,
              status: true,
            },
          });
          if (run && PAYROLL_WITHOUT_ACCRUAL.includes(run.status)) {
            this.logger.warn(
              `Payroll accrual #${data.payroll_run_id}: la nómina está «${run.status}»; skip`,
            );
            return null;
          }
          const existing_id =
            run?.accounting_entry_id ??
            (await this.findPayrollAccrualEntryId(data.payroll_run_id, tx));
          if (existing_id) {
            this.logger.warn(
              `Payroll accrual #${data.payroll_run_id}: causación ya existe ` +
                `(entry #${existing_id}); skip (idempotencia por run_id)`,
            );
            return null;
          }

          const items = await this.loadPayrollAccrualItems(data.payroll_run_id);
          if (items.length === 0) {
            this.logger.warn(
              `Payroll accrual #${data.payroll_run_id}: sin payroll_items; skip`,
            );
            return null;
          }

          const lines: (AutoEntryLine | null)[] = [];
          for (const item of items) {
            const item_lines = await this.buildPayrollAccrualLinesForItem(
              data.organization_id,
              data.store_id,
              item,
            );
            // F7-R13 · F9 M5a: a run of the organization (header without a
            // store) books each employee's lines in their primary store, so
            // the cost by establishment is frozen with the entry. Accounts are
            // still resolved with the header store (unchanged mapping).
            const line_store_id =
              data.store_id == null ? (item.primary_store_id ?? null) : null;
            // FV6 fix1 (P-FV6.2 = A): every line of the employee carries
            // their cost center, so Asientos and Libro auxiliar filter by it.
            const cost_center_id = item.cost_center_id ?? null;
            lines.push(
              ...item_lines.map((l) =>
                l
                  ? {
                      ...l,
                      ...(line_store_id != null && { store_id: line_store_id }),
                      ...(cost_center_id != null && { cost_center_id }),
                    }
                  : l,
              ),
            );
          }

          const event_data: AutoEntryEventData = {
            source_type: 'payroll.approved',
            source_id: data.payroll_run_id,
            organization_id: data.organization_id,
            store_id: data.store_id,
            accounting_entity_id:
              data.accounting_entity_id ??
              run?.accounting_entity_id ??
              undefined,
            // QUI-1419: la causación es del último día del período pagado.
            entry_date: dateOnlyEntryDate(run?.period_end),
            description: `Nómina - Causación ${run?.payroll_number ?? 'del período'}`,
            lines,
            user_id: data.user_id,
          };
          pending.event = event_data;
          return this.postAutoEntry(event_data, tx);
        },
        { timeout: 30000 },
      );
    } catch (error) {
      // Same contract as `createAutoEntry`: never lose the entry silently.
      if (pending.event) {
        await this.entry_failure_service.recordFailure(
          pending.event,
          error as Error,
        );
      }
      throw error;
    }
    // También si la causación ya existía: completa un traslado que no alcanzó.
    await this.carryDeductedAdvances({
      organization_id: data.organization_id,
      payroll_run_id: data.payroll_run_id,
      user_id: data.user_id,
    });
    return entry;
  }

  /**
   * QUI-1419 — reintento de una causación guardada en la bandeja. Con el candado de la
   * corrida: si se canceló o se revirtió mientras tanto, no se contabiliza y la fila se
   * cierra aquí (`null`).
   */
  async postRetriedPayrollAccrual(event: AutoEntryEventData) {
    const { organization_id, source_type, source_id } = event;
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYROLL_ACCRUAL_LOCK_KEY}::integer, ${source_id}::integer)`;
        const where = { organization_id, source_type, source_id, resolved_at: null };
        const waiting = await tx.accounting_entry_failures.findFirst({
          where,
          select: { id: true },
        });
        if (!waiting) return null;
        // Sin alcance: una nómina de la organización no se ve desde el contexto del worker.
        const run = await this.prisma.withoutScope().payroll_runs.findFirst({
          where: { id: source_id, organization_id },
          select: { status: true },
        });
        if (!run || !PAYROLL_WITHOUT_ACCRUAL.includes(run.status)) {
          return this.postAutoEntry(event, tx);
        }
        await tx.accounting_entry_failures.updateMany({
          where,
          data: { resolved_at: new Date() },
        });
        this.logger.log(
          `payroll.approved #${source_id}: retirado de la bandeja, la nómina está «${run.status}»`,
        );
        return null;
      },
      { timeout: 30000 },
    );
  }

  /**
   * Id of the run's accrual entry. `payroll_runs.accounting_entry_id` is the
   * fast path; the entry itself (`source_type` 'payroll.approved' +
   * `source_id`) covers a writeback that did not reach the run.
   */
  private async findPayrollAccrualEntryId(
    payroll_run_id: number,
    db: Prisma.TransactionClient | ReturnType<StorePrismaService['withoutScope']>,
  ): Promise<number | null> {
    const entry = await (db as any).accounting_entries.findFirst({
      // FQ3 r2 · P2-2: an accrual voided by «Revertir aprobación» no longer
      // counts — re-approving the run books a fresh one.
      where: livePayrollAccrualWhere(payroll_run_id),
      select: { id: true },
    });
    return entry?.id ?? null;
  }

  /**
   * PAGO de nómina. Hace DOS cosas, ambas idempotentes por corrida:
   *  1. Garantiza la CAUSACIÓN (cubre el camino no-electrónico donde
   *     `payroll.dian_accepted` nunca se disparó). Si ya existe, no re-emite.
   *  2. Postea el asiento de PAGO que DRENA los pasivos causados contra banco:
   *     DÉBITO de cada pasivo (nómina por pagar, EPS, AFP, ARL, SENA, ICBF,
   *     CCF) con la MISMA clave que lo acreditó la causación
   *     (`PAYROLL_DRAINED_PAYABLES`, r7 H1) === CRÉDITO banco. Así cada
   *     auxiliar 2505/2370xx/2380xx queda en cero. Retefuente (236505) y
   *     provisiones (25xx) NO se drenan aquí: se pagan por fuera.
   *
   * El `payroll_items` del payload ya no se usa para armar el asiento — el
   * detalle se re-hidrata desde BD para garantizar que el pago drene
   * exactamente lo que la causación acreditó a 2505/2370/2380.
   */
  async onPayrollPaid(data: {
    payroll_run_id: number;
    organization_id: number;
    store_id?: number;
    user_id?: number;
    payroll_items?: unknown;
  }): Promise<{ created: number; failed: number; errors: string[] }> {
    const result = { created: 0, failed: 0, errors: [] as string[] };

    // 1) Causación (idempotente por run_id): asegura que exista antes del pago.
    try {
      await this.postPayrollAccrual({
        payroll_run_id: data.payroll_run_id,
        organization_id: data.organization_id,
        store_id: data.store_id,
        user_id: data.user_id,
      });
    } catch (err) {
      result.errors.push(`Causación: ${(err as Error).message}`);
      this.logger.error(
        `Payroll paid #${data.payroll_run_id}: fallo asegurando causación: ${(err as Error).message}`,
      );
    }

    // 2) Pago: drenar pasivos → banco.
    try {
      const run = await this.prisma.withoutScope().payroll_runs.findFirst({
        where: { id: data.payroll_run_id },
        select: {
          id: true,
          accounting_entity_id: true,
          payroll_number: true,
          accounting_entry_id: true,
          payment_date: true,
        },
      });
      // Guarda: no drenar pasivos si la causación no quedó posteada. En el
      // camino no-electrónico el paso 1 puede fallar (p.ej. subcuenta PUC
      // ausente o drift de balance) y su error se traga arriba; sin esta
      // guarda el pago dejaría 2505/2370/2380 con saldo débito huérfano sin
      // el gasto contrapartida. Si la causación existe, accounting_entry_id
      // está seteado (writeback de createAutoEntry para source 'payroll.approved').
      const findAccrual = () =>
        this.findPayrollAccrualEntryId(data.payroll_run_id, this.prisma.withoutScope());
      let accrual_entry_id = run?.accounting_entry_id ?? (await findAccrual());
      // QUI-1419: mientras la causación siga en la bandeja (mes cerrado u otra falla),
      // el pago se arma igual y la espera ahí, sin contabilizar.
      const waits_for_accrual =
        !accrual_entry_id &&
        !!(await this.awaitedEntryReason({
          source_type: 'payroll.paid',
          source_id: data.payroll_run_id,
          organization_id: data.organization_id,
        }));
      // Su reintento pudo entrar entre las dos lecturas.
      if (!accrual_entry_id && !waits_for_accrual) accrual_entry_id = await findAccrual();
      if (!accrual_entry_id && !waits_for_accrual) {
        const msg =
          `Payroll paid #${data.payroll_run_id}: causación ausente; ` +
          `se omite el asiento de pago para no drenar pasivos sin causación`;
        this.logger.error(msg);
        result.failed += 1;
        result.errors.push(msg);
        return result;
      }
      const items = await this.loadPayrollAccrualItems(data.payroll_run_id);

      // r7 H1: one total per liability, keyed like the accrual credited it.
      const drained = new Map<string, number>();
      for (const item of items) {
        const source: PayrollDrainSource = {
          net_pay: Number(item.net_pay ?? 0),
          deductions: (item.deductions ?? {}) as Record<string, unknown>,
          employer_costs: (item.employer_costs ?? {}) as Record<string, unknown>,
        };
        for (const payable of PAYROLL_DRAINED_PAYABLES) {
          drained.set(
            payable.key,
            (drained.get(payable.key) ?? 0) + payable.amount(source),
          );
        }
      }

      const total_paid = [...drained.values()].reduce((s, v) => s + v, 0);
      if (total_paid <= 0) {
        this.logger.warn(
          `Payroll paid #${data.payroll_run_id}: nada por drenar (total=0); skip pago`,
        );
        return result;
      }

      const lines: (AutoEntryLine | null)[] = [];
      for (const payable of PAYROLL_DRAINED_PAYABLES) {
        const amount = drained.get(payable.key) ?? 0;
        if (amount <= 0) continue;
        lines.push(
          await this.resolveAccountLine(
            data.organization_id,
            payable.key,
            payable.description,
            amount,
            0,
            data.store_id,
          ),
        );
      }
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'payroll.paid.bank',
          'Banco (pago nómina)',
          0,
          total_paid,
          data.store_id,
        ),
      );

      const event_data: AutoEntryEventData = {
        source_type: 'payroll.paid',
        source_id: data.payroll_run_id,
        organization_id: data.organization_id,
        store_id: data.store_id,
        accounting_entity_id: run?.accounting_entity_id ?? undefined,
        entry_date: await this.instantEntryDate(run?.payment_date, data.store_id),
        description: `Nómina - Pago ${run?.payroll_number ?? 'del período'}`,
        lines,
        user_id: data.user_id,
      };
      await (waits_for_accrual
        ? this.createEntryInOrder(event_data)
        : this.createAutoEntry(event_data));
      result.created++;
    } catch (err) {
      result.failed++;
      result.errors.push(`Pago: ${(err as Error).message}`);
      this.logger.error(
        `Payroll paid #${data.payroll_run_id}: fallo posteando pago: ${(err as Error).message}`,
      );
    }

    return result;
  }

  /**
   * order.completed: Debit COGS, Credit Inventory
   */
  async onOrderCompleted(data: {
    order_id: number;
    organization_id: number;
    store_id?: number;
    total_cost: number;
    user_id?: number;
  }) {
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'order.completed.cogs',
        'Cost of Goods Sold',
        data.total_cost,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'order.completed.inventory',
        'Inventory',
        0,
        data.total_cost,
        data.store_id,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'order.completed',
      source_id: data.order_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Order completed #${data.order_id} - COGS`,
      lines,
      user_id: data.user_id,
    });
  }

  // ===== DISPATCH NOTES (remisiones bidireccionales — Fase 4) =====

  /**
   * dispatch_note.delivered — COGS de una remisión de salida STANDALONE
   * (customer_delivery sin orden/SO). DR 6135 Costo de Ventas / CR 1435
   * Inventario. El anti-doble-COGS ya lo aplica el emisor (sólo emite para
   * standalone). Idempotente por (org, 'dispatch_note.delivered', note_id).
   */
  async onDispatchNoteDelivered(data: {
    dispatch_note_id: number;
    dispatch_number: string;
    organization_id: number;
    store_id?: number;
    total_cost: number;
    user_id?: number;
  }) {
    const total = Number(data.total_cost || 0);
    if (total <= 0) return null;

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'dispatch_note.delivered.cogs',
        `Costo de ventas — remisión ${data.dispatch_number}`,
        total,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'dispatch_note.delivered.inventory',
        `Inventario — remisión ${data.dispatch_number}`,
        0,
        total,
        data.store_id,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'dispatch_note.delivered',
      source_id: data.dispatch_note_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Remisión entregada ${data.dispatch_number} — COGS`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * QUI-1402 — reposición sin cobro (DR costo / CR inventario) o producto que volvió a la
   * venta sin devolver su dinero (DR inventario / CR costo). Mismas cuentas que la
   * reposición y la devolución por remisión. No toca ingreso, impuesto ni cartera.
   */
  async onReturnDecisionCost(data: ReturnDecisionCostEvent) {
    const total = Number(data.total_cost || 0);
    if (total <= 0) return null;
    const out = data.movement === 'delivered';
    const text = `${out ? 'Reposición sin cobro' : 'Producto devuelto'} — pedido ${data.order_number}`;
    const line = (key: string, debit: number, credit: number) =>
      this.resolveAccountLine(data.organization_id, key, text, debit, credit, data.store_id);
    const lines = await Promise.all(
      out
        ? [
            line('dispatch_note.delivered.cogs', total, 0),
            line('dispatch_note.delivered.inventory', 0, total),
          ]
        : [
            line('dispatch_note.return.inventory', total, 0),
            line('dispatch_note.return.cogs', 0, total),
          ],
    );
    const event_data: AutoEntryEventData = {
      source_type: `return_decision.${data.movement}`,
      source_id: data.decision_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      entry_date: await this.instantEntryDate(data.occurred_at, data.store_id),
      description: text,
      lines,
      user_id: data.user_id,
      ...(data.cost_exits ? { cost_exits: data.cost_exits } : {}),
    };
    return out ? this.createAutoEntry(event_data) : this.createReturnedCostEntry(event_data);
  }

  /**
   * QUI-1419 — un reembolso repuso mercancía: DR inventario / CR costo, por el costo con
   * el que salió. Uno por reembolso. Va aparte de `refund.completed`, que solo mueve la
   * venta. Los platos no llegan aquí: su costo lo mueve `order_item.refund_dish_disposition`.
   */
  async onRefundRestocked(data: RefundRestockCostEvent) {
    return this.postRestockedCost(data, 'refund.restocked', data.refund_id);
  }

  /**
   * QUI-1419 — lo mismo al reversar una entrega con reingreso. Uno por línea o, si se
   * cancelaron unas unidades, uno por cancelación (QUI-1440).
   */
  async onOrderItemRestocked(data: OrderItemRestockCostEvent) {
    if (data.cancel_event_id != null) {
      return this.postRestockedCost(data, 'order_item.restocked_units', data.cancel_event_id);
    }
    return this.postRestockedCost(data, 'order_item.restocked', data.order_item_id);
  }

  private async postRestockedCost(
    data: RefundRestockCostEvent | OrderItemRestockCostEvent,
    source_type: 'refund.restocked' | 'order_item.restocked' | 'order_item.restocked_units',
    source_id: number,
  ) {
    const total = Number(data.total_cost || 0);
    if (total <= 0) return null;
    const text = `Producto devuelto — pedido ${data.order_number}`;
    const event_data: AutoEntryEventData = {
      source_type,
      source_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: text,
      lines: await Promise.all([
        this.resolveAccountLine(
          data.organization_id, 'dispatch_note.return.inventory', text, total, 0, data.store_id,
        ),
        this.resolveAccountLine(
          data.organization_id, 'dispatch_note.return.cogs', text, 0, total, data.store_id,
        ),
      ]),
      entry_date: await this.instantEntryDate(data.restocked_at, data.store_id),
      user_id: data.user_id,
      ...(data.cost_exits ? { cost_exits: data.cost_exits } : {}),
    };
    return this.createReturnedCostEntry(event_data, data.order_id);
  }

  /**
   * QUI-1419 — hasta cuánto costo puede regresar este asiento. Una sola regla: cada unidad
   * que vuelve regresa el costo de la salida que la sacó (venta, remisión, cocina o
   * reposición), y solo si el asiento de esa salida está en los libros o en la bandeja; menos
   * lo que ya regresaron las demás devoluciones. Hay que llamarla con el candado del pedido
   * para que ese dato no cambie antes de contabilizar. `limit` en `Infinity`: entra
   * completo. `entity_id`: el libro donde se cargó ese costo (QUI-1451).
   */
  private async returnableCost(
    event: AutoEntryEventData,
    sale: ReturnedCostSale,
  ): Promise<{ limit: number; entity_id?: number }> {
    const { organization_id, source_type, cost_exits } = event;
    const source_id = event.source_id!;
    const total = event.lines.reduce((sum, line) => sum + Number(line?.debit_amount ?? 0), 0);
    // Hacia abajo: varias partes nunca suman más de lo cargado.
    const upTo = (limit: number) => {
      if (limit <= 0) return 0;
      return limit >= total - 0.01 ? Infinity : Math.floor(limit * 100 + 1e-4) / 100;
    };

    if (sale.voids_return) {
      const reception = `dispatch_note.received#${source_id}`;
      const booked = await this.costEntryAmounts(event, [reception]);
      const received = booked.get(reception) ?? 0;
      const entity_id = booked.books.get(reception);
      // Si solo se cargó una parte de lo que entró, se deshace esa misma parte.
      const entered = event.received_cost;
      if (!entered) return { limit: upTo(received), entity_id };
      const limit = upTo(received >= entered - 0.01 ? Infinity : (total * received) / entered);
      return { limit, entity_id };
    }

    const { exitSources, charges, returns, kitchen, cancelled_dishes } =
      await this.costEntriesOfSale(event, sale);
    const amounts = await this.costEntryAmounts(event, [
      ...charges, ...returns, ...cancelled_dishes,
    ]);
    // El propio asiento, si ya espera en la bandeja, no gasta su tope.
    amounts.delete(`${source_type}#${source_id}`);
    const amountOf = (keys: Iterable<string>) =>
      [...keys].reduce((sum, key) => sum + (amounts.get(key) ?? 0), 0);

    let covered = Infinity;
    if (cost_exits) {
      // Varias líneas pueden salir con el mismo asiento: lo comparten.
      const by_entry = new Map<string, { cost: number; keys: string[] }>();
      for (const exit of cost_exits) {
        const keys = exitSources(exit);
        const group = by_entry.get(keys.join()) ?? { cost: 0, keys };
        group.cost += exit.cost;
        by_entry.set(keys.join(), group);
      }
      covered = [...by_entry.values()].reduce(
        (sum, { cost, keys }) => sum + Math.min(cost, amountOf(keys)),
        0,
      );
    }
    let returned = 0;
    for (const key of returns) {
      const amount = amounts.get(key) ?? 0;
      // Anular una devolución libera el costo que ella había regresado.
      if (Number.isFinite(amount)) returned += returns.voided.has(key) ? -amount : amount;
    }
    // Un plato cancelado entra sin este tope: descuenta hasta lo que cargó la cocina, nunca
    // el costo de otro producto del pedido.
    const from_kitchen = amountOf(cancelled_dishes);
    if (Number.isFinite(from_kitchen)) returned += Math.min(from_kitchen, amountOf(kitchen));
    const origin = (cost_exits?.flatMap(exitSources) ?? [...charges]).find((key) =>
      amounts.books.has(key),
    );
    return {
      limit: upTo(Math.min(covered, amountOf(charges) - returned)),
      entity_id: origin ? amounts.books.get(origin) : undefined,
    };
  }

  /**
   * Asientos (`origen#id`) que cargaron el costo de una venta y los que ya regresaron parte
   * de él. `exitSources` dice cuál o cuáles cargaron el de una salida.
   */
  private async costEntriesOfSale(event: AutoEntryEventData, sale: ReturnedCostSale) {
    const { organization_id, source_type, source_id } = event;
    const { order_id, sale_note_id } = sale;
    const exits = event.cost_exits ?? [];
    const db = this.prisma.withoutScope();
    const store = { organization_id };
    const charges = new Set<string>();
    const returns = Object.assign(new Set<string>(), { voided: new Set<string>() });

    const note_ids = [
      ...new Set([sale_note_id, ...exits.map((exit) => exit.dispatch_note_id)].filter((id) => id != null)),
    ] as number[];
    const notes = await db.dispatch_notes.findMany({
      where: {
        store,
        OR: [
          ...(order_id ? [{ order_id }, { related_dispatch: { order_id } }] : []),
          { id: { in: note_ids } },
          { related_dispatch_id: { in: note_ids } },
        ],
      },
      select: { id: true, subtype: true },
    });
    for (const { id, subtype } of notes) {
      const undone = `dispatch_note.void#${id}`;
      returns.add(undone);
      if (subtype === 'customer_return') {
        returns.add(`dispatch_note.received#${id}`);
        returns.voided.add(undone);
      } else {
        charges.add(`dispatch_note.delivered#${id}`);
      }
    }

    const sale_entry = order_id ? [`order.completed#${order_id}`] : [];
    // Sin pedido no hay filas: ningún id es 0.
    const of_order = { order_id: order_id ?? 0 };
    const [lines, decisions, refunds, productions, cancellations] = await Promise.all([
      db.order_items.findMany({
        where: of_order,
        select: {
          id: true, product_id: true, product_variant_id: true, inventory_consumed_at_fire: true,
          cancelled_at: true,
        },
      }),
      db.order_return_decisions.findMany({ where: of_order, select: { id: true } }),
      db.refunds.findMany({
        where: of_order,
        select: { id: true, refund_items: { select: { id: true } } },
      }),
      db.production_orders.findMany({
        where: { ...of_order, store },
        select: { id: true, product_id: true, product_variant_id: true },
      }),
      db.order_events.findMany({
        where: { ...of_order, event_type: 'item_cancelled' },
        select: { id: true },
      }),
    ]);
    const dishes = lines.filter((line) => line.inventory_consumed_at_fire).map((line) => line.id);
    const kitchen =
      order_id && dishes.length > 0
        ? await this.kitchenCostEntries(organization_id, order_id, dishes)
        : [];
    for (const key of [
      ...sale_entry,
      ...kitchen,
      ...productions.map((row) => `production.sale_cogs#${row.id}`),
    ]) {
      charges.add(key);
    }
    for (const { id } of decisions) {
      // Lo que vuelve en una decisión salió antes que la reposición de esa misma decisión.
      if (source_type !== 'return_decision.returned' || id !== source_id) {
        charges.add(`return_decision.delivered#${id}`);
      }
      returns.add(`return_decision.returned#${id}`);
    }
    for (const { id, refund_items } of refunds) {
      returns.add(`refund.restocked#${id}`);
      for (const item of refund_items) returns.add(`${DISH_SOURCE.refund}#${item.id}`);
    }
    for (const { id } of cancellations) returns.add(`order_item.restocked_units#${id}`);
    // Lo que se desechó no cuenta: `costEntryAmounts` lo deja fuera.
    const cancelled_dishes = new Set<string>();
    for (const { id, cancelled_at, inventory_consumed_at_fire } of lines) {
      returns.add(`order_item.restocked#${id}`);
      (cancelled_at && inventory_consumed_at_fire ? cancelled_dishes : returns).add(`${DISH_SOURCE.line}#${id}`);
    }
    if (order_id && dishes.length > 0) {
      const cancelled_units = await db.audit_logs.findMany({
        where: {
          resource: AuditResource.ORDERS,
          resource_id: order_id,
          action: PARTIAL_DISPOSITION_ACTION,
        },
        select: { id: true },
      });
      for (const { id } of cancelled_units) {
        cancelled_dishes.add(`${DISH_SOURCE.cancelled_units}#${id}`);
      }
    }

    const exitSources = (exit: ExitRef): string[] => {
      if (exit.decision_id != null) return [`return_decision.delivered#${exit.decision_id}`];
      if (exit.dispatch_note_id != null) return [`dispatch_note.delivered#${exit.dispatch_note_id}`];
      const line = lines.find((row) => row.id === exit.order_item_id);
      // Un plato no entra con la venta: entra al enviarlo a cocina o al producir el programado.
      if (line?.inventory_consumed_at_fire) return kitchen;
      const production = line && exit.by_production && findProductionOrderForLine(productions, line);
      return production ? [`production.sale_cogs#${production.id}`] : sale_entry;
    };
    return { exitSources, charges, returns, kitchen, cancelled_dishes };
  }

  /**
   * Asientos que cargan los platos del pedido. Un envío a varias estaciones deja uno solo, en
   * la primera comanda. Lo cargado a una habitación cambió de pedido, pero sus comandas siguen
   * en el de origen.
   */
  private async kitchenCostEntries(
    organization_id: number,
    order_id: number,
    dishes: number[],
  ): Promise<string[]> {
    const db = this.prisma.withoutScope();
    const store = { organization_id };
    const [tickets, schedules] = await Promise.all([
      db.kitchen_tickets.findMany({
        where: {
          store,
          OR: [
            { order_id },
            {
              order: {
                kitchen_tickets: { some: { items: { some: { order_item_id: { in: dishes } } } } },
              },
            },
          ],
        },
        select: { id: true },
      }),
      db.order_fulfillment_schedules.findMany({ where: { order_id, store }, select: { id: true } }),
    ]);
    return [
      ...tickets.map((row) => `kitchen.fired#${row.id}`),
      ...schedules.map((row) => `scheduled_order.produced#${row.id}`),
    ];
  }

  /**
   * Valor de estos asientos (`origen#id`): los de los libros y los que esperan en la bandeja.
   * Uno que espera sin líneas guardadas cuenta sin tope: entra al reintentarlo. Un plato que se
   * desechó no aparece: su costo pasó a pérdida, no regresó. `books`: el libro de los que ya
   * están registrados, si es de esa tienda o de la organización.
   */
  private async costEntryAmounts(
    { organization_id, store_id }: { organization_id: number; store_id?: number },
    keys: string[],
  ): Promise<Map<string, number> & { books: Map<string, number> }> {
    const amounts = Object.assign(new Map<string, number>(), {
      books: new Map<string, number>(),
    });
    const by_type = new Map<string, number[]>();
    for (const key of new Set(keys)) {
      const [source_type, id] = key.split('#');
      by_type.set(source_type, [...(by_type.get(source_type) ?? []), Number(id)]);
    }
    if (by_type.size === 0) return amounts;
    const sources = [...by_type].map(([source_type, ids]) => ({
      source_type,
      source_id: { in: ids },
    }));
    const is_waste = (source_type: string | null, description: string | null) =>
      DISH_SOURCES.includes(source_type ?? '') && !!description?.startsWith(DISH_WASTE);
    for (const { source_type, source_id, description, lines } of await this.pendingEntries(
      organization_id, { OR: sources },
    )) {
      if (is_waste(source_type, description)) continue;
      amounts.set(
        `${source_type}#${source_id}`,
        lines.length > 0 ? lines.reduce((sum, line) => sum + line.debit_amount, 0) : Infinity,
      );
    }
    const booked = await this.prisma.withoutScope().accounting_entries.findMany({
      where: { organization_id, status: { not: 'voided' }, OR: sources },
      select: {
        source_type: true, source_id: true, total_debit: true, description: true,
        accounting_entity_id: true, accounting_entity: { select: { store_id: true } },
      },
    });
    for (const entry of booked) {
      if (is_waste(entry.source_type, entry.description)) continue;
      const key = `${entry.source_type}#${entry.source_id}`;
      amounts.set(key, Number(entry.total_debit));
      const own = entry.accounting_entity?.store_id;
      if (entry.accounting_entity_id != null && (own == null || own === store_id)) {
        amounts.books.set(key, entry.accounting_entity_id);
      }
    }
    return amounts;
  }

  /**
   * dispatch_note.received — entrada de inventario de una remisión de entrada:
   *  - purchase_receipt: DR 1435 Inventario / CR 2205 Proveedores (con tercero)
   *  - customer_return : DR 1435 Inventario / CR 6135 Reversa COGS
   * Idempotente por (org, 'dispatch_note.received', note_id).
   */
  async onDispatchNoteReceived(data: {
    dispatch_note_id: number;
    dispatch_number: string;
    organization_id: number;
    store_id?: number;
    subtype: string;
    total_cost: number;
    /** QUI-1419: cuándo se movió la mercancía. */
    occurred_at: Date;
    user_id?: number;
    supplier?: { id: number; name?: string; tax_id?: string };
    /** QUI-1419: en `customer_return`, de qué salidas es ese costo. */
    cost_exits?: CostExit[];
  }) {
    const total = Number(data.total_cost || 0);
    if (total <= 0) return null;

    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;

    let lines: (AutoEntryLine | null)[];
    if (data.subtype === 'purchase_receipt') {
      lines = await Promise.all([
        this.resolveAccountLine(
          data.organization_id,
          'dispatch_note.received.inventory',
          `Inventario — remisión ${data.dispatch_number}`,
          total,
          0,
          data.store_id,
        ),
        this.resolveAccountLine(
          data.organization_id,
          'dispatch_note.received.accounts_payable',
          `Proveedores — remisión ${data.dispatch_number}`,
          0,
          total,
          data.store_id,
          supplier_third_party,
        ),
      ]);
    } else {
      // customer_return
      lines = await Promise.all([
        this.resolveAccountLine(
          data.organization_id,
          'dispatch_note.return.inventory',
          `Inventario (devolución) — remisión ${data.dispatch_number}`,
          total,
          0,
          data.store_id,
        ),
        this.resolveAccountLine(
          data.organization_id,
          'dispatch_note.return.cogs',
          `Reversa costo de ventas — remisión ${data.dispatch_number}`,
          0,
          total,
          data.store_id,
        ),
      ]);
    }

    const event_data: AutoEntryEventData = {
      source_type: 'dispatch_note.received',
      source_id: data.dispatch_note_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      entry_date: await this.instantEntryDate(data.occurred_at, data.store_id),
      description: `Remisión recibida ${data.dispatch_number} — ${data.subtype}`,
      lines,
      user_id: data.user_id,
      ...(data.cost_exits ? { cost_exits: data.cost_exits } : {}),
    };
    return data.subtype === 'customer_return'
      ? this.createReturnedCostEntry(event_data)
      : this.createAutoEntry(event_data);
  }

  /**
   * dispatch_note.void — reversa contable (asiento espejo) al anular una
   * remisión ya materializada. Invierte débito↔crédito del asiento original.
   * Sólo llega para casos cuyo asiento posteó este módulo. Idempotente por
   * (org, 'dispatch_note.void', note_id).
   */
  async onDispatchNoteVoided(data: {
    dispatch_note_id: number;
    dispatch_number: string;
    organization_id: number;
    store_id?: number;
    direction: string;
    subtype: string;
    total_cost: number;
    /** QUI-1419: cuándo se movió la mercancía. */
    occurred_at: Date;
    user_id?: number;
    supplier?: { id: number; name?: string; tax_id?: string };
    /** QUI-1419: al anular una entrega, de qué salidas es ese costo. */
    cost_exits?: CostExit[];
    /** QUI-1419: al anular una devolución, el costo con el que había entrado. */
    received_cost?: number;
  }) {
    const total = Number(data.total_cost || 0);
    if (total <= 0) return null;

    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;

    let lines: (AutoEntryLine | null)[];
    if (data.direction === 'outbound') {
      // Reversa de customer_delivery standalone: DR inventario / CR COGS.
      lines = await Promise.all([
        this.resolveAccountLine(
          data.organization_id,
          'dispatch_note.delivered.inventory',
          `Inventario (reversa anulación) — remisión ${data.dispatch_number}`,
          total,
          0,
          data.store_id,
        ),
        this.resolveAccountLine(
          data.organization_id,
          'dispatch_note.delivered.cogs',
          `Reversa costo de ventas (anulación) — remisión ${data.dispatch_number}`,
          0,
          total,
          data.store_id,
        ),
      ]);
    } else if (data.subtype === 'purchase_receipt') {
      // Reversa recepción de compra: DR proveedores / CR inventario.
      lines = await Promise.all([
        this.resolveAccountLine(
          data.organization_id,
          'dispatch_note.received.accounts_payable',
          `Proveedores (reversa anulación) — remisión ${data.dispatch_number}`,
          total,
          0,
          data.store_id,
          supplier_third_party,
        ),
        this.resolveAccountLine(
          data.organization_id,
          'dispatch_note.received.inventory',
          `Inventario (reversa anulación) — remisión ${data.dispatch_number}`,
          0,
          total,
          data.store_id,
        ),
      ]);
    } else {
      // Reversa customer_return: DR COGS / CR inventario.
      lines = await Promise.all([
        this.resolveAccountLine(
          data.organization_id,
          'dispatch_note.return.cogs',
          `Costo de ventas (reversa devolución) — remisión ${data.dispatch_number}`,
          total,
          0,
          data.store_id,
        ),
        this.resolveAccountLine(
          data.organization_id,
          'dispatch_note.return.inventory',
          `Inventario (reversa devolución) — remisión ${data.dispatch_number}`,
          0,
          total,
          data.store_id,
        ),
      ]);
    }

    // QUI-1451 — se deshace en el libro donde quedó la remisión o su compra.
    const accounting_entity_id = await dispatchNoteEntityId(
      this.prisma.withoutScope(),
      data,
    );
    const event_data: AutoEntryEventData = {
      source_type: 'dispatch_note.void',
      source_id: data.dispatch_note_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      entry_date: await this.instantEntryDate(data.occurred_at, data.store_id),
      description: `Remisión anulada ${data.dispatch_number} — reversa (${data.direction}/${data.subtype})`,
      lines,
      user_id: data.user_id,
      ...(data.cost_exits ? { cost_exits: data.cost_exits } : {}),
      ...(data.received_cost ? { received_cost: data.received_cost } : {}),
    };
    return data.subtype === 'purchase_receipt'
      ? this.createAutoEntry(event_data)
      : this.createReturnedCostEntry(event_data);
  }

  /**
   * production.completed (Restaurant Suite Fase C)
   *
   * Sub-recipe batch production is a value transfer between inventory
   * buckets: raw ingredients leave the warehouse, the finished batch
   * enters it. The entry is balanced (DR 1435 finished goods =
   * CR 1435 ingredients) using the FIFO-weighted unit_cost returned by
   * the production service.
   *
   * Source uniqueness uses `(source_type='production.completed',
   * source_id=production_order_id)` so re-deliveries of the same event
   * never produce a second journal entry.
   */
  async onProductionCompleted(data: {
    production_order_id: number;
    organization_id: number;
    store_id?: number;
    product_name: string;
    produced_qty: number;
    produced_unit_cost: number;
    total_cost: number;
    user_id?: number;
  }) {
    const totalValue = Number(data.total_cost || 0);
    if (totalValue <= 0) {
      this.logger.log(
        `Skipping production.completed auto-entry for order #${data.production_order_id}: total_cost is 0`,
      );
      return null;
    }

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'production.completed.finished_goods',
        `Productos terminados – ${data.product_name} (${data.produced_qty})`,
        totalValue,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'production.completed.ingredient_consumed',
        `Insumos consumidos – ${data.product_name} (${data.produced_qty})`,
        0,
        totalValue,
        data.store_id,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'production.completed',
      source_id: data.production_order_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Producción completada #${data.production_order_id} – ${data.product_name}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * production.sale_cogs (QUI-995)
   *
   * COGS of a sale's `production` line, keyed by its production order. Two
   * paths post it: the sale was finished BEFORE its production order completed
   * (the commit skips a production line until its order is completed, and the
   * production completion deducts the units), or the delivery of a sale whose
   * `order.completed` was already posted at the till (S22). Same keys as
   * `onOrderCompleted` (DR COGS / CR inventory). Keyed by the production order: `createAutoEntry` skips a
   * duplicate (source_type, source_id), so a re-delivered event never posts twice.
   */
  async onProductionSaleCogs(data: {
    production_order_id: number;
    order_id: number;
    organization_id: number;
    store_id?: number;
    total_cost: number;
    user_id?: number;
  }) {
    const amount = Number(data.total_cost || 0);
    if (amount <= 0) return null;
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'order.completed.cogs',
        'Cost of Goods Sold',
        amount,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'order.completed.inventory',
        'Inventory',
        0,
        amount,
        data.store_id,
      ),
    ]);
    return this.createAutoEntry({
      source_type: 'production.sale_cogs',
      source_id: data.production_order_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `COGS producción #${data.production_order_id} – orden #${data.order_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * production.sale_waste (QUI-995)
   *
   * A sale was cancelled after its production order completed and the
   * cashier chose "Dar de baja como merma": the finished goods that entered
   * inventory with `production.completed` (DR finished goods) leave it as
   * shrinkage. DR shrinkage (same key as a negative inventory adjustment) /
   * CR finished goods. Keyed by the production order, so a re-delivered
   * event never posts twice.
   */
  async onProductionSaleWaste(data: {
    production_order_id: number;
    order_id: number;
    organization_id: number;
    store_id?: number;
    product_name: string;
    quantity: number;
    total_cost: number;
    user_id?: number;
  }) {
    const amount = Number(data.total_cost || 0);
    if (amount <= 0) return null;
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'inventory.adjusted.shrinkage',
        `Merma producción – ${data.product_name} (${data.quantity}), orden #${data.order_id} cancelada`,
        amount,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'production.completed.finished_goods',
        `Productos terminados – ${data.product_name} (${data.quantity})`,
        0,
        amount,
        data.store_id,
      ),
    ]);
    return this.createAutoEntry({
      source_type: 'production.sale_waste',
      source_id: data.production_order_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Merma de producción #${data.production_order_id} – orden #${data.order_id} cancelada`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * kitchen.fired (Restaurant Suite Fase D)
   *
   * Fire-to-kitchen event. Restaurant flow moves the COGS recognition
   * from "at sale/payment" to "at fire" — the moment the kitchen
   * receives the order. The journal entry mirrors `onOrderCompleted`
   * (DR 6135 / CR 1435) but is fired by `KitchenFireService` with the
   * REAL FIFO cost snapshot returned by the recipe explosion (i.e.
   * after merma + yield + sub-recipe resolution).
   *
   * The amount and currency belong to the per-kitchen-fire batch, not
   * the order, so we use the kitchen_ticket_id as `source_id`. Re-firing
   * the same item is impossible: `KitchenFireService` flips
   * `order_items.inventory_consumed_at_fire=true` and skips the item on
   * subsequent calls, so this listener will only ever be invoked once
   * per order_item.
   *
   * If `total_cost <= 0` (e.g. the product is a combo with no recipe),
   * the auto-entry is skipped and a debug line is logged — the fire
   * itself still succeeds.
   */
  async onKitchenFired(data: {
    kitchen_ticket_id: number;
    order_id: number;
    organization_id: number;
    store_id?: number;
    total_cost: number;
    consumed_line_count: number;
    user_id?: number;
  }) {
    const totalValue = Number(data.total_cost || 0);
    if (totalValue <= 0) {
      this.logger.log(
        `Skipping kitchen.fired auto-entry for ticket #${data.kitchen_ticket_id}: total_cost is 0 (no recipe or empty BOM)`,
      );
      return null;
    }

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'kitchen.fired.cogs',
        `COGS fire-to-kitchen (orden #${data.order_id}, ${data.consumed_line_count} líneas)`,
        totalValue,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'kitchen.fired.inventory',
        `Inventario consumido en cocina (orden #${data.order_id})`,
        0,
        totalValue,
        data.store_id,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'kitchen.fired',
      source_id: data.kitchen_ticket_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Fire-to-kitchen ticket #${data.kitchen_ticket_id} – orden #${data.order_id} (${data.consumed_line_count} líneas)`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * Pedidos programados (S4): costo de venta al iniciar producción. Mismo
   * asiento que el disparo a cocina (DR costo / CR inventario), con su propio
   * `source_type` para no chocar con los ids de tickets de cocina.
   */
  async onScheduledOrderProduced(data: {
    schedule_id: number;
    order_id: number;
    organization_id: number;
    store_id?: number;
    total_cost: number;
    consumed_line_count: number;
    user_id?: number;
  }) {
    const totalValue = Number(data.total_cost || 0);
    if (totalValue <= 0) return null;
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'kitchen.fired.cogs',
        `Costo producción pedido programado (orden #${data.order_id}, ${data.consumed_line_count} líneas)`,
        totalValue,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'kitchen.fired.inventory',
        `Inventario consumido en producción (orden #${data.order_id})`,
        0,
        totalValue,
        data.store_id,
      ),
    ]);
    return this.createAutoEntry({
      source_type: 'scheduled_order.produced',
      source_id: data.schedule_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Producción pedido programado #${data.schedule_id} – orden #${data.order_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /** Reclassifies a fired dish's already-booked COGS inside the order claim. */
  async onPreparedDishDisposition(data: {
    order_id: number;
    order_item_id: number;
    organization_id: number;
    store_id?: number;
    disposition: 'reuse' | 'waste';
    total_cost: number;
    user_id?: number;
    /**
     * QUI-1333 — cancelación parcial: cada una es su propio origen (el audit
     * de la disposición), porque el asiento se deduplica por
     * `(source_type, source_id)` y la línea puede reclasificarse varias veces.
     */
    partial_disposition_id?: number;
    /** QUI-1419: reembolso; cada uno asienta su parte de la línea, con su `refund_items.id`. */
    refund_item_id?: number;
    /** QUI-1419: cuándo volvió o se desechó. Sin él, ahora: se avisa apenas ocurre. */
    disposed_at?: Date;
    /** QUI-1419: un plato entregado que vuelve (`reuse`), de qué salidas es ese costo. */
    cost_exits?: CostExit[];
  }) {
    const amount = Number(data.total_cost || 0);
    if (amount <= 0) return null;
    const is_refund = data.refund_item_id != null;
    // Antes la línea entera se asentaba al completarse: lo que ya entró así no se repite.
    if (is_refund && (await this.dishLineBooked(data.organization_id, data.order_item_id))) {
      return null;
    }
    const action = data.disposition === 'waste' ? DISH_WASTE : 'Reuso';
    // Con `cost_exits` lo decide el costo que regresa (`withReturnableCost`).
    const accounting_entity_id = data.cost_exits ? undefined : await this.dishCostBook(data);
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        data.disposition === 'waste'
          ? 'order_item.prepared_waste.shrinkage'
          : 'order_item.prepared_reuse.inventory',
        `${action} plato ${is_refund ? 'devuelto' : 'cancelado'} (orden #${data.order_id}, ítem #${data.order_item_id})`,
        amount, 0, data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'order_item.prepared_disposition.cogs',
        `Reclasificación costo cocina (orden #${data.order_id}, ítem #${data.order_item_id})`,
        0, amount, data.store_id,
      ),
    ]);
    const entryData: AutoEntryEventData = {
      source_type: is_refund
        ? DISH_SOURCE.refund
        : data.partial_disposition_id != null
          ? DISH_SOURCE.cancelled_units
          : DISH_SOURCE.line,
      source_id: data.refund_item_id ?? data.partial_disposition_id ?? data.order_item_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      entry_date: await this.instantEntryDate(data.disposed_at ?? new Date(), data.store_id),
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `${action} plato ${is_refund ? 'devuelto' : 'preparado'} — orden #${data.order_id}, ítem #${data.order_item_id}`,
      lines,
      user_id: data.user_id,
      ...(data.cost_exits ? { cost_exits: data.cost_exits } : {}),
    };
    return data.cost_exits
      ? this.createReturnedCostEntry(entryData, data.order_id)
      : this.createAutoEntry(entryData);
  }

  /** QUI-1451 — libro donde la cocina cargó el costo de ese plato; `undefined`: el vigente. */
  private async dishCostBook(data: {
    order_id: number;
    order_item_id: number;
    organization_id: number;
    store_id?: number;
  }): Promise<number | undefined> {
    const { organization_id, order_id, order_item_id } = data;
    if (!(await hasPreviousBooks(this.prisma.withoutScope(), organization_id))) return undefined;
    const fired = await this.kitchenCostEntries(organization_id, order_id, [order_item_id]);
    const { books } = await this.costEntryAmounts(data, fired);
    return fired.map((key) => books.get(key)).find((book) => book != null);
  }

  /** ¿La línea ya tiene su asiento completo, en los libros o esperando en la bandeja? */
  private async dishLineBooked(organization_id: number, order_item_id: number): Promise<boolean> {
    const db = this.prisma.withoutScope();
    const query = {
      where: { organization_id, source_type: DISH_SOURCE.line, source_id: order_item_id },
      select: { id: true },
    } as const;
    return !!(
      (await db.accounting_entries.findFirst(query)) ??
      (await db.accounting_entry_failures.findFirst({
        ...query, where: { ...query.where, resolved_at: null },
      }))
    );
  }

  /** {@link postRefundCompleted}, one return of the order at a time. */
  async onRefundCompleted(
    data: Parameters<AutoEntryService['postRefundCompleted']>[0],
    transaction?: Prisma.TransactionClient,
  ) {
    const run = async (invoiced = false) =>
      this.postRefundCompleted(
        data.order_id && data.return_type !== 'replacement'
          ? {
              ...data,
              // QUI-1451: se deshace en el libro donde quedó la venta o su nota.
              accounting_entity_id: await orderSaleEntityId(
                transaction ?? this.prisma.withoutScope(),
                { organization_id: data.organization_id, order_id: data.order_id },
              ),
            }
          : data,
        transaction,
        invoiced,
      );
    if (!data.order_id || data.return_type === 'replacement') return run();
    // Only a credit note shares the reversal with the refund, and it needs an
    // invoice. The note itself may still arrive while this refund is posted.
    const invoiced = await (transaction ?? this.prisma.withoutScope()).invoices.findFirst({
      where: {
        organization_id: data.organization_id,
        order_id: data.order_id,
        invoice_type: { not: 'credit_note' },
      },
      select: { id: true },
    });
    return invoiced
      ? this.withOrderReturnLock(data.order_id, transaction, () => run(true))
      : run();
  }

  /**
   * refund.completed: Debit Revenue + VAT (reversal), Credit Cash/Bank
   * For 'refund' type: reverse revenue + IVA, credit cash
   * For 'replacement' type: no accounting entry (only inventory movement)
   * For 'credit' type: reverse revenue + IVA, credit customer credit (future Phase 2)
   *
   * REFUND OVERHAUL — credit-side mapping key + label selection now driven by
   * `effective_channel` (canal efectivo por donde sale el dinero, resuelto por
   * RefundFlowService.resolveEffectiveRefundChannel y emitido en el evento
   * desde el paso 4). Mantiene `refund_method` como fallback para compatibilidad
   * con eventos emitidos antes del paso 4:
   *
   *   effective_channel      refund_method (legacy) → mapping key
   *   ─────────────────────  ──────────────────────  ──────────────────────────────
   *   cash                   cash                    refund.completed.cash           (1105)
   *   bank_transfer          bank_transfer           refund.completed.bank_transfer  (1110)
   *   gateway                original_payment        refund.completed.original_payment (1110)
   *   store_credit           store_credit            refund.completed.store_credit   (2805 / 2335)
   *   (none)                 (none)                  refund.completed.cash           (defensivo)
   *
   * La prioridad es siempre `effective_channel`; `refund_method` solo entra si
   * el primero no está presente. Esto garantiza que el asiento refleje de
   * dónde sale realmente el dinero, no la intención del operador.
   */
  private async postRefundCompleted(data: {
    refund_id: number;
    organization_id: number;
    store_id?: number;
    /** Entidad donde quedó la venta; sin ella, la vigente (QUI-1451). */
    accounting_entity_id?: number;
    amount: number;
    tax_amount?: number;
    tax_breakdown?: TaxBreakdownItem[];
    return_type?: string;
    user_id?: number;
    // REFUND OVERHAUL — incluido por RefundFlowService desde el paso 4.
    // Es el canal efectivo (de dónde sale el dinero realmente) ya pasado por
    // resolveEffectiveRefundChannel. Toma prioridad sobre `refund_method`.
    //   cash            → 1105 Caja
    //   bank_transfer   → 1110 Bancos
    //   gateway         → 1110 Bancos (mapea a la misma llave que original_payment)
    //   store_credit    → 2335 Wallet Pasivo (customer credit liability)
    effective_channel?: string;
    // REFUND OVERHAUL — incluido por RefundFlowService desde el paso 3.
    // Se conserva como fallback para eventos pre-paso-4: si `effective_channel`
    // no viene, el handler usa este campo para decidir la cuenta de crédito.
    //   cash              → 1105 Caja
    //   original_payment  → 1110 Bancos (reversa processor)
    //   bank_transfer     → 1110 Bancos
    //   store_credit      → 2335 Wallet Pasivo (customer credit liability)
    refund_method?: string;
    /**
     * Base de productos devuelta (`calculation.subtotal_refund`). Junto con
     * `shipping` permite separar la base NETA del envío devuelto:
     * `amount − tax_amount − subtotal` (amount lleva el envío BRUTO y
     * tax_amount ya incluye el impuesto del envío).
     */
    subtotal?: number;
    /** Envío devuelto BRUTO (`calculation.shipping_refund`). */
    shipping?: number;
    /**
     * Orden del refund (refund-flow) o de la devolución (return-orders).
     * Habilita el carril único de reversa frente a una nota crédito de venta
     * POS.
     */
    order_id?: number;
    /**
     * `return_order` ⇒ `refund_id` es `return_orders.id`: el asiento usa
     * source_type `return_order.refund` para no chocar con `refunds.id`.
     */
    source?: 'return_order';
    /** Paid tip reverses the original tip liability, never sales revenue. */
    tip_amount?: number;
    /**
     * QUI-576 (P0-2, regla A) — retención sufrida que la devolución reversa,
     * por concepto (`RefundCalculationService.withholding_reversal_lines`).
     * `amount` es el dinero que sale (neto); el valor devuelto es
     * `amount + Σ withholding_reversal`. Se acredita a 1355xx con la misma
     * resolución de cuenta que el débito de `payment.received`.
     * Ausente/[] ⇒ asiento histórico intacto.
     */
    withholding_reversal?: WithholdingLine[];
    /** QUI-1397 — refund of a charge without products (`settleReturnedCharge`). */
    returned_charge?: ReturnedChargeSale;
    /** `amount` by channel, when part goes back to the wallet and the rest does not. */
    payouts?: RefundPayoutPart[];
  }, transaction?: Prisma.TransactionClient, invoiced = false) {
    // r14 H1: an autorretención (`self`) never moves this document's counterparty balance.
    data = {
      ...data,
      withholding_reversal: splitWithholdingByRole(data.withholding_reversal).others,
    };
    const from_return_order = data.source === 'return_order';
    const returned = data.returned_charge;
    const charge_lane =
      returned && data.order_id && (invoiced || returned.left_debt)
        ? await this.returnedChargeLane(
            {
              organization_id: data.organization_id,
              order_id: data.order_id,
              refund_id: data.refund_id,
              charge: returned,
            },
            transaction ?? this.prisma.withoutScope(),
          )
        : null;
    if (charge_lane?.receivable) {
      return this.postReturnedCollection(
        charge_lane.with_tip ? { ...data, tip_amount: 0 } : data,
        charge_lane.receivable,
        transaction,
      );
    }
    // Closing the sale also reverses the part earlier refunds left uncollected.
    const uncollected = charge_lane?.uncollected?.parts;
    let correction: ReturnedSaleParts | null = null;
    if (returned && (uncollected || returned.correction)) {
      const closing = closingSale(returned, uncollected);
      const { subtotal, shipping, tax_amount, tax_breakdown } = closing.sale;
      data = { ...data, subtotal, shipping, tax_amount, tax_breakdown };
      if (toCents(closing.correction.amount) > 0n) correction = closing.correction;
    }
    const uncollected_cents = Number(toCents(uncollected?.amount ?? 0));
    const withholding_reversal_cents = uncollected_cents + (data.withholding_reversal ?? []).reduce(
      (sum, line) => sum + Math.max(0, Math.round(Number(line.amount || 0) * 100)),
      0,
    );
    const withholding_reversal = withholding_reversal_cents / 100;
    // Valor devuelto (bruto) = dinero que sale + retención reversada.
    const gross_amount =
      withholding_reversal_cents > 0
        ? Math.round(data.amount * 100 + withholding_reversal_cents) / 100
        : data.amount;
    const withholding_reversal_lines = async (): Promise<(AutoEntryLine | null)[]> => [
      ...(await this.resolveWithholdingLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        breakdown: data.withholding_reversal,
        side: 'credit',
        source_id: data.refund_id,
      })),
      ...(uncollected && charge_lane?.uncollected
        ? [
            {
              account_code: charge_lane.uncollected.account_code,
              description: UNCOLLECTED_LINE,
              debit_amount: 0,
              credit_amount: uncollected.amount,
              posted_account: true as const,
            },
          ]
        : []),
    ];
    const reversal_source = from_return_order
      ? AutoEntryService.RETURN_ORDER_REFUND_SOURCE
      : 'refund.completed';
    const reclassification_source = from_return_order
      ? AutoEntryService.RETURN_ORDER_RECLASSIFICATION_SOURCE
      : AutoEntryService.REFUND_RECLASSIFICATION_SOURCE;
    // Replacements only move inventory — no financial entry needed
    if (data.return_type === 'replacement') {
      this.logger.log(
        `Skipping accounting entry for replacement return #${data.refund_id}`,
      );
      return null;
    }

    // Carril único de reversa (ver onCreditNoteAccepted): si una NC de la venta
    // POS de esta orden YA reversó ingreso/impuestos contra la caja/banco del
    // cobro, este refund no los reversa otra vez. Sólo reclasifica esa cuenta
    // contra el canal real de salida del dinero (p.ej. NC acreditó 1105 y el
    // refund salió por banco 1110). Misma cuenta ⇒ no hay nada que postear.
    const pos_notes = data.order_id
      ? await this.findPostedPosCreditNoteReversal(
          data.order_id,
          data.organization_id,
          transaction,
        )
      : null;
    // QUI-1370: what the person said is compared document by document, below.
    const credit_note_lane = pos_notes?.answered ? null : pos_notes;
    const sale_value = addMoney(gross_amount, -Number(data.tip_amount ?? 0));
    const current: CurrentReturn = {
      kind: from_return_order ? 'return_order' : 'refund',
      id: data.refund_id,
      cents: toCents(sale_value),
    };
    let order_returns: OrderReturns | undefined;
    // L2: a refund/return of an invoiced order with autorretención reverses
    // it, up to the value returned so far (QUI-1244): a credit note of the
    // same return leaves nothing to reverse, one of another return does not
    // block this one.
    if (data.order_id) {
      const order_id = data.order_id;
      const source = {
        organization_id: data.organization_id,
        store_id: data.store_id,
        ...(data.accounting_entity_id != null && {
          accounting_entity_id: data.accounting_entity_id,
        }),
        source_type: from_return_order
          ? 'return_order.self_withholding_reversal'
          : 'refund.self_withholding_reversal',
        source_id: data.refund_id,
      };
      await this.guardedSelfWithholdingReversal(
        async () => {
          const returns = await this.orderReturns(
            data.organization_id,
            order_id,
            current,
            transaction ?? this.prisma.withoutScope(),
          );
          order_returns = returns;
          const invoice_id = AutoEntryService.invoiceOfRefund(returns, data.refund_id);
          const invoice = returns.invoices.find((row) => row.id === invoice_id);
          if (!invoice) return;
          // R7: the reversal posts inside the refund's own transaction.
          await this.reverseSelfWithholdingForNote(
            {
              ...source,
              original_invoice_id: invoice.id,
              original_total: Number(invoice.total_amount ?? 0),
              returned_total: sale_value,
              current,
              returns,
              description: `Reversa autorretención ${from_return_order ? 'devolución' : 'reembolso'} #${data.refund_id}`,
              user_id: data.user_id,
            },
            transaction,
          );
        },
        source,
        transaction,
      );
    }
    /** Payout of a sale a credit note already reversed against `account_code`. */
    const postReclassification = async (
      account_code: string,
      channel_lines: AutoEntryLine[],
    ) => {
      const tipLine = data.tip_amount
        ? await this.resolveAccountLine(data.organization_id, 'payment.received.tip_payable',
            REFUND_TIP_LINE, data.tip_amount, 0, data.store_id)
        : null;
      if (data.tip_amount && !tipLine) throw new Error('Refund tip liability account is not configured');
      return this.createAutoEntry({
        source_type: reclassification_source,
        source_id: data.refund_id,
        organization_id: data.organization_id,
        store_id: data.store_id,
        ...(data.accounting_entity_id != null && {
          accounting_entity_id: data.accounting_entity_id,
        }),
        description: `Devolución #${data.refund_id} (reclasificación tras nota crédito)`,
        lines: [
          ...(sale_value > 0 ? [{
            account_code,
            description: COVERED_BY_NOTE_LINE,
            debit_amount: sale_value,
            credit_amount: 0,
            posted_account: true as const,
          }] : []),
          ...(tipLine ? [tipLine] : []),
          ...(withholding_reversal_cents > 0
            ? await withholding_reversal_lines()
            : []),
          ...channel_lines,
        ],
        user_id: data.user_id,
      }, transaction);
    };
    if (credit_note_lane) {
      // Σ de TODOS los refunds completados de la orden (incluye éste): los que
      // se abstuvieron no dejan asiento, así que se cuenta desde `refunds`.
      // Las devoluciones (`return_orders`) no guardan monto: cuentan por sus
      // asientos posteados (reversa o reclasificación), más la actual.
      const db = transaction ?? this.prisma.withoutScope();
      const completed_rows = await db.refunds.findMany({
        where: { order_id: data.order_id, state: 'completed' },
        select: {
          id: true, amount: true, subtotal_refund: true, tax_refund: true, shipping_refund: true,
          refund_method: true, gateway_response: true,
          refund_items: { select: { refund_amount: true, quantity: true } },
        },
      });
      // QUI-1397: a charge given back that the order owed again reversed its own part of
      // the sale, and the next charge books it once more. The note has nothing to cover.
      const owed_again = completed_rows
        .filter(
          (row) => row.id !== data.refund_id && readReturnedCharge(row.gateway_response)?.left_debt,
        )
        .map((row) => row.id);
      // Nor for the refunds that reversed their part before it: the note took the rest.
      const earlier_ids = completed_rows
        .map((row) => row.id)
        .filter((id) => id !== data.refund_id);
      const first_note = Math.min(...credit_note_lane.entry_ids);
      const own_reversals = new Set(
        earlier_ids.length
          ? (
              await db.accounting_entries.findMany({
                where: {
                  organization_id: data.organization_id,
                  status: 'posted',
                  source_type: 'refund.completed',
                  source_id: { in: earlier_ids },
                },
                select: { id: true, source_id: true },
              })
            )
              .filter((entry) => owed_again.includes(entry.source_id!) || entry.id < first_note)
              .map((entry) => entry.source_id)
          : [],
      );
      const completed = completed_rows.filter((row) => !own_reversals.has(row.id));
      const returns = await db.return_orders.findMany({
        where: {
          related_order_id: data.order_id,
          organization_id: data.organization_id,
        },
        select: { id: true },
      });
      const return_ids = returns
        .map((row: any) => row.id)
        .filter((id: number) => !(from_return_order && id === data.refund_id));
      const return_entries = (return_ids.length
        ? await db.accounting_entries.findMany({
            where: {
              organization_id: data.organization_id,
              status: 'posted',
              source_type: {
                in: [
                  AutoEntryService.RETURN_ORDER_REFUND_SOURCE,
                  AutoEntryService.RETURN_ORDER_RECLASSIFICATION_SOURCE,
                ],
              },
              source_id: { in: return_ids },
            },
            select: { id: true, source_type: true, total_credit: true },
          })
        : []
      ).filter(
        (entry) =>
          entry.source_type !== AutoEntryService.RETURN_ORDER_REFUND_SOURCE ||
          !(entry.id < first_note),
      );
      const ids = new Set(completed.map((row: any) => row.id));
      const refunded_cents =
        completed.reduce(
          (sum: bigint, row: any) => {
            // QUI-1397: only its breakdown says the tip and the money that was never
            // booked as a sale (a table paid twice): neither returns sale value.
            const charge = readReturnedCharge(row.gateway_response);
            const residual = charge
              ? getCents(row.amount ?? 0) - getCents(charge.amount) + getCents(charge.tip_amount)
              : getCents(row.amount ?? 0) - getCents(row.subtotal_refund ?? 0)
                - getCents(row.tax_refund ?? 0) - getCents(row.shipping_refund ?? 0);
            // Historical tip is only identifiable up to the current refund's
            // explicit amount. Unknown residuals must not be silently netted
            // against a credit note's sale reversal.
            if (residual < 0n) throw new Error(`Refund #${row.id} has unexplained fiscal residual`);
            const value = getCents(row.amount ?? 0) - residual;
            // QUI-1359: a gateway refund is worth what the gateway returned, a few
            // cents of rounding above its lines, which are what the note bills.
            const lines = (row.refund_items ?? []) as { refund_amount: unknown; quantity?: number | null }[];
            const billed =
              getCents(row.shipping_refund ?? 0) +
              lines.reduce((total, line) => total + getCents((line.refund_amount ?? 0) as any), 0n);
            const rounding = value - billed;
            // One closed by hand through another channel keeps the gateway's answer.
            const by_gateway =
              row.refund_method === 'original_payment' ||
              row.refund_method === 'gateway' ||
              row.gateway_response != null;
            const within_rounding =
              by_gateway && lines.length > 0 && rounding > 0n && rounding <= refundLineRoundingCents(lines);
            return sum + (within_rounding ? billed : value);
          },
          0n,
        ) +
        return_entries.reduce(
          (sum: bigint, row: any) => sum + getCents(row.total_credit ?? 0),
          0n,
        ) +
        (!from_return_order && ids.has(data.refund_id)
          ? 0n
          : getCents(gross_amount - Number(data.tip_amount ?? 0)));
      if (credit_note_lane.cents + 1n >= refunded_cents) {
        // A note posted before the grouping-account check credited the parent
        // (1105) of the auxiliary the channel uses today (110505): it is the
        // same cash, so the payout leaves from where the sale and the note
        // posted, never a second time from the auxiliary.
        const channel_lines = (await this.refundChannelLines(data)).map((line) =>
          credit_note_lane.cash_account_is_grouping &&
          line.account_code.startsWith(credit_note_lane.cash_account_code)
            ? {
                account_code: credit_note_lane.cash_account_code,
                description: line.description,
                debit_amount: line.debit_amount,
                credit_amount: line.credit_amount,
                posted_account: true as const,
              }
            : line,
        );
        // QUI-576 (P0-2): con retención reversada la NC reversó el BRUTO
        // contra la cuenta del cobro; aquí sale el neto por el canal y la
        // retención vuelve a 1355xx.
        if (
          channel_lines.every(
            (line) => line.account_code === credit_note_lane.cash_account_code,
          ) &&
          !data.tip_amount &&
          withholding_reversal_cents === 0
        ) {
          this.logger.log(
            `refund.completed #${data.refund_id}: la NC [${credit_note_lane.entry_ids.join(', ')}] ` +
              `ya reversó la venta de la orden #${data.order_id}; sin asiento adicional.`,
          );
          return {
            id: null,
            skipped: true,
            reason: 'sale_reversal_already_posted_by_credit_note',
            covering_entry_ids: credit_note_lane.entry_ids,
          };
        }
        // Marca estructurada: source_type propio. `sumPostedRefundEntries`
        // cuenta sólo reversas de venta (`refund.completed`), nunca esta
        // reclasificación de caja/banco. La deduplicación por
        // (source_type, source_id) sigue siendo por refund.
        return postReclassification(
          credit_note_lane.cash_account_code,
          channel_lines,
        );
      }
    }

    // QUI-1231: same single lane for an invoice that booked its own revenue.
    // The note credited the receivable; the payout crosses it.
    const lane =
      !credit_note_lane && data.order_id
        ? await this.ownSaleReversal({
            organization_id: data.organization_id,
            order_id: data.order_id,
            current,
            transaction,
            returns: order_returns,
            pos_sale: pos_notes?.answered ?? false,
          })
        : null;
    if (lane?.posted_entry_id != null) return { id: lane.posted_entry_id };
    if (lane?.own_cents === 0n) {
      return postReclassification(lane.counterpart_code!, await this.refundChannelLines(data));
    }

    // What earlier refunds took in excess goes back to its accounts: the sale lines carry it.
    const correction_amount = correction?.amount ?? 0;
    if (correction && lane) {
      throw new Error(
        `La devolución #${data.refund_id} corrige otras anteriores y una nota crédito cubre parte. ` +
          'El dinero ya salió: registra su asiento a mano, sin lo que ya restó la nota',
      );
    }
    const reversed_amount = addMoney(gross_amount, correction_amount);
    const tax = Number(data.tax_amount || 0);
    const tip = Number(data.tip_amount ?? 0);
    if (tip < 0 || tip > reversed_amount || tax + tip > reversed_amount) {
      throw new Error('Refund tax/tip exceeds payout amount');
    }
    const revenue_amount = reversed_amount - tax - tip;

    // La base del envío devuelto se reversa contra el ingreso por fletes
    // (414505), la misma cuenta que la acreditó en la venta, no contra 4135.
    // Si la organización no puede resolver la clave se reversa todo contra
    // `refund.completed.revenue`; si la cuenta resuelta no sirve en su plan,
    // `postAutoEntry` la lleva a «Partidas por Clasificar» con aviso.
    const shipping_line = await this.resolveRefundShippingLine({
      organization_id: data.organization_id,
      store_id: data.store_id,
      amount: reversed_amount,
      tax,
      subtotal: data.subtotal,
      shipping: data.shipping,
      revenue_amount,
      tip,
      transaction,
    });
    const product_revenue_amount = shipping_line
      ? Math.round((revenue_amount - shipping_line.debit_amount) * 100) / 100
      : revenue_amount;

    // A refund is a sales return: like the credit note, it debits the returns
    // account (4175) of its key, never the revenue account of the product, so
    // the income statement keeps gross revenue and returns apart.
    let lines: (AutoEntryLine | null)[] = [
      ...(product_revenue_amount > 0
        ? [
            await this.resolveAccountLine(
              data.organization_id,
              'refund.completed.revenue',
              REFUND_REVENUE_LINE,
              product_revenue_amount,
              0,
              data.store_id,
            ),
          ]
        : []),
      ...(shipping_line ? [shipping_line] : []),
    ];
    if (tip > 0) {
      const tipLine = await this.resolveAccountLine(
        data.organization_id, 'payment.received.tip_payable',
        REFUND_TIP_LINE, tip, 0, data.store_id,
      );
      if (!tipLine) throw new Error('Refund tip liability account is not configured');
      lines.push(tipLine);
    }
    const tip_index = tip > 0 ? lines.length - 1 : -1;

    // Reverse tax per fiscal type (debit side): IVA→2408, INC→2436, ICA→241205
    lines.push(
      ...(await this.resolveTaxLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        prefix: 'refund.completed',
        suffix: 'payable',
        side: 'debit',
        total: tax,
        breakdown: data.tax_breakdown,
        legacyKey: 'refund.completed.vat_payable',
        label: REFUND_TAX_LINE,
        source_type: reversal_source,
        source_id: data.refund_id,
      })),
    );

    // QUI-1231: a credit note reversed part of this return. The refund reverses
    // the rest; the covered part crosses the account the note credited.
    if (lane && lines.every(Boolean)) {
      const sale_lines = lines.filter(
        (line, index): line is AutoEntryLine => !!line && index !== tip_index,
      );
      const tip_lines = lines.filter((_, index) => index === tip_index);
      lines = [...AutoEntryService.keepOwnPart(sale_lines, lane), ...tip_lines];
      lines.push({
        account_code: lane.counterpart_code!,
        description: COVERED_BY_NOTE_LINE,
        debit_amount: Number(formatCents(lane.value_cents - lane.own_cents)),
        credit_amount: 0,
        posted_account: true,
      });
    }

    // QUI-1311: collected against the receivable and never sold.
    const unsold =
      invoiced && !lane && !from_return_order && data.order_id && sale_value > 0
        ? await this.unsoldCollection(
            {
              organization_id: data.organization_id,
              order_id: data.order_id,
              refund_id: data.refund_id,
              value_cents: toCents(sale_value),
              returns: order_returns,
            },
            transaction ?? this.prisma.withoutScope(),
          )
        : null;
    if (unsold && (unsold.cents === toCents(sale_value) || lines.every(Boolean))) {
      const sale_lines = lines.filter(
        (line, index): line is AutoEntryLine => !!line && index !== tip_index,
      );
      const own_cents = toCents(sale_value) - unsold.cents;
      const own =
        own_cents > 0n
          ? proportional(own_cents, sale_lines.map((line) => toCents(line.debit_amount)))
          : sale_lines.map(() => 0n);
      lines = [
        ...sale_lines
          .map((line, index) => ({ ...line, debit_amount: Number(formatCents(own[index])) }))
          .filter((line) => line.debit_amount > 0),
        ...lines.filter((_, index) => index === tip_index),
        ...unsold.lines,
      ];
    }

    if (correction && unsold && unsold.cents !== toCents(sale_value)) {
      throw new Error(
        `La devolución #${data.refund_id} corrige una venta que solo se registró en parte. ` +
          'El dinero ya salió: registra su asiento a mano',
      );
    }
    if (correction && !unsold) {
      lines.push(...(await this.refundCorrectionLines(data, correction, reversal_source)));
    }

    // REFUND OVERHAUL — el canal efectivo manda; refund_method solo entra
    // como fallback para eventos pre-paso-4. Tanto la llave de mapeo como
    // la etiqueta de la línea se derivan del mismo canal resuelto para que
    // el asiento refleje de dónde sale el dinero realmente.
    // QUI-576 (P0-2): CR 1355xx por la retención sufrida reversada.
    if (withholding_reversal_cents > 0) {
      lines.push(...(await withholding_reversal_lines()));
    }

    for (const part of refundPayoutParts(data)) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          this.resolveRefundCreditKey(part),
          this.refundCreditLabel(part),
          0,
          part.amount,
          data.store_id,
        ),
      );
    }

    return this.createAutoEntry({
      source_type: reversal_source,
      source_id: data.refund_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(data.accounting_entity_id != null && {
        accounting_entity_id: data.accounting_entity_id,
      }),
      description: from_return_order
        ? `Devolución (orden de devolución) #${data.refund_id}`
        : `Devolución #${data.refund_id}`,
      lines,
      user_id: data.user_id,
    }, transaction);
  }

  /** Where the money of a refund left, when a credit note already reversed the sale. */
  private async refundChannelLines(
    data: Parameters<typeof refundPayoutParts>[0] & { organization_id: number; store_id?: number },
  ): Promise<AutoEntryLine[]> {
    const lines: AutoEntryLine[] = [];
    for (const part of refundPayoutParts(data)) {
      const line = await this.resolveAccountLine(
        data.organization_id,
        this.resolveRefundCreditKey(part),
        'Reembolso al cliente (canal real)',
        0,
        part.amount,
        data.store_id,
      );
      if (!line) throw new Error('Refund payout channel account is not configured');
      lines.push(line);
    }
    return lines;
  }

  /** Text of the payout line, from the same channel as `resolveRefundCreditKey`. */
  private refundCreditLabel(data: { effective_channel?: string; refund_method?: string }): string {
    const channel = data.effective_channel ?? data.refund_method;
    return channel === 'store_credit'
      ? 'Saldo a favor del cliente (Wallet)'
      : channel === 'bank_transfer'
        ? 'Transferencia bancaria al cliente'
        : channel === 'gateway' || channel === 'original_payment'
          ? 'Reembolso al cliente (Pago original)'
          : channel === 'cash'
            ? 'Reembolso al cliente (Efectivo)'
            : 'Reembolso al cliente';
  }

  /**
   * QUI-1397 — the last refund of a sale gives back what the earlier ones took in
   * excess of a concept (a product with more tax than the rest): CR each account.
   */
  private async refundCorrectionLines(
    data: { organization_id: number; store_id?: number; refund_id: number },
    correction: ReturnedSaleParts,
    source_type: string,
  ): Promise<(AutoEntryLine | null)[]> {
    const { organization_id, store_id } = data;
    const credit = (key: string, label: string, amount: number) =>
      this.resolveAccountLine(organization_id, key, label, 0, amount, store_id);
    const lines = [
      ...(correction.subtotal > 0
        ? [await credit('refund.completed.revenue', REFUND_REVENUE_LINE, correction.subtotal)]
        : []),
      ...(correction.shipping > 0
        ? [
            await credit(
              'refund.completed.shipping_income_reversal',
              REFUND_SHIPPING_LINE,
              correction.shipping,
            ),
          ]
        : []),
      ...(await this.resolveTaxLines({
        organization_id,
        store_id,
        prefix: 'refund.completed',
        suffix: 'payable',
        side: 'credit',
        total: correction.tax_amount,
        breakdown: correction.tax_breakdown,
        legacyKey: 'refund.completed.vat_payable',
        label: REFUND_TAX_LINE,
        source_type,
        source_id: data.refund_id,
      })),
    ];
    return lines.map(
      (line) => line && { ...line, description: `${line.description}${CORRECTION_SUFFIX}` },
    );
  }

  /**
   * QUI-1397 — a refund already booked, that left the order owing, became a discount.
   * No money moves. `before`: what that refund took out of the sale; `after`: what the
   * discount takes out.
   *  - It went back to the receivable: DR the sale and its tax / CR that receivable.
   *  - It had already reversed the sale: only the difference between both, if any.
   */
  async onReturnedMoneyDiscounted(
    data: {
      refund_id: number;
      order_id: number;
      organization_id: number;
      store_id?: number;
      user_id?: number;
      /** `null`: that refund did not save it; it is read from its own entry. */
      before: ReturnedSaleParts | null;
      after: ReturnedSaleParts;
    },
    transaction: Prisma.TransactionClient,
  ) {
    const { refund_id, order_id, organization_id, store_id } = data;
    return this.withOrderReturnLock(order_id, transaction, async () => {
      const [refund] = await this.documentEntries(
        organization_id,
        [{ source_type: 'refund.completed', ids: [refund_id] }],
        transaction,
      );
      if (!refund) {
        throw new Error(
          data.before
            ? `La devolución #${refund_id} todavía no tiene su asiento`
            : `La devolución #${refund_id} quedó como descuento, pero es anterior y no tiene asiento ni desglose. Registra a mano la salida del dinero y la rebaja de la venta con su impuesto.`,
        );
      }
      const receivable = refund.lines.find(
        (line) => line.description === RETURNED_COLLECTION_LINE,
      );
      // De vuelta a cartera, lo único que ya deshizo fue la propina que iba aparte.
      const tip_amount = Number(
        refund.lines.find((line) => line.description === REFUND_TIP_LINE)?.debit_amount ?? 0,
      );
      const undone: ReturnedSaleParts = receivable
        ? { amount: tip_amount, subtotal: 0, tax_amount: 0, tax_breakdown: [], shipping: 0, tip_amount }
        : (data.before ?? this.saleUndoneBy(refund_id, refund.lines, tip_amount, data.after.amount));
      const change = closingSale({
        ...data.after, payment_id: 0, left_debt: false, correction: undone,
      });
      const lines = [
        ...(await this.discountedSaleLines(data, change.sale)),
        ...(await this.refundCorrectionLines(
          data, change.correction, AutoEntryService.RETURNED_MONEY_DISCOUNT_SOURCE,
        )),
        ...(change.correction.tip_amount > 0
          ? [
              await this.resolveAccountLine(
                organization_id, 'payment.received.tip_payable',
                REFUND_TIP_LINE, 0, change.correction.tip_amount, store_id,
              ),
            ]
          : []),
        ...(receivable
          ? [
              {
                account_code: receivable.account_code,
                description: DISCOUNTED_COLLECTION_LINE,
                debit_amount: 0,
                credit_amount: addMoney(data.after.amount, -tip_amount),
                posted_account: true as const,
                ...(receivable.third_party ? { third_party: receivable.third_party } : {}),
              },
            ]
          : []),
      ];
      if (!lines.length) {
        return { id: null, skipped: true, reason: 'sale_reversal_already_posted_by_refund' };
      }
      if (lines.some((line) => !line)) throw new Error('Refund accounts are not configured');
      const accounting_entity_id = await postedOriginEntityId(
        transaction,
        organization_id,
        [{ source_type: 'refund.completed', ids: [refund_id] }],
      );
      return this.createAutoEntry(
        {
          source_type: AutoEntryService.RETURNED_MONEY_DISCOUNT_SOURCE,
          source_id: refund_id,
          organization_id,
          store_id,
          ...(accounting_entity_id != null && { accounting_entity_id }),
          description: `Devolución #${refund_id} (queda como descuento)`,
          lines,
          user_id: data.user_id,
        },
        transaction,
      );
    });
  }

  /**
   * What the entry of an old refund took out of the sale, when the refund did not save
   * it. If the entry does not explain the whole refund, nothing is guessed: a person
   * reviews it.
   */
  private saleUndoneBy(
    refund_id: number,
    entry_lines: readonly { description: string; debit_amount: number; credit_amount: number }[],
    tip_amount: number,
    amount: number,
  ): ReturnedSaleParts {
    const cents: Cents = { subtotal: 0, tip: Number(toCents(tip_amount)) };
    for (const line of entry_lines) {
      const undone = saleReversalLine(line);
      if (!undone) continue;
      const component = reversalComponent(undone.label);
      const key =
        component === 'base'
          ? 'subtotal'
          : undone.label === REFUND_TAX_LINE
            ? UNTYPED
            : component;
      cents[key] = (cents[key] ?? 0) + Number(undone.cents);
    }
    if (totalOf(cents) !== Number(toCents(amount)) || Object.values(cents).some((value) => value < 0)) {
      throw new Error(
        `El asiento de la devolución #${refund_id} no explica todo lo devuelto. Registra a mano la rebaja de la venta con su impuesto.`,
      );
    }
    return partsOf(cents);
  }

  /** DR of the sale a discount takes out: products, shipping, tip and typed taxes. */
  private async discountedSaleLines(
    data: { organization_id: number; store_id?: number; refund_id: number },
    sale: ReturnedSaleParts,
  ): Promise<(AutoEntryLine | null)[]> {
    const { organization_id, store_id } = data;
    const debit = (key: string, label: string, amount: number) =>
      this.resolveAccountLine(organization_id, key, label, amount, 0, store_id);
    return [
      ...(sale.subtotal > 0
        ? [await debit('refund.completed.revenue', REFUND_REVENUE_LINE, sale.subtotal)]
        : []),
      ...(sale.shipping > 0
        ? [
            await debit(
              'refund.completed.shipping_income_reversal', REFUND_SHIPPING_LINE, sale.shipping,
            ),
          ]
        : []),
      ...(sale.tip_amount > 0
        ? [await debit('payment.received.tip_payable', REFUND_TIP_LINE, sale.tip_amount)]
        : []),
      ...(await this.resolveTaxLines({
        organization_id,
        store_id,
        prefix: 'refund.completed',
        suffix: 'payable',
        side: 'debit',
        total: sale.tax_amount,
        breakdown: sale.tax_breakdown,
        legacyKey: 'refund.completed.vat_payable',
        label: REFUND_TAX_LINE,
        source_type: AutoEntryService.RETURNED_MONEY_DISCOUNT_SOURCE,
        source_id: data.refund_id,
      })),
    ];
  }

  /**
   * QUI-1397 — mirror of «Recaudo factura»: DR receivable (and the tip that charge
   * booked apart) / CR the channel the money left through. The sale stays as the
   * invoice booked it, and the next charge settles the receivable again. That lane
   * never books a withholding, so there is none to reverse.
   */
  private async postReturnedCollection(
    data: Parameters<AutoEntryService['postRefundCompleted']>[0],
    collected: AutoEntryLine,
    transaction?: Prisma.TransactionClient,
  ) {
    const tip = Math.min(Number(data.tip_amount ?? 0), data.amount);
    const receivable = addMoney(data.amount, -tip);
    const lines = [
      ...(receivable > 0
        ? [
            {
              account_code: collected.account_code,
              description: RETURNED_COLLECTION_LINE,
              debit_amount: receivable,
              credit_amount: 0,
              posted_account: true as const,
              ...(collected.third_party ? { third_party: collected.third_party } : {}),
            },
          ]
        : []),
      ...(tip > 0
        ? [
            await this.resolveAccountLine(
              data.organization_id, 'payment.received.tip_payable',
              REFUND_TIP_LINE, tip, 0, data.store_id,
            ),
          ]
        : []),
      await this.resolveAccountLine(
        data.organization_id,
        this.resolveRefundCreditKey(data),
        this.refundCreditLabel(data),
        0,
        data.amount,
        data.store_id,
      ),
    ];
    if (lines.some((line) => !line)) throw new Error('Refund accounts are not configured');
    return this.createAutoEntry({
      source_type: 'refund.completed',
      source_id: data.refund_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(data.accounting_entity_id != null && {
        accounting_entity_id: data.accounting_entity_id,
      }),
      description: `Devolución #${data.refund_id} (vuelve a cartera)`,
      lines,
      user_id: data.user_id,
    }, transaction);
  }

  /**
   * Línea DR de reversa del ingreso por fletes de una devolución, o `null` para
   * caer al comportamiento histórico (todo contra `refund.completed.revenue`).
   *
   * Base neta = `amount − tax − subtotal`, acotada a [0, min(shipping, ingreso
   * reversado)]. Sin `subtotal` o sin `shipping` no hay forma de separarla sin
   * inventar el dato, y se devuelve `null`.
   */
  private async resolveRefundShippingLine(params: {
    organization_id: number;
    store_id?: number;
    amount: number;
    tax: number;
    subtotal?: number;
    shipping?: number;
    revenue_amount: number;
    tip?: number;
    transaction?: Prisma.TransactionClient;
  }): Promise<AutoEntryLine | null> {
    const shipping_gross = Number(params.shipping || 0);
    if (!(shipping_gross > 0) || params.subtotal == null) return null;
    const derived =
      Math.round(
        (Number(params.amount) - params.tax - Number(params.tip ?? 0) - Number(params.subtotal)) * 100,
      ) / 100;
    const shipping_net = Math.min(
      Math.max(0, derived),
      shipping_gross,
      Math.max(0, params.revenue_amount),
    );
    if (!(shipping_net > 0)) return null;

    const line = await this.resolveAccountLine(
      params.organization_id,
      'refund.completed.shipping_income_reversal',
      REFUND_SHIPPING_LINE,
      shipping_net,
      0,
      params.store_id,
    );
    // The line carries its mapping key and origin: `postAutoEntry` decides the
    // account (usable, equivalent, or the suspense account with a notice), the
    // same as for every other mapped line.
    return line;
  }

  // REFUND OVERHAUL — selecciona la llave de mapeo del crédito a partir del
  // canal efectivo. Prioriza `effective_channel` sobre `refund_method` para
  // que el asiento refleje de dónde sale el dinero realmente, no la intención
  // del operador. `refund_method` queda como fallback para eventos pre-paso-4.
  //
  // Tabla de mapping efectiva:
  //   effective_channel === 'gateway'  → refund.completed.original_payment (1110)
  //   effective_channel === 'bank_transfer' → refund.completed.bank_transfer (1110)
  //   effective_channel === 'store_credit'  → refund.completed.store_credit  (2805 / 2335)
  //   effective_channel === 'cash'     → refund.completed.cash (1105)
  //
  // Fallback legacy (refund_method):
  //   'original_payment' → refund.completed.original_payment
  //   'cash' / unknown   → refund.completed.cash (defensivo, legacy default)
  //
  // Si nada llega, devuelve refund.completed.cash (1105 Caja) — comportamiento
  // defensivo: un tenant sin ninguno de los dos campos sigue recibiendo un
  // asiento coherente en lugar de un fallo silencioso.
  private resolveRefundCreditKey(input: {
    effective_channel?: string;
    refund_method?: string;
  }): string {
    const channel = input.effective_channel ?? input.refund_method;
    switch (channel) {
      case 'gateway':
      case 'original_payment':
        return 'refund.completed.original_payment';
      case 'bank_transfer':
        return 'refund.completed.bank_transfer';
      case 'store_credit':
        return 'refund.completed.store_credit';
      case 'cash':
      default:
        return 'refund.completed.cash';
    }
  }

  /**
   * purchase_order.received: Debit Inventory, Credit Accounts Payable
   *
   * D2: fired on EVERY reception (partial or final) of a purchase order, not
   * only when it becomes fully received. `data.total_amount` here is already
   * the prorated amount for THIS specific reception batch (or the remainder
   * on the final reception) — computed by the emitter in
   * purchase-orders.service.ts, never recomputed here.
   */
  async onPurchaseOrderReceived(data: {
    purchase_order_id: number;
    /**
     * `purchase_order_receptions.id` — used as `source_id` instead of
     * `purchase_order_id` so createAutoEntry's (source_type, source_id)
     * duplicate guard treats each partial reception of the same order as a
     * distinct event instead of skipping the 2nd/3rd reception as a dup.
     */
    reception_id: number;
    organization_id: number;
    store_id?: number;
    /**
     * F2: entidad fiscal resuelta por el emisor vía FiscalScopeService. Se
     * propaga explícitamente (en vez de dejar que createAutoEntry caiga al
     * fallback) para que la resolución sea determinista y trazable.
     */
    accounting_entity_id?: number;
    total_amount: number;
    /**
     * CP-PURCHASE-TRANSPARENCY C.6 — porción de flete de ESTA recepción que el
     * comercio ASUME como gasto, es decir la orden tiene
     * `shipping_cost_allocation = 'expense'`.
     *
     * Contrato con el emisor (`purchase-orders.service.ts`), y la asimetría es
     * el punto entero del paso:
     *
     * - `prorate`: el flete YA está dentro de `total_amount` (entró al costo
     *   unitario de cada línea). Este campo va ausente o en 0. Una sola cuenta
     *   toca el flete: 1435.
     * - `expense`: el flete NO entra al costo del inventario, así que
     *   `total_amount` NO lo contiene — pero el proveedor igual lo cobra. Este
     *   campo trae el flete de la recepción y produce la tercera línea:
     *
     *       DR 1435   Inventario                    total_amount
     *       DR 513550 Transporte, fletes y acarreos shipping_expense_amount
     *       CR 2205   Proveedores                   total_amount + shipping_expense_amount
     *
     * Nunca las dos cosas a la vez: si el emisor mandara flete prorrateado
     * también aquí, el mismo dinero quedaría contabilizado dos veces.
     */
    shipping_expense_amount?: number;
    user_id?: number;
    /**
     * Snapshot del proveedor. El emisor ya carga `result.updated_po.suppliers`
     * completo (ver purchase-orders.service.ts) — PROHIBIDO resolverlo aquí.
     */
    supplier?: { id: number; name?: string; tax_id?: string };
  }) {
    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;

    const shipping_expense =
      Math.round(Number(data.shipping_expense_amount || 0) * 100) / 100;
    const has_shipping_expense = shipping_expense > 0;
    // La CxP es lo que se le debe al proveedor: inventario + flete asumido.
    const payable_amount = has_shipping_expense
      ? Math.round((Number(data.total_amount) + shipping_expense) * 100) / 100
      : Number(data.total_amount);

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'purchase_order.received.inventory',
        'Inventory',
        data.total_amount,
        0,
        data.store_id,
      ),
      ...(has_shipping_expense
        ? [
            this.resolveAccountLine(
              data.organization_id,
              'purchase_order.received.shipping_expense',
              'Freight expense (not capitalized)',
              shipping_expense,
              0,
              data.store_id,
              supplier_third_party,
            ),
          ]
        : []),
      this.resolveAccountLine(
        data.organization_id,
        'purchase_order.received.accounts_payable',
        'Accounts Payable',
        0,
        payable_amount,
        data.store_id,
        supplier_third_party,
      ),
    ]);

    // Si la cuenta de flete no está mapeada, las otras dos líneas SÍ resuelven
    // y el asiento pasaría el filtro de «al menos dos líneas» descuadrado
    // (débito sin el flete, crédito con él). Fallar aquí, en voz alta, deja
    // fila en `accounting_entry_failures` nombrando la clave que falta —
    // mucho mejor que un descuadre genérico o, peor, un asiento torcido.
    if (has_shipping_expense && lines[1] == null) {
      throw new Error(
        `Missing account mapping 'purchase_order.received.shipping_expense' ` +
          `for organization #${data.organization_id}` +
          `${data.store_id ? ` (store #${data.store_id})` : ''}: cannot post the ` +
          `${shipping_expense} freight expense of purchase order #${data.purchase_order_id} ` +
          `(reception #${data.reception_id}). Map it to a detail PUC account (default 513550).`,
      );
    }

    return this.createAutoEntry({
      source_type: 'purchase_order.received',
      source_id: data.reception_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: data.accounting_entity_id,
      description:
        `Purchase order received #${data.purchase_order_id} (reception #${data.reception_id})` +
        (has_shipping_expense ? ` — freight expensed ${shipping_expense}` : ''),
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * Recognizes the persisted deductible IVA contribution as a VAT-only journal
   * entry. A journal may already have been posted before the contribution link
   * was written, so reconciliation runs before mappings and period checks.
   */
  async reconcilePurchaseVatContributionEntry(data: {
    contribution_id: number;
    organization_id: number;
    accounting_entity_id: number;
    store_id: number;
  }, expected_entry_id?: number) {
    const db = this.prisma.withoutScope();
    const contribution = await db.purchase_vat_contributions.findFirst({
      where: {
        id: data.contribution_id,
        organization_id: data.organization_id,
        accounting_entity_id: data.accounting_entity_id,
        store_id: data.store_id,
      },
      select: { id: true, ledger_status: true, accounting_entry_id: true },
    });
    if (!contribution) {
      throw new Error(
        `Purchase VAT contribution #${data.contribution_id} not found for the supplied organization/entity/store`,
      );
    }

    const entry = await db.accounting_entries.findFirst({
      where: {
        source_type: 'purchase_vat_contribution',
        source_id: contribution.id,
        organization_id: data.organization_id,
        accounting_entity_id: data.accounting_entity_id,
        store_id: data.store_id,
      },
      select: {
        id: true,
        status: true,
        source_type: true,
        source_id: true,
        organization_id: true,
        accounting_entity_id: true,
        store_id: true,
      },
    });
    if (!entry) {
      if (contribution.ledger_status === 'pending') return null;
      if (contribution.ledger_status === 'posted' && contribution.accounting_entry_id != null) {
        throw new Error(`Purchase VAT contribution #${contribution.id} is already linked to a different journal entry`);
      }
      throw new Error(`Purchase VAT contribution #${contribution.id} has no matching journal entry`);
    }
    if (
      entry.status !== 'posted' ||
      entry.source_type !== 'purchase_vat_contribution' ||
      entry.source_id !== contribution.id ||
      entry.organization_id !== data.organization_id ||
      entry.accounting_entity_id !== data.accounting_entity_id ||
      entry.store_id !== data.store_id ||
      !Number.isSafeInteger(entry.id) ||
      entry.id <= 0
    ) {
      throw new Error(`Journal entry for purchase VAT contribution #${contribution.id} is not a valid posted journal in the supplied scope`);
    }
    if (expected_entry_id !== undefined && entry.id !== expected_entry_id) {
      throw new Error(`Purchase VAT contribution #${contribution.id} resolved to a different journal entry than the posted entry`);
    }
    if (contribution.ledger_status === 'posted' && contribution.accounting_entry_id !== entry.id) {
      throw new Error(`Purchase VAT contribution #${contribution.id} is already linked to a different journal entry`);
    }

    const linked = await db.purchase_vat_contributions.updateMany({
      where: {
        id: contribution.id,
        organization_id: data.organization_id,
        accounting_entity_id: data.accounting_entity_id,
        store_id: data.store_id,
        OR: [
          { ledger_status: { in: ['pending', 'failed', 'skipped'] } },
          { ledger_status: 'posted', accounting_entry_id: entry.id },
        ],
      },
      data: { ledger_status: 'posted', accounting_entry_id: entry.id },
    });
    if (linked.count !== 1) {
      throw new Error(`Purchase VAT contribution #${contribution.id} is already linked to a different journal entry`);
    }
    return entry;
  }

  async onPurchaseVatContributionRecognized(data: {
    contribution_id: number;
    organization_id: number;
    accounting_entity_id: number;
    store_id: number;
    user_id?: number;
  }) {
    const db = this.prisma.withoutScope();
    const contribution = await db.purchase_vat_contributions.findFirst({
      where: {
        id: data.contribution_id,
        organization_id: data.organization_id,
        accounting_entity_id: data.accounting_entity_id,
        store_id: data.store_id,
      },
      select: {
        id: true,
        ledger_status: true,
        accounting_entry_id: true,
        iva_amount: true,
        supplier_id: true,
        supplier_tax_id_snapshot: true,
        supplier: { select: { name: true } },
      },
    });
    if (!contribution) {
      throw new Error(
        `Purchase VAT contribution #${data.contribution_id} not found for the supplied organization/entity/store`,
      );
    }

    const iva = Number(contribution.iva_amount || 0);
    if (!(iva > 0)) {
      await this.entry_failure_service.recordSkip({
        organization_id: data.organization_id,
        store_id: data.store_id,
        source_type: 'purchase_vat_contribution',
        source_id: contribution.id,
        cause: 'SKIPPED_ZERO_AMOUNT',
        detail: `IVA descontable no positivo (${iva}) en la contribución de IVA de compra #${contribution.id}. No hay IVA que asentar.`,
        event_payload: { ...data, iva_amount: iva },
      });
      return null;
    }

    const reconciled = await this.reconcilePurchaseVatContributionEntry(data);
    if (reconciled) return reconciled;

    const supplier_third_party: AutoEntryThirdParty = {
      id: contribution.supplier_id,
      type: 'supplier',
      name: contribution.supplier?.name,
      tax_id: contribution.supplier_tax_id_snapshot ?? undefined,
    };
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'purchase.vat_recognized.iva_deductible',
        'IVA Descontable en Compras',
        iva,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'purchase.vat_recognized.accounts_payable',
        'Proveedores (complemento IVA)',
        0,
        iva,
        data.store_id,
        supplier_third_party,
      ),
    ]);

    const event_data: AutoEntryEventData = {
      source_type: 'purchase_vat_contribution',
      source_id: contribution.id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: data.accounting_entity_id,
      description: `IVA descontable compra — contribución #${contribution.id}`,
      lines,
      user_id: data.user_id,
    };
    const entry = await this.createAutoEntry(event_data);
    if (entry == null) return null;
    if (entry.status !== 'posted' || !Number.isSafeInteger(entry.id) || entry.id <= 0) {
      throw new Error(`Auto-entry for purchase VAT contribution #${contribution.id} did not return a valid posted journal`);
    }
    try {
      const linked = await this.reconcilePurchaseVatContributionEntry(data, entry.id);
      if (!linked) {
        throw new Error(`Posted journal #${entry.id} could not be linked to purchase VAT contribution #${contribution.id}`);
      }
      return linked;
    } catch (error) {
      await this.entry_failure_service.recordFailure(event_data, error as Error);
      throw error;
    }
  }

  /**
   * Legacy invoice-keyed VAT-only journal complement: DR IVA descontable / CR
   * Proveedores. Kept for the existing invoice source path; the contribution
   * handler above posts from a persisted row. Idempotent by organization,
   * accounting entity, source_type='purchase_vat', and invoice_id.
   */
  async onPurchaseVatRecognized(data: {
    invoice_id: number;
    purchase_order_id: number;
    reception_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    iva_amount: number;
    supplier?: { id: number; name?: string; tax_id?: string };
    user_id?: number;
  }) {
    const iva = Number(data.iva_amount || 0);
    if (!(iva > 0)) {
      // C.9 — camino 1 de 4. Omitir un monto cero es correcto, pero tiene que
      // ser CONTABLE: sin fila, el conteo «recepciones == asientos» no cuadra
      // y nadie sabe si falta el asiento o si nunca hubo qué asentar.
      await this.entry_failure_service.recordSkip({
        organization_id: data.organization_id,
        store_id: data.store_id,
        source_type: 'purchase_vat',
        source_id: data.invoice_id,
        cause: 'SKIPPED_ZERO_AMOUNT',
        detail:
          `IVA descontable no positivo (${iva}) en la factura #${data.invoice_id} ` +
          `de la OC #${data.purchase_order_id} (recepción #${data.reception_id}). No hay IVA que reconocer.`,
        event_payload: data,
      });
      return null;
    }

    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'purchase.vat_recognized.iva_deductible',
        'IVA Descontable en Compras',
        iva,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'purchase.vat_recognized.accounts_payable',
        'Proveedores (complemento IVA)',
        0,
        iva,
        data.store_id,
        supplier_third_party,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'purchase_vat',
      source_id: data.invoice_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: data.accounting_entity_id,
      description: `IVA descontable compra — factura #${data.invoice_id} (PO #${data.purchase_order_id}, recepción #${data.reception_id})`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * purchase_order.payment: contabiliza el pago de una orden de compra.
   *
   * DOS comportamientos según `is_advance` (bandera resuelta por el EMISOR en
   * purchase-orders.service.ts — PROHIBIDO detectarlo aquí):
   *
   *  - Pago NORMAL (la OC ya tenía recepciones): extingue la CxP creada al
   *    recibir → DR 2205 Proveedores / CR 1110 Banco.
   *    Comportamiento actual INTACTO: `source_type='purchase_order.payment'`,
   *    `source_id=purchase_order_id`.
   *
   *  - Pago ANTICIPADO (la OC NO tenía recepciones al pagar): NO hay pasivo que
   *    extinguir todavía, así que registra un ACTIVO → DR 133005 Anticipos a
   *    proveedores / CR 1110 Banco. Usa un `source_type` propio
   *    ('purchase_order.advance_payment') y `source_id=payment_id` para que:
   *      (a) cada pago anticipado postee su PROPIO asiento (no colisiona con el
   *          guard de idempotencia por-OC del pago normal), y
   *      (b) el emisor pueda sumar los débitos REALMENTE posteados a 133005
   *          (Σ total_debit de estos asientos) como "saldo de anticipo" al
   *          reclasificar en la recepción — sin acoplarse a códigos de cuenta.
   *
   * Al recibir después, `onPurchaseOrderAdvanceReclass` emite DR 2205 / CR 133005
   * por min(monto_recibido, saldo_anticipo) para netear ambas cuentas.
   */
  async onPurchaseOrderPayment(data: {
    purchase_order_id: number;
    /**
     * `purchase_order_payments.id`. Usado como `source_id` SOLO en el camino de
     * anticipo (para granularidad por-pago). El pago normal conserva
     * `source_id=purchase_order_id` (comportamiento actual intacto).
     */
    payment_id?: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    amount: number;
    payment_method: string;
    /** Resuelto por el emisor: la OC no tenía recepciones al momento del pago. */
    is_advance?: boolean;
    user_id?: number;
    /** Snapshot del proveedor. Ver onPurchaseOrderReceived. */
    supplier?: { id: number; name?: string; tax_id?: string };
    /**
     * R9 · DT-76 — retención tardía descontada del pago (role `practiced`).
     * El pago cancela `amount` de la deuda; a caja/banco sale `amount − Σ`
     * y cada retención va como crédito a su pasivo 2365xx.
     */
    withholding_breakdown?: WithholdingLine[];
  }) {
    // r14 H1: an autorretención (`self`) never moves this document's counterparty balance.
    data = {
      ...data,
      withholding_breakdown: splitWithholdingByRole(data.withholding_breakdown).others,
    };
    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;

    const withheld = Math.round(
      (data.withholding_breakdown ?? []).reduce(
        (sum, line) => sum + Number(line.amount || 0),
        0,
      ) * 100,
    ) / 100;
    const cash_amount = Math.round((data.amount - withheld) * 100) / 100;

    // Débito según naturaleza del pago: anticipo (activo 133005) vs pago normal
    // (extinción de CxP 2205).
    const debit_key = data.is_advance
      ? 'purchase_order.payment.supplier_advance'
      : 'purchase_order.payment.accounts_payable';
    const debit_label = data.is_advance
      ? 'Anticipo a proveedor - Pago OC'
      : 'Proveedores - Pago OC';

    // Cash/bank key (mismo default para efectivo o banco; el override de la
    // cuenta de contrapartida se maneja vía mapping store/org).
    const cash_bank_key = 'purchase_order.payment.cash_bank';

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        debit_key,
        debit_label,
        data.amount,
        0,
        data.store_id,
        supplier_third_party,
      ),
      this.resolveAccountLine(
        data.organization_id,
        cash_bank_key,
        `Pago OC #${data.purchase_order_id}`,
        0,
        cash_amount,
        data.store_id,
      ),
    ]);
    if (withheld > 0) {
      lines.push(
        ...(await this.resolveWithholdingLines({
          organization_id: data.organization_id,
          store_id: data.store_id,
          breakdown: data.withholding_breakdown,
          side: 'credit',
          source_id: data.payment_id ?? data.purchase_order_id,
        })),
      );
    }

    // El anticipo aún no salda ninguna deuda: va a la entidad vigente.
    const payable_entity_id = data.is_advance
      ? undefined
      : await this.purchasePayableBook({
          ...data,
          source: 'purchase_payment',
          source_id: data.payment_id ?? data.purchase_order_id,
          supplier: supplier_third_party,
        });
    return this.createAutoEntry({
      source_type: data.is_advance
        ? 'purchase_order.advance_payment'
        : 'purchase_order.payment',
      source_id: data.payment_id ?? data.purchase_order_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: payable_entity_id ?? data.accounting_entity_id,
      description: data.is_advance
        ? `Anticipo a proveedor — orden de compra #${data.purchase_order_id}`
        : `Pago orden de compra #${data.purchase_order_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * purchase_order.advance_reclass: reclasifica un anticipo a proveedor contra
   * la CxP creada al recibir → DR 2205 Proveedores / CR 133005 Anticipos.
   *
   * Se dispara al RECIBIR una OC que tiene anticipos pendientes. El EMISOR
   * (purchase-orders.service.ts::receive) calcula el `amount` como
   * min(monto_recibido_de_esta_recepción, saldo_anticipo_disponible) —
   * PROHIBIDO recalcularlo aquí.
   *
   * Neto económico final de una OC pagada por anticipado y luego recibida:
   *   Pago anticipo:   DR 133005 / CR 1110
   *   Recepción:       DR 1435   / CR 2205
   *   Reclasificación: DR 2205   / CR 133005
   *   → 2205 y 133005 quedan en cero; neto = DR 1435 / CR 1110.
   *
   * IDEMPOTENCIA: `source_type='purchase_order.advance_reclass'` con
   * `source_id=reception_id` → cada recepción reclasifica UNA sola vez (el guard
   * de createAutoEntry por (org, source_type, source_id, entity) lo garantiza).
   *
   * LIMITACIÓN documentada (recepciones/pagos parciales): el saldo de anticipo
   * lo calcula el emisor sumando los débitos REALMENTE posteados a 133005 menos
   * lo ya reclasificado; con múltiples recepciones cada una consume una porción
   * del saldo hasta agotarlo (FIFO por recepción). Si un pago anticipado falló
   * al postear su asiento (error contable en cola de reintento), su débito NO
   * cuenta como saldo hasta que el reintento lo postee — la reclasificación
   * nunca deja 133005 en negativo.
   */
  async onPurchaseOrderAdvanceReclass(data: {
    purchase_order_id: number;
    reception_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    amount: number;
    user_id?: number;
    supplier?: { id: number; name?: string; tax_id?: string };
  }) {
    const amount = Number(data.amount || 0);
    if (!(amount > 0)) {
      // C.9 — camino 1 de 4 (monto cero) en la reclasificación de anticipos.
      await this.entry_failure_service.recordSkip({
        organization_id: data.organization_id,
        store_id: data.store_id,
        source_type: 'purchase_order.advance_reclass',
        source_id: data.reception_id,
        cause: 'SKIPPED_ZERO_AMOUNT',
        detail:
          `Monto de reclasificación no positivo (${amount}) para la OC #${data.purchase_order_id} ` +
          `(recepción #${data.reception_id}). No hay anticipo que trasladar contra la CxP.`,
        event_payload: data,
      });
      return null;
    }

    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;

    const lines = await Promise.all([
      // DR 2205 Proveedores (extingue la CxP creada por la recepción)
      this.resolveAccountLine(
        data.organization_id,
        'purchase_order.received.accounts_payable',
        'Proveedores (reclasificación de anticipo)',
        amount,
        0,
        data.store_id,
        supplier_third_party,
      ),
      // CR 133005 Anticipos a proveedores (consume el anticipo)
      this.resolveAccountLine(
        data.organization_id,
        'purchase_order.payment.supplier_advance',
        'Anticipos a proveedores (reclasificación)',
        0,
        amount,
        data.store_id,
      ),
    ]);

    const accounting_entity_id = await this.carrySupplierAdvance(
      { ...data, amount },
      supplier_third_party,
    );
    return this.createAutoEntry({
      source_type: 'purchase_order.advance_reclass',
      source_id: data.reception_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id,
      description: `Reclasificación anticipo → CxP OC #${data.purchase_order_id} (recepción #${data.reception_id})`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * QUI-1451 — el anticipo se cruza en el libro de la recepción, donde nació la
   * deuda. La parte pagada en otro libro (antes de un cambio de modo) se pasa
   * primero a ese. Devuelve el libro del cruce.
   */
  private async carrySupplierAdvance(
    data: {
      purchase_order_id: number;
      reception_id: number;
      organization_id: number;
      store_id?: number;
      accounting_entity_id?: number;
      amount: number;
      user_id?: number;
    },
    supplier?: AutoEntryThirdParty,
  ): Promise<number | undefined> {
    const { organization_id, store_id, purchase_order_id, reception_id } = data;
    const db = this.prisma.withoutScope();
    if (!(await hasPreviousBooks(db, organization_id))) return data.accounting_entity_id;
    const to_entity_id =
      (await postedOriginEntityId(db, organization_id, [
        { source_type: 'purchase_order.received', ids: [reception_id] },
      ])) ??
      data.accounting_entity_id ??
      (await this.entryAccountingEntityId(organization_id, store_id));
    if (to_entity_id == null) return undefined;
    let left = data.amount;
    const books = await supplierAdvanceByBook(db, {
      organization_id,
      purchase_order_id,
      reception_id,
    });
    for (const book of books) {
      if (book.entity_id === to_entity_id) continue;
      const amount = Math.round(Math.min(book.amount, left) * 100) / 100;
      if (!(amount > 0)) continue;
      left -= amount;
      await this.carryBetweenBooks({
        organization_id,
        store_id,
        from_entity_id: book.entity_id,
        from_store_id: book.store_id ?? undefined,
        to_entity_id,
        source: 'supplier_advance',
        source_id: reception_id,
        reference: `compra #${purchase_order_id}`,
        concept: 'Anticipo a proveedor',
        asset: true,
        balances: [
          {
            key: 'purchase_order.payment.supplier_advance',
            label: 'Anticipo a proveedor',
            amount,
            third_party: supplier,
          },
        ],
        user_id: data.user_id,
      });
    }
    return to_entity_id;
  }

  /**
   * QUI-1451 — libro donde se salda una orden de compra: el más antiguo que
   * todavía deba. Si se recibió una parte en cada libro y lo pagado pasa de lo que
   * debe ese, el resto de la deuda se trae del otro: ninguno queda debiendo lo que
   * ya se pagó. `undefined`: el vigente.
   */
  private async purchasePayableBook(data: {
    purchase_order_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    source: 'purchase_payment' | 'ap_payment' | 'ap_write_off';
    source_id: number;
    supplier?: AutoEntryThirdParty;
    user_id?: number;
  }): Promise<number | undefined> {
    const { organization_id, purchase_order_id, store_id } = data;
    const books = await purchaseOrderPayableByBook(this.prisma.withoutScope(), {
      organization_id,
      purchase_order_id,
      settling: { source: data.source, id: data.source_id },
    });
    const target = books.find((book) => book.owed > 0) ?? books[books.length - 1];
    if (!target) return undefined;
    let left = data.amount - Math.max(0, target.owed);
    for (const book of books) {
      if (book === target) continue;
      const amount = Math.round(Math.min(book.owed, left) * 100) / 100;
      if (!(amount > 0)) continue;
      left -= amount;
      await this.carryBetweenBooks({
        organization_id,
        store_id,
        from_entity_id: book.entity_id,
        from_store_id: book.store_id ?? undefined,
        to_entity_id: target.entity_id,
        source: data.source,
        source_id: data.source_id,
        reference: `compra #${purchase_order_id}`,
        concept: 'Saldo con el proveedor',
        balances: [
          {
            key: 'purchase_order.received.accounts_payable',
            label: 'Saldo con el proveedor',
            amount,
            third_party: data.supplier,
          },
        ],
        user_id: data.user_id,
      });
    }
    return target.entity_id;
  }

  /** Libro donde se salda una cuenta por pagar, sea de una compra o de otro origen. */
  private async payableBook(
    data: {
      ap_id: number;
      organization_id: number;
      store_id: number;
      amount: number;
      user_id?: number;
    },
    source: 'ap_payment' | 'ap_write_off',
    source_id: number,
    supplier?: AutoEntryThirdParty,
  ): Promise<number | undefined> {
    const db = this.prisma.withoutScope();
    const { organization_id, ap_id } = data;
    const payable = await db.accounts_payable.findFirst({
      where: { id: ap_id, organization_id },
      select: { source_type: true, source_id: true },
    });
    return payable?.source_type === 'purchase_order' && payable.source_id
      ? this.purchasePayableBook({
          ...data,
          purchase_order_id: payable.source_id,
          source,
          source_id,
          supplier,
        })
      : payableEntityId(db, { organization_id, ap_id });
  }

  /**
   * inventory.adjusted: Debit/Credit Inventory vs Shrinkage based on quantity_change direction
   */
  async onInventoryAdjusted(data: {
    adjustment_id: number;
    organization_id: number;
    store_id?: number;
    cost_amount: number;
    quantity_change: number;
    adjustment_type?: string;
    user_id?: number;
  }) {
    let lines: (AutoEntryLine | null)[];
    const is_initial_load = data.adjustment_type === 'initial_load';
    // Carga inicial: la contrapartida es patrimonio (saldo de apertura, 370505
    // por defecto), no faltante/sobrante.
    const counter_key = is_initial_load
      ? 'inventory.initial_load.equity'
      : 'inventory.adjusted.shrinkage';

    if (data.quantity_change < 0) {
      // Shrinkage: DR Shrinkage, CR Inventory
      lines = await Promise.all([
        this.resolveAccountLine(
          data.organization_id,
          counter_key,
          'Inventory Shrinkage',
          data.cost_amount,
          0,
          data.store_id,
        ),
        this.resolveAccountLine(
          data.organization_id,
          'inventory.adjusted.inventory',
          'Inventory',
          0,
          data.cost_amount,
          data.store_id,
        ),
      ]);
    } else {
      // Surplus: DR Inventory, CR other income (r8 H15: never a credit on the
      // shrinkage expense); the initial load still credits equity.
      lines = await Promise.all([
        this.resolveAccountLine(
          data.organization_id,
          'inventory.adjusted.inventory',
          'Inventory',
          data.cost_amount,
          0,
          data.store_id,
        ),
        this.resolveAccountLine(
          data.organization_id,
          is_initial_load ? counter_key : 'inventory.adjusted.surplus',
          'Inventory Surplus',
          0,
          data.cost_amount,
          data.store_id,
        ),
      ]);
    }

    return this.createAutoEntry({
      source_type: 'inventory.adjusted',
      source_id: data.adjustment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: is_initial_load
        ? `Carga inicial de inventario #${data.adjustment_id}`
        : `Inventory adjustment #${data.adjustment_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  // ===== CREDIT INSTALLMENT PAYMENTS =====

  /**
   * installment_payment.received: DR Caja/Banco → CR Cuentas por Cobrar
   * Each installment payment reduces the customer's accounts receivable.
   */
  async onInstallmentPaymentReceived(data: {
    credit_id: number;
    installment_id: number;
    payment_id: number;
    amount: number;
    store_id: number;
    organization_id: number;
    store_payment_method_id?: number;
    /**
     * QUI-1159 — cuenta bancaria de destino (`payments.bank_account_id`). Con
     * cuenta PUC contabilizable el débito va a ESE banco; si no, cae a la
     * cuenta del medio de pago, como siempre.
     */
    bank_account_id?: number | null;
    credit_number: string;
    installment_number: number;
    customer_id: number;
    order_id: number;
    user_id?: number;
    /** Descripción del asiento y sus líneas (por defecto, la de la cuota). */
    description?: string;
  }) {
    // Resolve payment method to determine cash vs bank
    let payment_method_name: string | undefined;
    if (data.store_payment_method_id) {
      const spm = await this.prisma.store_payment_methods.findUnique({
        where: { id: data.store_payment_method_id },
        include: { system_payment_method: { select: { name: true } } },
      });
      payment_method_name = spm?.system_payment_method?.name;
    }

    // Sin scope: el evento puede llegar fuera de la petición.
    const db = this.prisma.withoutScope();
    const { receivable_entity_id } = await resolvePaymentInvoiceBranch(
      { invoices: db.invoices, withoutScope: () => db },
      { order_id: data.order_id, organization_id: data.organization_id },
    );
    const cuota_ref = `Cuota #${data.installment_number} - Crédito ${data.credit_number}`;
    const bank_code = data.bank_account_id
      ? await this.resolveBankAccountChartCode(
          data.bank_account_id,
          data.organization_id,
          data.store_id,
          {
            mapping_key: this.resolveCashBankKey(payment_method_name),
            source_id: data.payment_id,
            description: data.description ?? `Abono ${cuota_ref}`,
          },
          receivable_entity_id,
        )
      : null;
    if (data.bank_account_id && !bank_code) {
      this.logger.warn(
        `Cuenta bancaria #${data.bank_account_id} sin cuenta PUC contabilizable asociada; ` +
          `el abono del pago #${data.payment_id} se asienta por el medio de pago.`,
      );
    }
    const debit_description = data.description ?? `Abono ${cuota_ref}`;

    const lines = await Promise.all([
      bank_code
        ? Promise.resolve<AutoEntryLine>({
            account_code: bank_code,
            description: debit_description,
            debit_amount: data.amount,
            credit_amount: 0,
          })
        : this.resolveAccountLine(
            data.organization_id,
            this.resolveCashBankKey(payment_method_name, {
              organization_id: data.organization_id,
              store_id: data.store_id,
              source_type: 'installment_payment',
              source_id: data.payment_id,
            }),
            debit_description,
            data.amount,
            0,
            data.store_id,
          ),
      this.resolveAccountLine(
        data.organization_id,
        'installment_payment.received.accounts_receivable',
        data.description ?? `Recaudo CxC ${cuota_ref}`,
        0,
        data.amount,
        data.store_id,
      ),
    ]);

    const entry = await this.createAutoEntry({
      source_type: 'installment_payment',
      source_id: data.payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(receivable_entity_id != null && {
        accounting_entity_id: receivable_entity_id,
      }),
      description:
        data.description ??
        `Abono cuota #${data.installment_number} - Crédito ${data.credit_number}`,
      lines,
      user_id: data.user_id,
      ...(payment_method_name &&
        this.paidAdvance({ ...data, payment_method: payment_method_name })),
    });
    if (payment_method_name) {
      await this.carryPaidAdvance(
        { ...data, payment_method: payment_method_name },
        entry,
      );
    }
    return entry;
  }

  /**
   * QUI-1287 — sobrante «Por conciliar» de un abono en línea: la pasarela
   * recibió más de lo que se debía. DR la misma cuenta del medio de pago que usa
   * el abono → CR Anticipos de Clientes (saldo a favor). No es ingreso ni baja
   * cartera. `source_id` = el pago, que solo se aprueba una vez.
   */
  async onInstallmentPaymentUnapplied(data: {
    payment_id: number;
    amount: number;
    store_id: number;
    organization_id: number;
    store_payment_method_id?: number | null;
    order_id: number;
    order_number?: string | null;
    customer?: AutoEntryThirdParty;
  }) {
    const spm = data.store_payment_method_id
      ? await this.prisma.store_payment_methods.findUnique({
          where: { id: data.store_payment_method_id },
          include: { system_payment_method: { select: { name: true } } },
        })
      : null;
    const description = `Saldo a favor del cliente - Pago en línea de la orden ${data.order_number ?? `#${data.order_id}`}`;
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        this.resolveCashBankKey(spm?.system_payment_method?.name ?? 'wompi', {
          organization_id: data.organization_id,
          store_id: data.store_id,
          source_type: 'installment_payment.unapplied',
          source_id: data.payment_id,
        }),
        description,
        data.amount,
        0,
        data.store_id,
        data.customer,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'wallet.topup.customer_advance',
        description,
        0,
        data.amount,
        data.store_id,
        data.customer,
      ),
    ]);
    return this.createAutoEntry({
      source_type: 'installment_payment.unapplied',
      source_id: data.payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description,
      lines,
    });
  }

  /**
   * QUI-1360 — salida del sobrante «Por conciliar»: baja el saldo a favor del
   * cliente (DR 2805) contra el medio por el que se le devolvió, o contra
   * Cuentas por Cobrar si abonó una venta a crédito.
   */
  async onCreditSurplusResolved(data: {
    payment_id: number;
    amount: number;
    store_id: number;
    organization_id: number;
    order_id: number;
    order_number?: string | null;
    returned_by?: 'cash' | 'bank_transfer' | 'original_payment';
    applied_to?: { ar_payment_id: number; order_number: string | null };
    customer?: AutoEntryThirdParty;
    user_id?: number;
  }) {
    const origin = `orden ${data.order_number ?? `#${data.order_id}`}`;
    const description = data.applied_to
      ? `Sobrante del pago en línea de la ${origin} aplicado a la orden ${data.applied_to.order_number ?? ''}`.trim()
      : `Sobrante del pago en línea de la ${origin} devuelto al cliente`;
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'wallet.topup.customer_advance',
        description,
        data.amount,
        0,
        data.store_id,
        data.customer,
      ),
      this.resolveAccountLine(
        data.organization_id,
        data.applied_to
          ? 'installment_payment.received.accounts_receivable'
          : `refund.completed.${data.returned_by ?? 'cash'}`,
        description,
        0,
        data.amount,
        data.store_id,
        data.customer,
      ),
    ]);
    // QUI-1451 — el sobrante está donde entró su pago; si salda la cartera de otro
    // libro, primero se pasa a ese.
    const db = this.prisma.withoutScope();
    const surplus_entity_id = await postedOriginEntityId(db, data.organization_id, [
      { source_type: 'installment_payment.unapplied', ids: [data.payment_id] },
    ]);
    const receivable_entity_id =
      data.applied_to && surplus_entity_id != null
        ? await this.surplusReceivableEntityId(data)
        : undefined;
    const accounting_entity_id = receivable_entity_id ?? surplus_entity_id;
    if (data.applied_to && surplus_entity_id != null && accounting_entity_id != null) {
      await this.carryAdvance({
        organization_id: data.organization_id,
        store_id: data.store_id,
        from_entity_id: surplus_entity_id,
        to_entity_id: accounting_entity_id,
        amount: data.amount,
        // Tipo propio: este número es de un abono a cartera, no de un pago.
        source: 'credit_surplus',
        // Un mismo sobrante puede abonar varias ventas.
        source_id: data.applied_to.ar_payment_id,
        reference: origin,
        customer: data.customer,
        user_id: data.user_id,
      });
    }
    return this.createAutoEntry({
      // One return per payment (always the whole rest); one entry per abono.
      source_type: data.applied_to ? 'credit_surplus.applied' : 'credit_surplus.returned',
      source_id: data.applied_to ? data.applied_to.ar_payment_id : data.payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description,
      lines,
      user_id: data.user_id,
    });
  }

  /** Libro de la cartera que abona un sobrante; `undefined`: no se sabe. */
  private async surplusReceivableEntityId(data: {
    organization_id: number;
    store_id: number;
    applied_to?: { ar_payment_id: number };
  }): Promise<number | undefined> {
    const payment = await this.prisma.withoutScope().ar_payments.findFirst({
      where: {
        id: data.applied_to?.ar_payment_id,
        accounts_receivable: { organization_id: data.organization_id },
      },
      select: { accounts_receivable_id: true },
    });
    if (!payment) return undefined;
    return (
      (await this.receivableEntityId({
        ar_id: payment.accounts_receivable_id,
        organization_id: data.organization_id,
        store_id: data.store_id,
      })) ??
      (await this.entryAccountingEntityId(data.organization_id, data.store_id)) ??
      undefined
    );
  }

  /**
   * Código PUC de la cuenta contable de un banco concreto
   * (`bank_accounts.chart_account_id`), o `null` si no tiene una que acepte
   * movimientos y esté activa. Lectura sin scope con el tenant explícito.
   *
   * r4 H5: la cuenta enlazada debe ser del plan de la entidad del asiento (o
   * una fila heredada sin entidad); si es de una entidad hermana, el código no
   * existiría donde se contabiliza y el asiento iría a la bandeja de fallos:
   * se cae al mapeo del medio de pago, como cualquier cuenta de entidad.
   */
  private async resolveBankAccountChartCode(
    bank_account_id: number,
    organization_id: number,
    store_id?: number | null,
    notice?: EntityFallbackNotice,
    /** Libro del asiento, si no es el vigente (QUI-1451). */
    accounting_entity_id?: number,
  ): Promise<string | null> {
    const bank = await this.prisma.withoutScope().bank_accounts.findFirst({
      where: { id: bank_account_id, organization_id },
      select: {
        chart_account: {
          select: {
            code: true,
            accepts_entries: true,
            is_active: true,
            accounting_entity_id: true,
          },
        },
      },
    });
    const chart = bank?.chart_account;
    if (!chart?.code) return null; // No ledger link: the mapping decides.
    // S9 / D6: only a cash/bank auxiliary (1105/1110/1120) is used; a link
    // saved before the rule existed falls to the payment-method mapping.
    let usable =
      !!chart.accepts_entries &&
      !!chart.is_active &&
      matchesEntityRule(chart.code, BANK_ACCOUNT_LEDGER_RULE);
    if (usable) {
      const entry_entity =
        accounting_entity_id ??
        (await this.entryAccountingEntityId(
          organization_id,
          store_id ?? undefined,
        ));
      if (chart.accounting_entity_id != null) {
        if (entry_entity && chart.accounting_entity_id !== entry_entity) {
          usable = false;
        }
      } else if (entry_entity) {
        // r9 H4: a legacy row without entity is posted BY CODE, and
        // `createAutoEntry` resolves the code to the entity's own account
        // when it has one: another row (maybe another name) that bank
        // reconciliation, which matches by `chart_account_id`, never finds.
        // Then the link is not this bank's account in this plan.
        const own = await this.prisma.withoutScope().chart_of_accounts.findFirst({
          where: {
            organization_id,
            accounting_entity_id: entry_entity,
            code: chart.code,
          },
          select: { id: true },
        });
        if (own) usable = false;
      }
    }
    if (usable) return chart.code;
    // r8 H9: never silent: the tray says the bank's account was not used.
    await this.recordEntityFallback(
      organization_id,
      store_id ?? undefined,
      notice,
      `la cuenta ${chart.code} de la cuenta bancaria #${bank_account_id}`,
    );
    return null;
  }

  /**
   * r8 H9 — the account an entity declares (bank account, payment method) was
   * not usable and the line went to the mapping: same notice as products,
   * categories and withholding concepts (`DETECTED_ENTITY_ACCOUNT_FALLBACK`).
   * Best-effort; without `source_id` only the log remains.
   */
  private async recordEntityFallback(
    organization_id: number,
    store_id: number | undefined,
    notice: EntityFallbackNotice | undefined,
    what: string,
  ): Promise<void> {
    if (!notice || notice.source_id == null) return;
    await this.entry_failure_service.recordSkip({
      organization_id,
      store_id: store_id ?? null,
      source_type: fitNoticeType(notice.mapping_key, '.fallback'),
      source_id: notice.source_id,
      cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
      detail:
        `${what} no es una auxiliar activa de caja o bancos en el plan de cuentas de esta contabilidad; ` +
        `la línea «${notice.description}» se registró en la cuenta del mapeo ${notice.mapping_key}`,
    });
  }

  /**
   * Customer withholding (retención sufrida) settled together with a route
   * collection on a CREDIT order: DR retention asset accounts (1355xx, via the
   * shared `resolveWithholdingLines`, side 'debit') / CR Cuentas por Cobrar for
   * the same total. The cash part is booked by `onInstallmentPaymentReceived`
   * (DR Caja / CR CxC); together the CxC drops by cash + withholding, matching
   * the AR ledger. `source_id` = the payment id (one entry per payment).
   */
  async onInstallmentWithholdingApplied(data: {
    payment_id: number;
    order_id: number;
    store_id: number;
    organization_id: number;
    credit_number: string;
    breakdown: { retefuente?: number; reteiva?: number; reteica?: number };
  }) {
    const types = ['retefuente', 'reteiva', 'reteica'] as const;
    const lines: WithholdingLine[] = [];
    for (const type of types) {
      const amount = Number(data.breakdown?.[type] || 0);
      if (!(amount > 0)) continue;
      lines.push({
        withholding_type: type,
        concept_code: type,
        rate: 0,
        base: 0,
        amount,
        role: 'suffered',
        account_role: `withholding.suffered.${type}_receivable`,
      } as WithholdingLine);
    }
    if (lines.length === 0) return null;
    const total = lines.reduce((acc, l) => acc + l.amount, 0);

    const debit_lines = await this.resolveWithholdingLines({
      organization_id: data.organization_id,
      store_id: data.store_id,
      breakdown: lines,
      side: 'debit',
      source_id: data.payment_id,
    });
    const cr_line = await this.resolveAccountLine(
      data.organization_id,
      'installment_payment.received.accounts_receivable',
      `Retención aplicada a CxC - Crédito ${data.credit_number}`,
      0,
      total,
      data.store_id,
    );

    const db = this.prisma.withoutScope();
    const { receivable_entity_id } = await resolvePaymentInvoiceBranch(
      { invoices: db.invoices, withoutScope: () => db },
      { order_id: data.order_id, organization_id: data.organization_id },
    );
    return this.createAutoEntry({
      source_type: 'installment_withholding',
      source_id: data.payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      // El mismo libro donde el efectivo saldó la cartera.
      ...(receivable_entity_id != null && {
        accounting_entity_id: receivable_entity_id,
      }),
      description: `Retención en recaudo de ruta - Crédito ${data.credit_number}`,
      lines: [...debit_lines, cr_line],
    });
  }

  // ===== HOTELERÍA (H3.4) =====

  /**
   * lodging.folio_payment: DR Caja/Banco → CR Anticipos de Clientes (2805).
   * A payment of an open guest folio arrives before its invoice and the folio
   * keeps growing, so it is an advance, not revenue: the folio invoice
   * (H3.7) recognizes the whole sale and crosses this advance.
   * `source_id` = the `payments.id` (one entry per payment).
   */
  async onLodgingFolioPayment(data: {
    payment_id: number;
    order_number: string;
    organization_id: number;
    store_id?: number;
    amount: number;
    payment_method_type?: string;
    customer?: AutoEntryThirdParty;
    user_id?: number;
  }) {
    const cash_bank_key =
      data.payment_method_type === 'cash'
        ? 'lodging.folio_payment.cash'
        : 'lodging.folio_payment.bank';

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        cash_bank_key,
        `Pago folio ${data.order_number}`,
        data.amount,
        0,
        data.store_id,
        data.customer,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'lodging.folio_payment.customer_advance',
        `Anticipo folio ${data.order_number}`,
        0,
        data.amount,
        data.store_id,
        data.customer,
      ),
    ]);

    // QUI-1451 — la cuenta del huésped sigue en el libro de su primer abono.
    const db = this.prisma.withoutScope();
    const payment = await db.payments.findUnique({
      where: { id: data.payment_id },
      select: { order_id: true },
    });
    const accounting_entity_id = payment?.order_id
      ? await orderCollectionEntityId(db, {
          organization_id: data.organization_id,
          order_id: payment.order_id,
        })
      : undefined;
    return this.createAutoEntry({
      source_type: 'lodging.folio_payment',
      source_id: data.payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Pago de folio hotelero ${data.order_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * lodging.folio_settlement (H3.7): DR Anticipos de Clientes (2805) → CR
   * Clientes (1305). The folio invoice books the whole stay as DR 1305 / CR
   * revenue + VAT (`onInvoiceValidated`); the payments and the applied
   * deposit of the folio already sit in 2805, so this entry crosses them and
   * 1305 keeps only what the guest or the company still owes (the credit
   * check-out). Amount = settled payments of the folio order, capped at the
   * invoice total. Returns null when the invoice is not a folio's or nothing
   * was paid. `source_id` = the `invoices.id` (one cross per invoice).
   */
  async onLodgingFolioInvoiced(data: {
    invoice_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    total: number;
    customer?: AutoEntryThirdParty;
    user_id?: number;
  }) {
    // Runs from `invoice.accepted`, which also fires from jobs (DIAN polling,
    // retries) without a store request context: explicit store filters.
    const db = this.prisma.withoutScope();
    const invoice = await db.invoices.findFirst({
      where: {
        id: data.invoice_id,
        ...(data.store_id ? { store_id: data.store_id } : {}),
        invoice_type: 'sales_invoice',
      },
      select: { order_id: true, store_id: true, invoice_number: true },
    });
    if (!invoice?.order_id) return null;
    const folio = await db.lodging_folios.findFirst({
      where: { order_id: invoice.order_id, store_id: invoice.store_id },
      select: { id: true },
    });
    if (!folio) return null;
    // The check-out without e-invoicing already crossed this folio's advance.
    const crossed = await db.accounting_entries.findFirst({
      where: {
        organization_id: data.organization_id,
        source_type: 'lodging.folio_sale_settlement',
        source_id: invoice.order_id,
      },
      select: { id: true },
    });
    if (crossed) return null;
    return this.crossLodgingAdvance({
      order_id: invoice.order_id,
      organization_id: data.organization_id,
      store_id: invoice.store_id,
      accounting_entity_id: data.accounting_entity_id,
      total: Number(data.total),
      customer: data.customer,
      source_type: 'lodging.folio_settlement',
      source_id: data.invoice_id,
      reference: `factura ${invoice.invoice_number}`,
      user_id: data.user_id,
    });
  }

  /**
   * lodging.folio_sale: a guest folio closed WITHOUT electronic invoicing
   * (owner decision 2026-10-27). The checkout books the sale like the POS
   * credit sale (DR 1305 / CR revenue + typed taxes, reusing
   * `onCreditSaleCreated` under its own source_type) and then crosses the
   * 2805 advance (`lodging.folio_sale_settlement`). Both entries are keyed
   * by `order_id`, so a retried checkout never duplicates them.
   */
  async onLodgingFolioSale(data: {
    order_id: number;
    organization_id: number;
    store_id?: number;
    order_number?: string;
    subtotal_amount: number;
    tax_amount: number;
    tax_breakdown?: TaxBreakdownItem[];
    shipping_amount?: number;
    discount_amount?: number;
    total_amount: number;
    tip_amount?: number;
    user_id?: number;
    customer?: { id: number; name?: string; tax_id?: string };
  }) {
    const order_ref = data.order_number ?? `#${data.order_id}`;
    // QUI-1451 — la venta queda donde entraron los abonos del huésped.
    const accounting_entity_id = await orderCollectionEntityId(
      this.prisma.withoutScope(),
      { organization_id: data.organization_id, order_id: data.order_id },
    );
    const sale = await this.onCreditSaleCreated({
      ...data,
      accounting_entity_id,
      source_type: 'lodging.folio_sale',
      description: `Venta de folio hotelero ${order_ref}`,
    });
    const cross = await this.crossLodgingAdvance({
      order_id: data.order_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id,
      total: Number(data.total_amount),
      customer: data.customer ? { ...data.customer, type: 'customer' } : undefined,
      source_type: 'lodging.folio_sale_settlement',
      source_id: data.order_id,
      reference: `folio ${order_ref}`,
      user_id: data.user_id,
    });
    return { sale, cross };
  }

  /**
   * Crosses the 2805 advance of a folio order against the receivable the
   * sale booked: one DR 2805 line PER PAYER (the guest may have paid while
   * the folio is billed to a company) and one CR 1305 to the billed customer.
   * Amount = settled payments of the order, capped at `total`.
   */
  private async crossLodgingAdvance(data: {
    order_id: number;
    organization_id: number;
    store_id: number | undefined;
    accounting_entity_id?: number;
    total: number;
    customer?: AutoEntryThirdParty;
    source_type: string;
    source_id: number;
    reference: string;
    user_id?: number;
  }) {
    const db = this.prisma.withoutScope();
    const paid = await db.payments.groupBy({
      by: ['customer_id'],
      where: { order_id: data.order_id, state: { in: ['succeeded', 'captured'] } },
      _sum: { amount: true },
    });
    let remaining = Number(data.total);
    const payers: Array<{ customer_id: number | null; amount: number }> = [];
    for (const row of paid) {
      const amount = Math.min(Number(row._sum.amount ?? 0), remaining);
      if (!(amount > 0)) continue;
      payers.push({ customer_id: row.customer_id, amount });
      remaining -= amount;
    }
    const amount = payers.reduce((sum, p) => sum + p.amount, 0);
    if (!(amount > 0)) return null;

    // QUI-1451 — si la factura quedó en otro libro, el anticipo pasa primero a ese.
    const advance_entity_id = await orderCollectionEntityId(db, data);
    const sale_entity_id =
      data.accounting_entity_id ??
      (advance_entity_id != null
        ? await this.entryAccountingEntityId(data.organization_id, data.store_id)
        : null);
    if (advance_entity_id != null && sale_entity_id != null && data.store_id) {
      await this.carryAdvance({
        organization_id: data.organization_id,
        store_id: data.store_id,
        from_entity_id: advance_entity_id,
        to_entity_id: sale_entity_id,
        amount,
        source: 'lodging',
        source_id: data.order_id,
        reference: data.reference,
        customer: data.customer,
        user_id: data.user_id,
      });
    }

    const lines = await Promise.all([
      ...payers.map((payer) =>
        this.resolveAccountLine(
          data.organization_id,
          'lodging.folio_settlement.customer_advance',
          `Anticipo cruzado ${data.reference}`,
          payer.amount,
          0,
          data.store_id,
          payer.customer_id
            ? { id: Number(payer.customer_id), type: 'customer' as const }
            : undefined,
        ),
      ),
      this.resolveAccountLine(
        data.organization_id,
        'lodging.folio_settlement.receivable',
        `Cobro folio ${data.reference}`,
        0,
        amount,
        data.store_id,
        data.customer,
      ),
    ]);

    return this.createAutoEntry({
      source_type: data.source_type,
      source_id: data.source_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: data.accounting_entity_id,
      description: `Cruce de anticipos del folio hotelero - ${data.reference}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * lodging.reservation_payment (H6.6): DR Banco → CR Anticipos de Clientes
   * (2805). The online payment of a reservation (booking engine, Wompi) is a
   * DIRECT payment of the stay (owner decision D3), booked like a folio
   * payment with the same mapping keys: it is applied to the folio at
   * check-out and the folio invoice crosses it (`lodging.folio_settlement`).
   * `source_id` = `lodging_reservation_payments.id`.
   */
  async onLodgingReservationPayment(data: {
    reservation_payment_id: number;
    reservation_number: string;
    organization_id: number;
    store_id?: number;
    amount: number;
    customer?: AutoEntryThirdParty;
  }) {
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'lodging.folio_payment.bank',
        `Pago en línea reserva ${data.reservation_number}`,
        data.amount,
        0,
        data.store_id,
        data.customer,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'lodging.folio_payment.customer_advance',
        `Anticipo reserva ${data.reservation_number}`,
        0,
        data.amount,
        data.store_id,
        data.customer,
      ),
    ]);

    const accounting_entity_id = await this.reservationEntityId(
      data.organization_id,
      'lodging_reservation_payments',
      data.reservation_payment_id,
    );
    return this.createAutoEntry({
      source_type: 'lodging.reservation_payment',
      source_id: data.reservation_payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Pago en línea de la reserva ${data.reservation_number}`,
      lines,
    });
  }

  /**
   * lodging.deposit: DR Caja/Banco → CR Anticipos de Clientes (2805).
   * A reservation deposit (owner decision D3) is a customer advance held in
   * the holder's wallet, never revenue: it is applied to the folio (still
   * 2805, crossed by the folio invoice in H3.7) or retained as a penalty
   * (`lodging.deposit_retained`). VAT on the advance is pending the
   * accountant's review (plan risk R5). `source_id` = `lodging_deposits.id`.
   */
  async onLodgingDeposit(data: {
    deposit_id: number;
    reservation_number: string;
    organization_id: number;
    store_id?: number;
    amount: number;
    payment_method_type?: string;
    customer?: AutoEntryThirdParty;
    user_id?: number;
  }) {
    const cash_bank_key =
      data.payment_method_type === 'cash' ? 'lodging.deposit.cash' : 'lodging.deposit.bank';

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        cash_bank_key,
        `Depósito reserva ${data.reservation_number}`,
        data.amount,
        0,
        data.store_id,
        data.customer,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'lodging.deposit.customer_advance',
        `Anticipo reserva ${data.reservation_number}`,
        0,
        data.amount,
        data.store_id,
        data.customer,
      ),
    ]);

    const accounting_entity_id = await this.reservationEntityId(
      data.organization_id,
      'lodging_deposits',
      data.deposit_id,
    );
    return this.createAutoEntry({
      source_type: 'lodging.deposit',
      source_id: data.deposit_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Depósito de reserva hotelera ${data.reservation_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * service_deposit.received: DR Caja/Banco → CR Anticipos de Clientes (2805).
   * The consumable deposit of a station booking or session is a customer
   * advance held in the customer's wallet, never revenue: it is applied to the
   * station bill (`payment.received` with the wallet method drains 2805),
   * refunded (`service_deposit.refunded`) or left as customer credit. VAT on
   * the advance is pending the accountant (A3). `source_id` is the
   * `service_deposits.id` of the `received` row (never `wallet_id`).
   */
  async onServiceDepositReceived(data: {
    deposit_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    payment_method_type?: string;
    booking_id?: number | null;
    session_id?: number | null;
    customer?: AutoEntryThirdParty;
    user_id?: number;
    /**
     * QUI-1159/1195 — destination bank account of a transfer deposit. With an accountable PUC account the debit
     * goes to THAT bank; otherwise it falls back to the generic `service_deposit.bank` mapping, as payments do.
     */
    bank_account_id?: number | null;
  }) {
    const cash_bank_key =
      data.payment_method_type === 'cash' ? 'service_deposit.cash' : 'service_deposit.bank';
    const where = this.serviceDepositTarget(data);
    // QUI-1451 — los anticipos de una reserva o sesión, en el libro del primero.
    const accounting_entity_id = await serviceDepositEntityId(
      this.prisma.withoutScope(),
      data,
    );
    const bank_code = data.bank_account_id
      ? await this.resolveBankAccountChartCode(data.bank_account_id, data.organization_id, data.store_id, {
          mapping_key: cash_bank_key,
          source_id: data.deposit_id,
          description: `Anticipo ${where}`,
        }, accounting_entity_id)
      : null;
    if (data.bank_account_id && !bank_code) {
      this.logger.warn(
        `Cuenta bancaria #${data.bank_account_id} sin cuenta PUC contabilizable asociada; ` +
          `el anticipo #${data.deposit_id} se asienta por el medio de pago.`,
      );
    }

    const lines = await Promise.all([
      bank_code
        ? Promise.resolve<AutoEntryLine>({
            account_code: bank_code,
            description: `Anticipo ${where}`,
            debit_amount: data.amount,
            credit_amount: 0,
            ...(data.customer && { third_party: data.customer }),
          })
        : this.resolveAccountLine(
            data.organization_id,
            cash_bank_key,
            `Anticipo ${where}`,
            data.amount,
            0,
            data.store_id,
            data.customer,
          ),
      this.resolveAccountLine(
        data.organization_id,
        'service_deposit.customer_advance',
        `Anticipo de cliente ${where}`,
        0,
        data.amount,
        data.store_id,
        data.customer,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'service_deposit.received',
      source_id: data.deposit_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Anticipo de estación ${where}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * service_deposit.refunded: DR Anticipos de Clientes (2805) → CR Caja/Banco.
   * The deposit goes back to the customer. `source_id` is the `service_deposits.id`
   * of the `refunded` row.
   */
  async onServiceDepositRefunded(data: {
    deposit_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    payment_method_type?: string;
    booking_id?: number | null;
    session_id?: number | null;
    customer?: AutoEntryThirdParty;
    user_id?: number;
    /** Bank account the transfer refund leaves from (the one the deposit came in through); same fallback as the receipt. */
    bank_account_id?: number | null;
  }) {
    const cash_bank_key =
      data.payment_method_type === 'cash'
        ? 'service_deposit.refund_cash'
        : 'service_deposit.refund_bank';
    const where = this.serviceDepositTarget(data);
    // QUI-1451 — los anticipos de una reserva o sesión, en el libro del primero.
    const accounting_entity_id = await serviceDepositEntityId(
      this.prisma.withoutScope(),
      data,
    );
    const bank_code = data.bank_account_id
      ? await this.resolveBankAccountChartCode(data.bank_account_id, data.organization_id, data.store_id, {
          mapping_key: cash_bank_key,
          source_id: data.deposit_id,
          description: `Devolución de anticipo ${where}`,
        }, accounting_entity_id)
      : null;
    if (data.bank_account_id && !bank_code) {
      this.logger.warn(
        `Cuenta bancaria #${data.bank_account_id} sin cuenta PUC contabilizable asociada; ` +
          `la devolución del anticipo #${data.deposit_id} se asienta por el medio de pago.`,
      );
    }

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'service_deposit.customer_advance',
        `Devolución de anticipo ${where}`,
        data.amount,
        0,
        data.store_id,
        data.customer,
      ),
      bank_code
        ? Promise.resolve<AutoEntryLine>({
            account_code: bank_code,
            description: `Devolución de anticipo ${where}`,
            debit_amount: 0,
            credit_amount: data.amount,
            ...(data.customer && { third_party: data.customer }),
          })
        : this.resolveAccountLine(
            data.organization_id,
            cash_bank_key,
            `Devolución de anticipo ${where}`,
            0,
            data.amount,
            data.store_id,
            data.customer,
          ),
    ]);

    return this.createAutoEntry({
      source_type: 'service_deposit.refunded',
      source_id: data.deposit_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Devolución de anticipo de estación ${where}`,
      lines,
      user_id: data.user_id,
    });
  }

  private serviceDepositTarget(data: {
    booking_id?: number | null;
    session_id?: number | null;
  }): string {
    return data.session_id != null
      ? `sesión ${data.session_id}`
      : `reserva ${data.booking_id ?? ''}`.trim();
  }

  /**
   * lodging.deposit_retained: DR Anticipos de Clientes (2805) → CR Ingreso
   * por penalidad. A cancellation or no-show keeps the deposit up to the
   * penalty; what is left stays in 2805, owed back to the guest.
   * `source_id` = the `retained` `lodging_deposits.id`.
   */
  async onLodgingDepositRetained(data: {
    deposit_id: number;
    reservation_number: string;
    organization_id: number;
    store_id?: number;
    amount: number;
    customer?: AutoEntryThirdParty;
    user_id?: number;
  }) {
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'lodging.deposit_retained.customer_advance',
        `Anticipo retenido reserva ${data.reservation_number}`,
        data.amount,
        0,
        data.store_id,
        data.customer,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'lodging.deposit_retained.penalty_income',
        `Penalidad reserva ${data.reservation_number}`,
        0,
        data.amount,
        data.store_id,
        data.customer,
      ),
    ]);

    const accounting_entity_id = await this.reservationEntityId(
      data.organization_id,
      'lodging_deposits',
      data.deposit_id,
    );
    return this.createAutoEntry({
      source_type: 'lodging.deposit_retained',
      source_id: data.deposit_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Penalidad retenida del depósito ${data.reservation_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * lodging.reservation_payment_retained (H6.6): DR Anticipos de Clientes
   * (2805) → CR Ingreso por penalidad. A reservation paid online is cancelled
   * or no-show: its web payment (a direct payment, not a deposit, D3) keeps
   * what the deposit did not cover of the penalty; the rest stays in 2805,
   * owed back to the guest. Same accounts as the deposit retention.
   * `source_id` = `lodging_reservation_payments.id`.
   */
  async onLodgingReservationPaymentRetained(data: {
    reservation_payment_id: number;
    reservation_number: string;
    organization_id: number;
    store_id?: number;
    amount: number;
    customer?: AutoEntryThirdParty;
    user_id?: number;
  }) {
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'lodging.deposit_retained.customer_advance',
        `Pago en línea retenido reserva ${data.reservation_number}`,
        data.amount,
        0,
        data.store_id,
        data.customer,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'lodging.deposit_retained.penalty_income',
        `Penalidad reserva ${data.reservation_number}`,
        0,
        data.amount,
        data.store_id,
        data.customer,
      ),
    ]);

    const accounting_entity_id = await this.reservationEntityId(
      data.organization_id,
      'lodging_reservation_payments',
      data.reservation_payment_id,
    );
    return this.createAutoEntry({
      source_type: 'lodging.reservation_payment_retained',
      source_id: data.reservation_payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Penalidad retenida del pago en línea ${data.reservation_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  /** QUI-1451 — libro del primer anticipo de la reserva de ese movimiento. */
  private async reservationEntityId(
    organization_id: number,
    model: 'lodging_deposits' | 'lodging_reservation_payments',
    id: number,
  ): Promise<number | undefined> {
    const db = this.prisma.withoutScope();
    const query = { where: { id }, select: { reservation_id: true } };
    const row =
      model === 'lodging_deposits'
        ? await db.lodging_deposits.findUnique(query)
        : await db.lodging_reservation_payments.findUnique(query);
    return row
      ? lodgingReservationEntityId(db, {
          organization_id,
          reservation_id: row.reservation_id,
        })
      : undefined;
  }

  // ===== LAYAWAY (PLAN SEPARÉ) =====

  /**
   * layaway.payment: DR Caja/Banco → CR Anticipos de Clientes (2805)
   * El pago entra como anticipo, NO como ingreso.
   */
  async onLayawayPaymentReceived(data: {
    payment_id: number;
    plan_number: string;
    organization_id: number;
    store_id?: number;
    amount: number;
    payment_method?: string;
    user_id?: number;
  }) {
    const is_cash =
      !data.payment_method ||
      data.payment_method.toLowerCase().includes('cash') ||
      data.payment_method.toLowerCase().includes('efectivo');
    const cash_bank_key = is_cash
      ? 'layaway.payment.cash'
      : 'layaway.payment.bank';

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        cash_bank_key,
        `Pago separé ${data.plan_number}`,
        data.amount,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'layaway.payment.customer_advance',
        `Anticipo separé ${data.plan_number}`,
        0,
        data.amount,
        data.store_id,
      ),
    ]);

    // QUI-1451 — todos los abonos del plan, en el libro del primero.
    const accounting_entity_id = await layawayEntityId(
      this.prisma.withoutScope(),
      { organization_id: data.organization_id, payment_id: data.payment_id },
    );
    return this.createAutoEntry({
      source_type: 'layaway.payment',
      source_id: data.payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Pago de plan separé ${data.plan_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * layaway.completed: DR Anticipos de Clientes → CR Ingresos por Ventas
   * Al completar el pago total, los anticipos se reconocen como ingreso.
   */
  async onLayawayCompleted(data: {
    plan_id: number;
    plan_number: string;
    organization_id: number;
    store_id?: number;
    total_amount: number;
    user_id?: number;
  }) {
    const lines: (AutoEntryLine | null)[] = [
      await this.resolveAccountLine(
        data.organization_id,
        'layaway.completed.customer_advance',
        `Anticipo liquidado - separé ${data.plan_number}`,
        data.total_amount,
        0,
        data.store_id,
      ),
      ...(await this.resolveSaleRevenueLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        source: { kind: 'layaway', plan_id: data.plan_id },
        revenue_total: data.total_amount,
        default_mapping_key: 'layaway.completed.revenue',
        label: `Ingreso por venta - separé ${data.plan_number}`,
      })),
    ];

    // QUI-1451 — el anticipo sale del libro donde entró.
    const accounting_entity_id = await layawayEntityId(
      this.prisma.withoutScope(),
      { organization_id: data.organization_id, plan_id: data.plan_id },
    );
    return this.createAutoEntry({
      source_type: 'layaway.completed',
      source_id: data.plan_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Plan separé completado ${data.plan_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * layaway.cancelled: reversa del anticipo recibido.
   *   DR 2805 Anticipos recibidos      (total_paid)
   *   CR por el método real de la devolución (QUI-893 B2):
   *      cash 1105 Caja · bank_transfer/card 1110 Bancos · wallet 2805 saldo
   *      a favor del cliente               (refund_amount)
   *   CR 4295 Otros ingresos           (cancellation_fee, penalización retenida)
   * Invariante: refund_amount + cancellation_fee == total_paid (la entrada
   * balancea por construcción: DR total_paid == CR (refund + fee)).
   */
  async onLayawayCancelled(data: {
    plan_id: number;
    plan_number: string;
    organization_id: number;
    store_id?: number;
    total_paid: number;
    refund_amount: number;
    cancellation_fee: number;
    refund_method?: string;
    user_id?: number;
  }) {
    const lines: (AutoEntryLine | null)[] = [];

    // DR: reversa del anticipo (todo lo pagado sale del pasivo 2805)
    if (data.total_paid > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'layaway.cancelled.advance',
          `Reversa anticipo separé ${data.plan_number}`,
          data.total_paid,
          0,
          data.store_id,
        ),
      );
    }

    // CR: devolución de efectivo/banco al cliente
    if (data.refund_amount > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          AutoEntryService.layawayCancelRefundKey(data.refund_method),
          `Devolución separé ${data.plan_number}`,
          0,
          data.refund_amount,
          data.store_id,
        ),
      );
    }

    // CR: penalización retenida reconocida como otros ingresos
    if (data.cancellation_fee > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'layaway.cancelled.forfeit_income',
          `Penalización separé ${data.plan_number}`,
          0,
          data.cancellation_fee,
          data.store_id,
        ),
      );
    }

    // QUI-1451 — el anticipo sale del libro donde entró.
    const accounting_entity_id = await layawayEntityId(
      this.prisma.withoutScope(),
      { organization_id: data.organization_id, plan_id: data.plan_id },
    );
    return this.createAutoEntry({
      source_type: 'layaway.cancelled',
      source_id: data.plan_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Plan separé cancelado ${data.plan_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  /** QUI-893 B2 — credit account of a cancelled layaway's refund, by method. */
  private static layawayCancelRefundKey(refund_method?: string): string {
    switch (refund_method) {
      case 'bank_transfer':
      case 'card':
        return 'layaway.cancelled.refund_bank';
      case 'wallet':
        return 'layaway.cancelled.refund_wallet';
      case 'cash':
      default:
        // Legacy events carry no method: they always meant the drawer.
        return 'layaway.cancelled.refund';
    }
  }

  /**
   * dispatch_route.closed: contabiliza SOLO el cuadre de efectivo del conductor
   * (cash_variance). El recaudo y las retenciones por parada ya se contabilizan
   * vía payment.received / withholding al liquidar cada parada — aquí NO se
   * vuelve a contabilizar (anti doble-conteo).
   *
   *   Sobrante (cash_variance > 0): DR 1105 Caja / CR 4295 Otros ingresos.
   *   Faltante (cash_variance < 0): DR 1365 CxC a trabajadores (conductor) / CR 1105 Caja.
   *   cash_variance == 0: no se genera asiento.
   */
  async onDispatchRouteClosed(data: {
    route_id: number;
    route_number: string;
    organization_id: number;
    store_id?: number;
    cash_variance: number;
    driver_user_id?: number;
    driver_label?: string;
    user_id?: number;
  }) {
    const variance = Number(data.cash_variance || 0);
    // GUARD anti doble-conteo: sin descuadre no hay asiento (el recaudo y las
    // retenciones ya fueron contabilizados por parada).
    if (Math.abs(variance) <= 0.01) {
      this.logger.log(
        `Skipping dispatch_route.closed auto-entry for route ${data.route_number}: cash_variance is zero`,
      );
      return null;
    }

    const driver = data.driver_label
      ? ` - ${data.driver_label}`
      : data.driver_user_id
        ? ` - conductor #${data.driver_user_id}`
        : '';
    const lines: (AutoEntryLine | null)[] = [];

    if (variance > 0) {
      // Sobrante: entra efectivo, se reconoce como otro ingreso.
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'dispatch_route.closed.cash',
          `Sobrante de ruta ${data.route_number}`,
          variance,
          0,
          data.store_id,
        ),
      );
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'dispatch_route.closed.surplus',
          `Sobrante de ruta ${data.route_number}`,
          0,
          variance,
          data.store_id,
        ),
      );
    } else {
      // Faltante: el efectivo no entregado queda como CxC al conductor.
      const shortage = Math.abs(variance);
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'dispatch_route.closed.shortage_receivable',
          `Faltante de ruta ${data.route_number}${driver}`,
          shortage,
          0,
          data.store_id,
        ),
      );
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'dispatch_route.closed.cash',
          `Faltante de ruta ${data.route_number}`,
          0,
          shortage,
          data.store_id,
        ),
      );
    }

    return this.createAutoEntry({
      source_type: 'dispatch_route.closed',
      source_id: data.route_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Cuadre planilla de ruta ${data.route_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  // ===== FIXED ASSETS - DEPRECIATION =====

  /**
   * depreciation.posted: DR Gasto por Depreciación (5199) / CR Depreciación Acumulada (1592)
   */
  async onDepreciationPosted(data: {
    asset_id: number;
    asset_number: string;
    /**
     * C-09: one entry per asset AND month. The idempotency key of new entries
     * is the `depreciation_entries` row (unique per asset and period_date).
     * Entries created before keep their legacy key `depreciation.monthly` +
     * asset id (DT-30); callers without the row id keep that legacy key.
     */
    depreciation_entry_id?: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    period_date: Date;
    user_id?: number;
  }) {
    const category = await this.fixedAssetCategoryAccounts(
      data.asset_id,
      data.organization_id,
    );
    const lines = await Promise.all([
      this.resolveEntityOrMappingLine({
        org_id: data.organization_id,
        entity_account_code: category.expense_account_code,
        rule: FIXED_ASSET_EXPENSE_ACCOUNT_RULE,
        organization_wide: true,
        mapping_key: 'depreciation.monthly.depreciation_expense',
        description: `Gasto depreciación ${data.asset_number}`,
        debit_amount: data.amount,
        credit_amount: 0,
        store_id: data.store_id,
        source_id: data.asset_id,
      }),
      this.resolveEntityOrMappingLine({
        org_id: data.organization_id,
        entity_account_code: category.depreciation_account_code,
        rule: FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE,
        organization_wide: true,
        mapping_key: 'depreciation.monthly.accumulated_depreciation',
        description: `Depreciación acumulada ${data.asset_number}`,
        debit_amount: 0,
        credit_amount: data.amount,
        store_id: data.store_id,
        source_id: data.asset_id,
      }),
    ]);

    return this.createAutoEntry({
      source_type: data.depreciation_entry_id
        ? 'depreciation.period'
        : 'depreciation.monthly',
      source_id: data.depreciation_entry_id ?? data.asset_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      entry_date: data.period_date,
      description: `Depreciación mensual - ${data.asset_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * disposal.fixed_asset: Removes asset from books and recognizes gain/loss.
   *
   * DR Depreciación Acumulada (1592) — reversa accumulated
   * DR Caja (1105) — if disposal_amount > 0
   * DR Pérdida (5310) — if loss
   * CR Propiedad Planta y Equipo (1520) — original cost
   * CR Utilidad (4245) — if gain
   */
  async onFixedAssetDisposed(data: {
    asset_id: number;
    asset_number: string;
    organization_id: number;
    store_id?: number;
    acquisition_cost: number;
    accumulated_depreciation: number;
    disposal_amount: number;
    book_value: number;
    gain_loss: number;
    /** C-21: the entry is dated on the disposal, not on the click. */
    disposal_date?: Date;
    user_id?: number;
  }) {
    const lines: (AutoEntryLine | null)[] = [];
    // C5: reverse the same accumulated depreciation the category accrued.
    const category = await this.fixedAssetCategoryAccounts(
      data.asset_id,
      data.organization_id,
    );

    // DR: Reverse accumulated depreciation. H2: per account, as the asset's
    // depreciation entries credited it (an asset depreciated against the
    // mapping before its category got an account must not leave an orphan
    // balance); only what the ledger does not cover goes through the cascade.
    if (data.accumulated_depreciation > 0) {
      lines.push(
        ...(await this.reversalLines({
          ledger: await this.assetDepreciationLedger(
            data.organization_id,
            data.asset_id,
          ),
          amount: data.accumulated_depreciation,
          side: 'debit',
          description: `Dep. acumulada baja ${data.asset_number}`,
          fallback: (amount) =>
            this.resolveEntityOrMappingLine({
              org_id: data.organization_id,
              entity_account_code: category.depreciation_account_code,
              rule: FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE,
              organization_wide: true,
              mapping_key: 'disposal.fixed_asset.accumulated_depreciation',
              description: `Dep. acumulada baja ${data.asset_number}`,
              debit_amount: amount,
              credit_amount: 0,
              store_id: data.store_id,
              source_id: data.asset_id,
            }),
        })),
      );
    }

    // DR: Cash received from disposal
    if (data.disposal_amount > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'disposal.fixed_asset.cash',
          `Venta activo ${data.asset_number}`,
          data.disposal_amount,
          0,
          data.store_id,
        ),
      );
    }

    // DR: Loss on disposal (if gain_loss < 0)
    if (data.gain_loss < 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'disposal.fixed_asset.loss',
          `Pérdida baja ${data.asset_number}`,
          Math.abs(data.gain_loss),
          0,
          data.store_id,
        ),
      );
    }

    // CR: Remove asset cost. S12: category account (15xx) > mapping.
    lines.push(
      await this.resolveEntityOrMappingLine({
        org_id: data.organization_id,
        entity_account_code: category.asset_account_code,
        rule: FIXED_ASSET_COST_ACCOUNT_RULE,
        organization_wide: true,
        mapping_key: 'disposal.fixed_asset.asset_cost',
        description: `Baja activo ${data.asset_number}`,
        debit_amount: 0,
        credit_amount: data.acquisition_cost,
        store_id: data.store_id,
        source_id: data.asset_id,
      }),
    );

    // CR: Gain on disposal (if gain_loss > 0)
    if (data.gain_loss > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'disposal.fixed_asset.gain',
          `Utilidad venta ${data.asset_number}`,
          0,
          data.gain_loss,
          data.store_id,
        ),
      );
    }

    return this.createAutoEntry({
      source_type: 'disposal.fixed_asset',
      source_id: data.asset_id,
      ...(data.disposal_date && { entry_date: data.disposal_date }),
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Baja de activo fijo ${data.asset_number}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * withholding.applied: Debit Expense (base), Credit Withholding Payable + Accounts Payable (net)
   * Retención en la Fuente applied to a purchase/invoice
   */
  async onWithholdingApplied(data: {
    organization_id: number;
    store_id?: number;
    invoice_id: number;
    base_amount: number;
    withholding_amount: number;
    net_amount: number;
    concept_name: string;
    supplier_name: string;
    withholding_breakdown?: WithholdingLine[];
    user_id?: number;
  }) {
    // r14 H1: an autorretención (`self`) never moves this document's counterparty balance.
    data = {
      ...data,
      withholding_breakdown: splitWithholdingByRole(data.withholding_breakdown).others,
    };
    const has_breakdown =
      !!data.withholding_breakdown && data.withholding_breakdown.length > 0;
    const breakdown_total = has_breakdown
      ? data.withholding_breakdown!.reduce(
          (sum, l) => sum + Number(l.amount || 0),
          0,
        )
      : 0;
    // When a typed breakdown is present, the withheld total is the sum of its
    // lines and the supplier net is derived from base - sum (so the entry stays
    // balanced regardless of the scalar net_amount passed in).
    const withheld = has_breakdown
      ? breakdown_total
      : Number(data.withholding_amount || 0);
    const net_amount = has_breakdown
      ? Math.max(0, Number(data.base_amount || 0) - withheld)
      : data.net_amount;

    const lines: (AutoEntryLine | null)[] = [
      // DR: Expense / Purchase (base amount)
      await this.resolveAccountLine(
        data.organization_id,
        'withholding.applied.expense',
        `Compra/Gasto - ${data.supplier_name}`,
        data.base_amount,
        0,
        data.store_id,
      ),
    ];

    if (has_breakdown) {
      // CR: per-type withholding payable (practiced → liability credit).
      lines.push(
        ...(await this.resolveWithholdingLines({
          organization_id: data.organization_id,
          store_id: data.store_id,
          breakdown: data.withholding_breakdown,
          side: 'credit',
          source_id: data.invoice_id,
        })),
      );
    } else {
      // Legacy scalar path: single 2365 credit.
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'withholding.applied.withholding_payable',
          `Retención ${data.concept_name} - ${data.supplier_name}`,
          0,
          withheld,
          data.store_id,
        ),
      );
    }

    // CR: Accounts Payable (net amount after retention)
    lines.push(
      await this.resolveAccountLine(
        data.organization_id,
        'withholding.applied.accounts_payable',
        `Proveedor neto ${data.supplier_name}`,
        0,
        net_amount,
        data.store_id,
      ),
    );

    return this.createAutoEntry({
      source_type: 'withholding.applied',
      source_id: data.invoice_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Retención ${data.concept_name} - ${data.supplier_name}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * settlement.paid: Debit Provisions (Cesantías, Intereses, Prima, Vacaciones, Salario Pendiente, Indemnización)
   * Credit Health Payable, Pension Payable, Bank (net settlement)
   *
   * PUC colombiano:
   * DB 2610 Cesantías por Pagar
   * DB 2615 Intereses sobre Cesantías
   * DB 2620 Prima de Servicios por Pagar
   * DB 2625 Vacaciones por Pagar
   * DB 5105 Gastos de Personal (salario pendiente + indemnización)
   * CR 2370 Retenciones y Aportes de Nómina (salud + pensión)
   * CR 1110 Bancos (neto)
   */
  /**
   * Saldo NETO acreedor disponible (crédito − débito, asientos POSTEADOS) de la
   * cuenta de provisión mapeada por `mapping_key`, a nivel de ENTIDAD contable.
   * Sirve para capar el drenaje de la liquidación al saldo realmente
   * provisionado y no dejar el pasivo 25xx en negativo.
   *
   * El saldo cubre la familia de 4 dígitos de la cuenta mapeada (agrupación +
   * auxiliares, p. ej. 2510 y 251005), para no perder lo provisionado en la
   * agrupación antes de que los defaults pasaran a auxiliares.
   *
   * Limitación conocida (atribución): el saldo es AGREGADO por entidad (suma de
   * TODOS los empleados), no por empleado — la causación mensual de nómina NO
   * etiqueta las líneas de provisión (2510/2515/2520/2525) por tercero, así que
   * no existe un saldo provisionado por empleado en el libro. En una entidad
   * bien provisionada el pool cubre cualquier liquidación individual; el exceso
   * a gasto 5105 solo se dispara cuando el pool COMPLETO queda por debajo del
   * monto liquidado (bajo-provisión real), y es auto-corregible entre corridas.
   *
   * Degradación segura: ante cualquier fallo (mapping/cuenta/entidad no
   * resoluble, error de consulta) retorna +Infinity → se drena el monto
   * completo a la provisión (comportamiento base, ya repointado a 25xx), sin
   * romper el asiento ni la transacción de negocio.
   */
  private async getProvisionAvailableBalance(
    org_id: number,
    mapping_key: string,
    store_id?: number,
    accounting_entity_id?: number,
  ): Promise<number> {
    try {
      const base = this.prisma.withoutScope();

      const entity = accounting_entity_id
        ? await base.accounting_entities.findFirst({
            where: {
              id: accounting_entity_id,
              organization_id: org_id,
              is_active: true,
            },
            select: { id: true },
          })
        : await this.fiscal_scope_service.resolveAccountingEntityForFiscal({
            organization_id: org_id,
            store_id,
          });
      if (!entity) return Number.POSITIVE_INFINITY;

      // Reader through the resolver: the provision account the engine really
      // posts to in this entity (null = suspense → degrade to the full drain).
      const resolved = await this.account_mapping_service.resolve({
        organization_id: org_id,
        mapping_key,
        store_id,
        accounting_entity_id: entity.id,
      });
      if (!resolved?.account_code) return Number.POSITIVE_INFINITY;
      const mapping = { account_code: resolved.account_code };

      // The balance is read over the mapped account AND its 4-digit grouping
      // (e.g. 251005 + 2510): provisions credited to the grouping before the
      // defaults moved to auxiliaries still count, so the first settlement
      // after the migration drains them instead of booking the amount again
      // as `provision_shortfall`. r5 H4: sibling auxiliaries (251010
      // Cesantías Retroactivas) are a different liability and do NOT count.
      const grouping_code = mapping.account_code.slice(0, 4);
      const accounts = await base.chart_of_accounts.findMany({
        where: {
          organization_id: org_id,
          code: { in: [...new Set([mapping.account_code, grouping_code])] },
          OR: [
            { accounting_entity_id: entity.id },
            { accounting_entity_id: null },
          ],
        },
        select: { id: true },
      });
      if (!accounts.length) return Number.POSITIVE_INFINITY;

      return await payableBalance(base, {
        accounting_entity_id: entity.id,
        account_ids: accounts.map((a) => a.id),
      });
    } catch (err) {
      this.logger.warn(
        `No se pudo leer el saldo de provisión para '${mapping_key}' ` +
          `(org #${org_id}); se drena el monto completo a la provisión: ` +
          `${(err as Error).message}`,
      );
      return Number.POSITIVE_INFINITY;
    }
  }

  /**
   * QUI-1451 — prestaciones que el empleado ya tenía provisionadas en el libro que
   * dejó de ser el vigente. Ese gasto ya se registró allá: la liquidación usa
   * primero esa parte y solo lleva a gasto lo que de verdad falte. Del libro de la
   * organización solo cuenta lo de la tienda del empleado (más lo que no dice de
   * qué tienda es). Vacío si la organización nunca cambió de modo.
   */
  private async previousProvisions(data: {
    settlement_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
  }): Promise<{
    from_entity_id: number;
    from_store_id: number | undefined;
    to_entity_id: number;
    available: (mapping_key: string) => Promise<number>;
  } | null> {
    const { organization_id, settlement_id } = data;
    const db = this.prisma.withoutScope();
    if (!(await hasPreviousBooks(db, organization_id))) return null;
    const to_entity_id =
      data.accounting_entity_id ??
      (await this.entryAccountingEntityId(organization_id, data.store_id));
    if (to_entity_id == null) return null;
    const book = await previousProvisionBook(db, {
      organization_id,
      settlement_id,
      store_id: data.store_id,
      accounting_entity_id: to_entity_id,
    });
    if (!book) return null;
    return {
      from_entity_id: book.entity_id,
      from_store_id: book.store_id,
      to_entity_id,
      available: async (mapping_key) => {
        const mapping = await this.account_mapping_service.resolveForPreviousBook(
          organization_id,
          mapping_key,
          book.of_organization ? null : book.store_id,
        );
        if (!mapping?.account_code) return 0;
        const accounts = await db.chart_of_accounts.findMany({
          where: {
            organization_id,
            // Misma familia que `getProvisionAvailableBalance`.
            code: { in: [...new Set([mapping.account_code, mapping.account_code.slice(0, 4)])] },
            OR: [{ accounting_entity_id: book.entity_id }, { accounting_entity_id: null }],
          },
          select: { id: true },
        });
        if (!accounts.length) return 0;
        return payableBalance(db, {
          accounting_entity_id: book.entity_id,
          account_ids: accounts.map((account) => account.id),
          ...(book.of_organization && { store_id: book.store_id }),
        });
      },
    };
  }

  /**
   * settlement.approved (DEVENGO/causación): reconoce el COSTO laboral de la
   * liquidación DRENANDO las provisiones prestacionales 25xx acumuladas por la
   * causación mensual de nómina (`onPayrollApproved` acredita 2510/2515/2520/
   * 2525), contra el pasivo laboral 2505.
   *
   *   DR 2510 Cesantías Consolidadas por Pagar       (hasta saldo provisionado)
   *   DR 2515 Intereses sobre Cesantías por Pagar    (hasta saldo provisionado)
   *   DR 2520 Prima de Servicios por Pagar           (hasta saldo provisionado)
   *   DR 2525 Vacaciones Consolidadas por Pagar      (hasta saldo provisionado)
   *   DR 5105 Gastos de Personal — exceso de liquidación sobre lo provisionado
   *           (bajo-provisión) + salario pendiente (su auxilio de transporte, en
   *           510527) + indemnización
   *   CR 2505 Salarios por Pagar (total devengado = suma de los débitos)
   *
   * Manejo del exceso: si el monto liquidado de una prestación EXCEDE el saldo
   * disponible en su cuenta de provisión, el débito a 25xx se capa al saldo
   * disponible (para no dejar el pasivo en negativo) y el remanente se lleva a
   * gasto 5105 (`settlement.approved.provision_shortfall`). El saldo se lee a
   * nivel de ENTIDAD contable (ver `getProvisionAvailableBalance` — es agregado,
   * no por empleado).
   *
   * El pago (`onSettlementPaid`) SOLO drena 2505; el gasto NO se vuelve a
   * reconocer. Idempotencia: `createAutoEntry` deduplica por
   * (org, source_type='settlement.approved', source_id, accounting_entity);
   * un re-emit de settlement.approved no causa un segundo asiento (ni un doble
   * drenaje de provisión).
   */
  async onSettlementApproved(data: {
    settlement_id: number;
    settlement_number: string;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    employee_name: string;
    severance: number;
    severance_interest: number;
    bonus: number;
    vacation: number;
    /** Total of the unpaid days, transport subsidy included. */
    pending_salary: number;
    pending_transport_subsidy?: number;
    indemnification: number;
    /** QUI-1454: día que eligió quien aprobó. Sin él, el de la aprobación. */
    expense_date?: Date | null;
    user_id?: number;
    /** QUI-1419: momento en que se aprobó. */
    approved_at?: Date | null;
  }) {
    const lines: (AutoEntryLine | null)[] = [];
    const desc = (concept: string) =>
      `${concept} - ${data.employee_name} (${data.settlement_number})`;

    let total_accrued = 0;

    // ── Provisiones prestacionales: DRENAR el pasivo 25xx hasta el saldo
    // disponible; el exceso (bajo-provisión) va a gasto 5105 para no dejar el
    // pasivo de provisión en negativo.
    // The drain reads and debits the SAME `payroll.approved.*_payable` key the
    // monthly accrual credited (as the payroll payment does with
    // `PAYROLL_DRAINED_PAYABLES`), so a merchant who remaps a provision
    // liability in Mapeos drains that account instead of a zero-balance one.
    const provision_specs: Array<{
      key: string;
      label: string;
      amount: number;
    }> = [
      {
        key: 'payroll.approved.severance_payable',
        label: 'Cesantías',
        amount: data.severance,
      },
      {
        key: 'payroll.approved.severance_interest_payable',
        label: 'Intereses Cesantías',
        amount: data.severance_interest,
      },
      {
        key: 'payroll.approved.bonus_payable',
        label: 'Prima Proporcional',
        amount: data.bonus,
      },
      {
        key: 'payroll.approved.vacation_payable',
        label: 'Vacaciones Proporcionales',
        amount: data.vacation,
      },
    ];

    const previous = await this.previousProvisions(data);
    const carried: Array<{ key: string; label: string; amount: number }> = [];

    for (const spec of provision_specs) {
      if (!(spec.amount > 0)) continue;
      total_accrued += spec.amount;

      const from_previous = previous
        ? Math.round(
            Math.min(spec.amount, Math.max(0, await previous.available(spec.key))) * 100,
          ) / 100
        : 0;
      if (from_previous > 0) {
        carried.push({
          key: spec.key,
          label: `Saldo de ${spec.label.toLowerCase()}`,
          amount: from_previous,
        });
      }
      const own = await this.getProvisionAvailableBalance(
        data.organization_id,
        spec.key,
        data.store_id,
        data.accounting_entity_id,
      );
      // Capa el drenaje al saldo disponible (a centavos, para no generar líneas
      // de polvo); el remanente es el exceso a gasto 5105. drain+excess===amount.
      const drain =
        Math.round(Math.min(spec.amount, from_previous + Math.max(0, own)) * 100) / 100;
      const excess = Math.round((spec.amount - drain) * 100) / 100;

      if (drain > 0) {
        lines.push(
          await this.resolveAccountLine(
            data.organization_id,
            spec.key,
            desc(`${spec.label} (drenaje provisión)`),
            drain,
            0,
            data.store_id,
          ),
        );
      }
      if (excess > 0) {
        lines.push(
          await this.resolveAccountLine(
            data.organization_id,
            'settlement.approved.provision_shortfall',
            desc(`${spec.label} (exceso sobre provisión)`),
            excess,
            0,
            data.store_id,
          ),
        );
      }
    }

    // ── Gasto directo (NO son provisiones): salario pendiente + indemnización.
    // The transport subsidy of the unpaid days goes to the account the monthly
    // payroll uses for it (same key), not to salaries.
    const pending_subsidy = Math.min(
      data.pending_transport_subsidy ?? 0,
      data.pending_salary,
    );
    const expense_specs: Array<{ key: string; label: string; amount: number }> =
      [
        {
          key: 'settlement.approved.pending_salary',
          label: 'Salario Pendiente',
          amount:
            Math.round((data.pending_salary - pending_subsidy) * 100) / 100,
        },
        {
          key: 'payroll.approved.transport_subsidy',
          label: 'Auxilio de Transporte Pendiente',
          amount: pending_subsidy,
        },
        {
          key: 'settlement.approved.indemnification',
          label: 'Indemnización',
          amount: data.indemnification,
        },
      ];
    for (const spec of expense_specs) {
      if (spec.amount > 0) {
        total_accrued += spec.amount;
        lines.push(
          await this.resolveAccountLine(
            data.organization_id,
            spec.key,
            desc(spec.label),
            spec.amount,
            0,
            data.store_id,
          ),
        );
      }
    }

    // CR 2505 Salarios por Pagar — el total devengado pasa a pasivo laboral.
    if (total_accrued > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'settlement.approved.salaries_payable',
          desc('Salarios por Pagar (causación)'),
          0,
          total_accrued,
          data.store_id,
        ),
      );
    }

    if (previous) {
      await this.carryBetweenBooks({
        organization_id: data.organization_id,
        store_id: data.store_id,
        from_entity_id: previous.from_entity_id,
        from_store_id: previous.from_store_id,
        to_entity_id: previous.to_entity_id,
        source: 'settlement',
        source_id: data.settlement_id,
        reference: data.settlement_number,
        concept: 'Saldo de prestaciones',
        balances: carried,
        // El mismo día del gasto de la liquidación: el elegido o el de la aprobación.
        entry_date:
          data.expense_date ?? (await this.instantEntryDate(data.approved_at, data.store_id)),
        user_id: data.user_id,
      });
    }

    return this.createAutoEntry({
      source_type: 'settlement.approved',
      source_id: data.settlement_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: data.accounting_entity_id,
      entry_date: await this.instantEntryDate(data.approved_at, data.store_id),
      description: `Liquidación causada ${data.settlement_number} - ${data.employee_name}`,
      // Va en el asiento: si queda en la bandeja, el reintento conserva la fecha.
      ...(data.expense_date && { entry_date: data.expense_date }),
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * settlement.paid (DEVENGO): SOLO drena el pasivo laboral 2505 causado en
   * `settlement.approved`. NO reconoce gasto (ya se reconoció en la causación)
   * → no hay doble gasto cuando approved + paid ocurren ambos.
   *
   *   DR 2505 Salarios por Pagar (total devengado = gross)
   *   CR 2370 EPS (deducción salud del empleado)
   *   CR 2380 AFP (deducción pensión del empleado)
   *   CR 1110 Bancos (neto)
   *
   * Donde gross == salud + pensión + net_settlement, por lo que la entrada
   * balancea.
   *
   * Salvaguarda de orden de estados: la máquina exige calculated→approved→paid
   * (ver settlement-flow.service.ts VALID_TRANSITIONS), así que `paid` SIEMPRE
   * llega después de `approved` y el pasivo 2505 ya existe. Si por una ruta
   * futura el accrual no existiese, este asiento dejaría 2505 en negativo; el
   * accrual es la única fuente que lo abona.
   */
  async onSettlementPaid(data: {
    settlement_id: number;
    settlement_number: string;
    organization_id: number;
    store_id?: number;
    employee_name: string;
    severance: number;
    severance_interest: number;
    bonus: number;
    vacation: number;
    pending_salary: number;
    indemnification: number;
    health_deduction: number;
    pension_deduction: number;
    net_settlement: number;
    user_id?: number;
    /** QUI-1419: momento en que se pagó. */
    paid_at?: Date | null;
  }) {
    const lines: (AutoEntryLine | null)[] = [];
    const desc = (concept: string) =>
      `${concept} - ${data.employee_name} (${data.settlement_number})`;

    // Total devengado (gross) = suma de conceptos causados en approved. Es lo
    // que drenamos del pasivo 2505.
    const gross =
      data.severance +
      data.severance_interest +
      data.bonus +
      data.vacation +
      data.pending_salary +
      data.indemnification;

    // DR 2505 — drena el pasivo laboral causado en approved.
    if (gross > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'settlement.paid.salaries_payable',
          desc('Drenaje Salarios por Pagar'),
          gross,
          0,
          data.store_id,
        ),
      );
    }

    // CREDIT lines (deductions + bank). r7 H2: health (EPS) and pension
    // (AFP) are separate liabilities, each with its own key.
    if (data.health_deduction > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'settlement.paid.health_deduction',
          desc('Deducción Salud (EPS)'),
          0,
          data.health_deduction,
          data.store_id,
        ),
      );
    }
    if (data.pension_deduction > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'settlement.paid.pension_deduction',
          desc('Deducción Pensión (AFP)'),
          0,
          data.pension_deduction,
          data.store_id,
        ),
      );
    }
    if (data.net_settlement > 0) {
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'settlement.paid.bank',
          desc('Pago Liquidación'),
          0,
          data.net_settlement,
          data.store_id,
        ),
      );
    }

    // QUI-1451 — se paga en el libro donde se causó.
    const accounting_entity_id = await postedOriginEntityId(
      this.prisma.withoutScope(),
      data.organization_id,
      [{ source_type: 'settlement.approved', ids: [data.settlement_id] }],
    );
    return this.createEntryInOrder({
      source_type: 'settlement.paid',
      source_id: data.settlement_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      entry_date: await this.instantEntryDate(data.paid_at, data.store_id),
      description: `Liquidación pagada ${data.settlement_number} - ${data.employee_name}`,
      lines,
      user_id: data.user_id,
    });
  }

  // ===== CASH REGISTER =====

  /**
   * cash_register.opened: DR Caja → CR Banco/Fondo Base
   * Opening a cash register session with initial cash.
   */
  async onCashRegisterOpened(data: {
    session_id: number;
    organization_id: number;
    store_id: number;
    opening_amount: number;
    user_id: number;
  }) {
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'cash_register.opened.cash',
        'Caja (apertura)',
        data.opening_amount,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'cash_register.opened.cash_base',
        'Fondo base (apertura)',
        0,
        data.opening_amount,
        data.store_id,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'cash_register_opened',
      source_id: data.session_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Apertura caja registradora - Sesión #${data.session_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * cash_register.closed: DR Banco → CR Caja + Sobrante/Faltante
   * Closing a cash register session, recording any surplus or shortage.
   */
  async onCashRegisterClosed(data: {
    session_id: number;
    organization_id: number;
    store_id: number;
    expected_amount: number;
    actual_amount: number;
    difference: number;
    user_id: number;
  }) {
    const lines: any[] = [];

    // DR Banco (consignación del cierre)
    lines.push(
      await this.resolveAccountLine(
        data.organization_id,
        'cash_register.closed.bank',
        'Banco (cierre caja)',
        data.actual_amount,
        0,
        data.store_id,
      ),
    );

    // CR Caja (sale dinero de caja)
    lines.push(
      await this.resolveAccountLine(
        data.organization_id,
        'cash_register.closed.cash',
        'Caja (cierre)',
        0,
        data.expected_amount,
        data.store_id,
      ),
    );

    // Difference handling: positive = surplus (sobrante), negative = shortage (faltante)
    if (data.difference > 0.01) {
      // Surplus: CR Otros Ingresos
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'cash_register.closed.surplus',
          'Sobrante de caja',
          0,
          data.difference,
          data.store_id,
        ),
      );
    } else if (data.difference < -0.01) {
      // Shortage: DR Faltantes
      lines.push(
        await this.resolveAccountLine(
          data.organization_id,
          'cash_register.closed.shortage',
          'Faltante de caja',
          Math.abs(data.difference),
          0,
          data.store_id,
        ),
      );
    }

    return this.createAutoEntry({
      source_type: 'cash_register_closed',
      source_id: data.session_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Cierre caja registradora - Sesión #${data.session_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * cash_register.movement: Manual cash in/out
   * cash_in: DR Caja → CR Otro (fuente)
   * cash_out: DR Otro (destino) → CR Caja
   */
  async onCashRegisterMovement(data: {
    movement_id: number;
    organization_id: number;
    store_id: number;
    type: 'cash_in' | 'cash_out';
    amount: number;
    reference?: string;
    user_id: number;
  }) {
    const is_cash_in = data.type === 'cash_in';
    const desc = is_cash_in ? 'Ingreso manual a caja' : 'Retiro manual de caja';

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'cash_register.movement.cash',
        `Caja (${desc.toLowerCase()})`,
        is_cash_in ? data.amount : 0,
        is_cash_in ? 0 : data.amount,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'cash_register.movement.other',
        `${desc}${data.reference ? ` - ${data.reference}` : ''}`,
        is_cash_in ? 0 : data.amount,
        is_cash_in ? data.amount : 0,
        data.store_id,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'cash_register_movement',
      source_id: data.movement_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `${desc} #${data.movement_id}${data.reference ? ` - ${data.reference}` : ''}`,
      lines,
      user_id: data.user_id,
    });
  }

  // ===== ACCOUNTS RECEIVABLE =====

  /**
   * ar.written_off: DR Deudas Incobrables → CR Cuentas por Cobrar
   * Write-off of uncollectable accounts receivable.
   */
  async onArWrittenOff(data: {
    ar_id: number;
    organization_id: number;
    store_id: number;
    amount: number;
    document_number?: string;
    user_id: number;
    /** Snapshot del cliente cuya cartera se castiga. */
    customer?: { id: number; name?: string; tax_id?: string };
  }) {
    const customer_third_party: AutoEntryThirdParty | undefined = data.customer
      ? {
          id: data.customer.id,
          type: 'customer',
          name: data.customer.name,
          tax_id: data.customer.tax_id,
        }
      : undefined;

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'ar.write_off.bad_debt',
        'Deudas Incobrables',
        data.amount,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'ar.write_off.accounts_receivable',
        'Cuentas por Cobrar (castigo)',
        0,
        data.amount,
        data.store_id,
        customer_third_party,
      ),
    ]);

    const accounting_entity_id = await this.receivableEntityId(data);
    return this.createAutoEntry({
      source_type: 'ar_write_off',
      source_id: data.ar_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Castigo CxC${data.document_number ? ` - Doc ${data.document_number}` : ''} #${data.ar_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /** QUI-1451 — entidad donde quedó la cartera; `undefined`: la vigente. */
  private async receivableEntityId(data: {
    ar_id: number;
    organization_id: number;
    store_id: number;
  }): Promise<number | undefined> {
    const receivable = await this.prisma
      .withoutScope()
      .accounts_receivable.findFirst({
        where: { id: data.ar_id, organization_id: data.organization_id },
        select: { source_type: true, source_id: true },
      });
    if (!receivable) return undefined;
    const origin = await this.resolveArPaymentOrigin({
      ar_id: data.ar_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...receivable,
    });
    return origin.receivable_entity_id;
  }

  // ===== ACCOUNTS RECEIVABLE PAYMENTS (u3-21 · Q23 = B) =====

  /**
   * Orígenes de CxC cuyo débito a la cartera siempre está en contabilidad: la
   * CxC de apertura importada trae su asiento de apertura (o el balance
   * inicial de D17 ya incluye la cartera).
   */
  private static readonly AR_PAYMENT_ALWAYS_POSTED_ORIGINS: ReadonlySet<string> =
    new Set(['import_opening_receivable']);

  /** Orígenes que son una venta: asientan si la venta ya está reconocida. */
  private static readonly AR_PAYMENT_SALE_ORIGINS: ReadonlySet<string> = new Set([
    'credit_sale',
    'order',
  ]);

  /**
   * ar.payment_registered: DR Caja/Banco → CR Cuentas por Cobrar.
   *
   * Abono registrado en Cartera (`ar_payments` sin `payment_id`). El abono con
   * `payment_id` ya lo contabilizó su carril (`payment.received`,
   * `installment_payment.received` o `credit_sale.initial_payment_received`)
   * y nunca llega aquí: el servicio de cartera solo emite el evento sin
   * `payment_id`.
   *
   * Misma cuenta de cartera que el abono POS de cuota
   * (`onInstallmentPaymentReceived`): las llaves son distintas, pero
   * `installment_payment.received.accounts_receivable` es miembro del grupo
   * de saldo cuya canónica es `payment.received.accounts_receivable`
   * (`MAPPING_BALANCE_GROUPS`), así que ambas resuelven la misma cuenta y la
   * anulación de la venta a crédito revierte igual un abono manual y uno POS.
   * Diferencias deliberadas: el abono de Cartera lleva el cliente como tercero
   * en la línea de CxC (el POS no) y debita la caja/banco genérica del medio
   * (`resolveCashBankKey`), no un `bank_account_id` concreto. La cartera se
   * resuelve en el motor (`resolveAccountLine` → `resolveForPosting`); una
   * llave sin cuenta o una cuenta que no valida va a la transitoria «Partidas
   * por clasificar» con aviso (`postAutoEntry`), nunca a otra cuenta.
   *
   * Plan sin contabilidad automática (QUI-1092): ni asiento ni fila, como el
   * resto del motor (la compuerta corre antes de comprobar el origen para no
   * llenar el informe con avisos que no aplican a ese plan).
   *
   * Solo se asienta si el origen de la CxC tiene su débito en contabilidad;
   * si no, queda una fila `SKIPPED_ORIGIN_UNPOSTED` en el informe de asientos
   * no generados (con el evento como payload: «Reintentar» vuelve a comprobar
   * el origen y genera el asiento solo si ya está contabilizado) y el abono
   * sigue registrado. También queda esa fila si el abono llega antes de que se
   * contabilice su venta: no se re-encola solo, se resuelve con «Reintentar».
   * Idempotente por
   * `('ar_payment', ar_payments.id)` (chequeo de `postAutoEntry` + índice
   * `accounting_entries_source_entity_uq`). La fecha del asiento es la del
   * abono en la zona horaria de la tienda.
   */
  async onArPaymentRegistered(data: {
    ar_id: number;
    ar_payment_id: number;
    organization_id: number;
    store_id: number;
    customer_id: number;
    /** Snapshot del deudor: nombre y NIT del tercero en la línea de CxC. */
    customer?: { id: number; name?: string; tax_id?: string } | null;
    amount: number;
    payment_method?: string | null;
    payment_date?: Date | string | null;
    /** Origen de la CxC (`accounts_receivable.source_type`). */
    source_type: string;
    source_id?: number | null;
    document_number?: string | null;
    user_id?: number;
  }) {
    if (
      !(await this.autoAccountingAllowed({
        source_type: 'ar_payment',
        source_id: data.ar_payment_id,
        organization_id: data.organization_id,
        store_id: data.store_id,
        description: '',
        lines: [],
      }))
    ) {
      this.logger.log(
        `Auto-entry SKIPPED (plan auto_accounting off) for ar_payment#${data.ar_payment_id} ` +
          `org=${data.organization_id} store=${data.store_id}`,
      );
      return null;
    }

    const amount = Number(data.amount);
    if (!(amount > 0)) {
      await this.entry_failure_service.recordSkip({
        organization_id: data.organization_id,
        store_id: data.store_id,
        source_type: 'ar_payment',
        source_id: data.ar_payment_id,
        cause: 'SKIPPED_ZERO_AMOUNT',
        detail: `El abono #${data.ar_payment_id} de la CxC #${data.ar_id} no tiene monto positivo (${data.amount}).`,
        event_payload: { [AutoEntryService.AR_PAYMENT_REPLAY_KEY]: data },
      });
      return null;
    }

    let origin: Awaited<ReturnType<AutoEntryService['resolveArPaymentOrigin']>>;
    try {
      origin = await this.resolveArPaymentOrigin(data);
    } catch (error) {
      // Una lectura caída no deja el abono sin asiento y sin rastro: queda la
      // fila en el informe (el log del contenedor no sobrevive al despliegue).
      origin = {
        posted: false,
        detail:
          `No se pudo comprobar el origen de la CxC #${data.ar_id} (${data.source_type}` +
          `${data.source_id ? ` #${data.source_id}` : ''}): ${(error as Error)?.message ?? error}. ` +
          `El abono quedó registrado en Cartera sin asiento; cuando el origen esté disponible, ` +
          `pulsa «Reintentar» en esta fila para generar el asiento del abono.`,
      };
    }

    // Sin origen contabilizado se guarda el EVENTO del abono (no un asiento
    // armado): «Reintentar» en la bandeja (procesador de reintentos →
    // `replayArPaymentRegistered`) vuelve a pasar por aquí, así que comprueba
    // otra vez el origen, resuelve las cuentas vigentes y deja los avisos de
    // medio con el asiento. Si el origen sigue sin contabilizar, la misma fila
    // se actualiza y no hay asiento.
    if (!origin.posted) {
      await this.entry_failure_service.recordSkip({
        organization_id: data.organization_id,
        store_id: data.store_id,
        source_type: 'ar_payment',
        source_id: data.ar_payment_id,
        cause: 'SKIPPED_ORIGIN_UNPOSTED',
        detail: origin.detail,
        event_payload: {
          [AutoEntryService.AR_PAYMENT_REPLAY_KEY]: { ...data, amount },
        },
      });
      return null;
    }

    return this.createAutoEntry({
      ...(await this.buildArPaymentEntry(data, amount)),
      ...(origin.receivable_entity_id != null && {
        accounting_entity_id: origin.receivable_entity_id,
      }),
    });
  }

  /** Llave del payload de una fila SKIPPED_ORIGIN_UNPOSTED reproducible. */
  static readonly AR_PAYMENT_REPLAY_KEY = 'ar_payment_event';

  /**
   * Evento de abono guardado en una fila de la bandeja, o `null` si la fila no
   * es una omisión reproducible de `ar.payment_registered` (por ejemplo, la
   * falla de periodo cerrado, cuyo payload es el asiento ya armado).
   */
  static arPaymentReplayEvent(
    payload: unknown,
  ): Parameters<AutoEntryService['onArPaymentRegistered']>[0] | null {
    if (!payload || typeof payload !== 'object') return null;
    const event = (payload as Record<string, unknown>)[
      AutoEntryService.AR_PAYMENT_REPLAY_KEY
    ];
    if (!event || typeof event !== 'object') return null;
    const candidate = event as Record<string, unknown>;
    if (
      typeof candidate.ar_payment_id !== 'number' ||
      typeof candidate.organization_id !== 'number' ||
      typeof candidate.store_id !== 'number'
    ) {
      return null;
    }
    return event as Parameters<AutoEntryService['onArPaymentRegistered']>[0];
  }

  /**
   * «Reintentar» de una fila SKIPPED_ORIGIN_UNPOSTED: vuelve a ejecutar el
   * carril completo del evento: flujo de cartera (`ar_ap`, que en el evento
   * original filtra el listener), compuerta del plan, origen, cuentas y avisos.
   * Devuelve el asiento, o `null` si el flujo está apagado o el origen sigue sin
   * contabilizar (la fila queda abierta). Un periodo cerrado lanza como en el
   * evento original.
   */
  async replayArPaymentRegistered(
    event: Parameters<AutoEntryService['onArPaymentRegistered']>[0],
  ) {
    const flow_enabled = await this.fiscal_gate.isSubflowEnabled(
      event.organization_id,
      event.store_id,
      'ar_ap',
    );
    if (!flow_enabled) return null;
    return this.onArPaymentRegistered(event);
  }

  /**
   * Asiento del abono de Cartera: DR caja/banco del medio
   * (`resolveCashBankKey`) / CR cartera (`payment.received.accounts_receivable`)
   * con el cliente como tercero. Toda línea sin cuenta va a la transitoria
   * «Partidas por clasificar» con aviso (`postAutoEntry`), nunca a otra cuenta.
   *
   * Medio `wallet` / «saldo a favor»: `resolveCashBankKey` lo manda a
   * anticipos, pero un abono de Cartera no descuenta la billetera (debitar
   * anticipos bajaría el pasivo sin que el saldo a favor baje) y tampoco se
   * sabe si entró dinero. Va a la transitoria con aviso para que el contador
   * lo clasifique (contrato §3), no a otra cuenta real.
   *
   * Sin medio (solo flujos publicados antes de exigirlo): sigue en Caja, con aviso
   * en la bandeja. `resolveCashBankKey` solo avisa de un medio no reconocido.
   *
   * Solo se arma cuando el asiento se va a crear: los avisos del medio
   * acompañan siempre al asiento.
   */
  private async buildArPaymentEntry(
    data: {
      ar_id: number;
      ar_payment_id: number;
      organization_id: number;
      store_id: number;
      customer_id: number;
      customer?: { id: number; name?: string; tax_id?: string } | null;
      payment_method?: string | null;
      payment_date?: Date | string | null;
      document_number?: string | null;
      user_id?: number;
    },
    amount: number,
  ): Promise<AutoEntryEventData> {
    const doc_ref = data.document_number ? ` - Doc ${data.document_number}` : '';
    const payment_method = data.payment_method?.trim() || undefined;
    const is_customer_balance =
      this.normalizePaymentMethodCode(payment_method) === 'wallet';
    const cash_bank_key = this.resolveCashBankKey(payment_method, {
      organization_id: data.organization_id,
      store_id: data.store_id,
      source_type: 'ar_payment',
      source_id: data.ar_payment_id,
    });
    if (!payment_method) {
      void Promise.resolve(
        this.entry_failure_service.recordSkip({
          organization_id: data.organization_id,
          store_id: data.store_id,
          source_type: fitNoticeType('ar_payment', '.payment_method'),
          source_id: data.ar_payment_id,
          cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
          detail:
            `el abono #${data.ar_payment_id} de la CxC #${data.ar_id} se registró sin medio de ` +
            `pago; el dinero se asentó en Caja (${cash_bank_key}). Si entró a un banco, ` +
            `reclasifica el asiento.`,
        }),
      ).catch(() => undefined);
    }
    // El motor nunca busca al tercero: escribe nombre y NIT del snapshot del
    // evento (sin ellos la línea sale «-» y el auxiliar por tercero no lo agrupa).
    const customer_third_party: AutoEntryThirdParty = {
      id: data.customer_id,
      type: 'customer',
      ...(data.customer?.name?.trim() ? { name: data.customer.name.trim() } : {}),
      ...(data.customer?.tax_id?.trim() ? { tax_id: data.customer.tax_id.trim() } : {}),
    };

    const cash_desc = `Pago de cartera (CxC)${doc_ref}`;
    const ar_key = 'payment.received.accounts_receivable';
    const ar_desc = `Recaudo CxC${doc_ref} #${data.ar_id}`;
    const [cash_line, ar_line] = await Promise.all([
      is_customer_balance
        ? Promise.resolve(null)
        : this.resolveAccountLine(
            data.organization_id,
            cash_bank_key,
            cash_desc,
            amount,
            0,
            data.store_id,
          ),
      this.resolveAccountLine(
        data.organization_id,
        ar_key,
        ar_desc,
        0,
        amount,
        data.store_id,
        customer_third_party,
      ),
    ]);
    const lines: AutoEntryLine[] = [
      cash_line ??
        this.unresolvedLine(
          cash_bank_key,
          cash_desc,
          amount,
          0,
          is_customer_balance
            ? `el abono llegó con el medio «${payment_method}» (saldo a favor), pero registrar ` +
                `un abono en Cartera no descuenta la billetera del cliente. Si pagó con su saldo ` +
                `a favor, descuéntalo de la billetera y reclasifica esta partida a anticipos; si ` +
                `entró dinero, reclasifícala a la caja o el banco donde entró`
            : `el medio de pago del abono no tiene una cuenta de caja o banco definida en los mapeos`,
        ),
      ar_line
        ? ar_line
        : {
            ...this.unresolvedLine(
              ar_key,
              ar_desc,
              0,
              amount,
              `la cartera (CxC) no tiene una cuenta definida en los mapeos`,
            ),
            third_party: customer_third_party,
          },
    ];

    const payment_instant = data.payment_date ? new Date(data.payment_date) : null;
    const entry_date =
      payment_instant && !Number.isNaN(payment_instant.getTime())
        ? await this.resolveEntryDate(data.store_id, payment_instant)
        : undefined;

    return {
      source_type: 'ar_payment',
      source_id: data.ar_payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(entry_date ? { entry_date } : {}),
      description: `Pago de cartera (CxC)${doc_ref} #${data.ar_id}`,
      lines,
      user_id: data.user_id,
    };
  }

  /**
   * ¿El débito a la cartera de esta CxC está en contabilidad? Lecturas sin
   * scope con `organization_id` y `store_id` explícitos (el evento corre fuera
   * de la petición). Venta (`credit_sale`/`order`): mismo criterio que la
   * rama «con factura» de `payment.received` (`resolvePaymentInvoiceBranch`),
   * más la venta de folio hotelero (`lodging.folio_sale`).
   *
   * Desvío deliberado frente a §6.8 regla 2: `dispatch_route` cae en «otro
   * origen» (sin asiento, fila SKIPPED_ORIGIN_UNPOSTED). Hoy ningún código
   * crea CxC con ese origen (la liquidación de ruta no genera
   * `accounts_receivable` ni `credit_sale.created`: `cash-settlement.service.ts`,
   * `route-flow.service.ts`) y una CxC de ruta no apunta a una venta única
   * cuyo asiento se pueda comprobar; fallar cerrado y visible es lo seguro.
   */
  private async resolveArPaymentOrigin(data: {
    ar_id: number;
    organization_id: number;
    store_id: number;
    source_type: string;
    source_id?: number | null;
  }): Promise<{
    posted: boolean;
    detail: string;
    /** Entidad donde está esa cartera; sin ella, la vigente (QUI-1451). */
    receivable_entity_id?: number;
  }> {
    if (AutoEntryService.AR_PAYMENT_ALWAYS_POSTED_ORIGINS.has(data.source_type)) {
      return { posted: true, detail: '' };
    }
    if (AutoEntryService.AR_PAYMENT_SALE_ORIGINS.has(data.source_type) && data.source_id) {
      const db = this.prisma.withoutScope();
      const branch = await resolvePaymentInvoiceBranch(
        {
          invoices: {
            findFirst: (args: { where: Record<string, unknown>; select?: unknown }) =>
              db.invoices.findFirst({
                ...args,
                where: {
                  ...args.where,
                  organization_id: data.organization_id,
                  store_id: data.store_id,
                },
              } as Prisma.invoicesFindFirstArgs),
          },
          withoutScope: () => db,
        },
        { order_id: data.source_id, organization_id: data.organization_id },
      );
      if (branch.has_invoice) {
        return {
          posted: true,
          detail: '',
          receivable_entity_id: branch.receivable_entity_id,
        };
      }
      // Folio hotelero cerrado a crédito sin factura: su CxC también es
      // `credit_sale` sobre la orden, pero el débito a la cartera lo puso el
      // check-out con `lodging.folio_sale` (`onLodgingFolioSale`).
      const folio_sale = await db.accounting_entries.findFirst({
        where: {
          organization_id: data.organization_id,
          store_id: data.store_id,
          source_type: 'lodging.folio_sale',
          source_id: data.source_id,
          status: 'posted',
        },
        select: { id: true, accounting_entity_id: true },
      });
      if (folio_sale) {
        return {
          posted: true,
          detail: '',
          receivable_entity_id: folio_sale.accounting_entity_id ?? undefined,
        };
      }
      return {
        posted: false,
        detail:
          `La CxC #${data.ar_id} nace de la venta #${data.source_id}, que no tiene asiento de venta ` +
          `a crédito (credit_sale.created) contabilizado ni factura vigente: asentar el abono ` +
          `acreditaría una cartera que contabilidad nunca debitó. El abono quedó registrado en ` +
          `Cartera sin asiento; contabiliza primero la venta y luego pulsa «Reintentar» en esta fila ` +
          `para generar el asiento del abono.`,
      };
    }
    return {
      posted: false,
      detail:
        `La CxC #${data.ar_id} tiene origen «${data.source_type}», cuyo débito a la cartera no se ` +
        `puede comprobar en contabilidad. El abono quedó registrado en Cartera sin asiento; ` +
        `si su débito a la cartera ya está en contabilidad, registra el recaudo con un asiento ` +
        `manual (DR caja o banco / CR cartera con el cliente como tercero).`,
    };
  }

  // ===== ACCOUNTS PAYABLE =====

  /**
   * ap.payment_registered: DR Cuentas por Pagar → CR Caja/Banco
   * Payment of an accounts payable record.
   */
  async onApPaymentRegistered(data: {
    ap_id: number;
    ap_payment_id: number;
    organization_id: number;
    store_id: number;
    amount: number;
    payment_method?: string;
    document_number?: string;
    user_id: number;
    /** Snapshot del proveedor cuya cuenta por pagar se cancela. */
    supplier?: { id: number; name?: string; tax_id?: string };
    /** R9 · DT-76 — retención tardía descontada del pago (CR 2365xx). */
    withholding_breakdown?: WithholdingLine[];
  }) {
    // r14 H1: an autorretención (`self`) never moves this document's counterparty balance.
    data = {
      ...data,
      withholding_breakdown: splitWithholdingByRole(data.withholding_breakdown).others,
    };
    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;

    const withheld =
      Math.round(
        (data.withholding_breakdown ?? []).reduce(
          (sum, line) => sum + Number(line.amount || 0),
          0,
        ) * 100,
      ) / 100;
    const cash_amount = Math.round((data.amount - withheld) * 100) / 100;

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'ap.payment.accounts_payable',
        'Cuentas por Pagar (pago)',
        data.amount,
        0,
        data.store_id,
        supplier_third_party,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'ap.payment.cash_bank',
        'Banco (pago CxP)',
        0,
        cash_amount,
        data.store_id,
      ),
    ]);
    if (withheld > 0) {
      lines.push(
        ...(await this.resolveWithholdingLines({
          organization_id: data.organization_id,
          store_id: data.store_id,
          breakdown: data.withholding_breakdown,
          side: 'credit',
          source_id: data.ap_payment_id ?? data.ap_id,
        })),
      );
    }

    const accounting_entity_id = await this.payableBook(
      data,
      'ap_payment',
      data.ap_payment_id ?? data.ap_id,
      supplier_third_party,
    );
    return this.createAutoEntry({
      source_type: 'ap_payment',
      source_id: data.ap_payment_id ?? data.ap_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Pago CxP${data.document_number ? ` - Doc ${data.document_number}` : ''} #${data.ap_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * ap.written_off: DR Cuentas por Pagar → CR Otros Ingresos
   * Write-off of an accounts payable (supplier forgave the debt).
   */
  /**
   * withholding.late_absorbed (R9 · DT-76): el contador decide que la empresa
   * asume la retención de una compra ya pagada → DR gasto (5315) / CR pasivo
   * de retención por tipo (2365xx/2367xx/2368xx). El proveedor no se toca.
   * Idempotente por `late_withholdings.id`.
   */
  async onLateWithholdingAbsorbed(data: {
    late_withholding_id: number;
    purchase_order_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    amount: number;
    withholding_breakdown: WithholdingLine[];
    user_id?: number;
    supplier?: { id: number; name?: string; tax_id?: string };
  }) {
    // r14 H1: an autorretención (`self`) never moves this document's counterparty balance.
    data = {
      ...data,
      withholding_breakdown: splitWithholdingByRole(data.withholding_breakdown).others,
    };
    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;

    const lines: (AutoEntryLine | null)[] = [
      await this.resolveAccountLine(
        data.organization_id,
        'withholding.late_absorbed.expense',
        `Retención asumida — OC #${data.purchase_order_id}`,
        data.amount,
        0,
        data.store_id,
        supplier_third_party,
      ),
      ...(await this.resolveWithholdingLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        breakdown: data.withholding_breakdown,
        side: 'credit',
        source_id: data.late_withholding_id,
      })),
    ];

    return this.createAutoEntry({
      source_type: 'withholding.late_absorbed',
      source_id: data.late_withholding_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: data.accounting_entity_id,
      description: `Retención tardía asumida — orden de compra #${data.purchase_order_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  async onApWrittenOff(data: {
    ap_id: number;
    organization_id: number;
    store_id: number;
    amount: number;
    document_number?: string;
    user_id: number;
    /** Snapshot del proveedor cuya cuenta por pagar se castiga. */
    supplier?: { id: number; name?: string; tax_id?: string };
  }) {
    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : undefined;

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'ap.write_off.accounts_payable',
        'Cuentas por Pagar (castigo)',
        data.amount,
        0,
        data.store_id,
        supplier_third_party,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'ap.write_off.other_income',
        'Otros Ingresos (castigo CxP)',
        0,
        data.amount,
        data.store_id,
      ),
    ]);

    const accounting_entity_id = await this.payableBook(
      data,
      'ap_write_off',
      data.ap_id,
      supplier_third_party,
    );
    return this.createAutoEntry({
      source_type: 'ap_write_off',
      source_id: data.ap_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      description: `Castigo CxP${data.document_number ? ` - Doc ${data.document_number}` : ''} #${data.ap_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  // ===== COMMISSIONS =====

  /**
   * commission.calculated: DR Gasto por Comisiones → CR Comisiones por Pagar
   * When a commission is calculated for a salesperson.
   */
  async onCommissionCalculated(data: {
    payment_id: number;
    organization_id: number;
    store_id: number;
    commission_amount: number;
    rule_id: number;
    user_id?: number;
  }) {
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'commission.calculated.expense',
        'Gasto por Comisiones',
        data.commission_amount,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'commission.calculated.payable',
        'Comisiones por Pagar',
        0,
        data.commission_amount,
        data.store_id,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'commission',
      source_id: data.payment_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Comisión calculada - Pago #${data.payment_id} (Regla #${data.rule_id})`,
      lines,
      user_id: data.user_id,
    });
  }

  // ===== WALLET =====

  /**
   * Cuenta que recibe el dinero de una recarga. La que la tienda eligió para las
   * recargas manda siempre. Con la de fábrica (Caja), lo que no entró en
   * efectivo va a la cuenta de su medio. Sin medio: la de recargas.
   *
   * `returned`: el saldo que deja una cancelación no es una recarga. Vuelve a la
   * cuenta de su pago, aunque la tienda haya elegido otra para las recargas.
   */
  private async walletTopUpCashKey(data: {
    wallet_transaction_id: number;
    organization_id: number;
    store_id: number;
    payment_method?: string;
    returned?: boolean;
  }): Promise<string> {
    const topup_key = 'wallet.topup.cash_bank';
    const method = data.payment_method?.trim();
    const notice = {
      organization_id: data.organization_id,
      store_id: data.store_id,
      source_type: 'wallet_transaction.credited',
      source_id: data.wallet_transaction_id,
    };
    if (data.returned) return this.resolveCashBankKey(method, notice);
    const canonical = this.normalizePaymentMethodCode(method);
    if (!method || canonical === 'cash' || canonical === 'wallet') {
      return topup_key;
    }
    const configured = await this.account_mapping_service.configuredMapping(
      data.organization_id,
      topup_key,
      data.store_id,
    );
    if (configured?.origin === 'user') return topup_key;
    return this.resolveCashBankKey(method, notice);
  }

  /**
   * QUI-1499 — un asiento por movimiento: `source_id` es `wallet_transactions.id`.
   * Hasta entonces era `wallets.id` con origen `wallet.credited` / `wallet.debited`,
   * y solo entraba el primero de cada cliente. El origen es otro para que el número
   * de un movimiento nunca se confunda con el de una billetera ya contabilizada.
   */
  async onWalletCredited(data: {
    wallet_id: number;
    wallet_transaction_id: number;
    organization_id: number;
    store_id: number;
    amount: number;
    reference_type: string;
    payment_method?: string;
    /** Saldo que dejó una cancelación: un débito por cada medio. Suma `amount`. */
    payment_parts?: WalletCreditPart[];
    user_id?: number;
  }) {
    const returned = !!data.payment_parts?.length;
    const parts: WalletCreditPart[] = returned
      ? data.payment_parts!
      : [{ payment_method: data.payment_method, amount: data.amount }];
    const lines = await Promise.all([
      ...parts.map(async ({ payment_method, amount }) =>
        this.resolveAccountLine(
          data.organization_id,
          await this.walletTopUpCashKey({ ...data, payment_method, returned }),
          returned ? 'Caja/Banco (saldo a favor por cancelación)' : 'Caja/Banco (recarga wallet)',
          amount,
          0,
          data.store_id,
        ),
      ),
      this.resolveAccountLine(
        data.organization_id,
        'wallet.topup.customer_advance',
        'Anticipos de Clientes (wallet)',
        0,
        data.amount,
        data.store_id,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'wallet_transaction.credited',
      source_id: data.wallet_transaction_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: returned
        ? `Saldo a favor por cancelación - billetera #${data.wallet_id}`
        : `Recarga wallet #${data.wallet_id} - ${data.reference_type}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * QUI-1492 — premio de la tarjeta de sellos en saldo a favor: un gasto contra lo que
   * se le debe al cliente. No entró dinero: Caja y Bancos no se tocan.
   */
  async onLoyaltyCreditGranted(data: LoyaltyCreditEntryData) {
    const lines = await Promise.all([
      this.loyaltyExpenseLine(data, 'debit', data.amount),
      this.loyaltyAdvanceLine(data, 'credit', data.amount),
    ]);
    return this.createAutoEntry({
      source_type: 'loyalty.credit_granted',
      source_id: data.reward_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      entry_date: await this.instantEntryDate(data.occurred_at, data.store_id),
      description: `Premio en saldo a favor #${data.reward_id}`,
      lines,
    });
  }

  /**
   * QUI-1492 — se devolvió la compra y el premio salió de la billetera: el asiento
   * inverso, en el mismo libro y con las mismas cuentas. Sin el del premio (la tienda no
   * lleva este flujo, o su contador lo anuló) no hay nada que deshacer.
   */
  async onLoyaltyCreditReverted(data: LoyaltyCreditEntryData) {
    const granted = { source_type: 'loyalty.credit_granted', source_id: data.reward_id };
    const accounting_entity_id = await postedOriginEntityId(
      this.prisma.withoutScope(),
      data.organization_id,
      [{ source_type: granted.source_type, ids: [data.reward_id] }],
    );
    if (
      accounting_entity_id == null &&
      (await this.pendingEntries(data.organization_id, granted)).length === 0
    ) {
      this.logger.warn(`Loyalty reward #${data.reward_id}: nothing to reverse, it was never posted`);
      return null;
    }
    const [advance, expense] = await Promise.all([
      this.postedLedger(data.organization_id, granted, 'credit'),
      this.postedLedger(data.organization_id, granted, 'debit'),
    ]);
    const description = 'Retiro del premio en saldo a favor';
    const lines = [
      ...(await this.reversalLines({
        ledger: advance,
        amount: data.amount,
        side: 'debit',
        description,
        fallback: (amount) => this.loyaltyAdvanceLine(data, 'debit', amount),
      })),
      ...(await this.reversalLines({
        ledger: expense,
        amount: data.amount,
        side: 'credit',
        description,
        fallback: (amount) => this.loyaltyExpenseLine(data, 'credit', amount),
      })),
    ];
    return this.createEntryInOrder({
      source_type: 'loyalty.credit_reverted',
      source_id: data.reward_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      entry_date: await this.instantEntryDate(data.occurred_at, data.store_id),
      description: `Retiro del premio en saldo a favor #${data.reward_id}`,
      lines,
    });
  }

  private loyaltyExpenseLine(data: LoyaltyCreditEntryData, side: 'debit' | 'credit', amount: number) {
    return this.resolveAccountLine(
      data.organization_id,
      'loyalty.credit_granted.expense',
      'Premio de la tarjeta de sellos',
      side === 'debit' ? amount : 0,
      side === 'credit' ? amount : 0,
      data.store_id,
    );
  }

  private loyaltyAdvanceLine(data: LoyaltyCreditEntryData, side: 'debit' | 'credit', amount: number) {
    return this.resolveAccountLine(
      data.organization_id,
      'wallet.topup.customer_advance',
      'Saldo a favor del cliente',
      side === 'debit' ? amount : 0,
      side === 'credit' ? amount : 0,
      data.store_id,
    );
  }

  async onWalletDebited(data: {
    wallet_id: number;
    /** El movimiento de este ajuste en `wallet_transactions`: identifica el asiento. */
    wallet_transaction_id: number;
    organization_id: number;
    store_id: number;
    amount: number;
    reference_type: string;
    order_id?: number;
    user_id?: number;
  }) {
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'wallet.debit.customer_advance',
        'Anticipos de Clientes (uso wallet)',
        data.amount,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'wallet.debit.revenue',
        'Ingresos (pago con wallet)',
        0,
        data.amount,
        data.store_id,
      ),
    ]);

    const entry = await this.createAutoEntry({
      source_type: 'wallet_transaction.debited',
      source_id: data.wallet_transaction_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Pago con wallet #${data.wallet_id}${data.order_id ? ` - Orden #${data.order_id}` : ''}`,
      lines,
      user_id: data.user_id,
      debited_wallet: {
        wallet_id: data.wallet_id,
        wallet_transaction_id: data.wallet_transaction_id,
        organization_id: data.organization_id,
        store_id: data.store_id,
        amount: Number(data.amount),
        user_id: data.user_id,
      },
    });
    await this.carryDebitedWallet(data, entry);
    return entry;
  }

  /** QUI-1451 — el saldo que quedó en el libro de antes sale de ese libro. */
  private async carryDebitedWallet(
    data: DebitedWallet,
    entry:
      | { accounting_entity_id?: number | null; created_at?: Date | null }
      | null
      | undefined,
  ): Promise<void> {
    if (!entry?.accounting_entity_id || !entry.created_at) return;
    const { organization_id, store_id, wallet_id, amount } = data;
    const spend = await walletSpendByBook(this.prisma.withoutScope(), {
      organization_id,
      store_id,
      usage: { wallet_id, amount, wallet_transaction_id: data.wallet_transaction_id },
    });
    // El asiento de un ajuste lleva el id de su movimiento, así que nace después
    // de él. Uno anterior no es de este ajuste: no hay nada que trasladar.
    if (!spend || entry.created_at < spend.spent_at) return;
    for (const part of spend.parts) {
      await this.carryAdvance({
        organization_id,
        store_id,
        from_entity_id: part.entity_id,
        to_entity_id: entry.accounting_entity_id,
        amount: part.amount,
        source: 'wallet',
        source_id: spend.wallet_transaction_id,
        reference: `billetera #${wallet_id}`,
        user_id: data.user_id,
      });
    }
  }

  // ===== STOCK TRANSFERS =====

  /**
   * stock_transfer.completed: DR Inventario Destino → CR Inventario Origen
   * Inter-location stock transfer at cost.
   */
  async onStockTransferCompleted(data: {
    transfer_id: number;
    transfer_number: string;
    organization_id: number;
    store_id?: number;
    from_store_id?: number;
    to_store_id?: number;
    from_location_id: number;
    to_location_id: number;
    total_cost: number;
    user_id?: number;
  }) {
    if (await this.isIntercompanyStockTransfer(data)) {
      return this.onIntercompanyStockTransferCompleted(data);
    }
    if (data.total_cost <= 0) return; // Skip zero-cost transfers

    const fiscalScope = await this.fiscal_scope_service.getFiscalScope(
      data.organization_id,
    );
    this.logger.debug(
      `Stock transfer #${data.transfer_id} is not intercompany (fiscal_scope=${fiscalScope}, from_store=${data.from_store_id ?? 'n/a'}, to_store=${data.to_store_id ?? 'n/a'})`,
    );

    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'stock_transfer.completed.inventory_destination',
        `Inventario destino (transferencia ${data.transfer_number})`,
        data.total_cost,
        0,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'stock_transfer.completed.inventory_origin',
        `Inventario origen (transferencia ${data.transfer_number})`,
        0,
        data.total_cost,
        data.store_id,
      ),
    ]);

    // F9-R5 (plan r6): a transfer between two stores of the same entity is a
    // document of several stores, so its header carries no store and it reads
    // as «Sin establecimiento (organización)» («Traslados internos»), never as
    // the store that happened to send the event.
    const between_stores =
      data.from_store_id != null &&
      data.to_store_id != null &&
      data.from_store_id !== data.to_store_id;

    // F9-R5 (P2-3): each line carries its store, so each store's reports
    // move its own inventory: destination line → to_store, origin line →
    // from_store.
    const [destination, origin] = lines;
    const store_lines = between_stores
      ? [
          destination && { ...destination, store_id: data.to_store_id },
          origin && { ...origin, store_id: data.from_store_id },
        ]
      : lines;

    return this.createAutoEntry({
      source_type: 'stock_transfer',
      source_id: data.transfer_id,
      organization_id: data.organization_id,
      store_id: between_stores ? undefined : data.store_id,
      description: `Transferencia de inventario ${data.transfer_number}`,
      lines: store_lines,
      user_id: data.user_id,
    });
  }

  /**
   * QUI-1452 — lo perdido de un traslado es gasto de la tienda que lo asume; si
   * después aparece, el gasto se corrige y la mercancía entra al destino.
   *
   *   Pérdida:     DR Pérdida de inventario  → CR Inventario (origen)
   *   Recuperada:  DR Inventario (destino)   → CR Pérdida de inventario
   *
   * Con contabilidades separadas, cuando la mercancía es de una tienda y el
   * gasto de la otra, son dos asientos unidos por la cuenta entre tiendas.
   * Idempotente por `event_id`: el mismo registro no se contabiliza dos veces.
   * Sin costo no hay asiento, pero queda el pendiente para revisarlo. También
   * queda si algo falla antes de guardar el asiento: el reintento lo arma entero.
   */
  async onStockTransferLossBooked(data: TransferLossBooking) {
    try {
      return await this.bookTransferLoss(data, (event_data) =>
        this.createAutoEntry(event_data),
      );
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (
        !this.errors_in_tray.has(error) &&
        (await this.transferLossNeedsEntry(data))
      ) {
        await this.entry_failure_service.recordFailure(
          this.transferLossEvent(
            data,
            data.loss_bearer === 'sender' ? data.from_store_id : data.to_store_id,
          ),
          error,
        );
        this.errors_in_tray.add(error);
      }
      throw error;
    }
  }

  /**
   * Falló antes de saber si la pérdida se registra: un pendiente que nunca tendrá
   * asiento (bodega central, contabilidad apagada) no se podría quitar de la
   * bandeja. Si tampoco se puede leer ahora, queda el pendiente.
   */
  private async transferLossNeedsEntry(data: TransferLossBooking): Promise<boolean> {
    const { organization_id, from_store_id, to_store_id } = data;
    try {
      if (
        from_store_id == null &&
        (await this.fiscal_scope_service.getFiscalScope(organization_id)) !== 'ORGANIZATION'
      ) {
        return false;
      }
      // Las mismas tiendas que mira el asiento: las dos solo cuando el gasto es
      // de una y la mercancía de la otra; si no, la que asume la pérdida. Si no se
      // sabe si llevan cuentas separadas, cuentan las dos.
      const sender_bears = data.loss_bearer === 'sender';
      const crosses = sender_bears !== (data.kind === 'lost');
      const stores =
        crosses &&
        (await this.isIntercompanyStockTransfer(data).catch(() => true))
          ? [from_store_id, to_store_id]
          : [sender_bears ? from_store_id : to_store_id];
      for (const store_id of stores) {
        if (await this.isTransferFlowOn(organization_id, store_id)) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  /** Lanza si el interruptor no se pudo leer: «no se sabe» no es «apagado». */
  private isTransferFlowOn(organization_id: number, store_id?: number) {
    return this.fiscal_gate.isSubflowEnabled(
      organization_id,
      store_id,
      'stock_transfers',
      undefined,
      'throw',
    );
  }

  /** Asiento de una pérdida o de lo que apareció, sin sus líneas. */
  private transferLossEvent(
    data: TransferLossBooking,
    store_id: number | undefined,
  ): AutoEntryEventData {
    const lost = data.kind === 'lost';
    return {
      source_type: lost ? 'stock_transfer.lost' : 'stock_transfer.recovered',
      source_id: data.event_id,
      organization_id: data.organization_id,
      store_id,
      description: lost
        ? `Pérdida en el traslado ${data.transfer_number}`
        : `Llegó lo que se había perdido en el traslado ${data.transfer_number}`,
      document_number: data.transfer_number,
      lines: [],
      user_id: data.user_id,
    };
  }

  private async bookTransferLoss(
    data: TransferLossBooking,
    /** El reintento ya tiene su fila en la bandeja: no registra otro fallo. */
    write: (event_data: AutoEntryEventData) => Promise<any>,
  ) {
    const amount = Math.round(data.amount * 100) / 100;
    const { organization_id, from_store_id, to_store_id, kind } = data;
    const lost = kind === 'lost';

    // La mercancía sale de la tienda que envía y, si aparece, entra a la que
    // recibe: solo hay cuenta entre tiendas cuando el gasto es de la otra.
    const crosses = data.loss_bearer === (lost ? 'receiver' : 'sender');
    if (crosses && (await this.isIntercompanyStockTransfer(data))) {
      return this.postIntercompanyPair({
        organization_id,
        source_id: data.event_id,
        document_number: data.transfer_number,
        user_id: data.user_id,
        amount,
        from_store_id: from_store_id as number,
        to_store_id: to_store_id as number,
        shipped_source: lost
          ? TRANSFER_LOSS_CHARGED_SOURCE
          : TRANSFER_RECOVERY_CHARGED_SOURCE,
        occurred_at: data.occurred_at,
      });
    }

    // Con contabilidad por tienda, lo que sale de una bodega central no está en
    // los libros de ninguna (su traslado tampoco se registra): la pérdida no se
    // registra, la asuma quien la asuma. Si no, la tienda descontaría un
    // inventario que nunca entró a sus libros. La pantalla lo avisa.
    const shared_books =
      (await this.fiscal_scope_service.getFiscalScope(organization_id)) ===
      'ORGANIZATION';
    if (from_store_id == null && !shared_books) {
      this.logger.debug(
        `Skipping transfer loss #${data.event_id}: it left a central warehouse and each store keeps its own books`,
      );
      return null;
    }

    // Una bodega central no es de ninguna tienda: lo que asume es gasto de la
    // organización, nunca de la tienda del otro lado.
    const bearer = data.loss_bearer === 'sender' ? from_store_id : to_store_id;
    if (!(await this.isTransferFlowOn(organization_id, bearer))) {
      this.logger.debug(
        `Skipping transfer loss #${data.event_id}: stock_transfers accounting flow disabled for store=${bearer ?? 'n/a'}`,
      );
      return null;
    }

    // Las líneas heredan la tienda de la cabecera: en los libros de la
    // organización, si la mercancía estaba en una bodega central, el asiento va
    // sin tienda y solo el gasto lleva la de quien lo asume.
    const holder = lost ? from_store_id : to_store_id;
    const header_store_id =
      holder == null && shared_books ? undefined : bearer;

    const event_data = this.transferLossEvent(data, header_store_id);
    // Queda en el pendiente: si el asiento falla ya con sus líneas, el reintento lo
    // deja en el día de la pérdida y no en el suyo.
    event_data.entry_date = await this.resolveEntryDate(bearer, data.occurred_at);

    const post = async () => {
      if (amount <= 0) {
        // Sin contabilidad automática en el plan tampoco hay nada pendiente.
        if (await this.autoAccountingAllowed(event_data)) {
          await this.skipTransferWithoutCost(event_data, data.transfer_number);
        }
        return null;
      }
      const [expense, inventory] = await Promise.all([
        this.resolveAccountLine(
          organization_id,
          'inventory.adjusted.shrinkage',
          lost
            ? `Pérdida en traslado ${data.transfer_number}`
            : `Pérdida que se corrige (traslado ${data.transfer_number})`,
          lost ? amount : 0,
          lost ? 0 : amount,
          bearer,
        ),
        this.resolveAccountLine(
          organization_id,
          lost
            ? 'stock_transfer.completed.inventory_origin'
            : 'stock_transfer.completed.inventory_destination',
          lost
            ? `Inventario perdido (traslado ${data.transfer_number})`
            : `Inventario recibido (traslado ${data.transfer_number})`,
          lost ? 0 : amount,
          lost ? amount : 0,
          bearer,
        ),
      ]);
      // El gasto es de quien lo asume; el inventario, de la bodega que lo tenía.
      const expense_line = expense && { ...expense, store_id: bearer };
      const inventory_line = inventory && {
        ...inventory,
        store_id: holder ?? header_store_id,
      };
      return write({
        ...event_data,
        lines: lost
          ? [expense_line, inventory_line]
          : [inventory_line, expense_line],
      });
    };
    // Quien decide puede estar en la otra tienda o en la organización: las
    // cuentas y el período se leen en la tienda que asume la pérdida.
    return RequestContextService.runIsolated(
      {
        is_super_admin: false,
        is_owner: false,
        store_id: bearer,
        organization_id,
        user_id: data.user_id,
        request_id: RequestContextService.getRequestId(),
      },
      post,
    );
  }

  /** Reintento de {@link isTransferLossToRebuild}: vuelve a leer el costo. */
  async retryTransferLoss(payload: AutoEntryEventData) {
    const { organization_id, source_id } = payload;
    const db = this.prisma.withoutScope();
    const event = await db.stock_transfer_events.findFirst({
      where: { id: source_id, stock_transfers: { organization_id } },
      include: {
        stock_transfers: {
          include: {
            from_location: { select: { store_id: true } },
            to_location: { select: { store_id: true } },
          },
        },
      },
    });
    if (!event) throw new Error(`Transfer event #${source_id} not found`);
    const transfer = event.stock_transfers;
    return this.bookTransferLoss(
      {
        event_id: event.id,
        kind: event.event_type === 'recovered' ? 'recovered' : 'lost',
        loss_bearer: event.loss_bearer ?? 'sender',
        amount: await this.transferLossCost(db, transfer, event),
        transfer_id: transfer.id,
        transfer_number: transfer.transfer_number,
        organization_id,
        from_store_id: transfer.from_location?.store_id ?? undefined,
        to_store_id: transfer.to_location?.store_id ?? undefined,
        user_id: payload.user_id,
        occurred_at: event.created_at,
      },
      (event_data) => this.postLateEntry(event_data),
    );
  }

  /**
   * Valor de una pérdida o de lo que apareció. Si salió sin costo, usa el que
   * tenga ahora el producto; lo que aparece corrige el gasto por el mismo valor
   * con el que quedó en los libros.
   */
  private async transferLossCost(
    db: any,
    transfer: Parameters<typeof transferUnitCost>[1],
    event: {
      quantity: number;
      unit_cost: unknown;
      stock_transfer_item_id: number | null;
      recovers_event_id: number | null;
    },
  ): Promise<number> {
    const known = Number(event.unit_cost ?? 0);
    if (known > 0) return event.quantity * known;
    if (event.recovers_event_id) {
      const loss = await db.stock_transfer_events.findUnique({
        where: { id: event.recovers_event_id },
        select: { quantity: true },
      });
      const booked = await db.accounting_entry_lines.findFirst({
        where: {
          debit_amount: { gt: 0 },
          entry: {
            organization_id: transfer.organization_id,
            source_type: {
              in: ['stock_transfer.lost', TRANSFER_LOSS_ASSUMED_SOURCE],
            },
            source_id: event.recovers_event_id,
            status: 'posted',
          },
        },
        select: { debit_amount: true },
        orderBy: { id: 'asc' },
      });
      if (loss?.quantity && booked) {
        return (event.quantity * Number(booked.debit_amount)) / loss.quantity;
      }
    }
    if (!event.stock_transfer_item_id) return 0;
    const line = await db.stock_transfer_items.findUnique({
      where: { id: event.stock_transfer_item_id },
      select: { product_id: true, product_variant_id: true },
    });
    if (!line) return 0;
    return (
      event.quantity * (await transferUnitCost(db, transfer, line, new Map()))
    );
  }

  /** Transfer between two stores that keep separate books (QUI-1400). */
  async isIntercompanyStockTransfer(data: {
    organization_id: number;
    from_store_id?: number;
    to_store_id?: number;
  }): Promise<boolean> {
    return this.fiscal_scope_service.isIntercompanyTransfer({
      organization_id: data.organization_id,
      from_store_id: data.from_store_id,
      to_store_id: data.to_store_id,
    });
  }

  /**
   * One entry per store, each decided and posted on its own: a store with its
   * accounting off, or a failed entry, never stops the other store's entry and
   * leaves a pending row in the tray of ITS store only.
   */
  private async onIntercompanyStockTransferCompleted(data: {
    transfer_id: number;
    transfer_number: string;
    organization_id: number;
    from_store_id?: number;
    to_store_id?: number;
    total_cost: number;
    user_id?: number;
  }) {
    const { from_store_id, to_store_id } = data;
    if (!from_store_id || !to_store_id) {
      throw new Error(
        'Intercompany transfer requires source and destination store ids',
      );
    }
    return this.postIntercompanyPair({
      organization_id: data.organization_id,
      source_id: data.transfer_id,
      document_number: data.transfer_number,
      user_id: data.user_id,
      amount: Math.round(data.total_cost * 100) / 100,
      from_store_id,
      to_store_id,
      shipped_source: INTERCOMPANY_SHIPPED_SOURCE,
    });
  }

  /** The entry of each store plus the balance between them. */
  private async postIntercompanyPair(data: {
    organization_id: number;
    source_id: number;
    document_number: string;
    user_id?: number;
    amount: number;
    from_store_id: number;
    to_store_id: number;
    shipped_source: IntercompanySource;
    occurred_at?: Date;
  }) {
    const { from_store_id, to_store_id, organization_id, source_id } = data;

    // The event brings no single store, so each store's own switch decides. For a
    // loss, a switch that could not be read leaves the whole loss pending.
    const isEnabled = (store_id: number) =>
      INTERCOMPANY_LEGS[data.shipped_source].of_event
        ? this.isTransferFlowOn(organization_id, store_id)
        : this.fiscal_gate.isSubflowEnabled(
            organization_id,
            store_id,
            'stock_transfers',
          );
    const shipped_enabled = await isEnabled(from_store_id);
    const received_enabled = await isEnabled(to_store_id);
    if (!shipped_enabled && !received_enabled) {
      this.logger.debug(
        `Skipping ${data.shipped_source} #${source_id}: neither store posts stock transfers`,
      );
      return null;
    }

    const base = {
      organization_id,
      source_id,
      document_number: data.document_number,
      user_id: data.user_id,
      amount: data.amount,
      occurred_at: data.occurred_at,
    };
    const shipped = await this.postIntercompanyLeg({
      ...base,
      enabled: shipped_enabled,
      store_id: from_store_id,
      source_type: data.shipped_source,
    });
    const received = await this.postIntercompanyLeg({
      ...base,
      enabled: received_enabled,
      store_id: to_store_id,
      source_type: INTERCOMPANY_LEGS[data.shipped_source].counterpart,
    });

    const error = shipped.error ?? received.error;
    if (error) throw error;
    if (!shipped.entry || !received.entry) return null;

    try {
      return {
        shipped_entry: shipped.entry,
        received_entry: received.entry,
        intercompany_transaction: await this.linkIntercompanyTransfer({
          organization_id,
          transfer_id: source_id,
          source_type: data.shipped_source,
        }),
      };
    } catch (link_error) {
      // Both entries exist: retrying this row only completes the link.
      await this.entry_failure_service.recordFailure(
        received.event_data,
        link_error as Error,
      );
      if (link_error instanceof Error) this.errors_in_tray.add(link_error);
      throw link_error;
    }
  }

  /** Posts one store's entry inside that store's context; never throws. */
  private async postIntercompanyLeg(leg: {
    organization_id: number;
    /** The transfer, or its loss event (`of_event`). */
    source_id: number;
    document_number: string;
    user_id?: number;
    amount: number;
    enabled: boolean;
    store_id: number;
    source_type: IntercompanySource;
    occurred_at?: Date;
  }): Promise<{
    event_data: AutoEntryEventData;
    entry?: { id: number } | null;
    error?: Error;
  }> {
    const { organization_id, store_id, amount } = leg;
    const event_data: AutoEntryEventData = {
      source_type: leg.source_type,
      source_id: leg.source_id,
      organization_id,
      store_id,
      description: `${INTERCOMPANY_LEGS[leg.source_type].description} ${leg.document_number}`,
      document_number: leg.document_number,
      lines: [],
      user_id: leg.user_id,
    };
    // The scoped client reads periods, accounts and existing entries of the
    // store in context, and the event runs in the context of whoever completed
    // the transfer (the other store, or the organization with no store).
    const context = {
      is_super_admin: false,
      is_owner: false,
      store_id,
      organization_id,
      user_id: leg.user_id,
      request_id: RequestContextService.getRequestId(),
    };
    return RequestContextService.runIsolated(context, async () => {
      try {
        // Kept in the pending row: a late retry must not move the entry to
        // another month than the other store's.
        event_data.entry_date = await this.resolveEntryDate(store_id, leg.occurred_at);
        if (amount <= 0) {
          await this.skipTransferWithoutCost(event_data, leg.document_number);
          return { event_data, entry: null };
        }

        event_data.lines = await this.intercompanyLines(
          event_data,
          leg.document_number,
          amount,
        );

        if (!leg.enabled) {
          await this.entry_failure_service.recordSkip({
            organization_id,
            store_id,
            source_type: leg.source_type,
            source_id: leg.source_id,
            cause: 'SKIPPED_FLOW_DISABLED',
            detail:
              `El traslado ${leg.document_number} con otra tienda no quedó registrado: ` +
              `esta tienda tiene apagada la contabilidad o el flujo de transferencias.`,
            event_payload: event_data,
          });
          return { event_data, entry: null };
        }

        return {
          event_data,
          entry: leg.occurred_at
            ? await this.postLateEntry(event_data)
            : await this.createAutoEntry(event_data),
        };
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        if (!this.errors_in_tray.has(error)) {
          await this.entry_failure_service.recordFailure(event_data, error);
          this.errors_in_tray.add(error);
        }
        return { event_data, error };
      }
    });
  }

  private async skipTransferWithoutCost(
    event_data: AutoEntryEventData,
    transfer_number: string,
  ) {
    const { source_type } = event_data;
    const what =
      isIntercompanySource(source_type) && !INTERCOMPANY_LEGS[source_type].of_event
        ? `El traslado ${transfer_number} entre tiendas`
        : source_type === 'stock_transfer.recovered' ||
            source_type === TRANSFER_RECOVERY_CHARGED_SOURCE ||
            source_type === TRANSFER_RECOVERY_RECEIVED_SOURCE
          ? `Lo que llegó después en el traslado ${transfer_number}`
          : `La pérdida del traslado ${transfer_number}`;
    await this.entry_failure_service.recordSkip({
      organization_id: event_data.organization_id,
      store_id: event_data.store_id,
      source_type: event_data.source_type,
      source_id: event_data.source_id,
      cause: 'SKIPPED_ZERO_AMOUNT',
      detail:
        `${what} no quedó en la contabilidad: ` +
        `no se encontró el costo de sus productos. Revisa que lo tengan y reintenta.`,
      event_payload: event_data,
    });
  }

  private intercompanyLines(
    event_data: AutoEntryEventData,
    transfer_number: string,
    amount: number,
  ) {
    const { organization_id, store_id } = event_data;
    const { debit, credit } =
      INTERCOMPANY_LEGS[event_data.source_type as IntercompanySource];
    return Promise.all([
      this.resolveAccountLine(
        organization_id,
        debit.key,
        `${debit.description} (${transfer_number})`,
        amount,
        0,
        store_id,
      ),
      this.resolveAccountLine(
        organization_id,
        credit.key,
        `${credit.description} (${transfer_number})`,
        0,
        amount,
        store_id,
      ),
    ]);
  }

  /**
   * Retry of one store's pending entry. Amount and accounts are resolved again,
   * because the row may have been left precisely for lacking them (no cost, or
   * accounts that could not be read). The amount of the other store's entry
   * wins: both books must carry the same value.
   */
  async retryIntercompanyTransfer(payload: AutoEntryEventData) {
    const { organization_id, source_id } = payload;
    const db = this.prisma.withoutScope();
    const leg = INTERCOMPANY_LEGS[payload.source_type as IntercompanySource];
    const event = leg.of_event
      ? await db.stock_transfer_events.findFirst({
          where: { id: source_id, stock_transfers: { organization_id } },
        })
      : null;
    if (leg.of_event && !event) {
      throw new Error(`Transfer event #${source_id} not found`);
    }
    const transfer_id = event ? event.stock_transfer_id : source_id;
    const transfer = await db.stock_transfers.findFirst({
      where: { id: transfer_id, organization_id },
      include: { stock_transfer_items: true },
    });
    if (!transfer) {
      throw new Error(`Transfer #${transfer_id} not found`);
    }
    const counterpart = await db.accounting_entry_lines.findFirst({
      where: {
        debit_amount: { gt: 0 },
        entry: {
          organization_id,
          source_type: leg.counterpart,
          source_id,
          status: 'posted',
        },
      },
      select: {
        debit_amount: true,
        entry: { select: { accounting_entity: { select: { scope: true } } } },
      },
      orderBy: { id: 'asc' },
    });
    // QUI-1451: si la otra tienda ya lo registró en su propio libro, esta parte va
    // al de la suya, aunque entretanto rija el libro de la organización.
    const own_book =
      payload.accounting_entity_id == null &&
      payload.store_id != null &&
      counterpart?.entry?.accounting_entity?.scope === 'STORE'
        ? await db.accounting_entities.findFirst({
            where: {
              organization_id,
              store_id: payload.store_id,
              scope: 'STORE',
              is_active: true,
            },
            select: { id: true },
          })
        : null;
    const known =
      Number(counterpart?.debit_amount ?? 0) ||
      Number(payload.lines?.find((l) => l && l.debit_amount > 0)?.debit_amount ?? 0);
    const amount =
      known ||
      Math.round(
        (event
          ? await this.transferLossCost(db, transfer, event)
          : await transferReceivedCost(db, transfer)) * 100,
      ) / 100;
    if (amount <= 0) {
      await this.skipTransferWithoutCost(payload, transfer.transfer_number);
      return null;
    }

    const event_data: AutoEntryEventData = {
      ...payload,
      ...(own_book && { accounting_entity_id: own_book.id }),
      lines: await this.intercompanyLines(
        payload,
        transfer.transfer_number,
        amount,
      ),
    };
    const entry = await this.postLateEntry(event_data);
    if (entry) {
      await this.linkIntercompanyTransfer({
        organization_id,
        transfer_id: source_id,
        source_type: payload.source_type as IntercompanySource,
      });
    }
    return entry;
  }

  /**
   * Balance between the two stores of a transfer, once both entries are posted.
   * Idempotent: also called when a pending entry is retried. Returns null while
   * one of the entries is missing.
   */
  async linkIntercompanyTransfer(params: {
    organization_id: number;
    /** The transfer, or its loss event when `source_type` is one of those. */
    transfer_id: number;
    /** Either leg of the pair; by default, the transfer itself. */
    source_type?: IntercompanySource;
  }) {
    const { organization_id, transfer_id } = params;
    const own = params.source_type ?? INTERCOMPANY_SHIPPED_SOURCE;
    const { side, counterpart, of_event } = INTERCOMPANY_LEGS[own];
    const [shipped_source, received_source] =
      side === 'sender' ? [own, counterpart] : [counterpart, own];
    const document = of_event ? 'stock_transfer_event' : 'stock_transfer';
    return this.prisma.withoutScope().$transaction(async (tx) => {
      // Two retries at once must not register the balance twice.
      const lock = of_event ? 471452 : 471400;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lock}::integer, ${transfer_id}::integer)`;
      const linked = await tx.intercompany_transactions.findFirst({
        where: {
          organization_id,
          origin: 'stock_transfer',
          source_type: document,
          source_id: transfer_id,
        },
      });
      if (linked) return linked;

      const entries = await tx.accounting_entries.findMany({
        where: {
          organization_id,
          source_type: {
            in: [shipped_source, received_source],
          },
          source_id: transfer_id,
          status: 'posted',
        },
        select: { id: true, source_type: true, store_id: true },
      });
      const shipped = entries.find(
        (entry) => entry.source_type === shipped_source,
      );
      const received = entries.find(
        (entry) => entry.source_type === received_source,
      );
      if (!shipped?.store_id || !received?.store_id) return null;

      // r2 H5 — the receivable is READ from the shipped entry (its debit line),
      // never re-resolved: a Mapeos or chart edit between the posting and this
      // read, or a suspense account that could not be created, would otherwise
      // point the intercompany balance at an account the entry did not use.
      const receivable = await tx.accounting_entry_lines.findFirst({
        where: { entry_id: shipped.id, debit_amount: { gt: 0 } },
        select: { account_id: true, debit_amount: true },
        orderBy: { id: 'asc' },
      });
      if (!receivable) {
        throw new Error(
          `Intercompany receivable line not found in entry #${shipped.id}`,
        );
      }

      return tx.intercompany_transactions.create({
        data: {
          organization_id,
          origin: 'stock_transfer',
          source_type: document,
          source_id: transfer_id,
          status: 'open',
          from_store_id: shipped.store_id,
          to_store_id: received.store_id,
          entry_id: shipped.id,
          counterpart_entry_id: received.id,
          account_id: receivable.account_id,
          amount: receivable.debit_amount,
        },
      });
    });
  }

  /**
   * expense.refunded: the supplier gives the money of a PAID expense back
   * (only `paid → refunded` is a valid transition). One entry that undoes the
   * payment and the approval, so expense, payables and cash return to zero:
   *
   *   DR Caja/Banco            (reversa del pago)
   *   CR Proveedores           (reversa del pago)
   *   DR Proveedores           (reversa de la aprobación)
   *   CR Gasto                 (donde lo debitó la aprobación)
   *
   * It is a single entry on purpose: `createAutoEntry` dedups by
   * (source_type, source_id, entity), so a second `expense.refunded` entry
   * for the same expense would be silently skipped.
   */
  async onExpenseRefunded(data: ExpenseRefundData) {
    return this.createEntryInOrder(await this.expenseRefundEvent(data));
  }

  /**
   * QUI-1419 — un reintegro que esperaba se arma de nuevo al reintentarlo: sus cuentas
   * salen de la aprobación y del pago, que quizá no estaban en los libros antes.
   */
  async refreshExpenseRefund(event: AutoEntryEventData): Promise<AutoEntryEventData> {
    const expense = await this.prisma.withoutScope().expenses.findFirst({
      where: { id: event.source_id, organization_id: event.organization_id },
      select: { amount: true, payment_source: true, bank_account_id: true },
    });
    if (!expense) return event;
    const fresh = await this.expenseRefundEvent({
      expense_id: event.source_id!,
      organization_id: event.organization_id,
      store_id: event.store_id,
      user_id: event.user_id,
      amount: Number(expense.amount),
      payment_source: expense.payment_source,
      bank_account_id: expense.bank_account_id,
    });
    return { ...fresh, entry_date: event.entry_date };
  }

  private async expenseRefundEvent(data: ExpenseRefundData): Promise<AutoEntryEventData> {
    const category_account_code = await this.expenseCategoryAccountCode(data);
    const accounting_entity_id = await this.expenseEntityId(data);
    const money = (amount: number) =>
      this.expenseMoneyLine(data, {
        cash_key: 'expense.refunded.cash',
        description: 'Caja/Banco (Reintegro)',
        side: 'debit',
        amount,
        accounting_entity_id,
      });
    const lines: (AutoEntryLine | null)[] = await Promise.all([
      // QUI-1423: the money goes back to the account the payment took it from.
      ...(data.payment_source
        ? await this.reversalLines({
            ledger: await this.postedLedger(
              data.organization_id,
              { source_type: 'expense.paid', source_id: data.expense_id },
              'credit',
            ),
            amount: data.amount,
            side: 'debit',
            description: 'Caja/Banco (Reintegro)',
            fallback: money,
          })
        : [money(data.amount)]),
      this.resolveAccountLine(
        data.organization_id,
        'expense.refunded.accounts_payable',
        'Proveedores (Reversión pago)',
        0,
        data.amount,
        data.store_id,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'expense.refunded.accounts_payable',
        'Proveedores (Reversión aprobación)',
        data.amount,
        0,
        data.store_id,
      ),
    ]);
    // Credit the expense where the approval debited it, not where the
    // category points today.
    lines.push(
      ...(await this.reversalLines({
        ledger: await this.expenseApprovalLedger(data),
        amount: data.amount,
        side: 'credit',
        description: 'Gastos Diversos (Reintegro)',
        fallback: (amount) =>
          this.resolveEntityOrMappingLine({
            org_id: data.organization_id,
            entity_account_code: category_account_code,
            rule: EXPENSE_CATEGORY_ACCOUNT_RULE,
            organization_wide: true,
            mapping_key: 'expense.refunded.expense',
            description: 'Gastos Diversos (Reintegro)',
            debit_amount: 0,
            credit_amount: amount,
            store_id: data.store_id,
            source_id: data.expense_id,
          }),
      })),
    );

    return {
      source_type: 'expense.refunded',
      source_id: data.expense_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      entry_date: await this.instantEntryDate(data.refunded_at, data.store_id),
      description: `Reintegro gasto #${data.expense_id}`,
      lines,
      user_id: data.user_id,
    };
  }

  /**
   * Aprobación o pago de un gasto. Si es un documento soporte de la plataforma
   * que se anuló mientras se contabilizaba, su asiento se reversa enseguida.
   */
  private async createExpenseEntry(
    data: {
      expense_id: number;
      organization_id: number;
      user_id?: number;
      expense_kind?: ExpenseEventKind;
    },
    event: AutoEntryEventData,
  ) {
    if (data.expense_kind !== 'vendor_support_document') {
      return this.createEntryInOrder(event);
    }
    const step = event.source_type === 'expense.paid' ? 'paid' : 'approved';
    const doc = await this.supportDocument(event);
    const own_event: AutoEntryEventData = {
      ...event,
      source_type: SUPPORT_DOCUMENT_ENTRIES[step].source_type,
      description: `${step === 'paid' ? 'Pago documento soporte' : 'Documento soporte'} #${data.expense_id}`,
      lines: this.withVendor(event.lines, doc),
      expense_kind: data.expense_kind,
    };
    const entry = await this.createAutoEntry(own_event);
    if (entry) await this.settleSupportDocumentEntry(own_event);
    return entry;
  }

  private supportDocument(
    data: Pick<AutoEntryEventData, 'source_id' | 'organization_id'>,
    db: Pick<
      Prisma.TransactionClient,
      'vendor_support_documents'
    > = this.prisma.withoutScope(),
  ) {
    return db.vendor_support_documents.findFirst({
      where: { id: data.source_id, organization_id: data.organization_id },
      select: {
        id: true,
        status: true,
        total: true,
        vendor_name: true,
        vendor_nit: true,
        vendor_nit_dv: true,
        vendor_document_type: true,
      },
    });
  }

  /** Todas las líneas llevan al proveedor: el saldo y la retención son suyos. */
  private withVendor(
    lines: (AutoEntryLine | null)[],
    doc: Parameters<typeof supportDocumentThirdParty>[0] | null,
  ): (AutoEntryLine | null)[] {
    if (!doc) return lines;
    const third_party = supportDocumentThirdParty(doc);
    return lines.map((line) => line && { ...line, third_party });
  }

  /**
   * El asiento de un documento soporte acaba de entrar (aprobación, pago o
   * reintento). El documento se lee después de contabilizar: si mientras tanto se
   * corrigió el proveedor, el asiento pasa al nuevo; si se anuló, se reversa.
   * Una corrección o anulación posterior encuentra el asiento por sí sola.
   */
  async settleSupportDocumentEntry(
    posted: Pick<
      AutoEntryEventData,
      'source_type' | 'source_id' | 'organization_id' | 'user_id'
    >,
  ) {
    const step = supportDocumentStep(posted.source_type);
    if (!step || !posted.source_id) return null;
    const { source_id, organization_id } = posted;
    const doc = await this.prisma.withoutScope().$transaction(async (tx) => {
      // El mismo candado de «Corregir»: uno de los dos ve lo que hizo el otro.
      await tx.$executeRaw`SELECT id FROM vendor_support_documents WHERE id = ${source_id} FOR UPDATE`;
      const current = await this.supportDocument(posted, tx);
      if (current) {
        const entries = await findSupportDocumentEntries(
          tx,
          organization_id,
          current,
          [step],
        );
        await assignSupportDocumentVendor(
          tx,
          entries.map((entry) => entry.id),
          current,
        );
      }
      return current;
    });
    if (doc?.status !== 'void') return null;
    // Anulado con nota de ajuste: la nota ya reversa lo suyo.
    const notes = await loadAdjustments(
      this.prisma.withoutScope(),
      organization_id,
      [source_id],
    );
    if (notes.some(isAcceptedAdjustment)) return null;
    return this.reverseSupportDocumentEntry(posted, step);
  }

  /**
   * Anulación de un documento soporte de la plataforma: reversa la aprobación y,
   * si se había pagado, el pago. Cada asiento tiene su propio reverso, así que
   * repetir la anulación no duplica ninguno.
   */
  private async onSupportDocumentVoided(data: {
    expense_id: number;
    organization_id: number;
    user_id?: number;
    support_document_paid?: boolean;
  }) {
    const origin = {
      source_id: data.expense_id,
      organization_id: data.organization_id,
      user_id: data.user_id,
    };
    try {
      return await this.reverseSupportDocumentEntry(origin, 'approved');
    } finally {
      // Aunque el primero falle (queda en la bandeja), el pago se reversa.
      if (data.support_document_paid) {
        await this.reverseSupportDocumentEntry(origin, 'paid');
      }
    }
  }

  /**
   * QUI-1381 — la DIAN aceptó una nota de ajuste: baja la parte ajustada en las
   * cuentas de la aprobación. Si el documento ya estaba pagado no se le debe
   * nada al proveedor: el neto queda como saldo que debe devolver.
   */
  async onSupportDocumentAdjusted(
    data: SupportAdjustmentAmounts & {
      adjustment_id: number;
      document_id: number;
      organization_id: number;
      note_number: string;
      /** Fecha de la nota ante la DIAN (AAAA-MM-DD). */
      issue_date: string;
      paid: boolean;
      user_id?: number;
    },
  ) {
    const doc = await this.supportDocument({
      source_id: data.document_id,
      organization_id: data.organization_id,
    });
    if (!doc) return null;
    const posted = await this.supportDocumentPostedLines(
      data.organization_id,
      doc,
      'approved',
    );
    const lines: (AutoEntryLine | null)[] = [];
    for (const { role, line, debit, credit } of supportAdjustmentLines(
      posted,
      data,
    )) {
      if (role === 'counterpart' && data.paid) {
        lines.push(
          await this.resolveAccountLine(
            data.organization_id,
            'purchase_order.payment.supplier_advance',
            'Por cobrar al proveedor',
            debit.toNumber(),
            0,
            undefined,
            this.postedThirdParty(line),
          ),
        );
        continue;
      }
      lines.push({
        account_code: line.account.code,
        description: `Nota de ajuste ${data.note_number}`,
        debit_amount: debit.toNumber(),
        credit_amount: credit.toNumber(),
        posted_account: true as const,
        third_party: this.postedThirdParty(line),
      });
    }
    if (!lines.length) return null;
    return this.createAutoEntry({
      source_type: SUPPORT_ADJUSTMENT_ENTRY_SOURCE,
      source_id: data.adjustment_id,
      organization_id: data.organization_id,
      description: `Nota de ajuste ${data.note_number} · Documento soporte #${data.document_id}`,
      lines,
      user_id: data.user_id,
      entry_date: await this.supportAdjustmentEntryDate(data),
    });
  }

  /**
   * El mismo mes en que la nota resta en las declaraciones, aunque la DIAN la
   * confirme después. Si ya se cerró, `undefined`: el asiento lleva la fecha de
   * hoy y la pantalla lo avisa.
   */
  private async supportAdjustmentEntryDate(data: {
    organization_id: number;
    issue_date: string;
  }): Promise<Date | undefined> {
    const date = new Date(`${data.issue_date}T00:00:00.000Z`);
    const entity =
      await this.fiscal_scope_service.resolveAccountingEntityForFiscal({
        organization_id: data.organization_id,
      });
    const closed = await findClosedPeriodCovering(this.prisma.withoutScope(), {
      organization_id: data.organization_id,
      accounting_entity_id: entity.id,
      date,
    });
    return closed ? undefined : date;
  }

  /** El tercero con el que quedó una línea ya contabilizada. */
  private postedThirdParty(line: {
    third_party_id: number | null;
    third_party_type: string | null;
    third_party_name: string | null;
    third_party_tax_id: string | null;
    third_party_dv: string | null;
    third_party_document_type: string | null;
  }): AutoEntryThirdParty | undefined {
    if (!line.third_party_type) return undefined;
    return {
      id: line.third_party_id,
      type: line.third_party_type,
      name: line.third_party_name ?? undefined,
      tax_id: line.third_party_tax_id ?? undefined,
      dv: line.third_party_dv,
      document_type: line.third_party_document_type,
    };
  }

  /** El asiento original invertido línea por línea; `null` si no existe. */
  private async reverseSupportDocumentEntry(
    data: Pick<AutoEntryEventData, 'source_id' | 'organization_id' | 'user_id'>,
    step: SupportDocumentStep,
  ) {
    const doc = await this.supportDocument(data);
    if (!doc) return null;
    const { reversal } = SUPPORT_DOCUMENT_ENTRIES[step];
    const posted = await this.supportDocumentPostedLines(
      data.organization_id,
      doc,
      step,
    );
    if (!posted.length) return null;
    return this.createAutoEntry({
      source_type: reversal.source_type,
      source_id: data.source_id,
      organization_id: data.organization_id,
      description: `${reversal.label} #${data.source_id}`,
      lines: posted
        .map((line) => ({
          account_code: line.account.code,
          description: reversal.label,
          debit_amount: Number(line.credit_amount),
          credit_amount: Number(line.debit_amount),
          posted_account: true as const,
          // El tercero del asiento original, no el actual del documento: así
          // el saldo vuelve a cero en quien lo tenía.
          ...(line.third_party_type && {
            third_party: this.postedThirdParty(line),
          }),
        }))
        .sort((a, b) => Number(b.debit_amount > 0) - Number(a.debit_amount > 0)),
      user_id: data.user_id,
    });
  }

  private async supportDocumentPostedLines(
    organization_id: number,
    doc: Parameters<typeof supportDocumentEntryFilters>[0],
    step: SupportDocumentStep,
  ) {
    for (const origin of supportDocumentEntryFilters(doc, step)) {
      const lines = await this.prisma
        .withoutScope()
        .accounting_entry_lines.findMany({
          where: {
            entry: { organization_id, status: { not: 'voided' }, ...origin },
          },
          select: {
            description: true,
            debit_amount: true,
            credit_amount: true,
            third_party_id: true,
            third_party_type: true,
            third_party_name: true,
            third_party_tax_id: true,
            third_party_dv: true,
            third_party_document_type: true,
            account: { select: { code: true } },
          },
          orderBy: { id: 'asc' },
        });
      if (lines.length) return lines;
    }
    return [];
  }

  /**
   * QUI-1419: anular deshace la aprobación en el día en que quedó, para que el
   * gasto no sobre en un mes y falte en otro. Si ese mes ya se cerró, la
   * anulación va con la fecha de hoy y el mes cerrado no cambia. Sin asiento de
   * aprobación (quedó en la bandeja), lleva la fecha que aquel tendría.
   */
  private async expenseCancellationDate(data: {
    expense_id: number;
    organization_id: number;
    store_id?: number;
    expense_date?: Date | null;
  }): Promise<Date | undefined> {
    const approval = await this.prisma
      .withoutScope()
      .accounting_entries.findFirst({
        where: {
          organization_id: data.organization_id,
          source_type: 'expense.approved',
          source_id: data.expense_id,
          status: 'posted',
        },
        orderBy: { id: 'desc' },
        select: { entry_date: true, fiscal_period: { select: { status: true } } },
      });
    if (!approval) return dateOnlyEntryDate(data.expense_date);
    return approval.fiscal_period?.status === 'open'
      ? approval.entry_date
      : this.resolveEntryDate(data.store_id);
  }

  /**
   * QUI-1419: si la aprobación nunca entró a los libros, anular el gasto la retira de la
   * bandeja y no hay nada que reversar. `true` si se retiró.
   */
  private async dropPendingExpenseApproval(data: {
    expense_id: number;
    organization_id: number;
  }): Promise<boolean> {
    const { expense_id: source_id, organization_id } = data;
    const waits = await this.awaitedEntryReason({
      source_type: 'expense.cancelled',
      source_id,
      organization_id,
    });
    if (!waits) return false;
    await this.prisma.withoutScope().accounting_entry_failures.updateMany({
      where: { organization_id, source_type: 'expense.approved', source_id, resolved_at: null },
      data: { resolved_at: new Date() },
    });
    this.logger.log(`expense.approved #${source_id}: retirado de la bandeja, el gasto se anuló`);
    return true;
  }

  /**
   * QUI-1419: el reintento acaba de contabilizar la aprobación de un gasto. Si se anuló
   * mientras tanto, la anulación no la encontró: se reversa ahora. El gasto se lee después
   * de contabilizar, así una anulación posterior la encuentra por sí sola.
   */
  async cancelRetriedExpense(data: {
    expense_id: number;
    organization_id: number;
    user_id?: number;
  }) {
    const expense = await this.prisma.withoutScope().expenses.findFirst({
      where: { id: data.expense_id, organization_id: data.organization_id, state: 'cancelled' },
      select: { store_id: true, amount: true, expense_date: true },
    });
    if (!expense) return null;
    return this.onExpenseCancelled({
      ...data,
      store_id: expense.store_id,
      amount: Number(expense.amount),
      expense_date: expense.expense_date,
    });
  }

  async onExpenseCancelled(data: {
    expense_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    user_id?: number;
    expense_kind?: ExpenseEventKind;
    /** Documento soporte ya pagado: también se reversa su pago. */
    support_document_paid?: boolean;
    /** QUI-1419: fecha del gasto (solo día). */
    expense_date?: Date | null;
  }) {
    if (data.expense_kind === 'vendor_support_document') {
      return this.onSupportDocumentVoided(data);
    }
    if (await this.dropPendingExpenseApproval(data)) return null;
    const category_account_code = await this.expenseCategoryAccountCode(data);
    const lines: (AutoEntryLine | null)[] = [
      await this.resolveAccountLine(
        data.organization_id,
        'expense.cancelled.accounts_payable',
        'Proveedores (Cancelación)',
        data.amount,
        0,
        data.store_id,
      ),
      // H2: credit the expense where the approval debited it.
      ...(await this.reversalLines({
        ledger: await this.expenseApprovalLedger(data),
        amount: data.amount,
        side: 'credit',
        description: 'Gastos Diversos (Cancelación)',
        fallback: (amount) =>
          this.resolveEntityOrMappingLine({
            org_id: data.organization_id,
            entity_account_code: category_account_code,
            rule: EXPENSE_CATEGORY_ACCOUNT_RULE,
            organization_wide: true,
            mapping_key: 'expense.cancelled.expense',
            description: 'Gastos Diversos (Cancelación)',
            debit_amount: 0,
            credit_amount: amount,
            store_id: data.store_id,
            source_id: data.expense_id,
          }),
      })),
    ];

    const accounting_entity_id = await this.expenseEntityId(data);
    return this.createAutoEntry({
      source_type: 'expense.cancelled',
      source_id: data.expense_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      ...(accounting_entity_id != null && { accounting_entity_id }),
      entry_date: await this.expenseCancellationDate(data),
      description: `Cancelación gasto #${data.expense_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  // ===== SAAS PLATFORM AUTO-ENTRIES (RNC-MF-3) =====
  // These three handlers are dispatched by AccountingEventsListener for events
  // emitted against the Vendix platform organization (VENDIX_ADMIN). They are
  // intentionally decoupled from `PlatformOrgService` — the listener resolves
  // the platform context and passes the resolved `organization_id` as
  // `data.organization_id`. `entry_date` is sourced from the event payload so
  // back-fills post the entry in the original fiscal period.

  /**
   * saas_refund: Vendix refunds a tenant — reverses SaaS revenue.
   *   DR 4175 Devoluciones en Ventas (SaaS)
   *   CR 1110 Bancos (reembolso)
   */
  async onSaasRefund(data: {
    refund_event_id: number;
    organization_id: number;
    amount: number;
    entry_date: Date;
    user_id?: number;
  }) {
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'saas_refund.revenue',
        'Devoluciones en Ventas (SaaS refund)',
        data.amount,
        0,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'saas_refund.cash_bank',
        'Bancos (reembolso SaaS)',
        0,
        data.amount,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'saas_refund',
      source_id: data.refund_event_id,
      organization_id: data.organization_id,
      entry_date: data.entry_date,
      description: `Reembolso SaaS #${data.refund_event_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * saas_bad_debt: Wompi declines a SaaS charge — provisions bad debt.
   *   DR 5295 Gasto Incobrable SaaS
   *   CR 1305 CxC SaaS (provisión)
   */
  async onSaasPaymentFailed(data: {
    payment_id: number;
    organization_id: number;
    amount: number;
    entry_date: Date;
    user_id?: number;
  }) {
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'saas_bad_debt.expense',
        'Gasto Incobrable SaaS',
        data.amount,
        0,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'saas_bad_debt.receivable',
        'CxC SaaS (provisión incobrable)',
        0,
        data.amount,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'saas_bad_debt',
      source_id: data.payment_id,
      organization_id: data.organization_id,
      entry_date: data.entry_date,
      description: `Provisión incobrable SaaS — Pago #${data.payment_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * saas_partner_payout: Vendix pays a partner commission batch — settles payable.
   *   DR 2335 CxP Comisiones Partners
   *   CR 1110 Bancos (pago)
   */
  async onPartnerPayoutPaid(data: {
    batch_id: number;
    organization_id: number;
    amount: number;
    entry_date: Date;
    user_id?: number;
  }) {
    const lines = await Promise.all([
      this.resolveAccountLine(
        data.organization_id,
        'saas_partner_payout.commissions_payable',
        `CxP Comisiones Partners — Batch #${data.batch_id}`,
        data.amount,
        0,
      ),
      this.resolveAccountLine(
        data.organization_id,
        'saas_partner_payout.cash_bank',
        `Bancos (pago comisiones batch #${data.batch_id})`,
        0,
        data.amount,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'saas_partner_payout',
      source_id: data.batch_id,
      organization_id: data.organization_id,
      entry_date: data.entry_date,
      description: `Pago comisiones partner — Batch #${data.batch_id}`,
      lines,
      user_id: data.user_id,
    });
  }

  /**
   * F5 (paso 17) — Liquidación de IVA al APROBAR la declaración `vat`. Netea el
   * IVA generado del período contra el IVA descontable y traslada el NETO a la
   * cuenta de liquidación correspondiente:
   *
   *   DR 240802  IVA Generado por Ventas       (por el generado del período)
   *   CR 240804  IVA Descontable en Compras    (por el descontable del período)
   *   ── neto ──
   *   CR 240810  IVA por Pagar - Liquidación   (si generado > descontable)
   *   DR 135520  Saldo a Favor en IVA          (si descontable > generado)
   *
   * Descontable NEGATIVO (QUI-1381): si las notas de ajuste del período restan
   * más IVA que el de sus compras, 240804 va al débito por ese valor y el neto
   * a pagar sube, igual que en la declaración.
   *
   * Ejemplo (generado=1900, descontable=1140): DR 240802 1900 / CR 240804 1140
   * / CR 240810 760 → SUM(debit)=1900 = SUM(credit)=1140+760.
   *
   * Se dispara con el período AÚN abierto (evento vat.declaration.approved), no
   * al cerrar: así el asiento fechado en `period_end` cae dentro del período
   * abierto y NO lo rechaza el guard FISCAL_PERIOD_CLOSED de createAutoEntry.
   *
   * Idempotente por (organization_id, source_type='vat_declaration',
   * source_id=declaration_id, accounting_entity_id): aprobar dos veces devuelve
   * el mismo entry (la guarda vive en createAutoEntry).
   *
   * RECONCILIACIÓN POR RE-APROBACIÓN (2b): si una declaración rechazada se
   * RECALCULA con montos nuevos (`recalculateDraft` → `ready`) y luego se
   * re-aprueba, la deduplicación por `declaration_id` conservaría el asiento con
   * los montos VIEJOS. Para evitar el desfase, al re-aprobar reconstruimos el
   * generado/descontable VIEJOS leyendo las líneas del asiento original
   * (determinista: DR 240802 = generado, CR − DR 240804 = descontable) y, si difieren
   * de los actuales, posteamos un asiento de CORRECCIÓN append-only
   * (source_type='vat_declaration_correction') cuyo neto = reversa-viejo +
   * aplica-nuevo. No mutamos el asiento original (los asientos son inmutables);
   * el ledger converge al monto nuevo vía original + corrección.
   *
   * LÍMITE MULTI-CICLO (documentado): la corrección es idempotente por
   * (org, 'vat_declaration_correction', declaration_id, entidad) → una sola por
   * declaración. Un SEGUNDO recálculo (rechazar-recalcular-re-aprobar otra vez
   * con un tercer monto) deduplicaría la corrección y NO volvería a ajustar. Un
   * motor de deltas versionado por ciclo queda fuera de alcance (ver Knowledge
   * Gaps del plan). El caso de un ciclo — el frecuente en la práctica — sí
   * reconcilia. Al no reversar en el rechazo (transitorio), el neto nunca cae a
   * 0: queda en `L` (original) o `L'` (original + corrección de un ciclo).
   */
  async onVatSettlement(data: {
    declaration_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    generated_tax_amount: number;
    deductible_tax_amount: number;
    period_end: Date;
    user_id?: number;
  }) {
    const generated = Math.max(0, Number(data.generated_tax_amount || 0));
    const deductible = Number(data.deductible_tax_amount || 0);

    const declaring = data.accounting_entity_id
      ? await this.prisma.withoutScope().accounting_entities.findFirst({
          where: {
            id: data.accounting_entity_id,
            organization_id: data.organization_id,
            is_active: true,
          },
          select: { id: true },
        })
      : await this.fiscal_scope_service.resolveAccountingEntityForFiscal({
          organization_id: data.organization_id,
          store_id: data.store_id,
        });

    // QUI-1451 — lo que esta declaración toma de los libros de las tiendas.
    const stores = declaring ? await this.vatStoreBooks(data, declaring.id) : [];
    // Sin IVA que liquidar (período sin ventas ni compras gravadas): nada que
    // contabilizar. createAutoEntry igual descartaría (<2 líneas), pero salimos
    // temprano para no emitir un warning ruidoso.
    if (stores.length === 0 && generated <= 0 && deductible === 0) {
      this.logger.warn(
        `Skipping VAT settlement for declaration #${data.declaration_id}: generado=0 y descontable=0`,
      );
      return null;
    }

    const cents = (value: number) => Math.round(value * 100) / 100;
    const own = {
      generated: cents(stores.reduce((left, book) => left - book.generated, generated)),
      deductible: cents(stores.reduce((left, book) => left - book.deductible, deductible)),
      // Lo que cada tienda pasa es lo que aquí se le cobra (o se le reconoce).
      moved: stores.flatMap((book) => book.moved.map((amount) => -amount)),
    };
    let store_error: unknown;
    for (const book of stores) {
      try {
        await this.settleVatBook(data, book);
      } catch (error) {
        // Queda en la bandeja de esa tienda; los demás libros se liquidan igual.
        store_error ??= error;
      }
    }
    const entry = await this.settleVatBook(data, {
      entity_id: declaring?.id,
      store_id: data.store_id,
      is_store: false,
      ...own,
    });
    if (store_error) throw store_error;
    return entry;
  }

  /**
   * QUI-1451 — la declaración de la organización incluye lo que sus tiendas
   * facturaron antes del cambio de modo, y ese IVA está en el libro de cada una.
   * Ahí se cancela, y su neto pasa al libro que declara y paga.
   */
  private async vatStoreBooks(
    data: { declaration_id: number; organization_id: number; store_id?: number },
    declaring_entity_id: number,
  ): Promise<VatBook[]> {
    // La declaración de una tienda es solo de ella.
    if (data.store_id != null) return [];
    const db = this.prisma.withoutScope();
    const shares = await vatSharesOfStoreBooks(db, {
      organization_id: data.organization_id,
      declaration_id: data.declaration_id,
      accounting_entity_id: declaring_entity_id,
    });
    // Un libro que ya se liquidó y ahora no tiene nada también se corrige.
    const settled = await db.accounting_entries.findMany({
      where: {
        organization_id: data.organization_id,
        source_type: 'vat_declaration',
        source_id: data.declaration_id,
        accounting_entity_id: {
          not: null,
          notIn: [declaring_entity_id, ...shares.map((share) => share.entity_id)],
        },
      },
      select: { accounting_entity_id: true, store_id: true },
    });
    return [
      ...shares,
      ...settled.map((entry) => ({
        entity_id: entry.accounting_entity_id!,
        store_id: entry.store_id ?? undefined,
        generated: 0,
        deductible: 0,
      })),
    ].map((share) => ({
      ...share,
      is_store: true,
      moved: [-Math.round((share.generated - share.deductible) * 100) / 100],
    }));
  }

  /** Fecha del asiento en el libro de una tienda: si ese mes ya se cerró, hoy. */
  private async vatBookDate(
    data: { organization_id: number; period_end: Date },
    accounting_entity_id: number,
  ): Promise<Date | undefined> {
    const closed = await findClosedPeriodCovering(this.prisma.withoutScope(), {
      organization_id: data.organization_id,
      accounting_entity_id,
      date: data.period_end,
    });
    return closed ? undefined : data.period_end;
  }

  /** Liquida (o corrige) lo que una declaración de IVA tiene en un libro. */
  private async settleVatBook(
    data: {
      declaration_id: number;
      organization_id: number;
      accounting_entity_id?: number;
      period_end: Date;
      user_id?: number;
    },
    book: Omit<VatBook, 'entity_id'> & { entity_id?: number },
  ) {
    const { generated, deductible, moved, store_id } = book;
    const amounts = {
      organization_id: data.organization_id,
      store_id,
      generated,
      deductible,
      moved,
      reversed: false,
    };
    const target = {
      source_id: data.declaration_id,
      organization_id: data.organization_id,
      store_id,
      entry_date: book.is_store
        ? await this.vatBookDate(data, book.entity_id!)
        : data.period_end,
      user_id: data.user_id,
      ...(book.is_store && { one_per_store: true as const }),
    };

    // 2b — Reconciliación por re-aprobación tras recálculo. Con la misma clave de
    // idempotencia que usa createAutoEntry, buscamos una liquidación previa de
    // ESTA declaración en este libro. Si existe y sus montos difieren de los
    // actuales, la declaración se recalculó entre el rechazo y la re-aprobación →
    // posteamos una corrección append-only en vez de dejar los montos viejos.
    if (book.entity_id) {
      // Sin scope: ese libro puede no ser el vigente (QUI-1451).
      const previous = await this.prisma.withoutScope().accounting_entries.findFirst({
        where: {
          organization_id: data.organization_id,
          source_type: 'vat_declaration',
          source_id: data.declaration_id,
          accounting_entity_id: book.entity_id,
        },
        select: {
          id: true,
          accounting_entry_lines: {
            select: {
              description: true,
              debit_amount: true,
              credit_amount: true,
              account: { select: { code: true } },
            },
          },
        },
      });

      if (previous) {
        // r7 H5: the OLD amounts come from the lines of the original entry by
        // their ROLE (description written by buildVatSettlementLines), never
        // by the code the mapping resolves to today: the merchant may have
        // changed it, or the original line may sit in the suspense account.
        const net = (...descriptions: string[]) =>
          previous.accounting_entry_lines
            .filter((l) => descriptions.includes(l.description ?? ''))
            .reduce(
              (sum, l) => sum + Number(l.debit_amount ?? 0) - Number(l.credit_amount ?? 0),
              0,
            );
        const differs = (left: number, right: number) => Math.abs(left - right) > 0.001;
        const changed =
          differs(net(VAT_SETTLEMENT_LINE.generated), generated) ||
          differs(-net(VAT_SETTLEMENT_LINE.deductible), deductible) ||
          differs(
            net(VAT_SETTLEMENT_LINE.moved_in, VAT_SETTLEMENT_LINE.moved_out),
            moved.reduce((sum, amount) => sum + amount, 0),
          );

        if (changed) {
          // Corrección append-only: neto = (-viejo) + (nuevo). r7 H5: «-viejo»
          // es el ESPEJO de las líneas contabilizadas (mismas cuentas, lados
          // invertidos), así cancela el saldo donde quedó aunque el mapeo haya
          // cambiado. Cada mitad cuadra por separado, así que la corrección
          // cuadra y createAutoEntry la acepta.
          const reverse_old = mirrorPostedLines(
            previous.accounting_entry_lines,
            'Reversa liquidación de IVA anterior',
          );
          const apply_new = await this.buildVatSettlementLines(amounts);

          return this.createAutoEntry({
            ...target,
            source_type: 'vat_declaration_correction',
            accounting_entity_id: book.entity_id,
            description: `Corrección liquidación de IVA — declaración #${data.declaration_id}`,
            lines: [...reverse_old, ...apply_new],
          });
        }
        // Montos iguales (re-aprobación sin recálculo): caemos al camino normal,
        // que deduplica por 'vat_declaration' y devuelve el asiento existente
        // completo — preservando el contrato de retorno previo a 2b.
      }
    }

    // Primera liquidación (o re-aprobación con montos idénticos): postear la
    // liquidación normal. createAutoEntry deduplica si ya existe.
    return this.createAutoEntry({
      ...target,
      source_type: 'vat_declaration',
      accounting_entity_id: book.is_store ? book.entity_id : data.accounting_entity_id,
      description: `Liquidación de IVA — declaración #${data.declaration_id}`,
      lines: await this.buildVatSettlementLines(amounts),
    });
  }

  /**
   * F5 (paso 18) — Reversa de la liquidación de IVA al ANULAR/RECHAZAR una
   * declaración `vat` ya liquidada. Postea el asiento ESPEJO exacto de
   * onVatSettlement (intercambia DR↔CR):
   *
   *   CR 240802  IVA Generado por Ventas       (por el generado)
   *   DR 240804  IVA Descontable en Compras    (por el descontable)
   *   ── neto ──
   *   DR 240810  IVA por Pagar - Liquidación   (si generado > descontable)
   *   CR 135520  Saldo a Favor en IVA          (si descontable > generado)
   *
   * Sólo reversa si existe la liquidación original (source_type='vat_declaration',
   * mismo source_id/entidad): si la declaración nunca se aprobó (nunca se
   * liquidó), no hay nada que reversar y se omite en silencio (log warn).
   *
   * Si el período de la liquidación YA está cerrado, createAutoEntry rechaza el
   * espejo con FISCAL_PERIOD_CLOSED (el espejo se fecha en `period_end`); en ese
   * caso se exige un período correctivo — la reversa NO se fuerza sobre un mes
   * cerrado.
   *
   * Idempotente por (organization_id, source_type='vat_declaration_reversal',
   * source_id=declaration_id, accounting_entity_id).
   */
  async onVatSettlementReversed(data: {
    declaration_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    generated_tax_amount: number;
    deductible_tax_amount: number;
    period_end: Date;
    user_id?: number;
  }) {
    // Resolver la entidad contable de la liquidación original (misma resolución
    // que createAutoEntry usa como clave de idempotencia) para localizarla.
    const accounting_entity = data.accounting_entity_id
      ? await this.prisma.withoutScope().accounting_entities.findFirst({
          where: {
            id: data.accounting_entity_id,
            organization_id: data.organization_id,
            is_active: true,
          },
          select: { id: true },
        })
      : await this.fiscal_scope_service.resolveAccountingEntityForFiscal({
          organization_id: data.organization_id,
          store_id: data.store_id,
        });

    if (!accounting_entity) {
      this.logger.warn(
        `Skipping VAT settlement reversal for declaration #${data.declaration_id}: no se pudo resolver la entidad contable`,
      );
      return null;
    }

    // QUI-1451 — los libros de las tiendas que esta declaración liquidó.
    const store_books =
      data.store_id == null
        ? await this.prisma.withoutScope().accounting_entries.findMany({
            where: {
              organization_id: data.organization_id,
              source_type: 'vat_declaration',
              source_id: data.declaration_id,
              accounting_entity_id: { not: accounting_entity.id },
              accounting_entity: { store_id: { not: null } },
            },
            select: { accounting_entity_id: true, store_id: true },
          })
        : [];
    let store_error: unknown;
    for (const book of store_books) {
      try {
        const entity_id = book.accounting_entity_id!;
        const lines = await this.postedVatMirror(data, entity_id);
        if (lines.length === 0) continue;
        await this.createAutoEntry({
          source_type: 'vat_declaration_reversal',
          source_id: data.declaration_id,
          organization_id: data.organization_id,
          store_id: book.store_id ?? undefined,
          accounting_entity_id: entity_id,
          entry_date: await this.vatBookDate(data, entity_id),
          description: `Reversa liquidación de IVA — declaración #${data.declaration_id}`,
          lines,
          user_id: data.user_id,
          one_per_store: true,
        });
      } catch (error) {
        store_error ??= error;
      }
    }

    // Sólo reversar si la liquidación original fue posteada. Si la declaración
    // nunca se aprobó (no hay asiento vat_declaration), no hay nada que reversar.
    // Sin scope: se liquidó en un libro que puede no ser ya el vigente (QUI-1451).
    const original = await this.prisma.withoutScope().accounting_entries.findFirst({
      where: {
        organization_id: data.organization_id,
        source_type: 'vat_declaration',
        source_id: data.declaration_id,
        accounting_entity_id: accounting_entity.id,
      },
      select: { id: true },
    });
    if (!original) {
      this.logger.warn(
        `Skipping VAT settlement reversal for declaration #${data.declaration_id}: no existe liquidación original que reversar`,
      );
      if (store_error) throw store_error;
      return null;
    }

    let lines = await this.postedVatMirror(data, accounting_entity.id);
    if (lines.length === 0) {
      const generated = Math.max(0, Number(data.generated_tax_amount || 0));
      const deductible = Number(data.deductible_tax_amount || 0);
      lines = await this.buildVatSettlementLines({
        organization_id: data.organization_id,
        store_id: data.store_id,
        generated,
        deductible,
        moved: [],
        reversed: true,
      });
    }

    const entry = await this.createAutoEntry({
      source_type: 'vat_declaration_reversal',
      source_id: data.declaration_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      accounting_entity_id: accounting_entity.id,
      entry_date: data.period_end,
      description: `Reversa liquidación de IVA — declaración #${data.declaration_id}`,
      lines,
      user_id: data.user_id,
    });
    if (store_error) throw store_error;
    return entry;
  }

  /**
   * r7 H5: the reversal is the mirror of what was POSTED for this declaration
   * (the settlement and its correction, if any) in that book, on the same
   * accounts: it cancels the balance where it sits even if the mapping changed
   * since or a line went to the suspense account.
   */
  private async postedVatMirror(
    data: { organization_id: number; declaration_id: number },
    accounting_entity_id: number,
  ): Promise<(AutoEntryLine | null)[]> {
    const posted = await this.prisma.withoutScope().accounting_entry_lines.findMany({
      where: {
        entry: {
          organization_id: data.organization_id,
          source_type: { in: ['vat_declaration', 'vat_declaration_correction'] },
          source_id: data.declaration_id,
          accounting_entity_id,
          status: { not: 'voided' },
        },
      },
      select: {
        debit_amount: true,
        credit_amount: true,
        account: { select: { code: true } },
      },
    });
    return mirrorPostedLines(posted, 'Reversa liquidación de IVA');
  }


  /**
   * Construye las 2-3 líneas de la liquidación de IVA (o su espejo). En modo
   * normal: DR 240802 (generado) / CR 240804 (descontable) + neto → CR 240810
   * (a pagar) o DR 135520 (a favor). En modo `reversed` intercambia TODOS los
   * lados (DR↔CR) para producir el asiento espejo exacto. El asiento SIEMPRE
   * cuadra: SUM(debit) === SUM(credit) (invariante también validada por
   * createAutoEntry con tolerancia 0.001).
   */
  private async buildVatSettlementLines(params: {
    organization_id: number;
    store_id?: number;
    generated: number;
    deductible: number;
    /** Neto que llega de otros libros (+) o sale hacia el que declara (−). */
    moved: number[];
    reversed: boolean;
  }): Promise<(AutoEntryLine | null)[]> {
    const {
      organization_id,
      store_id,
      generated,
      deductible,
      moved,
      reversed,
    } = params;
    const balance =
      Math.round(
        moved.reduce((sum, amount) => sum + amount, generated - deductible) * 100,
      ) / 100;
    const lines: (AutoEntryLine | null)[] = [];

    // IVA generado: normal DR 240802; reversed CR 240802. En un libro puede ser
    // negativo (solo notas crédito): el lado contrario.
    if (generated !== 0) {
      const amount = Math.abs(generated);
      const on_debit = reversed !== generated > 0;
      lines.push(
        await this.resolveAccountLine(
          organization_id,
          'vat.declaration.settled.iva_generated',
          reversed
            ? `Reversa ${VAT_SETTLEMENT_LINE.generated}`
            : VAT_SETTLEMENT_LINE.generated,
          on_debit ? amount : 0,
          on_debit ? 0 : amount,
          store_id,
        ),
      );
    }

    // IVA descontable: normal CR 240804; reversed DR 240804. Si es negativo,
    // los lados se invierten: un asiento no lleva valores negativos.
    if (deductible !== 0) {
      const amount = Math.abs(deductible);
      const on_debit = reversed === (deductible > 0);
      lines.push(
        await this.resolveAccountLine(
          organization_id,
          'vat.declaration.settled.iva_deductible',
          reversed
            ? `Reversa ${VAT_SETTLEMENT_LINE.deductible}`
            : VAT_SETTLEMENT_LINE.deductible,
          on_debit ? amount : 0,
          on_debit ? 0 : amount,
          store_id,
        ),
      );
    }

    // QUI-1451 — neto entre el libro de una tienda y el que declara: lo que llega
    // se le cobra a la tienda (132005); lo que sale se le debe a la organización.
    for (const net of moved) {
      if (net === 0) continue;
      const amount = Math.abs(net);
      const on_debit = reversed !== net > 0;
      const description =
        net > 0 ? VAT_SETTLEMENT_LINE.moved_in : VAT_SETTLEMENT_LINE.moved_out;
      lines.push(
        await this.resolveAccountLine(
          organization_id,
          net > 0
            ? 'intercompany_transfer.shipped.receivable'
            : 'intercompany_transfer.received.payable',
          reversed ? `Reversa ${description}` : description,
          on_debit ? amount : 0,
          on_debit ? 0 : amount,
          store_id,
        ),
      );
    }

    // Neto a pagar (balance>0): normal CR 240810; reversed DR 240810.
    // Neto a favor (balance<0): normal DR 135520; reversed CR 135520.
    if (balance > 0.001) {
      lines.push(
        await this.resolveAccountLine(
          organization_id,
          'vat.declaration.settled.vat_payable',
          reversed
            ? `Reversa ${VAT_SETTLEMENT_LINE.payable}`
            : VAT_SETTLEMENT_LINE.payable,
          reversed ? balance : 0,
          reversed ? 0 : balance,
          store_id,
        ),
      );
    } else if (balance < -0.001) {
      const favor = -balance;
      lines.push(
        await this.resolveAccountLine(
          organization_id,
          'vat.declaration.settled.vat_favor',
          reversed
            ? `Reversa ${VAT_SETTLEMENT_LINE.favor}`
            : VAT_SETTLEMENT_LINE.favor,
          reversed ? 0 : favor,
          reversed ? favor : 0,
          store_id,
        ),
      );
    }

    return lines;
  }

  // ===================================================================
  // Plan Despacho Economía — FASE 5 paso 17.
  // dispatch_route.settlement: reconocimiento del costo del transportador.
  // Se ejecuta DESPUÉS de que el listener externo (settle-listener.ts) haya
  // creado la CxP y la CxP haya disparado `ap.payment_registered` para
  // contabilizar el pago. Aquí sólo se reconoce el devengo del costo
  // (DR 523550 / CR 2205 — neto de retención).
  // ===================================================================
  async onDispatchRouteSettlement(data: {
    route_id: number;
    route_number?: string;
    organization_id: number;
    store_id: number;
    transporter_supplier_id: number | null;
    gross_cost: number;
    /** Importe ya pagado (neto) — persistido por el listener externo. */
    net_amount?: number;
    settlement_type: 'per_delivery' | 'per_route';
    user_id?: number;
    /** Snapshot del proveedor para el asiento. */
    supplier?: { id: number; name?: string; tax_id?: string };
  }) {
    const supplier_third_party: AutoEntryThirdParty | undefined = data.supplier
      ? {
          id: data.supplier.id,
          type: 'supplier',
          name: data.supplier.name,
          tax_id: data.supplier.tax_id,
        }
      : data.transporter_supplier_id
        ? {
            id: data.transporter_supplier_id,
            type: 'supplier',
          }
        : undefined;

    const gross = Math.max(0, Number(data.gross_cost || 0));
    const net = Math.max(0, Number(data.net_amount ?? gross));

    const lines: (AutoEntryLine | null)[] = await Promise.all([
      // DR: costo del transporte (523550) por el gross.
      this.resolveAccountLine(
        data.organization_id,
        'dispatch_route.settlement.transport_cost',
        `Costo transporte${data.route_number ? ` - Ruta ${data.route_number}` : ''}`,
        gross,
        0,
        data.store_id,
      ),
      // CR: CxP al transportador por el neto (gross - retención, ya gestionada
      // por el listener externo que ejecuta la CxP completa). En el FASE 5 v1
      // emitimos el evento y la CxP se paga de inmediato vía
      // ap.payment.registered (CR 2205). Aquí sólo dejamos el devengo.
      this.resolveAccountLine(
        data.organization_id,
        'dispatch_route.settlement.accounts_payable',
        `CXP transportador${data.route_number ? ` - Ruta ${data.route_number}` : ''}`,
        0,
        net,
        data.store_id,
        supplier_third_party,
      ),
    ]);

    return this.createAutoEntry({
      source_type: 'dispatch_route.settlement',
      source_id: data.route_id,
      organization_id: data.organization_id,
      store_id: data.store_id,
      description: `Liquidación transporte - Ruta ${data.route_number ?? data.route_id}`,
      lines,
      user_id: data.user_id,
    });
  }
}
