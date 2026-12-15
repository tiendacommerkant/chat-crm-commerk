// Navidad 2026: lo que Sofi dice de la fecha de entrega antes y después del
// martes 22 de diciembre (regla de Operaciones que dio Mateo el 15 dic: lo
// pagado hasta el 22 llega a más tardar el 24 en la tarde; el 23 y el 24 no se
// asegura), y cómo atiende los botones del mensaje de Navidad.
import { describe, it, expect } from 'vitest';
import { textoTemporadaSofi } from '@/lib/temporada';

const hora = (iso: string) => new Date(iso);

describe('Sofi en Navidad', () => {
  it('hasta el martes 22 (hora Colombia) promete la entrega a más tardar el 24 en la tarde', () => {
    const t = textoTemporadaSofi(hora('2026-12-23T04:30:00Z')); // 22 dic 11:30 p. m. en Colombia
    expect(t).toContain('hasta el martes 22 de diciembre llega a más tardar el 24 en la tarde');
    expect(t).not.toContain('Ya pasó la fecha');
    expect(textoTemporadaSofi(hora('2026-12-21T15:00:00Z'))).not.toContain('Ya pasó la fecha'); // el lunes 21 todavía sí
  });

  it('desde el miércoles 23 ya no promete el 24', () => {
    const t = textoTemporadaSofi(hora('2026-12-23T15:00:00Z'));
    expect(t).toContain('Ya pasó la fecha');
    expect(t).toContain('NO prometas que llega para Nochebuena');
    expect(t).toContain('los pedidos del 23 y el 24 no tienen entrega asegurada');
  });

  it('sabe atender "Ayúdame a elegir" y "Pedir a Sofi: <producto>", con tono navideño', () => {
    const t = textoTemporadaSofi(hora('2026-12-16T16:00:00Z'));
    expect(t).toContain('"Ayúdame a elegir"');
    expect(t).toContain('"Pedir a Sofi: <producto>"');
    expect(t).toContain('nada de amor y amistad');
    expect(t).toContain('NO es venta empresarial');
  });

  it('después del 24 no dice nada de Navidad', () => {
    expect(textoTemporadaSofi(hora('2026-12-26T15:00:00Z'))).not.toContain('Navidad:');
  });
});
