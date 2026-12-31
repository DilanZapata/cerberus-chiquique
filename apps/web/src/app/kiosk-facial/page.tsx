'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { kioskClock } from '@/lib/api';
import { useCameraStream } from '@/hooks/useCameraStream';

const LOG_TYPE_LABELS: Record<string, string> = {
  CHECK_IN: 'Entrada registrada',
  LUNCH_OUT: 'Salida a almuerzo registrada',
  LUNCH_IN: 'Reingreso de almuerzo registrado',
  CHECK_OUT: 'Salida registrada',
};

// Turno de noche manejado por dia: la pausa entre los dos bloques es un descanso, no un almuerzo.
const REST_BREAK_LABELS: Record<string, string> = {
  LUNCH_OUT: 'Salida a descanso registrada',
  LUNCH_IN: 'Entrada de descanso registrada',
};

function markLabel(result: { logType: string; breakIsRest?: boolean }): string {
  return (result.breakIsRest ? REST_BREAK_LABELS[result.logType] : undefined) ?? LOG_TYPE_LABELS[result.logType];
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' });
}

// Todo configurable en un solo lugar, igual que en el kiosco movil.
const MAX_IDENTIFIER_LENGTH = 20;
const PIN_ERROR_VISIBLE_MS = 8000; // el error queda mas tiempo, para que se alcance a leer
const PIN_SUCCESS_VISIBLE_MS = 5000; // el registro exitoso se cierra solo rapido para no hacer esperar a la fila
const LOCATION_TIMEOUT_MS = 12000; // tope de espera por una posicion nueva
const LOCATION_CACHE_MS = 2 * 60_000; // el kiosco es una terminal fija: la ultima posicion sirve un rato
const LOCATION_REFRESH_MS = 90_000; // cada cuanto se refresca la posicion en segundo plano

// Teclado en pantalla del kiosco: botones grandes y siempre visibles.
const KEYPAD_ROWS = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
  ['ABC', '0', 'DEL'],
];

type Coords = { latitude: number; longitude: number };

type MarkResult =
  | { tone: 'success'; fullName: string; label: string; time: string }
  | { tone: 'error'; message: string };

const TONE_STYLE = {
  success: { color: '#047857', soft: '#d1fae5', symbol: '✓', title: 'Registro exitoso', button: 'Listo' },
  error: { color: '#b91c1c', soft: '#fee2e2', symbol: '!', title: 'No se pudo registrar', button: 'Entendido' },
} as const;

/**
 * Ventana grande al centro de la pantalla para el resultado de un registro
 * (exitoso o fallido): imposible no verla desde lejos. Verde con el nombre y
 * la hora cuando salio bien; roja con el motivo cuando no. Igual que la de la
 * app Staff (apps/mobile/src/screens/KioskScreen.tsx).
 */
function ResultModal({ result, onClose, buttonRef }: { result: MarkResult; onClose: () => void; buttonRef: React.RefObject<HTMLButtonElement> }) {
  const tone = TONE_STYLE[result.tone];
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-6" onClick={onClose}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="kiosk-alert-title"
        className="flex w-full max-w-[440px] flex-col items-center gap-2.5 rounded-[20px] bg-white px-6 py-7"
        style={{ borderTop: `10px solid ${tone.color}` }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex h-24 w-24 items-center justify-center rounded-full text-[56px] font-extrabold leading-none" style={{ backgroundColor: tone.soft, color: tone.color }}>
          {tone.symbol}
        </div>
        <h2 id="kiosk-alert-title" className="text-center text-[26px] font-extrabold" style={{ color: tone.color }}>
          {tone.title}
        </h2>
        {result.tone === 'success' ? (
          <>
            <p className="mt-1 text-center text-2xl font-extrabold text-slate-900">{result.fullName}</p>
            <p className="text-center text-[19px] font-semibold text-slate-700">{result.label}</p>
            <p className="text-center text-[40px] font-extrabold tracking-wide text-slate-900">{result.time}</p>
          </>
        ) : (
          <p className="text-center text-xl leading-7 text-slate-800">{result.message}</p>
        )}
        <button
          ref={buttonRef}
          type="button"
          onClick={onClose}
          className="mt-2.5 w-full rounded-xl py-4 text-lg font-extrabold text-white"
          style={{ backgroundColor: tone.color }}
        >
          {tone.button}
        </button>
      </div>
    </div>
  );
}

let cachedCoords: { coords: Coords; at: number } | null = null;

/**
 * Ubicacion del kiosco. Pedir una posicion nueva puede tardar varios
 * segundos (o no llegar nunca bajo techo), y eso dejaba el boton "Registrar"
 * cargando sin responder. Por eso: se reutiliza la ultima posicion un par de
 * minutos, la espera tiene tope, y si no llega una nueva el navegador puede
 * entregar la ultima conocida (maximumAge). Igual que el kiosco movil.
 */
function getCurrentCoords(): Promise<Coords> {
  if (cachedCoords && Date.now() - cachedCoords.at < LOCATION_CACHE_MS) return Promise.resolve(cachedCoords.coords);
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Este navegador no soporta geolocalizacion.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const coords = { latitude: position.coords.latitude, longitude: position.coords.longitude };
        cachedCoords = { coords, at: Date.now() };
        resolve(coords);
      },
      (error) =>
        reject(
          new Error(
            error.code === error.PERMISSION_DENIED
              ? 'Se necesita permiso de ubicacion para identificar la sede de este kiosco.'
              : 'No se pudo obtener la ubicacion. Verifica que el GPS este encendido e intenta de nuevo.',
          ),
        ),
      { enableHighAccuracy: true, timeout: LOCATION_TIMEOUT_MS, maximumAge: 10 * 60_000 },
    );
  });
}

/**
 * Kiosco web, igual que el kiosco movil (apps/mobile/src/screens/KioskScreen.tsx):
 * la persona ve su propia camara en un recuadro cuadrado (para confirmar que
 * la foto de evidencia va a salir bien), digita UN SOLO VALOR (cedula, codigo
 * de empleado o PIN) en el teclado de la pantalla y registra; la foto se toma
 * en ese momento y el servidor la compara con el rostro enrolado de esa
 * persona. Sin login previo.
 */
export default function KioskFacialPage() {
  const { videoRef, ready: cameraReady, error: cameraError, capturePhoto } = useCameraStream();

  // Todo debe caber en una sola pantalla, sin scroll, en cualquier
  // dispositivo: el tamano de la camara y de las teclas se calcula en
  // proporcion a la pantalla real.
  const [screen, setScreen] = useState({ width: 1024, height: 768 });
  useEffect(() => {
    const update = () => setScreen({ width: window.innerWidth, height: window.innerHeight });
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  const isCompact = screen.height < 700;
  const pinCameraSize = Math.round(Math.min(screen.height * (isCompact ? 0.14 : 0.18), screen.width * 0.36, 140));
  const keypadKeyHeight = Math.max(40, Math.min(64, Math.floor((screen.height - 350 - pinCameraSize) / 4) - 8));

  const [pageVisible, setPageVisible] = useState(true);

  // Equivalente web de useIsFocused: si la pestana no esta visible no se refresca la ubicacion.
  useEffect(() => {
    function handleVisibility() {
      setPageVisible(!document.hidden);
    }
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  // ---- Un solo campo: cedula, codigo de empleado, O PIN, cualquiera de los
  // tres identifica. ----
  const [identifier, setIdentifier] = useState('');
  const [pinSuccess, setPinSuccess] = useState<MarkResult | null>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinLoading, setPinLoading] = useState(false);
  // Por defecto se digita con los numeros de la propia pantalla (cedula y
  // PIN). "ABC" abre el teclado del equipo, solo para codigos con letras.
  const [lettersKeyboard, setLettersKeyboard] = useState(false);
  const pinSubmittingRef = useRef(false);
  const pinResultTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alertButtonRef = useRef<HTMLButtonElement>(null);

  // Mientras el kiosco esta en esta pantalla, la ubicacion se va refrescando
  // sola: asi al tocar "Registrar" ya esta lista y la marca sale al instante.
  useEffect(() => {
    if (!pageVisible) return;
    const refresh = () => {
      cachedCoords = null;
      getCurrentCoords().catch(() => undefined); // si falla, el error se muestra al registrar
    };
    getCurrentCoords().catch(() => undefined);
    const interval = setInterval(refresh, LOCATION_REFRESH_MS);
    return () => clearInterval(interval);
  }, [pageVisible]);

  useEffect(() => {
    return () => {
      if (pinResultTimeoutRef.current) clearTimeout(pinResultTimeoutRef.current);
    };
  }, []);

  // La ventana de resultado toma el foco: Enter/Espacio la cierra y el Enter de
  // la persona siguiente no vuelve a registrar sin querer.
  useEffect(() => {
    if (pinError !== null || pinSuccess !== null) alertButtonRef.current?.focus();
  }, [pinError, pinSuccess]);

  function dismissPinError() {
    setPinError(null);
  }

  function dismissPinSuccess() {
    setPinSuccess(null);
  }

  function pressKey(key: string) {
    if (pinLoading) return;
    if (key === 'ABC') return setLettersKeyboard(true);
    if (key === 'DEL') return setIdentifier((current) => current.slice(0, -1));
    setIdentifier((current) => (current.length >= MAX_IDENTIFIER_LENGTH ? current : current + key));
  }

  async function submitPin() {
    const value = identifier.trim();
    // Candado real contra el doble toque (el boton deshabilitado tarda un render en aplicar).
    if (!value || pinSubmittingRef.current) return;
    pinSubmittingRef.current = true;
    if (pinResultTimeoutRef.current) clearTimeout(pinResultTimeoutRef.current);
    setPinLoading(true);
    setPinError(null);
    setPinSuccess(null);
    let succeeded = false;
    try {
      // Para registrar debe verse el rostro: el servidor lo busca en la foto y
      // lo compara con el rostro enrolado de quien digito su cedula/codigo.
      if (!cameraReady) {
        throw new Error('Se necesita la camara para registrar. Permite el uso de la camara en el navegador.');
      }
      // La ubicacion (ya lista en segundo plano) y la foto se piden a la vez.
      const [coords, photo] = await Promise.all([getCurrentCoords(), Promise.resolve(capturePhoto(0.4))]);
      if (!photo) throw new Error('No se pudo tomar la foto. Mira a la camara e intenta de nuevo.');
      const result = await kioskClock({ ...coords, identifier: value, imageBase64: photo });
      setPinSuccess({ tone: 'success', fullName: result.fullName, label: markLabel(result), time: formatTime(result.loggedAt) });
      succeeded = true;
      setIdentifier('');
    } catch (err) {
      setPinError((err as Error).message || 'No se pudo registrar. Intenta de nuevo.');
    } finally {
      setPinLoading(false);
      pinSubmittingRef.current = false;
      // El resultado no se queda pegado para la siguiente persona.
      pinResultTimeoutRef.current = setTimeout(() => {
        setPinSuccess(null);
        setPinError(null);
      }, succeeded ? PIN_SUCCESS_VISIBLE_MS : PIN_ERROR_VISIBLE_MS);
    }
  }

  // Teclado fisico (por si el kiosco es un computador): numeros, Borrar y Enter
  // funcionan igual que los botones de la pantalla.
  const submitPinRef = useRef(submitPin);
  submitPinRef.current = submitPin;
  useEffect(() => {
    if (lettersKeyboard) return;
    function onKeyDown(e: KeyboardEvent) {
      if (pinError !== null || pinSuccess !== null || e.ctrlKey || e.metaKey || e.altKey) return;
      if (/^[0-9]$/.test(e.key)) pressKey(e.key);
      else if (e.key === 'Backspace') pressKey('DEL');
      else if (e.key === 'Enter') submitPinRef.current();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lettersKeyboard, pinError, pinSuccess, pinLoading]);

  // ---- Render ----

  return (
    <main className="relative flex h-screen flex-col bg-white text-slate-900">
      <Link
        href="/login"
        className="absolute right-4 top-3 z-10 rounded-full bg-slate-100 px-3.5 py-1.5 text-xs font-semibold text-slate-600 hover:text-slate-900"
      >
        Iniciar sesion
      </Link>

      <div className="mx-auto flex min-h-0 w-full flex-1 flex-col items-center justify-evenly px-5 py-2.5">
        <div className="flex flex-col items-center gap-0.5">
          <h1 className="text-lg font-bold">Cerberus</h1>
          <p className="px-2 text-center text-[11px] text-slate-600">Mira a la camara y digita tu cedula, tu codigo o tu PIN</p>
        </div>

        <div className="overflow-hidden rounded-2xl bg-black" style={{ width: pinCameraSize, height: pinCameraSize }}>
          {cameraError ? (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-3 text-center text-xs text-slate-300">
              {cameraError}
            </div>
          ) : (
            <video ref={videoRef} muted playsInline className="h-full w-full -scale-x-100 object-cover" />
          )}
        </div>

        <div className="flex w-full max-w-[380px] flex-col gap-1.5">
          <div className="mb-0.5 flex items-center justify-between">
            <label htmlFor="kiosk-identifier" className="text-[11px] font-semibold text-slate-500">
              Cedula, codigo de empleado o PIN
            </label>
            {lettersKeyboard && (
              <button
                type="button"
                onClick={() => setLettersKeyboard(false)}
                aria-label="Volver a los numeros"
                className="rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-bold text-slate-700"
              >
                123
              </button>
            )}
          </div>

          {lettersKeyboard ? (
            // Solo para codigos con letras ("ADM001"): teclado del equipo.
            <input
              id="kiosk-identifier"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value.toUpperCase().slice(0, MAX_IDENTIFIER_LENGTH))}
              onKeyDown={(e) => e.key === 'Enter' && submitPin()}
              placeholder="Escribe tu codigo"
              autoFocus
              autoCapitalize="characters"
              autoComplete="off"
              autoCorrect="off"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-[15px] text-slate-900 placeholder:text-slate-400 focus:border-slate-500 focus:outline-none"
            />
          ) : (
            <>
              <div
                id="kiosk-identifier"
                role="textbox"
                aria-readonly="true"
                aria-label={identifier ? `Digitado: ${identifier}` : 'Nada digitado aun'}
                className="flex min-h-[46px] w-full items-center justify-center rounded-lg border border-slate-400 bg-white px-3 py-2"
              >
                {identifier ? (
                  <span className="truncate text-2xl font-bold tracking-[2px] text-slate-900">{identifier}</span>
                ) : (
                  <span className="text-sm text-slate-400">Digita con los numeros de abajo</span>
                )}
              </div>
              <div className="mt-0.5 flex w-full flex-col gap-2">
                {KEYPAD_ROWS.map((row) => (
                  <div key={row.join('')} className="flex gap-2">
                    {row.map((key) => {
                      const isAction = key === 'ABC' || key === 'DEL';
                      return (
                        <button
                          key={key}
                          type="button"
                          style={{ height: keypadKeyHeight }}
                          onClick={() => pressKey(key)}
                          onContextMenu={(e) => {
                            if (key !== 'DEL') return;
                            e.preventDefault();
                            setIdentifier('');
                          }}
                          aria-label={key === 'DEL' ? 'Borrar' : key === 'ABC' ? 'Usar teclado de letras' : key}
                          className={`flex flex-1 select-none items-center justify-center rounded-[10px] border transition-colors active:bg-slate-200 ${
                            isAction
                              ? 'border-slate-200 bg-slate-200 text-sm font-bold text-slate-700'
                              : 'border-slate-300 bg-white text-2xl font-bold text-slate-900'
                          }`}
                        >
                          {key === 'DEL' ? 'Borrar' : key}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="flex w-full flex-col items-center gap-1">
          <button
            type="button"
            onClick={submitPin}
            disabled={pinLoading || !identifier.trim()}
            className="rounded-lg bg-slate-900 px-7 py-2.5 text-base font-bold text-white disabled:opacity-50"
          >
            {pinLoading ? 'Registrando...' : 'Registrar'}
          </button>
        </div>
      </div>

      {/* El resultado del registro (exitoso o fallido) sale como una ventana
          grande al centro de la pantalla: imposible no verla. Se cierra con el
          boton o sola a los pocos segundos, para que no le quede abierta a la
          siguiente persona. */}
      {pinError !== null ? (
        <ResultModal result={{ tone: 'error', message: pinError }} onClose={dismissPinError} buttonRef={alertButtonRef} />
      ) : (
        pinSuccess && <ResultModal result={pinSuccess} onClose={dismissPinSuccess} buttonRef={alertButtonRef} />
      )}
    </main>
  );
}
