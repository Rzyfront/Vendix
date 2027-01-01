import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, Subject, of, throwError } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../shared/components';
import { McpChangeDetailComponent } from './mcp-change-detail.component';
import { McpChangesListComponent } from './mcp-changes-list.component';
import { type McpChange, McpChangesService } from './mcp-changes.service';

const CHANGE: McpChange = {
  id: 5,
  status: 'pending',
  title: 'Café 500 g',
  lines: ['• Precio: 12.000 → 13.000'],
  store_name: 'Tienda Norte',
  connection_name: 'Claude de Laura',
  result: null,
  created_at: '2026-12-25T12:00:00Z',
  expires_at: '2026-12-25T12:30:00Z',
};
const SETTINGS = {
  platform_enabled: true,
  enabled: true,
  blocked: false,
  changes_enabled: false,
  can_manage: true,
};

/** QUI-1385 · Como dueño, quiero ver qué propone mi IA y aprobarlo o descartarlo. */
describe('Cambios propuestos por una IA', () => {
  let api: jasmine.SpyObj<McpChangesService>;
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

  beforeEach(() => {
    params = new BehaviorSubject(convertToParamMap({ id: '5' }));
    api = jasmine.createSpyObj<McpChangesService>('McpChangesService', [
      'settings', 'setEnabled', 'list', 'get', 'answer',
    ]);
    api.settings.and.returnValue(of(SETTINGS));
    api.setEnabled.and.callFake((changes_enabled) => of({ ...SETTINGS, changes_enabled }));
    api.get.and.callFake((id) => of({ ...CHANGE, id }));
    TestBed.configureTestingModule({
      imports: [McpChangeDetailComponent, McpChangesListComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { paramMap: params } },
        { provide: McpChangesService, useValue: api },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    });
  });

  async function detail() {
    const fixture = TestBed.createComponent(McpChangeDetailComponent);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const button = (name: string) =>
      el.querySelector<HTMLButtonElement>(`[data-testid="mcp-change-${name}"] button`);
    return { fixture, el, button };
  }

  it('muestra tienda, conexión, antes y después, y aprueba una sola vez', async () => {
    const answer = new Subject<McpChange>();
    api.answer.and.returnValue(answer);
    const { fixture, el, button } = await detail();
    for (const text of ['Tienda Norte', 'Claude de Laura', 'Precio: 12.000 → 13.000', 'Por aprobar']) {
      expect(el.textContent).toContain(text);
    }
    button('approve')!.click();
    fixture.componentInstance.answer('approve');
    expect(api.answer).toHaveBeenCalledOnceWith(5, 'approve');

    answer.next({ ...CHANGE, status: 'applied', result: '✅ Precio cambiado.' });
    await fixture.whenStable();
    expect(el.textContent).toContain('Aplicado');
    expect(el.textContent).toContain('✅ Precio cambiado.');
    expect(button('approve')).toBeNull();
  });

  it('un texto largo va completo en su recuadro, con sus párrafos', async () => {
    const long = `• Texto: ${'Términos de la tienda. '.repeat(60)}\nFin del texto`;
    api.get.and.returnValue(of({ ...CHANGE, lines: ['• Título: Términos', long] }));
    const { el } = await detail();
    const boxes = el.querySelectorAll('[data-testid="mcp-change-long"]');
    expect(boxes.length).toBe(1);
    expect(boxes[0].textContent).toBe(long);
    expect(el.textContent).toContain('• Título: Términos');
  });

  it('descartar no aprueba', async () => {
    api.answer.and.returnValue(of({ ...CHANGE, status: 'cancelled' }));
    const { fixture, el, button } = await detail();
    button('discard')!.click();
    await fixture.whenStable();
    expect(api.answer).toHaveBeenCalledOnceWith(5, 'discard');
    expect(el.textContent).toContain('Descartado');
  });

  it('otro aviso abre su cambio en la misma pantalla', async () => {
    const { fixture } = await detail();
    params.next(convertToParamMap({ id: '6' }));
    await fixture.whenStable();
    expect(fixture.componentInstance.change()?.id).toBe(6);
  });

  it('uno ajeno no se ve: sin botones y con reintentar', async () => {
    api.get.and.returnValue(throwError(() => ({ error: { error_code: 'MCP_CHANGE_NOT_FOUND' } })));
    const { el, button } = await detail();
    expect(button('approve')).toBeNull();
    expect(el.textContent).toContain('Reintentar');
  });

  it('un enlace con número inválido lo dice y no se queda cargando', async () => {
    params.next(convertToParamMap({ id: 'abc' }));
    const { el } = await detail();
    expect(api.get).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Ese enlace no es válido');
    expect(el.textContent).not.toContain('Cargando');
  });

  it('con 50 cambios avisa que solo salen los más recientes', async () => {
    api.list.and.returnValue(of(Array.from({ length: 50 }, (_, id) => ({ ...CHANGE, id: id + 1 }))));
    const fixture = TestBed.createComponent(McpChangesListComponent);
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Se muestran los 50 más recientes');
  });

  it('la lista pone primero los que esperan y enciende el permiso de la tienda', async () => {
    api.list.and.returnValue(of([{ ...CHANGE, id: 9, title: 'Viejo', status: 'applied' }, CHANGE]));
    const fixture = TestBed.createComponent(McpChangesListComponent);
    await fixture.whenStable();
    const links = [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLAnchorElement>('li a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '/admin/integrations/mcp/cambios/5',
      '/admin/integrations/mcp/cambios/9',
    ]);
    fixture.componentInstance.turn(true);
    expect(api.setEnabled).toHaveBeenCalledOnceWith(true);
    expect(fixture.componentInstance.settings()?.changes_enabled).toBeTrue();
  });
});
