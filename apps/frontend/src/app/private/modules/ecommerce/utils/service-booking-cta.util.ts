import { ADD_TO_ORDER_LABEL } from '../services/store-ui.service';

/**
 * QUI-1162 — a service is bookable only with «Requiere reserva previa»
 * (`requires_booking`). Any other service is bought like a product: no date,
 * time or professional, and no «Agendar» wording on its buttons.
 */
export interface BookableServiceFields {
  product_type?: string | null;
  requires_booking?: boolean | null;
}

export function isBookableService(product: BookableServiceFields | null | undefined): boolean {
  return product?.product_type === 'service' && product?.requires_booking === true;
}

export interface ProductDetailCtaInput {
  /** Service with «Requiere reserva previa». */
  bookableService: boolean;
  /** Any service: it has no stock, so it is never shown as sold out. */
  service: boolean;
  /** A product without stock that is not sold on demand. */
  outOfStock: boolean;
  /**
   * QUI-1309: online store order flow (see `store-order-flow.util`). Off in
   * the product page, landing, service and booking apps.
   */
  orderFlow?: boolean;
  /**
   * QUI-1309: QR table tab (`open_tab`). In the order flow the large button
   * says «Agregar a mi cuenta», like the cards; «Pagar» is hidden there.
   */
  openTab?: boolean;
}

export interface ProductDetailCtaLabels {
  buyNow: string;
  addToCart: string;
}

/**
 * Labels of the product page buttons. QUI-1309: in the online store order
 * flow the large button adds to the order (`addToCart`) and the small one
 * pays right away (`buyNow`); elsewhere they keep «Comprar ahora» / «Añadir».
 */
export function productDetailCtaLabels(input: ProductDetailCtaInput): ProductDetailCtaLabels {
  if (input.bookableService) return { buyNow: 'Agendar ahora', addToCart: 'Agendar' };
  if (!input.service && input.outOfStock) return { buyNow: 'Agotado', addToCart: 'Agotado' };
  if (input.orderFlow) {
    return {
      buyNow: 'Pagar',
      addToCart: input.openTab ? 'Agregar a mi cuenta' : ADD_TO_ORDER_LABEL,
    };
  }
  return { buyNow: 'Comprar ahora', addToCart: 'Añadir' };
}
