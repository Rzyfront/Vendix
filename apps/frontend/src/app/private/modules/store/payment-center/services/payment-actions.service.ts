import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { Acknowledgements, BankNotice, PaymentCenterDetail, PaymentCenterItem, ValidateResult } from '../interfaces/payment-center.interface';
import { PaymentCenterService } from './payment-center.service';

const REASON_MIN = 3;
const REASON_MAX = 500;
const UNTRUSTED_ACK_CODE = 'PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED';
const WARNINGS_ACK_CODE = 'PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED';

/** Risks the backend lists in `pending_acknowledgements`, with the flag that confirms each. */
const RISKS: Record<string, { text: string; flag: keyof Acknowledgements }> = {
  untrusted: { text: 'no viene firmado por el banco o llegó desde un correo no autorizado', flag: 'acknowledge_untrusted' },
  needs_review: { text: 'no se leyó con seguridad («Sin leer / revisar»)', flag: 'acknowledge_untrusted' },
  outside_window: { text: 'no cae en la ventana de tiempo del pago', flag: 'acknowledge_warnings' },
  account_not_configured: { text: 'llegó a una cuenta que no está configurada como destino', flag: 'acknowledge_warnings' },
  account_unproven: { text: 'no dice a qué cuenta llegó el dinero', flag: 'acknowledge_warnings' },
};

export interface AcknowledgementPrompt {
  title: string;
  message: string;
  acks: Acknowledgements;
}

/**
 * Confirmation for a 409 that only asks to check the transfer in the bank.
 * The backend lists every pending risk at once, so one confirmation sends all
 * the flags they need. `null` for any other error.
 */
export function acknowledgementPrompt(code: string | null | undefined, details: unknown): AcknowledgementPrompt | null {
  if (code !== UNTRUSTED_ACK_CODE && code !== WARNINGS_ACK_CODE) return null;
  const listed = (details as { pending_acknowledgements?: unknown } | null | undefined)?.pending_acknowledgements;
  const known = Array.isArray(listed) ? listed.filter((r): r is string => typeof r === 'string' && r in RISKS) : [];
  const pending = known.length ? known : [code === UNTRUSTED_ACK_CODE ? 'untrusted' : 'outside_window'];
  const acks: Acknowledgements = {};
  for (const risk of pending) acks[RISKS[risk].flag] = true;
  const texts = pending.map((r) => RISKS[r].text);
  const title =
    acks.acknowledge_untrusted && acks.acknowledge_warnings
      ? 'Confirma el aviso antes de validar'
      : acks.acknowledge_untrusted
        ? 'Aviso no confiable'
        : 'Aviso fuera de lo esperado';
  return {
    title,
    message: `Este aviso ${texts.join('; además, ')}. Úsalo solo si ya verificaste la transferencia en la app de tu banco.`,
    acks,
  };
}

/** Efecto posterior al cobro que falló: el pago SÍ quedó validado (D16 del PR1). */
const WARNING_TEXT = 'El pago quedó validado, pero un efecto posterior no se completó. Revisa la orden.';

/**
 * Acciones del módulo Pagos con su diálogo, su motivo obligatorio y su toast.
 * Devuelven `true` cuando la acción se completó (la pantalla recarga).
 * Un aviso no confiable exige confirmar que el pago se verificó en el banco.
 */
@Injectable({ providedIn: 'root' })
export class PaymentActionsService {
  private readonly api = inject(PaymentCenterService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);

  /**
   * @param noticeLabel band and score of the suggested notice (e.g. «Verificado · 85»),
   *   shown in the confirmation so nobody consumes a notice blindly.
   */
  async validate(
    item: Pick<PaymentCenterItem, 'ref' | 'amount'>,
    noticeId?: number,
    noticeLabel?: string,
  ): Promise<boolean> {
    const noticeText = noticeLabel ? `el aviso del banco sugerido (${noticeLabel})` : 'el aviso del banco seleccionado';
    const ok = await this.dialog.confirm({
      title: 'Validar pago',
      message: noticeId
        ? `Vas a validar el pago de ${this.money(item.amount)} con ${noticeText}. El aviso queda usado por este pago. La orden avanza igual que al confirmar el pago desde ella.`
        : `Vas a validar el pago de ${this.money(item.amount)} sin aviso del banco. Hazlo solo si ya viste la transferencia en tu banco.`,
      confirmText: 'Validar pago',
    });
    if (!ok) return false;
    return this.runValidate(() => this.api.validate(item.ref, noticeId ? { notice_id: noticeId } : {}),
      (acks) => this.api.validate(item.ref, { notice_id: noticeId, ...acks }));
  }

  async linkNotice(notice: BankNotice, payment: Pick<PaymentCenterItem, 'ref' | 'amount'>): Promise<boolean> {
    const ok = await this.dialog.confirm({
      title: 'Enlazar aviso y validar',
      message: `El aviso de ${this.money(notice.amount ?? 0)} quedará usado por este pago de ${this.money(payment.amount)} y el pago queda validado. Un aviso solo se puede usar una vez.`,
      confirmText: 'Enlazar y validar',
    });
    if (!ok) return false;
    return this.runValidate(() => this.api.linkNotice(notice.id, payment.ref),
      (acks) => this.api.linkNotice(notice.id, payment.ref, acks));
  }

  async reject(item: Pick<PaymentCenterItem, 'ref' | 'amount' | 'source_type'>): Promise<boolean> {
    const reason = await this.askReason({
      title: 'Rechazar pago',
      message:
        item.source_type === 'order_payment'
          ? `El pago de ${this.money(item.amount)} queda rechazado y la orden sigue pendiente de pago. El cliente puede subir otro comprobante.`
          : `El anticipo de ${this.money(item.amount)} queda rechazado y el cliente puede enviar otro comprobante.`,
      label: 'Motivo del rechazo',
      placeholder: 'Ej. El valor del comprobante no coincide',
      confirmText: 'Rechazar pago',
    });
    if (reason === null) return false;
    try {
      await firstValueFrom(this.api.reject(item.ref, reason));
      this.toast.success('Pago rechazado');
      return true;
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No fue posible rechazar el pago.');
      return false;
    }
  }

  async revert(item: Pick<PaymentCenterDetail, 'ref' | 'amount' | 'revert_removes_tip'>): Promise<boolean> {
    const tip = item.revert_removes_tip ? ' También se quita la propina.' : '';
    const reason = await this.askReason({
      title: 'Revertir validación',
      message: `Se anula el pago de ${this.money(item.amount)}: la orden vuelve a quedar sin pago, se revierte su registro contable y el aviso del banco queda libre para enlazarlo al pago correcto.${tip} No se puede deshacer.`,
      label: 'Motivo de la reversión',
      placeholder: 'Ej. El aviso del banco correspondía a otro pedido',
      confirmText: 'Revertir validación',
    });
    if (reason === null) return false;
    try {
      const result = await firstValueFrom(this.api.revert(item.ref, reason));
      if (result?.warning) {
        this.toast.warning('El pago quedó anulado, pero el aviso del banco sigue retenido. Vuelve a pulsar «Revertir validación» para terminar de liberarlo.');
      } else {
        this.toast.success('Validación revertida');
      }
      return true;
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No fue posible revertir la validación.');
      return false;
    }
  }

  async discardNotice(notice: BankNotice): Promise<boolean> {
    const reason = await this.askReason({
      title: 'Descartar aviso',
      message: 'El aviso deja de aparecer como candidato y no podrá validar ningún pago.',
      label: 'Motivo',
      placeholder: 'Ej. Es un aviso de otra cuenta',
      confirmText: 'Descartar aviso',
    });
    if (reason === null) return false;
    try {
      await firstValueFrom(this.api.discardNotice(notice.id, reason));
      this.toast.success('Aviso descartado');
      return true;
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No fue posible descartar el aviso.');
      return false;
    }
  }

  // ---------------------------------------------------------------- helpers

  private async runValidate(
    first: () => ReturnType<PaymentCenterService['validate']>,
    acknowledged: (acks: Acknowledgements) => ReturnType<PaymentCenterService['validate']>,
  ): Promise<boolean> {
    let acks: Acknowledgements | null = null;
    // The backend lists every pending risk at once; a second round only covers
    // a risk that appeared in between (e.g. the notice changed meanwhile).
    for (let round = 0; round < 3; round++) {
      try {
        this.notifyValidated(await firstValueFrom(acks ? acknowledged(acks) : first()));
        return true;
      } catch (error) {
        const parsed = parseApiError(error);
        const prompt = round < 2 ? acknowledgementPrompt(parsed.errorCode, parsed.details) : null;
        if (!prompt) {
          this.toast.error(extractApiErrorMessage(error) || 'No fue posible validar el pago.');
          return false;
        }
        const confirmed = await this.dialog.confirm({
          title: prompt.title,
          message: prompt.message,
          confirmText: 'Ya lo verifiqué, validar',
          confirmVariant: 'danger',
        });
        if (!confirmed) return false;
        acks = { ...(acks ?? {}), ...prompt.acks };
      }
    }
    return false;
  }

  private notifyValidated(result: ValidateResult | null | undefined): void {
    if (result?.warning) this.toast.warning(WARNING_TEXT);
    else this.toast.success('Pago validado');
  }

  /** Pide un motivo de 3 a 500 caracteres; `null` si la persona cancela. */
  private async askReason(data: {
    title: string;
    message: string;
    label: string;
    placeholder: string;
    confirmText: string;
  }): Promise<string | null> {
    let defaultValue = '';
    for (;;) {
      const value = await this.dialog.prompt(
        {
          ...data,
          defaultValue,
          maxLength: REASON_MAX,
          confirmVariant: 'danger',
          helperFor: (typed) => {
            const length = typed.trim().length;
            return length < REASON_MIN ? 'Escribe el motivo (obligatorio, mínimo 3 caracteres).' : `${length}/${REASON_MAX}`;
          },
        },
        { size: 'md' },
      );
      if (value === undefined) return null;
      const clean = value.trim();
      if (clean.length >= REASON_MIN) return clean;
      this.toast.warning('El motivo es obligatorio (mínimo 3 caracteres).');
      defaultValue = value;
    }
  }

  private money(value: number): string {
    return this.currency.format(Number(value) || 0);
  }
}
