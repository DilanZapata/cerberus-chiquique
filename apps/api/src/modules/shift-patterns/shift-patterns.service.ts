import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import {
  planShiftRotation,
  planMilkingRotation,
  planMilkingRoster,
  workerDayKindOnSharedDay,
  MILKING_CYCLE_LENGTH_DAYS,
  MilkingRosterCell,
} from '@cerberus/cst-rules';
import { PrismaService } from '../../database/prisma.service';
import { addDays, combineDateAndTime, daysBetween, hhmmToTime } from '../../common/utils/time.util';
import { CreateShiftPatternDto } from './dto/create-shift-pattern.dto';
import { AssignPatternToTeamDto, AssignPatternToUserDto } from './dto/assign-pattern.dto';
import { SmartGenerateShiftPatternDto } from './dto/smart-generate.dto';
import { SmartGenerateMilkingDto } from './dto/smart-generate-milking.dto';
import { MilkingRosterDto, UpdateMilkingRoutineDto } from './dto/milking-roster.dto';

const ROLE_LABELS: Record<string, string> = {
  ORDENADOR: 'Ordeñador',
  VAQUERO: 'Vaquero',
};

const GENERATION_HORIZON_WEEKS = 4;
/** Semanas de turnos que se generan al habilitar una rutina de ordeño. */
const MILKING_ROUTINE_HORIZON_WEEKS = 8;

interface MilkingRoutineWorker {
  userId: string;
  role: 'ORDENADOR' | 'RELEVO' | 'VAQUERO' | 'COMODIN';
  homeStation?: number;
  shortDayOffset?: number;
}

/** Lo que se guarda de una rutina de ordeño (columna `config`). */
interface MilkingRoutineConfig {
  workers: MilkingRoutineWorker[];
  morningStart: string;
  morningEnd: string;
  eveningStart: string;
  eveningEnd: string;
  /**
   * Planilla editada a mano: por persona, 14 codigos (semana A + semana B):
   * '-' descanso, 'O1' jornada de ordeño en el Ordeño 1, 'V2' jornada en la
   * Vaqueria 2, 'o1' media jornada (ordeño de la manana) en el Ordeño 1.
   * Si existe, manda sobre lo que calcularia el planificador.
   */
  grid?: Record<string, string[]>;
}

const GRID_CODE = /^(-|[OVo]([1-9]|10))$/;

/** Convierte la casilla guardada ('-', 'O1', 'V2', 'o1') a la celda que usa el resto del codigo. */
function cellFromCode(worker: MilkingRoutineWorker, code: string): MilkingRosterCell {
  if (!code || code === '-') return { workerId: worker.userId, kind: 'DESCANSO', isCover: false };
  const station = Number(code.slice(1)) - 1;
  if (code[0] === 'o') return { workerId: worker.userId, kind: 'CORTO', post: 'ORDENO', station, isCover: false };
  const post = code[0] === 'V' ? 'VAQUERIA' : 'ORDENO';
  const home = worker.homeStation ?? 0;
  const isCover =
    worker.role !== 'COMODIN' && (post === 'VAQUERIA' ? !(worker.role === 'VAQUERO' && home === station) : home !== station || worker.role === 'VAQUERO');
  return { workerId: worker.userId, kind: 'COMPLETO', post, station, isCover };
}

/** Texto del puesto de un dia de la rutina de ordeño por roles (se guarda en la plantilla y en el turno). */
function milkingPostLabel(cell: MilkingRosterCell): string | null {
  if (cell.kind === 'DESCANSO' || cell.station === undefined) return null;
  const number = cell.station + 1;
  if (cell.kind === 'CORTO') return `Ordeñador (Ordeño ${number}) · media jornada`;
  const base = cell.post === 'VAQUERIA' ? `Vaquero (Vaquería ${number})` : `Ordeñador (Ordeño ${number})`;
  return cell.isCover ? `${base} · cubre` : base;
}

function toDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

@Injectable()
export class ShiftPatternsService {
  private readonly logger = new Logger(ShiftPatternsService.name);

  constructor(private readonly prisma: PrismaService) {}

  listPatterns(companyId: string) {
    return this.prisma.shiftPattern.findMany({
      where: { companyId },
      include: { days: { orderBy: { dayOffset: 'asc' } } },
      orderBy: { name: 'asc' },
    });
  }

  createPattern(companyId: string, dto: CreateShiftPatternDto) {
    return this.prisma.shiftPattern.create({
      data: {
        companyId,
        name: dto.name,
        cycleLengthDays: dto.cycleLengthDays,
        days: {
          create: dto.days.map((day) => ({
            dayOffset: day.dayOffset,
            isRestDay: day.isRestDay,
            rotationType: day.rotationType,
            startTime: day.isRestDay || !day.startTime ? null : hhmmToTime(day.startTime),
            endTime: day.isRestDay || !day.endTime ? null : hhmmToTime(day.endTime),
            lunchMinutes: day.lunchMinutes ?? 60,
          })),
        },
      },
      include: { days: true },
    });
  }

  /**
   * Genera automaticamente la mejor rutina posible: calcula cuantos turnos
   * concurrentes hacen falta para cubrir la ventana solicitada, asigna cada
   * trabajador a un turno (o los rota si hay mas gente que turnos) y
   * escalona los descansos. Crea una plantilla por trabajador (cada uno
   * puede tener un patron de descanso distinto) y materializa los turnos
   * concretos para las proximas semanas.
   */
  async smartGenerate(companyId: string, dto: SmartGenerateShiftPatternDto) {
    const plan = planShiftRotation({
      workerIds: dto.workerIds,
      coverageStart: dto.coverageStart,
      coverageEnd: dto.coverageEnd,
      shiftHours: dto.shiftHours,
      cycleLengthDays: dto.cycleLengthDays,
      restDaysPerWeek: dto.restDaysPerWeek,
    });

    const workers = await this.prisma.user.findMany({ where: { id: { in: dto.workerIds } } });
    const workerById = new Map(workers.map((w) => [w.id, w]));
    const anchorDate = new Date(`${dto.anchorDate}T00:00:00`);
    const horizon = addDays(anchorDate, (dto.horizonWeeks ?? 8) * 7);
    const lunchMinutes = dto.lunchMinutes ?? 0;

    const createdWorkers: Array<{
      userId: string;
      fullName: string;
      slotIndex: number;
      slot: { startTime: string; endTime: string };
      restDayOffsets: number[];
      patternId: string;
      shiftsGenerated: number;
    }> = [];

    for (const workerPlan of plan.workerPlans) {
      const worker = workerById.get(workerPlan.workerId);
      const slot = plan.slots[workerPlan.primarySlotIndex];

      const pattern = await this.prisma.shiftPattern.create({
        data: {
          companyId,
          name: `${dto.name} - Turno ${slot.startTime}-${slot.endTime} (${worker?.fullName ?? workerPlan.workerId})`,
          cycleLengthDays: plan.cycleLengthDays,
          days: {
            create: workerPlan.days.map((day) => {
              const daySlot = day.slotIndex !== undefined ? plan.slots[day.slotIndex] : undefined;
              return {
                dayOffset: day.dayOffset,
                isRestDay: day.isRestDay,
                rotationType: daySlot?.rotationType ?? slot.rotationType,
                startTime: day.isRestDay || !daySlot ? null : hhmmToTime(daySlot.startTime),
                endTime: day.isRestDay || !daySlot ? null : hhmmToTime(daySlot.endTime),
                lunchMinutes,
              };
            }),
          },
        },
      });

      await this.prisma.userShiftPatternAssignment.create({
        data: { userId: workerPlan.workerId, patternId: pattern.id, anchorDate, validFrom: anchorDate },
      });

      const shiftsGenerated = await this.generateShiftsForUser(workerPlan.workerId, anchorDate, horizon);

      createdWorkers.push({
        userId: workerPlan.workerId,
        fullName: worker?.fullName ?? workerPlan.workerId,
        slotIndex: workerPlan.primarySlotIndex,
        slot: { startTime: slot.startTime, endTime: slot.endTime },
        restDayOffsets: workerPlan.days.filter((d) => d.isRestDay).map((d) => d.dayOffset),
        patternId: pattern.id,
        shiftsGenerated,
      });
    }

    return {
      slots: plan.slots,
      cycleLengthDays: plan.cycleLengthDays,
      warnings: plan.warnings,
      workers: createdWorkers,
    };
  }

  /**
   * Genera la rutina de ordeño: jornada partida (ordeño manana + tarde) con
   * ciclo de descanso quincenal por trabajador y rotacion diaria del rol de
   * vaquero, exigiendo siempre 2 ordeñadores + 1 vaquero disponibles. Si el
   * equipo dado no alcanza para cubrir todos los dias del ciclo, no crea
   * nada y devuelve cuantos trabajadores hacen falta en total.
   */
  async smartGenerateMilking(companyId: string, dto: SmartGenerateMilkingDto) {
    const allWorkerIds = dto.comodinWorkerId ? [...dto.workerIds, dto.comodinWorkerId] : dto.workerIds;
    const plan = planMilkingRotation({
      workerIds: allWorkerIds,
      comodinWorkerId: dto.comodinWorkerId,
      stationsCount: dto.stationsCount,
      fullDayWorkerIds: dto.fullDayWorkerIds,
      reducedRestWorkerIds: dto.reducedRestWorkerIds,
      vaqueroWorkerIds: dto.vaqueroWorkerIds,
    });

    if (!plan.feasible) {
      const workersForNames = await this.prisma.user.findMany({ where: { id: { in: allWorkerIds } } });
      const nameById = new Map(workersForNames.map((w) => [w.id, w.fullName]));
      return {
        feasible: false,
        warnings: plan.warnings,
        minimumWorkersNeeded: plan.minimumWorkersNeeded,
        suggestedFullDayWorkerIds: plan.suggestedFullDayWorkerIds,
        suggestedFullDayWorkerNames: plan.suggestedFullDayWorkerIds?.map((id) => nameById.get(id) ?? id),
        suggestedReducedRestWorkerIds: plan.suggestedReducedRestWorkerIds,
        suggestedReducedRestWorkerNames: plan.suggestedReducedRestWorkerIds?.map((id) => nameById.get(id) ?? id),
      };
    }

    const morningStart = dto.morningStart ?? '04:00';
    const morningEnd = dto.morningEnd ?? '08:00';
    const eveningStart = dto.eveningStart ?? '16:00';
    const eveningEnd = dto.eveningEnd ?? '20:00';
    const lunchMinutes = (hhmmToTime(eveningStart).getTime() - hhmmToTime(morningEnd).getTime()) / 60_000;

    const workers = await this.prisma.user.findMany({ where: { id: { in: allWorkerIds } } });
    const workerById = new Map(workers.map((w) => [w.id, w]));
    const anchorDate = new Date(`${dto.anchorDate}T00:00:00`);
    const horizon = addDays(anchorDate, (dto.horizonWeeks ?? 8) * 7);

    // Horario compartido: solo necesitamos que resuelva correctamente el
    // hueco de medio dia (almuerzo largo) entre el ordeño de la manana y el
    // de la tarde; el turno concreto de cada dia lo pone el ShiftPattern.
    const schedule = await this.prisma.schedule.create({
      data: {
        companyId,
        name: `${dto.name} - Horario`,
        defaultLunchMinutes: Math.max(0, Math.round(lunchMinutes)),
        lunchWindowStart: hhmmToTime(morningEnd),
        lunchWindowEnd: hhmmToTime(eveningStart),
        lunchToleranceMinutes: 30,
      },
    });

    const offsetByWorker = new Map(plan.workerOffsets.map((w) => [w.workerId, w.offset]));

    const createdWorkers: Array<{
      userId: string;
      fullName: string;
      role: 'ORDENADOR_VAQUERO' | 'COMODIN';
      patternId: string;
      shiftsGenerated: number;
    }> = [];

    const fullDaySet = new Set(dto.fullDayWorkerIds ?? []);
    const reducedRestSet = new Set(dto.reducedRestWorkerIds ?? []);

    for (const workerId of allWorkerIds) {
      const worker = workerById.get(workerId);
      const isComodin = workerId === dto.comodinWorkerId;
      const hasShortDay = !fullDaySet.has(workerId);
      const hasWeekBSecondRest = !reducedRestSet.has(workerId);

      const pattern = await this.prisma.shiftPattern.create({
        data: {
          companyId,
          name: `${dto.name} - ${worker?.fullName ?? workerId}`,
          cycleLengthDays: MILKING_CYCLE_LENGTH_DAYS,
          days: {
            create: Array.from({ length: MILKING_CYCLE_LENGTH_DAYS }, (_, sharedDay) => {
              const kind = isComodin
                ? 'DISPONIBLE'
                : workerDayKindOnSharedDay(sharedDay, offsetByWorker.get(workerId)!, hasShortDay, hasWeekBSecondRest);
              if (kind === 'DESCANSO') {
                return { dayOffset: sharedDay, isRestDay: true, rotationType: 'DESCANSO' as const, startTime: null, endTime: null, lunchMinutes: 0 };
              }
              if (kind === 'CORTO') {
                return {
                  dayOffset: sharedDay,
                  isRestDay: false,
                  rotationType: 'DIURNO' as const,
                  startTime: morningStart,
                  endTime: morningEnd,
                  lunchMinutes: 0,
                };
              }
              return {
                dayOffset: sharedDay,
                isRestDay: false,
                rotationType: 'MIXTO' as const,
                startTime: morningStart,
                endTime: eveningEnd,
                lunchMinutes: Math.max(0, Math.round(lunchMinutes)),
              };
            }).map((day) => ({
              ...day,
              startTime: day.startTime ? hhmmToTime(day.startTime) : null,
              endTime: day.endTime ? hhmmToTime(day.endTime) : null,
            })),
          },
        },
      });

      await this.prisma.userShiftPatternAssignment.create({
        data: { userId: workerId, patternId: pattern.id, anchorDate, validFrom: anchorDate },
      });
      await this.prisma.userSchedule.create({
        data: { userId: workerId, scheduleId: schedule.id, validFrom: anchorDate },
      });

      const shiftsGenerated = await this.generateShiftsForUser(workerId, anchorDate, horizon);

      createdWorkers.push({
        userId: workerId,
        fullName: worker?.fullName ?? workerId,
        role: isComodin ? 'COMODIN' : 'ORDENADOR_VAQUERO',
        patternId: pattern.id,
        shiftsGenerated,
      });
    }

    // Segunda pasada: etiqueta cada turno generado con el rol especifico de
    // ese dia (ordeñador o vaquero, y de que ordeño/estacion), segun el
    // reparto que calculo el plan.
    for (let day = anchorDate; day < horizon; day = addDays(day, 1)) {
      const sharedDay = ((daysBetween(anchorDate, day) % MILKING_CYCLE_LENGTH_DAYS) + MILKING_CYCLE_LENGTH_DAYS) % MILKING_CYCLE_LENGTH_DAYS;
      const dayPlan = plan.days[sharedDay];
      for (const station of dayPlan.stations) {
        const stationLabel = plan.stationsCount > 1 ? ` (Ordeño ${station.stationIndex + 1})` : '';
        for (const workerId of station.ordenadores) {
          await this.prisma.shift.updateMany({ where: { userId: workerId, workDate: day }, data: { notes: `${ROLE_LABELS.ORDENADOR}${stationLabel}` } });
        }
        const vaqueroLabel = station.isVaqueroSubstitute ? `${ROLE_LABELS.VAQUERO}${stationLabel} (reemplazo)` : `${ROLE_LABELS.VAQUERO}${stationLabel}`;
        await this.prisma.shift.updateMany({ where: { userId: station.vaquero, workDate: day }, data: { notes: vaqueroLabel } });
      }
    }

    return {
      feasible: true,
      cycleLengthDays: plan.cycleLengthDays,
      stationsCount: plan.stationsCount,
      scheduleId: schedule.id,
      workers: createdWorkers,
      days: plan.days.map((d) => ({
        dayOffset: d.dayOffset,
        stations: d.stations.map((s) => ({
          stationIndex: s.stationIndex,
          ordenadores: s.ordenadores.map((id) => workerById.get(id)?.fullName ?? id),
          vaquero: workerById.get(s.vaquero)?.fullName ?? s.vaquero,
          isVaqueroSubstitute: s.isVaqueroSubstitute,
        })),
        workersOnShortDay: d.workersOnShortDay.map((id) => workerById.get(id)?.fullName ?? id),
        workersResting: d.workersResting.map((id) => workerById.get(id)?.fullName ?? id),
      })),
    };
  }

  // =====================================================================
  // Rutinas de ordeño por roles (guardar -> ver -> habilitar)
  // =====================================================================

  /** Las 14 jornadas de una rutina: la planilla editada a mano si existe; si no, la del planificador. */
  private resolveRoster(stationsCount: number, workers: MilkingRoutineWorker[], grid?: Record<string, string[]>) {
    if (!grid) {
      const plan = planMilkingRoster({
        stationsCount,
        workers: workers.map((w) => ({ id: w.userId, role: w.role, homeStation: w.homeStation, shortDayOffset: w.shortDayOffset })),
      });
      return { ...plan, edited: false };
    }
    const days = Array.from({ length: MILKING_CYCLE_LENGTH_DAYS }, (_, dayOffset) => ({
      dayOffset,
      cells: workers.map((w) => cellFromCode(w, grid[w.userId]?.[dayOffset] ?? '-')),
    }));
    // Cobertura: cada dia, cada ordeño necesita 2 ordeñadores de jornada completa y 1 vaquero.
    const gaps = days.flatMap((day) =>
      Array.from({ length: stationsCount }, (_, station) => {
        const full = day.cells.filter((c) => c.kind === 'COMPLETO' && c.station === station);
        const ordenadores = full.filter((c) => c.post === 'ORDENO').length;
        const vaqueros = full.filter((c) => c.post === 'VAQUERIA').length;
        return [
          ...(ordenadores < 2 ? [{ dayOffset: day.dayOffset, station, post: 'ORDENO' as const, missing: 2 - ordenadores }] : []),
          ...(vaqueros < 1 ? [{ dayOffset: day.dayOffset, station, post: 'VAQUERIA' as const, missing: 1 }] : []),
        ];
      }).flat(),
    );
    return {
      feasible: gaps.length === 0,
      cycleLengthDays: MILKING_CYCLE_LENGTH_DAYS,
      stationsCount,
      workerOffsets: workers.map((w) => ({
        workerId: w.userId,
        offset: Math.max(0, (grid[w.userId] ?? []).findIndex((code) => code.startsWith('o'))),
        chosenBySystem: false,
      })),
      days,
      gaps,
      vaqueriaCoversByOrdenadores: 0,
      warnings: [] as string[],
      edited: true,
    };
  }

  /** Planilla de 14 dias de una rutina, a partir de su configuracion. `anchorKey` (YYYY-MM-DD) solo aporta las fechas. */
  private milkingRosterView(
    stationsCount: number,
    workers: MilkingRoutineWorker[],
    nameById: Map<string, string>,
    anchorKey: string | null,
    grid?: Record<string, string[]>,
  ) {
    const plan = this.resolveRoster(stationsCount, workers, grid);
    const anchorLocal = anchorKey ? new Date(`${anchorKey}T00:00:00`) : null;
    const dateAt = (dayOffset: number) => (anchorLocal ? toDateKey(addDays(anchorLocal, dayOffset)) : null);
    const offsetByWorker = new Map(plan.workerOffsets.map((w) => [w.workerId, w]));

    return {
      plan,
      view: {
        feasible: plan.feasible,
        edited: plan.edited,
        cycleLengthDays: plan.cycleLengthDays,
        stationsCount: plan.stationsCount,
        anchorDate: anchorKey ?? '',
        workers: workers.map((w) => ({
          userId: w.userId,
          fullName: nameById.get(w.userId) ?? 'Persona que ya no existe',
          role: w.role,
          homeStation: w.role === 'COMODIN' ? null : w.homeStation ?? 0,
          shortDayOffset: offsetByWorker.get(w.userId)?.offset ?? 0,
          chosenBySystem: offsetByWorker.get(w.userId)?.chosenBySystem ?? false,
        })),
        days: plan.days.map((day) => ({
          dayOffset: day.dayOffset,
          date: dateAt(day.dayOffset),
          cells: day.cells.map((cell) => ({
            userId: cell.workerId,
            kind: cell.kind,
            post: cell.post ?? null,
            station: cell.station ?? null,
            isCover: cell.isCover,
          })),
        })),
        gaps: plan.gaps.map((gap) => ({ ...gap, date: dateAt(gap.dayOffset) })),
        vaqueriaCoversByOrdenadores: plan.vaqueriaCoversByOrdenadores,
        warnings: plan.warnings,
      },
    };
  }

  /**
   * Arma una rutina de ordeño por roles. Con `preview` solo calcula como
   * quedaria; sin `preview` la GUARDA (no cambia el horario de nadie: para
   * eso hay que habilitarla despues con `enableMilkingRoutine`). Solo se
   * puede guardar si ningun puesto queda sin cubrir.
   */
  async milkingRoster(companyId: string, dto: MilkingRosterDto) {
    const userIds = dto.workers.map((w) => w.userId);
    if (new Set(userIds).size !== userIds.length) {
      throw new BadRequestException('Hay una persona repetida en la rutina.');
    }
    const users = await this.prisma.user.findMany({ where: { id: { in: userIds }, companyId }, select: { id: true, fullName: true } });
    if (users.length !== userIds.length) {
      throw new BadRequestException('Alguna de las personas seleccionadas no pertenece a esta empresa.');
    }
    for (const worker of dto.workers) {
      if (worker.role !== 'COMODIN' && (worker.homeStation ?? 0) >= dto.stationsCount) {
        throw new BadRequestException(`El ordeño base de una persona no existe (solo hay ${dto.stationsCount} ordeño(s)).`);
      }
    }
    const nameById = new Map(users.map((u) => [u.id, u.fullName]));
    const { plan, view } = this.milkingRosterView(dto.stationsCount, dto.workers, nameById, dto.anchorDate ?? null);
    const result = { ...view, saved: false, routineId: null as string | null };

    if (dto.preview || !plan.feasible) return result;

    // Se guarda con el dia de media jornada YA resuelto para cada persona,
    // asi la planilla guardada no cambia si despues cambia el planificador.
    const offsetByWorker = new Map(plan.workerOffsets.map((w) => [w.workerId, w.offset]));
    const config: MilkingRoutineConfig = {
      workers: dto.workers.map((w) => ({
        userId: w.userId,
        role: w.role,
        homeStation: w.role === 'COMODIN' ? undefined : w.homeStation ?? 0,
        shortDayOffset: offsetByWorker.get(w.userId) ?? 0,
      })),
      morningStart: dto.morningStart ?? '04:00',
      morningEnd: dto.morningEnd ?? '08:00',
      eveningStart: dto.eveningStart ?? '16:00',
      eveningEnd: dto.eveningEnd ?? '20:00',
    };
    const routine = await this.prisma.milkingRoutine.create({
      data: { companyId, name: dto.name.trim(), stationsCount: dto.stationsCount, config: config as unknown as Prisma.InputJsonValue },
    });
    return { ...result, saved: true, routineId: routine.id };
  }

  /** Todas las rutinas de ordeño guardadas de la empresa, con su planilla: primero la vigente. */
  async listMilkingRoutines(companyId: string) {
    const routines = await this.prisma.milkingRoutine.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' } });
    const allUserIds = [...new Set(routines.flatMap((r) => (r.config as unknown as MilkingRoutineConfig).workers.map((w) => w.userId)))];
    const users = await this.prisma.user.findMany({
      where: { id: { in: allUserIds }, companyId },
      select: { id: true, fullName: true, isActive: true },
    });
    const nameById = new Map(users.map((u) => [u.id, u.fullName]));
    const activeIds = new Set(users.filter((u) => u.isActive).map((u) => u.id));
    const statusOrder: Record<string, number> = { VIGENTE: 0, GUARDADA: 1, INACTIVA: 2 };

    return routines
      .map((routine) => {
        const config = routine.config as unknown as MilkingRoutineConfig;
        const anchorKey = routine.anchorDate ? routine.anchorDate.toISOString().slice(0, 10) : null;
        const { view } = this.milkingRosterView(routine.stationsCount, config.workers, nameById, anchorKey, config.grid);
        return {
          id: routine.id,
          name: routine.name,
          status: routine.status as 'GUARDADA' | 'VIGENTE' | 'INACTIVA',
          createdAt: routine.createdAt.toISOString(),
          validTo: routine.validTo ? routine.validTo.toISOString().slice(0, 10) : null,
          morningStart: config.morningStart,
          morningEnd: config.morningEnd,
          eveningStart: config.eveningStart,
          eveningEnd: config.eveningEnd,
          // Personas de la rutina que ya no estan activas en la empresa: impiden habilitarla.
          unavailableWorkers: config.workers.filter((w) => !activeIds.has(w.userId)).map((w) => nameById.get(w.userId) ?? 'Persona que ya no existe'),
          ...view,
        };
      })
      .sort((a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9));
  }

  /**
   * Habilita una rutina guardada desde `startDate` (un lunes: es el primer
   * dia de su semana A). Desde ese dia la rutina pasa a ser el horario de
   * sus trabajadores:
   *  - Las otras rutinas de ordeño vigentes que compartan alguna persona con
   *    esta dejan de regir el dia anterior (quedan INACTIVA) y se borran sus
   *    turnos futuros.
   *  - A cada persona de esta rutina se le pone fecha de fin a la rutina y
   *    al horario que tuviera, y se le generan los turnos nuevos.
   */
  async enableMilkingRoutine(companyId: string, routineId: string, startDateIso: string) {
    const routine = await this.prisma.milkingRoutine.findFirst({ where: { id: routineId, companyId } });
    if (!routine) throw new NotFoundException('Rutina de ordeño no encontrada.');
    if (routine.status === 'VIGENTE') throw new BadRequestException('Esta rutina ya está vigente.');

    const startKey = startDateIso.slice(0, 10);
    const startDate = new Date(`${startKey}T00:00:00`);
    if (Number.isNaN(startDate.getTime())) throw new BadRequestException('La fecha de inicio no es válida.');
    if (startDate.getDay() !== 1) {
      throw new BadRequestException('La rutina debe empezar un lunes: es el primer día de su semana A.');
    }
    const today = new Date();
    const thisMonday = addDays(new Date(today.getFullYear(), today.getMonth(), today.getDate()), -((today.getDay() + 6) % 7));
    if (startDate < thisMonday) {
      throw new BadRequestException('No se puede habilitar hacia atrás: la fecha más antigua permitida es el lunes de esta semana.');
    }

    const config = routine.config as unknown as MilkingRoutineConfig;
    const workerIds = config.workers.map((w) => w.userId);
    const users = await this.prisma.user.findMany({ where: { id: { in: workerIds }, companyId, isActive: true }, select: { id: true, fullName: true } });
    if (users.length !== workerIds.length) {
      throw new BadRequestException('Alguna persona de esta rutina ya no está activa en la empresa. Arma una rutina nueva con el equipo actual.');
    }
    const nameById = new Map(users.map((u) => [u.id, u.fullName]));
    const plan = this.resolveRoster(routine.stationsCount, config.workers, config.grid);
    // Una planilla editada a mano ya se guardo aceptando sus huecos; la calculada no puede tenerlos.
    if (!plan.feasible && !plan.edited) throw new BadRequestException('Esta rutina deja puestos sin cubrir; no se puede habilitar.');

    const dayBefore = addDays(startDate, -1);
    const horizon = addDays(startDate, MILKING_ROUTINE_HORIZON_WEEKS * 7);
    const stillActiveFrom = { OR: [{ validTo: null }, { validTo: { gte: startDate } }] };

    const replaced: Array<{ name: string; leftWithoutRoutine: string[] }> = [];

    await this.prisma.$transaction(async (tx) => {
      // 1) Rutinas vigentes que comparten gente con esta: dejan de regir.
      const others = await tx.milkingRoutine.findMany({ where: { companyId, status: 'VIGENTE', id: { not: routine.id } } });
      for (const other of others) {
        const otherWorkerIds = (other.config as unknown as MilkingRoutineConfig).workers.map((w) => w.userId);
        if (!otherWorkerIds.some((id) => workerIds.includes(id))) continue;

        await tx.userShiftPatternAssignment.updateMany({
          where: { pattern: { milkingRoutineId: other.id }, ...stillActiveFrom },
          data: { validTo: dayBefore },
        });
        if (other.scheduleId) {
          await tx.userSchedule.updateMany({ where: { scheduleId: other.scheduleId, ...stillActiveFrom }, data: { validTo: dayBefore } });
        }
        await tx.shift.deleteMany({ where: { userId: { in: otherWorkerIds }, workDate: { gte: startDate } } });
        await tx.milkingRoutine.update({ where: { id: other.id }, data: { status: 'INACTIVA', validTo: dayBefore } });

        const leftIds = otherWorkerIds.filter((id) => !workerIds.includes(id));
        const leftUsers = leftIds.length ? await tx.user.findMany({ where: { id: { in: leftIds } }, select: { fullName: true } }) : [];
        replaced.push({ name: other.name, leftWithoutRoutine: leftUsers.map((u) => u.fullName) });
      }

      // 2) Horario y plantillas de cada persona.
      const scheduleId = await this.assignRoutine(tx, {
        companyId,
        routine,
        config,
        days: plan.days,
        nameById,
        anchorDate: startDate,
        validFrom: startDate,
      });

      await tx.milkingRoutine.update({
        where: { id: routine.id },
        data: { status: 'VIGENTE', anchorDate: startDate, validTo: null, scheduleId, activatedAt: new Date() },
      });
    }, { timeout: 60_000 });

    // 4) Turnos concretos de las proximas semanas (el cron semanal los sigue extendiendo).
    let shiftsGenerated = 0;
    for (const workerId of workerIds) {
      shiftsGenerated += await this.generateShiftsForUser(workerId, startDate, horizon);
    }

    return { routineId: routine.id, startDate: startKey, shiftsGenerated, replaced };
  }

  /**
   * Pone la planilla de una rutina como horario de sus personas desde
   * `validFrom`: crea el horario compartido (hueco de medio dia entre el
   * ordeño de la manana y el de la tarde), una plantilla de 14 dias por
   * persona y su asignacion; cierra lo que esa persona tuviera y borra sus
   * turnos futuros (los genera despues quien llama). Los dias anteriores a
   * `validFrom` no se tocan. `anchorDate` es el lunes de la semana A.
   */
  private async assignRoutine(
    tx: Prisma.TransactionClient,
    args: {
      companyId: string;
      routine: { id: string; name: string };
      config: MilkingRoutineConfig;
      days: Array<{ cells: MilkingRosterCell[] }>;
      nameById: Map<string, string>;
      anchorDate: Date;
      validFrom: Date;
    },
  ): Promise<string> {
    const { companyId, routine, config, days, nameById, anchorDate, validFrom } = args;
    const lunchMinutes = Math.max(0, Math.round((hhmmToTime(config.eveningStart).getTime() - hhmmToTime(config.morningEnd).getTime()) / 60_000));
    const dayBefore = addDays(validFrom, -1);

    const schedule = await tx.schedule.create({
      data: {
        companyId,
        name: `${routine.name} - Horario`,
        defaultLunchMinutes: lunchMinutes,
        lunchWindowStart: hhmmToTime(config.morningEnd),
        lunchWindowEnd: hhmmToTime(config.eveningStart),
        lunchToleranceMinutes: 30,
      },
    });

    for (const worker of config.workers) {
      const cells = days.map((day) => day.cells.find((cell) => cell.workerId === worker.userId)!);
      const pattern = await tx.shiftPattern.create({
        data: {
          companyId,
          milkingRoutineId: routine.id,
          name: `${routine.name} - ${nameById.get(worker.userId) ?? worker.userId}`,
          cycleLengthDays: MILKING_CYCLE_LENGTH_DAYS,
          days: {
            create: cells.map((cell, dayOffset) => {
              if (cell.kind === 'DESCANSO') {
                return { dayOffset, isRestDay: true, rotationType: 'DESCANSO' as const, startTime: null, endTime: null, lunchMinutes: 0, notes: null };
              }
              if (cell.kind === 'CORTO') {
                return {
                  dayOffset,
                  isRestDay: false,
                  rotationType: 'DIURNO' as const,
                  startTime: hhmmToTime(config.morningStart),
                  endTime: hhmmToTime(config.morningEnd),
                  lunchMinutes: 0,
                  notes: milkingPostLabel(cell),
                };
              }
              return {
                dayOffset,
                isRestDay: false,
                rotationType: 'MIXTO' as const,
                startTime: hhmmToTime(config.morningStart),
                endTime: hhmmToTime(config.eveningEnd),
                lunchMinutes,
                notes: milkingPostLabel(cell),
              };
            }),
          },
        },
      });

      // Lo que empezaba desde esa fecha se borra; lo anterior termina el dia antes.
      await tx.userShiftPatternAssignment.deleteMany({ where: { userId: worker.userId, validFrom: { gte: validFrom } } });
      await tx.userSchedule.deleteMany({ where: { userId: worker.userId, validFrom: { gte: validFrom } } });
      const stillActive = { userId: worker.userId, OR: [{ validTo: null }, { validTo: { gte: validFrom } }] };
      await tx.userShiftPatternAssignment.updateMany({ where: stillActive, data: { validTo: dayBefore } });
      await tx.userSchedule.updateMany({ where: stillActive, data: { validTo: dayBefore } });
      await tx.shift.deleteMany({ where: { userId: worker.userId, workDate: { gte: validFrom } } });

      await tx.userShiftPatternAssignment.create({ data: { userId: worker.userId, patternId: pattern.id, anchorDate, validFrom } });
      await tx.userSchedule.create({ data: { userId: worker.userId, scheduleId: schedule.id, validFrom } });
    }
    return schedule.id;
  }

  /**
   * Edita una rutina (personas, ubicacion y la casilla de cada dia). Si es la
   * VIGENTE, el cambio rige desde `effectiveDate` (hoy o despues): los dias
   * anteriores quedan como estaban. Las semanas A y B siguen alineadas con
   * las de siempre. Si deja puestos sin cubrir, no guarda salvo `acceptGaps`.
   */
  async updateMilkingRoutine(companyId: string, routineId: string, dto: UpdateMilkingRoutineDto, actingUserId?: string) {
    const routine = await this.prisma.milkingRoutine.findFirst({ where: { id: routineId, companyId } });
    if (!routine) throw new NotFoundException('Rutina de ordeño no encontrada.');
    const previous = routine.config as unknown as MilkingRoutineConfig;

    const userIds = dto.workers.map((w) => w.userId);
    if (new Set(userIds).size !== userIds.length) throw new BadRequestException('Hay una persona repetida en la rutina.');
    const users = await this.prisma.user.findMany({ where: { id: { in: userIds }, companyId, isActive: true }, select: { id: true, fullName: true } });
    if (users.length !== userIds.length) {
      throw new BadRequestException('Alguna de las personas no está activa en esta empresa. Quítala o cámbiala por otra.');
    }
    const nameById = new Map(users.map((u) => [u.id, u.fullName]));

    for (const worker of dto.workers) {
      const name = nameById.get(worker.userId);
      if (worker.days.length !== MILKING_CYCLE_LENGTH_DAYS || worker.days.some((code) => !GRID_CODE.test(code))) {
        throw new BadRequestException(`La planilla de ${name} no es válida.`);
      }
      const beyond = worker.days.some((code) => code !== '-' && Number(code.slice(1)) > routine.stationsCount);
      if (beyond || (worker.role !== 'COMODIN' && (worker.homeStation ?? 0) >= routine.stationsCount)) {
        throw new BadRequestException(`${name} tiene un ordeño que no existe (solo hay ${routine.stationsCount}).`);
      }
    }

    const config: MilkingRoutineConfig = {
      workers: dto.workers.map((w) => ({
        userId: w.userId,
        role: w.role,
        homeStation: w.role === 'COMODIN' ? undefined : w.homeStation ?? 0,
        shortDayOffset: Math.max(0, w.days.findIndex((code) => code.startsWith('o'))),
      })),
      morningStart: dto.morningStart ?? previous.morningStart,
      morningEnd: dto.morningEnd ?? previous.morningEnd,
      eveningStart: dto.eveningStart ?? previous.eveningStart,
      eveningEnd: dto.eveningEnd ?? previous.eveningEnd,
      grid: Object.fromEntries(dto.workers.map((w) => [w.userId, w.days])),
    };
    const anchorKey = routine.anchorDate ? routine.anchorDate.toISOString().slice(0, 10) : null;
    const { plan, view } = this.milkingRosterView(routine.stationsCount, config.workers, nameById, anchorKey, config.grid);
    if (!plan.feasible && !dto.acceptGaps) {
      return { saved: false, gaps: view.gaps, effectiveDate: null as string | null, shiftsGenerated: 0, leftWithoutRoutine: [] as string[] };
    }
    const name = dto.name?.trim() || routine.name;

    const save = (extra: Prisma.MilkingRoutineUpdateInput = {}) => ({
      where: { id: routine.id },
      data: { name, config: config as unknown as Prisma.InputJsonValue, ...extra },
    });

    if (routine.status !== 'VIGENTE' || !routine.anchorDate) {
      await this.prisma.milkingRoutine.update(save());
      return { saved: true, gaps: view.gaps, effectiveDate: null, shiftsGenerated: 0, leftWithoutRoutine: [] };
    }

    // ---- rutina vigente: el cambio rige desde la fecha escogida ----
    const today = new Date(new Date().setHours(0, 0, 0, 0));
    if (!dto.effectiveDate) throw new BadRequestException('Indica desde qué día rige el cambio.');
    const requested = new Date(`${dto.effectiveDate.slice(0, 10)}T00:00:00`);
    if (Number.isNaN(requested.getTime())) throw new BadRequestException('La fecha no es válida.');
    if (requested < today) {
      throw new BadRequestException('El cambio no puede regir hacia atrás: los días ya trabajados se quedan como estaban.');
    }
    // `anchorDate` es columna DATE (medianoche UTC): se pasa a medianoche local.
    const anchorLocal = new Date(`${anchorKey}T00:00:00`);
    const validFrom = requested < anchorLocal ? anchorLocal : requested;

    const added = userIds.filter((id) => !previous.workers.some((w) => w.userId === id));
    if (added.length) {
      const others = await this.prisma.milkingRoutine.findMany({ where: { companyId, status: 'VIGENTE', id: { not: routine.id } } });
      for (const other of others) {
        const clash = (other.config as unknown as MilkingRoutineConfig).workers.find((w) => added.includes(w.userId));
        if (clash) throw new BadRequestException(`${nameById.get(clash.userId)} ya está en la rutina vigente "${other.name}".`);
      }
    }
    const removed = previous.workers.map((w) => w.userId).filter((id) => !userIds.includes(id));
    const removedUsers = removed.length ? await this.prisma.user.findMany({ where: { id: { in: removed } }, select: { fullName: true } }) : [];

    await this.prisma.$transaction(
      async (tx) => {
        for (const userId of removed) {
          const mine = { userId, pattern: { milkingRoutineId: routine.id } };
          await tx.userShiftPatternAssignment.deleteMany({ where: { ...mine, validFrom: { gte: validFrom } } });
          await tx.userShiftPatternAssignment.updateMany({ where: { ...mine, OR: [{ validTo: null }, { validTo: { gte: validFrom } }] }, data: { validTo: addDays(validFrom, -1) } });
          if (routine.scheduleId) {
            const mySchedule = { userId, scheduleId: routine.scheduleId };
            await tx.userSchedule.deleteMany({ where: { ...mySchedule, validFrom: { gte: validFrom } } });
            await tx.userSchedule.updateMany({ where: { ...mySchedule, OR: [{ validTo: null }, { validTo: { gte: validFrom } }] }, data: { validTo: addDays(validFrom, -1) } });
          }
          await tx.shift.deleteMany({ where: { userId, workDate: { gte: validFrom } } });
        }
        const scheduleId = await this.assignRoutine(tx, {
          companyId,
          routine: { id: routine.id, name },
          config,
          days: plan.days,
          nameById,
          anchorDate: anchorLocal,
          validFrom,
        });
        await tx.milkingRoutine.update(save({ scheduleId }));
        await tx.auditLog.create({
          data: {
            companyId,
            userId: actingUserId ?? null,
            entity: 'MilkingRoutine',
            entityId: routine.id,
            action: 'EDIT_ACTIVE_ROUTINE',
            diff: { effectiveDate: toDateKey(validFrom), previousGrid: previous.grid ?? null, grid: config.grid } as Prisma.InputJsonValue,
          },
        });
      },
      { timeout: 60_000 },
    );

    let shiftsGenerated = 0;
    const horizon = addDays(validFrom, MILKING_ROUTINE_HORIZON_WEEKS * 7);
    for (const userId of userIds) shiftsGenerated += await this.generateShiftsForUser(userId, validFrom, horizon);

    return { saved: true, gaps: view.gaps, effectiveDate: toDateKey(validFrom), shiftsGenerated, leftWithoutRoutine: removedUsers.map((u) => u.fullName) };
  }

  /** Borra una rutina que solo esta guardada (nunca ha regido). */
  async deleteMilkingRoutine(companyId: string, routineId: string) {
    const routine = await this.prisma.milkingRoutine.findFirst({ where: { id: routineId, companyId } });
    if (!routine) throw new NotFoundException('Rutina de ordeño no encontrada.');
    if (routine.status !== 'GUARDADA') {
      throw new BadRequestException('Solo se puede borrar una rutina que nunca ha estado vigente.');
    }
    await this.prisma.milkingRoutine.delete({ where: { id: routine.id } });
    return { deleted: true };
  }

  /** Asigna una plantilla a cada integrante activo de un departamento, con un ancla opcionalmente desfasada por persona. */
  async assignToTeam(patternId: string, dto: AssignPatternToTeamDto) {
    const members = await this.prisma.user.findMany({
      where: { departmentId: dto.departmentId, isActive: true },
      orderBy: { employeeCode: 'asc' },
    });

    const validFrom = dto.validFrom ? new Date(`${dto.validFrom}T00:00:00`) : new Date(`${dto.anchorDate}T00:00:00`);
    const baseAnchor = new Date(`${dto.anchorDate}T00:00:00`);
    const staggerDays = dto.staggerDays ?? 0;

    const assignments = await Promise.all(
      members.map((member, index) =>
        this.prisma.userShiftPatternAssignment.create({
          data: {
            userId: member.id,
            patternId,
            anchorDate: addDays(baseAnchor, index * staggerDays),
            validFrom,
          },
        }),
      ),
    );

    return { assignedCount: assignments.length, assignments };
  }

  assignToUser(patternId: string, dto: AssignPatternToUserDto) {
    return this.prisma.userShiftPatternAssignment.create({
      data: {
        userId: dto.userId,
        patternId,
        anchorDate: new Date(`${dto.anchorDate}T00:00:00`),
        validFrom: dto.validFrom ? new Date(`${dto.validFrom}T00:00:00`) : new Date(`${dto.anchorDate}T00:00:00`),
        validTo: dto.validTo ? new Date(`${dto.validTo}T00:00:00`) : null,
      },
    });
  }

  /** Genera (o actualiza) las filas de `shifts` para un usuario en un rango, siguiendo su plantilla activa. */
  async generateShiftsForUser(userId: string, from: Date, to: Date): Promise<number> {
    let generated = 0;
    for (let day = from; day <= to; day = addDays(day, 1)) {
      const created = await this.generateShiftForUserDay(userId, day);
      if (created) generated += 1;
    }
    return generated;
  }

  async generateShiftsForDepartment(departmentId: string, from: Date, to: Date): Promise<number> {
    const members = await this.prisma.user.findMany({ where: { departmentId, isActive: true } });
    let generated = 0;
    for (const member of members) {
      generated += await this.generateShiftsForUser(member.id, from, to);
    }
    return generated;
  }

  private async generateShiftForUserDay(userId: string, day: Date): Promise<boolean> {
    const assignment = await this.prisma.userShiftPatternAssignment.findFirst({
      where: {
        userId,
        validFrom: { lte: day },
        OR: [{ validTo: null }, { validTo: { gte: day } }],
      },
      orderBy: { validFrom: 'desc' },
      include: { pattern: { include: { days: true } } },
    });
    if (!assignment) return false;

    const cycleLength = assignment.pattern.cycleLengthDays;
    const offset = ((daysBetween(assignment.anchorDate, day) % cycleLength) + cycleLength) % cycleLength;
    const patternDay = assignment.pattern.days.find((d) => d.dayOffset === offset);
    if (!patternDay) return false;

    await this.prisma.shift.upsert({
      where: { userId_workDate: { userId, workDate: day } },
      create: {
        userId,
        workDate: day,
        rotationType: patternDay.rotationType,
        isRestDay: patternDay.isRestDay,
        plannedStart: patternDay.startTime ? combineDateAndTime(day, patternDay.startTime) : day,
        plannedEnd: patternDay.endTime ? combineDateAndTime(day, patternDay.endTime) : day,
        plannedLunchMinutes: patternDay.lunchMinutes,
        notes: patternDay.notes ?? `Generado por rutina "${assignment.pattern.name ?? ''}"`.trim(),
      },
      update: {
        rotationType: patternDay.rotationType,
        isRestDay: patternDay.isRestDay,
        plannedStart: patternDay.startTime ? combineDateAndTime(day, patternDay.startTime) : day,
        plannedEnd: patternDay.endTime ? combineDateAndTime(day, patternDay.endTime) : day,
        plannedLunchMinutes: patternDay.lunchMinutes,
        // El puesto del dia viene de la plantilla (rutina por roles); las
        // plantillas sin puesto por dia no pisan la nota que ya tenga el turno.
        ...(patternDay.notes ? { notes: patternDay.notes } : {}),
      },
    });
    return true;
  }

  /** Extiende semanalmente todas las asignaciones activas, para que siempre haya turnos generados unas semanas adelante. */
  @Cron(CronExpression.EVERY_WEEK)
  async extendActiveAssignments() {
    const today = new Date();
    const horizon = addDays(today, GENERATION_HORIZON_WEEKS * 7);
    const activeAssignments = await this.prisma.userShiftPatternAssignment.findMany({
      where: { OR: [{ validTo: null }, { validTo: { gte: today } }] },
      select: { userId: true },
      distinct: ['userId'],
    });

    for (const { userId } of activeAssignments) {
      await this.generateShiftsForUser(userId, today, horizon);
    }
    this.logger.log(`Turnos rotativos extendidos para ${activeAssignments.length} empleados hasta ${horizon.toISOString().slice(0, 10)}.`);
  }

  async findPatternOrThrow(patternId: string) {
    const pattern = await this.prisma.shiftPattern.findUnique({ where: { id: patternId } });
    if (!pattern) throw new NotFoundException(`Rutina de turno ${patternId} no encontrada`);
    return pattern;
  }
}
