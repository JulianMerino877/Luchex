import { signal } from '@angular/core';
import { ComponentFixture, fakeAsync, TestBed, tick } from '@angular/core/testing';
import { TallerDataService } from '../taller/taller-data.service';
import { OrdenTrabajo, Venta } from '../taller/taller.models';
import { Caja } from './caja';
import {
  Caja as CajaDia, CajaService, estadoDiferencia, fechaLocal, resumirCaja, totalContado,
} from './caja.service';

describe('Caja', () => {
  let fixture: ComponentFixture<Caja>;
  let servicio: {
    cajas: ReturnType<typeof signal<CajaDia[]>>;
    cargando: ReturnType<typeof signal<boolean>>;
    error: ReturnType<typeof signal<string>>;
    abrir: jasmine.Spy;
    agregarMovimiento: jasmine.Spy;
    quitarMovimiento: jasmine.Spy;
    cerrar: jasmine.Spy;
    mensajeError: (error: Error) => string;
  };
  let ventas: ReturnType<typeof signal<Venta[]>>;
  const hoy = fechaLocal();
  const ahora = new Date().toISOString();

  /** Caja abierta hoy con S/ 100 y una salida en efectivo de S/ 20. */
  const cajaAbierta = (cambios: Partial<CajaDia> = {}): CajaDia => ({
    id: hoy, fecha: hoy, estado: 'abierta', montoApertura: 100, abiertaEn: ahora, cierre: null, cerradaEn: null,
    movimientos: [{ id: 'm1', tipo: 'salida', categoria: 'Compra de repuestos', descripcion: 'Bujías', monto: 20, metodo: 'efectivo', hora: ahora }],
    ...cambios,
  });
  /** Venta cobrada hoy, con el formato del módulo Ventas (el total cobrado va en céntimos). */
  const venta = (id: string, monto: number, metodo: Venta['metodoPago']): Venta => ({
    id, folio: `V-2026-00${id}`, ordenId: null, cliente: `Cliente ${id}`, moto: '',
    productos: [{ id: 'p', nombre: 'Aceite', cantidad: 1, precioUnitario: monto }],
    estado: 'pagada', metodoPago: metodo, fecha: ahora, pagadaEn: ahora,
    revision: 1, cobro: { totalCentimos: monto * 100, orden: null },
  });

  beforeEach(async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
    servicio = {
      cajas: signal<CajaDia[]>([]), cargando: signal(false), error: signal(''),
      abrir: jasmine.createSpy('abrir').and.resolveTo(),
      agregarMovimiento: jasmine.createSpy('agregarMovimiento').and.resolveTo(),
      quitarMovimiento: jasmine.createSpy('quitarMovimiento').and.resolveTo(),
      cerrar: jasmine.createSpy('cerrar').and.resolveTo(),
      mensajeError: error => error.message,
    };
    ventas = signal<Venta[]>([venta('1', 50, 'efectivo'), venta('2', 30, 'yape')]);
    const datos = { ventas, ordenes: signal<OrdenTrabajo[]>([]) };
    await TestBed.configureTestingModule({
      imports: [Caja],
      providers: [{ provide: CajaService, useValue: servicio }, { provide: TallerDataService, useValue: datos }],
    }).compileComponents();
    fixture = TestBed.createComponent(Caja);
    fixture.detectChanges();
  });

  const elemento = <T extends HTMLElement>(selector: string) => fixture.nativeElement.querySelector(selector) as T;
  const texto = () => fixture.nativeElement.textContent as string;
  const boton = (contenido: string) => [...fixture.nativeElement.querySelectorAll('button')]
    .find((b: HTMLButtonElement) => b.textContent?.includes(contenido)) as HTMLButtonElement;
  const escribir = (selector: string, valor: string) => {
    const input = elemento<HTMLInputElement>(selector);
    input.value = valor;
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('change'));
    fixture.detectChanges();
  };

  it('opens today\'s cash register with an initial amount', fakeAsync(() => {
    expect(texto()).toContain('La caja de hoy aún no se abre');
    elemento<HTMLButtonElement>('.page-header .primary').click();
    fixture.detectChanges();
    escribir('#cash-open', '150.50');
    elemento<HTMLFormElement>('dialog form').dispatchEvent(new Event('submit'));
    tick();
    fixture.detectChanges();
    expect(servicio.abrir).toHaveBeenCalledOnceWith(hoy, 150.5);
    tick(3000);
  }));

  it('adds paid sales automatically and calculates the expected cash', () => {
    servicio.cajas.set([cajaAbierta()]);
    fixture.detectChanges();
    // 100 apertura + 50 venta en efectivo − 20 salida = 130 (los 30 de Yape no entran al cajón)
    expect(elemento<HTMLElement>('.cash-box').textContent).toContain('S/ 130.00');
    expect(elemento<HTMLElement>('.stats .in').textContent).toContain('S/ 80.00');
    expect(elemento<HTMLElement>('.methods').textContent).toContain('Yape S/ 30.00');
    expect(fixture.nativeElement.querySelectorAll('tbody tr').length).toBe(4);
    expect(texto()).toContain('V-2026-001 · Cliente 1');
  });

  it('does not allow a cash withdrawal larger than the cash in the drawer', fakeAsync(() => {
    servicio.cajas.set([cajaAbierta()]);
    fixture.detectChanges();
    boton('Registrar salida').click();
    fixture.detectChanges();
    const categoria = elemento<HTMLSelectElement>('#mov-category');
    categoria.value = 'Alimentación';
    categoria.dispatchEvent(new Event('change'));
    escribir('#mov-description', 'Almuerzo');
    escribir('#mov-amount', '500');
    elemento<HTMLFormElement>('dialog form').dispatchEvent(new Event('submit'));
    tick();
    fixture.detectChanges();
    expect(servicio.agregarMovimiento).not.toHaveBeenCalled();
    expect(texto()).toContain('Solo hay S/ 130.00 en efectivo en la caja.');

    escribir('#mov-amount', '15');
    elemento<HTMLFormElement>('dialog form').dispatchEvent(new Event('submit'));
    tick();
    expect(servicio.agregarMovimiento).toHaveBeenCalledOnceWith(hoy, jasmine.objectContaining({ tipo: 'salida', monto: 15, categoria: 'Alimentación' }));
    tick(3000);
  }));

  it('counts bills and coins and closes when it matches', fakeAsync(() => {
    servicio.cajas.set([cajaAbierta()]);
    fixture.detectChanges();
    boton('Contar y cerrar').click();
    fixture.detectChanges();
    const cantidad = (etiqueta: string, valor: string) => escribir(`[aria-label="Cantidad de ${etiqueta}"]`, valor);
    cantidad('S/ 100', '1');
    cantidad('S/ 20', '1');
    expect(elemento<HTMLElement>('.count-summary').textContent).toContain('Falta S/ 10.00');
    cantidad('S/ 10', '1');
    expect(elemento<HTMLElement>('.count-summary').textContent).toContain('Cuadra');
    boton('Cerrar caja').click();
    tick();
    expect(servicio.cerrar).toHaveBeenCalledOnceWith(hoy, jasmine.objectContaining({
      efectivoEsperado: 130, efectivoContado: 130, diferencia: 0, cantidadVentas: 2,
      denominaciones: { '100': 1, '20': 1, '10': 1 },
    }));
    tick(3000);
  }));

  it('asks for a note when the count does not match', fakeAsync(() => {
    servicio.cajas.set([cajaAbierta()]);
    fixture.detectChanges();
    boton('Contar y cerrar').click();
    fixture.detectChanges();
    escribir('[aria-label="Cantidad de S/ 100"]', '1');
    boton('Cerrar caja').click();
    tick();
    fixture.detectChanges();
    expect(servicio.cerrar).not.toHaveBeenCalled();
    expect(texto()).toContain('La caja no cuadra');
  }));

  it('shows the mechanic payment as automatic and does not allow removing it from Caja', () => {
    servicio.cajas.set([cajaAbierta({
      movimientos: [
        { id: 'm1', tipo: 'salida', categoria: 'Alimentación', descripcion: 'Almuerzo', monto: 15, metodo: 'efectivo', hora: ahora },
        { id: 'm2', tipo: 'salida', categoria: 'Pago a mecánico', descripcion: 'Sueldo de Luis Soto (31/01/2020)', monto: 900,
          metodo: 'yape', hora: ahora, origen: 'mecanicos', referenciaId: '3' },
      ],
    })]);
    fixture.detectChanges();
    const fila = [...fixture.nativeElement.querySelectorAll('tbody tr')]
      .find((tr: HTMLElement) => tr.textContent?.includes('Sueldo de Luis Soto')) as HTMLElement;
    expect(fila.textContent).toContain('Automático');
    expect(fila.querySelector('.delete-button')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.delete-button').length).toBe(1);   // solo el almuerzo (manual)
  });

  it('does not offer "Pago a mecánico" as a manual expense', () => {
    servicio.cajas.set([cajaAbierta()]);
    fixture.detectChanges();
    boton('Registrar salida').click();
    fixture.detectChanges();
    const opciones = [...elemento<HTMLSelectElement>('#mov-category').options].map(opcion => opcion.text);
    expect(opciones).toContain('Alimentación');
    expect(opciones).not.toContain('Pago a mecánico');
  });

  it('warns when yesterday\'s cash register is still open', () => {
    servicio.cajas.set([cajaAbierta({ id: '2020-01-01', fecha: '2020-01-01' })]);
    fixture.detectChanges();
    expect(elemento<HTMLElement>('.pay-alert').textContent).toContain('La caja del 01/01/2020 sigue abierta');
  });

  it('lists closed days in the history', () => {
    const cierre = {
      ventas: { efectivo: 50, yape: 0, transferencia: 0 }, cantidadVentas: 1, otrosIngresos: { efectivo: 0, yape: 0, transferencia: 0 },
      salidas: { efectivo: 0, yape: 0, transferencia: 0 }, efectivoEsperado: 150, efectivoContado: 148, diferencia: -2,
      denominaciones: {}, observacion: 'Vuelto de más',
    };
    servicio.cajas.set([cajaAbierta({ id: '2020-01-01', fecha: '2020-01-01', estado: 'cerrada', cierre })]);
    fixture.detectChanges();
    expect(elemento<HTMLElement>('.history').textContent).toContain('01/01/2020');
    expect(elemento<HTMLElement>('.history .result').textContent).toContain('Falta S/ 2.00');
  });
});

describe('Caja: cálculos', () => {
  const caja: CajaDia = {
    id: '2026-12-01', fecha: '2026-12-01', estado: 'abierta', montoApertura: 100, abiertaEn: null, cierre: null, cerradaEn: null,
    movimientos: [
      { id: '1', tipo: 'ingreso', categoria: 'Otros ingresos', descripcion: 'x', monto: 10.1, metodo: 'efectivo', hora: '' },
      { id: '2', tipo: 'salida', categoria: 'Otros gastos', descripcion: 'y', monto: 0.2, metodo: 'efectivo', hora: '' },
      { id: '3', tipo: 'salida', categoria: 'Otros gastos', descripcion: 'z', monto: 40, metodo: 'yape', hora: '' },
    ],
  };

  it('only cash affects the expected cash in the drawer', () => {
    const resumen = resumirCaja(caja, [{ id: 'v', descripcion: '', monto: 25.5, metodo: 'transferencia', hora: '' }]);
    expect(resumen.efectivoEsperado).toBe(109.9);   // 100 + 10.10 − 0.20
    expect(resumen.ventas.transferencia).toBe(25.5);
    expect(resumen.totalSalidas).toBe(40.2);
  });

  it('adds up bills and coins without rounding errors', () => {
    expect(totalContado({ '200': 1, '0.1': 3, '0.2': 1 })).toBe(200.5);
  });

  it('says whether the count matches', () => {
    expect(estadoDiferencia(0)).toBe('cuadra');
    expect(estadoDiferencia(2)).toBe('sobra');
    expect(estadoDiferencia(-0.1)).toBe('falta');
  });

  it('formats local dates as AAAA-MM-DD', () => {
    expect(fechaLocal('2026-12-01T15:00:00')).toBe('2026-12-01');
    expect(fechaLocal('2027-01-09T08:30:00')).toBe('2027-01-09');
  });
});
