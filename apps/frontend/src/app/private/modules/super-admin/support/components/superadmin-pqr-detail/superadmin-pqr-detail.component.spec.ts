import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { SuperadminPqrDetailComponent } from './superadmin-pqr-detail.component';
import { SupportService } from '../../services/support.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

describe('SuperadminPqrDetailComponent — QUI-1271', () => {
  let lastFixture: ComponentFixture<SuperadminPqrDetailComponent>;

  async function render(data: Record<string, unknown>, edit?: string) {
    await TestBed.configureTestingModule({
      imports: [SuperadminPqrDetailComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SupportService, useValue: {} },
        { provide: AuthFacade, useValue: { userId: () => 1 } },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ id: '80' }),
              queryParamMap: convertToParamMap(edit ? { edit } : {}),
            },
          },
        },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(SuperadminPqrDetailComponent);
    lastFixture = fixture;
    fixture.detectChanges();
    TestBed.inject(HttpTestingController)
      .expectOne((req) => req.url.endsWith('/superadmin/support/pqrs/80'))
      .flush({
        success: true,
        data: {
          id: 80,
          ticket_number: 'PQRS-6-00080',
          title: 'Pedido incompleto',
          description: 'Falta un producto en el pedido',
          category: 'CLAIM',
          status: 'NEW',
          created_at: new Date().toISOString(),
          store: { id: 10, name: 'Tienda Norte' },
          comments: [
            { id: 1, author_id: 1, author_name: 'Ana', content: 'Hola', is_internal: false },
          ],
          status_history: [],
          ...data,
        },
      });
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('muestra la PQRS de un cliente final completa y de solo lectura', async () => {
    const host = await render({ sender_origin: 'customer', can_reply: false }, 'content');
    expect(host.textContent).toContain('Tienda Norte');
    expect(host.textContent).toContain('Cliente final');
    expect(host.textContent).toContain('solo lectura: la responde la tienda');
    expect(host.querySelector('.composer')).toBeNull();
    expect(host.querySelector('.comment-edit-btn')).toBeNull();
    expect(host.querySelector('.modal')).toBeNull();
    expect(host.textContent).not.toContain('Asignarme a mí');
  });

  it('permite responder la que envió el equipo de la tienda', async () => {
    const host = await render({ sender_origin: 'store', can_reply: true });
    expect(host.textContent).toContain('Equipo de la tienda');
    expect(host.querySelector('.composer')).not.toBeNull();
    expect(host.textContent).toContain('Asignarme a mí');
    expect(host.textContent).not.toContain('solo lectura');
  });

  it('en una antigua sin dato fiable no inventa el origen', async () => {
    const host = await render({ sender_origin: 'unknown', can_reply: false });
    expect(host.textContent).toContain('Sin dato de origen');
  });

  it('al editar pide 20 caracteres de descripción e indica cuántos faltan', async () => {
    const host = await render(
      { sender_origin: 'store', can_reply: true, description: 'Doce letras.' },
      'content',
    );
    const save = () =>
      host.querySelector<HTMLButtonElement>('.modal .primary-btn')!;
    expect(host.querySelector('.modal')!.textContent).toMatch(/faltan\s+8\)/);
    expect(save().disabled).toBeTrue();

    const area = host.querySelector<HTMLTextAreaElement>(
      'textarea[name="editDescription"]',
    )!;
    area.value = 'Descripción de veinte o más caracteres';
    area.dispatchEvent(new Event('input'));
    await lastFixture.whenStable();
    lastFixture.detectChanges();
    expect(host.querySelector('.modal')!.textContent).not.toContain('faltan');
    expect(save().disabled).toBeFalse();
  });
});
