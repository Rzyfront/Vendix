/**
 * QUI-1330 — cuenta contable sugerida para cada concepto. El número solo no
 * basta: en un plan Decreto 2650, 135510 es el anticipo de ICA y no la
 * retención en la fuente. La cuenta tiene que llamarse como el concepto; si no
 * hay una clara, no se sugiere ninguna y elige la persona.
 */
import {
  MatchableAccount,
  SystemAccountMeaning,
  findEquivalentAccount,
  matchMeaning,
} from '../../../../common/services/data/system-account-meanings.data';
import { AdjustmentConcept } from './statement-causes.util';

interface AccountMeaning extends SystemAccountMeaning {
  /** Con estas palabras es otro concepto, aunque el resto coincida. */
  except?: RegExp;
}

const asset = { account_type: 'asset', nature: 'debit' } as const;
const expense = { account_type: 'expense', nature: 'debit' } as const;
const revenue = { account_type: 'revenue', nature: 'credit' } as const;

const FEES: AccountMeaning[] = [
  { ...expense, code: '530515', names: ['Comisiones'] },
  { ...expense, code: '530505', names: ['Gastos bancarios'] },
];

/** En orden de preferencia: nombre del PUC de Vendix y del Decreto 2650. */
const MEANINGS: Record<AdjustmentConcept, AccountMeaning[]> = {
  bank_fee: FEES,
  card_fee: FEES,
  // Descontable o gasto según la tienda: lo decide la persona.
  bank_fee_vat: [],
  gmf: [
    {
      ...expense,
      code: '530530',
      names: [
        'Gravamen movimientos financieros',
        'Gravamen a los movimientos financieros',
        '4x1000',
        '4 x 1000',
        '4 por mil',
        'Cuatro por mil',
        'GMF',
      ],
    },
  ],
  interest_income: [
    { ...revenue, code: '421005', names: ['Intereses'] },
    { ...revenue, code: '421010', names: ['Rendimientos financieros'] },
  ],
  interest_expense: [{ ...expense, code: '530520', names: ['Intereses'] }],
  withholding_source: [
    {
      ...asset,
      code: '135510',
      names: [
        'Retención en la fuente',
        'Retención en la fuente a favor',
        'Retefuente',
      ],
      except: /\b(?:rete)?(?:iva|ica)\b|ventas|industria/i,
    },
  ],
  withholding_vat: [
    {
      ...asset,
      code: '135515',
      names: [
        'IVA retenido',
        'Impuesto a las ventas retenido',
        'Retención de IVA',
        'Reteiva',
      ],
    },
  ],
  withholding_ica: [
    {
      ...asset,
      code: '135517',
      names: [
        'ICA retenido',
        'Impuesto de industria y comercio retenido',
        'Retención de ICA',
        'Reteica',
      ],
    },
  ],
  transfer: [],
  recorded_expense: [],
  rounding: [
    {
      ...expense,
      code: '530595',
      names: ['Otros gastos financieros', 'Otros financieros'],
      parent_names: ['Financieros'],
    },
    {
      ...expense,
      code: '539595',
      names: ['Otros gastos no operacionales', 'Otros gastos diversos'],
      parent_names: ['Gastos diversos'],
    },
  ],
  other: [],
};
/** Un redondeo a favor es un ingreso, no un gasto. */
const ROUNDING_INCOME: AccountMeaning[] = [
  { ...revenue, code: '429505', names: ['Aprovechamientos'] },
  { ...revenue, code: '429510', names: ['Otros ingresos no operacionales'] },
];

const meaningsOf = (concept: AdjustmentConcept, cents: number) =>
  concept === 'rounding' && cents > 0 ? ROUNDING_INCOME : MEANINGS[concept];

/** Cuentas de 4 dígitos donde puede estar la de cada concepto. */
export const ADJUSTMENT_ACCOUNT_PREFIXES = [
  ...new Set(
    [...Object.values(MEANINGS), ROUNDING_INCOME].flatMap((items) =>
      items.map((item) => item.code.slice(0, 4)),
    ),
  ),
];

/**
 * La cuenta del plan que corresponde al concepto. Primero el número esperado,
 * si se llama como debe; después, la única con ese nombre en el mismo grupo.
 */
export function suggestAccount<T extends MatchableAccount>(
  concept: AdjustmentConcept,
  cents: number,
  plan: readonly T[],
): T | null {
  const meanings = meaningsOf(concept, cents).map((meaning) => ({
    meaning,
    accounts: plan.filter((account) => !meaning.except?.test(account.name)),
  }));
  for (const { meaning, accounts } of meanings) {
    const found = accounts.find(
      (account) =>
        account.code === meaning.code && matchMeaning(meaning, account).ok,
    );
    if (found) return found;
  }
  for (const { meaning, accounts } of meanings) {
    const found = findEquivalentAccount(meaning, accounts, meaning.code);
    if (found) return found;
  }
  return null;
}
