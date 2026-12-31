import { Body, Controller, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { KioskService } from './kiosk.service';
import { requestMeta } from '../../common/utils/attempt-log.util';
import { KioskClockDto } from './dto/kiosk-clock.dto';
import { KioskFaceClockDto } from './dto/kiosk-face-clock.dto';
import { Public } from '../../common/decorators/public.decorator';

/**
 * Sin autenticacion de dispositivo: el kiosco identifica su propia sede (y
 * por lo tanto la empresa) por proximidad GPS, igual que el marcaje de
 * autoservicio movil. Ver KioskService.findNearbyWorkSites.
 */
@Public()
@Controller('kiosk')
export class KioskController {
  constructor(private readonly kioskService: KioskService) {}

  @Post('clock')
  clock(@Body() dto: KioskClockDto, @Req() req: Request) {
    return this.kioskService.clock(dto, requestMeta(req));
  }

  @Post('face-clock')
  faceClock(@Body() dto: KioskFaceClockDto, @Req() req: Request) {
    return this.kioskService.faceClock(dto, requestMeta(req));
  }

  /** Solo identifica el rostro, sin registrar ninguna marca -- para el sondeo periodico de la camara mientras busca a alguien. */
  @Post('face-probe')
  identifyFace(@Body() dto: KioskFaceClockDto) {
    return this.kioskService.identifyFace(dto);
  }
}
