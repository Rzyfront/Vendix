import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { By } from '@angular/platform-browser';

import { CreateTicketModalComponent } from './create-ticket-modal.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import {
  CreateTicketRequest,
  TicketCategory,
  TicketPriority,
} from '../../models/ticket.model';

describe('CreateTicketModalComponent (QUI-1205)', () => {
  let fixture: ComponentFixture<CreateTicketModalComponent>;
  let component: CreateTicketModalComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CreateTicketModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (v: unknown) => String(v),
            currencySymbol: () => '$',
            decimalPlaces: () => 2,
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(CreateTicketModalComponent);
    component = fixture.componentInstance;
    component.isOpen.set(true);
    fixture.detectChanges();
  });

  function fillValidForm() {
    component.form.patchValue({
      title: 'Unable to export sales report',
      description: 'Clicking export on the sales report returns no file.',
      category: TicketCategory.PROBLEM,
      priority: TicketPriority.P2,
    });
    fixture.detectChanges();
  }

  function findSubmitButton(): HTMLButtonElement {
    const buttons = fixture.debugElement.queryAll(By.css('button'));
    const submitBtn = buttons.find((el) =>
      (el.nativeElement as HTMLButtonElement).textContent?.includes(
        'Crear Ticket',
      ),
    );
    expect(submitBtn).toBeDefined();
    return submitBtn!.nativeElement as HTMLButtonElement;
  }

  it('disables submit when form is invalid and enables it once valid in zoneless mode', () => {
    const submitButton = findSubmitButton();
    expect(component.isSubmitDisabled()).toBeTrue();
    expect(submitButton.disabled).toBeTrue();

    fillValidForm();

    expect(component.isSubmitDisabled()).toBeFalse();
    expect(submitButton.disabled).toBeFalse();
  });

  it('emits save with form values when submitted with valid data', () => {
    const emitted: CreateTicketRequest[] = [];
    component.save.subscribe((payload) => emitted.push(payload));

    fillValidForm();
    findSubmitButton().click();
    fixture.detectChanges();

    expect(emitted.length).toBe(1);
    expect(emitted[0]).toEqual({
      title: 'Unable to export sales report',
      description: 'Clicking export on the sales report returns no file.',
      category: TicketCategory.PROBLEM,
      priority: TicketPriority.P2,
    });
  });

  it('prevents duplicate submissions while loading is true', () => {
    const emitted: CreateTicketRequest[] = [];
    component.save.subscribe((payload) => emitted.push(payload));

    fillValidForm();
    component.loading.set(true);
    fixture.detectChanges();

    const submitButton = findSubmitButton();
    expect(component.isSubmitDisabled()).toBeTrue();
    expect(submitButton.disabled).toBeTrue();

    submitButton.click();
    component.onSubmit();

    expect(emitted.length).toBe(0);
  });

  it('renders image preview via signal after FileReader loads and attaches image to emitted request', async () => {
    const emitted: CreateTicketRequest[] = [];
    component.save.subscribe((payload) => emitted.push(payload));

    const fakeDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
    const originalFileReader = window.FileReader;

    class MockFileReader {
      result: string | ArrayBuffer | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      readAsDataURL(_file: Blob) {
        this.result = fakeDataUrl;
        queueMicrotask(() => {
          this.onload?.({
            target: this,
          } as unknown as ProgressEvent<FileReader>);
        });
      }
    }

    (window as unknown as { FileReader: typeof FileReader }).FileReader =
      MockFileReader as unknown as typeof FileReader;

    try {
      const file = new File(['png-bytes'], 'screenshot.png', {
        type: 'image/png',
      });
      const input = { files: [file], value: 'C:\\fakepath\\screenshot.png' };

      component.onFileSelected({
        target: input,
      } as unknown as Event);

      await Promise.resolve();
      fixture.detectChanges();

      expect(input.value).toBe('');
      expect(component.selectedImages().length).toBe(1);

      const previewImg = fixture.debugElement.query(By.css('img'));
      expect(previewImg).not.toBeNull();
      expect((previewImg.nativeElement as HTMLImageElement).src).toBe(
        fakeDataUrl,
      );

      fillValidForm();
      component.onSubmit();

      expect(emitted.length).toBe(1);
      expect(emitted[0].attachments).toEqual([
        {
          base64_data: 'iVBORw0KGgoAAAANSUhEUg==',
          file_name: 'screenshot.png',
          mime_type: 'image/png',
        },
      ]);
    } finally {
      window.FileReader = originalFileReader;
    }
  });

  it('removes attached image and updates preview reactively', () => {
    const file = new File(['png'], 'capture.png', { type: 'image/png' });
    component.selectedImages.set([
      {
        file,
        preview: 'data:image/png;base64,AAAA',
        base64: 'AAAA',
      },
    ]);
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.css('img'))).not.toBeNull();

    component.removeImage(0);
    fixture.detectChanges();

    expect(component.selectedImages().length).toBe(0);
    expect(fixture.debugElement.query(By.css('img'))).toBeNull();
  });

  it('resets form and selected images when modal closes after being open', () => {
    const file = new File(['png'], 'capture.png', { type: 'image/png' });
    fillValidForm();
    component.selectedImages.set([
      {
        file,
        preview: 'data:image/png;base64,AAAA',
        base64: 'AAAA',
      },
    ]);
    fixture.detectChanges();

    component.isOpen.set(false);
    fixture.detectChanges();

    expect(component.form.value).toEqual({
      title: '',
      description: '',
      category: 'QUESTION',
      priority: 'P3',
    });
    expect(component.selectedImages().length).toBe(0);
  });

  it('updates isOpen model and emits closed on cancel', () => {
    let closedCalls = 0;
    const isOpenChanges: boolean[] = [];
    component.closed.subscribe(() => closedCalls++);
    component.isOpen.subscribe((val) => isOpenChanges.push(val));

    fillValidForm();
    component.onCancel();
    fixture.detectChanges();

    expect(component.isOpen()).toBeFalse();
    expect(closedCalls).toBe(1);
    expect(isOpenChanges).toContain(false);
    expect(component.form.value.title).toBe('');
  });
});
