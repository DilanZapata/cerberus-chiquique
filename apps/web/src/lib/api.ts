import { clearSession, getToken, saveSession, StoredUser } from './auth';

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001/api';
// Los archivos estaticos (fotos de marcaje) se sirven en la raiz del servidor,
// fuera del prefijo /api (ver useStaticAssets en apps/api/src/main.ts).
const API_ORIGIN = API_URL.replace(/\/api\/?$/, '');

/** El backend guarda solo la ruta relativa (la IP/host del API cambia entre entornos). */
export function photoUrl(relativePath: string): string {
  return `${API_ORIGIN}${relativePath}`;
}

export async function apiFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const token = getToken();
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  const res = await fetch(`${API_URL}${path}`, { ...options, headers, cache: 'no-store' });

  if (res.status === 401 && typeof window !== 'undefined') {
    clearSession();
    window.location.href = '/login';
  }
  return res;
}

/**
 * Error con campos extra que algunos endpoints agregan al cuerpo del error
 * (ej. `secondsRemaining` del guard de registros duplicados en
 * kiosco/mobile-clock) ademas del `message` de siempre, para que la UI
 * pueda mostrar un contador sin tener que parsear el texto.
 */
export class ApiError extends Error {
  secondsRemaining?: number;
}

async function apiJson<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await apiFetch(path, options);
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const err = new ApiError(body?.message ?? `Error ${res.status} al llamar ${path}`);
    if (typeof body?.secondsRemaining === 'number') err.secondsRemaining = body.secondsRemaining;
    throw err;
  }
  return res.json();
}

// ---- Auth ----

export async function login(email: string, password: string): Promise<StoredUser> {
  const res = await fetch(`${API_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error('Credenciales invalidas');
  const data = await res.json();
  saveSession(data.accessToken, data.user);
  return data.user;
}

// ---- Olvide mi contrasena ----

export function requestPasswordResetCode(email: string): Promise<{ message: string }> {
  return apiJson('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
}

export function resetPasswordWithCode(email: string, code: string, newPassword: string): Promise<{ message: string }> {
  return apiJson('/auth/reset-password', { method: 'POST', body: JSON.stringify({ email, code, newPassword }) });
}

// ---- Dashboard ----

export interface AttendanceRow {
  user: { id: string; employeeCode: string; fullName: string; department: string | null; workSite: string | null };
  marks: { checkIn: string | null; lunchOut: string | null; lunchIn: string | null; checkOut: string | null };
  novelties: Array<{ code: string; hours: number; status: string; notes: string | null }>;
}

export function getAttendance(date: string): Promise<AttendanceRow[]> {
  return apiJson(`/dashboard/attendance?date=${date}`);
}

// ---- Horas extra ----

export interface PendingOvertime {
  id: string;
  requestedHours: string;
  status: string;
  createdAt: string;
  /** Lo que ya se habia autorizado para ese dia (0 si nada). */
  authorizedHours: number;
  authorizedByName: string | null;
  /** Horas extra que realmente trabajo ese dia. */
  workedHours: number;
  pendingHours: number;
  novelty: {
    userId: string;
    workDate: string;
    hours: string;
    notes: string | null;
    user: { fullName: string; employeeCode: string };
  };
}

export function getPendingOvertime(): Promise<PendingOvertime[]> {
  return apiJson('/novelties/overtime/pending');
}

export function reviewOvertime(
  id: string,
  body: { status: 'APROBADA' | 'RECHAZADA'; approvedHours?: number; notes?: string },
) {
  return apiJson(`/novelties/overtime/${id}/review`, { method: 'POST', body: JSON.stringify(body) });
}

/** Aprueba de una vez las solicitudes de la lista (las que se tienen en pantalla). */
export function reviewManyOvertime(
  items: Array<{ id: string; approvedHours?: number }>,
  notes?: string,
): Promise<{
  approvedCount: number;
  approvedHours: number;
  approved: Array<{ fullName: string; workDate: string; hours: number }>;
  skipped: Array<{ fullName: string | null; workDate: string | null; reason: string }>;
}> {
  return apiJson('/novelties/overtime/review-many', { method: 'POST', body: JSON.stringify({ items, notes }) });
}

/** Autorizacion de horas extra de una persona en un dia, con lo que realmente trabajo. */
export interface OvertimeAuthorizationRow {
  userId: string;
  fullName: string;
  employeeCode: string;
  workDate: string;
  authorizedHours: number;
  excessRejected: boolean;
  authorizedByName: string | null;
  notes: string | null;
  updatedAt: string | null;
  workedHours: number;
  approvedHours: number;
  pendingHours: number;
  rejectedHours: number;
}

export type OvertimeApproverRole = 'ADMIN' | 'HR' | 'SUPERVISOR';

export function getOvertimePermissions(): Promise<{
  canApprove: boolean;
  role: string;
  approverRoles: OvertimeApproverRole[];
}> {
  return apiJson('/novelties/overtime/permissions');
}

/** "A esta persona, este dia, le autorizo N horas extra" (reemplaza la autorizacion anterior de ese dia). */
export function authorizeOvertime(body: {
  userId: string;
  workDate: string;
  hours: number;
  notes?: string;
}): Promise<OvertimeAuthorizationRow> {
  return apiJson('/novelties/overtime/authorizations', { method: 'POST', body: JSON.stringify(body) });
}

export function getOvertimeAuthorizations(from: string, to: string): Promise<OvertimeAuthorizationRow[]> {
  return apiJson(`/novelties/overtime/authorizations?from=${from}&to=${to}`);
}

// ---- Jornadas abiertas (cierre automatico + revision) ----

export type JornadaAbiertaEstado = 'SIN_HORARIO' | 'PENDIENTE_CIERRE' | 'VENCIDA_CIERRE_AUTOMATICO' | 'CERRADA_PENDIENTE_REVISION';

export interface JornadaAbierta {
  kind: 'ABIERTA' | 'CERRADA_PENDIENTE_REVISION';
  noveltyId?: string;
  userId: string;
  employeeCode: string;
  fullName: string;
  department: string | null;
  workSite: string | null;
  workDate: string;
  estado: JornadaAbiertaEstado;
  checkIn?: string;
  plannedExit?: string | null;
  autoClosedExit?: string | null;
  notes?: string | null;
}

export function getJornadasAbiertas(workDate?: string): Promise<JornadaAbierta[]> {
  return apiJson(`/time-logs/jornadas-abiertas${workDate ? `?workDate=${workDate}` : ''}`);
}

export function reviewJornada(noveltyId: string, body: { status: 'APROBADA' | 'RECHAZADA'; notes?: string }) {
  return apiJson(`/time-logs/jornadas-abiertas/${noveltyId}/review`, { method: 'POST', body: JSON.stringify(body) });
}

// ---- Incidencias (permisos / incapacidades) ----

export interface PendingIncidence {
  id: string;
  code: string;
  startDate: string;
  endDate: string;
  hoursPerDay: string | null;
  notes: string | null;
  user: { fullName: string; employeeCode: string };
}

export function getPendingIncidences(): Promise<PendingIncidence[]> {
  return apiJson('/incidences/pending');
}

export function createIncidence(body: {
  userId: string;
  code: string;
  startDate: string;
  endDate: string;
  hoursPerDay?: number;
  notes?: string;
}) {
  return apiJson('/incidences', { method: 'POST', body: JSON.stringify(body) });
}

export function reviewIncidence(id: string, body: { status: 'APROBADA' | 'RECHAZADA'; notes?: string }) {
  return apiJson(`/incidences/${id}/review`, { method: 'POST', body: JSON.stringify(body) });
}

// ---- Descanso compensatorio ----

export interface PendingRestCredit {
  id: string;
  earnedForDate: string;
  notes: string | null;
  user: { fullName: string; employeeCode: string };
}

export function getPendingRestCredits(): Promise<PendingRestCredit[]> {
  return apiJson('/rest-credits/pending');
}

export function takeRestCredit(id: string, takenDate: string) {
  return apiJson(`/rest-credits/${id}/take`, { method: 'POST', body: JSON.stringify({ takenDate }) });
}

// ---- Turnos rotativos (rutinas) ----

export interface ShiftPatternDayInput {
  dayOffset: number;
  isRestDay: boolean;
  rotationType: 'DIURNO' | 'NOCTURNO' | 'MIXTO' | 'DESCANSO';
  startTime?: string;
  endTime?: string;
  lunchMinutes?: number;
}

export interface ShiftPattern {
  id: string;
  name: string;
  cycleLengthDays: number;
  days: Array<{ dayOffset: number; isRestDay: boolean; rotationType: string; startTime: string | null; endTime: string | null }>;
}

export function getShiftPatterns(companyId: string): Promise<ShiftPattern[]> {
  return apiJson(`/shift-patterns?companyId=${companyId}`);
}

export function createShiftPattern(companyId: string, body: { name: string; cycleLengthDays: number; days: ShiftPatternDayInput[] }) {
  return apiJson(`/shift-patterns?companyId=${companyId}`, { method: 'POST', body: JSON.stringify(body) });
}

export function assignPatternToTeam(
  patternId: string,
  body: { departmentId: string; anchorDate: string; staggerDays?: number },
): Promise<{ assignedCount: number }> {
  return apiJson(`/shift-patterns/${patternId}/assign-team`, { method: 'POST', body: JSON.stringify(body) });
}

export interface SmartRotationSlot {
  index: number;
  startTime: string;
  endTime: string;
  rotationType: string;
}

export interface SmartRotationResult {
  slots: SmartRotationSlot[];
  cycleLengthDays: number;
  warnings: string[];
  workers: Array<{
    userId: string;
    fullName: string;
    slotIndex: number;
    slot: { startTime: string; endTime: string };
    restDayOffsets: number[];
    patternId: string;
    shiftsGenerated: number;
  }>;
}

export function smartGenerateShiftPattern(
  companyId: string,
  body: {
    name: string;
    workerIds: string[];
    coverageStart: string;
    coverageEnd: string;
    shiftHours: number;
    cycleLengthDays?: number;
    restDaysPerWeek?: number;
    anchorDate: string;
    horizonWeeks?: number;
  },
): Promise<SmartRotationResult> {
  return apiJson(`/shift-patterns/smart-generate?companyId=${companyId}`, { method: 'POST', body: JSON.stringify(body) });
}

export function generateShifts(body: {
  departmentId?: string;
  userId?: string;
  from: string;
  to: string;
}): Promise<{ generated: number }> {
  return apiJson('/shift-patterns/generate', { method: 'POST', body: JSON.stringify(body) });
}

// ---- Rutina de ordeño (jornada partida + ciclo de descanso quincenal) ----

export interface MilkingRoutineStation {
  stationIndex: number;
  ordenadores: string[];
  vaquero: string;
  isVaqueroSubstitute: boolean;
}

export interface MilkingRoutineDayResult {
  dayOffset: number;
  stations: MilkingRoutineStation[];
  workersOnShortDay: string[];
  workersResting: string[];
}

export interface MilkingRoutineResult {
  feasible: boolean;
  warnings: string[];
  minimumWorkersNeeded?: number;
  suggestedFullDayWorkerIds?: string[];
  suggestedFullDayWorkerNames?: string[];
  suggestedReducedRestWorkerIds?: string[];
  suggestedReducedRestWorkerNames?: string[];
  cycleLengthDays?: number;
  stationsCount?: number;
  scheduleId?: string;
  workers?: Array<{ userId: string; fullName: string; role: 'ORDENADOR_VAQUERO' | 'COMODIN'; patternId: string; shiftsGenerated: number }>;
  days?: MilkingRoutineDayResult[];
}

export function smartGenerateMilkingRoutine(
  companyId: string,
  body: {
    name: string;
    workerIds: string[];
    comodinWorkerId?: string;
    stationsCount?: number;
    fullDayWorkerIds?: string[];
    reducedRestWorkerIds?: string[];
    vaqueroWorkerIds?: string[];
    anchorDate: string;
    morningStart?: string;
    morningEnd?: string;
    eveningStart?: string;
    eveningEnd?: string;
    horizonWeeks?: number;
  },
): Promise<MilkingRoutineResult> {
  return apiJson(`/shift-patterns/smart-generate-milking?companyId=${companyId}`, { method: 'POST', body: JSON.stringify(body) });
}

// ---- Rutina de ordeño por roles (ordeñador fijo / relevo / vaquero / comodin) ----

export type MilkingRosterRole = 'ORDENADOR' | 'RELEVO' | 'VAQUERO' | 'COMODIN';

export interface MilkingRosterWorkerInput {
  userId: string;
  role: MilkingRosterRole;
  /** Ordeño base, empezando en 0. No aplica al comodin. */
  homeStation?: number;
  /** Dia del ciclo (0 = fecha de inicio) de la media jornada. Sin valor: lo escoge el sistema. */
  shortDayOffset?: number;
}

export interface MilkingRosterCell {
  userId: string;
  kind: 'DESCANSO' | 'COMPLETO' | 'CORTO';
  post: 'ORDENO' | 'VAQUERIA' | null;
  station: number | null;
  /** true si ese dia cubre un puesto que no es el suyo. */
  isCover: boolean;
}

export interface MilkingRosterGap {
  dayOffset: number;
  date: string | null;
  station: number;
  post: 'ORDENO' | 'VAQUERIA';
  missing: number;
}

/** La planilla de 14 dias de una rutina (semanas A y B). */
export interface MilkingRosterView {
  feasible: boolean;
  cycleLengthDays: number;
  stationsCount: number;
  /** Lunes de la semana A (YYYY-MM-DD), o '' si la rutina todavia no tiene fecha. */
  anchorDate: string;
  workers: Array<{
    userId: string;
    fullName: string;
    role: MilkingRosterRole;
    homeStation: number | null;
    shortDayOffset: number;
    chosenBySystem: boolean;
  }>;
  days: Array<{ dayOffset: number; date: string | null; cells: MilkingRosterCell[] }>;
  gaps: MilkingRosterGap[];
  vaqueriaCoversByOrdenadores: number;
  warnings: string[];
  /** true si la planilla fue editada a mano. */
  edited?: boolean;
}

export interface MilkingRosterResult extends MilkingRosterView {
  /** true si la rutina quedo guardada (false en vista previa o si quedan puestos sin cubrir). */
  saved: boolean;
  routineId: string | null;
}

/** Una rutina de ordeño guardada. Solo la VIGENTE es el horario actual de sus trabajadores. */
export interface MilkingRoutine extends MilkingRosterView {
  id: string;
  name: string;
  status: 'GUARDADA' | 'VIGENTE' | 'INACTIVA';
  createdAt: string;
  /** Ultimo dia que rigio (solo INACTIVA). */
  validTo: string | null;
  morningStart: string;
  morningEnd: string;
  eveningStart: string;
  eveningEnd: string;
  /** Personas de la rutina que ya no estan activas: impiden habilitarla. */
  unavailableWorkers: string[];
}

/** Calcula como queda una rutina (`preview: true`) o la guarda. Guardar no cambia el horario de nadie. */
export function milkingRoster(
  companyId: string,
  body: {
    name: string;
    stationsCount: number;
    workers: MilkingRosterWorkerInput[];
    morningStart?: string;
    morningEnd?: string;
    eveningStart?: string;
    eveningEnd?: string;
    preview?: boolean;
  },
): Promise<MilkingRosterResult> {
  return apiJson(`/shift-patterns/milking-roster?companyId=${companyId}`, { method: 'POST', body: JSON.stringify(body) });
}

export function getMilkingRoutines(companyId: string): Promise<MilkingRoutine[]> {
  return apiJson(`/shift-patterns/milking-routines?companyId=${companyId}`);
}

/** Habilita una rutina guardada desde un lunes: pasa a ser el horario de sus trabajadores. */
export function enableMilkingRoutine(
  companyId: string,
  routineId: string,
  startDate: string,
): Promise<{ routineId: string; startDate: string; shiftsGenerated: number; replaced: Array<{ name: string; leftWithoutRoutine: string[] }> }> {
  return apiJson(`/shift-patterns/milking-routines/${routineId}/enable?companyId=${companyId}`, {
    method: 'POST',
    body: JSON.stringify({ startDate }),
  });
}

/** Edita una rutina. `days`: 14 casillas ('-', 'O1', 'V2', 'o1'). Si es la vigente, rige desde `effectiveDate`. */
export function updateMilkingRoutine(
  companyId: string,
  routineId: string,
  body: {
    workers: Array<{ userId: string; role: MilkingRosterRole; homeStation?: number; days: string[] }>;
    morningStart?: string;
    morningEnd?: string;
    eveningStart?: string;
    eveningEnd?: string;
    effectiveDate?: string;
    acceptGaps?: boolean;
  },
): Promise<{ saved: boolean; gaps: MilkingRosterGap[]; effectiveDate: string | null; shiftsGenerated: number; leftWithoutRoutine: string[] }> {
  return apiJson(`/shift-patterns/milking-routines/${routineId}?companyId=${companyId}`, { method: 'PUT', body: JSON.stringify(body) });
}

export function deleteMilkingRoutine(companyId: string, routineId: string): Promise<{ deleted: boolean }> {
  return apiJson(`/shift-patterns/milking-routines/${routineId}?companyId=${companyId}`, { method: 'DELETE' });
}

// ---- Parametros de nomina (versionado legal) ----

export interface PayrollConfigVersion {
  id: string;
  effectiveFrom: string;
  dayStartTime: string;
  nightStartTime: string;
  maxWeeklyHours: string;
  maxDailyOrdinaryHours: string;
  maxDailyOvertimeHours: string;
  maxWeeklyOvertimeHours: string;
  dominicalOcasionalMaxPerMonth: number;
  pctRecargoNocturno: string;
  pctDominicalFestivo: string;
  pctDominicalFestivoNocturno: string;
  pctHoraExtraDiurna: string;
  pctHoraExtraNocturna: string;
  pctHoraExtraFestivaDiurna: string;
  pctHoraExtraFestivaNocturna: string;
  notes: string | null;
}

export function getPayrollConfigVersions(companyId: string): Promise<PayrollConfigVersion[]> {
  return apiJson(`/payroll-config/${companyId}/versions`);
}

export interface CreatePayrollConfigVersionBody {
  effectiveFrom: string;
  dayStartTime: string;
  nightStartTime: string;
  maxWeeklyHours: number;
  maxDailyOrdinaryHours: number;
  maxDailyOvertimeHours: number;
  maxWeeklyOvertimeHours: number;
  dominicalOcasionalMaxPerMonth: number;
  pctRecargoNocturno: number;
  pctDominicalFestivo: number;
  pctDominicalFestivoNocturno: number;
  pctHoraExtraDiurna: number;
  pctHoraExtraNocturna: number;
  pctHoraExtraFestivaDiurna: number;
  pctHoraExtraFestivaNocturna: number;
  notes?: string;
}

export function createPayrollConfigVersion(companyId: string, body: CreatePayrollConfigVersionBody): Promise<PayrollConfigVersion> {
  return apiJson(`/payroll-config/${companyId}/versions`, { method: 'POST', body: JSON.stringify(body) });
}

export function updatePayrollConfigVersion(
  companyId: string,
  versionId: string,
  body: Partial<CreatePayrollConfigVersionBody>,
): Promise<PayrollConfigVersion> {
  return apiJson(`/payroll-config/${companyId}/versions/${versionId}`, { method: 'PUT', body: JSON.stringify(body) });
}

export interface PayrollSettings {
  overtimeRequiresPreauthorization: boolean;
  overtimePendingAlertDays: number;
  /** Roles que pueden autorizar horas extra (ADMIN siempre incluido). */
  overtimeApproverRoles: OvertimeApproverRole[];
}

export function getPayrollSettings(companyId: string): Promise<PayrollSettings> {
  return apiJson(`/payroll-config/${companyId}/settings`);
}

export function updatePayrollSettings(companyId: string, body: Partial<PayrollSettings>): Promise<PayrollSettings> {
  return apiJson(`/payroll-config/${companyId}/settings`, { method: 'PUT', body: JSON.stringify(body) });
}

// ---- Configuracion SMTP ----

export interface EmailSettings {
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpSecurity: 'NONE' | 'TLS' | 'SSL';
  fromName: string;
  fromEmail: string;
  adminRecipients: string[];
  weeklyAlertEnabled: boolean;
  /** Correo al instante por llegada tarde + resumen diario de asistencia. */
  attendanceAlertsEnabled: boolean;
}

export async function getEmailSettings(companyId: string): Promise<EmailSettings | null> {
  const res = await apiFetch(`/email-settings/${companyId}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Error ${res.status} al consultar configuracion SMTP`);
  return res.json();
}

export function upsertEmailSettings(
  companyId: string,
  body: EmailSettings & { smtpPassword: string },
) {
  return apiJson(`/email-settings/${companyId}`, { method: 'PUT', body: JSON.stringify(body) });
}

export function sendWeeklySummaryNow(
  companyId: string,
): Promise<{ sent: boolean; recipients?: string[]; reason?: string }> {
  return apiJson(`/notifications/send-weekly-summary/${companyId}`, { method: 'POST' });
}

// ---- Reporte de nomina (Excel) ----

export function payrollReportUrl(companyId: string, from: string, to: string): string {
  return `${API_URL}/reports/payroll?companyId=${companyId}&from=${from}&to=${to}`;
}

export async function downloadPayrollReport(companyId: string, from: string, to: string) {
  const res = await apiFetch(`/reports/payroll?companyId=${companyId}&from=${from}&to=${to}`);
  if (!res.ok) throw new Error(`Error ${res.status} al generar el reporte`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `nomina_${from}_${to}.xlsx`;
  a.click();
  URL.revokeObjectURL(url);
}

// ---- Planilla por persona (cuadricula hora a hora + novedades de nomina) ----

export const GRID_CONCEPTS = ['HEOD', 'HEON', 'HEFD', 'HEFN', 'RNO', 'DDCOF', 'DNCOF'] as const;
export type GridConcept = (typeof GRID_CONCEPTS)[number];

export interface ConceptHours {
  /** Horas que SI entran a nomina (calculadas o ya aprobadas). */
  payable: number;
  /** Horas extra aun sin aprobar ni rechazar. */
  pending: number;
  /** Horas extra trabajadas pero rechazadas. */
  rejected: number;
}

export interface AttendanceGridDay {
  date: string;
  dayOfMonth: number;
  weekday: number;
  isSunday: boolean;
  isHoliday: boolean;
  planned: string | null;
  marks: { checkIn: string | null; lunchOut: string | null; lunchIn: string | null; checkOut: string | null };
  /** Fraccion trabajada en cada hora de reloj (0-23) de ese dia calendario. */
  hours: number[];
  workedHours: number;
  concepts: Record<GridConcept, ConceptHours>;
  others: Array<{ code: string; label: string; hours: number; status: string; notes: string | null }>;
}

export interface AttendanceGrid {
  employee: { id: string; fullName: string; employeeCode: string; nationalId: string };
  from: string;
  to: string;
  days: AttendanceGridDay[];
  totals: {
    concepts: Record<GridConcept, ConceptHours>;
    workedHours: number;
    ordinaryHours: number;
    pendingOvertimeHours: number;
    rejectedOvertimeHours: number;
    lateCount: number;
    lateHours: number;
    earlyExitCount: number;
    earlyExitHours: number;
    absenceCount: number;
    permissionDays: number;
    sickLeaveDays: number;
    daysWorked: number;
  };
}

export function getAttendanceGrid(userId: string, from: string, to: string): Promise<AttendanceGrid> {
  return apiJson(`/reports/attendance-grid?userId=${userId}&from=${from}&to=${to}`);
}

/** Descarga la planilla en Excel: de una persona (`userId`) o de todos los empleados (una hoja por persona + resumen). */
export async function downloadAttendanceGrid(from: string, to: string, userId?: string, fileLabel?: string) {
  const res = await apiFetch(`/reports/attendance-grid/export?from=${from}&to=${to}${userId ? `&userId=${userId}` : ''}`);
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message ?? `Error ${res.status} al generar la planilla`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `planilla_${fileLabel ?? 'todos'}_${from}_${to}.xlsx`;
  a.click();
  URL.revokeObjectURL(url);
}

// ---- Mi empresa / organizacion ----

export interface CompanyInfo {
  id: string;
  nit: string;
  legalName: string;
  tradeName: string | null;
  timezone: string;
}

export interface Department {
  id: string;
  name: string;
}

export interface WorkSite {
  id: string;
  name: string;
  address: string | null;
  latitude: string | null;
  longitude: string | null;
  gpsRadiusMeters: number;
}

export type DayOfWeek = 'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY' | 'SUNDAY';

/** WEEKLY: una sola semana que se repite. BIWEEKLY_ROTATING: alterna Semana A / Semana B segun el ancla individual de cada empleado. */
export type ScheduleType = 'WEEKLY' | 'BIWEEKLY_ROTATING';
export type CycleWeek = 'A' | 'B';

export interface ScheduleDetail {
  week: CycleWeek;
  dayOfWeek: DayOfWeek;
  isWorkingDay: boolean;
  startTime: string | null;
  endTime: string | null;
  lunchMinutes: number | null;
}

export interface ScheduleSummary {
  id: string;
  name: string;
  scheduleType: ScheduleType;
  weeklyHoursTarget?: string;
  defaultLunchMinutes?: number;
  lunchWindowStart?: string;
  lunchWindowEnd?: string;
  lunchToleranceMinutes?: number;
  finalExitWindowBeforeMin?: number;
  finalExitGraceMin?: number;
  details?: ScheduleDetail[];
}

export interface ScheduleDayInput {
  week?: CycleWeek;
  dayOfWeek: DayOfWeek;
  isWorkingDay: boolean;
  startTime?: string;
  endTime?: string;
  lunchMinutes?: number;
}

export interface Position {
  id: string;
  name: string;
  scheduleId: string | null;
  schedule: ScheduleSummary | null;
}

export function getMyCompany(): Promise<CompanyInfo> {
  return apiJson('/companies/me');
}

export function updateMyCompany(body: { legalName?: string; tradeName?: string }) {
  return apiJson('/companies/me', { method: 'PUT', body: JSON.stringify(body) });
}

export function getDepartments(): Promise<Department[]> {
  return apiJson('/companies/me/departments');
}

export function createDepartment(name: string): Promise<Department> {
  return apiJson('/companies/me/departments', { method: 'POST', body: JSON.stringify({ name }) });
}

export function getWorkSites(): Promise<WorkSite[]> {
  return apiJson('/companies/me/work-sites');
}

export function createWorkSite(body: {
  name: string;
  address?: string;
  latitude?: number;
  longitude?: number;
  gpsRadiusMeters?: number;
}): Promise<WorkSite> {
  return apiJson('/companies/me/work-sites', { method: 'POST', body: JSON.stringify(body) });
}

export function updateWorkSite(
  id: string,
  body: Partial<{
    name: string;
    address: string;
    latitude: number;
    longitude: number;
    gpsRadiusMeters: number;
  }>,
): Promise<WorkSite> {
  return apiJson(`/companies/me/work-sites/${id}`, { method: 'PUT', body: JSON.stringify(body) });
}

export function getSchedules(): Promise<ScheduleSummary[]> {
  return apiJson('/companies/me/schedules');
}

export function createSchedule(body: {
  name: string;
  scheduleType?: ScheduleType;
  weeklyHoursTarget?: number;
  defaultLunchMinutes?: number;
  lunchWindowStart?: string;
  lunchWindowEnd?: string;
  lunchToleranceMinutes?: number;
  finalExitWindowBeforeMin?: number;
  finalExitGraceMin?: number;
  days: ScheduleDayInput[];
}): Promise<ScheduleSummary> {
  return apiJson('/companies/me/schedules', { method: 'POST', body: JSON.stringify(body) });
}

export function updateSchedule(
  id: string,
  body: Partial<{
    name: string;
    scheduleType: ScheduleType;
    weeklyHoursTarget: number;
    defaultLunchMinutes: number;
    lunchWindowStart: string;
    lunchWindowEnd: string;
    lunchToleranceMinutes: number;
    finalExitWindowBeforeMin: number;
    finalExitGraceMin: number;
    days: ScheduleDayInput[];
  }>,
): Promise<ScheduleSummary> {
  return apiJson(`/companies/me/schedules/${id}`, { method: 'PUT', body: JSON.stringify(body) });
}

export interface CycleWeekPreview {
  weekStart: string;
  weekEnd: string;
  week: CycleWeek;
}

/** Vista previa pura de como alterna un ciclo A/B (sin guardar nada), para mostrar en el formulario antes de confirmar. */
export function previewCycleWeeks(anchorDate: string, startWeek: CycleWeek, weeks = 4): Promise<CycleWeekPreview[]> {
  return apiJson(`/companies/me/schedules/cycle-preview?anchorDate=${anchorDate}&startWeek=${startWeek}&weeks=${weeks}`);
}

export function getPositions(): Promise<Position[]> {
  return apiJson('/companies/me/positions');
}

export function createPosition(body: { name: string; scheduleId?: string }): Promise<Position> {
  return apiJson('/companies/me/positions', { method: 'POST', body: JSON.stringify(body) });
}

export function updatePosition(id: string, body: Partial<{ name: string; scheduleId: string }>): Promise<Position> {
  return apiJson(`/companies/me/positions/${id}`, { method: 'PUT', body: JSON.stringify(body) });
}

// ---- Empleados ----

export interface UserSchedule {
  id: string;
  scheduleId: string;
  schedule: ScheduleSummary;
  validFrom: string;
  validTo: string | null;
  cycleAnchorDate: string | null;
  cycleStartWeek: CycleWeek | null;
}

export interface Employee {
  id: string;
  employeeCode: string;
  nationalId: string;
  fullName: string;
  email: string | null;
  role: string;
  isActive: boolean;
  allowsLunchSkip: boolean;
  baseSalary: string;
  department: Department | null;
  workSites: WorkSite[];
  position: Position | null;
  /** Historial de horarios individuales asignados directamente (no via cargo), mas reciente primero. userSchedules[0] es el vigente hoy si existe. */
  userSchedules: UserSchedule[];
}

export function getEmployees(): Promise<Employee[]> {
  return apiJson('/users');
}

export function createEmployee(body: {
  employeeCode: string;
  nationalId: string;
  fullName: string;
  email?: string;
  role?: string;
  departmentId?: string;
  workSiteIds?: string[];
  positionId?: string;
  scheduleId?: string;
  cycleAnchorDate?: string;
  cycleStartWeek?: CycleWeek;
  hireDate: string;
  baseSalary?: number;
  allowsLunchSkip?: boolean;
  password?: string;
  pin?: string;
}): Promise<Employee> {
  return apiJson('/users', { method: 'POST', body: JSON.stringify(body) });
}

export function updateEmployee(
  id: string,
  body: Partial<{
    fullName: string;
    nationalId: string;
    email: string;
    role: string;
    departmentId: string;
    workSiteIds: string[];
    positionId: string;
    baseSalary: number;
    allowsLunchSkip: boolean;
    isActive: boolean;
    password: string;
    pin: string;
  }>,
) {
  return apiJson(`/users/${id}`, { method: 'PUT', body: JSON.stringify(body) });
}

export function deactivateEmployee(id: string) {
  return apiJson(`/users/${id}/deactivate`, { method: 'POST' });
}

/** Reasigna (o quita, con scheduleId: null) el horario individual de un empleado, versionado sin corromper el historial. */
export function updateUserSchedule(
  id: string,
  body: { scheduleId: string | null; effectiveFrom?: string; cycleAnchorDate?: string; cycleStartWeek?: CycleWeek },
): Promise<Employee> {
  return apiJson(`/users/${id}/schedule`, { method: 'PUT', body: JSON.stringify(body) });
}

export interface ScheduleDayPreview {
  date: string;
  info: {
    hasSchedule: boolean;
    source: 'SHIFT' | 'SCHEDULE' | 'NONE';
    scheduleName: string | null;
    scheduleType: ScheduleType | null;
    activeWeek: CycleWeek | null;
    isScheduledRestDay: boolean;
    plannedShift: { start: string; end: string } | null;
  };
}

/** Vista previa del horario resuelto (incluida la semana A/B activa) para un rango de fechas. */
export function getUserSchedulePreview(id: string, from: string, to: string): Promise<ScheduleDayPreview[]> {
  return apiJson(`/users/${id}/schedule?from=${from}&to=${to}`);
}

// ---- Carga masiva de empleados (Excel) ----

export type ImportFieldMode = 'UNIFORM' | 'PER_ROW';

export interface BulkImportOptions {
  roleMode: ImportFieldMode;
  roleValue?: string;
  departmentMode: ImportFieldMode;
  departmentValue?: string;
  workSiteMode: ImportFieldMode;
  workSiteValues?: string[];
}

export interface BulkImportRowResult {
  row: number;
  employeeCode?: string;
  status: 'created' | 'error';
  message?: string;
}

export interface BulkImportResult {
  created: number;
  errors: BulkImportRowResult[];
}

export async function downloadEmployeeImportTemplate(): Promise<Blob> {
  const res = await apiFetch('/users/import/template');
  if (!res.ok) throw new Error('No se pudo descargar la plantilla');
  return res.blob();
}

export async function bulkImportEmployees(file: File, options: BulkImportOptions): Promise<BulkImportResult> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('roleMode', options.roleMode);
  if (options.roleValue) formData.append('roleValue', options.roleValue);
  formData.append('departmentMode', options.departmentMode);
  if (options.departmentValue) formData.append('departmentValue', options.departmentValue);
  formData.append('workSiteMode', options.workSiteMode);
  if (options.workSiteValues?.length) formData.append('workSiteValues', JSON.stringify(options.workSiteValues));

  const res = await apiFetch('/users/import', { method: 'POST', body: formData });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message ?? `Error ${res.status} al importar`);
  }
  return res.json();
}

// ---- Historial de marcas (coordenadas + foto de evidencia) ----

export interface TimeLogHistoryEntry {
  id: string;
  logType: 'CHECK_IN' | 'LUNCH_OUT' | 'LUNCH_IN' | 'CHECK_OUT';
  loggedAt: string;
  source: 'KIOSK' | 'MOBILE_GPS' | 'WEB' | 'MANUAL' | 'AUTO_CLOSE' | 'AUTO_MIDNIGHT';
  latitude: number | null;
  longitude: number | null;
  gpsValid: boolean | null;
  photoUrl: string | null;
  /** Foto comparada con el rostro enrolado: coincide, no coincide, o la persona no tiene rostro enrolado (null = sin verificar). */
  faceCheck: 'MATCH' | 'MISMATCH' | 'NOT_ENROLLED' | null;
  faceDistance: number | null;
  workSite: string | null;
}

export function getTimeLogHistory(userId: string, from: string, to: string): Promise<TimeLogHistoryEntry[]> {
  return apiJson(`/time-logs/history?userId=${userId}&from=${from}&to=${to}`);
}

// ---- Solicitudes al kiosco (todo lo que se le pidio al sistema y lo que respondio) ----

export interface KioskAttemptRow {
  id: string;
  createdAt: string;
  /** CODE = cedula/codigo/PIN en el kiosco; FACE = rostro en el kiosco; MOBILE = marcacion personal por GPS desde la app. */
  channel: 'CODE' | 'FACE' | 'MOBILE';
  identifierKind: 'CEDULA' | 'CODIGO' | 'PIN' | 'NO_ENCONTRADO' | 'ROSTRO' | 'SESION';
  /** Lo digitado: completo si fue cedula/codigo; enmascarado si fue un PIN o no se encontro. */
  identifierShown: string | null;
  outcome: 'SUCCESS' | 'REJECTED' | 'ERROR';
  httpStatus: number;
  /** Lo que el sistema le respondio a la persona. */
  responseMessage: string;
  logType: 'CHECK_IN' | 'LUNCH_OUT' | 'LUNCH_IN' | 'CHECK_OUT' | null;
  workSite: string | null;
  latitude: number | null;
  longitude: number | null;
  faceCheck: string | null;
  faceDistance: number | null;
  hasPhoto: boolean;
  ipAddress: string | null;
  forwardedFor: string | null;
  userAgent: string | null;
  durationMs: number;
  user: { id: string; fullName: string; employeeCode: string } | null;
}

export interface KioskAttemptsResult {
  counts: { success: number; rejected: number; error: number };
  truncated: boolean;
  items: KioskAttemptRow[];
}

export interface KioskIpSummary {
  ip: string;
  attempts: number;
  firstSeen: string;
  lastSeen: string;
  identifiedPeople: number;
  people: { userId: string | null; fullName: string; employeeCode: string | null; attempts: number; lastSeen: string }[];
  userAgents: (string | null)[];
}

/** `userId` vacio = todos los empleados; 'SIN_IDENTIFICAR' = solo lo que no se pudo atribuir a nadie. */
export function getKioskAttempts(userId: string, from: string, to: string, outcome: string): Promise<KioskAttemptsResult> {
  const params = new URLSearchParams({ from, to });
  if (userId) params.set('userId', userId);
  if (outcome) params.set('outcome', outcome);
  return apiJson(`/kiosk-attempts?${params}`);
}

export function getKioskIps(userId: string, from: string, to: string): Promise<KioskIpSummary[]> {
  const params = new URLSearchParams({ from, to });
  if (userId) params.set('userId', userId);
  return apiJson(`/kiosk-attempts/ips?${params}`);
}

// ---- Reconocimiento facial ----
// El procesamiento de fotos ocurre enteramente en nuestro backend (face-api.js
// + tfjs-node); ninguna foto ni descriptor biometrico sale hacia un tercero.

export function enrollFace(body: { userId: string; imageBase64: string; consentText: string }) {
  return apiJson('/face/enroll', { method: 'POST', body: JSON.stringify(body) });
}

export function revokeFace(userId: string) {
  return apiJson(`/face/enroll/${userId}`, { method: 'DELETE' });
}

export function getFaceStatus(userId: string): Promise<{ enrolled: boolean; consentGivenAt: string | null }> {
  return apiJson(`/face/status/${userId}`);
}

export interface KioskFaceClockResult {
  fullName: string;
  employeeCode: string;
  logType: 'CHECK_IN' | 'LUNCH_OUT' | 'LUNCH_IN' | 'CHECK_OUT';
  loggedAt: string;
  /** Turno de noche por dia: la pausa entre los dos bloques es un descanso, no un almuerzo. */
  breakIsRest?: boolean;
}

/**
 * Error con el campo extra que el guard de registros duplicados del kiosco
 * agrega al cuerpo del error (`secondsRemaining`) ademas del `message` de
 * siempre, para que la UI pueda mostrar un contador sin parsear el texto --
 * mismo contrato que `ApiError` en el cliente movil.
 */
export class KioskApiError extends Error {
  secondsRemaining?: number;
}

/** El kiosco no se autentica con ningun token: cada llamada va sin Authorization, directo con fetch(). */
async function kioskFetch<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const parsed = await res.json().catch(() => null);
    const err = new KioskApiError(parsed?.message ?? `Error ${res.status} al marcar`);
    if (typeof parsed?.secondsRemaining === 'number') err.secondsRemaining = parsed.secondsRemaining;
    throw err;
  }
  return res.json();
}

/** El kiosco no se autentica con ningun token: el backend identifica la sede (y la empresa) por la ubicacion GPS actual. */
export function kioskFaceClock(latitude: number, longitude: number, imageBase64: string): Promise<KioskFaceClockResult> {
  return kioskFetch('/kiosk/face-clock', { latitude, longitude, imageBase64 });
}

export interface KioskFaceProbeResult {
  recognized: boolean;
  fullName?: string;
  distance?: number;
}

/**
 * Solo identifica el rostro de la foto, SIN registrar ninguna marca -- para
 * el sondeo periodico de la camara mientras busca a alguien frente a ella.
 * Nunca lanza por "no se detecto rostro" (el backend lo trata como
 * resultado normal): solo puede fallar por un problema real de red/servidor.
 */
export function kioskFaceProbe(latitude: number, longitude: number, imageBase64: string): Promise<KioskFaceProbeResult> {
  return kioskFetch('/kiosk/face-probe', { latitude, longitude, imageBase64 });
}

/** Modo de respaldo: identifica al empleado por UN solo valor (cedula, codigo, o PIN) en vez de reconocimiento facial. */
export function kioskClock(params: {
  latitude: number;
  longitude: number;
  identifier: string;
  imageBase64?: string;
}): Promise<KioskFaceClockResult> {
  return kioskFetch('/kiosk/clock', params);
}

// ---- Calculo manual de nomina ----

export interface CalculatedNovelty {
  code: string;
  hours: number;
  status: string;
}

export interface DailyCalculationResult {
  userId: string;
  workDate: string;
  novelties: CalculatedNovelty[];
  totalOrdinaryHours: number;
  totalOvertimeHours: number;
  totalWorkedHours: number;
  hasPendingOvertime: boolean;
}

export interface ManualDayInput {
  userId: string;
  workDate: string;
  checkIn?: string;
  lunchOut?: string;
  lunchIn?: string;
  checkOut?: string;
}

/** Carga/reemplaza las marcas de un dia puntual y recalcula sus novedades (mismo motor que el kiosco). */
export function upsertManualDay(body: ManualDayInput): Promise<DailyCalculationResult> {
  return apiJson('/time-logs/manual', { method: 'PUT', body: JSON.stringify(body) });
}

export interface TimeLogMark {
  id: string;
  logType: 'CHECK_IN' | 'LUNCH_OUT' | 'LUNCH_IN' | 'CHECK_OUT';
  time: string;
  source: string;
}

export interface ManualDayExisting {
  workDate: string;
  checkIn?: string;
  lunchOut?: string;
  lunchIn?: string;
  checkOut?: string;
  marks: TimeLogMark[];
  novelties: CalculatedNovelty[];
  totalOrdinaryHours: number;
  totalOvertimeHours: number;
  totalWorkedHours: number;
}

/** Trae marcas/novedades ya cargadas de un empleado en un rango, para precargar el formulario. */
export function getManualRange(userId: string, from: string, to: string): Promise<ManualDayExisting[]> {
  return apiJson(`/time-logs/manual?userId=${userId}&from=${from}&to=${to}`);
}

export function deleteManualDay(userId: string, workDate: string): Promise<DailyCalculationResult> {
  return apiJson(`/time-logs/manual?userId=${userId}&workDate=${workDate}`, { method: 'DELETE' });
}

/** Cambia solo la hora de una marca puntual ya existente. */
export function updateMarkTime(id: string, time: string): Promise<DailyCalculationResult> {
  return apiJson(`/time-logs/${id}`, { method: 'PUT', body: JSON.stringify({ time }) });
}

/** Borra una marca puntual (no el dia completo). */
export function deleteMark(id: string): Promise<DailyCalculationResult> {
  return apiJson(`/time-logs/${id}`, { method: 'DELETE' });
}

/** Agrega una marca puntual nueva (ej. el empleado olvido marcar la salida). */
export function createMark(
  userId: string,
  workDate: string,
  logType: TimeLogMark['logType'],
  time: string,
): Promise<DailyCalculationResult> {
  return apiJson('/time-logs/manual-mark', { method: 'POST', body: JSON.stringify({ userId, workDate, logType, time }) });
}

// ---- Borrado masivo de marcas (zona de peligro) ----

export interface BulkDeletePreview {
  timeLogsCount: number;
  noveltiesCount: number;
  totalsCount: number;
  usersAffected: number;
}

export interface BulkDeleteResult {
  timeLogsDeleted: number;
  noveltiesDeleted: number;
  totalsDeleted: number;
}

function bulkDeleteQuery(from: string, to: string, userId?: string): string {
  const params = new URLSearchParams({ from, to });
  if (userId) params.set('userId', userId);
  return params.toString();
}

/** Cuenta cuantas marcas/novedades se borrarian con este rango/empleado, sin borrar nada todavia. */
export function previewBulkDeleteMarks(from: string, to: string, userId?: string): Promise<BulkDeletePreview> {
  return apiJson(`/time-logs/bulk?${bulkDeleteQuery(from, to, userId)}`);
}

/** Borra TODAS las marcas (y novedades/totales derivados) de un rango de fechas, de un empleado o de toda la empresa. Irreversible. */
export function bulkDeleteMarks(from: string, to: string, userId?: string): Promise<BulkDeleteResult> {
  return apiJson(`/time-logs/bulk?${bulkDeleteQuery(from, to, userId)}`, { method: 'DELETE' });
}

// ---- Panel maestro (/master) ----
// Fuera del JWT normal: usa una contrasena separada (header x-master-password),
// asi que no reutiliza apiFetch/apiJson (esas redirigen a /login en un 401,
// lo cual no aplica aqui - una contrasena maestra invalida no es "tu sesion expiro").

async function masterJson<T>(path: string, masterPassword: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set('x-master-password', masterPassword);
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await fetch(`${API_URL}${path}`, { ...options, headers, cache: 'no-store' });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message ?? `Error ${res.status}`);
  }
  return res.json();
}

export interface MasterStatus {
  companies: number;
  users: number;
  timeLogs: number;
}

export function getMasterStatus(masterPassword: string): Promise<MasterStatus> {
  return masterJson('/master/status', masterPassword);
}

export function resetDatabaseMaster(masterPassword: string, confirmationPhrase: string): Promise<{ success: boolean; message: string }> {
  return masterJson('/master/reset', masterPassword, { method: 'POST', body: JSON.stringify({ confirmationPhrase }) });
}

export interface BootstrapCompanyBody {
  legalName: string;
  nit: string;
  tradeName?: string;
  adminFullName: string;
  adminNationalId: string;
  adminEmail: string;
  adminPassword: string;
}

export function bootstrapCompanyMaster(
  masterPassword: string,
  body: BootstrapCompanyBody,
): Promise<{ company: { id: string; legalName: string }; admin: { id: string; email: string; employeeCode: string } }> {
  return masterJson('/master/bootstrap-company', masterPassword, { method: 'POST', body: JSON.stringify(body) });
}

export interface MasterUserResult {
  id: string;
  fullName: string;
  email: string | null;
  employeeCode: string;
  nationalId: string;
  role: string;
  isActive: boolean;
  company: { id: string; legalName: string };
}

/** Busca usuarios de CUALQUIER empresa por nombre/correo/codigo/cedula (minimo 2 caracteres). */
export function searchUsersMaster(masterPassword: string, query: string): Promise<MasterUserResult[]> {
  return masterJson(`/master/users?q=${encodeURIComponent(query)}`, masterPassword);
}

/** Establece una contrasena nueva para ese usuario, sin pasar por el codigo de correo. */
export function resetUserPasswordMaster(
  masterPassword: string,
  userId: string,
  newPassword: string,
): Promise<{ success: boolean; user: { id: string; fullName: string; email: string | null } }> {
  return masterJson(`/master/users/${userId}/reset-password`, masterPassword, {
    method: 'POST',
    body: JSON.stringify({ newPassword }),
  });
}
