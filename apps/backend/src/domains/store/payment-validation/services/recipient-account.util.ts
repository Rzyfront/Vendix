import { RequestContextService } from '../../../../common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { findAccountBank } from '../../accounting/bank-reconciliation/parsers/statement-bank.util';

/** Cuentas de un correo que avisa, y las que avisan a los demás de la tienda (QUI-1467). */
export interface SourceAccounts {
  own: readonly number[];
  others: readonly number[];
}

/** Sin banco reconocido, un número con forma de celular podría ser otra cuenta de billetera. */
const CELLPHONE = /^(?:57)?3\d{9}$/;

/**
 * QUI-1450 — para un banco cuyo aviso no dice a qué cuenta llegó el dinero
 * (Nequi): los últimos 4 dígitos de la ÚNICA cuenta activa de ese banco que ve
 * la tienda, si además es cuenta de destino del asistente. `null` si hay más de
 * una, si otra cuenta podría serlo o si ninguna sirve: lo decide una persona.
 *
 * Con `source` la pregunta es por ese correo: una cuenta que avisa a otro no
 * confunde. Una que no está en ningún correo sí, porque podría avisar a este.
 */
export async function onlyAccountOfBank(
  prisma: StorePrismaService,
  bankKey: string,
  destinationIds: readonly number[],
  source?: SourceAccounts,
): Promise<string | null> {
  const storeId = RequestContextService.getStoreId();
  if (!storeId || !destinationIds.length) return null;
  const organizationId = RequestContextService.getOrganizationId();
  // Misma visibilidad que la configuración del asistente (`assertBankAccounts`).
  const accounts: Array<{ id: number; account_number: string | null; bank_name: string | null; bank_code?: string | null }> =
    await prisma.bank_accounts.findMany({
      where: {
        status: 'active',
        OR: [
          { store_id: storeId },
          ...(organizationId ? [{ organization_id: organizationId, store_id: null, available_in_all_stores: true }] : []),
          { store_assignments: { some: { store_id: storeId } } },
        ],
      },
      select: { id: true, account_number: true, bank_name: true, bank_code: true },
    });
  const digits = (value: string | null) => String(value ?? '').replace(/\D/g, '');
  const possible = accounts.filter((account) => {
    if (source && !source.own.includes(account.id) && source.others.includes(account.id)) return false;
    const bank = findAccountBank(account);
    return bank ? bank.code === bankKey : CELLPHONE.test(digits(account.account_number));
  });
  const [only] = possible;
  if (possible.length !== 1 || !findAccountBank(only) || !destinationIds.includes(only.id)) return null;
  if (source && !source.own.includes(only.id)) return null;
  const number = digits(only.account_number);
  return number.length >= 4 ? number.slice(-4) : null;
}
