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

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: TenantFacade,
          useValue: {
            getCurrentDomainConfig: () => ({
              customConfig: { branding: { name: 'Roku' } },
            }),
          },
        },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        { provide: ToastService, useValue: { success: () => undefined, warning: () => undefined } },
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
    expect(service.buildText(order([]), { customerName: 'Carla Ruiz' }).startsWith('Hola, soy *Carla Ruiz*! Acabo de comprar en *Roku*')).toBeTrue();
    expect(service.buildText(order([])).startsWith('Hola! Acabo de comprar en *Roku*')).toBeTrue();
  });
});
