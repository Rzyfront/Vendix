import { TestBed } from '@angular/core/testing';

import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import {
  WhatsappOrderMessageService,
  WhatsappOrderSummary,
} from './whatsapp-order-message.service';

/**
 * Como tienda que recibe el pedido por WhatsApp, quiero que cada línea diga
 * qué variante y qué adiciones pidió el cliente, para preparar lo correcto
 * sin abrir el admin (E2E D4 y variantes).
 */
describe('WhatsappOrderMessageService — líneas del pedido', () => {
  let service: WhatsappOrderMessageService;
  let checkout: { whatsapp_checkout?: boolean; whatsapp_number?: string };

  beforeEach(() => {
    checkout = { whatsapp_checkout: true, whatsapp_number: '+57 300 111 2233' };
    TestBed.configureTestingModule({
      providers: [
        {
          provide: TenantFacade,
          useValue: {
            getCurrentDomainConfig: () => ({
              customConfig: { branding: { name: 'Roku' }, ecommerce: { checkout } },
            }),
          },
        },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        { provide: ToastService, useValue: {} },
      ],
    });
    service = TestBed.inject(WhatsappOrderMessageService);
  });

  const order = (items: WhatsappOrderSummary['items']): WhatsappOrderSummary => ({
    order_number: 'ORD-1',
    total: 51150,
    items,
  });

  it('D4 · la línea con adiciones las nombra debajo, con el precio que ya las incluye', () => {
    const text = service.buildText(
      order([
        { name: 'Pizza Margarita', variant_sku: null, addons: ['Extra queso'], quantity: 1, total_price: 50000 },
        { name: 'Tampico', variant_sku: null, quantity: 1, total_price: 1150 },
      ]),
    );
    expect(text).toContain('  - Pizza Margarita x1 — $50000\n      + Extra queso\n  - Tampico x1 — $1150');
  });

  it('variantes · usa los atributos de la variante, no el SKU', () => {
    const text = service.buildText(
      order([
        { name: 'Parlante JBL', variant_sku: 'ROKU-AUDI-JBL-0006-V12', variant_attributes: '{"color":"Azul"}', quantity: 1, total_price: 1 },
        { name: 'Camiseta', variant_sku: 'QA-CAM-S', variant_attributes: '[{"attribute_name":"Talla","attribute_value":"S"}]', quantity: 2, total_price: 2 },
      ]),
    );
    expect(text).toContain('  - Parlante JBL (Color: Azul) x1');
    expect(text).toContain('  - Camiseta (Talla: S) x2');
    expect(text).not.toContain('ROKU-AUDI-JBL-0006-V12');
    expect(text).not.toContain('QA-CAM-S');
  });

  it('variantes · sin atributos cae al SKU', () => {
    const text = service.buildText(
      order([{ name: 'Camiseta', variant_sku: 'QA-CAM-S', variant_attributes: null, quantity: 1, total_price: 1 }]),
    );
    expect(text).toContain('  - Camiseta (QA-CAM-S) x1');
  });

  it('saludo · con nombre saluda con el nombre; sin nombre, saludo genérico', () => {
    expect(service.buildText(order([]), { customerName: 'Carla Ruiz' }).startsWith('Hola, soy *Carla Ruiz*! Ya hice mi pedido en *Roku*')).toBeTrue();
    expect(service.buildText(order([])).startsWith('Hola! Ya hice mi pedido en *Roku*')).toBeTrue();
  });

  it('QUI-1543 · lleva número, productos, entrega, forma de pago y total, y va al chat de la tienda', () => {
    const url = service.chatUrl(
      { ...order([{ name: 'Tampico', variant_sku: null, quantity: 2, total_price: 2300 }]), shipping_cost: 5000 },
      {
        contactPhone: '3001234567',
        deliveryLines: ['*Entrega:* Domicilio', '*Dirección:* Calle 1 #2-3, Medellín'],
        payment: 'Transferencia (pendiente)',
      },
    );
    expect(url.startsWith('https://wa.me/573001112233?text=')).toBeTrue();
    const text = decodeURIComponent(url.split('?text=')[1]);
    for (const part of ['*Pedido:* ORD-1', 'Tampico x2', '*Entrega:* Domicilio', 'Calle 1 #2-3, Medellín', '*Envío:* $5000', '*Forma de pago:* Transferencia (pendiente)', '*Total:* $51150']) {
      expect(text).withContext(part).toContain(part);
    }
  });

  it('QUI-1543 · sin tarifa de envío lo dice y no presenta el total como final', () => {
    const text = service.buildText(order([]), { pendingShipping: true });
    expect(text).toContain('*Envío:* por definir con la tienda');
    expect(text).toContain('*Total (sin envío):*');
  });

  it('QUI-1543 · apagada o sin número no envía a nadie', () => {
    expect(service.enabled()).toBeTrue();
    checkout.whatsapp_number = '';
    expect(service.enabled()).toBeFalse();
    checkout = { whatsapp_checkout: false, whatsapp_number: '3001112233' };
    expect(service.enabled()).toBeFalse();
  });
});
