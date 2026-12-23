import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { AppUpdateService, UpdateNotice } from '../../../core/app-update/app-update.service';
import { UpdateNoticeComponent } from './update-notice.component';

describe('UpdateNoticeComponent (QUI-1332)', () => {
  const notice = signal<UpdateNotice | null>(null);
  const shownInline = signal(false);
  const updates = {
    notice,
    shownInline,
    later: jasmine.createSpy('later'),
    update: jasmine.createSpy('update'),
    hold: () => undefined,
    registerInlineHost: () => {
      shownInline.set(true);
      return () => shownInline.set(false);
    },
  };

  async function render(inline = false): Promise<ComponentFixture<UpdateNoticeComponent>> {
    const fixture = TestBed.createComponent(UpdateNoticeComponent);
    fixture.componentRef.setInput('inline', inline);
    await fixture.whenStable();
    return fixture;
  }
  const buttons = (f: ComponentFixture<unknown>) =>
    [...(f.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('.notice__actions button')];

  beforeEach(() => {
    notice.set({ kind: 'available' });
    updates.later.calls.reset();
    updates.update.calls.reset();
    TestBed.configureTestingModule({ providers: [{ provide: AppUpdateService, useValue: updates }] });
  });

  it('«Recordarme más tarde» es la opción principal, y no le quita el foco a la persona', async () => {
    const input = document.body.appendChild(document.createElement('input'));
    input.focus();
    const f = await render();
    expect(f.nativeElement.textContent).toContain('Nueva actualización disponible');
    expect(buttons(f).map((b) => b.textContent!.trim())).toEqual(['Recordarme más tarde', 'Actualizar']);
    expect(document.activeElement).toBe(input);
    input.remove();
    buttons(f)[0].click();
    f.nativeElement.querySelector('.notice__close').click();
    expect(updates.later).toHaveBeenCalledTimes(2);
    buttons(f)[1].click();
    expect(updates.update).toHaveBeenCalledTimes(1);
  });

  it('dice exactamente qué pasa cuando una sección se actualizó y qué se pierde', async () => {
    const f = await render();
    notice.set({ kind: 'section-updated', url: '/x' });
    await f.whenStable();
    expect(f.nativeElement.textContent).toContain('Esta sección se actualizó, actualiza para continuar');
    notice.set({ kind: 'confirm', lost: ['el cobro que tienes abierto'], url: null, update: true });
    await f.whenStable();
    expect(f.nativeElement.textContent).toContain('se pierde: el cobro que tienes abierto');
  });

  it('en cocina solo sale la franja, no el flotante', async () => {
    const floating = await render();
    const inline = await render(true);
    await floating.whenStable();
    expect(floating.nativeElement.querySelector('.notice')).toBeNull();
    expect(inline.nativeElement.querySelector('.notice--inline')).not.toBeNull();
    inline.destroy();
    await floating.whenStable();
    expect(floating.nativeElement.querySelector('.notice')).not.toBeNull();
  });
});
