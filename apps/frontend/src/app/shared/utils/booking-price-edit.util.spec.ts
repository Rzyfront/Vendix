import {
  bookingPriceEditFields,
  canOverrideBookingPrice,
  PRICE_OVERRIDE_PERMISSION,
  readBookingPriceEdit,
} from './booking-price-edit.util';

/**
 * QUI-1165 — price edited while booking from the agenda: the same rule the POS cart line
 * uses (`allow_pos_price_override` + `store:pos:price_override`), the same price parsing,
 * and the body `POST /store/reservations` accepts (QUI-1158).
 */
describe('booking-price-edit.util (QUI-1165)', () => {
  describe('canOverrideBookingPrice', () => {
    const editable = { allow_pos_price_override: true };

    it('producto con edición de precio + permiso del POS: se ofrece', () => {
      expect(canOverrideBookingPrice(editable, [PRICE_OVERRIDE_PERMISSION], [])).toBeTrue();
    });

    it('sin el permiso no se ofrece, aunque el producto lo permita', () => {
      expect(canOverrideBookingPrice(editable, ['store:reservations:create'], ['admin'])).toBeFalse();
    });

    it('con el permiso pero el producto no permite editar el precio: no se ofrece', () => {
      expect(
        canOverrideBookingPrice({ allow_pos_price_override: false }, [PRICE_OVERRIDE_PERMISSION], []),
      ).toBeFalse();
      expect(canOverrideBookingPrice({}, [PRICE_OVERRIDE_PERMISSION], [])).toBeFalse();
      expect(canOverrideBookingPrice(null, [PRICE_OVERRIDE_PERMISSION], [])).toBeFalse();
    });

    it('el super admin puede, igual que en el POS', () => {
      expect(canOverrideBookingPrice(editable, [], ['super_admin'])).toBeTrue();
      expect(canOverrideBookingPrice(editable, [], ['SUPER_ADMIN'])).toBeTrue();
    });
  });

  describe('readBookingPriceEdit', () => {
    it('un precio distinto es una edición, redondeada al centavo y con su motivo', () => {
      expect(readBookingPriceEdit('3000000.456', '  Grupo frecuente ', 3400000)).toEqual({
        ok: true,
        edit: { final_unit_price: 3000000.46, price_override_reason: 'Grupo frecuente' },
      });
    });

    it('sin motivo no viaja el motivo', () => {
      expect(readBookingPriceEdit('25000', '', 30000)).toEqual({
        ok: true,
        edit: { final_unit_price: 25000 },
      });
    });

    it('el mismo precio (menos de un centavo de diferencia) no es edición', () => {
      expect(readBookingPriceEdit('3400000', 'x', 3400000)).toEqual({ ok: true, edit: null });
      expect(readBookingPriceEdit('3400000.004', '', 3400000)).toEqual({ ok: true, edit: null });
    });

    it('un precio en cero sí es edición', () => {
      expect(readBookingPriceEdit('0', '', 30000)).toEqual({ ok: true, edit: { final_unit_price: 0 } });
    });

    it('vacío, negativo o no numérico se rechaza con el mensaje del POS', () => {
      const error = { ok: false as const, error: 'El precio debe ser un número válido' };
      expect(readBookingPriceEdit('', '', 30000)).toEqual(error);
      expect(readBookingPriceEdit('-5', '', 30000)).toEqual(error);
      expect(readBookingPriceEdit('abc', '', 30000)).toEqual(error);
    });
  });

  describe('bookingPriceEditFields', () => {
    it('sin edición no agrega nada al cuerpo de la reserva', () => {
      expect(bookingPriceEditFields(null)).toEqual({});
      expect(bookingPriceEditFields(undefined)).toEqual({});
    });

    it('con edición agrega final_unit_price y el motivo si lo hay', () => {
      expect(bookingPriceEditFields({ final_unit_price: 25000 })).toEqual({ final_unit_price: 25000 });
      expect(
        bookingPriceEditFields({ final_unit_price: 25000, price_override_reason: 'Cortesía' }),
      ).toEqual({ final_unit_price: 25000, price_override_reason: 'Cortesía' });
    });
  });
});
