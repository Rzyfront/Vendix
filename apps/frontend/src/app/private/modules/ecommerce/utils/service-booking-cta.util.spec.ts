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
    const order = { orderFlow: true };

    it('un servicio no agendable se compra como producto, nunca «Agendar»', () => {
      expect(productDetailCtaLabels({ bookableService: false, service: true, outOfStock: false })).toEqual({
        buyNow: 'Comprar ahora',
        addToCart: 'Añadir',
      });
      expect(
        productDetailCtaLabels({ bookableService: false, service: true, outOfStock: false, ...order }),
      ).toEqual({ buyNow: 'Pagar', addToCart: 'Agregar a la orden' });
    });

    it('un servicio no agendable no se muestra agotado aunque no tenga existencias', () => {
      expect(productDetailCtaLabels({ bookableService: false, service: true, outOfStock: true })).toEqual({
        buyNow: 'Comprar ahora',
        addToCart: 'Añadir',
      });
      expect(
        productDetailCtaLabels({ bookableService: false, service: true, outOfStock: true, ...order }),
      ).toEqual({ buyNow: 'Pagar', addToCart: 'Agregar a la orden' });
    });

    it('un servicio agendable sigue diciendo «Agendar ahora» y «Agendar» en toda superficie', () => {
      for (const orderFlow of [false, true]) {
        expect(
          productDetailCtaLabels({ bookableService: true, service: true, outOfStock: false, orderFlow }),
        ).toEqual({ buyNow: 'Agendar ahora', addToCart: 'Agendar' });
      }
    });

    it('un producto físico sin existencias dice «Agotado» en toda superficie', () => {
      for (const orderFlow of [false, true]) {
        expect(
          productDetailCtaLabels({ bookableService: false, service: false, outOfStock: true, orderFlow }),
        ).toEqual({ buyNow: 'Agotado', addToCart: 'Agotado' });
      }
    });

    it('QUI-1309: en la tienda en línea dice «Agregar a la orden» / «Pagar»; en las demás, «Comprar ahora» / «Añadir»', () => {
      expect(
        productDetailCtaLabels({ bookableService: false, service: false, outOfStock: false, ...order }),
      ).toEqual({ buyNow: 'Pagar', addToCart: 'Agregar a la orden' });
      expect(productDetailCtaLabels({ bookableService: false, service: false, outOfStock: false })).toEqual({
        buyNow: 'Comprar ahora',
        addToCart: 'Añadir',
      });
    });

    it('QUI-1309: en la cuenta de mesa por QR el botón grande dice «Agregar a mi cuenta»', () => {
      expect(
        productDetailCtaLabels({ bookableService: false, service: false, outOfStock: false, openTab: true, ...order }),
      ).toEqual({ buyNow: 'Pagar', addToCart: 'Agregar a mi cuenta' });
      // Fuera de la tienda en línea, o agotado/agendable, no cambia.
      expect(
        productDetailCtaLabels({ bookableService: false, service: false, outOfStock: false, openTab: true }),
      ).toEqual({ buyNow: 'Comprar ahora', addToCart: 'Añadir' });
      expect(
        productDetailCtaLabels({ bookableService: false, service: false, outOfStock: true, openTab: true, ...order }),
      ).toEqual({ buyNow: 'Agotado', addToCart: 'Agotado' });
    });
  });
});
