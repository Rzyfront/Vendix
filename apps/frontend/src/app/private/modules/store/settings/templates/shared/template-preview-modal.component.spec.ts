import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { MmToPxService } from '../../../../../../shared/services/print/mm-to-px.service';
import {
  TemplatePreviewModalComponent,
  type TemplatePreviewRequest,
} from './template-preview-modal.component';

describe('TemplatePreviewModalComponent (r9 H18)', () => {
  let fixture: ComponentFixture<TemplatePreviewModalComponent>;

  async function setup(): Promise<void> {
    await TestBed.configureTestingModule({
      imports: [TemplatePreviewModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: MmToPxService, useValue: { mmToPx: (mm: number) => mm * 4 } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(TemplatePreviewModalComponent);
    const request: TemplatePreviewRequest = {
      title: 'Vista previa',
      load: async () => ({ kind: 'html', html: '<p>Hola</p>', subject: 'Asunto' }),
    };
    fixture.componentRef.setInput('request', request);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 20));
    fixture.detectChanges();
  }

  const frame = () => document.querySelector('[data-testid="template-preview-frame"]') as HTMLIFrameElement | null;

  afterEach(() => fixture?.destroy());

  it('renders the email at its nominal 600 px width and scales it, instead of reflowing it', async () => {
    await setup();
    const iframe = frame();
    expect(iframe).toBeTruthy();
    expect(iframe!.style.width).toBe('600px');
    expect(iframe!.style.transform).toMatch(/^scale\(/);
    expect(iframe!.classList).not.toContain('bg-white');
    expect(iframe!.classList).not.toContain('max-w-full');
  });
});
