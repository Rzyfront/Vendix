import type { CreateRefundDto } from '../../../domains/store/orders/order-flow/dto/create-refund.dto';
import type { RefundInterest } from '../../../domains/store/orders/order-flow/services/refund-calculation.service';
import { assertInterestAnswered } from '../../../domains/store/orders/order-flow/services/refund-flow.service';

/** QUI-1398 — respuestas de la persona sobre los intereses, tal como llegan a la herramienta. */
export function interestAnswersOf(args: Record<string, any>): Record<string, unknown> {
  const seen = args.interest_seen;
  return {
    ...(args.interest_owed ? { interest_owed: String(args.interest_owed) } : {}),
    ...(args.interest_paid ? { interest_paid: String(args.interest_paid) } : {}),
    ...(seen && typeof seen === 'object'
      ? { interest_seen: { owed: Number(seen.owed ?? 0), paid: Number(seen.paid ?? 0) } }
      : {}),
  };
}

/** Lo que Vex le pregunta a la persona, con los montos que calculó el servidor. */
export function interestQuestion(interest: RefundInterest) {
  return {
    aun_debe: interest.owed,
    ya_pago: interest.paid,
    preguntas: [
      ...(interest.owed > 0
        ? ['Intereses que aún debe: ¿los quitamos (interest_owed "forgive") o que los siga debiendo ("keep")?']
        : []),
      ...(interest.paid > 0
        ? ['Intereses que ya pagó: ¿los devolvemos (interest_paid "refund") o la tienda los conserva ("keep")?']
        : []),
    ],
    queda_debiendo: interest.balance_after,
    se_le_devuelve: interest.customer_refund,
    nota: 'Nunca elijas por la persona. Con su respuesta, vuelve a llamar preview_refund para decirle cuánto queda debiendo y cuánto se le devuelve antes de reembolsar.',
  };
}

/** `null`: no hay intereses, o la persona ya respondió por los montos que hay hoy. */
export function refundInterestProblem(
  interest: RefundInterest | undefined,
  dto: Pick<CreateRefundDto, 'interest_owed' | 'interest_paid' | 'interest_seen'>,
): string | null {
  try {
    assertInterestAnswered(interest, dto);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return interest && !dto.interest_seen
    ? 'Falta interest_seen: pasa los montos de intereses que devolvió preview_refund y vio la persona.'
    : null;
}

/** Lo que la persona aprueba. */
export function interestChanges(interest: RefundInterest | undefined) {
  if (!interest) return [];
  const row = (field: string, label: string, to: number) =>
    to > 0 ? [{ field, label, from: null, to }] : [];
  return [
    ...row('intereses_quitados', 'Intereses que ya no debe', interest.forgiven),
    ...row('intereses_por_pagar', 'Intereses que sigue debiendo', interest.kept_owed),
    ...row('intereses_devueltos', 'Intereses que se le devuelven', interest.refunded),
    ...row('intereses_conservados', 'Intereses pagados que conserva la tienda', interest.kept_paid),
    {
      field: 'total_al_cliente',
      label: 'Total que recibe el cliente',
      from: null,
      to: interest.customer_refund,
    },
    { field: 'queda_debiendo', label: 'Queda debiendo', from: interest.balance, to: interest.balance_after },
  ];
}
