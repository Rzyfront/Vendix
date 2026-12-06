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
}

export interface ProductDetailCtaLabels {
  buyNow: string;
  addToCart: string;
}

/** Labels of the «buy now» and «add to cart» buttons of the product page. */
export function productDetailCtaLabels(input: ProductDetailCtaInput): ProductDetailCtaLabels {
  if (input.bookableService) return { buyNow: 'Agendar ahora', addToCart: 'Agendar' };
  if (!input.service && input.outOfStock) return { buyNow: 'Agotado', addToCart: 'Agotado' };
  return { buyNow: 'Comprar ahora', addToCart: 'Añadir' };
}
