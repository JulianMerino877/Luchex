// =====================================================================================
// Pantalla de Caja
// -------------------------------------------------------------------------------------
// 1. Abrir la caja del día con un monto inicial.
// 2. Ver los movimientos: ventas cobradas (automático) + otros ingresos − salidas.
// 3. Registrar salidas (compras, pagos…) y otros ingresos.
// 4. Contar billetes y monedas, comparar con lo esperado y cerrar la caja.
// 5. Consultar el historial de cierres de días anteriores.
// Los datos los maneja CajaService (caja.service.ts) y las ventas TallerDataService.
// =====================================================================================
import { CurrencyPipe, DatePipe } from '@angular/common';
import { Component, computed, ElementRef, inject, OnDestroy, signal, ViewChild } from '@angular/core';
import { AbstractControl, FormBuilder, ReactiveFormsModule, ValidationErrors, Validators } from '@angular/forms';
import { TallerDataService } from '../taller/taller-data.service';
import { MetodoPago, totalOrden, totalProductos } from '../taller/taller.models';
import {
  Caja as CajaDia, CajaService, CATEGORIAS_INGRESO, CATEGORIAS_SALIDA, CierreCaja, DENOMINACIONES, estadoDiferencia,
  fechaLocal, IngresoVenta, MovimientoCaja, redondear, resumirCaja, totalContado,
} from './caja.service';

/** Una fila de la tabla de movimientos del día. */
interface FilaMovimiento {
  id: string;
  hora: string;
  tipo: 'apertura' | 'venta' | 'ingreso' | 'salida';
  concepto: string;
  detalle: string;
  metodo: MetodoPago;
  monto: number;
  movimiento?: MovimientoCaja;   // Solo los manuales se pueden quitar
}

type Dialogo = 'apertura' | 'ingreso' | 'salida' | 'cierre' | 'detalle' | null;

/** Convierte AAAA-MM-DD en DD/MM/AAAA. */
export function formatearFecha(fecha: string): string {
  const [anio, mes, dia] = fecha.split('-');
  return dia && mes && anio ? `${dia}/${mes}/${anio}` : fecha;
}

/** Validador: monto con máximo 2 decimales. */
function dosDecimales(control: AbstractControl): ValidationErrors | null {
  const monto = Number(control.value);
  return Number.isFinite(monto) && Math.abs(monto * 100 - Math.round(monto * 100)) >= 1e-6 ? { decimales: true } : null;
}

@Component({
  selector: 'app-caja',
  imports: [CurrencyPipe, DatePipe, ReactiveFormsModule],
  templateUrl: './caja.html',
  styleUrl: './caja.css',
})
export class Caja implements OnDestroy {
  @ViewChild('dialogo', { static: true }) private dialogo!: ElementRef<HTMLDialogElement>;
  protected readonly servicio = inject(CajaService);
  private readonly data = inject(TallerDataService);

  protected readonly denominaciones = DENOMINACIONES;
  protected readonly formatearFecha = formatearFecha;
  protected readonly nombresMetodo: Record<MetodoPago, string> = { efectivo: 'Efectivo', yape: 'Yape', transferencia: 'Transferencia' };
  protected readonly fechaHoy = fechaLocal();

  // -----------------------------------------------------------------------------------
  // ¿Qué caja se muestra?
  // -----------------------------------------------------------------------------------
  /** La caja abierta más reciente (normalmente la de hoy). */
  protected readonly cajaAbierta = computed(() => this.servicio.cajas().find(caja => caja.estado === 'abierta') ?? null);
  protected readonly cajaHoy = computed(() => this.servicio.cajas().find(caja => caja.fecha === this.fechaHoy) ?? null);
  /** Caja que se trabaja en pantalla: la abierta o, si no hay, la de hoy ya cerrada. */
  protected readonly cajaActual = computed(() => this.cajaAbierta() ?? this.cajaHoy());
  /** true si quedó abierta la caja de un día anterior (hay que cerrarla primero). */
  protected readonly cajaAtrasada = computed(() => {
    const abierta = this.cajaAbierta();
    return !!abierta && abierta.fecha < this.fechaHoy;
  });

  // -----------------------------------------------------------------------------------
  // Ingresos por ventas y resumen del día
  // -----------------------------------------------------------------------------------
  /** Ventas cobradas en la fecha de la caja actual. */
  protected readonly ventasDelDia = computed(() => {
    const caja = this.cajaActual();
    return caja ? this.ingresosVentas(caja.fecha) : [];
  });
  /** Totales del día: ventas, otros ingresos, salidas y efectivo esperado. */
  protected readonly resumen = computed(() => {
    const caja = this.cajaActual();
    return caja ? resumirCaja(caja, this.ventasDelDia()) : null;
  });

  // -----------------------------------------------------------------------------------
  // Tabla de movimientos del día (apertura + ventas + manuales), 5 por página
  // -----------------------------------------------------------------------------------
  protected readonly filas = computed<FilaMovimiento[]>(() => {
    const caja = this.cajaActual();
    if (!caja) return [];
    const apertura: FilaMovimiento = {
      id: 'apertura', hora: caja.abiertaEn ?? `${caja.fecha}T00:00:00`, tipo: 'apertura',
      concepto: 'Apertura de caja', detalle: 'Efectivo inicial', metodo: 'efectivo', monto: caja.montoApertura,
    };
    const ventas = this.ventasDelDia().map<FilaMovimiento>(venta => ({
      id: venta.id, hora: venta.hora, tipo: 'venta', concepto: 'Venta', detalle: venta.descripcion, metodo: venta.metodo, monto: venta.monto,
    }));
    const manuales = caja.movimientos.map<FilaMovimiento>(movimiento => ({
      id: movimiento.id, hora: movimiento.hora, tipo: movimiento.tipo, concepto: movimiento.categoria,
      detalle: movimiento.descripcion, metodo: movimiento.metodo, monto: movimiento.monto, movimiento,
    }));
    return [apertura, ...ventas, ...manuales].sort((a, b) => b.hora.localeCompare(a.hora));
  });
  protected readonly porPagina = 5;
  protected readonly pagina = signal(1);
  protected readonly totalPaginas = computed(() => Math.max(1, Math.ceil(this.filas().length / this.porPagina)));
  protected readonly paginaActual = computed(() => Math.min(this.pagina(), this.totalPaginas()));
  protected readonly filasPagina = computed(() => {
    const inicio = (this.paginaActual() - 1) * this.porPagina;
    return this.filas().slice(inicio, inicio + this.porPagina);
  });
  protected readonly primerResultado = computed(() => this.filas().length ? (this.paginaActual() - 1) * this.porPagina + 1 : 0);
  protected readonly ultimoResultado = computed(() => Math.min(this.paginaActual() * this.porPagina, this.filas().length));

  // -----------------------------------------------------------------------------------
  // Historial de cierres (días anteriores), 5 por página
  // -----------------------------------------------------------------------------------
  protected readonly historial = computed(() => this.servicio.cajas().filter(caja => caja.estado === 'cerrada' && caja.cierre));
  protected readonly paginaHistorial = signal(1);
  protected readonly totalPaginasHistorial = computed(() => Math.max(1, Math.ceil(this.historial().length / this.porPagina)));
  protected readonly paginaHistorialActual = computed(() => Math.min(this.paginaHistorial(), this.totalPaginasHistorial()));
  protected readonly historialPagina = computed(() => {
    const inicio = (this.paginaHistorialActual() - 1) * this.porPagina;
    return this.historial().slice(inicio, inicio + this.porPagina);
  });

  // -----------------------------------------------------------------------------------
  // Estado de la pantalla
  // -----------------------------------------------------------------------------------
  protected readonly dialogoAbierto = signal<Dialogo>(null);
  /** Qué formulario mostrar: ingreso y salida usan el mismo ("movimiento"). */
  protected readonly vistaDialogo = computed(() => {
    const dialogo = this.dialogoAbierto();
    return dialogo === 'ingreso' || dialogo === 'salida' ? 'movimiento' : dialogo;
  });
  protected readonly cajaDetalle = signal<CajaDia | null>(null);   // Caja del historial que se está viendo
  protected readonly guardando = signal(false);
  protected readonly quitando = signal('');                     // ID del movimiento que se está quitando
  protected readonly error = signal('');                        // Error dentro del formulario
  protected readonly errorAccion = signal('');                  // Error en rojo arriba
  protected readonly aviso = signal('');                        // Aviso verde flotante (3 s)
  private temporizadorAviso?: ReturnType<typeof setTimeout>;

  // -----------------------------------------------------------------------------------
  // Formularios
  // -----------------------------------------------------------------------------------
  private readonly fb = new FormBuilder().nonNullable;
  /** Apertura: efectivo con el que empieza el día. */
  protected readonly formApertura = this.fb.group({
    monto: [0, [Validators.required, Validators.min(0), Validators.max(999999.99), dosDecimales]],
  });
  /** Otro ingreso o salida. */
  protected readonly formMovimiento = this.fb.group({
    categoria: ['', Validators.required],
    descripcion: ['', [Validators.required, Validators.minLength(3), Validators.maxLength(120), Validators.pattern(/\S/)]],
    monto: [0, [Validators.required, Validators.min(0.01), Validators.max(999999.99), dosDecimales]],
    metodo: ['efectivo' as MetodoPago, Validators.required],
  });
  /** Conteo final: cantidad de cada billete y moneda. */
  protected readonly conteo = signal<Record<string, number>>({});
  protected readonly observacion = signal('');
  protected readonly contado = computed(() => totalContado(this.conteo()));
  protected readonly diferencia = computed(() => redondear(this.contado() - (this.resumen()?.efectivoEsperado ?? 0)));
  protected readonly estadoConteo = computed(() => estadoDiferencia(this.diferencia()));

  protected readonly categorias = computed(() =>
    this.dialogoAbierto() === 'ingreso' ? CATEGORIAS_INGRESO : CATEGORIAS_SALIDA);

  ngOnDestroy(): void {
    clearTimeout(this.temporizadorAviso);
  }

  // -----------------------------------------------------------------------------------
  // Abrir / cerrar ventanas
  // -----------------------------------------------------------------------------------

  protected abrirApertura(): void {
    this.formApertura.reset({ monto: 0 });
    this.mostrarDialogo('apertura');
  }

  protected abrirMovimiento(tipo: 'ingreso' | 'salida'): void {
    this.formMovimiento.reset({ categoria: '', descripcion: '', monto: 0, metodo: 'efectivo' });
    this.mostrarDialogo(tipo);
  }

  protected abrirCierre(): void {
    this.conteo.set({});
    this.observacion.set('');
    this.mostrarDialogo('cierre');
  }

  protected verDetalle(caja: CajaDia): void {
    this.cajaDetalle.set(caja);
    this.mostrarDialogo('detalle');
  }

  protected cerrarDialogo(evento?: Event): void {
    evento?.preventDefault();
    if (this.guardando()) return;
    this.dialogo.nativeElement.close();
    this.dialogoAbierto.set(null);
  }

  private mostrarDialogo(tipo: Exclude<Dialogo, null>): void {
    this.error.set('');
    this.dialogoAbierto.set(tipo);
    this.dialogo.nativeElement.showModal();
  }

  // -----------------------------------------------------------------------------------
  // Acciones
  // -----------------------------------------------------------------------------------

  /** APERTURA de la caja de hoy. */
  protected async guardarApertura(): Promise<void> {
    this.formApertura.markAllAsTouched();
    if (this.formApertura.invalid) return;
    const monto = Number(this.formApertura.getRawValue().monto);
    await this.ejecutar(async () => {
      await this.servicio.abrir(this.fechaHoy, monto);
      this.mostrarAviso(`Caja abierta con S/ ${monto.toFixed(2)}.`);
    });
  }

  /** Registra otro ingreso o una salida. Una salida en efectivo no puede ser mayor a lo que hay. */
  protected async guardarMovimiento(): Promise<void> {
    const tipo = this.dialogoAbierto();
    const caja = this.cajaAbierta();
    if ((tipo !== 'ingreso' && tipo !== 'salida') || !caja) return;
    this.formMovimiento.markAllAsTouched();
    if (this.formMovimiento.invalid) return;
    const datos = this.formMovimiento.getRawValue();
    const monto = Number(datos.monto);
    const disponible = this.resumen()?.efectivoEsperado ?? 0;
    if (tipo === 'salida' && datos.metodo === 'efectivo' && monto > disponible) {
      this.error.set(`Solo hay S/ ${disponible.toFixed(2)} en efectivo en la caja.`);
      return;
    }
    await this.ejecutar(async () => {
      await this.servicio.agregarMovimiento(caja.fecha, { tipo, categoria: datos.categoria, descripcion: datos.descripcion, monto, metodo: datos.metodo });
      this.mostrarAviso(`${tipo === 'salida' ? 'Salida' : 'Ingreso'} de S/ ${monto.toFixed(2)} registrado.`);
    });
  }

  /** Quita un ingreso o salida manual (las ventas y la apertura no se quitan aquí). */
  protected async quitarMovimiento(fila: FilaMovimiento): Promise<void> {
    const caja = this.cajaAbierta();
    if (!caja || !fila.movimiento || this.quitando()) return;
    this.quitando.set(fila.id);
    this.errorAccion.set('');
    try {
      await this.servicio.quitarMovimiento(caja.fecha, fila.movimiento);
      this.mostrarAviso(`Movimiento "${fila.detalle}" quitado.`);
    } catch (error) {
      this.errorAccion.set(this.servicio.mensajeError(error));
    } finally {
      this.quitando.set('');
    }
  }

  /** Cambia la cantidad contada de un billete o moneda (solo enteros de 0 a 9999). */
  protected contar(valor: number, texto: string): void {
    const cantidad = Math.min(9999, Math.max(0, Math.floor(Number(texto) || 0)));
    this.conteo.update(conteo => ({ ...conteo, [String(valor)]: cantidad }));
  }

  /** CIERRE: guarda los totales y el conteo. Si no cuadra, pide una observación. */
  protected async guardarCierre(): Promise<void> {
    const caja = this.cajaAbierta();
    const resumen = this.resumen();
    if (!caja || !resumen) return;
    const observacion = this.observacion().trim();
    if (this.estadoConteo() !== 'cuadra' && observacion.length < 5) {
      this.error.set('La caja no cuadra: escribe una observación (mínimo 5 letras) explicando la diferencia.');
      return;
    }
    const denominaciones = Object.fromEntries(Object.entries(this.conteo()).filter(([, cantidad]) => cantidad > 0));
    const cierre: CierreCaja = {
      ventas: resumen.ventas,
      cantidadVentas: resumen.cantidadVentas,
      otrosIngresos: resumen.otrosIngresos,
      salidas: resumen.salidas,
      efectivoEsperado: resumen.efectivoEsperado,
      efectivoContado: this.contado(),
      diferencia: this.diferencia(),
      denominaciones,
      observacion: observacion.slice(0, 300),
    };
    await this.ejecutar(async () => {
      await this.servicio.cerrar(caja.fecha, cierre);
      this.mostrarAviso(`Caja del ${formatearFecha(caja.fecha)} cerrada.`);
    });
  }

  // -----------------------------------------------------------------------------------
  // Ayudantes
  // -----------------------------------------------------------------------------------

  /** Texto y color del resultado del conteo. */
  protected textoDiferencia(diferencia: number): string {
    const estado = estadoDiferencia(diferencia);
    if (estado === 'cuadra') return 'Cuadra';
    return `${estado === 'sobra' ? 'Sobra' : 'Falta'} S/ ${Math.abs(diferencia).toFixed(2)}`;
  }

  /** Etiqueta de un billete o moneda: "S/ 200" o "50 cént.". */
  protected etiquetaDenominacion(valor: number): string {
    return valor < 1 ? `${Math.round(valor * 100)} cént.` : `S/ ${valor}`;
  }

  protected estadoDe(diferencia: number) {
    return estadoDiferencia(diferencia);
  }

  protected cambiarPagina(cambio: number): void {
    this.pagina.set(this.paginaActual() + cambio);
  }

  protected cambiarPaginaHistorial(cambio: number): void {
    this.paginaHistorial.set(this.paginaHistorialActual() + cambio);
  }

  /** Ventas cobradas en una fecha, listas para sumar en la caja. */
  private ingresosVentas(fecha: string): IngresoVenta[] {
    const ordenes = this.data.ordenes();
    return this.data.ventas()
      .filter(venta => venta.estado === 'pagada' && venta.pagadaEn && fechaLocal(venta.pagadaEn) === fecha)
      .map(venta => {
        const orden = ordenes.find(item => item.id === venta.ordenId);
        const cliente = venta.cliente || orden?.cliente || 'Cliente';
        // Monto cobrado: Ventas lo guarda en céntimos al cobrar (cobro.totalCentimos).
        // Si no está (ventas antiguas), se calcula con la orden y los productos.
        const monto = venta.cobro
          ? venta.cobro.totalCentimos / 100
          : redondear((orden ? totalOrden(orden) : 0) + totalProductos(venta));
        return {
          id: venta.id,
          descripcion: `${venta.folio} · ${cliente}`,
          monto,
          // "tarjeta" solo existe en ventas antiguas importadas: no entra al cajón, se suma con transferencias.
          metodo: venta.metodoPago === 'efectivo' || venta.metodoPago === 'yape' ? venta.metodoPago : 'transferencia',
          hora: venta.pagadaEn as string,
        };
      });
  }

  /** Guarda con la ventana bloqueada; si sale bien la cierra, si falla muestra el error dentro. */
  private async ejecutar(accion: () => Promise<void>): Promise<void> {
    if (this.guardando()) return;
    this.guardando.set(true);
    this.error.set('');
    try {
      await accion();
      this.guardando.set(false);
      this.cerrarDialogo();
    } catch (error) {
      this.error.set(this.servicio.mensajeError(error));
    } finally {
      this.guardando.set(false);
    }
  }

  /** Aviso verde flotante sobre la tabla: se oculta solo a los 3 segundos (igual que Mecánicos). */
  private mostrarAviso(mensaje: string): void {
    clearTimeout(this.temporizadorAviso);
    this.errorAccion.set('');
    this.aviso.set(mensaje);
    this.temporizadorAviso = setTimeout(() => this.aviso.set(''), 3000);
  }
}
