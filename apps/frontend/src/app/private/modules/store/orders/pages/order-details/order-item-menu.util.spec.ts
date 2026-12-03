import {
  buildOrderItemMenu,
  OrderItemMenuContext,
  orderItemQuantityBadge,
} from './order-item-menu.util';

function ctx(overrides: Partial<OrderItemMenuContext> = {}): OrderItemMenuContext {
  return {
    cancelled: false,
    hasNote: false,
    canEditNote: false,
    canDeliver: false,
    delivering: false,
    canFire: false,
    selectedForFire: false,
    firing: false,
    canResend: false,
    canUseResend: true,
    resendDisabledReason: 'Solo un encargado puede reenviar platos a cocina',
    kdsTicket: 'none',
    canViewProduction: false,
    canCreateRecipe: false,
    showRefund: false,
    canReverse: false,
    canUseReverse: true,
    reverseDisabledReason: 'Solo un encargado puede reversar entregas',
    canCancel: false,
    cancelBlockedByPayment: false,
    splitLocked: false,
    splitLockedReason: 'Cuenta dividida',
    ...overrides,
  };
}

const codes = (c: OrderItemMenuContext) =>
  buildOrderItemMenu(c).map((a) => a.code);

describe('buildOrderItemMenu', () => {
  it('returns no actions when nothing applies', () => {
    expect(buildOrderItemMenu(ctx())).toEqual([]);
  });

  it('offers deliver only when the backend enables it, busy while delivering', () => {
    expect(codes(ctx({ canDeliver: true }))).toEqual(['deliver']);
    const [busy] = buildOrderItemMenu(ctx({ canDeliver: true, delivering: true }));
    expect(busy.disabled).toBeTrue();
    expect(busy.label).toBe('Entregando…');
    expect(busy.tone).toBe('success');
  });

  it('labels the note action by whether the item already has a note', () => {
    expect(buildOrderItemMenu(ctx({ canEditNote: true }))[0].label).toBe('Agregar nota');
    expect(
      buildOrderItemMenu(ctx({ canEditNote: true, hasNote: true }))[0].label,
    ).toBe('Editar nota');
  });

  it('offers fire + selection toggle for an unfired prepared dish', () => {
    expect(codes(ctx({ canFire: true }))).toEqual(['fire', 'toggle_fire_selection']);
    const toggle = buildOrderItemMenu(ctx({ canFire: true, selectedForFire: true }))[1];
    expect(toggle.label).toBe('Quitar de la selección');
    const firing = buildOrderItemMenu(ctx({ canFire: true, firing: true }));
    expect(firing.every((a) => a.disabled)).toBeTrue();
  });

  it('keeps resend visible but disabled with the permission reason', () => {
    const [resend] = buildOrderItemMenu(ctx({ canResend: true, canUseResend: false }));
    expect(resend.code).toBe('resend');
    expect(resend.disabled).toBeTrue();
    expect(resend.reason).toBe('Solo un encargado puede reenviar platos a cocina');
  });

  it('links to the KDS ticket, disabled when the dish has no ticket yet', () => {
    expect(buildOrderItemMenu(ctx({ kdsTicket: 'linked' }))[0].disabled).toBeFalse();
    const [noTicket] = buildOrderItemMenu(ctx({ kdsTicket: 'missing' }));
    expect(noTicket.disabled).toBeTrue();
    expect(noTicket.reason).toBeTruthy();
  });

  it('offers production detail and create recipe when they apply', () => {
    expect(codes(ctx({ canViewProduction: true, canCreateRecipe: true }))).toEqual([
      'view_production',
      'create_recipe',
    ]);
  });

  it('puts destructive actions last, flagged, in refund → reverse → cancel order', () => {
    const menu = buildOrderItemMenu(
      ctx({ canDeliver: true, showRefund: true, canReverse: true, canCancel: true }),
    );
    expect(menu.map((a) => a.code)).toEqual(['deliver', 'refund', 'reverse_delivered', 'cancel']);
    expect(menu.filter((a) => a.destructive).map((a) => a.code)).toEqual([
      'refund',
      'reverse_delivered',
      'cancel',
    ]);
    expect(menu.find((a) => a.code === 'refund')!.tone).toBe('warning');
    expect(menu.find((a) => a.code === 'cancel')!.tone).toBe('danger');
  });

  it('shows cancel disabled with the paid reason when the order is already charged', () => {
    const menu = buildOrderItemMenu(ctx({ showRefund: true, cancelBlockedByPayment: true }));
    const cancel = menu.find((a) => a.code === 'cancel')!;
    expect(cancel.label).toBe('Cancelar (cobrada)');
    expect(cancel.disabled).toBeTrue();
    expect(cancel.reason).toContain('ya está cobrada');
  });

  it('disables cancel and reverse with the split reason when the account is split', () => {
    const menu = buildOrderItemMenu(
      ctx({ canCancel: true, canReverse: true, splitLocked: true }),
    );
    expect(menu.every((a) => a.disabled && a.reason === 'Cuenta dividida')).toBeTrue();
  });

  it('keeps reverse disabled with the permission reason', () => {
    const [rev] = buildOrderItemMenu(ctx({ canReverse: true, canUseReverse: false }));
    expect(rev.disabled).toBeTrue();
    expect(rev.reason).toBe('Solo un encargado puede reversar entregas');
  });

  it('offers nothing to cancel on an already cancelled line', () => {
    expect(codes(ctx({ cancelled: true, canCancel: true, cancelBlockedByPayment: true }))).toEqual([]);
  });
});

describe('orderItemQuantityBadge', () => {
  it('appends × to plain counts and keeps measured quantities as they are', () => {
    expect(orderItemQuantityBadge('2')).toBe('2×');
    expect(orderItemQuantityBadge('1,5')).toBe('1,5×');
    expect(orderItemQuantityBadge('300 g')).toBe('300 g');
  });
});
