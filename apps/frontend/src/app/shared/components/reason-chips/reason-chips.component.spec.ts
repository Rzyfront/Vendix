import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ReasonChipsComponent } from './reason-chips.component';
import {
  applyReason,
  CANCEL_REASON_PRESETS,
  reasonNeedsDetail,
} from '../../constants/cancel-reasons.constant';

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

  it('ofrece los motivos de cancelación, en orden', async () => {
    await fixture.whenStable();
    expect(buttons().map((b) => b.textContent?.trim())).toEqual([
      'Cliente cambió de opinión',
      'Error del mesero',
      'Agotado',
      'Demora',
      'Plato en mal estado',
      'Pedido doble',
      'Prueba',
      'Otro',
    ]);
  });

  it('tocar un motivo lo emite y no envía ningún formulario', async () => {
    await fixture.whenStable();
    const picked: string[] = [];
    fixture.componentInstance.picked.subscribe((value) => picked.push(value));
    buttons()[2].click();
    expect(picked).toEqual(['Agotado']);
    expect(buttons().every((b) => b.type === 'button')).toBeTrue();
  });

  it('marca el motivo que coincide con el campo y ninguno si el texto es propio', async () => {
    fixture.componentRef.setInput('selected', ' Error del mesero: marcó otra mesa ');
    await fixture.whenStable();
    expect(buttons().map((b) => b.getAttribute('aria-pressed'))).toEqual([
      'false', 'true', 'false', 'false', 'false', 'false', 'false', 'false',
    ]);
    fixture.componentRef.setInput('selected', 'Demora de media hora');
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

describe('QUI-1349 · motivo de la lista con comentario', () => {
  const pick = (text: string, reason: string) => applyReason(text, reason, CANCEL_REASON_PRESETS);

  it('cambia el motivo y conserva lo que la persona ya escribió', () => {
    expect(pick('', 'Demora')).toBe('Demora');
    expect(pick('Demora', 'Agotado')).toBe('Agotado');
    expect(pick('Demora: esperó mucho', 'Agotado')).toBe('Agotado: esperó mucho');
    expect(pick('llegó frío', 'Plato en mal estado')).toBe('Plato en mal estado: llegó frío');
    expect(pick('Demora', 'Otro')).toBe('Otro: ');
    expect(pick('Otro: ', 'Demora')).toBe('Demora');
  });

  it('solo «Otro» exige explicación', () => {
    for (const text of ['Otro', 'otro', 'OTRO:', 'Otro: ', 'Otro: xy']) expect(reasonNeedsDetail(text)).toBeTrue();
    for (const text of ['', null, 'Demora', 'Otro: se fue la luz', 'Otro cliente lo pidió']) {
      expect(reasonNeedsDetail(text)).toBeFalse();
    }
  });
});
