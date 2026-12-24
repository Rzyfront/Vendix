import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Subject, of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { TemplatesApiService } from './templates-api.service';
import type { TemplateUse, TemplateUseKind } from './templates.model';
import { TemplateRemovalComponent, type TemplateRemovalTarget } from './template-removal.component';

/** QUI-1199 r11 H14 · a double click never sends the usage query or the DELETE twice. */
describe('TemplateRemovalComponent', () => {
  const target: TemplateRemovalTarget = { channel: 'email', ref: '7', name: 'Navidad' };
  let api: jasmine.SpyObj<TemplatesApiService>;
  let toast: jasmine.SpyObj<ToastService>;

  function setup(): TemplateRemovalComponent {
    api = jasmine.createSpyObj<TemplatesApiService>('TemplatesApiService', ['usage', 'remove']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [TemplateRemovalComponent],
      providers: [
        provideRouter([]),
        { provide: TemplatesApiService, useValue: api },
        { provide: ToastService, useValue: toast },
      ],
    });
    return TestBed.createComponent(TemplateRemovalComponent).componentInstance;
  }

  it('ignores a second «Eliminar» while the usage query is in flight', async () => {
    const component = setup();
    const usage = new Subject<{ in_use: boolean; uses: [] }>();
    api.usage.and.returnValue(usage.asObservable() as never);

    const first = component.start(target);
    await component.start(target);
    usage.next({ in_use: false, uses: [] });
    usage.complete();
    await first;

    expect(api.usage).toHaveBeenCalledTimes(1);
    expect(component.busy()).toBeFalse();
  });

  it('sends one DELETE on a double confirmation and reports one success', async () => {
    const component = setup();
    api.usage.and.returnValue(of({ in_use: false, uses: [] }) as never);
    const removal = new Subject<unknown>();
    api.remove.and.returnValue(removal.asObservable());
    await component.start(target);

    const remove = (component as unknown as { remove: () => Promise<void> }).remove.bind(component);
    const first = remove();
    await remove();
    removal.next({});
    removal.complete();
    await first;

    expect(api.remove).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('«Ir a cambiarlo» opens Avisos a clientes for the notices, and keeps the other links', async () => {
    setup();
    const use = (kind: TemplateUseKind): TemplateUse => ({ kind, ref: kind, label: kind, active: true });
    const kinds: TemplateUseKind[] = ['order_event', 'automatic_email', 'product', 'print_format'];
    api.usage.and.returnValue(of({ in_use: true, uses: kinds.map(use) }) as never);
    const fixture = TestBed.createComponent(TemplateRemovalComponent);
    await fixture.componentInstance.start(target);
    await fixture.whenStable();

    const links = Array.from(document.querySelectorAll('[data-testid="template-in-use"] a'));
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/admin/settings/general/notificaciones?seccion=clientes',
      '/admin/settings/general/notificaciones?seccion=clientes',
      '/admin/products',
    ]);
  });
});
