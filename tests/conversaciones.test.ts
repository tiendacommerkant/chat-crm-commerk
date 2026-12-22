// Conversaciones completas con el bot, mensaje por mensaje, como en WhatsApp.
// La base de datos, Sofi (IA) y WhatsApp están simulados: nada sale a la red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sim = vi.hoisted(() => ({
  registro: [] as Array<{ tabla: string; op: string; args: any[] }>,
  sofi: vi.fn(),
  actualizarCliente: vi.fn(async () => {}),
}));

vi.mock('@/lib/supabase', async () => {
  const { crearSupabaseFalso, productos } = await import('./apoyo/simulador');
  return {
    supabaseAdmin: crearSupabaseFalso(sim.registro),
    obtenerProductosCache: async () => productos,
    actualizarCliente: sim.actualizarCliente,
    obtenerPedidosClienteShopify: async () => [],
  };
});
vi.mock('@/lib/ai-sofi', () => ({ procesarMensajeSofi: sim.sofi }));
vi.mock('@/lib/whatsapp', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp')>()),
  enviarMensajeWhatsApp: vi.fn(async () => ({ success: true, messageId: 'wamid.prueba' })),
}));
vi.mock('@/lib/whatsapp-templates', () => ({ enviarLeadMayorista: vi.fn(async () => true) }));

import { procesarMensajeBot } from '@/lib/bot-logic';
import { esCancelacion, cancelarEsPagar } from '@/lib/bot/intenciones';
import { contexto, bot, cliente, producto } from './apoyo/simulador';
import type { BotResponse } from '@/types';

/**
 * Le habla al bot mensaje por mensaje. Cada respuesta se guarda en el
 * historial con su estado, igual que hace el webhook de WhatsApp.
 */
async function conversar(mensajes: string[], inicio: { historial?: any[]; etiqueta?: string | null; sede?: string | null; politicas?: boolean } = {}) {
  const historial = [...(inicio.historial || [])];
  const respuestas: BotResponse[] = [];
  for (const m of mensajes) {
    const r = await procesarMensajeBot(m, contexto({ ...inicio, historial }));
    respuestas.push(r);
    historial.push(cliente(m), bot(r.texto, r.metadata || {}));
  }
  return { respuestas, ultima: respuestas[respuestas.length - 1], historial };
}

const cartaDeOro = producto('Ron Viejo de Caldas Carta de Oro 750');
const decantador = producto('Kit Decantador');

beforeEach(() => {
  sim.registro.length = 0;
  sim.actualizarCliente.mockClear();
  sim.sofi.mockReset();
  sim.sofi.mockResolvedValue({ texto: 'Respuesta de Sofi', metadata: { awaiting: '' } });
});

describe('Registro de un cliente nuevo', () => {
  it('responde desde el primer mensaje y avisa que seguir el chat acepta las políticas', async () => {
    const { ultima } = await conversar(['hola'], { politicas: false, sede: null });
    expect(ultima.metadata?.aviso_politicas).toBe(true);
    expect(ultima.texto).toMatch(/Al continuar esta conversación aceptas/);
    expect(ultima.texto).not.toMatch(/Responde \*ACEPTO\*/);
  });

  it('si sigue escribiendo, queda aceptada y no se repite el aviso', async () => {
    const { ultima } = await conversar(['¿tienen ron?'], { politicas: false, sede: null, historial: [cliente('hola'), bot('¡Hola! Soy Sofi', { aviso_politicas: true })] });
    expect(sim.actualizarCliente).toHaveBeenCalledWith('cliente-1', { politicas_aceptadas: true });
    expect(ultima.texto).not.toMatch(/Al continuar esta conversación/);
  });

  it('"acepto" a secas guarda la aceptación y saluda sin preguntar la sede', async () => {
    const { ultima } = await conversar(['acepto'], { politicas: false, sede: null });
    expect(sim.actualizarCliente).toHaveBeenCalledWith('cliente-1', { politicas_aceptadas: true });
    expect(ultima.metadata?.awaiting).toBe('');
    expect(ultima.texto).not.toMatch(/sede más cercana/);
  });

  it.each(['Asepto', 'Obvio que acepto', 'ok acepto'])('"%s" también cuenta como aceptación', async (t) => {
    await conversar([t], { politicas: false, sede: null });
    expect(sim.actualizarCliente).toHaveBeenCalledWith('cliente-1', { politicas_aceptadas: true });
  });

  it('"no acepto" no insiste con el muro: explica y deja la puerta abierta', async () => {
    const { ultima } = await conversar(['no acepto'], { politicas: false, sede: null });
    expect(sim.actualizarCliente).not.toHaveBeenCalled();
    expect(ultima.texto).toMatch(/Si cambias de opinión/);
  });

  it('en el menú de sedes, una respuesta que no es una sede ya no bloquea', async () => {
    const { ultima } = await conversar(['estoy en Bogotá, ¿hacen envíos?'], { sede: null, historial: [bot('¿Cuál es tu sede?', { awaiting: 'sede' })] });
    expect(ultima.texto).not.toMatch(/No logré identificar la sede/);
    expect(ultima.metadata?.awaiting).not.toBe('sede');
  });

  it('acepta la sede escrita como "3." (antes no la reconocía)', async () => {
    const { ultima } = await conversar(['3.'], { sede: null, historial: [bot('¿Cuál es tu sede?', { awaiting: 'sede' })] });
    expect(sim.actualizarCliente).toHaveBeenCalledWith('cliente-1', expect.objectContaining({ sede_preferida: expect.any(String) }));
    expect(ultima.texto).toMatch(/seleccionada/);
  });

  it('acepta la sede por nombre', async () => {
    const { ultima } = await conversar(['la del tesoro'], { sede: null, historial: [bot('¿Cuál es tu sede?', { awaiting: 'sede' })] });
    expect(ultima.texto).toMatch(/Tesoro/i);
  });
});

// La plantilla de domicilio del equipo, llenada por el cliente
const DATOS_JULI = 'Nombre: Juliana Toro\nCédula: 1036654321\nCorreo: juli.toro@gmail.com\nTeléfono: 3116350500\nDirección: Calle 10 # 40-20\nBarrio: El Poblado\n¿Factura electrónica? SI/NO: si';
const carritoCarta = () => [{ shopify_id: cartaDeOro.shopify_id, titulo: cartaDeOro.titulo, precio: cartaDeOro.precio, cantidad: 1 }];
const esperandoDatos = (datos: Record<string, any> = { telefono: '3001234567' }) =>
  [bot('Para enviarte el pedido, indícame estos datos', { awaiting: 'datos_envio', pending_cart: carritoCarta(), pending_datos_envio: datos })];

describe('Compra completa a domicilio', () => {
  it('de "quiero comprar carta de oro 750" hasta el link de pago, con los datos de envío', async () => {
    const { respuestas, ultima } = await conversar([
      'quiero comprar carta de oro 750',
      '2',
      'no, eso es todo',
      DATOS_JULI,
      'si',
    ]);
    expect(respuestas[0].metadata?.awaiting).toBe('cantidad');
    expect(respuestas[1].metadata?.pending_cart?.[0]?.cantidad).toBe(2);
    // Todo va a domicilio: al cerrar pide de una la plantilla del equipo, sin
    // preguntar si recoge en tienda, con el tiempo de entrega real
    expect(respuestas[2].texto).not.toMatch(/recog/i);
    expect(respuestas[2].metadata?.awaiting).toBe('datos_envio');
    expect(respuestas[2].texto).toMatch(/Cédula/);
    expect(respuestas[2].texto).toMatch(/Factura electrónica/);
    expect(respuestas[2].texto).toMatch(/3 a 5 días hábiles/);
    // Resumen con los datos para confirmar
    expect(respuestas[3].metadata?.awaiting).toBe('confirmacion');
    expect(respuestas[3].texto).toMatch(/Juliana Toro · 🪪 1036654321/);
    expect(respuestas[3].texto).toMatch(/Calle 10 # 40-20, barrio El Poblado, Medellín/);
    expect(respuestas[3].texto).toMatch(/Factura electrónica: \*SÍ\*/);
    expect(ultima.accion).toBe('generar_link_pago');
    const item = ultima.metadata?.pending_cart?.[0];
    expect(item.titulo).toMatch(/carta de oro/i);
    expect(ultima.metadata?.pending_total).toBe(ultima.metadata!.pending_subtotal + ultima.metadata!.pending_costo_envio);
    // Los datos viajan hasta el link de pago (de ahí al pedido de Shopify)
    expect(ultima.metadata?.pending_datos_envio).toMatchObject({ nombre: 'Juliana Toro', cedula: '1036654321', correo: 'juli.toro@gmail.com', factura: 'SI', municipio: 'Medellín' });
    expect(ultima.metadata?.pending_direccion).toBe('Calle 10 # 40-20, barrio El Poblado, Medellín');
  });

  it('si faltan datos, pide solo esos; el teléfono es el del WhatsApp si no da otro', async () => {
    const { respuestas } = await conversar(['Juan Pérez\nCarrera 43A # 1-50\nZúñiga, Envigado', '43567890\njuanp@gmail.com\nno'], { historial: esperandoDatos({ telefono: '3001234567' }) });
    expect(respuestas[0].metadata?.awaiting).toBe('datos_envio');
    expect(respuestas[0].texto).toMatch(/Gracias, Juan/);
    expect(respuestas[0].texto).toMatch(/Cédula/);
    expect(respuestas[0].texto).not.toMatch(/Barrio|Dirección|Teléfono/);
    expect(respuestas[1].metadata?.awaiting).toBe('confirmacion');
    expect(respuestas[1].metadata?.pending_datos_envio).toMatchObject({ cedula: '43567890', telefono: '3001234567', barrio: 'Zúñiga', municipio: 'Envigado', factura: 'NO' });
  });

  it('desde el resumen corrige un dato sin cancelar ("no, mi cédula es…")', async () => {
    const { respuestas, ultima } = await conversar([DATOS_JULI, 'no, mi cédula es 43.567.890', 'si'], { historial: esperandoDatos() });
    expect(respuestas[1].metadata?.awaiting).toBe('confirmacion');
    expect(respuestas[1].texto).toMatch(/🪪 43567890/);
    expect(ultima.accion).toBe('generar_link_pago');
    expect(ultima.metadata?.pending_datos_envio?.cedula).toBe('43567890');
  });

  it('una pregunta en medio: Sofi responde y se le recuerda lo que falta', async () => {
    const { ultima } = await conversar(['¿cuánto se demora en llegar?'], { historial: esperandoDatos() });
    expect(sim.sofi).toHaveBeenCalled();
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.texto).toMatch(/me faltan estos datos/);
  });

  it('barrio sin municipio conocido: pregunta el municipio antes del resumen', async () => {
    const datos = 'Nombre: Ana Gil\nCédula: 43567890\nCorreo: ana@gmail.com\nDirección: Calle 5 # 10-20\nBarrio: San José\nFactura: no';
    const { respuestas } = await conversar([datos, 'Bello'], { historial: esperandoDatos() });
    expect(respuestas[0].texto).toMatch(/En qué municipio/);
    expect(respuestas[1].metadata?.awaiting).toBe('confirmacion');
    expect(respuestas[1].metadata?.pending_direccion).toBe('Calle 5 # 10-20, barrio San José, Bello');
  });

  it('sin el tamaño no adivina: Sofi pregunta cuál (hay 375 y 750 ml)', async () => {
    const { ultima } = await conversar(['quiero comprar carta de oro']);
    expect(sim.sofi).toHaveBeenCalled();
    expect(ultima.metadata?.awaiting).not.toBe('cantidad');
  });

  it('el envío es gratis desde $149.000', async () => {
    const { respuestas } = await conversar(['quiero comprar carta de oro 750', '4', 'listo', 'domicilio', DATOS_JULI]);
    const resumen = respuestas[4];
    expect(resumen.metadata?.pending_subtotal).toBeGreaterThanOrEqual(149000);
    expect(resumen.metadata?.pending_costo_envio).toBe(0);
  });

  it('no toma "no sé todavía" como datos (ni como "no" a la factura)', async () => {
    const { ultima } = await conversar(['no sé todavía'], { historial: esperandoDatos() });
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.metadata?.pending_datos_envio?.factura).toBeUndefined();
    expect(ultima.texto).toMatch(/Dirección/);
  });

  it('no envía a municipios fuera de cobertura: lo dice apenas da la dirección', async () => {
    const { ultima } = await conversar(['Calle 50 # 45-10, Rionegro'], { historial: esperandoDatos() });
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.texto).toMatch(/no hacemos domicilio a \*Rionegro\*/);
    expect(ultima.metadata?.pending_datos_envio?.direccion).toBeUndefined();
  });

  it('un chat que quedó esperando solo la dirección (antes del cambio) sigue con los datos', async () => {
    const { ultima } = await conversar(['Calle 10 # 40-20, El Poblado, Medellín'], {
      historial: [bot('¿A qué dirección?', { awaiting: 'direccion', pending_cart: carritoCarta() })],
    });
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.metadata?.pending_datos_envio).toMatchObject({ direccion: 'Calle 10 # 40-20', barrio: 'El Poblado' });
    expect(ultima.texto).toMatch(/Cédula/);
  });

  // Caso Hábitat (14 nov): "entrega" lo tomaba como domicilio y le mandaba la plantilla de datos
  it('"¿puedo pagar contra entrega?" no es elegir domicilio: pasa a un asesor por el pago', async () => {
    const { ultima } = await conversar(['Puede pagar contra entrega'], { historial: [bot('¿Domicilio o recoger?', { awaiting: 'tipo_entrega', pending_cart: carritoCarta() })] });
    expect(ultima.accion).toBe('transferir_a_asesor');
    expect(ultima.metadata?.motivo_transferencia).toBe('pago');
    expect(ultima.texto).not.toMatch(/Cédula/);
  });

  it('con la recogida encendida (RECOGER_EN_TIENDA=true), recoger en tienda no cobra envío', async () => {
    process.env.RECOGER_EN_TIENDA = 'true';
    try {
      const carrito = [{ shopify_id: cartaDeOro.shopify_id, titulo: cartaDeOro.titulo, precio: cartaDeOro.precio, cantidad: 1 }];
      const { respuestas } = await conversar(['prefiero recoger', 'tesoro'], {
        historial: [bot('¿Domicilio o recoger?', { awaiting: 'tipo_entrega', pending_cart: carrito })],
      });
      expect(respuestas[1].metadata?.pending_costo_envio).toBe(0);
      expect(respuestas[1].metadata?.pending_direccion).toMatch(/Recoge en tienda/);
    } finally {
      delete process.env.RECOGER_EN_TIENDA;
    }
  });

  // Caso de Pedro (21 nov): pidió recoger y pagar en tienda. Por ahora todo va a domicilio.
  it('si pide recoger en tienda, se le explica que solo hay domicilio y se piden los datos', async () => {
    const carrito = [{ shopify_id: cartaDeOro.shopify_id, titulo: cartaDeOro.titulo, precio: cartaDeOro.precio, cantidad: 1 }];
    const { ultima } = await conversar(['prefiero recoger'], {
      historial: [bot('¿Domicilio o recoger?', { awaiting: 'tipo_entrega', pending_cart: carrito })],
    });
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.texto).toMatch(/solo a domicilio/);
    expect(ultima.texto).toMatch(/Cédula/);
    expect(ultima.metadata?.pending_cart).toHaveLength(1);
  });

  it('"se pagan en la tienda" mientras da los datos: no cambia a recogida y conserva lo que ya dio', async () => {
    const carrito = [{ shopify_id: cartaDeOro.shopify_id, titulo: cartaDeOro.titulo, precio: cartaDeOro.precio, cantidad: 1 }];
    const { ultima } = await conversar(['Se pagan en la tienda'], {
      historial: [bot('Para enviarte el pedido…', { awaiting: 'datos_envio', pending_cart: carrito, pending_datos_envio: { nombre: 'Pedro Mesa', telefono: '3001234567' } })],
    });
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.texto).toMatch(/solo a domicilio/);
    expect(ultima.texto).toMatch(/me faltan estos datos/);
    expect(ultima.texto).not.toMatch(/Nombre:/);
    expect(ultima.metadata?.pending_datos_envio?.nombre).toBe('Pedro Mesa');
  });

  it('un chat que quedó eligiendo sede para recoger pasa a domicilio', async () => {
    const carrito = [{ shopify_id: cartaDeOro.shopify_id, titulo: cartaDeOro.titulo, precio: cartaDeOro.precio, cantidad: 1 }];
    const { ultima } = await conversar(['Fabricato'], {
      historial: [bot('¿En cuál tienda?', { awaiting: 'recoger_sede', pending_cart: carrito })],
    });
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.metadata?.pending_direccion).toBeUndefined();
    expect(ultima.texto).toMatch(/solo a domicilio/);
  });
});

describe('Cantidades', () => {
  const esperandoCantidad = () => [bot('¿Cuántas quieres?', { awaiting: 'cantidad', pending_product_id: cartaDeOro.shopify_id, pending_cart: [] })];

  it('"3" es una cantidad, no la sede 3', async () => {
    const { ultima } = await conversar(['3'], { historial: esperandoCantidad() });
    expect(ultima.metadata?.pending_cart?.[0]?.cantidad).toBe(3);
    expect(sim.actualizarCliente).not.toHaveBeenCalled();
  });

  it.each(['20', '12', 'una caja', '2 cajas'])('"%s" en el paso de cantidad pasa a compra al por mayor sin tocar el carrito', async (m) => {
    const { ultima } = await conversar([m], { historial: esperandoCantidad() });
    expect(ultima.accion).toBe('transferir_a_asesor');
    expect(ultima.metadata?.motivo_transferencia).toBe('mayorista');
    expect(ultima.metadata?.pending_cart ?? []).toHaveLength(0);
  });

  // Fecha fija fuera de Black Week: del 23 al 30 de noviembre el tope diario
  // de 6 unidades recorta el carrito (eso se prueba en black-week.test.ts).
  it('11 unidades siguen siendo una compra normal', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T15:00:00Z'));
    try {
      const { ultima } = await conversar(['11'], { historial: esperandoCantidad() });
      expect(ultima.accion).not.toBe('transferir_a_asesor');
      expect(ultima.metadata?.pending_cart?.[0]?.cantidad).toBe(11);
    } finally {
      vi.useRealTimers();
    }
  });

  it('un mayorista se atiende por esta misma línea: no se le pide sede ni se le manda a otra tienda', async () => {
    sim.sofi.mockResolvedValueOnce({ texto: 'Con gusto', accion: 'iniciar_mayorista', metadata: { awaiting: '' } });
    const { ultima } = await conversar(['Tengo una licorera y quiero comprar al por mayor para revender']);
    expect(ultima.accion).toBe('transferir_a_asesor');
    expect(ultima.metadata?.derivacion).toBe('mayorista');
    expect(ultima.texto).toMatch(/en un momento un agente de Commerk te atenderá por este mismo chat/);
    expect(ultima.texto).not.toMatch(/wa\.me|sede/i);
    const lead = sim.registro.find((r) => r.tabla === 'leads_sedes' && r.op === 'insert');
    expect(lead?.args[0]).toMatchObject({ sede: 'Ventas por mayor', telefono_sede: '' });
  });

  it('una conversación que había quedado esperando la sede mayorista pasa a una persona', async () => {
    const { ultima } = await conversar(['3'], { historial: [bot('¿Cuál sede te queda más cerca?', { awaiting: 'mayorista_sede', pending_mayorista_mensaje: 'Quiero 50 cajas' })] });
    expect(ultima.accion).toBe('transferir_a_asesor');
    expect(ultima.metadata?.motivo_transferencia).toBe('mayorista');
  });

  it('más de 12 unidades en una conversación de empresa sigue como venta empresarial', async () => {
    const { ultima } = await conversar(['200'], { historial: esperandoCantidad(), etiqueta: 'empresarial' });
    expect(ultima.metadata?.awaiting).not.toBe('mayorista_sede');
    expect(ultima.metadata?.empresarial || ultima.metadata?.lead_empresarial).toBeTruthy();
  });

  it('"quiero hablar con un asesor" no se lee como cantidad 1', async () => {
    const { ultima } = await conversar(['quiero hablar con un asesor'], { historial: esperandoCantidad() });
    expect(ultima.metadata?.pending_cart ?? []).toHaveLength(0);
  });
});

describe('Kits con botella a elegir', () => {
  it('pregunta la botella y cobra el precio de la elegida', async () => {
    const { respuestas, ultima } = await conversar(['1', 'carta de oro', '1'], {
      historial: [bot('¿Cuántos?', { awaiting: 'cantidad', pending_product_id: decantador.shopify_id, pending_cart: [] })],
    });
    expect(respuestas[0].metadata?.awaiting).toBe('variante');
    expect(respuestas[1].metadata?.awaiting).toBe('cantidad');
    const item = ultima.metadata?.pending_cart?.[0];
    const carta = decantador.metadata.variantes.find((v: any) => /carta de oro/i.test(v.titulo));
    expect(item.titulo).toMatch(/Carta de Oro/);
    expect(item.precio).toBe(carta.precio);
    expect(item.variant_id).toBe(carta.id);
  });
});

describe('Carrito', () => {
  const carritoDos = [
    { shopify_id: cartaDeOro.shopify_id, titulo: cartaDeOro.titulo, precio: cartaDeOro.precio, cantidad: 1 },
    { shopify_id: decantador.shopify_id, titulo: decantador.titulo, precio: decantador.precio, cantidad: 2 },
  ];

  it('"cancelar" vacía el pedido', async () => {
    const { ultima } = await conversar(['cancelar'], { historial: [bot('…', { awaiting: '', pending_cart: carritoDos })] });
    expect(ultima.metadata?.pending_cart).toEqual([]);
  });

  it('"no gracias" cuando pregunta "¿algo más?" cierra el pedido, no lo cancela', async () => {
    const { ultima } = await conversar(['no gracias'], { historial: [bot('¿Algo más?', { awaiting: 'carrito', pending_cart: carritoDos })] });
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.metadata?.pending_cart).toHaveLength(2);
  });

  it('con varios productos pregunta cuál quitar en vez de borrar todo', async () => {
    const { ultima } = await conversar(['quítalo'], { historial: [bot('¿Algo más?', { awaiting: 'carrito', pending_cart: carritoDos })] });
    expect(ultima.metadata?.pending_cart).toHaveLength(2);
  });

  it('"carrito" con el carrito vacío lo dice', async () => {
    const { ultima } = await conversar(['carrito']);
    expect(ultima.texto).toMatch(/vacío/);
  });
});

describe('Después de enviar el link de pago', () => {
  const linkEnviado = () => [bot('Aquí está tu link', {
    awaiting: 'link_enviado',
    pending_cart: [{ shopify_id: cartaDeOro.shopify_id, titulo: cartaDeOro.titulo, precio: cartaDeOro.precio, cantidad: 1 }],
  })];

  it.each(['Puedo pagar contra entrega?', 'No me da el pago', 'puedo hacer transferencia?'])(
    '"%s" pasa a un asesor con motivo de pago', async (texto) => {
      const { ultima } = await conversar([texto], { historial: linkEnviado() });
      expect(ultima.accion).toBe('transferir_a_asesor');
      expect(ultima.metadata?.motivo_transferencia).toBe('pago');
    });

  it('"ya pagué" confirma sin generar otro link', async () => {
    const { ultima } = await conversar(['ya pagué'], { historial: linkEnviado() });
    expect(ultima.accion).toBeUndefined();
    expect(ultima.metadata?.awaiting).toBe('link_enviado');
  });

  it('si pregunta por el link le recuerda que ya está en el chat', async () => {
    const { ultima } = await conversar(['dónde está el link?'], { historial: linkEnviado() });
    expect(ultima.texto).toMatch(/ya fue enviado/);
  });
});

describe('Conversación libre con Sofi', () => {
  it('sin un paso pendiente responde Sofi', async () => {
    const { ultima } = await conversar(['¿qué me recomiendas para un regalo de $100.000?']);
    expect(sim.sofi).toHaveBeenCalled();
    expect(ultima.texto).toBe('Respuesta de Sofi');
  });

  it('un paso de compra abandonado hace más de 6 horas no deja al cliente atascado', async () => {
    const { ultima } = await conversar(['hola de nuevo'], {
      historial: [bot('¿Cuántas quieres?', { awaiting: 'cantidad', pending_product_id: cartaDeOro.shopify_id }, 8)],
    });
    expect(sim.sofi).toHaveBeenCalled();
    expect(ultima.metadata?.awaiting).not.toBe('cantidad');
  });

  it('respeta cuando Sofi pasa la conversación a un asesor', async () => {
    sim.sofi.mockResolvedValueOnce({ texto: 'Te paso con un asesor', accion: 'transferir_a_asesor', metadata: { awaiting: '' } });
    const { ultima } = await conversar(['necesito ayuda con algo especial']);
    expect(ultima.accion).toBe('transferir_a_asesor');
  });
});

describe('Ventas empresariales', () => {
  it('una empresa pasa a una persona del equipo y se le avisa que un agente la atiende', async () => {
    sim.sofi.mockResolvedValueOnce({ texto: 'Con gusto', accion: 'iniciar_empresarial', metadata: { awaiting: '' } });
    const { ultima } = await conversar(['Hola, somos una empresa y queremos anchetas para 80 colaboradores']);
    expect(ultima.accion).toBe('transferir_a_asesor');
    expect(ultima.metadata?.motivo_transferencia).toBe('empresarial');
    expect(ultima.texto).toMatch(/en un momento un agente de Commerk te atenderá/);
    expect(ultima.texto).not.toMatch(/correo/i);
    // Queda etiquetada como empresa y el lead en el panel
    expect(sim.registro.some((r) => r.tabla === 'conversaciones' && r.op === 'update' && r.args[0]?.etiqueta === 'empresarial')).toBe(true);
    expect(sim.registro.some((r) => r.tabla === 'leads_sedes' && r.op === 'insert')).toBe(true);
  });

  it('una conversación que había quedado esperando el correo también pasa a una persona', async () => {
    const { ultima } = await conversar(['¿qué requisitos piden?'], {
      etiqueta: 'empresarial', historial: [bot('¿Me compartes tu correo?', { awaiting: 'empresa_correo', empresarial: true })],
    });
    expect(ultima.accion).toBe('transferir_a_asesor');
    expect(ultima.metadata?.motivo_transferencia).toBe('empresarial');
  });
});

// 16 dic (carrusel de Navidad): Sofi contestaba o ajustaba el carrito en medio de
// los datos, el paso se perdía y al cliente le llegaba la plantilla en blanco otra vez
describe('Los datos del domicilio no se pierden', () => {
  it('"Para pagar" en medio de los datos: sigue pidiendo solo lo que falta, sin la plantilla en blanco', async () => {
    sim.sofi.mockResolvedValue({ texto: '¡Listo! Cerramos tu pedido 🥃', accion: 'iniciar_checkout', metadata: { awaiting: '', pending_cart: carritoCarta() } });
    const { ultima } = await conversar(['Para pagar'], { historial: esperandoDatos({ nombre: 'Alexis Carvajal', cedula: '98603464', telefono: '3154402491' }) });
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.metadata?.pending_datos_envio).toMatchObject({ nombre: 'Alexis Carvajal', cedula: '98603464' });
    expect(ultima.texto).toMatch(/me faltan estos datos/);
    expect(ultima.texto).not.toMatch(/Nombre:/);
  });

  it('con todos los datos, "envíame el link" lleva al resumen para confirmar', async () => {
    sim.sofi.mockResolvedValue({ texto: '¡Claro!', accion: 'iniciar_checkout', metadata: { awaiting: '', pending_cart: carritoCarta() } });
    const completos = { nombre: 'Gloria Hernández', cedula: '43907090', correo: 'gloria@gmail.com', telefono: '3113130055', direccion: 'Calle 10 # 40-20', barrio: 'El Poblado', factura: 'NO', municipio: 'Medellín' };
    const { ultima } = await conversar(['Enviame el link'], { historial: esperandoDatos(completos) });
    expect(ultima.metadata?.awaiting).toBe('confirmacion');
    expect(ultima.texto).toMatch(/RESUMEN DE TU PEDIDO/);
  });

  it('después de ajustar el carrito, al cerrar no vuelve a pedir lo que ya dio', async () => {
    const datos = { nombre: 'Gloria Hernández', cedula: '43907090', correo: 'gloria@gmail.com', telefono: '3113130055', direccion: 'Calle 10 # 40-20', barrio: 'El Poblado' };
    // Sofi quita un producto del carrito mientras el cliente daba los datos
    sim.sofi.mockResolvedValueOnce({ texto: 'Te dejo solo el ron', accion: 'ajustar_carrito', metadata: { awaiting: '', pending_cart: carritoCarta(), ajuste_carrito: { shopify_id: 'otro', cantidad: 0 } } });
    const carritoDos = [...carritoCarta(), { shopify_id: 'otro', titulo: 'Set de copas', precio: 98700, cantidad: 1 }];
    const { respuestas, ultima } = await conversar(['Me envías el link para pagar', 'no, eso es todo'], {
      historial: [bot('Para enviarte el pedido…', { awaiting: 'datos_envio', pending_cart: carritoDos, pending_datos_envio: datos })],
    });
    expect(respuestas[0].metadata?.awaiting).toBe('carrito');
    expect(respuestas[0].metadata?.datos_envio_guardados).toMatchObject({ nombre: 'Gloria Hernández', cedula: '43907090' });
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.texto).toMatch(/Ya tengo parte de tus datos/);
    expect(ultima.texto).toMatch(/Factura electrónica/);
    expect(ultima.texto).not.toMatch(/Nombre:/);
    expect(ultima.metadata?.pending_datos_envio).toMatchObject({ nombre: 'Gloria Hernández', direccion: 'Calle 10 # 40-20' });
  });

  it('una dirección fuera de la zona no vuelve con los datos guardados', async () => {
    const { ultima } = await conversar(['Calle 5 # 3-20, Guarne'], { historial: esperandoDatos({ nombre: 'Ana Gil', telefono: '3001234567' }) });
    expect(ultima.metadata?.pending_datos_envio?.direccion).toBeUndefined();
    expect(ultima.metadata?.datos_envio_guardados?.direccion).toBeUndefined();
  });

  // Como la Sofi real, la simulada devuelve el carrito que recibió
  const sofiConCarrito = () => sim.sofi.mockImplementation(async (_t: string, _c: any, cart: any[]) => ({ texto: '¡Claro!', metadata: { awaiting: '', pending_cart: cart } }));

  it('"Pedir a Sofi: …" de una difusión no mezcla un carrito de otro día', async () => {
    sofiConCarrito();
    const viejo = { datos: { awaiting: 'carrito', pending_cart: [{ shopify_id: decantador.shopify_id, titulo: decantador.titulo, precio: decantador.precio, cantidad: 1 }] }, updated_at: new Date(Date.now() - 30 * 3_600_000).toISOString() };
    const r = await procesarMensajeBot('Pedir a Sofi: Ron Viejo de Caldas Carta de Oro 750', { ...contexto(), estado: viejo });
    expect((r.metadata?.pending_cart || []).some((i: any) => i.shopify_id === decantador.shopify_id)).toBe(false);
    expect(r.texto).not.toMatch(/Precios actualizados/);
  });

  it('un carrito de hace un rato sí se conserva', async () => {
    sofiConCarrito();
    const reciente = { datos: { awaiting: 'carrito', pending_cart: [{ shopify_id: decantador.shopify_id, titulo: decantador.titulo, precio: decantador.precio, cantidad: 1 }] }, updated_at: new Date(Date.now() - 60_000).toISOString() };
    const r = await procesarMensajeBot('Pedir a Sofi: Ron Viejo de Caldas Carta de Oro 750', { ...contexto(), estado: reciente });
    expect((r.metadata?.pending_cart || []).some((i: any) => i.shopify_id === decantador.shopify_id)).toBe(true);
  });
});

// 17 dic: del Estuche Oscuro quedaban las 2 últimas unidades y había 6 carritos
// abiertos con 8. El link se armaba sin mirar el stock y, ya pagado, el pedido
// se crea igual: se vendían estuches que no existen.
describe('Stock en vivo antes de cobrar', () => {
  const llamadasStock: string[] = [];
  const conStock = (stock: Record<string, number>) => {
    vi.stubEnv('SHOPIFY_STORE', 'tienda-prueba');
    vi.stubEnv('SHOPIFY_ACCESS_TOKEN', 'token-prueba');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!String(url).includes('/products.json?ids=')) return new Response('{}');
      llamadasStock.push(String(url));
      const products = Object.entries(stock).map(([id, n]) => ({ id: Number(id), variants: [{ id: 1, inventory_quantity: n, inventory_management: 'shopify', inventory_policy: 'deny' }] }));
      return new Response(JSON.stringify({ products }));
    }));
  };
  const item = (p: any, cantidad = 1) => ({ shopify_id: p.shopify_id, titulo: p.titulo, precio: p.precio, cantidad });
  const completos = { nombre: 'Gloria Hernández', cedula: '43907090', correo: 'gloria@gmail.com', telefono: '3113130055', direccion: 'Calle 10 # 40-20', barrio: 'El Poblado', factura: 'NO', municipio: 'Medellín' };

  beforeEach(() => { llamadasStock.length = 0; });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('agotado al cerrar el carrito: avisa, lo quita y no pide datos', async () => {
    conStock({ [cartaDeOro.shopify_id]: 0 });
    const { ultima } = await conversar(['no, eso es todo'], { historial: [bot('¿Algo más?', { awaiting: 'carrito', pending_cart: [item(cartaDeOro, 2)] })] });
    expect(ultima.texto).toMatch(/se nos agotó y ya no nos quedan unidades/);
    expect(ultima.texto).toMatch(/otro regalo parecido/);
    expect(ultima.metadata?.awaiting).toBe('');
    expect(ultima.metadata?.pending_cart).toEqual([]);
  });

  it('se agotó mientras daba los datos: el "sí" del resumen ya no genera link', async () => {
    conStock({ [cartaDeOro.shopify_id]: 0 });
    sim.sofi.mockResolvedValue({ texto: '¡Claro!', accion: 'iniciar_checkout', metadata: { awaiting: '', pending_cart: carritoCarta() } });
    const { respuestas, ultima } = await conversar(['Enviame el link', 'sí'], { historial: esperandoDatos(completos) });
    expect(respuestas[0].metadata?.awaiting).toBe('confirmacion');
    expect(ultima.accion).not.toBe('generar_link_pago');
    expect(ultima.texto).toMatch(/se nos agotó/);
    expect(ultima.metadata?.pending_cart).toEqual([]);
  });

  it('con otro producto en el carrito: quita solo el agotado y sigue con el resto', async () => {
    conStock({ [cartaDeOro.shopify_id]: 0, [decantador.shopify_id]: 5 });
    const { ultima } = await conversar(['no, eso es todo'], { historial: [bot('¿Algo más?', { awaiting: 'carrito', pending_cart: [item(cartaDeOro), item(decantador)] })] });
    expect(ultima.texto).toMatch(/Lo quité de tu pedido/);
    expect(ultima.metadata?.awaiting).toBe('carrito');
    expect(ultima.metadata?.pending_cart).toEqual([item(decantador)]);
  });

  it('pide más de lo que queda: baja a lo que hay', async () => {
    conStock({ [cartaDeOro.shopify_id]: 1 });
    const { ultima } = await conversar(['no, eso es todo'], { historial: [bot('¿Algo más?', { awaiting: 'carrito', pending_cart: [item(cartaDeOro, 3)] })] });
    expect(ultima.texto).toMatch(/solo nos queda \*1\*/);
    expect(ultima.metadata?.pending_cart).toEqual([item(cartaDeOro, 1)]);
  });

  it('con stock: sigue igual hasta el link', async () => {
    conStock({ [cartaDeOro.shopify_id]: 2 });
    sim.sofi.mockResolvedValue({ texto: '¡Claro!', accion: 'iniciar_checkout', metadata: { awaiting: '', pending_cart: carritoCarta() } });
    const { ultima } = await conversar(['Enviame el link', 'sí'], { historial: esperandoDatos(completos) });
    expect(ultima.accion).toBe('generar_link_pago');
    expect(llamadasStock.length).toBeGreaterThan(0);
  });

  it('si Shopify no responde, la venta no se frena', async () => {
    vi.stubEnv('SHOPIFY_STORE', 'tienda-prueba');
    vi.stubEnv('SHOPIFY_ACCESS_TOKEN', 'token-prueba');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
    const { ultima } = await conversar(['no, eso es todo'], { historial: [bot('¿Algo más?', { awaiting: 'carrito', pending_cart: [item(cartaDeOro)] })] });
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
  });
});

describe('Estado guardado de la conversación', () => {
  const carrito = [{ shopify_id: cartaDeOro.shopify_id, titulo: cartaDeOro.titulo, precio: cartaDeOro.precio, cantidad: 1 }];
  const estadoLink = { datos: { awaiting: 'link_enviado', pending_cart: carrito }, updated_at: new Date(Date.now() - 60_000).toISOString() };

  it('un recordatorio automático después del link ya no borra el paso ni el carrito', async () => {
    const historial = [
      bot('Aquí está tu link', { awaiting: 'link_enviado', pending_cart: carrito }),
      bot('⏰ Recordatorio de pago enviado automáticamente', { tipo_wa: 'template', awaiting: '' }),
    ];
    const r = await procesarMensajeBot('ya pagué', { ...contexto({ historial }), estado: estadoLink });
    expect(r.metadata?.awaiting).toBe('link_enviado');
    expect(r.metadata?.pending_cart).toHaveLength(1);
  });

  it('el mensaje de un asesor no hace que el bot olvide el carrito', async () => {
    const historial = [
      bot('¿Algo más?', { awaiting: 'carrito', pending_cart: carrito }),
      bot('Hola, soy Mateo del equipo', { enviado_por: 'agente' }),
    ];
    const estado = { datos: { awaiting: 'carrito', pending_cart: carrito }, updated_at: new Date(Date.now() - 60_000).toISOString() };
    const r = await procesarMensajeBot('no, eso es todo', { ...contexto({ historial }), estado });
    expect(r.metadata?.awaiting).toBe('datos_envio');
    expect(r.metadata?.pending_cart).toHaveLength(1);
  });

  it('sin estado guardado sigue leyendo el último mensaje del bot (como antes)', async () => {
    const r = await procesarMensajeBot('ya pagué', contexto({ historial: [bot('Link', { awaiting: 'link_enviado', pending_cart: carrito })] }));
    expect(r.metadata?.awaiting).toBe('link_enviado');
  });

  it('un paso de compra guardado hace más de 6 horas ya no atrapa al cliente', async () => {
    const viejo = { datos: { awaiting: 'cantidad', pending_product_id: cartaDeOro.shopify_id }, updated_at: new Date(Date.now() - 8 * 3_600_000).toISOString() };
    await procesarMensajeBot('hola', { ...contexto(), estado: viejo });
    expect(sim.sofi).toHaveBeenCalled();
  });
});

// En Colombia "cancelar" también es pagar (16 dic: "Cancelo mi pedido de tres botellas" con el comprobante)
describe('"Cancelar" en el sentido de pagar', () => {
  it.each(['lo cancelo por PSE', 'ya cancelé', 'cancelo con nequi', '¿cómo cancelo el valor?', 'cancelar el pedido con tarjeta'])('"%s" no anula nada', (t) => {
    expect(cancelarEsPagar(t)).toBe(true);
    expect(esCancelacion(t)).toBe(false);
  });

  it.each(['cancelar', 'cancela el pedido', 'quiero cancelar todo', 'anúlalo, ya cancelé con otro lado no'])('"%s" sí es cancelar', (t) => {
    expect(esCancelacion(t)).toBe(true);
  });

  it('dando los datos, "lo cancelo por PSE" no borra el pedido', async () => {
    const { ultima } = await conversar(['lo cancelo por PSE'], { historial: esperandoDatos({ nombre: 'Ana Gil', telefono: '3001234567' }) });
    expect(ultima.texto).not.toMatch(/cancelé tu pedido/);
    expect(ultima.metadata?.awaiting).toBe('datos_envio');
    expect(ultima.metadata?.pending_cart).toHaveLength(1);
  });

  it('"cancelar el pedido con tarjeta" fuera de un paso tampoco lo borra', async () => {
    const { ultima } = await conversar(['cancelar el pedido con tarjeta'], { historial: [bot('¿Algo más?', { awaiting: 'carrito', pending_cart: carritoCarta() })] });
    expect(ultima.texto).not.toMatch(/Pedido cancelado/);
  });
});
