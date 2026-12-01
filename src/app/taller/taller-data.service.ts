// =====================================================================================
// Datos del taller: une Órdenes de trabajo y Ventas
// -------------------------------------------------------------------------------------
// - Órdenes se guardan en Firestore (OrdenesService).
// - Ventas se guardan en Firestore (VentasService).
//
// Mientras el usuario edita los productos de una venta, los cambios quedan en un
// "borrador" en memoria (para no escribir en Firestore con cada tecla). El borrador
// se guarda en la nube al presionar "Guardar", al cerrar la ventana o al cobrar.
// =====================================================================================
import { computed, inject, Injectable, signal } from '@angular/core';
import { OrdenesService } from '../ordenes/ordenes.service';
import { VentasService } from '../ventas/ventas.service';
import { MetodoPago, OrdenTrabajo, ProductoVenta, totalOrden, totalProductos, Venta } from './taller.models';

@Injectable({ providedIn: 'root' })
export class TallerDataService {
  private readonly ordenesFirestore = inject(OrdenesService);
  private readonly ventasFirestore = inject(VentasService);

  // ---------------------------------------------------------------------------------
  // Órdenes
  // ---------------------------------------------------------------------------------
  readonly ordenes = this.ordenesFirestore.ordenes;
  readonly cargandoOrdenes = this.ordenesFirestore.cargando;
  readonly errorOrdenes = this.ordenesFirestore.error;

  async guardarOrden(orden: OrdenTrabajo, editando: boolean): Promise<void> {
    await this.ordenesFirestore.guardar(orden, editando);
  }

  async actualizarOrden(orden: OrdenTrabajo): Promise<void> {
    await this.ordenesFirestore.actualizar(orden);
  }

  // ---------------------------------------------------------------------------------
  // Ventas
  // ---------------------------------------------------------------------------------
  readonly cargandoVentas = this.ventasFirestore.cargando;
  readonly errorVentas = this.ventasFirestore.error;

  /** Ventas con cambios sin guardar todavía, por ID de venta. */
  private readonly borradores = signal<Record<string, Venta>>({});

  /** Lista de ventas que ven las pantallas: lo de Firestore + los borradores encima. */
  readonly ventas = computed(() => {
    const borradores = this.borradores();
    const guardadas = this.ventasFirestore.ventas();
    const ids = new Set(guardadas.map(venta => venta.id));
    // Ventas recién creadas que Firestore aún no devolvió van primero.
    const nuevas = Object.values(borradores).filter(venta => !ids.has(venta.id));
    return [...nuevas, ...guardadas.map(venta => borradores[venta.id] ?? venta)];
  });

  /** true si la venta tiene cambios sin guardar. */
  tieneCambios(ventaId: string): boolean {
    return !!this.borradores()[ventaId];
  }

  ventaPorOrden(ordenId: string): Venta | undefined {
    return this.ventas().find(venta => venta.ordenId === ordenId);
  }

  /** Total a cobrar: servicios y mano de obra de la orden (si tiene) + productos. */
  totalVenta(venta: Venta): number {
    const orden = venta.ordenId ? this.ordenes().find(item => item.id === venta.ordenId) : undefined;
    return (orden ? totalOrden(orden) : 0) + totalProductos(venta);
  }

  /** Crea la venta de una orden "Lista" (si ya existe, devuelve la misma). */
  async crearVentaDesdeOrden(ordenId: string): Promise<Venta> {
    const existente = this.ventaPorOrden(ordenId);
    if (existente) return existente;
    const orden = this.ordenes().find(item => item.id === ordenId);
    if (!orden) throw new Error('La orden ya no existe.');
    if (orden.estado !== 'listo') throw new Error('La orden debe estar en estado Listo antes de enviarla a Ventas.');
    return this.crearVenta(this.nuevaVenta(ordenId, '', ''));
  }

  /** Crea una venta sin orden de trabajo (solo productos). */
  async crearVentaDirecta(cliente: string): Promise<Venta> {
    return this.crearVenta(this.nuevaVenta(null, cliente.trim(), ''));
  }

  // ----- Ediciones (quedan en borrador hasta guardar) -----

  agregarProducto(ventaId: string, producto: Omit<ProductoVenta, 'id'>): void {
    const limpio: ProductoVenta = {
      ...producto,
      id: this.crearId(),
      nombre: producto.nombre.trim(),
      cantidad: this.numeroPositivo(producto.cantidad),
      precioUnitario: this.numeroPositivo(producto.precioUnitario),
    };
    if (!limpio.nombre || !limpio.cantidad) throw new Error('Completa el producto y su cantidad.');
    this.editar(ventaId, venta => ({ ...venta, productos: [...venta.productos, limpio] }));
  }

  agregarProductoVacio(ventaId: string): void {
    this.editar(ventaId, venta => ({
      ...venta,
      productos: [...venta.productos, { id: this.crearId(), nombre: '', cantidad: 1, precioUnitario: 0 }],
    }));
  }

  actualizarProducto(
    ventaId: string,
    productoId: string,
    campo: 'nombre' | 'cantidad' | 'precioUnitario',
    valor: string | number,
  ): void {
    this.editar(ventaId, venta => ({
      ...venta,
      productos: venta.productos.map(producto => producto.id === productoId
        ? { ...producto, [campo]: campo === 'nombre' ? String(valor) : this.numeroPositivo(Number(valor)) }
        : producto),
    }));
  }

  quitarProducto(ventaId: string, productoId: string): void {
    this.editar(ventaId, venta => ({ ...venta, productos: venta.productos.filter(producto => producto.id !== productoId) }));
  }

  actualizarMetodoPago(ventaId: string, metodoPago: MetodoPago | null): void {
    this.editar(ventaId, venta => ({ ...venta, metodoPago }));
  }

  // ----- Guardar en Firestore -----

  /** Guarda en la nube los cambios pendientes de la venta (si no hay cambios, no hace nada). */
  async guardarVenta(ventaId: string): Promise<void> {
    const borrador = this.borradores()[ventaId];
    if (!borrador) return;
    await this.ventasFirestore.guardar(borrador, false);
    this.quitarBorrador(ventaId);
  }

  /** Cobra la venta: queda "pagada" con su forma de pago y hora. Si viene de una orden, la orden pasa a "Pagado". */
  async registrarPago(ventaId: string, metodoPago: MetodoPago = 'efectivo'): Promise<void> {
    const venta = this.ventas().find(item => item.id === ventaId);
    if (!venta) throw new Error('La venta ya no existe.');
    if (venta.estado === 'pagada') return;
    if (venta.productos.some(producto => !producto.nombre.trim() || producto.cantidad <= 0)) {
      throw new Error('Completa el nombre y la cantidad de todos los productos.');
    }
    if (venta.ordenId) {
      const orden = this.ordenes().find(item => item.id === venta.ordenId);
      if (!orden) throw new Error('La orden asociada ya no existe.');
      await this.actualizarOrden({ ...orden, estado: 'pagado' });
    }
    await this.ventasFirestore.guardar({ ...venta, estado: 'pagada', metodoPago, pagadaEn: new Date().toISOString() }, false);
    this.quitarBorrador(ventaId);
  }

  /** Vuelve a dejar la venta pendiente para modificarla. Si viene de una orden, la orden vuelve a "Listo". */
  async reabrirVenta(ventaId: string): Promise<void> {
    const venta = this.ventas().find(item => item.id === ventaId);
    if (!venta || venta.estado === 'pendiente') return;
    if (venta.ordenId) {
      const orden = this.ordenes().find(item => item.id === venta.ordenId);
      if (!orden) throw new Error('La orden asociada ya no existe.');
      await this.actualizarOrden({ ...orden, estado: 'listo' });
    }
    await this.ventasFirestore.guardar({ ...venta, estado: 'pendiente', metodoPago: null, pagadaEn: null }, false);
    this.quitarBorrador(ventaId);
  }

  // ---------------------------------------------------------------------------------
  // Ayudantes internos
  // ---------------------------------------------------------------------------------

  /** Crea la venta en Firestore. Mientras llega la confirmación, se muestra como borrador. */
  private async crearVenta(venta: Venta): Promise<Venta> {
    this.borradores.update(borradores => ({ ...borradores, [venta.id]: venta }));
    try {
      await this.ventasFirestore.guardar(venta, true);
      return venta;
    } finally {
      this.quitarBorrador(venta.id);
    }
  }

  /** Aplica un cambio a la venta y lo deja en borrador (sin escribir en Firestore todavía). */
  private editar(ventaId: string, cambio: (venta: Venta) => Venta): void {
    const actual = this.ventas().find(venta => venta.id === ventaId);
    if (!actual || actual.estado === 'pagada') return;
    this.borradores.update(borradores => ({ ...borradores, [ventaId]: cambio(actual) }));
  }

  private quitarBorrador(ventaId: string): void {
    this.borradores.update(({ [ventaId]: _quitado, ...resto }) => resto);
  }

  private nuevaVenta(ordenId: string | null, cliente: string, moto: string): Venta {
    const siguiente = this.ventas().length + 1;
    return {
      id: this.crearId(),
      folio: `V-${new Date().getFullYear()}-${String(siguiente).padStart(3, '0')}`,
      ordenId,
      cliente,
      moto,
      productos: [],
      estado: 'pendiente',
      metodoPago: null,
      fecha: new Date().toISOString(),
      pagadaEn: null,
    };
  }

  private numeroPositivo(valor: number): number {
    return Number.isFinite(Number(valor)) && Number(valor) > 0 ? Number(valor) : 0;
  }

  private crearId(): string {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  }
}
