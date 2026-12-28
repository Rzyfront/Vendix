import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import type { AddiLateAnswer } from '../services/addi-payments.service';

/** QUI-1406 — qué pasó con una compra que Addi aprobó tarde y no canceló. */
export class AddiLateAnswerDto {
  @ApiProperty({
    enum: ['returned', 'paid'],
    description: '`returned`: Addi ya la canceló. `paid`: Addi se la pagó a la tienda.',
  })
  @IsIn(['returned', 'paid'])
  answer!: AddiLateAnswer;
}
