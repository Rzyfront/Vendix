import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { DefaultTaxesFormComponent } from './default-taxes-form.component';

describe('DefaultTaxesFormComponent (sales taxes only)', () => {
  function create(): DefaultTaxesFormComponent {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection()],
    });
    const fixture = TestBed.createComponent(DefaultTaxesFormComponent);
    return fixture.componentInstance;
  }

  it('does not offer withholding as a tax type', () => {
    const cmp = create();
    const values = cmp.typeOptions.map((o) => String(o.value));

    expect(values).toEqual(['VAT', 'INC']);
    expect(values.some((v) => /withhold|rete/i.test(v))).toBe(false);
    expect(cmp.typeOptions.some((o) => /retenci/i.test(o.label))).toBe(false);
  });

  it('does not offer ICA (C3)', () => {
    expect(create().typeOptions.some((o) => /ica/i.test(String(o.value)))).toBe(false);
  });

  it('defaults mode offers only IVA/INC rows and no 2.5% retention', () => {
    const cmp = create();

    const value = cmp.getValue();

    expect(value.mode).toBe('defaults');
    expect(value.taxes.map((t) => t.type)).toEqual(['VAT', 'VAT', 'VAT', 'INC']);
    expect(value.taxes.some((t) => t.percentage === 2.5)).toBe(false);
    expect(value.taxes.some((t) => /rete|retenci/i.test(t.name))).toBe(false);
  });
});
