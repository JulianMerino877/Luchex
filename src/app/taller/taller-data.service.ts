import { inject, Injectable, OnDestroy, signal } from '@angular/core';
import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth, onAuthStateChanged } from 'firebase/auth';
import {
  collection, doc, DocumentData, getFirestore, onSnapshot, runTransaction, serverTimestamp, Timestamp, Transaction,
} from 'firebase/firestore';
import { environment } from '../../enviroments/environment';
import { OrdenesService } from '../ordenes/ordenes.service';
import {
  DetalleCobro, MetodoPago, OrdenCobrada, OrdenTrabajo, ProductoVenta, Venta, VentaLocal, totalOrden, totalProductos,
} from './taller.models';

const VENTAS_LOCALES = 'luchex-ventas';
const METODOS: MetodoPago[] = ['efectivo', 'yape', 'transferencia'];

@Injectable({ providedIn: 'root' })
export class TallerDataService implements OnDestroy {
  private readonly ordenesFirestore = inject(OrdenesService);
  private readonly app = getApps().length ? getApp() : initializeApp(environment.firebase);
  private readonly auth = getAuth(this.app);
  private readonly firestore = getFirestore(this.app);
  private readonly coleccionVentas = collection(this.firestore, 'ventas');
  private detenerVentas?: () => void;
  readonly ordenes = this.ordenesFirestore.ordenes;
  readonly cargandoOrdenes = this.ordenesFirestore.cargando;
  readonly errorOrdenes = this.ordenesFirestore.error;
  readonly ventas = signal<Venta[]>([]);
  readonly cargandoVentas = signal(true);
  readonly errorVentas = signal('');
  private readonly detenerAuth = onAuthStateChanged(this.auth, usuario => {
    this.detenerVentas?.();
    this.ventas.set([]);
    this.errorVentas.set('');
    this.cargandoVentas.set(!!usuario);
    if (!usuario) return;

    this.detenerVentas = onSnapshot(this.coleccionVentas, snapshot => {
      this.ventas.set(snapshot.docs.map(documento => this.leerVenta(
        documento.id, documento.data({ serverTimestamps: 'estimate' }),
      )));
      this.cargandoVentas.set(false);
    }, error => {
      this.errorVentas.set(this.mensajeError(error));
      this.cargandoVentas.set(false);
    });
  });

  ngOnDestroy(): void {
    this.detenerVentas?.();
    this.detenerAuth();
  }

  async guardarOrden(orden: OrdenTrabajo, editando: boolean): Promise<void> {
    await this.ordenesFirestore.guardar(orden, editando);
  }

  async actualizarOrden(orden: OrdenTrabajo): Promise<void> {
    await this.ordenesFirestore.actualizar(orden);
  }

  ventaPorOrden(ordenId: string): Venta | undefined {
    return this.ventas().find(venta => venta.ordenId === ordenId);
  }

  async crearVentaDesdeOrden(ordenId: string): Promise<Venta> {
    return this.crearVenta(ordenId, '');
  }

  async crearVentaDirecta(cliente: string, productos: ProductoVenta[]): Promise<Venta> {
    if (!cliente.trim()) throw new Error('Ingresa el nombre del cliente.');
    if (!productos.length) throw new Error('Agrega al menos un repuesto de Inventario.');
    this.validarProductosVenta(productos);
    return this.crearVenta(null, cliente.trim(), productos);
  }

  private async crearVenta(
    ordenId: string | null, cliente: string, productos: ProductoVenta[] = [], local?: VentaLocal,
  ): Promise<Venta> {
    const uid = this.usuario();
    const referencia = ordenId
      ? doc(this.coleccionVentas, `orden-${ordenId}`)
      : local ? doc(this.coleccionVentas, `local-${local.id}`) : doc(this.coleccionVentas);

    return runTransaction(this.firestore, async transaccion => {
      const existente = await transaccion.get(referencia);
      if (existente.exists()) {
        const venta = this.leerVenta(existente.id, existente.data());
        if (local && venta.origenLocalId !== local.id) {
          throw new Error('Esta orden ya tiene otra venta en Firestore. Revisa ambas antes de conciliar el cobro.');
        }
        return venta;
      }

      const ordenRef = ordenId ? doc(this.firestore, 'ordenes', ordenId) : null;
      const datosOrden = ordenRef ? (await transaccion.get(ordenRef)).data() : null;
      if (ordenId && !datosOrden) throw new Error('La orden asociada ya no existe.');
      const estado = local?.estado ?? 'pendiente';
      if (datosOrden && estado === 'pagada' && datosOrden['estado'] !== 'pagado') {
        throw new Error('El pago local no coincide con el estado actual de la orden.');
      }
      if (datosOrden && estado === 'pendiente' && (local
        ? datosOrden['estado'] === 'pagado'
        : datosOrden['estado'] !== 'listo')) {
        throw new Error(local ? 'La orden ya está pagada.' : 'La orden debe estar en estado Listo.');
      }
      const orden = datosOrden ? this.detalleOrden(datosOrden) : null;
      const venta: Venta = {
        id: referencia.id,
        folio: `V-${referencia.id}`,
        ordenId,
        cliente: orden?.cliente ?? cliente,
        moto: orden?.moto ?? local?.moto ?? '',
        productos,
        estado,
        metodoPago: local?.metodoPago ?? null,
        fecha: local?.fecha ?? new Date().toISOString(),
        pagadaEn: local?.pagadaEn ?? null,
        revision: 0,
        cobro: null,
        ...(local ? { origenLocalId: local.id, folioAnterior: local.folio } : {}),
      };
      if (estado === 'pagada') venta.cobro = this.detalleCobro(venta, orden);
      const { id, ...datos } = venta;
      transaccion.set(referencia, {
        ...datos,
        fecha: local ? Timestamp.fromDate(new Date(venta.fecha)) : serverTimestamp(),
        pagadaEn: venta.pagadaEn ? Timestamp.fromDate(new Date(venta.pagadaEn)) : null,
        creado: serverTimestamp(),
        creadoPor: uid,
      });
      return venta;
    });
  }

  async guardarVenta(venta: Venta, productos: ProductoVenta[], metodoPago: MetodoPago): Promise<void> {
    await this.actualizarVenta(venta, productos, metodoPago, 'guardar');
  }

  async registrarPago(
    venta: Venta, productos: ProductoVenta[], metodoPago: MetodoPago, totalMostrado: number,
  ): Promise<void> {
    await this.actualizarVenta(venta, productos, metodoPago, 'pagar', totalMostrado);
  }

  async reabrirVenta(venta: Venta): Promise<void> {
    await this.actualizarVenta(venta, [], null, 'reabrir');
  }

  private async actualizarVenta(
    base: Venta, productos: ProductoVenta[], metodoPago: MetodoPago | null,
    accion: 'guardar' | 'pagar' | 'reabrir', totalMostrado?: number,
  ): Promise<void> {
    const uid = this.usuario();
    const referencia = doc(this.coleccionVentas, base.id);

    await runTransaction(this.firestore, async transaccion => {
      const actual = (await transaccion.get(referencia)).data();
      if (!actual) throw new Error('La venta ya no existe.');
      if (actual['revision'] !== base.revision || actual['estado'] !== (accion === 'reabrir' ? 'pagada' : 'pendiente')) {
        throw new Error('La venta cambió. Cierra y vuelve a abrir el detalle antes de continuar.');
      }
      const ordenId = actual['ordenId'] as string | null;
      const ordenRef = ordenId && accion !== 'guardar' ? doc(this.firestore, 'ordenes', ordenId) : null;
      const datosOrden = ordenRef ? (await transaccion.get(ordenRef)).data() : null;
      if (ordenRef && datosOrden?.['estado'] !== (accion === 'pagar' ? 'listo' : 'pagado')) {
        throw new Error(accion === 'pagar' ? 'La orden asociada debe estar en estado Listo.' : 'La orden asociada ya no está pagada.');
      }

      let cobro: DetalleCobro | null = null;
      const orden = datosOrden ? this.detalleOrden(datosOrden) : null;
      if (accion === 'pagar') {
        if (!metodoPago || !METODOS.includes(metodoPago)) throw new Error('Selecciona una forma de pago válida.');
        this.validarProductosVenta(productos);
        cobro = this.detalleCobro({ productos }, orden);
        if (cobro.totalCentimos !== Math.round(Number(totalMostrado) * 100)) {
          throw new Error('El importe de la orden cambió. Revisa el nuevo total antes de cobrar.');
        }
      }

      const lineas = accion === 'reabrir' ? actual['productos'] as ProductoVenta[] : productos;
      const productosActualizados = accion === 'guardar'
        ? lineas
        : await this.actualizarStock(transaccion, lineas, accion === 'pagar', uid);

      if (ordenRef) {
        transaccion.update(ordenRef, {
          estado: accion === 'pagar' ? 'pagado' : 'listo',
          actualizado: serverTimestamp(),
          actualizadoPor: uid,
        });
      }
      transaccion.update(referencia, {
        ...(orden ? { cliente: orden.cliente, moto: orden.moto } : {}),
        productos: productosActualizados,
        estado: accion === 'pagar' ? 'pagada' : 'pendiente',
        metodoPago,
        pagadaEn: cobro ? serverTimestamp() : null,
        cobro,
        revision: base.revision + 1,
        actualizado: serverTimestamp(),
        actualizadoPor: uid,
      });
    });
  }

  private async actualizarStock(
    transaccion: Transaction, productos: ProductoVenta[], cobrar: boolean, uid: string,
  ): Promise<ProductoVenta[]> {
    const porRepuesto = new Map<string, ProductoVenta[]>();
    for (const producto of productos) {
      const id = producto.productoId;
      if (!id || (!cobrar && !producto.stockDescontado)) continue;
      const lineas = porRepuesto.get(id);
      if (lineas) lineas.push(producto);
      else porRepuesto.set(id, [producto]);
    }

    const existencias = await Promise.all([...porRepuesto].map(async ([id, lineas]) => {
      const referencia = doc(this.firestore, 'productos', id);
      const datos = (await transaccion.get(referencia)).data();
      const producto = lineas[0];
      const etiqueta = producto.nombre || producto.codigo || 'Repuesto';
      const cantidad = lineas.reduce((total, linea) => total + linea.cantidad, 0);
      const creado = datos?.['creado'];
      const total = datos?.['total'];
      if (!(creado instanceof Timestamp) || !Number.isSafeInteger(total) || total < 0) {
        throw new Error(`${etiqueta}: el repuesto ya no está disponible con ese código en Inventario.`);
      }
      if (!cobrar && lineas.some(linea => linea.stockDescontado?.segundos !== creado.seconds
        || linea.stockDescontado?.nanosegundos !== creado.nanoseconds)) {
        throw new Error(`${etiqueta}: el registro original de Inventario cambió y no se puede devolver ese stock.`);
      }
      const nuevoTotal = total + (cobrar ? -cantidad : cantidad);
      if (nuevoTotal < 0) {
        throw new Error(`${etiqueta}: se solicitaron ${cantidad} unidades y solo quedan ${total}.`);
      }
      if (!Number.isSafeInteger(nuevoTotal) || nuevoTotal > 999999) {
        throw new Error(`${etiqueta}: el ajuste supera el límite de existencias de Inventario.`);
      }
      return { referencia, nuevoTotal, origen: { segundos: creado.seconds, nanosegundos: creado.nanoseconds } };
    }));

    const origenes = new Map(existencias.map(({ referencia, origen }) => [referencia.id, origen]));
    for (const { referencia, nuevoTotal } of existencias) {
      transaccion.update(referencia, { total: nuevoTotal, actualizado: serverTimestamp(), actualizadoPor: uid });
    }
    return productos.map(({ stockDescontado, ...producto }) => {
      const origen = producto.productoId ? origenes.get(producto.productoId) : undefined;
      return cobrar && origen ? { ...producto, stockDescontado: origen } : producto;
    });
  }

  leerVentasLocales(): VentaLocal[] {
    if (typeof localStorage === 'undefined') return [];
    const contenido = localStorage.getItem(VENTAS_LOCALES);
    if (!contenido) return [];
    const datos: unknown = JSON.parse(contenido);
    if (!Array.isArray(datos)) throw new Error('El historial local no tiene un formato válido.');
    return datos;
  }

  async importarVentaLocal(venta: VentaLocal): Promise<void> {
    if (typeof venta?.id !== 'string' || !/^[\w-]+$/.test(venta.id)
      || (venta.ordenId !== null && (typeof venta.ordenId !== 'string' || !/^[\w-]+$/.test(venta.ordenId)))
      || !Array.isArray(venta.productos) || !Number.isFinite(Date.parse(venta.fecha))
      || !['pendiente', 'pagada'].includes(venta.estado)
      || (venta.estado === 'pagada' && !Number.isFinite(Date.parse(venta.pagadaEn ?? '')))) {
      throw new Error('Los datos de la venta local están incompletos.');
    }
    await this.crearVenta(venta.ordenId, venta.cliente, venta.productos, venta);
  }

  private validarProductosVenta(productos: ProductoVenta[]): void {
    if (productos.length > 100) throw new Error('Una venta admite hasta 100 productos.');
    if (productos.some(producto => !producto.nombre.trim() || !Number.isInteger(producto.cantidad)
      || producto.cantidad <= 0 || !Number.isFinite(producto.precioUnitario) || producto.precioUnitario < 0)) {
      throw new Error('Revisa el nombre, la cantidad y el precio de cada producto.');
    }
  }

  mensajeError(error: unknown): string {
    const codigo = typeof error === 'object' && error !== null && 'code' in error ? error.code : '';
    if (codigo === 'permission-denied') return 'No tienes permiso para acceder a las ventas. Revisa las reglas de Firestore.';
    if (codigo === 'unavailable' || codigo === 'deadline-exceeded') {
      return 'No se pudo conectar con Firestore. Revisa tu conexión e inténtalo nuevamente.';
    }
    return error instanceof Error ? error.message : 'No se pudo completar la operación con la venta.';
  }

  private usuario(): string {
    const uid = this.auth.currentUser?.uid;
    if (!uid) throw new Error('Inicia sesión para gestionar ventas.');
    return uid;
  }

  private leerVenta(id: string, datos: DocumentData): Venta {
    const fecha = datos['fecha'] as Timestamp;
    const pagadaEn = datos['pagadaEn'] as Timestamp | null;
    return { ...datos, id, fecha: fecha.toDate().toISOString(), pagadaEn: pagadaEn?.toDate().toISOString() ?? null } as Venta;
  }

  private detalleOrden(datos: DocumentData): OrdenCobrada {
    return {
      folio: datos['folio'],
      cliente: datos['cliente'],
      moto: datos['moto'],
      servicios: datos['servicios'],
      manoObra: datos['manoObra'],
    };
  }

  private detalleCobro(venta: Pick<Venta, 'productos'>, orden: OrdenCobrada | null): DetalleCobro {
    const totalCentimos = Math.round(((orden ? totalOrden(orden) : 0) + totalProductos(venta)) * 100);
    if (!Number.isSafeInteger(totalCentimos) || totalCentimos <= 0) {
      throw new Error('El total del cobro debe ser un importe válido mayor que cero.');
    }
    return { totalCentimos, orden };
  }
}
