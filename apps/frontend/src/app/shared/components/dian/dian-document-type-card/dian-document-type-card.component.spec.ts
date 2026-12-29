import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { DIAN_API_CONTEXT, type DianApiContext } from '../../../services/dian';
import type { FiscalReadinessAxis } from '../fiscal-readiness.interface';
import { DianDocumentTypeCardComponent } from './dian-document-type-card.component';

/** QUI-1433: «Sin configurar» solo cuando de verdad no hay configuración. */
describe('DianDocumentTypeCardComponent — estado', () => {
  let fixture: ComponentFixture<DianDocumentTypeCardComponent>;

  const axis = (over: Partial<FiscalReadinessAxis>): FiscalReadinessAxis => ({
    configuration_type: 'support_document',
    label: 'Documento soporte',
    config_id: 7,
    environment: 'test',
    enablement_status: 'not_started',
    readiness: null,
    resolutions: [],
    ...over,
  });

  async function badge(over: Partial<FiscalReadinessAxis>): Promise<string> {
    fixture.componentRef.setInput('axis', axis(over));
    await fixture.whenStable();
    const el: HTMLElement = fixture.nativeElement;
    return el.querySelector('app-badge')?.textContent?.trim() ?? '';
  }

  beforeEach(() => {
    const context: Pick<DianApiContext, 'capabilities'> = {
      capabilities: () =>
        ({ writeConfig: true }) as ReturnType<DianApiContext['capabilities']>,
    };
    TestBed.configureTestingModule({
      imports: [DianDocumentTypeCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DIAN_API_CONTEXT, useValue: context },
      ],
    });
    fixture = TestBed.createComponent(DianDocumentTypeCardComponent);
  });

  it('con la configuración guardada y el set sin enviar dice qué falta', async () => {
    expect(await badge({})).toBe('Falta el set de pruebas');
  });

  it('sin configuración dice «Sin configurar»', async () => {
    expect(await badge({ config_id: null, environment: null })).toBe(
      'Sin configurar',
    );
  });

  it('los demás estados conservan su rótulo', async () => {
    expect(await badge({ enablement_status: 'testing' })).toBe('En habilitación');
    expect(await badge({ enablement_status: 'enabled' })).toBe('Habilitado');
  });
});
