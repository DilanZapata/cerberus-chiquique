import { Controller, Get, Query } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { KioskAttemptsService } from './kiosk-attempts.service';
import { CurrentUser, AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';

/** Consulta (solo lectura) de todo lo que se le pidio al kiosco y lo que respondio el sistema. */
@Controller('kiosk-attempts')
export class KioskAttemptsController {
  constructor(private readonly service: KioskAttemptsService) {}

  /** Que personas marcaron desde cada IP (ver KioskAttemptsService.ipSummary). */
  @Roles(UserRole.ADMIN, UserRole.HR, UserRole.SUPERVISOR)
  @Get('ips')
  ips(
    @Query('userId') userId: string | undefined,
    @Query('from') from: string,
    @Query('to') to: string,
    @CurrentUser() currentUser: AuthenticatedUser,
  ) {
    return this.service.ipSummary(currentUser, { userId, from, to });
  }

  @Roles(UserRole.ADMIN, UserRole.HR, UserRole.SUPERVISOR)
  @Get()
  list(
    @Query('userId') userId: string | undefined,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('outcome') outcome: string | undefined,
    @CurrentUser() currentUser: AuthenticatedUser,
  ) {
    return this.service.list(currentUser, { userId, from, to, outcome });
  }
}
