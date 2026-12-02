import { Product, ProductState } from '../interfaces';

export class ProductUtils {
  /**
   * Generate a slug from a product name
   */
  static generateSlug(name: string): string {
    return name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // Strip accents: 'fútbol' → 'futbol', 'ñ' → 'n'
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/[\s_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  /** Longitud mínima de un slug de producto. El backend exige 2 (`@MinLength(2)`); usamos 3 de margen. */
  static readonly MIN_SLUG_LENGTH = 3;

  /**
   * Garantiza que un slug normalizado tenga al menos `MIN_SLUG_LENGTH` caracteres.
   * Un nombre corto («A», «TV», «#1») daba un slug de 1-2 letras que el backend
   * rechaza; se completa con `-producto` («a» → «a-producto») y, si quedó vacío,
   * se usa «producto». Un slug que ya cumple la longitud no se toca.
   */
  static ensureMinSlugLength(slug: string): string {
    if (slug.length >= ProductUtils.MIN_SLUG_LENGTH) return slug;
    return slug ? `${slug}-producto` : 'producto';
  }

  /** Slug de producto desde el nombre: normalizado y con la longitud mínima garantizada. */
  static generateProductSlug(name: string): string {
    return ProductUtils.ensureMinSlugLength(ProductUtils.generateSlug(name));
  }

  /**
   * Check if a product is low stock
   */
  static isLowStock(product: Product, threshold: number = 10): boolean {
    const effectiveThreshold =
      product.low_stock_threshold !== undefined &&
      product.low_stock_threshold !== null
        ? product.low_stock_threshold
        : threshold;

    return (
      (product.stock_quantity || 0) <= effectiveThreshold &&
      product.state === ProductState.ACTIVE
    );
  }

  /**
   * Check if a product is out of stock
   */
  static isOutOfStock(product: Product): boolean {
    return (
      (product.stock_quantity || 0) === 0 &&
      product.state === ProductState.ACTIVE
    );
  }

  /**
   * Get product status badge color
   */
  static getStatusColor(state: ProductState): string {
    switch (state) {
      case ProductState.ACTIVE:
        return 'green';
      case ProductState.INACTIVE:
        return 'yellow';
      case ProductState.ARCHIVED:
        return 'red';
      default:
        return 'gray';
    }
  }

  /**
   * Format product price
   */
  static formatPrice(price: number, currency: string = '$'): string {
    return `${currency}${price.toFixed(2)}`;
  }

  /**
   * Calculate total value of product stock
   */
  static calculateStockValue(product: Product): number {
    const quantity = product.stock_quantity || 0;
    return quantity * product.base_price;
  }

  /**
   * Generate a stable key from variant attributes, sorted by key name.
   * Unlike JSON.stringify(), this is order-independent.
   */
  static getVariantKey(attributes: Record<string, string>): string {
    return JSON.stringify(
      Object.keys(attributes)
        .sort()
        .reduce(
          (sorted, key) => {
            sorted[key] = attributes[key];
            return sorted;
          },
          {} as Record<string, string>,
        ),
    );
  }
}
