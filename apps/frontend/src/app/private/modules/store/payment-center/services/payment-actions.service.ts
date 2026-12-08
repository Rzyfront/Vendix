import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { BankNotice, PaymentCenterItem, ValidateResult } from '../interfaces/payment-center.interface';
import { PaymentCenterService } from './payment-center.service';

const REASON_MIN = 3;
const REASON_MAX = 500;
/**
 * Errors that only ask for an explicit «I checked it in my bank» before using
 * the notice (same `acknowledge_untrusted` retry): an untrusted notice, or a
 * manual link outside the payment window / to an account not configured.
 */
export const ACK_PROMPTS: Record<string, { title: string; message: string }> = {
  PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED: {
    title: 'Aviso no confiable',
    message:
      'Este aviso no viene firmado por el banco o llegó desde un correo no autorizado. Úsalo solo si ya verificaste la transferencia en la app de tu banco.',
  },
  PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED: {
    title: 'Aviso fuera de lo esperado',
    message:
      'Este aviso llegó fuera de la ventana de tiempo del pago o a una cuenta que no está configurada como destino. Úsalo solo si ya verificaste la transferencia en la app de tu banco.',
  },
};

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
      () => this.api.validate(item.ref, { notice_id: noticeId, acknowledge_untrusted: true }));
  }

  async linkNotice(notice: BankNotice, payment: Pick<PaymentCenterItem, 'ref' | 'amount'>): Promise<boolean> {
    const ok = await this.dialog.confirm({
      title: 'Enlazar aviso y validar',
      message: `El aviso de ${this.money(notice.amount ?? 0)} quedará usado por este pago de ${this.money(payment.amount)} y el pago queda validado. Un aviso solo se puede usar una vez.`,
      confirmText: 'Enlazar y validar',
    });
    if (!ok) return false;
    return this.runValidate(() => this.api.linkNotice(notice.id, payment.ref),
      () => this.api.linkNotice(notice.id, payment.ref, true));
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

  async revert(item: Pick<PaymentCenterItem, 'ref' | 'amount'>): Promise<boolean> {
    const reason = await this.askReason({
      title: 'Revertir validación',
      message: `Se anula el pago de ${this.money(item.amount)}: la orden vuelve a quedar sin pago, se revierte su registro contable y el aviso del banco queda libre para enlazarlo al pago correcto. No se puede deshacer.`,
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
    acknowledged: () => ReturnType<PaymentCenterService['validate']>,
  ): Promise<boolean> {
    let prompt: { title: string; message: string } | undefined;
    try {
      this.notifyValidated(await firstValueFrom(first()));
      return true;
    } catch (error) {
      prompt = ACK_PROMPTS[parseApiError(error).errorCode ?? ''];
      if (!prompt) {
        this.toast.error(extractApiErrorMessage(error) || 'No fue posible validar el pago.');
        return false;
      }
    }
    if (!prompt) return false;
    const confirmed = await this.dialog.confirm({
      title: prompt.title,
      message: prompt.message,
      confirmText: 'Ya lo verifiqué, validar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return false;
    try {
      this.notifyValidated(await firstValueFrom(acknowledged()));
      return true;
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No fue posible validar el pago.');
      return false;
    }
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
