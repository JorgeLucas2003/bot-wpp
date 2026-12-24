// O painel de configuração do escritório: npm run painel
import { createPanel } from "./server.js";

const port = Number(process.env.PANEL_PORT || 3100);
const server = createPanel({ dir: process.cwd(), port });
try {
  // Só este computador: o painel não tem senha.
  await server.listen({ port, host: "127.0.0.1" });
  console.log(`Painel aberto. No navegador deste computador, entre em:\n\n  http://127.0.0.1:${port}\n\nPara fechar, Ctrl+C.`);
} catch (error) {
  const busy = (error as { code?: string }).code === "EADDRINUSE";
  console.error(busy ? `A porta ${port} já está em uso. O painel já está aberto em outra janela?` : (error as Error).message);
  process.exit(1);
}
