import { BadRequestException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { TimeLogSource, TimeLogType, User, WorkSite } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { haversineDistanceMeters } from '../../common/utils/geo.util';
import {
  describeClosedShift,
  duplicateMarkMessage,
  findShiftMarks,
  isDuplicateMarkError,
  isRepeatedMark,
  persistResolvedMark,
  resolveNextMark,
} from '../../common/utils/shift-marks.util';
import { startOfLocalDay } from '../../common/utils/time.util';
import { saveTimeLogPhoto, deleteTimeLogPhoto } from '../../common/utils/photo-storage.util';
import { checkRecentSelfServiceMark, duplicateGuardMessage, withUserRegistrationLock } from '../../common/utils/duplicate-registration-guard.util';
import { NoveltiesService } from '../novelties/novelties.service';
import { FaceRecognitionService, FaceVerification } from '../face-recognition/face-recognition.service';
import { AttendanceAlertService } from '../notifications/attendance-alert.service';
import { ATTEMPT_LOG_LABELS, ATTEMPT_REST_LABELS, errorMessageOf, RequestMeta, saveAttemptRow } from '../../common/utils/attempt-log.util';
import { KioskClockDto } from './dto/kiosk-clock.dto';
import { KioskFaceClockDto } from './dto/kiosk-face-clock.dto';

/** Datos que se van conociendo durante una solicitud y que se guardan junto con su resultado (ver KioskService.withAttemptLog). */
interface AttemptContext {
  companyId?: string | null;
  userId?: string;
  workSiteName?: string;
  identifierKind?: 'CEDULA' | 'CODIGO' | 'PIN' | 'NO_ENCONTRADO' | 'ROSTRO';
  identifierShown?: string | null;
  faceCheck?: string | null;
  faceDistance?: number | null;
  hasPhoto?: boolean;
}

/** Un PIN (o algo que no se encontro) no se guarda completo: solo los ultimos 3 caracteres, para poder ayudar a quien se equivoco sin exponer un PIN. */
function maskIdentifier(value: string): string {
  const clean = value.trim();
  if (clean.length <= 3) return '•'.repeat(clean.length);
  return '•'.repeat(clean.length - 3) + clean.slice(-3);
}

@Injectable()
export class KioskService {
  private readonly logger = new Logger(KioskService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly noveltiesService: NoveltiesService,
    private readonly faceRecognitionService: FaceRecognitionService,
    private readonly attendanceAlertService: AttendanceAlertService,
  ) {}

  /**
   * El kiosco no tiene token ni sede configurados: identifica en que sede(s)
   * esta parado buscando, entre TODAS las sedes con coordenadas, cuales
   * caen dentro de su propio radio de GPS permitido. De ahi se derivan las
   * empresas candidatas para buscar al empleado (por codigo+PIN o por
   * rostro). Es el mismo mecanismo de geocerca que ya usa el marcaje GPS de
   * autoservicio movil, solo que aqui se busca la sede a partir del punto
   * en vez de validar contra la sede ya asignada de un usuario conocido.
   */
  private async findNearbyWorkSites(latitude: number, longitude: number): Promise<WorkSite[]> {
    const candidates = await this.prisma.workSite.findMany({
      where: { latitude: { not: null }, longitude: { not: null } },
    });
    return candidates.filter((site) => {
      const distance = haversineDistanceMeters(latitude, longitude, site.latitude!.toNumber(), site.longitude!.toNumber());
      return distance <= site.gpsRadiusMeters;
    });
  }

  /** Sede mas cercana aunque quede fuera de su radio: solo para atribuir a una empresa el intento fallido de alguien que no esta en ninguna sede. */
  private async nearestCompanyId(latitude: number, longitude: number): Promise<string | null> {
    const candidates = await this.prisma.workSite.findMany({
      where: { latitude: { not: null }, longitude: { not: null } },
    });
    let best: { companyId: string; distance: number } | null = null;
    for (const site of candidates) {
      const distance = haversineDistanceMeters(latitude, longitude, site.latitude!.toNumber(), site.longitude!.toNumber());
      if (!best || distance < best.distance) best = { companyId: site.companyId, distance };
    }
    return best?.companyId ?? null;
  }

  /**
   * Corre una solicitud del kiosco y guarda SIEMPRE su resultado (exitoso o
   * rechazado) con lo que el sistema le respondio a la persona. El guardado
   * es "mejor esfuerzo" y sin `await`: nunca demora ni tumba la respuesta.
   */
  private async withAttemptLog<T extends { logType: TimeLogType; loggedAt: Date; breakIsRest?: boolean }>(
    channel: 'CODE' | 'FACE',
    dto: { latitude: number; longitude: number; imageBase64?: string },
    meta: RequestMeta | undefined,
    run: (ctx: AttemptContext) => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    const ctx: AttemptContext = { hasPhoto: Boolean(dto.imageBase64) };
    try {
      const result = await run(ctx);
      const label = (result.breakIsRest ? ATTEMPT_REST_LABELS[result.logType] : undefined) ?? ATTEMPT_LOG_LABELS[result.logType];
      void this.saveAttempt(channel, dto, meta, ctx, startedAt, {
        outcome: 'SUCCESS',
        httpStatus: 201,
        responseMessage: label,
        logType: result.logType,
        loggedAt: result.loggedAt,
      });
      return result;
    } catch (err) {
      const { status, message } = errorMessageOf(err);
      void this.saveAttempt(channel, dto, meta, ctx, startedAt, {
        outcome: status >= 500 ? 'ERROR' : 'REJECTED',
        httpStatus: status,
        responseMessage: message,
      });
      throw err;
    }
  }

  private async saveAttempt(
    channel: 'CODE' | 'FACE',
    dto: { latitude: number; longitude: number },
    meta: RequestMeta | undefined,
    ctx: AttemptContext,
    startedAt: number,
    result: { outcome: string; httpStatus: number; responseMessage: string; logType?: TimeLogType; loggedAt?: Date },
  ): Promise<void> {
    let companyId = ctx.companyId ?? null;
    // Sin sede cerca no se sabe de que empresa es: se atribuye a la de la sede mas cercana.
    if (!companyId && !ctx.userId) companyId = await this.nearestCompanyId(dto.latitude, dto.longitude).catch(() => null);
    await saveAttemptRow(this.prisma, this.logger, {
      companyId,
      userId: ctx.userId ?? null,
      channel,
      identifierKind: ctx.identifierKind ?? (channel === 'FACE' ? 'ROSTRO' : 'NO_ENCONTRADO'),
      identifierShown: ctx.identifierShown ?? null,
      outcome: result.outcome,
      httpStatus: result.httpStatus,
      responseMessage: result.responseMessage,
      logType: result.logType ?? null,
      loggedAt: result.loggedAt ?? null,
      workSiteName: ctx.workSiteName ?? null,
      latitude: dto.latitude,
      longitude: dto.longitude,
      faceCheck: ctx.faceCheck ?? null,
      faceDistance: ctx.faceDistance ?? null,
      hasPhoto: ctx.hasPhoto ?? false,
      ipAddress: meta?.ip ?? null,
      forwardedFor: meta?.forwardedFor ?? null,
      userAgent: meta?.userAgent ?? null,
      durationMs: Date.now() - startedAt,
    });
  }

  /**
   * Identifica al empleado por UN solo valor que puede ser su cedula, su
   * codigo de empleado, O su PIN. Primero intenta el match exacto y barato
   * (cedula/codigo); solo si no encuentra nada ahi, compara el valor contra
   * el PIN de cada candidato con PIN configurado (un hash bcrypt no se
   * puede buscar por indice, hay que probarlo uno por uno contra cada
   * candidato de las sedes cercanas -- aceptable para el tamano tipico de
   * una sola sede, no para miles de empleados).
   *
   * Nada impide que dos personas elijan el mismo PIN (no es unico en el
   * esquema, a diferencia de employeeCode/nationalId): si el valor
   * coincide con el PIN de MAS DE UN empleado, no hay forma de saber cual
   * de los dos es sin adivinar -- se rechaza explicitamente en vez de
   * marcarle la asistencia a la persona equivocada.
   */
  private async identifyByCodeOrPin(
    rawIdentifier: string,
    companyIds: string[],
  ): Promise<{ user: User; kind: 'CEDULA' | 'CODIGO' | 'PIN' } | null> {
    // Se tolera lo que la gente realmente teclea: espacios de mas, la cedula
    // con puntos ("1.112.038.485") y el codigo en minusculas ("adm001").
    const identifier = rawIdentifier.trim();
    const withoutSeparators = identifier.replace(/[\s.,-]/g, '');
    const variants = [...new Set([identifier, withoutSeparators])].filter((v) => v.length > 0);
    if (variants.length === 0) return null;

    const byCode = await this.prisma.user.findFirst({
      where: {
        OR: variants.flatMap((value) => [
          { employeeCode: { equals: value, mode: 'insensitive' as const } },
          { nationalId: value },
        ]),
        companyId: { in: companyIds },
        isActive: true,
      },
    });
    if (byCode) {
      const typedAsNationalId = variants.some((value) => value === byCode.nationalId);
      return { user: byCode, kind: typedAsNationalId ? 'CEDULA' : 'CODIGO' };
    }

    // Un PIN siempre son 4 a 6 digitos: si lo digitado no tiene esa forma (ej.
    // una cedula mal escrita) no vale la pena compararlo contra el PIN de
    // cada empleado -- cada comparacion bcrypt es lenta a proposito y, con
    // muchos empleados, el kiosco se quedaria "pensando" varios segundos.
    if (!/^\d{4,6}$/.test(identifier)) return null;

    const candidates = await this.prisma.user.findMany({
      where: { companyId: { in: companyIds }, isActive: true, pinHash: { not: null } },
    });
    const comparisons = await Promise.all(
      candidates.map(async (candidate) => ((await bcrypt.compare(identifier, candidate.pinHash!)) ? candidate : null)),
    );
    const matches = comparisons.filter((candidate): candidate is User => candidate !== null);
    if (matches.length > 1) {
      throw new UnauthorizedException('Ese PIN coincide con mas de un empleado; marca con tu cedula o codigo en su lugar.');
    }
    return matches[0] ? { user: matches[0], kind: 'PIN' } : null;
  }

  /**
   * Marca la siguiente entrada/salida esperada del empleado, identificado
   * por UN SOLO VALOR que puede ser su CEDULA, su CODIGO DE EMPLEADO, O su
   * PIN -- a peticion explicita: ya no se exige cedula/codigo + PIN juntos,
   * cualquiera de los tres por si solo identifica y marca.
   */
  async clock(dto: KioskClockDto, meta?: RequestMeta) {
    return this.withAttemptLog('CODE', dto, meta, (ctx) => this.clockInner(dto, ctx));
  }

  private async clockInner(dto: KioskClockDto, ctx: AttemptContext) {
    const nearbySites = await this.findNearbyWorkSites(dto.latitude, dto.longitude);
    if (nearbySites.length === 0) {
      throw new BadRequestException(
        `No hay ninguna sede registrada cerca de esta ubicacion (lat: ${dto.latitude.toFixed(6)}, lon: ${dto.longitude.toFixed(6)}). Pide a un administrador que cree o ajuste una sede con estas coordenadas en Empleados -> Sedes.`,
      );
    }
    const companyIds = [...new Set(nearbySites.map((s) => s.companyId))];

    ctx.companyId = companyIds[0];
    ctx.identifierKind = 'NO_ENCONTRADO';
    ctx.identifierShown = maskIdentifier(dto.identifier);
    const identified = await this.identifyByCodeOrPin(dto.identifier, companyIds);
    if (!identified) {
      throw new UnauthorizedException('No se encontro ningun empleado con esa cedula, codigo o PIN.');
    }
    const { user } = identified;
    ctx.userId = user.id;
    ctx.companyId = user.companyId;
    ctx.identifierKind = identified.kind;
    // La cedula y el codigo no son secretos (los ve cualquier admin en Empleados); el PIN si: va enmascarado.
    ctx.identifierShown = identified.kind === 'PIN' ? maskIdentifier(dto.identifier) : dto.identifier.trim();

    const workSite = nearbySites.find((s) => s.companyId === user.companyId)!;
    ctx.workSiteName = workSite.name;
    // Con cedula/codigo/PIN la foto es obligatoria y debe verse un rostro: se
    // compara con el rostro enrolado de esa persona (ver registerMark).
    return this.registerMark(user, workSite, dto.latitude, dto.longitude, dto.imageBase64, { verifyFace: true }, ctx);
  }

  /** Marca la siguiente entrada/salida esperada del empleado, identificado por reconocimiento facial. */
  async faceClock(dto: KioskFaceClockDto, meta?: RequestMeta) {
    return this.withAttemptLog('FACE', dto, meta, (ctx) => this.faceClockInner(dto, ctx));
  }

  private async faceClockInner(dto: KioskFaceClockDto, ctx: AttemptContext) {
    const nearbySites = await this.findNearbyWorkSites(dto.latitude, dto.longitude);
    if (nearbySites.length === 0) {
      throw new BadRequestException(
        `No hay ninguna sede registrada cerca de esta ubicacion (lat: ${dto.latitude.toFixed(6)}, lon: ${dto.longitude.toFixed(6)}). Pide a un administrador que cree o ajuste una sede con estas coordenadas en Empleados -> Sedes.`,
      );
    }
    const companyIds = [...new Set(nearbySites.map((s) => s.companyId))];
    ctx.companyId = companyIds[0];
    ctx.identifierKind = 'ROSTRO';

    let match: { userId: string; distance: number } | null = null;
    for (const companyId of companyIds) {
      match = await this.faceRecognitionService.identify(companyId, dto.imageBase64);
      if (match) break;
    }
    if (!match) {
      throw new UnauthorizedException('No se reconocio ningun rostro enrolado. Intenta de nuevo o usa tu PIN.');
    }

    const user = await this.prisma.user.findFirstOrThrow({ where: { id: match.userId, isActive: true } });
    ctx.userId = user.id;
    ctx.companyId = user.companyId;
    const workSite = nearbySites.find((s) => s.companyId === user.companyId)!;
    ctx.workSiteName = workSite.name;
    // La misma foto que se uso para identificar la persona queda como evidencia del marcaje.
    return this.registerMark(user, workSite, dto.latitude, dto.longitude, dto.imageBase64, {
      knownFace: { status: 'MATCH', distance: Math.round(match.distance * 1000) / 1000 },
    }, ctx);
  }

  /**
   * Identifica el rostro de la foto SIN crear ninguna marca -- pensado para
   * el sondeo periodico ("polling") de la camara del kiosco mientras busca
   * a alguien frente a ella. Nunca lanza: mientras nadie este frente a la
   * camara (o el rostro todavia no se detecta bien), `identify()` lanza
   * `BadRequestException`, y para este endpoint ese es un resultado NORMAL
   * (recognized: false), no un error -- asi el cliente puede sondear cada
   * pocos segundos sin tener que distinguir "nadie ahi" de un error real.
   * Solo cuando el cliente detecte varias identificaciones consecutivas
   * estables de la MISMA persona debe llamar a `faceClock()` (el que si
   * registra la marca, con el guard de duplicados intacto).
   */
  async identifyFace(dto: KioskFaceClockDto): Promise<{ recognized: boolean; fullName?: string; distance?: number }> {
    const nearbySites = await this.findNearbyWorkSites(dto.latitude, dto.longitude);
    if (nearbySites.length === 0) return { recognized: false };

    const companyIds = [...new Set(nearbySites.map((s) => s.companyId))];
    for (const companyId of companyIds) {
      try {
        const match = await this.faceRecognitionService.identify(companyId, dto.imageBase64);
        if (match) return { recognized: true, fullName: match.fullName, distance: match.distance };
      } catch {
        // Sin rostro detectable en este frame, o modelos aun no listos: no
        // es un error para un sondeo periodico, simplemente sigue buscando.
      }
    }
    return { recognized: false };
  }

  /**
   * `options.verifyFace` (marca por cedula/codigo/PIN): exige una foto con un
   * rostro visible y la compara con el rostro enrolado de la persona. Si no
   * hay rostro, no se registra nada. Si hay rostro pero NO es el enrolado,
   * la marca se registra igual (para no frenar la fila) y se avisa por
   * correo a la empresa, con la foto adjunta.
   * `options.knownFace` (marca por reconocimiento facial): el rostro ya se
   * identifico; solo se deja anotado el resultado.
   */
  private async registerMark(
    user: User,
    workSite: WorkSite,
    latitude: number,
    longitude: number,
    imageBase64: string | undefined,
    options: { verifyFace?: boolean; knownFace?: FaceVerification } = {},
    ctx: AttemptContext = {},
  ) {
    const workSiteId = workSite.id;
    const now = new Date();
    // La interpretacion de la marca (entrada/almuerzo/salida) se basa en el
    // horario REAL asignado al empleado (resolveMarkContext, misma
    // resolucion que usa el calculo de novedades), no en adivinar por
    // secuencia -- asi una salida tardia sin marcas de almuerzo se reconoce
    // como salida final, y una marca de un dia nuevo nunca completa el turno
    // de ayer salvo que ese turno realmente cruce la medianoche.
    const context = await this.noveltiesService.resolveMarkContext(user.id, now);
    const resolved = await resolveNextMark(this.prisma, user.id, now, context);
    if (!resolved) {
      const todayMarks = await findShiftMarks(this.prisma, user.id, startOfLocalDay(now));
      throw new BadRequestException(`${user.fullName}: ${describeClosedShift(todayMarks)}`);
    }
    // Marca repetida (la misma persona marcando otra vez lo que ya marco): no
    // se guarda nada y se le dice que ya quedo registrada.
    if (isRepeatedMark(resolved)) {
      throw new BadRequestException(`${user.fullName}: ${resolved.message}`);
    }

    // Chequeo rapido (sin lock) ANTES de tocar la foto: cubre el caso comun
    // de un doble-toque accidental en el kiosco sin gastar el
    // guardado/redimension de la imagen. El chequeo autoritativo (con lock,
    // ver mas abajo) es el que realmente cierra la condicion de carrera
    // entre dos dispositivos marcando por la misma persona casi a la vez.
    const earlyCheck = await checkRecentSelfServiceMark(this.prisma, user.id, now);
    if (earlyCheck?.blocked) {
      throw new BadRequestException({
        message: duplicateGuardMessage(earlyCheck, user.fullName),
        secondsRemaining: earlyCheck.secondsRemaining,
      });
    }

    if (options.verifyFace && !imageBase64) {
      throw new BadRequestException('Se necesita la camara para registrar: permite el uso de la camara y ponte de frente.');
    }

    // Guardar la foto y buscar el rostro en ella se hacen a la vez, para que
    // el registro tarde lo minimo. Guardar la foto es "mejor esfuerzo" (si
    // falla, la marca sigue, sin foto); el rostro si es requisito.
    const savePhoto = async (): Promise<string | undefined> => {
      if (!imageBase64) return undefined;
      try {
        return await saveTimeLogPhoto(imageBase64, 'kiosk');
      } catch (error) {
        this.logger.warn(`No se pudo guardar la foto de evidencia de ${user.employeeCode}: ${(error as Error).message}`);
        return undefined;
      }
    };
    const checkFace = async (): Promise<FaceVerification> => {
      if (options.knownFace) return options.knownFace;
      if (!options.verifyFace || !imageBase64) return { status: null, distance: null };
      return this.faceRecognitionService.verify(user.id, imageBase64);
    };
    const [photoResult, faceResult] = await Promise.allSettled([savePhoto(), checkFace()]);
    const photoUrl = photoResult.status === 'fulfilled' ? photoResult.value : undefined;
    if (faceResult.status === 'rejected') {
      // Sin rostro en la foto (o imagen ilegible): no se registra nada.
      if (photoUrl) deleteTimeLogPhoto(photoUrl);
      throw faceResult.reason instanceof BadRequestException
        ? faceResult.reason
        : new BadRequestException('No se pudo leer la foto. Intenta de nuevo, de frente a la camara.');
    }
    const face = faceResult.value;
    ctx.faceCheck = face.status;
    ctx.faceDistance = face.distance;

    try {
      await withUserRegistrationLock(this.prisma, user.id, async (tx) => {
        const finalCheck = await checkRecentSelfServiceMark(tx, user.id, now);
        if (finalCheck?.blocked) {
          throw new BadRequestException({
            message: duplicateGuardMessage(finalCheck, user.fullName),
            secondsRemaining: finalCheck.secondsRemaining,
          });
        }

        // Guarda la marca y, si la decision lo pide, corrige la salida
        // anterior (ej. una salida anticipada que no fue la definitiva).
        await persistResolvedMark(tx, user, resolved, {
          workSiteId,
          loggedAt: now,
          source: TimeLogSource.KIOSK,
          latitude,
          longitude,
          gpsValid: true, // ya se valido que cae dentro del radio de la sede al identificarla (findNearbyWorkSites)
          photoUrl,
          faceCheck: face.status,
          faceDistance: face.distance,
        });
      });
    } catch (err) {
      if (photoUrl) deleteTimeLogPhoto(photoUrl);
      if (isDuplicateMarkError(err)) {
        throw new BadRequestException(`${user.fullName}: ${duplicateMarkMessage(resolved.nextLogType)}`);
      }
      throw err;
    }

    const dayResult = await this.noveltiesService.calculateAndPersistForDay(user.id, resolved.workDate);
    // Aviso a la empresa si la entrada fue tarde. Sin `await` a proposito:
    // el envio del correo no debe demorar ni tumbar la respuesta del kiosco.
    if (resolved.nextLogType === TimeLogType.CHECK_IN) {
      void this.attendanceAlertService.notifyLateArrival(user.id, dayResult, now);
    }
    // El rostro de la foto no es el enrolado: la marca ya quedo registrada,
    // pero se avisa a la empresa (tambien sin `await`, por la misma razon).
    if (face.status === 'MISMATCH') {
      void this.attendanceAlertService.notifyFaceMismatch(user.id, {
        loggedAt: now,
        logType: resolved.nextLogType,
        workSiteName: workSite.name,
        photoUrl: photoUrl ?? null,
        distance: face.distance,
      });
    }

    return {
      fullName: user.fullName,
      employeeCode: user.employeeCode,
      logType: resolved.nextLogType,
      loggedAt: now,
      reason: resolved.reason,
      // true = ese dia la pausa es el descanso largo entre dos bloques (turno
      // de noche partido por dia): la app dice "descanso" en vez de "almuerzo".
      breakIsRest: Boolean(context.breakIsRest),
    };
  }
}
