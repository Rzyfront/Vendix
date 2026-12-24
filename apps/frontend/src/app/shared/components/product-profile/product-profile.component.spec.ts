import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { rememberImageSizes } from '../../utils/image-sizes.util';
import { CurrencyFormatService } from '../../pipes/currency';
import { ProductProfileComponent } from './product-profile.component';

/** Como cocinero, quiero ver nítida la foto de la ficha, aunque sea horizontal. */
describe('ProductProfileComponent — foto principal', () => {
  const sizesFor = async (width: number, height: number) => {
    const image_url = `https://img.invalid/ficha-${width}x${height}.webp`;
    rememberImageSizes({
      [image_url]: { base: `${image_url}/`, widths: [160, 320, 480], width, height },
    });
    TestBed.configureTestingModule({
      imports: [ProductProfileComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (value: number) => `$${value}` },
        },
      ],
    });
    const fixture = TestBed.createComponent(ProductProfileComponent);
    fixture.componentRef.setInput('product', { id: 1, name: 'Arepa', image_url });
    await fixture.whenStable();
    return (fixture.nativeElement as HTMLElement).querySelector('header img')!.getAttribute('sizes');
  };

  it('una foto 16:9 pide el ancho que necesita para llenar el alto del marco', async () => {
    expect(await sizesFor(1600, 900)).toBe('200px');
  });

  it('una foto cuadrada pide el ancho del marco', async () => {
    expect(await sizesFor(900, 900)).toBe('112px');
  });
});
