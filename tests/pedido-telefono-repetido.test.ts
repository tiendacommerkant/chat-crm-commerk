// 13 y 14 dic: dos pagos del bot aprobados quedaron SIN pedido en Shopify porque
// el celular del WhatsApp ya era de otro cliente de Shopify (creado en un
// checkout de la web con otro correo): "customer.phone_number has already been
// taken". El cliente recibió "¡Pago recibido!" y el equipo nunca vio el pedido.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { crearPedidoShopifyMultiItem, telefonoRepetido } from '@/lib/shopify';

const RECHAZO = { errors: { 'customer.phone_number': ['has already been taken'] } };
const pedidosEnviados: any[] = [];

function tiendaFalsa(respuestasPedido: Array<{ status: number; cuerpo: any }>) {
  pedidosEnviados.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
    if (String(url).includes('/products/')) {
      return Response.json({ product: { id: 8963086680201, title: 'Kit Bota Ronera', variants: [{ id: 501, title: 'Roble Blanco', price: '167000.00' }] } });
    }
    if (String(url).endsWith('/orders.json') && init?.method === 'POST') {
      pedidosEnviados.push(JSON.parse(init.body));
      const r = respuestasPedido.shift()!;
      return Response.json(r.cuerpo, { status: r.status });
    }
    return new Response('no debería llamarse', { status: 500 });
  }));
}

const pedido = () => crearPedidoShopifyMultiItem({
  items: [{ productoShopifyId: '8963086680201', cantidad: 1, productoNombre: 'Kit Bota Ronera', precioUnitario: 167000 }],
  clienteNombre: 'Paula Cerquera',
  clienteTelefono: '573188758677',
  clienteEmail: 'paulacerquera07@hotmial.com',
  direccionEnvio: 'Carrera 81 #43-44 apto 302',
  datosEnvio: { nombre: 'Paula Cerquera', cedula: '1075301304', correo: 'paulacerquera07@hotmial.com', telefono: '3188758688', direccion: 'Carrera 81 #43-44 apto 302', barrio: 'Machado', municipio: 'Copacabana', factura: 'NO' },
  referenciaPago: 'WA-prueba-1',
  metodoPago: 'NEQUI',
});

afterEach(() => vi.unstubAllGlobals());

describe('Celular ya usado por otro cliente de Shopify', () => {
  it('reconoce el rechazo de Shopify', () => {
    expect(telefonoRepetido(RECHAZO.errors)).toBe(true);
    expect(telefonoRepetido({ phone: ['has already been taken'] })).toBe(true);
    expect(telefonoRepetido({ email: ['has already been taken'] })).toBe(false);
    expect(telefonoRepetido({ line_items: ['is invalid'] })).toBe(false);
    expect(telefonoRepetido(undefined)).toBe(false);
  });

  it('reintenta sin el celular en la ficha y el pedido sí se crea', async () => {
    tiendaFalsa([{ status: 422, cuerpo: RECHAZO }, { status: 201, cuerpo: { order: { id: 9001, order_number: 3050 } } }]);
    const r = await pedido();
    expect(r).toMatchObject({ success: true, orderId: 9001, orderNumber: 3050 });
    expect(pedidosEnviados).toHaveLength(2);
    expect(pedidosEnviados[0].order.customer.phone).toBe('573188758677');
    const segundo = pedidosEnviados[1].order;
    expect(segundo.customer).toEqual({ first_name: 'Paula', last_name: 'Cerquera', email: 'paulacerquera07@hotmial.com' });
    // El teléfono de contacto, el barrio y la referencia siguen en el pedido
    expect(segundo.shipping_address).toMatchObject({ phone: '3188758688', address2: 'Barrio Machado', city: 'Copacabana' });
    expect(segundo.tags).toContain('ref:WA-prueba-1');
    expect(segundo.financial_status).toBe('paid');
  });

  it('otro rechazo no se reintenta', async () => {
    tiendaFalsa([{ status: 422, cuerpo: { errors: { line_items: ['is invalid'] } } }]);
    const r = await pedido();
    expect(r.success).toBe(false);
    expect(r.error).toContain('line_items');
    expect(pedidosEnviados).toHaveLength(1);
  });

  it('si el reintento también falla, queda el error para el aviso al equipo', async () => {
    tiendaFalsa([{ status: 422, cuerpo: RECHAZO }, { status: 422, cuerpo: { errors: { base: ['algo más'] } } }]);
    const r = await pedido();
    expect(r.success).toBe(false);
    expect(r.error).toContain('algo más');
  });
});
