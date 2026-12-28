import type { PaymentVoiceSettings } from '../../../core/models/store-settings.interface';

type Detail = NonNullable<PaymentVoiceSettings['detail']>;

interface DetailOption {
  id: Detail;
  label: string;
  /** Lo que dice «Probar»: un ejemplo inventado con la misma forma del anuncio real. */
  example: string;
}

export const VOICE_DETAILS: readonly DetailOption[] = [
  { id: 'amount', label: 'Solo el valor', example: 'Pago confirmado: cuarenta y cinco mil pesos' },
  { id: 'bank', label: 'Valor y banco', example: 'Pago confirmado: cuarenta y cinco mil pesos, por Nequi' },
  { id: 'table', label: 'Valor, banco y mesa', example: 'Pago confirmado: cuarenta y cinco mil pesos, por Nequi. Mesa 12' },
  {
    id: 'customer',
    label: 'Valor, banco, mesa y cliente',
    example: 'Pago confirmado: cuarenta y cinco mil pesos, por Nequi. Mesa 12. De Andrea',
  },
];
