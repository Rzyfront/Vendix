import { Controller, Get, NotFoundException, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '@common/decorators/public.decorator';
import { PASS_LOGO_PATH, PassImagesService } from './pass-images.service';

/** QUI-1492 — el logo de la tarjeta para Google, que solo lee imágenes públicas. */
@Controller(PASS_LOGO_PATH)
export class PassLogoController {
  constructor(private readonly images: PassImagesService) {}

  @Public()
  @Get(':program/:file')
  async logo(
    @Param('program') program: string,
    @Param('file') file: string,
    @Res() res: Response,
  ): Promise<void> {
    const png = await this.images.read(program, file);
    if (!png) throw new NotFoundException();
    // El nombre cambia con el contenido.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.type('png').send(png);
  }
}
