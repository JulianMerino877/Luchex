import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { OrdenesService } from '../ordenes/ordenes.service';
import { VentasService } from '../ventas/ventas.service';
import { TallerDataService } from './taller-data.service';
import { OrdenTrabajo, totalOrden, totalProductos, Venta } from './taller.models';

describe('TallerDataService: relación orden-venta (ventas en Firestore)', () => {
  let ordenesFirestore: {
    ordenes: ReturnType<typeof signal<OrdenTrabajo[]>>;
    cargando: ReturnType<typeof signal<boolean>>;
    error: ReturnType<typeof signal<string>>;
    guardar: jasmine.Spy;
    actualizar: jasmine.Spy;
  };
  // Firestore de ventas simulado: "guardar" actualiza la lista como lo haría onSnapshot.
  let ventasFirestore: {
    ventas: ReturnType<typeof signal<Venta[]>>;
    cargando: ReturnType<typeof signal<boolean>>;
    error: ReturnType<typeof signal<string>>;
    guardar: jasmine.Spy;
  };
  const orden: OrdenTrabajo = {
    id: 'orden-1',
    folio: 'OT-2026-001',
    cliente: 'Ana',
    moto: 'Honda CB190',
    estado: 'listo',
    observaciones: '',
    servicios: [
      { id: 's1', nombre: 'Cambio de aceite', precio: 30 },
      { id: 's2', nombre: 'Limpieza de carburador', precio: 40 },
    ],
    manoObra: 15,
    fecha: '2026-09-20T12:00:00Z',
  };

  beforeEach(() => {
    const ordenes = signal<OrdenTrabajo[]>([orden]);
    ordenesFirestore = {
      ordenes,
      cargando: signal(false),
      error: signal(''),
      guardar: jasmine.createSpy('guardar'),
      actualizar: jasmine.createSpy('actualizar').and.callFake(async (actualizada: OrdenTrabajo) => {
        ordenes.update(lista => lista.map(item => item.id === actualizada.id ? actualizada : item));
      }),
    };
    const ventas = signal<Venta[]>([]);
    ventasFirestore = {
      ventas,
      cargando: signal(false),
      error: signal(''),
      guardar: jasmine.createSpy('guardar').and.callFake(async (venta: Venta, nueva: boolean) => {
        ventas.update(lista => nueva ? [venta, ...lista] : lista.map(item => item.id === venta.id ? venta : item));
      }),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: OrdenesService, useValue: ordenesFirestore },
        { provide: VentasService, useValue: ventasFirestore },
      ],
    });
  });

  it('relaciona por ordenId sin copiar servicios ni repuestos y la guarda en Firestore', async () => {
    const servicio = TestBed.inject(TallerDataService);
    const venta = await servicio.crearVentaDesdeOrden(orden.id);

    expect(venta.ordenId).toBe(orden.id);
    expect(venta).not.toEqual(jasmine.objectContaining({ servicios: jasmine.anything() }));
    expect(ventasFirestore.guardar).toHaveBeenCalledOnceWith(venta, true);
    expect((await servicio.crearVentaDesdeOrden(orden.id)).id).toBe(venta.id);
    expect(servicio.ventas().length).toBe(1);
  });

  it('las ediciones quedan en borrador hasta guardar', async () => {
    const servicio = TestBed.inject(TallerDataService);
    const venta = await servicio.crearVentaDirecta('Luis');
    ventasFirestore.guardar.calls.reset();

    servicio.agregarProducto(venta.id, { nombre: 'Casco', cantidad: 1, precioUnitario: 120 });
    expect(servicio.ventas()[0].productos.length).toBe(1);
    expect(servicio.tieneCambios(venta.id)).toBeTrue();
    expect(ventasFirestore.guardar).not.toHaveBeenCalled();

    await servicio.guardarVenta(venta.id);
    expect(ventasFirestore.guardar).toHaveBeenCalledTimes(1);
    expect(ventasFirestore.ventas()[0].productos[0].nombre).toBe('Casco');
    expect(servicio.tieneCambios(venta.id)).toBeFalse();
  });

  it('suma productos adicionales y al pagar actualiza la orden', async () => {
    const servicio = TestBed.inject(TallerDataService);
    const venta = await servicio.crearVentaDesdeOrden(orden.id);
    servicio.agregarProducto(venta.id, { nombre: 'Casco', cantidad: 1, precioUnitario: 120 });

    const actualizada = servicio.ventas()[0];
    expect(totalOrden(orden)).toBe(85);
    expect(totalProductos(actualizada)).toBe(120);
    expect(servicio.totalVenta(actualizada)).toBe(205);

    await servicio.registrarPago(venta.id, 'yape');
    expect(servicio.ventas()[0].estado).toBe('pagada');
    expect(servicio.ventas()[0].metodoPago).toBe('yape');
    expect(servicio.ventas()[0].pagadaEn).not.toBeNull();
    expect(servicio.ventas()[0].productos.length).toBe(1);
    expect(servicio.ordenes()[0].estado).toBe('pagado');

    await servicio.reabrirVenta(venta.id);
    expect(servicio.ventas()[0].estado).toBe('pendiente');
    expect(servicio.ventas()[0].metodoPago).toBeNull();
    expect(servicio.ordenes()[0].estado).toBe('listo');
    expect(ordenesFirestore.actualizar).toHaveBeenCalledTimes(2);
  });

  it('permite una venta sin orden', async () => {
    const servicio = TestBed.inject(TallerDataService);
    const venta = await servicio.crearVentaDirecta('Luis');

    expect(venta.ordenId).toBeNull();
    expect(venta.cliente).toBe('Luis');
  });

  it('si Firestore falla al crear, no deja la venta en la lista', async () => {
    ventasFirestore.guardar.and.rejectWith(new Error('Sin conexión'));
    const servicio = TestBed.inject(TallerDataService);

    await expectAsync(servicio.crearVentaDirecta('Luis')).toBeRejectedWithError('Sin conexión');
    expect(servicio.ventas().length).toBe(0);
  });
});
