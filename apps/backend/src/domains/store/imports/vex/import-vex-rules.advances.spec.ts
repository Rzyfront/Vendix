import type { ImportDecisionView } from '../contracts/imports-contract';
import { answerHandoffReason, answeredInChat } from './import-vex-rules';

/** u6-09 (§18.6.1): Vex never answers whether the balance already brings the customer advances. */
describe('u6-09 · Vex y la tarjeta de anticipos', () => {
  it('es contable: el chat la lleva al Importador, también si su impacto llegara bajo', () => {
    for (const impact of ['high', 'low'] as const) {
      const card = {
        id: '1', table_id: null, kind: 'opening_includes_advances', impact, suggested: 'wallets', status: 'open', chosen: null,
        options: [{ value: 'wallets', label: 'Sí' }, { value: 'none', label: 'No' }], requires_typed_confirmation: false,
      } as unknown as ImportDecisionView;
      expect([answeredInChat(card), answerHandoffReason(card, 'wallets', []), answerHandoffReason(card, 'none', [])]).toEqual([false, 'accounting', 'accounting']);
    }
  });
});
