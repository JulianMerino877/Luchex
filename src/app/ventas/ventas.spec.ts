import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ProductosService } from '../inventario/productos.service';
import { TallerDataService } from '../taller/taller-data.service';
import { Venta } from '../taller/taller.models';
import { Ventas } from './ventas';

describe('Ventas', () => {
  it('should create the component', async () => {
    await TestBed.configureTestingModule({
      imports: [Ventas],
      providers: [provideRouter([])],
    }).compileComponents();
    const fixture = TestBed.createComponent(Ventas);
    fixture.detectChanges();
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('busca repuestos por código y agrega el disponible a la venta', async () => {
    const venta: Venta = {
      id: 'venta-1', folio: 'V-venta-1', ordenId: null, cliente: 'Ana', moto: '',
      productos: [], estado: 'pendiente', metodoPago: null, fecha: '2026-12-01T14:00:00Z',
      pagadaEn: null, cobro: null, revision: 0,
    };
    await TestBed.configureTestingModule({
      imports: [Ventas],
      providers: [
        provideRouter([]),
        {
          provide: TallerDataService, useValue: {
            ventas: signal([venta]), ordenes: signal([]), cargandoVentas: signal(false),
            errorVentas: signal(''), leerVentasLocales: () => [],
          },
        },
        {
          provide: ProductosService, useValue: {
            productos: signal([
              { id: '1', codigo: 'BUJ-001', nombre: 'Bujía', total: 2, precioUnitario: 10, creado: null },
              { id: '2', codigo: 'FIL-002', nombre: 'Filtro', total: 0, precioUnitario: 25, creado: null },
            ]),
            cargando: signal(false), error: signal(''),
          },
        },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(Ventas);
    fixture.detectChanges();
    const pagina: HTMLElement = fixture.nativeElement;
    pagina.querySelector<HTMLButtonElement>('.edit-button')!.click();
    fixture.detectChanges();
    pagina.querySelector<HTMLButtonElement>('.add-item')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(pagina.querySelectorAll('.inventory-results button:disabled').length).toBe(1);

    const buscador = pagina.querySelector<HTMLInputElement>('.inventory-picker input')!;
    buscador.value = 'BUJ-001';
    buscador.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    const resultados = pagina.querySelectorAll<HTMLButtonElement>('.inventory-results button');
    expect(resultados.length).toBe(1);
    resultados[0].click();
    fixture.detectChanges();
    expect(pagina.querySelector('.stock-line')?.textContent).toContain('BUJ-001');
    expect(pagina.querySelector('.stock-line')?.textContent).toContain('2 en stock');
    expect(venta.productos).toEqual([]);
  });

  it('abre el catálogo desde Nueva venta, muestra cinco sin filtro y actualiza el stock', async () => {
    const catalogo = signal(Array.from({ length: 6 }, (_, i) => ({
      id: String(i + 1), codigo: 'REP-00' + (i + 1), nombre: 'Repuesto ' + (i + 1),
      total: 4, precioUnitario: i === 0 ? null : 12.5, creado: null,
    })));
    const crearVentaDirecta = jasmine.createSpy('crearVentaDirecta').and.resolveTo({ id: 'nueva' });
    await TestBed.configureTestingModule({
      imports: [Ventas],
      providers: [
        provideRouter([]),
        {
          provide: TallerDataService, useValue: {
            ventas: signal([]), ordenes: signal([]), cargandoVentas: signal(true),
            errorVentas: signal(''), crearVentaDirecta,
          },
        },
        {
          provide: ProductosService, useValue: {
            productos: catalogo, cargando: signal(false), error: signal(''),
          },
        },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(Ventas);
    fixture.detectChanges();
    const pagina: HTMLElement = fixture.nativeElement;
    pagina.querySelector<HTMLButtonElement>('.page-header button')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const dialogo = pagina.querySelector<HTMLDialogElement>('dialog.direct-dialog')!;
    expect(dialogo.open).toBeTrue();
    expect(document.activeElement).toBe(dialogo.querySelector('input[name=cliente]'));
    expect(pagina.textContent).not.toContain('Importar ventas locales');
    expect(pagina.querySelectorAll('.direct-sale .inventory-results button').length).toBe(5);
    expect(pagina.querySelector('.inventory-results button:disabled')?.textContent).toContain('Sin precio');

    const ingresar = (selector: string, valor: string) => {
      const input = pagina.querySelector<HTMLInputElement>(selector)!;
      input.value = valor;
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    ingresar('.inventory-picker input', 'No existe');
    expect(pagina.querySelector('.inventory-results')!.textContent).toContain('No se encontraron');
    ingresar('.inventory-picker input', 'REP-006');
    catalogo.update(productos => productos.map(producto => producto.id === '6' ? { ...producto, total: 2 } : producto));
    fixture.detectChanges();
    const resultado = pagina.querySelector<HTMLButtonElement>('.inventory-results button')!;
    expect(resultado.textContent).toContain('2 en stock');
    expect(resultado.textContent).toContain('12.50');
    resultado.click();
    fixture.detectChanges();
    expect(pagina.querySelector('.direct-sale .stock-line')!.textContent).toContain('REP-006');
    ingresar('input[name=cliente]', 'Ana');
    dialogo.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await fixture.whenStable();
    expect(crearVentaDirecta).toHaveBeenCalledOnceWith('Ana', [
      jasmine.objectContaining({ productoId: '6', cantidad: 1, precioUnitario: 12.5 }),
    ]);
    expect(dialogo.open).toBeFalse();
  });
});
