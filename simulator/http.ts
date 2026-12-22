import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";

export async function readText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}

export async function readJson(req: IncomingMessage): Promise<any> {
  return JSON.parse((await readText(req)) || "{}");
}

export async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
