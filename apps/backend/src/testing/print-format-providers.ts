/**
 * QUI-1199 (P3) · One instance of every print data provider, for specs that
 * read their declared variables (`getAvailableTokens`). Their constructors
 * only store injected services, which these specs never reach.
 */
import { print_format_type_enum } from '@prisma/client';
import type { IDocumentDataProvider } from '../domains/store/print-formats/interfaces/document-data-provider.interface';
import { CashSessionCloseDataProvider } from '../domains/store/print-formats/providers/cash-session-close.provider';
import { CreditNoteDataProvider } from '../domains/store/print-formats/providers/credit-note.provider';
import { DispatchNoteDataProvider } from '../domains/store/print-formats/providers/dispatch-note.provider';
import { DispatchRouteDataProvider } from '../domains/store/print-formats/providers/dispatch-route.provider';
import { DispatchTicketDataProvider } from '../domains/store/print-formats/providers/dispatch-ticket.provider';
import { FiscalCreditNoteDataProvider } from '../domains/store/print-formats/providers/fiscal-credit-note.provider';
import { FiscalInvoiceDataProvider } from '../domains/store/print-formats/providers/fiscal-invoice.provider';
import { KitchenTicketDataProvider } from '../domains/store/print-formats/providers/kitchen-ticket.provider';
import { PosElectronicInvoiceDataProvider } from '../domains/store/print-formats/providers/pos-electronic-invoice.provider';
import { PosSaleTicketDataProvider } from '../domains/store/print-formats/providers/pos-sale-ticket.provider';
import { PurchaseOrderDataProvider } from '../domains/store/print-formats/providers/purchase-order.provider';
import { QuotationDataProvider } from '../domains/store/print-formats/providers/quotation.provider';
import { SalesOrderInvoiceDataProvider } from '../domains/store/print-formats/providers/sales-order-invoice.provider';
import { TransferNoteDataProvider } from '../domains/store/print-formats/providers/transfer-note.provider';
import { WithholdingEmployeeCertificateDataProvider } from '../domains/store/print-formats/providers/withholding-employee.provider';
import { WithholdingPracticedDataProvider } from '../domains/store/print-formats/providers/withholding-practiced.provider';
import { WithholdingSufferedDataProvider } from '../domains/store/print-formats/providers/withholding-suffered.provider';

type ProviderClass = new (...deps: never[]) => IDocumentDataProvider;

const PROVIDER_CLASSES: ProviderClass[] = [
  PosSaleTicketDataProvider,
  PosElectronicInvoiceDataProvider,
  SalesOrderInvoiceDataProvider,
  DispatchNoteDataProvider,
  QuotationDataProvider,
  CreditNoteDataProvider,
  PurchaseOrderDataProvider,
  TransferNoteDataProvider,
  FiscalInvoiceDataProvider,
  FiscalCreditNoteDataProvider,
  KitchenTicketDataProvider,
  DispatchTicketDataProvider,
  DispatchRouteDataProvider,
  WithholdingPracticedDataProvider,
  WithholdingSufferedDataProvider,
  WithholdingEmployeeCertificateDataProvider,
  CashSessionCloseDataProvider,
];

export function allPrintFormatProviders(): Map<print_format_type_enum, IDocumentDataProvider> {
  const providers = new Map<print_format_type_enum, IDocumentDataProvider>();
  for (const ProviderClass of PROVIDER_CLASSES) {
    const provider = new (ProviderClass as unknown as new () => IDocumentDataProvider)();
    providers.set(provider.formatType, provider);
  }
  return providers;
}
