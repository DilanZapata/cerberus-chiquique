'use client';

import { useEffect, useState } from 'react';
import { MapPin, Network } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Employee, getKioskAttempts, getKioskIps, KioskAttemptRow, KioskAttemptsResult, KioskIpSummary } from '@/lib/api';

const inputClass =
  'mt-1 w-full rounded-lg border border-line-axis bg-surface-card px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-100';

const LOG_TYPE_LABELS: Record<string, string> = {
  CHECK_IN: 'Entrada',
  LUNCH_OUT: 'Salida almuerzo',
  LUNCH_IN: 'Reingreso almuerzo',
  CHECK_OUT: 'Salida',
};

const IDENTIFIER_LABELS: Record<KioskAttemptRow['identifierKind'], string> = {
  CEDULA: 'Cédula',
  CODIGO: 'Código de empleado',
  PIN: 'PIN',
  NO_ENCONTRADO: 'No encontrado',
  ROSTRO: 'Rostro',
  SESION: 'Sesión de la app',
};

const CHANNEL_LABELS: Record<KioskAttemptRow['channel'], string> = {
  CODE: 'Kiosco: cédula/código/PIN',
  FACE: 'Kiosco: reconocimiento facial',
  MOBILE: 'App: marcación personal (GPS)',
};

const OUTCOME: Record<KioskAttemptRow['outcome'], { label: string; tone: 'good' | 'warning' | 'critical' }> = {
  SUCCESS: { label: 'Exitoso', tone: 'good' },
  REJECTED: { label: 'Rechazado', tone: 'warning' },
  ERROR: { label: 'Error del sistema', tone: 'critical' },
};

/** Nombre entendible del aparato a partir del "user agent" que manda el navegador o la app. */
function describeDevice(ua: string | null): string {
  if (!ua) return 'Desconocido';
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iOS/i.test(ua)
      ? 'iPhone/iPad'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/i.test(ua)
          ? 'Mac'
          : /Linux/i.test(ua)
            ? 'Linux'
            : null;
  if (/^okhttp\//i.test(ua)) return 'App móvil (Android)';
  if (/CFNetwork|Darwin/i.test(ua)) return 'App móvil (iPhone/iPad)';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : null;
  if (os && browser) return `${browser} en ${os}`;
  return os ?? browser ?? ua.slice(0, 40);
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString('es-CO');
}

interface Props {
  employees: Employee[];
  initialEmployeeId: string;
  initialFrom: string;
  initialTo: string;
}

export function KioskAttemptsPanel({ employees, initialEmployeeId, initialFrom, initialTo }: Props) {
  const [userId, setUserId] = useState(initialEmployeeId); // '' = todos | 'SIN_IDENTIFICAR' | id
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);
  const [outcome, setOutcome] = useState('');
  const [data, setData] = useState<KioskAttemptsResult | null>(null);
  const [ips, setIps] = useState<KioskIpSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([getKioskAttempts(userId, from, to, outcome), getKioskIps(userId, from, to)])
      .then(([attempts, ipList]) => {
        if (cancelled) return;
        setData(attempts);
        setIps(ipList);
      })
      .catch((err) => !cancelled && setError((err as Error).message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [userId, from, to, outcome]);

  const total = data ? data.counts.success + data.counts.rejected + data.counts.error : 0;
  const sharedIps = ips.filter((ip) => ip.identifiedPeople > 1).length;

  return (
    <div className="space-y-6">
      <Card className="p-5">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[220px] flex-1">
            <label className="block text-sm font-medium text-ink-secondary">Empleado</label>
            <select value={userId} onChange={(e) => setUserId(e.target.value)} className={inputClass}>
              <option value="">Todos los empleados</option>
              <option value="SIN_IDENTIFICAR">Sin identificar (cédula inexistente, rostro no reconocido…)</option>
              {employees.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.employeeCode} — {e.fullName}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-ink-secondary">Desde</label>
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={inputClass} />
          </div>
          <div>
            <label className="block text-sm font-medium text-ink-secondary">Hasta</label>
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={inputClass} />
          </div>
          <div>
            <label className="block text-sm font-medium text-ink-secondary">Resultado</label>
            <select value={outcome} onChange={(e) => setOutcome(e.target.value)} className={inputClass}>
              <option value="">Todos</option>
              <option value="SUCCESS">Solo exitosos</option>
              <option value="REJECTED">Solo rechazados</option>
              <option value="ERROR">Solo errores del sistema</option>
            </select>
          </div>
        </div>
      </Card>

      {data && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
          <SummaryTile label="Solicitudes" value={total} />
          <SummaryTile label="Exitosas" value={data.counts.success} tone="text-emerald-700" />
          <SummaryTile label="Rechazadas" value={data.counts.rejected} tone="text-amber-700" />
          <SummaryTile label="IPs distintas" value={ips.length} hint={sharedIps > 0 ? `${sharedIps} usada(s) por varias personas` : undefined} />
        </div>
      )}

      {ips.length > 0 && (
        <Card className="overflow-hidden">
          <div className="flex items-center gap-2 border-b border-line-hair px-4 py-3">
            <Network size={16} className="text-ink-muted" />
            <h2 className="text-sm font-semibold text-ink">Direcciones IP y quién las usó</h2>
          </div>
          <p className="px-4 pt-3 text-xs text-ink-muted">
            Cada persona marca desde su aparato y su red. Una IP compartida es normal en el kiosco o en el wifi de la finca; lo que conviene
            revisar es una IP que usaron varias personas y que no es la del kiosco.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line-hair text-left text-xs font-semibold uppercase tracking-wider text-ink-muted">
                  <th className="px-4 py-3">IP</th>
                  <th className="px-4 py-3">Quién marcó desde ahí</th>
                  <th className="px-4 py-3">Dispositivo</th>
                  <th className="px-4 py-3 text-right">Solicitudes</th>
                  <th className="px-4 py-3">Última vez</th>
                </tr>
              </thead>
              <tbody>
                {ips.map((ip) => (
                  <tr key={ip.ip} className="border-b border-line-hair align-top last:border-0">
                    <td className="px-4 py-3 font-mono text-xs text-ink">{ip.ip}</td>
                    <td className="px-4 py-3">
                      <ul className="space-y-0.5">
                        {ip.people.map((p) => (
                          <li key={p.userId ?? 'sin'} className={p.userId ? 'text-ink' : 'text-ink-muted'}>
                            {p.fullName}
                            {p.employeeCode ? <span className="text-ink-muted"> ({p.employeeCode})</span> : null}
                            <span className="text-ink-muted"> · {p.attempts}</span>
                          </li>
                        ))}
                      </ul>
                      {ip.identifiedPeople > 1 && (
                        <div className="mt-1">
                          <Badge tone="warning" title="Más de una persona marcó desde esta misma IP">
                            {ip.identifiedPeople} personas en la misma IP
                          </Badge>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-ink-secondary">
                      {ip.userAgents.length === 0 ? (
                        '—'
                      ) : (
                        <ul className="space-y-0.5">
                          {ip.userAgents.map((ua, i) => (
                            <li key={i} title={ua ?? ''}>
                              {describeDevice(ua)}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-ink">{ip.attempts}</td>
                    <td className="px-4 py-3 text-ink-secondary">{formatDateTime(ip.lastSeen)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Card className="overflow-hidden">
        {error && <p className="p-4 text-sm text-red-700">{error}</p>}
        {loading && !data ? (
          <p className="p-6 text-center text-sm text-ink-muted">Cargando...</p>
        ) : !data || data.items.length === 0 ? (
          <p className="p-6 text-center text-sm text-ink-muted">No hay solicitudes al kiosco en este rango de fechas.</p>
        ) : (
          <>
            {data.truncated && (
              <p className="border-b border-line-hair bg-amber-50 px-4 py-2 text-xs text-amber-800">
                Se muestran las 500 más recientes. Acota las fechas o el empleado para ver las demás.
              </p>
            )}
            <div className={`overflow-x-auto ${loading ? 'opacity-60' : ''}`}>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-line-hair text-left text-xs font-semibold uppercase tracking-wider text-ink-muted">
                    <th className="px-4 py-3">Fecha y hora</th>
                    <th className="px-4 py-3">Empleado</th>
                    <th className="px-4 py-3">Cómo se identificó</th>
                    <th className="px-4 py-3">Resultado y respuesta del sistema</th>
                    <th className="px-4 py-3">IP y dispositivo</th>
                    <th className="px-4 py-3">Ubicación</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((row) => (
                    <tr key={row.id} className="border-b border-line-hair align-top last:border-0">
                      <td className="whitespace-nowrap px-4 py-3 text-ink">{formatDateTime(row.createdAt)}</td>
                      <td className="px-4 py-3">
                        {row.user ? (
                          <>
                            <div className="text-ink">{row.user.fullName}</div>
                            <div className="text-xs text-ink-muted">{row.user.employeeCode}</div>
                          </>
                        ) : (
                          <span className="text-ink-muted">Sin identificar</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-ink-secondary">
                        <div>{IDENTIFIER_LABELS[row.identifierKind]}</div>
                        {row.identifierShown && <div className="font-mono text-xs text-ink-muted">{row.identifierShown}</div>}
                        <div className="text-xs text-ink-muted">{CHANNEL_LABELS[row.channel]}</div>
                      </td>
                      <td className="min-w-[260px] px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={OUTCOME[row.outcome].tone}>{OUTCOME[row.outcome].label}</Badge>
                          {row.logType && <Badge tone="info">{LOG_TYPE_LABELS[row.logType] ?? row.logType}</Badge>}
                          {row.faceCheck === 'MISMATCH' && (
                            <Badge tone="critical" title="El rostro de la foto no coincide con el enrolado">
                              rostro no coincide
                            </Badge>
                          )}
                        </div>
                        <p className="mt-1 text-ink">{row.responseMessage}</p>
                      </td>
                      <td className="px-4 py-3 text-ink-secondary">
                        <div className="font-mono text-xs text-ink">{row.ipAddress ?? '—'}</div>
                        <div className="text-xs" title={row.userAgent ?? ''}>
                          {describeDevice(row.userAgent)}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {row.latitude !== null && row.longitude !== null ? (
                          <a
                            href={`https://www.google.com/maps?q=${row.latitude},${row.longitude}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={`${row.latitude.toFixed(5)}, ${row.longitude.toFixed(5)}`}
                            className="inline-flex items-center gap-1 text-brand-600 hover:underline"
                          >
                            <MapPin size={14} />
                            Ver
                          </a>
                        ) : (
                          <span className="text-ink-muted">—</span>
                        )}
                        {row.workSite && <div className="text-xs text-ink-muted">{row.workSite}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Card>
    </div>
  );
}

function SummaryTile({ label, value, tone, hint }: { label: string; value: number; tone?: string; hint?: string }) {
  return (
    <Card className="p-4">
      <div className="text-xs font-semibold uppercase tracking-wider text-ink-muted">{label}</div>
      <div className={`mt-1 text-2xl font-bold tabular-nums ${tone ?? 'text-ink'}`}>{value}</div>
      {hint && <div className="mt-0.5 text-xs text-amber-700">{hint}</div>}
    </Card>
  );
}
