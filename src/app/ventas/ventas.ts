import { CurrencyPipe, DatePipe, NgTemplateOutlet } from '@angular/common';
import { Component, computed, ElementRef, inject, OnDestroy, signal, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { filtrarProductos, Producto, ProductosService } from '../inventario/productos.service';
import { TallerDataService } from '../taller/taller-data.service';
import { MetodoPago, OrdenCobrada, ProductoVenta, Venta, totalOrden, totalProductos } from '../taller/taller.models';

@Component({
  selector: 'app-ventas',
  imports: [CurrencyPipe, DatePipe, FormsModule, NgTemplateOutlet],
  templateUrl: './ventas.html',
  styleUrl: './ventas.css',
})
export class Ventas implements OnDestroy {
  @ViewChild('dialogoNuevaVenta', { static: true }) private dialogoNuevaVenta!: ElementRef<HTMLDialogElement>;
  private readonly data = inject(TallerDataService);
  private readonly inventario = inject(ProductosService);
  private readonly route = inject(ActivatedRoute);

  protected readonly ventas = computed(() => [...this.data.ventas()].sort((a, b) => Date.parse(b.fecha) - Date.parse(a.fecha)));
  protected readonly busqueda = signal('');
  protected readonly ventasFiltradas = computed(() => {
    const termino = this.busqueda().trim().toLocaleLowerCase('es');
    if (!termino) return this.ventas();
    return this.ventas().filter(venta => [
      venta.folio, venta.folioAnterior ?? '', this.clienteDe(venta), this.conceptoDe(venta), this.nombreMetodo(venta),
    ].some(valor => valor.toLocaleLowerCase('es').includes(termino)));
  });
  protected readonly seleccionadaId = signal(this.route.snapshot.queryParamMap.get('venta') ?? '');
  protected readonly ventaSeleccionada = computed(() =>
    this.data.ventas().find(venta => venta.id === this.seleccionadaId()
      || venta.origenLocalId === this.seleccionadaId()) ?? null);
  protected readonly ordenSeleccionada = computed(() => {
    const venta = this.ventaSeleccionada();
    return venta ? this.ordenDe(venta) : null;
  });
  protected readonly cargandoVentas = this.data.cargandoVentas;
  protected readonly errorVentas = this.data.errorVentas;
  protected readonly procesando = signal(false);
  private readonly borrador = signal<{ venta: Venta; productos: ProductoVenta[]; metodo: MetodoPago } | null>(null);
  protected readonly productosDetalle = computed(() => {
    const venta = this.ventaSeleccionada();
    const borrador = this.borrador();
    return venta?.estado === 'pendiente' && borrador?.venta.id === venta.id
      ? borrador.productos : venta?.productos ?? [];
  });
  protected readonly mostrandoInventario = signal(false);
  protected readonly creandoVenta = signal(false);
  protected readonly clienteNuevo = signal('');
  protected readonly productosNueva = signal<ProductoVenta[]>([]);
  protected readonly totalNueva = computed(() => totalProductos({ productos: this.productosNueva() }));
  protected readonly productosEditables = computed(() =>
    this.creandoVenta() ? this.productosNueva() : this.productosDetalle());
  protected readonly busquedaInventario = signal('');
  protected readonly cargandoInventario = this.inventario.cargando;
  protected readonly errorInventario = this.inventario.error;
  protected readonly coincidenciasInventario = computed(() => {
    const busqueda = this.busquedaInventario().trim();
    const productos = this.inventario.productos();
    return busqueda ? filtrarProductos(productos, busqueda) : productos.slice(0, 5);
  });
  protected readonly inventarioPorId = computed(() =>
    new Map(this.inventario.productos().map(producto => [producto.id, producto])));
  protected readonly cantidadesPorRepuesto = computed(() => {
    const cantidades = new Map<string, number>();
    for (const linea of this.productosEditables()) {
      if (linea.productoId && Number.isFinite(linea.cantidad)) {
        cantidades.set(linea.productoId, (cantidades.get(linea.productoId) ?? 0) + Math.max(0, linea.cantidad));
      }
    }
    return cantidades;
  });
  protected readonly metodoPago = computed(() => {
    const venta = this.ventaSeleccionada();
    const borrador = this.borrador();
    const metodo = venta && borrador?.venta.id === venta.id ? borrador.metodo : venta?.metodoPago;
    return metodo && metodo !== 'tarjeta' ? metodo : 'efectivo';
  });
  protected readonly totalDetalle = computed(() => {
    const venta = this.ventaSeleccionada();
    return venta ? this.totalVenta({ ...venta, productos: this.productosDetalle() }) : 0;
  });
  protected readonly mostrarServicios = signal(false);
  protected readonly aviso = signal('');        // Mensaje verde flotante sobre la tabla (3 s)
  protected readonly errorAccion = signal('');  // Error en rojo arriba de la tabla
  private temporizadorAviso?: ReturnType<typeof setTimeout>;

  // ---------------------------------------------------------------------------------
  // Paginación (igual que en Mecánicos): 5 ventas por página con flechas ‹ ›
  // ---------------------------------------------------------------------------------
  protected readonly porPagina = 5;
  protected readonly pagina = signal(1);
  protected readonly totalPaginas = computed(() => Math.max(1, Math.ceil(this.ventasFiltradas().length / this.porPagina)));
  /** Evita quedar en una página que ya no existe (por ejemplo, después de buscar). */
  protected readonly paginaActual = computed(() => Math.min(this.pagina(), this.totalPaginas()));
  /** Las ventas de la página actual. */
  protected readonly ventasPagina = computed(() => {
    const inicio = (this.paginaActual() - 1) * this.porPagina;
    return this.ventasFiltradas().slice(inicio, inicio + this.porPagina);
  });
  /** Números para el texto "Mostrando 1–5 de 12 ventas". */
  protected readonly primerResultado = computed(() =>
    this.ventasFiltradas().length ? (this.paginaActual() - 1) * this.porPagina + 1 : 0);
  protected readonly ultimoResultado = computed(() =>
    Math.min(this.paginaActual() * this.porPagina, this.ventasFiltradas().length));
  /** Ventas que todavía no se cobran (para la etiqueta del título). */
  protected readonly pendientes = computed(() => this.data.ventas().filter(venta => venta.estado === 'pendiente').length);

  ngOnDestroy(): void {
    clearTimeout(this.temporizadorAviso);
  }

  /** Cambia la búsqueda y vuelve a la página 1. */
  protected buscar(texto: string): void {
    this.busqueda.set(texto);
    this.pagina.set(1);
  }

  /** Aviso verde flotante sobre la tabla: se oculta solo a los 3 segundos (igual que Mecánicos). */
  private mostrarAviso(mensaje: string): void {
    clearTimeout(this.temporizadorAviso);
    this.errorAccion.set('');
    this.aviso.set(mensaje);
    this.temporizadorAviso = setTimeout(() => this.aviso.set(''), 3000);
  }

  /** Error en el recuadro rojo de arriba (se queda hasta que el usuario lo cierre). */
  private mostrarError(mensaje: string): void {
    clearTimeout(this.temporizadorAviso);
    this.aviso.set('');
    this.errorAccion.set(mensaje);
  }
  protected readonly fechaActual = new Intl.DateTimeFormat('es-PE', {
    weekday: 'long', day: 'numeric', month: 'short', year: 'numeric',
  }).format(new Date());
  protected readonly recaudadoHoy = computed(() => this.ventasPagadasEnPeriodo('dia')
    .reduce((total, venta) => total + this.totalVenta(venta), 0));
  protected readonly recaudadoMes = computed(() => this.ventasPagadasEnPeriodo('mes')
    .reduce((total, venta) => total + this.totalVenta(venta), 0));
  protected readonly cantidadMes = computed(() => {
    const hoy = new Date();
    return this.data.ventas().filter(venta => {
      const fecha = new Date(venta.fecha);
      return fecha.getMonth() === hoy.getMonth() && fecha.getFullYear() === hoy.getFullYear();
    }).length;
  });

  protected seleccionar(venta: Venta): void {
    this.cerrarNuevaVenta();
    this.seleccionadaId.set(venta.id);
    this.mostrarServicios.set(false);
    this.borrador.set(null);
    this.mostrandoInventario.set(false);
    this.errorAccion.set('');
  }

  protected cerrarDetalle(): void {
    if (this.procesando()) return;
    this.seleccionadaId.set('');
    this.borrador.set(null);
    this.mostrandoInventario.set(false);
    this.errorAccion.set('');
  }

  protected abrirNuevaVenta(): void {
    if (this.procesando() || this.creandoVenta()) return;
    this.cerrarDetalle();
    this.busquedaInventario.set('');
    this.creandoVenta.set(true);
    this.dialogoNuevaVenta.nativeElement.showModal();
    this.dialogoNuevaVenta.nativeElement.querySelector<HTMLInputElement>('input[name="cliente"]')?.focus();
  }

  protected cancelarNuevaVenta(evento?: Event): void {
    evento?.preventDefault();
    if (this.procesando()) return;
    this.cerrarNuevaVenta();
    this.errorAccion.set('');
  }

  private cerrarNuevaVenta(): void {
    const dialogo = this.dialogoNuevaVenta.nativeElement;
    if (dialogo.open) dialogo.close();
    this.creandoVenta.set(false);
    this.clienteNuevo.set('');
    this.productosNueva.set([]);
  }

  protected async crearVentaDirecta(): Promise<void> {
    const cliente = this.clienteNuevo().trim();
    if (!cliente) {
      this.mostrarError('Ingresa el nombre del cliente para crear la venta.');
      return;
    }
    await this.ejecutar(async () => {
      const venta = await this.data.crearVentaDirecta(cliente, this.productosNueva());
      this.seleccionar(venta);
      this.mostrarAviso('Venta creada. Revisa el total y registra el cobro.');
    });
  }

  protected abrirInventario(): void {
    this.busquedaInventario.set('');
    this.mostrandoInventario.set(true);
  }

  protected agregarRepuesto(repuesto: Producto): void {
    const precioUnitario = repuesto.precioUnitario;
    if (precioUnitario === null || (this.cantidadesPorRepuesto().get(repuesto.id) ?? 0) >= repuesto.total) return;
    this.editarProductos(productos => {
      const existente = productos.find(producto => producto.productoId === repuesto.id);
      return existente
        ? productos.map(producto => producto.id === existente.id
          ? { ...producto, cantidad: Math.max(0, producto.cantidad) + 1 } : producto)
        : [...productos, {
          id: crypto.randomUUID(), productoId: repuesto.id, codigo: repuesto.codigo,
          nombre: repuesto.nombre || repuesto.codigo, cantidad: 1, precioUnitario,
        }];
    });
    this.mostrandoInventario.set(false);
  }

  protected actualizarProducto(
    productoId: string,
    campo: 'nombre' | 'cantidad' | 'precioUnitario',
    valor: string | number,
  ): void {
    this.editarProductos(productos => productos.map(producto => producto.id === productoId
      ? { ...producto, [campo]: campo === 'nombre' ? String(valor) : Number(valor) } : producto));
  }

  protected quitarProducto(productoId: string): void {
    this.editarProductos(productos => productos.filter(producto => producto.id !== productoId));
  }

  private editarProductos(cambiar: (productos: ProductoVenta[]) => ProductoVenta[]): void {
    if (this.procesando()) return;
    if (this.creandoVenta()) this.productosNueva.update(cambiar);
    else this.editarBorrador(borrador => ({ ...borrador, productos: cambiar(borrador.productos) }));
  }

  protected cambiarMetodo(metodo: MetodoPago): void {
    this.editarBorrador(borrador => ({ ...borrador, metodo }));
  }

  private editarBorrador(cambiar: (borrador: NonNullable<ReturnType<typeof this.borrador>>) =>
    NonNullable<ReturnType<typeof this.borrador>>): void {
    const venta = this.ventaSeleccionada();
    if (!venta || venta.estado !== 'pendiente' || this.procesando()) return;
    this.borrador.set(cambiar(this.borrador() ?? { venta, productos: venta.productos, metodo: this.metodoPago() }));
  }

  protected async guardarCambios(): Promise<void> {
    const venta = this.borrador()?.venta ?? this.ventaSeleccionada();
    if (!venta || venta.estado !== 'pendiente') return;
    await this.ejecutar(async () => {
      await this.data.guardarVenta(venta, this.productosDetalle(), this.metodoPago());
      this.mostrarAviso('Cambios de la venta guardados correctamente.');
      this.seleccionadaId.set('');
      this.borrador.set(null);
    });
  }

  protected async marcarComoPagado(): Promise<void> {
    const venta = this.borrador()?.venta ?? this.ventaSeleccionada();
    if (!venta || venta.estado === 'pagada' || this.totalDetalle() <= 0) return;
    await this.ejecutar(async () => {
      await this.data.registrarPago(venta, this.productosDetalle(), this.metodoPago(), this.totalDetalle());
      this.mostrarAviso(venta.ordenId
        ? 'Venta marcada como pagada. La orden asociada cambió automáticamente a Pagado.'
        : 'Venta marcada como pagada correctamente.');
      this.seleccionadaId.set('');
      this.borrador.set(null);
    });
  }

  protected async modificarVenta(): Promise<void> {
    const venta = this.ventaSeleccionada();
    if (!venta || venta.estado !== 'pagada') return;
    await this.ejecutar(async () => {
      await this.data.reabrirVenta(venta);
      this.borrador.set(null);
      this.mostrarAviso('La venta está habilitada nuevamente para modificarla.');
    });
  }

  private async ejecutar(accion: () => Promise<void>): Promise<void> {
    if (this.procesando()) return;
    this.procesando.set(true);
    this.errorAccion.set('');
    try {
      await accion();
    } catch (error) {
      this.mostrarError(this.data.mensajeError(error));
    } finally {
      this.procesando.set(false);
    }
  }

  protected ordenDe(venta: Venta): OrdenCobrada | null {
    if (venta.cobro) return venta.cobro.orden;
    return venta.ordenId ? this.data.ordenes().find(orden => orden.id === venta.ordenId) ?? null : null;
  }

  protected clienteDe(venta: Venta): string {
    return this.ordenDe(venta)?.cliente ?? venta.cliente;
  }

  protected conceptoDe(venta: Venta): string {
    const orden = this.ordenDe(venta);
    if (orden) return `Orden de servicio ${this.folioVisible(orden.folio)}`;
    if (venta.productos.length) return venta.productos.map(producto => producto.nombre).join(', ');
    return 'Venta directa';
  }

  protected tipoContenidoDe(venta: Venta): string {
    const tieneServicio = !!venta.ordenId;
    const tieneProducto = venta.productos.length > 0;
    if (tieneServicio && tieneProducto) return 'Servicio, producto';
    return tieneServicio ? 'Servicio' : 'Producto';
  }

  protected nombreMetodo(venta: Venta): string {
    if (venta.estado !== 'pagada') return 'Pendiente';
    const nombres: Record<NonNullable<Venta['metodoPago']>, string> = {
      efectivo: 'Efectivo', yape: 'Yape', transferencia: 'Transferencia', tarjeta: 'Tarjeta',
    };
    return venta.metodoPago ? nombres[venta.metodoPago] : 'Pendiente';
  }

  protected totalVenta(venta: Venta): number {
    if (venta.cobro) return venta.cobro.totalCentimos / 100;
    const orden = this.ordenDe(venta);
    return (orden ? totalOrden(orden) : 0) + totalProductos(venta);
  }

  protected subtotalOrden(orden: OrdenCobrada): number {
    return totalOrden(orden);
  }

  protected subtotalProducto(cantidad: number, precio: number): number {
    return cantidad * precio;
  }

  protected folioVisible(folio: string): string {
    const numero = folio.match(/(\d+)$/)?.[1];
    return numero ? `N.º ${Number(numero).toString().padStart(3, '0')}` : folio;
  }

  private ventasPagadasEnPeriodo(periodo: 'dia' | 'mes'): Venta[] {
    const hoy = new Date();
    return this.data.ventas().filter(venta => {
      if (venta.estado !== 'pagada' || !venta.pagadaEn) return false;
      const fecha = new Date(venta.pagadaEn);
      const mismoMes = fecha.getMonth() === hoy.getMonth() && fecha.getFullYear() === hoy.getFullYear();
      return mismoMes && (periodo === 'mes' || fecha.getDate() === hoy.getDate());
    });
  }
}
