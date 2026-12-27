import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';

import { StopReleaseModalComponent } from './stop-release-modal.component';
import { ReleaseStopDto } from '../../interfaces/planilla.interface';

describe('StopReleaseModalComponent (QUI-1376)', () => {
  const create = (busy: boolean) => {
    TestBed.configureTestingModule({
      imports: [StopReleaseModalComponent],
      providers: [provideZonelessChangeDetection()],
    });
    const fixture = TestBed.createComponent(StopReleaseModalComponent);
    fixture.componentRef.setInput('stop', {
      id: 1,
      stop_sequence: 1,
      dispatch_note: { dispatch_number: 'REM-1', customer_name: 'Cliente' },
    });
    fixture.componentRef.setInput('busy', busy);
    const sent: ReleaseStopDto[] = [];
    fixture.componentInstance.submitted.subscribe((dto) => sent.push(dto));
    return { component: fixture.componentInstance, sent };
  };

  it('envía el motivo sin espacios sobrantes; solo espacios no cuenta', () => {
    const { component, sent } = create(false);
    component.reason = '     ';
    component.submit();
    component.reason = ' No alcanzó el tiempo ';
    component.submit();
    expect(sent).toEqual([{ reason: 'No alcanzó el tiempo' }]);
  });

  it('un segundo toque mientras guarda no envía nada', () => {
    const { component, sent } = create(true);
    component.reason = 'No alcanzó el tiempo';
    component.submit();
    expect(sent).toEqual([]);
  });
});
