import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ReasonChipsComponent } from './reason-chips.component';
import { CANCEL_REASON_PRESETS } from '../../constants/cancel-reasons.constant';

describe('ReasonChipsComponent — QUI-1308 motivos rápidos', () => {
  let fixture: ComponentFixture<ReasonChipsComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ReasonChipsComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(ReasonChipsComponent);
  });

  afterEach(() => fixture.destroy());

  const buttons = (): HTMLButtonElement[] =>
    Array.from(fixture.nativeElement.querySelectorAll('button'));

  it('ofrece los 5 motivos de cancelación, en orden', async () => {
    await fixture.whenStable();
    expect(buttons().map((b) => b.textContent?.trim())).toEqual([
      'Error de mesero',
      'Cliente canceló',
      'Producto en mal estado',
      'Producto agotado',
      'Demora en la preparación',
    ]);
    expect(CANCEL_REASON_PRESETS.length).toBe(5);
  });

  it('tocar un motivo lo emite y no envía ningún formulario', async () => {
    await fixture.whenStable();
    const picked: string[] = [];
    fixture.componentInstance.picked.subscribe((value) => picked.push(value));
    buttons()[3].click();
    expect(picked).toEqual(['Producto agotado']);
    expect(buttons().every((b) => b.type === 'button')).toBeTrue();
  });

  it('marca el motivo que coincide con el campo y ninguno si el texto es propio', async () => {
    fixture.componentRef.setInput('selected', ' Cliente canceló ');
    await fixture.whenStable();
    expect(buttons().map((b) => b.getAttribute('aria-pressed'))).toEqual([
      'false', 'true', 'false', 'false', 'false',
    ]);
    fixture.componentRef.setInput('selected', 'Cliente canceló porque llovía');
    await fixture.whenStable();
    expect(buttons().some((b) => b.getAttribute('aria-pressed') === 'true')).toBeFalse();
  });

  it('deshabilitado mientras se envía: no emite', async () => {
    fixture.componentRef.setInput('disabled', true);
    await fixture.whenStable();
    const picked: string[] = [];
    fixture.componentInstance.picked.subscribe((value) => picked.push(value));
    buttons()[0].click();
    expect(buttons().every((b) => b.disabled)).toBeTrue();
    expect(picked).toEqual([]);
  });
});
