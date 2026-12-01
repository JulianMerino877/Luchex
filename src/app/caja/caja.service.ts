// =====================================================================================
// Servicio de Caja (Firestore)
// -------------------------------------------------------------------------------------
// Una caja por día, guardada en "cajas/AAAA-MM-DD". Flujo del día:
//
//   APERTURA  →  MOVIMIENTOS (ventas + otros ingresos − salidas)  →  CONTEO  →  CIERRE
//
// - Los ingresos por VENTAS no se guardan en la caja: se calculan en vivo con las
//   ventas cobradas ese día (así no se duplican). Al cerrar, se guarda una "foto"
//   de todos los totales en "cierre".
// - Solo el EFECTIVO va al cajón. Yape y transferencias se muestran aparte.
// - Una caja cerrada ya no se puede modificar (lo controlan también las reglas).
// =====================================================================================
import { Injectable, OnDestroy, signal } from '@angular/core';
import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth, onAuthStateChanged } from 'firebase/auth';
import {
  arrayRemove, arrayUnion, collection, doc, getFirestore, limit, onSnapshot, orderBy, query, runTransaction,
  serverTimestamp, Timestamp, updateDoc,
} from 'firebase/firestore';
import { environment } from '../../enviroments/environment';
import { MetodoPago, OrdenTrabajo, totalOrden, totalProductos, Venta } from '../taller/taller.models';

// -------------------------------------------------------------------------------------
// Tipos
// -------------------------------------------------------------------------------------

export type TipoMovimiento = 'ingreso' | 'salida';

/** Módulos que registran movimientos en la caja automáticamente. */
export type OrigenMovimiento = 'mecanicos';

/**
 * Ingreso o salida de la caja (las VENTAS no se guardan aquí: se suman aparte, solas).
 * - Manual: lo registra el usuario en Caja (alimentación, servicios, compras…).
 * - Automático: lo registra otro módulo (por ahora, el pago a un mecánico). Tiene "origen".
 */
export interface MovimientoCaja {
  id: string;
  tipo: TipoMovimiento;
  categoria: string;      // Ej. "Compra de repuestos"
  descripcion: string;    // Ej. "Pastillas de freno para la moto de Juan"
  monto: number;          // Siempre positivo; el tipo dice si suma o resta
  metodo: MetodoPago;     // efectivo, yape o transferencia
  hora: string;           // Fecha y hora ISO
  origen?: OrigenMovimiento;  // Solo en los automáticos: de qué módulo viene
  referenciaId?: string;      // Solo en los automáticos: ID del registro (ej. el mecánico)
}

/** Totales separados por forma de pago. */
export interface PorMetodo { efectivo: number; yape: number; transferencia: number; }

/** "Foto" de la caja al momento de cerrarla. */
export interface CierreCaja {
  ventas: PorMetodo;
  cantidadVentas: number;
  otrosIngresos: PorMetodo;
  salidas: PorMetodo;
  efectivoEsperado: number;
  efectivoContado: number;
  diferencia: number;                       // contado − esperado (0 = cuadra)
  denominaciones: Record<string, number>;   // { "200": 1, "50": 3, "0.5": 4, ... }
  observacion: string;
}

export interface Caja {
  id: string;               // = fecha (AAAA-MM-DD)
  fecha: string;            // AAAA-MM-DD
  estado: 'abierta' | 'cerrada';
  montoApertura: number;    // Efectivo con el que empieza el día (sencillo)
  movimientos: MovimientoCaja[];
  abiertaEn: string | null;
  cierre: CierreCaja | null;
  cerradaEn: string | null;
}

/** Una venta cobrada, reducida a lo que necesita la caja. */
export interface IngresoVenta { id: string; descripcion: string; monto: number; metodo: MetodoPago; hora: string; }

/** Billetes y monedas del Perú, de mayor a menor, para el conteo final. */
export const DENOMINACIONES = [200, 100, 50, 20, 10, 5, 2, 1, 0.5, 0.2, 0.1] as const;

/**
 * Categorías de salidas MANUALES: solo lo que no viene de otro módulo.
 * "Pago a mecánico" no está aquí porque se registra solo desde Mecánicos.
 */
export const CATEGORIAS_SALIDA = [
  'Compra de repuestos', 'Servicios (luz, agua, internet)', 'Alimentación', 'Otros gastos',
];
/** Categoría de la salida automática que registra Mecánicos al pagar un sueldo. */
export const CATEGORIA_PAGO_MECANICO = 'Pago a mecánico';
export const CATEGORIAS_INGRESO = ['Aporte de efectivo', 'Cobro adicional', 'Otros ingresos'];

const METODOS: MetodoPago[] = ['efectivo', 'yape', 'transferencia'];

// -------------------------------------------------------------------------------------
// Cálculos (funciones puras, fáciles de probar)
// -------------------------------------------------------------------------------------

/** Redondea a céntimos para evitar errores como 0.1 + 0.2 = 0.30000000000000004. */
export function redondear(monto: number): number {
  return Math.round(monto * 100) / 100;
}

/** Fecha local AAAA-MM-DD de una fecha ISO (o de hoy si no se pasa nada). */
export function fechaLocal(iso?: string): string {
  const fecha = iso ? new Date(iso) : new Date();
  return [fecha.getFullYear(), fecha.getMonth() + 1, fecha.getDate()]
    .map((parte, i) => String(parte).padStart(i ? 2 : 4, '0')).join('-');
}

/** Suma montos separándolos por forma de pago. */
export function sumarPorMetodo(items: readonly { monto: number; metodo: MetodoPago }[]): PorMetodo {
  const total: PorMetodo = { efectivo: 0, yape: 0, transferencia: 0 };
  for (const item of items) total[item.metodo] = redondear(total[item.metodo] + item.monto);
  return total;
}

/**
 * Resumen de la caja con las ventas del día:
 *   efectivo esperado = apertura + ventas en efectivo + otros ingresos en efectivo − salidas en efectivo
 */
export function resumirCaja(caja: Caja, ventas: readonly IngresoVenta[]) {
  const ventasPorMetodo = sumarPorMetodo(ventas);
  const otrosIngresos = sumarPorMetodo(caja.movimientos.filter(m => m.tipo === 'ingreso'));
  const salidas = sumarPorMetodo(caja.movimientos.filter(m => m.tipo === 'salida'));
  const efectivoEsperado = redondear(
    caja.montoApertura + ventasPorMetodo.efectivo + otrosIngresos.efectivo - salidas.efectivo,
  );
  const totalIngresos = redondear(
    METODOS.reduce((suma, metodo) => suma + ventasPorMetodo[metodo] + otrosIngresos[metodo], 0),
  );
  const totalSalidas = redondear(METODOS.reduce((suma, metodo) => suma + salidas[metodo], 0));
  return { ventas: ventasPorMetodo, cantidadVentas: ventas.length, otrosIngresos, salidas, efectivoEsperado, totalIngresos, totalSalidas };
}

/** Total contado en el cajón: cantidad de cada billete/moneda × su valor. */
export function totalContado(denominaciones: Record<string, number>): number {
  return redondear(DENOMINACIONES.reduce((suma, valor) => suma + valor * (Number(denominaciones[String(valor)]) || 0), 0));
}

/** "Cuadra", "Sobra" o "Falta" según la diferencia. */
export function estadoDiferencia(diferencia: number): 'cuadra' | 'sobra' | 'falta' {
  if (Math.abs(diferencia) < 0.005) return 'cuadra';
  return diferencia > 0 ? 'sobra' : 'falta';
}

/**
 * Arma un movimiento listo para guardar (con ID y hora), validando sus datos.
 * Lo usan Caja (manuales) y Mecánicos (automáticos). No deja campos "undefined",
 * porque Firestore no los acepta.
 */
export function nuevoMovimiento(datos: Omit<MovimientoCaja, 'id' | 'hora'>): MovimientoCaja {
  const descripcion = datos.descripcion.trim().replace(/\s+/g, ' ');
  if (descripcion.length < 3 || descripcion.length > 120) throw new Error('La descripción debe tener entre 3 y 120 caracteres.');
  if (!esMontoValido(datos.monto)) throw new Error('El monto debe ser mayor a 0, con máximo 2 decimales.');
  if (!METODOS.includes(datos.metodo)) throw new Error('Elige una forma de pago válida.');
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    tipo: datos.tipo,
    categoria: datos.categoria,
    descripcion,
    monto: redondear(datos.monto),
    metodo: datos.metodo,
    hora: new Date().toISOString(),
    ...(datos.origen ? { origen: datos.origen } : {}),
    ...(datos.referenciaId ? { referenciaId: datos.referenciaId } : {}),
  };
}

/**
 * Ventas cobradas en una fecha, listas para sumar en la caja.
 * El monto es el que Ventas guardó al cobrar (cobro.totalCentimos); en ventas antiguas sin
 * ese dato se calcula con la orden y los productos. "tarjeta" (solo en ventas antiguas
 * importadas) no entra al cajón, así que se suma con transferencias.
 */
export function ingresosDeVentas(ventas: readonly Venta[], ordenes: readonly OrdenTrabajo[], fecha: string): IngresoVenta[] {
  return ventas
    .filter(venta => venta.estado === 'pagada' && venta.pagadaEn && fechaLocal(venta.pagadaEn) === fecha)
    .map(venta => {
      const orden = ordenes.find(item => item.id === venta.ordenId);
      const monto = venta.cobro
        ? venta.cobro.totalCentimos / 100
        : redondear((orden ? totalOrden(orden) : 0) + totalProductos(venta));
      return {
        id: venta.id,
        descripcion: `${venta.folio} · ${venta.cliente || orden?.cliente || 'Cliente'}`,
        monto,
        metodo: venta.metodoPago === 'efectivo' || venta.metodoPago === 'yape' ? venta.metodoPago : 'transferencia',
        hora: venta.pagadaEn as string,
      };
    });
}

/** Monto válido: mayor o igual al mínimo, hasta 999999.99 y con máximo 2 decimales. */
export function esMontoValido(monto: number, minimo = 0.01): boolean {
  return Number.isFinite(monto) && monto >= minimo && monto <= 999999.99
    && Math.abs(monto * 100 - Math.round(monto * 100)) < 1e-6;
}

// =====================================================================================
// Servicio
// =====================================================================================
@Injectable({ providedIn: 'root' })
export class CajaService implements OnDestroy {
  private readonly app = getApps().length ? getApp() : initializeApp(environment.firebase);
  private readonly auth = getAuth(this.app);
  private readonly firestore = getFirestore(this.app);

  /** Cajas de los últimos días, de la más reciente a la más antigua. */
  readonly cajas = signal<Caja[]>([]);
  readonly cargando = signal(true);
  readonly error = signal('');

  private detenerCajas?: () => void;
  private readonly detenerAuth = onAuthStateChanged(this.auth, usuario => {
    this.detenerCajas?.();
    this.cajas.set([]);
    this.error.set('');
    if (usuario) {
      this.cargar();
    } else {
      this.cargando.set(false);
      this.error.set('Inicia sesión para consultar la caja.');
    }
  });

  /** Escucha las últimas 120 cajas en tiempo real. */
  cargar(): void {
    if (!this.auth.currentUser) return;
    this.detenerCajas?.();
    this.cargando.set(true);
    this.error.set('');
    this.detenerCajas = onSnapshot(
      query(collection(this.firestore, 'cajas'), orderBy('fecha', 'desc'), limit(120)),
      snapshot => {
        this.cajas.set(snapshot.docs.map(documento => this.desdeFirestore(documento.id, documento.data())));
        this.cargando.set(false);
      },
      error => {
        this.error.set(this.mensajeError(error));
        this.cargando.set(false);
      },
    );
  }

  /** APERTURA: crea la caja del día con su monto inicial. Falla si ya existe. */
  async abrir(fecha: string, montoApertura: number): Promise<void> {
    const usuario = this.usuario('abrir la caja');
    if (!esMontoValido(montoApertura, 0)) throw new Error('El monto de apertura debe ser 0 o más, con máximo 2 decimales.');
    const referencia = doc(this.firestore, 'cajas', fecha);
    await this.ejecutar(() => runTransaction(this.firestore, async transaccion => {
      if ((await transaccion.get(referencia)).exists()) throw new Error('La caja de este día ya fue abierta.');
      transaccion.set(referencia, {
        fecha,
        estado: 'abierta',
        montoApertura: redondear(montoApertura),
        movimientos: [],
        abiertaEn: serverTimestamp(),
        abiertaPor: usuario.uid,
      });
    }));
  }

  /** Registra un ingreso o una salida manual. */
  async agregarMovimiento(fecha: string, movimiento: Omit<MovimientoCaja, 'id' | 'hora'>): Promise<MovimientoCaja> {
    const usuario = this.usuario('registrar movimientos');
    const completo = nuevoMovimiento(movimiento);
    // arrayUnion agrega sin pisar lo que otro usuario haya registrado al mismo tiempo.
    await this.ejecutar(() => updateDoc(doc(this.firestore, 'cajas', fecha), {
      movimientos: arrayUnion(completo),
      actualizado: serverTimestamp(),
      actualizadoPor: usuario.uid,
    }));
    return completo;
  }

  /** Quita un movimiento manual (solo mientras la caja está abierta). */
  async quitarMovimiento(fecha: string, movimiento: MovimientoCaja): Promise<void> {
    const usuario = this.usuario('quitar movimientos');
    await this.ejecutar(() => updateDoc(doc(this.firestore, 'cajas', fecha), {
      movimientos: arrayRemove(movimiento),
      actualizado: serverTimestamp(),
      actualizadoPor: usuario.uid,
    }));
  }

  /** CIERRE: guarda la foto de los totales y el conteo. Después ya no se puede modificar. */
  async cerrar(fecha: string, cierre: CierreCaja): Promise<void> {
    const usuario = this.usuario('cerrar la caja');
    await this.ejecutar(() => updateDoc(doc(this.firestore, 'cajas', fecha), {
      estado: 'cerrada',
      cierre,
      cerradaEn: serverTimestamp(),
      cerradaPor: usuario.uid,
      actualizado: serverTimestamp(),
      actualizadoPor: usuario.uid,
    }));
  }

  /** Convierte errores técnicos de Firebase en mensajes entendibles. */
  mensajeError(error: unknown): string {
    const codigo = typeof error === 'object' && error !== null && 'code' in error ? error.code : '';
    if (codigo === 'permission-denied') {
      return 'No tienes permiso para esta operación de caja. Revisa las reglas de la colección cajas o si la caja ya está cerrada.';
    }
    if (codigo === 'not-found') return 'La caja de ese día no existe. Ábrela primero.';
    if (codigo === 'unavailable' || codigo === 'deadline-exceeded') {
      return 'No se pudo conectar con la caja. Revisa tu conexión e inténtalo nuevamente.';
    }
    if (error instanceof Error && !codigo) return error.message;
    return 'No se pudo completar la operación de caja. Inténtalo nuevamente.';
  }

  ngOnDestroy(): void {
    this.detenerCajas?.();
    this.detenerAuth();
  }

  // ---------------------------------------------------------------------------------
  // Ayudantes internos
  // ---------------------------------------------------------------------------------

  private usuario(accion: string) {
    const usuario = this.auth.currentUser;
    if (!usuario) throw new Error(`Inicia sesión para ${accion}.`);
    return usuario;
  }

  /** Ejecuta la operación y traduce el error a un mensaje en español. */
  private async ejecutar<T>(operacion: () => Promise<T>): Promise<T> {
    try {
      return await operacion();
    } catch (error) {
      throw new Error(this.mensajeError(error));
    }
  }

  /** Documento de Firestore → Caja de la app (revisando cada campo). */
  private desdeFirestore(id: string, datos: Record<string, unknown>): Caja {
    const numero = (valor: unknown) => typeof valor === 'number' && Number.isFinite(valor) ? valor : 0;
    const fechaIso = (valor: unknown) => valor instanceof Timestamp ? valor.toDate().toISOString() : null;
    const movimientos = Array.isArray(datos['movimientos'])
      ? datos['movimientos'].flatMap(valor => {
        if (typeof valor !== 'object' || valor === null) return [];
        const m = valor as Record<string, unknown>;
        if (typeof m['id'] !== 'string' || (m['tipo'] !== 'ingreso' && m['tipo'] !== 'salida')) return [];
        return [{
          id: m['id'],
          tipo: m['tipo'],
          categoria: typeof m['categoria'] === 'string' ? m['categoria'] : '',
          descripcion: typeof m['descripcion'] === 'string' ? m['descripcion'] : '',
          monto: numero(m['monto']),
          metodo: METODOS.includes(m['metodo'] as MetodoPago) ? m['metodo'] as MetodoPago : 'efectivo',
          hora: typeof m['hora'] === 'string' ? m['hora'] : new Date(0).toISOString(),
          ...(m['origen'] === 'mecanicos' ? { origen: 'mecanicos' as const } : {}),
          ...(typeof m['referenciaId'] === 'string' ? { referenciaId: m['referenciaId'] } : {}),
        } satisfies MovimientoCaja];
      })
      : [];
    return {
      id,
      fecha: typeof datos['fecha'] === 'string' ? datos['fecha'] : id,
      estado: datos['estado'] === 'cerrada' ? 'cerrada' : 'abierta',
      montoApertura: numero(datos['montoApertura']),
      movimientos,
      abiertaEn: fechaIso(datos['abiertaEn']),
      cierre: typeof datos['cierre'] === 'object' && datos['cierre'] !== null ? datos['cierre'] as CierreCaja : null,
      cerradaEn: fechaIso(datos['cerradaEn']),
    };
  }
}
