export interface DispatchTicketItem {
  sku: string;
  productName: string;
  orderedQty: number;
  dispatchedQty: number;
  /** Cantidad con su unidad («750 g»); ausente = se imprime el número. */
  quantityText?: string;
  /** Variante, caja, adiciones y nota, una por renglón. */
  details?: string[];
}

export interface DispatchTicketCustomer {
  name: string;
  addressLine1: string;
  addressLine2?: string;
  city?: string;
}

export interface DispatchTicketData {
  orderId: number | string;
  orderNumber: string;
  dateFormatted: string;
  storeName: string;
  customer: DispatchTicketCustomer;
  items: DispatchTicketItem[];
  /** Domiciliario de la entrega rápida (última remisión no anulada). Ausente = sin línea. */
  courierName?: string;
}
