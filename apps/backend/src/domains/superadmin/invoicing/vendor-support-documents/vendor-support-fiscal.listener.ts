import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import { VendixHttpException } from '../../../../common/errors';
import {
  VENDOR_SUPPORT_DOCUMENT_APPROVED_EVENT,
  VendorSupportAutoSendResult,
} from './vendor-support-documents.service';
import { VendorSupportFiscalService } from './vendor-support-fiscal.service';

/**
 * Envía a la DIAN el documento soporte recién aprobado cuando «Transmitir
 * automático» está encendido.
 *
 * Escucha el evento propio de la plataforma, NUNCA `expense.approved`: ese
 * también lo emiten los gastos de las tiendas y su `expense_id` podía coincidir
 * con el id de un documento de la plataforma.
 *
 * Un fallo no rompe la aprobación: se devuelve el motivo para mostrarlo.
 */
@Injectable()
export class VendorSupportFiscalListener {
  private readonly logger = new Logger(VendorSupportFiscalListener.name);

  constructor(private readonly fiscalService: VendorSupportFiscalService) {}

  @OnEvent(VENDOR_SUPPORT_DOCUMENT_APPROVED_EVENT)
  async onDocumentApproved(payload: {
    document_id: number;
  }): Promise<VendorSupportAutoSendResult> {
    try {
      await this.fiscalService.transmit(payload.document_id, {
        source: 'approved',
      });
      return { send_error: null };
    } catch (error) {
      this.logger.warn(
        `Non-blocking vendor-support fiscal transmit failed doc=${payload.document_id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return {
        send_error:
          error instanceof VendixHttpException
            ? error.message
            : 'Ocurrió un error inesperado. Intenta enviarlo de nuevo.',
      };
    }
  }
}
