import { createRequire } from "node:module";

interface QrCode {
  addData(text: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, column: number): boolean;
}

// O mesmo gerador que desenha o QR code no terminal.
const require = createRequire(import.meta.url);
const Qr = require("qrcode-terminal/vendor/QRCode") as new (type: number, level: number) => QrCode;
const { L } = require("qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel") as { L: number };

const MARGIN = 4; // o mínimo para o celular achar o código

/** Um desenho só: cada quadrado escuro é um pedaço do mesmo traço. */
export function qrCodeSvg(text: string): string {
  const qr = new Qr(-1, L);
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  let path = "";
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      if (qr.isDark(row, column)) path += `M${column + MARGIN} ${row + MARGIN}h1v1h-1z`;
    }
  }
  const side = size + 2 * MARGIN;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${side}v${side}H0z"/><path d="${path}"/></svg>`;
}
