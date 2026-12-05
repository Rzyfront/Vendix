/// <reference types="jest" />
import { SubscriptionEmailTemplates } from './subscription-emails';

describe('SubscriptionEmailTemplates.apiPlanExpiry', () => {
  const base = {
    storeName: 'Panadería El Trigal',
    storeTaxId: '900123456-7',
    cutoffAt: 'miércoles, 5 de agosto de 2026, 3:00 p. m.',
    renewUrl: 'https://app.vendix.test/admin/subscriptions/stores/12',
  };

  it.each([
    ['7d', 'Faltan 7 días'],
    ['3d', 'Faltan 3 días'],
    ['1d', 'Falta 1 día'],
  ] as const)('subject and body for %s', (kind, fragment) => {
    const tpl = SubscriptionEmailTemplates.apiPlanExpiry({ ...base, kind });
    expect(tpl.subject).toContain(fragment);
    expect(tpl.subject).toContain(base.storeName);
    for (const out of [tpl.html, tpl.text]) {
      expect(out).toContain(base.storeName);
      expect(out).toContain(base.storeTaxId);
      expect(out).toContain(base.cutoffAt);
      expect(out).toContain(base.renewUrl);
      expect(out).toContain('deja de emitir');
    }
  });

  it('cutoff says the emission stopped today', () => {
    const tpl = SubscriptionEmailTemplates.apiPlanExpiry({
      ...base,
      kind: 'cutoff',
    });
    expect(tpl.subject).toBe(
      `La emisión de ${base.storeName} se detuvo hoy`,
    );
    expect(tpl.html).toContain(base.renewUrl);
    expect(tpl.text).toContain(base.cutoffAt);
  });

  it('has no emojis', () => {
    const tpl = SubscriptionEmailTemplates.apiPlanExpiry({ ...base, kind: '1d' });
    expect(tpl.subject + tpl.html + tpl.text).not.toMatch(
      /[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}]/u,
    );
  });
});
