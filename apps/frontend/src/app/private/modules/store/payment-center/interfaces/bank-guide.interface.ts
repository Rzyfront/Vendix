import { OTHER_BANK_CODE } from '@colombian-banks';
import { AssistantSettings, AssistantTestResult, DISCARD_REASON_TEXT } from './payment-assistant.interface';

/** QUI-1447 · Paso a paso «Conectar mi banco» (`store/payment-center/assistant/bank-guide`). */

export const BANK_GUIDE_ROUTE = '/admin/payments/connect-bank';
/** Query param with the step to open. */
export const BANK_GUIDE_STEP_PARAM = 'paso';
/** Query param with the mail being connected; without it, the first one. */
export const BANK_GUIDE_SOURCE_PARAM = 'correo';

export type MailProvider = 'gmail' | 'outlook' | 'other';

export interface BankGuideProgress {
  bank: string | null;
  step: number | null;
  mail_provider: MailProvider | null;
  alerts_ready: boolean;
  forwarding_confirmed: boolean;
  requested_banks: string[];
  /** When the connection was corrected: mails from before no longer tell how it is. */
  changed_at: string | null;
  /** Latest accepted notice, of any bank and of the chosen one. */
  accepted_at: string | null;
  bank_accepted_at: string | null;
  /** That notice of the chosen bank, to show it in the test. */
  bank_accepted_id: number | null;
  /** The latest notice of the bank was not accepted. */
  refused: { reason: string; received_at: string } | null;
}

export type BankGuideUpdate = Partial<{
  bank: string;
  step: number;
  mail_provider: MailProvider;
  alerts_ready: boolean;
  forwarding_confirmed: boolean;
  requested_banks: string[];
}>;

export const GUIDE_STEP = {
  bank: 1,
  account: 2,
  alerts: 3,
  mail: 4,
  forwarding: 5,
  test: 6,
  done: 7,
} as const;

export const GUIDE_STEPS: ReadonlyArray<{ id: number; label: string; title: string }> = [
  { id: 1, label: 'Banco', title: '¿Qué banco usas?' },
  { id: 2, label: 'Cuenta', title: '¿A qué cuenta te pagan?' },
  { id: 3, label: 'Alertas', title: 'Activa las alertas del banco' },
  { id: 4, label: 'Correo', title: '¿A qué correo te llegan los avisos?' },
  { id: 5, label: 'Reenvío', title: 'Conecta tu correo' },
  { id: 6, label: 'Prueba', title: 'Haz una prueba' },
  { id: 7, label: 'Listo', title: 'Resumen de tu conexión' },
];

export type ConnectionState = 'unavailable' | 'not_started' | 'incomplete' | 'waiting' | 'quiet' | 'connected';

export interface ConnectionOverview {
  state: ConnectionState;
  label: string;
  /** Step that completes what is missing (or the summary). */
  step: number;
  action: string;
  variant: 'success' | 'warning' | 'info' | 'neutral';
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Domains of the mail services with their own steps; a company domain is asked. */
export function guessMailProvider(email: string | null | undefined): MailProvider | null {
  const domain = (email ?? '').trim().toLowerCase().split('@')[1] ?? '';
  if (domain === 'gmail.com' || domain === 'googlemail.com') return 'gmail';
  if (/^(outlook|hotmail|live|msn)\.[a-z.]+$/.test(domain)) return 'outlook';
  return null;
}

/** The notice, if it reached the CURRENT Vendix address (a changed address has to be connected again). */
export function currentNotice(s: AssistantSettings, receivedAt: string | null): string | null {
  if (!receivedAt) return null;
  const rotated = s.mailbox.rotated_at ? new Date(s.mailbox.rotated_at).getTime() : 0;
  return new Date(receivedAt).getTime() >= rotated ? receivedAt : null;
}

/** Accepted, or from a bank whose signature Vendix cannot check yet (a person reviews those). */
export function acceptedNotice(result: AssistantTestResult): boolean {
  return result.state === 'notice' && (result.trusted || result.untrusted_reason === 'signer_pending');
}

/** The latest notice of the bank was refused: how to fix it. Mails from before a correction do not count. */
export function refusalProblem(guide: BankGuideProgress | null, latest: AssistantTestResult | null): NoticeProblem | null {
  if (latest?.state === 'notice') {
    return acceptedNotice(latest) || isOld(guide, latest.received_at) ? null : refusedText(latest.untrusted_reason);
  }
  return guide?.refused ? refusedText(guide.refused.reason) : null;
}

/** What to explain now: a refused notice first, because it is what stops the connection. */
export function currentProblem(guide: BankGuideProgress | null, latest: AssistantTestResult | null): NoticeProblem | null {
  const refused = refusalProblem(guide, latest);
  if (refused || !latest || !('received_at' in latest) || isOld(guide, latest.received_at)) return refused;
  return noticeProblem(latest);
}

/** From before a correction, or before a newer accepted notice. */
function isOld(guide: BankGuideProgress | null, receivedAt: string): boolean {
  const at = new Date(receivedAt).getTime();
  return (
    (!!guide?.changed_at && at <= new Date(guide.changed_at).getTime()) ||
    (!!guide?.accepted_at && at < new Date(guide.accepted_at).getTime())
  );
}

const plain = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Chosen accounts that still work: a closed one stays chosen until someone removes it, but does not count. */
export function usableAccountIds(s: AssistantSettings): number[] {
  const closed = (s.destination_accounts ?? []).filter((a) => a.available === false).map((a) => a.id);
  return s.destination_bank_account_ids.filter((id) => !closed.includes(id));
}

/** Some chosen account can be of this bank: only the ones that name another bank are left out. */
export function hasAccountOfBank(s: AssistantSettings, bank: string | null): boolean {
  if (!usableAccountIds(s).length) return false;
  if (!bank || !s.destination_accounts.length) return true;
  return s.destination_accounts.some((account) => {
    if (account.available === false) return false;
    if (account.bank_code === OTHER_BANK_CODE) return true;
    const named = s.supported_banks.filter((b) => plain(account.bank_name ?? '').includes(plain(b.name)));
    return !named.length || named.some((b) => b.key === bank);
  });
}

/** One clear state for the whole connection, with the step that fixes it. */
export function connectionOverview(
  s: AssistantSettings,
  guide: BankGuideProgress | null,
  latest: AssistantTestResult | null = null,
  now: number = Date.now(),
): ConnectionOverview {
  const on = s.enabled && s.notices_email_enabled;
  const missing = (label: string, step: number): ConnectionOverview => ({
    state: 'incomplete', label, step, action: 'Completar', variant: 'warning',
  });

  if (on && !s.mailbox.address) {
    return { state: 'unavailable', label: 'No disponible por ahora', step: GUIDE_STEP.done, action: 'Ver detalle', variant: 'neutral' };
  }
  if (!on) {
    const started = !!guide?.bank;
    return {
      state: 'not_started',
      label: 'Sin conectar',
      step: started ? Math.min(guide?.step ?? 1, GUIDE_STEP.mail) : GUIDE_STEP.bank,
      action: started ? 'Seguir conectando' : 'Conectar mi banco',
      variant: 'neutral',
    };
  }
  if (!usableAccountIds(s).length) return missing('Falta la cuenta', GUIDE_STEP.account);
  if (!s.authorized_forwarder_email) return missing('Falta el correo', GUIDE_STEP.mail);

  // Notices arrive but are refused: that is not a working connection.
  const refused = refusalProblem(guide, latest);
  if (refused?.step) return missing('Los avisos no se aceptan', refused.step);

  const received = currentNotice(s, guide ? guide.accepted_at : s.last_notice_at);
  if (!received) {
    if (!guide?.forwarding_confirmed) {
      const provider = guide?.mail_provider ?? guessMailProvider(s.authorized_forwarder_email);
      const label =
        provider === 'gmail' ? 'Falta confirmar Gmail'
        : provider === 'outlook' ? 'Falta la regla de Outlook'
        : 'Falta conectar el correo';
      return missing(label, GUIDE_STEP.forwarding);
    }
    return { state: 'waiting', label: 'Esperando el primer aviso', step: GUIDE_STEP.test, action: 'Hacer la prueba', variant: 'info' };
  }

  const days = Math.floor((now - new Date(received).getTime()) / DAY_MS);
  if (days >= 1) {
    return {
      state: 'quiet',
      label: days === 1 ? 'No llegan avisos desde ayer' : `No llegan avisos desde hace ${days} días`,
      step: GUIDE_STEP.test,
      action: 'Revisar',
      variant: 'warning',
    };
  }
  return { state: 'connected', label: 'Conectado', step: GUIDE_STEP.done, action: 'Ver conexión', variant: 'success' };
}

export interface NoticeProblem {
  title: string;
  fix: string;
  /** Step that fixes it; `null` when there is nothing to change. */
  step: number | null;
}

function refusedText(reason: string | null | undefined): NoticeProblem {
  if (reason === 'forwarder_not_authorized') {
    return {
      title: 'Llegó un aviso del banco, pero desde otro correo',
      fix: 'El reenvío salió de un correo que no es este. Corrige el correo o haz el reenvío desde el correcto. Si quieres usar los dos, agrega el otro en el Asistente de validación.',
      step: GUIDE_STEP.mail,
    };
  }
  if (reason === 'other_mailbox') {
    return {
      title: 'Llegó un aviso de otro correo de tu lista',
      fix: 'Ese otro correo está reenviando a la dirección de este. Abre su guía en el Asistente de validación, copia su dirección de Vendix y cámbiala en su reenvío.',
      step: null,
    };
  }
  if (reason === 'source_paused') {
    return {
      title: 'Este correo está en pausa',
      fix: 'Sus avisos llegan, pero no se usan. Reanúdalo en el Asistente de validación.',
      step: null,
    };
  }
  return {
    title: 'Llegó un aviso, pero no pudimos comprobar que lo envió el banco',
    fix: 'Suele pasar cuando el correo se modifica o se reenvía a mano. Revisa que el reenvío sea automático, con el filtro o la regla de este paso.',
    step: GUIDE_STEP.forwarding,
  };
}

/** Why the latest mail was not accepted and how to fix it; `null` when there is nothing to explain. */
export function noticeProblem(result: AssistantTestResult | null): NoticeProblem | null {
  if (!result) return null;
  if (result.state === 'notice') {
    if (!acceptedNotice(result)) return refusedText(result.untrusted_reason);
    if (!result.readable) {
      return {
        title: 'Llegó un aviso que no pudimos leer',
        fix: 'Quedó guardado en la Bandeja de avisos para que una persona lo revise. No tienes que cambiar la conexión.',
        step: null,
      };
    }
    return null;
  }
  if (result.state !== 'discarded') return null;
  switch (result.reason) {
    // Discarded by a person, or another kind of mail from the bank: the connection works.
    case 'manual':
    case 'not_payment_notice':
      return null;
    case 'manual_forward':
      return {
        title: 'Llegó un correo reenviado a mano',
        fix: 'Vendix solo acepta avisos que tu correo reenvía solo, porque así se comprueba que los envió el banco. Crea el filtro o la regla y espera un aviso nuevo.',
        step: GUIDE_STEP.forwarding,
      };
    case 'bank_not_supported':
      return {
        title: 'Llegó un correo de un banco que Vendix todavía no lee',
        fix: 'Por ahora valida esos pagos a mano. Puedes pedir que te avisemos cuando ese banco esté listo.',
        step: GUIDE_STEP.bank,
      };
    case 'not_bank_sender':
      return {
        title: 'Llegó un correo que no viene directo del banco',
        fix: 'Pasa cuando se reenvía a mano, cuando se usa «Reenviar a» en vez de «Redirigir a» en Outlook, o cuando el filtro deja pasar otros correos. Revisa el filtro o la regla.',
        step: GUIDE_STEP.forwarding,
      };
    default:
      return {
        title: 'Llegó un correo que no se aceptó',
        fix: `Se descartó porque ${DISCARD_REASON_TEXT[result.reason ?? ''] ?? 'no es un aviso que Vendix pueda leer'}. Pide otra transferencia pequeña para probar de nuevo.`,
        step: GUIDE_STEP.test,
      };
  }
}

/** Banks the store asked for that can be connected now. */
export function readyRequestedBanks(s: AssistantSettings, guide: BankGuideProgress | null): string[] {
  const asked = (guide?.requested_banks ?? []).map(plain);
  return s.supported_banks
    .filter((bank) => bank.status === 'active' && bank.key !== guide?.bank)
    .filter((bank) => asked.some((name) => name === bank.key || name.includes(plain(bank.name))))
    .map((bank) => bank.name);
}
