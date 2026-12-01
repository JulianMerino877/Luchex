import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DocumentReference, Timestamp, Transaction } from 'firebase/firestore';
import { OrdenesService } from '../ordenes/ordenes.service';
import { TallerDataService } from './taller-data.service';
import { ProductoVenta } from './taller.models';

describe('TallerDataService: ventas locales', () => {
  const clave = 'luchex-ventas';
  let anterior: string | null;

  beforeEach(() => {
    anterior = localStorage.getItem(clave);
    TestBed.configureTestingModule({
      providers: [{
        provide: OrdenesService,
        useValue: { ordenes: signal([]), cargando: signal(false), error: signal('') },
      }],
    });
  });

  afterEach(() => {
    if (anterior === null) localStorage.removeItem(clave);
    else localStorage.setItem(clave, anterior);
  });

  it('conserva el historial y el método de pago original hasta importarlos', () => {
    const historial = [{ id: 'venta-1', folio: 'V-2026-001', metodoPago: 'tarjeta' }];
    const contenido = JSON.stringify(historial);
    localStorage.setItem(clave, contenido);
    const servicio = TestBed.inject(TallerDataService);
    expect(servicio.leerVentasLocales()).toEqual(jasmine.arrayContaining([
      jasmine.objectContaining(historial[0]),
    ]));
    expect(localStorage.getItem(clave)).toBe(contenido);
  });

  it('reporta un historial ilegible y conserva los datos originales', () => {
    localStorage.setItem(clave, 'historial ilegible');
    const servicio = TestBed.inject(TallerDataService);
    expect(() => servicio.leerVentasLocales()).toThrow();
    expect(localStorage.getItem(clave)).toBe('historial ilegible');
  });
});

describe('TallerDataService: stock de ventas', () => {
  const creado = new Timestamp(12345, 678000);
  const origen = { segundos: creado.seconds, nanosegundos: creado.nanoseconds };
  const linea = (id: string, cantidad: number, productoId = 'repuesto-1'): ProductoVenta => ({
    id, productoId, nombre: 'Bujía', cantidad, precioUnitario: 10,
  });

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [{
        provide: OrdenesService,
        useValue: { ordenes: signal([]), cargando: signal(false), error: signal('') },
      }],
    });
  });

  function transaccionConStock(stock: Record<string, number>, fecha = creado) {
    const get = jasmine.createSpy('get').and.callFake(async (referencia: DocumentReference) => ({
      data: () => referencia.id in stock ? { creado: fecha, total: stock[referencia.id] } : undefined,
    }));
    const update = jasmine.createSpy('update');
    return { get, update, transaccion: { get, update } as unknown as Transaction };
  }

  it('suma líneas del mismo repuesto y descuenta su stock una sola vez', async () => {
    const servicio = TestBed.inject(TallerDataService);
    const { get, update, transaccion } = transaccionConStock({ 'repuesto-1': 5 });
    const pagadas = await servicio['actualizarStock'](transaccion, [linea('a', 2), linea('b', 3)], true, 'operador');

    expect(get).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ id: 'repuesto-1' }), jasmine.objectContaining({ total: 0, actualizadoPor: 'operador' }),
    );
    expect(pagadas.map(producto => producto.stockDescontado)).toEqual([origen, origen]);
  });

  it('no prepara ningún descuento si un repuesto se queda sin existencias', async () => {
    const servicio = TestBed.inject(TallerDataService);
    const { update, transaccion } = transaccionConStock({ 'repuesto-1': 2, 'repuesto-2': 0 });
    const productos = [linea('a', 1), linea('b', 1, 'repuesto-2')];

    await expectAsync(servicio['actualizarStock'](transaccion, productos, true, 'operador'))
      .toBeRejectedWithError(/solo quedan 0/);
    expect(update).not.toHaveBeenCalled();
  });

  it('al reabrir solo devuelve el stock que se descontó en el cobro', async () => {
    const servicio = TestBed.inject(TallerDataService);
    const { get, update, transaccion } = transaccionConStock({ 'repuesto-1': 1 });
    const historica = linea('anterior', 1, 'repuesto-antiguo');
    const reabiertas = await servicio['actualizarStock'](
      transaccion, [{ ...linea('a', 2), stockDescontado: origen }, historica], false, 'operador',
    );

    expect(get).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ id: 'repuesto-1' }), jasmine.objectContaining({ total: 3 }),
    );
    expect(reabiertas).toEqual([linea('a', 2), historica]);
  });

  it('no devuelve unidades a un registro distinto que reutiliza el código', async () => {
    const servicio = TestBed.inject(TallerDataService);
    const { update, transaccion } = transaccionConStock({ 'repuesto-1': 0 }, new Timestamp(12346, 0));
    await expectAsync(servicio['actualizarStock'](
      transaccion, [{ ...linea('a', 1), stockDescontado: origen }], false, 'operador',
    )).toBeRejectedWithError(/el registro original de Inventario cambió/);
    expect(update).not.toHaveBeenCalled();
  });
});
