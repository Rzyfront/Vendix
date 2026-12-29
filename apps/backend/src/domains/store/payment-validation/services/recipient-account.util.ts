import { RequestContextService } from '../../../../common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { findAccountBank } from '../../accounting/bank-reconciliation/parsers/statement-bank.util';

/** Cuentas de un correo que avisa, y las que avisan a los demás de sus tiendas (QUI-1467). */
export interface SourceAccounts {
  own: readonly number[];
  others: readonly number[];
  /** Todas las tiendas que atiende: la cuenta de cualquiera de ellas pudo recibir el dinero. */
  store_ids: readonly number[];
}

interface ReceivingAccount {
  id: number;
  account_number: string | null;
  bank_name: string | null;
  bank_code?: string | null;
}

/** Sin banco reconocido, un número con forma de celular podría ser otra cuenta de billetera. */
const CELLPHONE = /^(?:57)?3\d{9}$/;

const digits = (value: string | null) => String(value ?? '').replace(/\D/g, '');

/**
 * Las cuentas activas que pudieron recibir el dinero de un aviso de ese banco.
 *
 * Con `source` la pregunta es por ese correo y mira las cuentas de TODAS sus
 * tiendas: dos tiendas con su Nequi en el mismo correo son dos cuentas, aunque
 * cada una solo vea la suya. Una cuenta que avisa a otro correo no confunde. Una
 * que no está en ningún correo sí, porque podría avisar a este.
 */
export async function accountsThatMayReceive(
  prisma: StorePrismaService,
  bankKey: string,
  source?: SourceAccounts,
): Promise<ReceivingAccount[]> {
  const storeId = RequestContextService.getStoreId();
  if (!storeId) return [];
  const organizationId = RequestContextService.getOrganizationId();
  const stores = source?.store_ids.length ? { in: [...source.store_ids] } : storeId;
  // Misma visibilidad que la configuración del asistente (`assertBankAccounts`).
  const accounts: ReceivingAccount[] = await prisma.bank_accounts.findMany({
    where: {
      status: 'active',
      OR: [
        { store_id: stores },
        ...(organizationId ? [{ organization_id: organizationId, store_id: null, available_in_all_stores: true }] : []),
        { store_assignments: { some: { store_id: stores } } },
      ],
    },
    select: { id: true, account_number: true, bank_name: true, bank_code: true },
  });
  return accounts.filter((account) => {
    if (source && !source.own.includes(account.id) && source.others.includes(account.id)) return false;
    const bank = findAccountBank(account);
    return bank ? bank.code === bankKey : CELLPHONE.test(digits(account.account_number));
  });
}

/** Los últimos 4 de la única cuenta posible, si además es de destino. `null` con cualquier duda. */
export function provenLast4(
  possible: readonly ReceivingAccount[],
  destinationIds: readonly number[],
  source?: SourceAccounts,
): string | null {
  const [only] = possible;
  if (possible.length !== 1 || !findAccountBank(only) || !destinationIds.includes(only.id)) return null;
  if (source && !source.own.includes(only.id)) return null;
  const number = digits(only.account_number);
  return number.length >= 4 ? number.slice(-4) : null;
}

/**
 * QUI-1450 — para un banco cuyo aviso no dice a qué cuenta llegó el dinero
 * (Nequi): los últimos 4 dígitos de la ÚNICA cuenta activa de ese banco que pudo
 * recibirlo, si además es cuenta de destino del asistente. `null` si hay más de
 * una, si otra cuenta podría serlo o si ninguna sirve: lo decide una persona.
 */
export async function onlyAccountOfBank(
  prisma: StorePrismaService,
  bankKey: string,
  destinationIds: readonly number[],
  source?: SourceAccounts,
): Promise<string | null> {
  if (!destinationIds.length) return null;
  return provenLast4(await accountsThatMayReceive(prisma, bankKey, source), destinationIds, source);
}
