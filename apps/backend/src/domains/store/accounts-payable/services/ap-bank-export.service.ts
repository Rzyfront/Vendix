import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { localCivil, resolveStoreTimezone } from '../../../../common/utils/store-timezone.util';
import { RequestContextService } from '../../../../common/context/request-context.service';

export interface ApBankExportItem {
  accounts_payable_id: number;
  supplier_name: string;
  document_number: string | null;
  amount: number;
  /** Referencia de la fila en el archivo; va en «Referencia bancaria» al registrar el pago. */
  reference: string;
}

export interface ApBankExportSkipped {
  accounts_payable_id: number;
  supplier_name: string;
  document_number: string | null;
  amount: number;
  reason: 'missing_bank_account';
}

export interface ApBankExportResult {
  filename: string;
  content: string;
  count: number;
  total_amount: number;
  batch_reference: string;
  items: ApBankExportItem[];
  skipped: ApBankExportSkipped[];
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

/** Campo CSV (RFC 4180): comillas si trae coma, comilla o salto de línea. */
export function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Centavos enteros para que el total del archivo sea la suma exacta de sus filas. */
function toCents(value: unknown): number {
  return Math.round(Number(value) * 100);
}

@Injectable()
export class ApBankExportService {
  constructor(private readonly prisma: StorePrismaService) {}

  /**
   * Archivo bancario genérico (CSV) con lo pendiente de pagar a proveedores.
   *
   * QUI-1113 (FQ8):
   * - Sin IDs internos: cada fila lleva una referencia de lote
   *   (`L<aammddhhmmss><nnn>`, hora local de la tienda; con segundos para que
   *   dos archivos del mismo minuto no repitan referencias) que el usuario copia en
   *   «Referencia bancaria» al registrar el pago, para cruzar banco y Vendix.
   * - Cuadra con los pagos: solo entran cuentas con saldo y con cuenta
   *   bancaria del proveedor (las demás se devuelven en `skipped`); el total
   *   es la suma exacta, en centavos, de las filas del archivo.
   * - Campos escapados: un nombre con coma ya no corre las columnas.
   *
   * Los formatos propios de cada banco van en una entrega aparte.
   */
  async generateBatchExport(
    params: { supplier_ids?: number[]; date_from?: string; date_to?: string },
    now: Date = new Date(),
  ): Promise<ApBankExportResult> {
    const where: any = { status: { in: ['open', 'partial', 'overdue'] } };

    if (params.supplier_ids?.length) {
      where.supplier_id = { in: params.supplier_ids };
    }

    if (params.date_from || params.date_to) {
      where.due_date = {};
      if (params.date_from) where.due_date.gte = new Date(params.date_from);
      if (params.date_to) where.due_date.lte = new Date(params.date_to);
    }

    const records = await this.prisma.accounts_payable.findMany({
      where,
      include: {
        supplier: {
          select: {
            id: true,
            name: true,
            tax_id: true,
            bank_name: true,
            bank_account_number: true,
            bank_account_type: true,
          },
        },
      },
      orderBy: [{ due_date: 'asc' }, { id: 'asc' }],
    });

    const store_id = RequestContextService.getStoreId();
    const timezone = store_id
      ? await resolveStoreTimezone(this.prisma, store_id)
      : 'America/Bogota';
    const local = localCivil(now, timezone);
    const stamp = `${pad(local.year % 100)}${pad(local.month)}${pad(local.day)}${pad(local.hour)}${pad(local.minute)}${pad(local.second)}`;
    const batch_reference = `L${stamp}`;

    const header =
      'supplier_name,tax_id,bank_name,account_number,account_type,amount,currency,due_date,document_number,reference';

    const items: ApBankExportItem[] = [];
    const skipped: ApBankExportSkipped[] = [];
    const rows: string[] = [];
    let total_cents = 0;

    for (const r of records) {
      const cents = toCents(r.balance);
      if (cents <= 0) continue;
      const supplier_name = r.supplier?.name || '';
      if (!r.supplier?.bank_account_number?.trim()) {
        skipped.push({
          accounts_payable_id: r.id,
          supplier_name,
          document_number: r.document_number ?? null,
          amount: cents / 100,
          reason: 'missing_bank_account',
        });
        continue;
      }

      const reference = `${batch_reference}${pad(items.length + 1, 3)}`;
      total_cents += cents;
      items.push({
        accounts_payable_id: r.id,
        supplier_name,
        document_number: r.document_number ?? null,
        amount: cents / 100,
        reference,
      });
      rows.push(
        [
          supplier_name,
          r.supplier?.tax_id || '',
          r.supplier?.bank_name || '',
          r.supplier?.bank_account_number || '',
          r.supplier?.bank_account_type || '',
          (cents / 100).toFixed(2),
          r.currency,
          r.due_date.toISOString().split('T')[0],
          r.document_number || '',
          reference,
        ]
          .map((v) => csvField(String(v)))
          .join(','),
      );
    }

    const content = [header, ...rows].join('\n');
    const filename = `pagos_proveedores_${batch_reference}.csv`;

    return {
      filename,
      content,
      count: items.length,
      total_amount: total_cents / 100,
      batch_reference,
      items,
      skipped,
    };
  }
}
