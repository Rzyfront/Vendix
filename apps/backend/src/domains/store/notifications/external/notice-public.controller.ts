import {
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  Res,
  applyDecorators,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../../../../common/decorators/public.decorator';
import { NoticeDeliveriesService } from './notice-deliveries.service';
import { NoticeLinksService, type NoticeLinkKind, type NoticeLinkPayload } from './notice-links.service';
import { escapeHtml, noticePage, noticePageButton } from './notice-messages';
import { NoticeRecipientsService } from './notice-recipients.service';

const PublicPage = () =>
  applyDecorators(
    Public(),
    HttpCode(200),
    Throttle({ default: { limit: 60, ttl: 60_000 } }),
    Header('Content-Type', 'text/html; charset=utf-8'),
    Header('Cache-Control', 'no-store'),
    Header('Referrer-Policy', 'no-referrer'),
    Header('X-Robots-Tag', 'noindex, nofollow'),
    Header(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    ),
  );

/**
 * QUI-1379 · Páginas que abren los enlaces firmados. Un `GET` nunca cambia
 * nada (los antivirus de correo abren los enlaces): lo hace el botón. Todo
 * enlace inválido, vencido o retirado responde lo mismo, sin decir de quién era.
 */
@Controller('public/notices')
export class NoticePublicController {
  constructor(
    private readonly links: NoticeLinksService,
    private readonly recipients: NoticeRecipientsService,
    private readonly deliveries: NoticeDeliveriesService,
  ) {}

  @Get('detail')
  @PublicPage()
  async detail(@Res({ passthrough: true }) res: Response, @Query('t') token?: string): Promise<string> {
    const link = this.links.verify(token, ['detail', 'sample']);
    const content = link && (await this.deliveries.detail(link));
    if (!content) return this.invalid(res);
    return noticePage(content.subject, content.detail_html);
  }

  @Get('confirm')
  @PublicPage()
  async askConfirm(@Res({ passthrough: true }) res: Response, @Query('t') token?: string): Promise<string> {
    const info = await this.info(token, 'confirm');
    if (info?.status === 'active') return CONFIRMED;
    if (info?.status !== 'pending') return this.invalid(res);
    return noticePage(
      '¿Quieres recibirlo?',
      `<p>${escapeHtml(info.store_name)} te enviará ${escapeHtml(info.what)}.</p>${noticePageButton(token as string, 'Sí, quiero recibirlo')}`,
    );
  }

  @Post('confirm')
  @PublicPage()
  async confirm(@Res({ passthrough: true }) res: Response, @Query('t') token?: string): Promise<string> {
    const link = this.links.verify(token, ['confirm']);
    return link && (await this.recipients.confirm(link)) ? CONFIRMED : this.invalid(res);
  }

  @Get('stop')
  @PublicPage()
  async askStop(@Res({ passthrough: true }) res: Response, @Query('t') token?: string): Promise<string> {
    const info = await this.info(token, 'stop');
    if (!info) return this.invalid(res);
    if (info.status === 'opted_out') return STOPPED;
    return noticePage(
      '¿Quieres dejar de recibirlo?',
      `<p>${escapeHtml(info.store_name)} te envía ${escapeHtml(info.what)}.</p>${noticePageButton(token as string, 'Dejar de recibir')}`,
    );
  }

  @Post('stop')
  @PublicPage()
  async stop(@Res({ passthrough: true }) res: Response, @Query('t') token?: string): Promise<string> {
    const link = this.links.verify(token, ['stop']);
    return link && (await this.recipients.stop(link)) ? STOPPED : this.invalid(res);
  }

  private async info(token: string | undefined, kind: NoticeLinkKind) {
    const link: NoticeLinkPayload | null = this.links.verify(token, [kind]);
    return link && this.recipients.publicInfo(link);
  }

  private invalid(res: Response): string {
    res.status(410);
    return INVALID;
  }
}

const CONFIRMED = noticePage('Listo', '<p>Desde ahora lo vas a recibir.</p>');
const STOPPED = noticePage('Listo', '<p>No lo vas a recibir más.</p>');
const INVALID = noticePage('Enlace vencido', '<p>Este enlace ya no está disponible.</p>');
