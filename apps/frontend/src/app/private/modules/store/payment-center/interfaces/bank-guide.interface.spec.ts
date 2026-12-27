import { AssistantSettings, AssistantTestResult } from './payment-assistant.interface';
import {
  BankGuideProgress,
  GUIDE_STEP,
  connectionOverview,
  guessMailProvider,
  noticeProblem,
  readyRequestedBanks,
} from './bank-guide.interface';

const NOW = new Date('2026-12-27T15:00:00Z').getTime();

const settings = (over: Partial<AssistantSettings> = {}): AssistantSettings =>
  ({
    enabled: true,
    notices_email_enabled: true,
    authorized_forwarder_email: 'pagos@gmail.com',
    last_notice_at: '2026-12-27T14:00:00Z',
    destination_bank_account_ids: [3],
    mailbox: { address: 'pagos-abc@in.example', rotated_at: '2026-12-01T00:00:00Z' },
    supported_banks: [
      { key: 'bancolombia', name: 'Bancolombia', status: 'active' },
      { key: 'nequi', name: 'Nequi', status: 'active' },
      { key: 'bbva', name: 'BBVA', status: 'coming_soon' },
    ],
    ...over,
  }) as AssistantSettings;

const guide = (over: Partial<BankGuideProgress> = {}): BankGuideProgress => ({
  bank: 'bancolombia',
  step: 5,
  mail_provider: 'gmail',
  alerts_ready: true,
  forwarding_confirmed: false,
  requested_banks: [],
  ...over,
});

const refused = (reason: string): AssistantTestResult => ({ state: 'discarded', reason, received_at: '2026-12-27T14:00:00Z' });

describe('Conectar mi banco · estado de la conexión (QUI-1447)', () => {
  it('a store that was already connected is connected, without ever opening the guide', () => {
    expect(connectionOverview(settings(), null, null, NOW)).toEqual(
      jasmine.objectContaining({ state: 'connected', label: 'Conectado', step: GUIDE_STEP.done }),
    );
  });

  it('names what is missing and the step that completes it', () => {
    const none = { last_notice_at: null };
    const cases: Array<[Partial<AssistantSettings>, Partial<BankGuideProgress>, string, number]> = [
      [{ destination_bank_account_ids: [] }, {}, 'Falta la cuenta', GUIDE_STEP.account],
      [{ authorized_forwarder_email: null }, {}, 'Falta el correo', GUIDE_STEP.mail],
      [none, {}, 'Falta confirmar Gmail', GUIDE_STEP.forwarding],
      [none, { mail_provider: 'outlook' }, 'Falta la regla de Outlook', GUIDE_STEP.forwarding],
      [none, { forwarding_confirmed: true }, 'Esperando el primer aviso', GUIDE_STEP.test],
    ];
    for (const [s, g, label, step] of cases) {
      expect(connectionOverview(settings(s), guide(g), null, NOW)).toEqual(jasmine.objectContaining({ label, step }));
    }
  });

  it('says since when notices stopped, and asks to connect again after changing the address', () => {
    expect(connectionOverview(settings({ last_notice_at: '2026-12-26T14:00:00Z' }), null, null, NOW).label).toBe('No llegan avisos desde ayer');
    expect(connectionOverview(settings({ last_notice_at: '2026-12-23T14:00:00Z' }), null, null, NOW).label).toBe('No llegan avisos desde hace 4 días');
    const rotated = settings({ mailbox: { address: 'pagos-new@in.example', rotated_at: '2026-12-27T14:30:00Z' } });
    expect(connectionOverview(rotated, guide(), null, NOW).label).toBe('Falta confirmar Gmail');
  });

  it('notices from another mail are not a working connection', () => {
    const latest: AssistantTestResult = {
      state: 'notice', notice_id: 1, bank: 'bancolombia', bank_name: 'Bancolombia', readable: true, trusted: false,
      untrusted_reason: 'forwarder_not_authorized', received_at: '2026-12-27T14:00:00Z',
    };
    expect(connectionOverview(settings(), null, latest, NOW)).toEqual(
      jasmine.objectContaining({ label: 'Los avisos no se aceptan', step: GUIDE_STEP.mail }),
    );
  });

  it('starts from the first step, or where the person left off', () => {
    const off = settings({ enabled: false });
    expect(connectionOverview(off, null, null, NOW)).toEqual(jasmine.objectContaining({ action: 'Conectar mi banco', step: 1 }));
    expect(connectionOverview(off, guide({ step: 3 }), null, NOW)).toEqual(jasmine.objectContaining({ action: 'Seguir conectando', step: 3 }));
  });

  it('explains a refused mail and how to fix it', () => {
    expect(noticeProblem(refused('manual_forward'))?.title).toContain('reenviado a mano');
    expect(noticeProblem(refused('bank_not_supported'))?.step).toBe(GUIDE_STEP.bank);
    expect(noticeProblem(refused('not_bank_sender'))?.fix).toContain('Redirigir a');
    expect(noticeProblem(refused('spam'))?.fix).toContain('spam');
    expect(noticeProblem(refused('manual'))).toBeNull();
    expect(noticeProblem({ state: 'waiting' })).toBeNull();
  });

  it('recognizes Gmail and Outlook, and asks for a company domain', () => {
    expect(guessMailProvider('A@Gmail.com')).toBe('gmail');
    expect(guessMailProvider('a@hotmail.com')).toBe('outlook');
    expect(guessMailProvider('a@tienda.example')).toBeNull();
  });

  it('tells when a requested bank can be connected', () => {
    expect(readyRequestedBanks(settings(), guide({ requested_banks: ['BBVA', 'Nequi'] }))).toEqual(['Nequi']);
  });
});
