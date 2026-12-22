/**
 * No WhatsApp, celulares brasileiros antigos aparecem sem o nono dígito
 * (558199999999), mesmo que a pessoa informe com ele (5581999999999).
 */
function canonical(phone: string): string {
  return /^55\d{2}9\d{8}$/.test(phone) ? phone.slice(0, 4) + phone.slice(5) : phone;
}

/** Confere ALLOWED_PHONES, que limita com quem o bot fala. */
export function isAllowed(phone: string, allowed: "*" | string[]): boolean {
  return allowed === "*" || allowed.some((other) => samePhone(other, phone));
}

export function samePhone(a: string, b: string): boolean {
  return canonical(a) === canonical(b);
}
