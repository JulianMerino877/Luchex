export type EstadoOrden = 'pendiente' | 'proceso' | 'listo' | 'pagado';
export type EstadoVenta = 'pendiente' | 'pagada';
export type MetodoPago = 'efectivo' | 'yape' | 'transferencia';

export interface ServicioOrden {
  id: string;
  nombre: string;
  precio: number;
}

export interface OrdenTrabajo {
  id: string;
  folio: string;
  cliente: string;
  telefono?: string;
  moto: string;
  estado: EstadoOrden;
  observaciones: string;
  servicios: ServicioOrden[];
  manoObra: number;
  fecha: string;
}

export interface ProductoVenta {
  id: string;
  productoId?: string;
  codigo?: string;
  stockDescontado?: { segundos: number; nanosegundos: number };
  nombre: string;
  cantidad: number;
  precioUnitario: number;
}

export interface Venta {
  id: string;
  folio: string;
  ordenId: string | null;
  cliente: string;
  moto: string;
  productos: ProductoVenta[];
  estado: EstadoVenta;
  metodoPago: MetodoPago | 'tarjeta' | null;
  fecha: string;
  pagadaEn: string | null;
  revision: number;
  cobro: DetalleCobro | null;
  origenLocalId?: string;
  folioAnterior?: string;
}

export type OrdenCobrada = Pick<OrdenTrabajo, 'folio' | 'cliente' | 'moto' | 'servicios' | 'manoObra'>;
export type VentaLocal = Omit<Venta, 'revision' | 'cobro' | 'origenLocalId' | 'folioAnterior'>;

export interface DetalleCobro {
  totalCentimos: number;
  orden: OrdenCobrada | null;
}

export function totalServicios(orden: Pick<OrdenTrabajo, 'servicios'>): number {
  return orden.servicios.reduce((total, servicio) => total + numeroPositivo(servicio.precio), 0);
}

export function totalOrden(orden: Pick<OrdenTrabajo, 'servicios' | 'manoObra'>): number {
  return totalServicios(orden) + numeroPositivo(orden.manoObra);
}

export function totalProductos(venta: Pick<Venta, 'productos'>): number {
  return venta.productos.reduce((total, producto) =>
    total + numeroPositivo(producto.cantidad) * numeroPositivo(producto.precioUnitario), 0);
}

function numeroPositivo(valor: number): number {
  return Number.isFinite(valor) && valor > 0 ? valor : 0;
}
