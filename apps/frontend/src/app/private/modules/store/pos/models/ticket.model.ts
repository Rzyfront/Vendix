import { PrintFormat } from '../../../../../core/models/store-settings.interface';
import type { PrintTrigger } from '../../../../../shared/services/print';

export interface TicketItem {
  id: string;
  name: string;
  sku: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  discount?: number;
  tax?: number;
  appliedPriceTierName?: string | null;
  isPackageUnit?: boolean;
  unitsPerPackage?: number | null;
  /**
   * QUI-648 — el tiquete muestra la MISMA escala que el cajero capturó: "3 m",
   * no "3000". La conversión a milímetros o gramos es interna y no aparece en
   * ningún papel que vea el cliente. Ausentes = línea por pieza (lo histórico).
   */
  saleUnitCode?: string | null;
  saleQuantity?: number | null;
  /**
   * QUI-1080 — unidad en la que está expresado el precio ("kg" aunque la
   * línea se pesara en "g"). Ausente = el precio sale sin sufijo; nunca se cae
   * a `saleUnitCode` (diría "$25.000/g"). Persistirla en la orden: QUI-1096.
   */
  priceUnitCode?: string | null;
  serials?: string[];
  /**
   * QUI-653 — la línea se empaca y el cliente se la lleva, aunque pertenezca al
   * pedido de una mesa. El tiquete la marca porque es lo que el cliente revisa
   * al pagar y lo que el mesero usa para saber qué entregar empacado.
   *
   * Opcional: un tiquete de venta retail normal no lleva esta dimensión, y
   * `undefined` se comporta como "consumo en el lugar".
   */
  isTakeaway?: boolean;
  /**
   * QUI-1324 — adiciones de la línea («+ Sin cebolla»), como las imprimía la
   * pre-cuenta. Ausentes = línea sin sublíneas de adiciones (lo histórico).
   */
  addons?: string[];
}

export interface TicketData {
  id: string;
  orderId?: number;
  date: Date;
  items: TicketItem[];
  subtotal: number;
  tax: number;
  discount: number;
  /** Envío cobrado, dentro de `total` y fuera de `subtotal`. */
  shipping?: number;
  total: number;
  paymentMethod: string;
  /**
   * Cobro multimétodo: un elemento por tramo en orden de pago. Cuando llega,
   * el renderer imprime «Efectivo $20.000 · Transferencia $80.000» en vez de
   * la línea escalar. Ausente = tiquete de un solo método (lo histórico).
   */
  paymentBreakdown?: { label: string; amount: number }[];
  /**
   * S7 — orden abonada: pagó menos del total y queda abierta con saldo. El
   * tiquete imprime ABONO y SALDO bajo el TOTAL y el estado ABONADA. Ausentes =
   * tiquete idéntico al de siempre.
   */
  isPartial?: boolean;
  /** Abono registrado (lo cobrado hasta ahora). */
  amountPaid?: number;
  /** Saldo pendiente (total − abono). */
  balanceDue?: number;
  cashReceived?: number;
  change?: number;
  customer?: {
    name: string;
    email?: string;
    phone?: string;
    taxId?: string;
    /**
     * Optional delivery address line for orders that ship/deliver. Built from
     * the order's shipping address. Omitted for counter POS sales (no address).
     */
    shippingAddress?: string;
    /**
     * [print-fiscal-gate] — alias capturado al cierre de la venta ("Mesa 5",
     * "Cliente mostrador", etc.). El renderer del tiquete lo prefiere sobre
     * `name` cuando está presente, con el distintivo de "Consumidor Final"
     * al lado si el alias coincide con el placeholder.
     */
    customerAlias?: string | null;
  };
  store?: {
    name: string;
    address: string;
    phone: string;
    email: string;
    taxId: string;
    id: number;
    logo?: string;
  };
  organization?: {
    name: string;
    taxId: string;
  };
  /** QUI-1441 — RNT de la tienda, bajo el NIT. Ausente = sin renglón. */
  rnt?: string | null;
  cashier?: string;
  transactionId?: string;
  invoiceDataToken?: string;
  invoiceDataQrUrl?: string;
  /**
   * Set when the sale already produced a validated electronic invoice. Turns the
   * ticket into an informative copy: it points at the invoice instead of
   * repeating its tax breakdown, and the footer stops claiming the document is
   * not DIAN-validated.
   */
  electronicInvoice?: {
    number: string;
    cufe?: string;
  };
  /**
   * QUI-1324 — cuenta todavía sin pagar (carrito del POS sin orden): el
   * tiquete lleva un «Pre-cuenta» pequeño y no imprime método de pago.
   */
  preBill?: boolean;
  /** QUI-1324 — propina sugerida informativa (no se cobra con el tiquete). */
  suggestedTip?: { label: string; amount: number };
  /**
   * QUI-1324 — retención que el cliente agente retenedor practica; `total`
   * ya llega neto de ella.
   */
  withholding?: number;
}

export interface PrinterConfig {
  name: string;
  type: 'thermal' | 'standard' | 'pdf';
  paperWidth: number;
  /**
   * Configured paper format (`store_settings.receipts.pos_ticket_format`).
   * `paperWidth` is derived from it; kept because the `@page size` rule needs
   * the format, not just the width.
   */
  format?: PrintFormat;
  copies: number;
  autoPrint: boolean;
  printHeader: boolean;
  printFooter: boolean;
  printBarcode: boolean;
}

export interface PrintOptions {
  trigger?: PrintTrigger;
  printer?: string;
  copies?: number;
  openCashDrawer?: boolean;
  printReceipt?: boolean;
  smsReceipt?: boolean;
  /** Vendix Print ya avisó cómo quedó el envío: la pantalla no lo repite. */
  onAnnounced?: () => void;
}
