// =====================================================================================
// Servicio de Ventas (Firestore)
// -------------------------------------------------------------------------------------
// Guarda y lee las ventas en la colección "ventas" de Firestore, en tiempo real.
// Así cualquier PC o celular del taller ve las mismas ventas (antes se guardaban
// solo en el navegador). Caja usa estas ventas para sumar los ingresos del día.
//
// Los componentes NO usan este servicio directo: pasan por TallerDataService,
// que une ventas con órdenes de trabajo.
// =====================================================================================
import { Injectable, OnDestroy, signal } from '@angular/core';
import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth, onAuthStateChanged } from 'firebase/auth';
import {
  collection, doc, getFirestore, onSnapshot, orderBy, query, serverTimestamp, setDoc, Timestamp, updateDoc,
} from 'firebase/firestore';
import { environment } from '../../enviroments/environment';
import { EstadoVenta, MetodoPago, ProductoVenta, Venta } from '../taller/taller.models';

const ESTADOS: EstadoVenta[] = ['pendiente', 'pagada'];
const METODOS: MetodoPago[] = ['efectivo', 'yape', 'transferencia'];

@Injectable({ providedIn: 'root' })
export class VentasService implements OnDestroy {
  // Conexión con Firebase (reutiliza la app si otro módulo ya la inició).
  private readonly app = getApps().length ? getApp() : initializeApp(environment.firebase);
  private readonly auth = getAuth(this.app);
  private readonly firestore = getFirestore(this.app);

  // Estado que leen las pantallas (se actualiza solo con cada cambio en Firestore).
  readonly ventas = signal<Venta[]>([]);
  readonly cargando = signal(true);
  readonly error = signal('');

  private detenerVentas?: () => void;

  /** Al iniciar o cerrar sesión, empieza o deja de escuchar las ventas. */
  private readonly detenerAuth = onAuthStateChanged(this.auth, usuario => {
    this.detenerVentas?.();
    this.ventas.set([]);
    this.error.set('');
    if (usuario) {
      this.cargar();
    } else {
      this.cargando.set(false);
      this.error.set('Inicia sesión para consultar las ventas.');
    }
  });

  /** Escucha la colección "ventas" en tiempo real, de la más nueva a la más antigua. */
  cargar(): void {
    if (!this.auth.currentUser) return;
    this.detenerVentas?.();
    this.cargando.set(true);
    this.error.set('');
    this.detenerVentas = onSnapshot(
      query(collection(this.firestore, 'ventas'), orderBy('fecha', 'desc')),
      snapshot => {
        this.ventas.set(snapshot.docs.map(documento => this.desdeFirestore(documento.id, documento.data())));
        this.cargando.set(false);
      },
      error => {
        this.error.set(this.mensajeError(error));
        this.cargando.set(false);
      },
    );
  }

  /** Guarda la venta completa. "nueva" = crearla; si no, se actualiza la existente. */
  async guardar(venta: Venta, nueva: boolean): Promise<void> {
    const usuario = this.auth.currentUser;
    if (!usuario) throw new Error('Inicia sesión para guardar ventas.');
    const referencia = doc(this.firestore, 'ventas', venta.id);
    const datos = this.paraFirestore(venta);
    try {
      if (nueva) {
        await setDoc(referencia, { ...datos, creado: serverTimestamp(), creadoPor: usuario.uid });
      } else {
        await updateDoc(referencia, { ...datos, actualizado: serverTimestamp(), actualizadoPor: usuario.uid });
      }
    } catch (error) {
      throw new Error(this.mensajeError(error));
    }
  }

  /** Convierte errores técnicos de Firebase en mensajes entendibles. */
  mensajeError(error: unknown): string {
    const codigo = typeof error === 'object' && error !== null && 'code' in error ? error.code : '';
    if (codigo === 'permission-denied') {
      return 'No tienes permiso para guardar o consultar ventas. Revisa las reglas de la colección ventas en Firestore.';
    }
    if (codigo === 'unavailable' || codigo === 'deadline-exceeded') {
      return 'No se pudo conectar con las ventas. Revisa tu conexión e inténtalo nuevamente.';
    }
    if (error instanceof Error && !codigo) return error.message;
    return 'No se pudo completar la operación con la venta. Inténtalo nuevamente.';
  }

  ngOnDestroy(): void {
    this.detenerVentas?.();
    this.detenerAuth();
  }

  /** Venta de la app → documento de Firestore (las fechas pasan a Timestamp). */
  private paraFirestore(venta: Venta) {
    const fecha = new Date(venta.fecha);
    if (Number.isNaN(fecha.getTime())) throw new Error('La fecha de la venta no es válida.');
    const pagadaEn = venta.pagadaEn ? new Date(venta.pagadaEn) : null;
    return {
      folio: venta.folio,
      ordenId: venta.ordenId,
      cliente: venta.cliente.trim(),
      moto: venta.moto.trim(),
      // Firestore no acepta "undefined": se arma cada producto solo con campos definidos.
      productos: venta.productos.map(producto => ({
        id: producto.id,
        nombre: producto.nombre.trim(),
        cantidad: producto.cantidad,
        precioUnitario: producto.precioUnitario,
        ...(producto.productoId ? { productoId: producto.productoId } : {}),
      })),
      estado: venta.estado,
      metodoPago: venta.metodoPago,
      fecha: Timestamp.fromDate(fecha),
      pagadaEn: pagadaEn && !Number.isNaN(pagadaEn.getTime()) ? Timestamp.fromDate(pagadaEn) : null,
    };
  }

  /** Documento de Firestore → venta de la app (revisando cada campo por si viene mal). */
  private desdeFirestore(id: string, datos: Record<string, unknown>): Venta {
    const texto = (campo: string) => typeof datos[campo] === 'string' ? datos[campo] as string : '';
    const fecha = (campo: string) => datos[campo] instanceof Timestamp ? (datos[campo] as Timestamp).toDate().toISOString() : null;
    return {
      id,
      folio: texto('folio'),
      ordenId: typeof datos['ordenId'] === 'string' ? datos['ordenId'] : null,
      cliente: texto('cliente'),
      moto: texto('moto'),
      productos: Array.isArray(datos['productos'])
        ? datos['productos'].map(producto => this.productoValido(producto)).filter((p): p is ProductoVenta => !!p)
        : [],
      estado: ESTADOS.includes(datos['estado'] as EstadoVenta) ? datos['estado'] as EstadoVenta : 'pendiente',
      metodoPago: METODOS.includes(datos['metodoPago'] as MetodoPago) ? datos['metodoPago'] as MetodoPago : null,
      fecha: fecha('fecha') ?? new Date(0).toISOString(),
      pagadaEn: fecha('pagadaEn'),
    };
  }

  private productoValido(valor: unknown): ProductoVenta | null {
    if (typeof valor !== 'object' || valor === null) return null;
    const producto = valor as Record<string, unknown>;
    if (typeof producto['id'] !== 'string' || typeof producto['nombre'] !== 'string') return null;
    const numero = (campo: string) => typeof producto[campo] === 'number' && (producto[campo] as number) >= 0 ? producto[campo] as number : 0;
    return {
      id: producto['id'],
      nombre: producto['nombre'],
      cantidad: numero('cantidad'),
      precioUnitario: numero('precioUnitario'),
      ...(typeof producto['productoId'] === 'string' ? { productoId: producto['productoId'] } : {}),
    };
  }
}
