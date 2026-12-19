import { isBookableService, productDetailCtaLabels } from './service-booking-cta.util';

describe('service-booking-cta.util (QUI-1162)', () => {
  describe('isBookableService', () => {
    it('solo un servicio con «Requiere reserva previa» es agendable', () => {
      expect(isBookableService({ product_type: 'service', requires_booking: true })).toBeTrue();
      expect(isBookableService({ product_type: 'service', requires_booking: false })).toBeFalse();
      expect(isBookableService({ product_type: 'service' })).toBeFalse();
      expect(isBookableService({ product_type: 'physical', requires_booking: true })).toBeFalse();
      expect(isBookableService(null)).toBeFalse();
    });
  });

  describe('productDetailCtaLabels', () => {
    it('un servicio no agendable se compra como producto: «Pagar» y «Agregar a la orden», nunca «Agendar»', () => {
      expect(productDetailCtaLabels({ bookableService: false, service: true, outOfStock: false })).toEqual({
        buyNow: 'Pagar',
        addToCart: 'Agregar a la orden',
      });
    });

    it('un servicio no agendable no se muestra agotado aunque no tenga existencias', () => {
      expect(productDetailCtaLabels({ bookableService: false, service: true, outOfStock: true })).toEqual({
        buyNow: 'Pagar',
        addToCart: 'Agregar a la orden',
      });
    });

    it('un servicio agendable sigue diciendo «Agendar ahora» y «Agendar»', () => {
      expect(productDetailCtaLabels({ bookableService: true, service: true, outOfStock: false })).toEqual({
        buyNow: 'Agendar ahora',
        addToCart: 'Agendar',
      });
    });

    it('un producto físico conserva «Agotado» sin existencias y «Agregar a la orden» / «Pagar» con ellas (QUI-1309)', () => {
      expect(productDetailCtaLabels({ bookableService: false, service: false, outOfStock: true })).toEqual({
        buyNow: 'Agotado',
        addToCart: 'Agotado',
      });
      expect(productDetailCtaLabels({ bookableService: false, service: false, outOfStock: false })).toEqual({
        buyNow: 'Pagar',
        addToCart: 'Agregar a la orden',
      });
    });
  });
});
