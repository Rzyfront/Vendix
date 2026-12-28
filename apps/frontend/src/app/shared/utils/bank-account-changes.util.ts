import { OTHER_BANK_CODE } from '@colombian-banks';
import type { BankAccountOption } from '../components/payment-collector/payment-collector.model';

/** Lo que se corrige de una cuenta desde Métodos de pago y la guía de pagos. */
export type BankAccountChanges = Partial<
  Pick<BankAccountOption, 'name' | 'bank_name' | 'bank_code' | 'account_number' | 'bre_b_key'>
>;

/** QUI-1461 — solo lo que cambió entre la cuenta guardada y lo que se ve en pantalla. */
export function bankAccountChanges(saved: BankAccountOption, next: BankAccountOption): BankAccountChanges {
  const differs = (field: keyof BankAccountChanges): boolean => (saved[field] ?? '') !== (next[field] ?? '');
  return {
    ...(differs('name') && { name: next.name?.trim() || next.bank_name }),
    ...((differs('bank_name') || differs('bank_code')) && {
      bank_name: next.bank_name,
      bank_code: next.bank_code || null,
    }),
    ...(differs('account_number') && { account_number: next.account_number }),
    ...(differs('bre_b_key') && { bre_b_key: next.bre_b_key?.trim() || null }),
  };
}

/**
 * Al dar de alta un número que ya existía, el servidor devuelve esa cuenta con
 * sus datos de antes: aquí queda con lo que la persona acaba de escribir. Lo
 * que dejó en blanco no borra nada.
 */
export function withTypedData(existing: BankAccountOption, typed: BankAccountOption): BankAccountOption {
  const isOther = (account: BankAccountOption): boolean => account.bank_code === OTHER_BANK_CODE;
  const sameBank = existing.bank_name === typed.bank_name && isOther(existing) === isOther(typed);
  return {
    ...existing,
    name: typed.name?.trim() || existing.name,
    ...(!sameBank && { bank_name: typed.bank_name, bank_code: typed.bank_code ?? null }),
    bre_b_key: typed.bre_b_key?.trim() || existing.bre_b_key,
  };
}
