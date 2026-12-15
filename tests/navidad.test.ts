// Navidad 2026: lo que Sofi dice de la fecha de entrega antes y después del
// domingo 20 de diciembre (fecha límite que pidió Mateo el 15 dic), y cómo
// atiende los botones del mensaje de Navidad.
import { describe, it, expect } from 'vitest';
import { textoTemporadaSofi } from '@/lib/temporada';

const hora = (iso: string) => new Date(iso);

describe('Sofi en Navidad', () => {
  it('hasta el domingo 20 (hora Colombia) promete la entrega para el 24', () => {
    const t = textoTemporadaSofi(hora('2026-12-21T04:30:00Z')); // 20 dic 11:30 p. m. en Colombia
    expect(t).toContain('hasta el domingo 20 de diciembre llega a tiempo para el 24');
    expect(t).not.toContain('Ya pasó la fecha');
    expect(textoTemporadaSofi(hora('2026-12-18T15:00:00Z'))).not.toContain('Ya pasó la fecha'); // el 18 todavía sí
  });

  it('desde el lunes 21 ya no promete el 24', () => {
    const t = textoTemporadaSofi(hora('2026-12-21T15:00:00Z'));
    expect(t).toContain('Ya pasó la fecha');
    expect(t).toContain('NO prometas que llega para Nochebuena');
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
