import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface HealthStatus {
  readonly service: string;
  readonly status: "ok";
}

export function healthStatus(service: string): HealthStatus {
  return { service, status: "ok" };
}

/** A minimal HTTP server that answers `GET /health`. Later phases replace it with Fastify apps. */
export function createHealthServer(service: string): Server {
  return createServer((req, res) => {
    const found = req.method === "GET" && req.url === "/health";
    res.writeHead(found ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(found ? healthStatus(service) : { error: "not_found" }));
  });
}

export async function startHealthServer(
  service: string,
  port: number,
  host = "0.0.0.0",
): Promise<Server> {
  const server = createHealthServer(service);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}

export function listeningPort(server: Server): number {
  return (server.address() as AddressInfo).port;
}

/** Closes the server when one of the signals arrives, and stops listening for them once closed. */
export function closeOnSignals(
  server: Server,
  signals: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"],
): void {
  const stop = (): void => {
    server.close();
  };
  for (const signal of signals) process.once(signal, stop);
  server.once("close", () => {
    for (const signal of signals) process.off(signal, stop);
  });
}
