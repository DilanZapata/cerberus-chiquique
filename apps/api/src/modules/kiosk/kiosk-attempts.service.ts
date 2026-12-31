import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { addDays } from '../../common/utils/time.util';

const MAX_ROWS = 500;
/** Valor especial de `userId` para ver solo las solicitudes que no se pudieron atribuir a ningun empleado. */
export const UNIDENTIFIED = 'SIN_IDENTIFICAR';

@Injectable()
export class KioskAttemptsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Todas las solicitudes que llegaron al kiosco en un rango (las exitosas
   * y las rechazadas) con lo que el sistema le respondio a cada persona.
   * `userId` vacio = todos los empleados de la empresa; UNIDENTIFIED = las
   * que no se pudieron atribuir a nadie (cedula inexistente, rostro no
   * reconocido, fuera de la sede).
   */
  async list(
    currentUser: AuthenticatedUser,
    filters: { userId?: string; from: string; to: string; outcome?: string },
  ) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(filters.from) || !/^\d{4}-\d{2}-\d{2}$/.test(filters.to)) {
      throw new BadRequestException('Las fechas deben tener el formato AAAA-MM-DD.');
    }
    const rangeStart = new Date(`${filters.from}T00:00:00`);
    const rangeEnd = addDays(new Date(`${filters.to}T00:00:00`), 1);

    const where: Prisma.KioskAttemptWhereInput = {
      companyId: currentUser.companyId,
      createdAt: { gte: rangeStart, lt: rangeEnd },
    };
    if (filters.userId === UNIDENTIFIED) where.userId = null;
    else if (filters.userId) where.userId = filters.userId;
    if (filters.outcome && ['SUCCESS', 'REJECTED', 'ERROR'].includes(filters.outcome)) where.outcome = filters.outcome;

    const [rows, grouped] = await Promise.all([
      this.prisma.kioskAttempt.findMany({
        where,
        include: { user: { select: { id: true, fullName: true, employeeCode: true } } },
        orderBy: { createdAt: 'desc' },
        take: MAX_ROWS,
      }),
      // Los totales ignoran el filtro de resultado, para que los contadores sigan mostrando el panorama completo.
      this.prisma.kioskAttempt.groupBy({
        by: ['outcome'],
        where: { ...where, outcome: undefined },
        _count: { _all: true },
      }),
    ]);

    const count = (outcome: string) => grouped.find((g) => g.outcome === outcome)?._count._all ?? 0;
    const counts = { success: count('SUCCESS'), rejected: count('REJECTED'), error: count('ERROR') };
    const total = counts.success + counts.rejected + counts.error;
    const matching = filters.outcome ? count(filters.outcome) : total;

    return {
      counts,
      truncated: matching > MAX_ROWS,
      items: rows.map((row) => ({
        id: row.id,
        createdAt: row.createdAt,
        channel: row.channel,
        identifierKind: row.identifierKind,
        identifierShown: row.identifierShown,
        outcome: row.outcome,
        httpStatus: row.httpStatus,
        responseMessage: row.responseMessage,
        logType: row.logType,
        workSite: row.workSiteName,
        latitude: row.latitude,
        longitude: row.longitude,
        faceCheck: row.faceCheck,
        faceDistance: row.faceDistance,
        hasPhoto: row.hasPhoto,
        ipAddress: row.ipAddress,
        forwardedFor: row.forwardedFor,
        userAgent: row.userAgent,
        durationMs: row.durationMs,
        user: row.user ? { id: row.user.id, fullName: row.user.fullName, employeeCode: row.user.employeeCode } : null,
      })),
    };
  }

  /**
   * Resumen por direccion IP: que personas marcaron desde cada IP, cuantas
   * veces y cuando. Con `userId`, solo las IPs que esa persona uso, pero cada
   * una trae TODAS las personas que tambien la usaron (asi se ve si alguien
   * marca por otro desde el mismo aparato). Una IP compartida es normal en
   * un kiosco o en el wifi de la finca; lo que llama la atencion es una IP
   * "personal" (datos moviles, casa) usada por varias personas.
   */
  async ipSummary(currentUser: AuthenticatedUser, filters: { userId?: string; from: string; to: string }) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(filters.from) || !/^\d{4}-\d{2}-\d{2}$/.test(filters.to)) {
      throw new BadRequestException('Las fechas deben tener el formato AAAA-MM-DD.');
    }
    const range = {
      companyId: currentUser.companyId,
      createdAt: { gte: new Date(`${filters.from}T00:00:00`), lt: addDays(new Date(`${filters.to}T00:00:00`), 1) },
    };
    const scope: Prisma.KioskAttemptWhereInput = { ...range, ipAddress: { not: null } };
    if (filters.userId === UNIDENTIFIED) scope.userId = null;
    else if (filters.userId) scope.userId = filters.userId;

    const scopedIps = (await this.prisma.kioskAttempt.groupBy({ by: ['ipAddress'], where: scope })).map((g) => g.ipAddress as string);
    if (scopedIps.length === 0) return [];

    const [byPerson, byAgent] = await Promise.all([
      this.prisma.kioskAttempt.groupBy({
        by: ['ipAddress', 'userId'],
        where: { ...range, ipAddress: { in: scopedIps } },
        _count: { _all: true },
        _min: { createdAt: true },
        _max: { createdAt: true },
      }),
      this.prisma.kioskAttempt.groupBy({
        by: ['ipAddress', 'userAgent'],
        where: { ...range, ipAddress: { in: scopedIps } },
        _count: { _all: true },
        _max: { createdAt: true },
      }),
    ]);
    const userIds = [...new Set(byPerson.map((g) => g.userId).filter((id): id is string => Boolean(id)))];
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, fullName: true, employeeCode: true },
    });
    const userById = new Map(users.map((u) => [u.id, u]));

    return scopedIps
      .map((ip) => {
        const people = byPerson
          .filter((g) => g.ipAddress === ip)
          .map((g) => ({
            userId: g.userId,
            fullName: g.userId ? (userById.get(g.userId)?.fullName ?? 'Empleado eliminado') : 'Sin identificar',
            employeeCode: g.userId ? (userById.get(g.userId)?.employeeCode ?? null) : null,
            attempts: g._count._all,
            lastSeen: g._max.createdAt!,
          }))
          .sort((a, b) => b.attempts - a.attempts);
        const agents = byAgent
          .filter((g) => g.ipAddress === ip)
          .sort((a, b) => (b._max.createdAt?.getTime() ?? 0) - (a._max.createdAt?.getTime() ?? 0))
          .slice(0, 3)
          .map((g) => g.userAgent);
        const mine = byPerson.filter((g) => g.ipAddress === ip);
        return {
          ip,
          attempts: mine.reduce((sum, g) => sum + g._count._all, 0),
          firstSeen: new Date(Math.min(...mine.map((g) => g._min.createdAt!.getTime()))),
          lastSeen: new Date(Math.max(...mine.map((g) => g._max.createdAt!.getTime()))),
          // Personas identificadas distintas (sin contar los intentos sin identificar).
          identifiedPeople: people.filter((p) => p.userId).length,
          people,
          userAgents: agents,
        };
      })
      .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime());
  }
}
