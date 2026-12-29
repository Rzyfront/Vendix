import { AssistantSettings, AssistantTestResult } from './payment-assistant.interface';
import {
  BankGuideProgress,
  GUIDE_STEP,
  connectionOverview,
  currentProblem,
  guessMailProvider,
  hasAccountOfBank,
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
  changed_at: null,
  accepted_at: null,
  bank_accepted_at: null,
  bank_accepted_id: null,
  refused: null,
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

  it('a mail of the list that forwards to this address is named as such', () => {
    const g = guide({ refused: { reason: 'other_mailbox', received_at: '2026-12-27T14:00:00Z' } });
    expect(currentProblem(g, null)).toEqual(jasmine.objectContaining({ title: 'Llegó un aviso de otro correo de tu lista', step: null }));
  });

  it('a refused notice still counts after a discarded mail, until the connection is corrected', () => {
    const at = '2026-12-27T14:00:00Z';
    const g = guide({ accepted_at: '2026-12-27T10:00:00Z', refused: { reason: 'forwarder_not_authorized', received_at: at } });
    expect(connectionOverview(settings(), g, refused('spam'), NOW).label).toBe('Los avisos no se aceptan');
    expect(currentProblem(g, refused('spam'))?.step).toBe(GUIDE_STEP.mail);
    const fixed = guide({ changed_at: '2026-12-27T14:10:00Z', forwarding_confirmed: true });
    expect(connectionOverview(settings(), fixed, null, NOW).label).toBe('Esperando el primer aviso');
    expect(currentProblem(fixed, refused('manual_forward'))).toBeNull();
  });

  it('a refused notice from before a newer accepted one no longer counts', () => {
    const latest: AssistantTestResult = {
      state: 'notice', notice_id: 1, bank: 'bancolombia', bank_name: 'Bancolombia', readable: true, trusted: false,
      untrusted_reason: 'unsigned', received_at: '2026-12-27T13:00:00Z',
    };
    const g = guide({ accepted_at: '2026-12-27T14:00:00Z' });
    expect(connectionOverview(settings(), g, latest, NOW).label).toBe('Conectado');
    expect(currentProblem(g, latest)).toBeNull();
  });

  it('a bank whose signature cannot be checked yet is not a refusal', () => {
    const latest: AssistantTestResult = {
      state: 'notice', notice_id: 1, bank: 'nequi', bank_name: 'Nequi', readable: true, trusted: false,
      untrusted_reason: 'signer_pending', received_at: '2026-12-27T14:00:00Z',
    };
    const g = guide({ bank: 'nequi', accepted_at: '2026-12-27T14:00:00Z' });
    expect(connectionOverview(settings(), g, latest, NOW).label).toBe('Conectado');
    expect(currentProblem(g, latest)).toBeNull();
  });

  it('the account of another bank does not complete the step, one with an unknown bank name does', () => {
    const account = (bank_name: string) =>
      settings({ destination_accounts: [{ id: 3, name: 'Principal', bank_name, last4: '1234' }] } as Partial<AssistantSettings>);
    expect(hasAccountOfBank(account('Bancolombia'), 'nequi')).toBeFalse();
    expect(hasAccountOfBank(account('Bancolombia'), 'bancolombia')).toBeTrue();
    expect(hasAccountOfBank(account('Nombre del titular'), 'nequi')).toBeTrue();
    // «Otro» is never compared, even if its text names a bank (QUI-1461).
    const other = { id: 3, name: 'Principal', bank_name: 'Bancolombia Panamá', bank_code: 'otro', last4: '1234' };
    expect(hasAccountOfBank(settings({ destination_accounts: [other] }), 'nequi')).toBeTrue();
  });

  it('a closed account does not count as chosen', () => {
    const chosen = (available: boolean) =>
      settings({ destination_accounts: [{ id: 3, name: 'Principal', bank_name: 'Bancolombia', last4: '1234', available }] });
    expect(connectionOverview(chosen(false), null, null, NOW)).toEqual(
      jasmine.objectContaining({ label: 'Falta la cuenta', step: GUIDE_STEP.account }),
    );
    expect(hasAccountOfBank(chosen(false), 'bancolombia')).toBeFalse();
    expect(connectionOverview(chosen(true), null, null, NOW).label).toBe('Conectado');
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
