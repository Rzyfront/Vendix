import { Injectable } from '@nestjs/common';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

export interface PaymentCenterBankAccount {
  id: number;
  name: string;
  bank_name: string | null;
  /** Solo los últimos 4 dígitos: el número completo nunca sale de aquí. */
  last4: string | null;
}

/**
 * QUI-1197 — datos de apoyo del módulo Pagos con su propio permiso de ver
 * (no depende del permiso de contabilidad): cuentas bancarias activas
 * visibles para la tienda, para el filtro «Cuenta de destino» y las cuentas
 * de destino del asistente. Mismo criterio de visibilidad que la
 * configuración del asistente (`assertBankAccounts`).
 */
@Injectable()
export class PaymentCenterLookupService {
  constructor(private readonly prisma: StorePrismaService) {}

  async bankAccounts(): Promise<PaymentCenterBankAccount[]> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const organizationId = RequestContextService.getOrganizationId();
    const rows: Array<{ id: number; name: string; bank_name: string | null; account_number: string | null }> =
      await this.prisma.bank_accounts.findMany({
        where: {
          status: 'active',
          OR: [
            { store_id: storeId },
            ...(organizationId
              ? [{ organization_id: organizationId, store_id: null, available_in_all_stores: true }]
              : []),
            { store_assignments: { some: { store_id: storeId } } },
          ],
        },
        select: { id: true, name: true, bank_name: true, account_number: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: 200,
      });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      bank_name: row.bank_name ?? null,
      last4: String(row.account_number ?? '').trim().slice(-4) || null,
    }));
  }
}
