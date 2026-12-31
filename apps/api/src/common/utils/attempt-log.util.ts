import { HttpException, Logger } from '@nestjs/common';
import { Prisma, TimeLogType } from '@prisma/client';
import type { Request } from 'express';
import { PrismaService } from '../../database/prisma.service';

/** Desde donde llego una solicitud de marcacion: IP (ya descontado el proxy), cadena original del proxy y navegador/app. */
export interface RequestMeta {
  ip: string | null;
  forwardedFor: string | null;
  userAgent: string | null;
}

export function requestMeta(req: Request): RequestMeta {
  const forwarded = req.headers['x-forwarded-for'];
  return {
    ip: req.ip ?? null,
    forwardedFor: (Array.isArray(forwarded) ? forwarded.join(', ') : forwarded)?.slice(0, 300) ?? null,
    userAgent: (req.headers['user-agent'] as string | undefined)?.slice(0, 300) ?? null,
  };
}

export const ATTEMPT_LOG_LABELS: Record<TimeLogType, string> = {
  CHECK_IN: 'Entrada registrada',
  LUNCH_OUT: 'Salida a almuerzo registrada',
  LUNCH_IN: 'Reingreso de almuerzo registrado',
  CHECK_OUT: 'Salida registrada',
};
export const ATTEMPT_REST_LABELS: Partial<Record<TimeLogType, string>> = {
  LUNCH_OUT: 'Salida a descanso registrada',
  LUNCH_IN: 'Entrada de descanso registrada',
};

/** Texto que el sistema le respondio a la persona, tal cual lo recibio la app. */
export function errorMessageOf(err: unknown): { status: number; message: string } {
  if (err instanceof HttpException) {
    const body = err.getResponse();
    const raw = typeof body === 'string' ? body : (body as { message?: string | string[] }).message;
    const message = Array.isArray(raw) ? raw.join(' ') : (raw ?? err.message);
    return { status: err.getStatus(), message };
  }
  return { status: 500, message: 'Error interno del servidor al procesar la marcacion.' };
}

/** Guarda un intento de marcacion. "Mejor esfuerzo": nunca lanza, para no tumbar la respuesta a la persona. */
export async function saveAttemptRow(
  prisma: PrismaService,
  logger: Logger,
  data: Prisma.KioskAttemptUncheckedCreateInput,
): Promise<void> {
  try {
    await prisma.kioskAttempt.create({ data: { ...data, responseMessage: data.responseMessage.slice(0, 1000) } });
  } catch (error) {
    logger.warn(`No se pudo guardar el intento de marcacion: ${(error as Error).message}`);
  }
}
