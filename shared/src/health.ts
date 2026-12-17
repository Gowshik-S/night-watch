import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface HealthStatus {
  readonly service: string;
  readonly status: "ok";
}

export function healthStatus(service: string): HealthStatus {
  return { service, status: "ok" };
}

/** Why a service is unhealthy, or undefined while it is healthy. */
export type HealthCheck = () => string | undefined;

/**
 * A minimal HTTP server that answers `GET /health`: 200 while `check` finds nothing wrong, 503 with
 * the reason once it does (so Docker's health check turns red). Later phases replace it with
 * Fastify apps.
 */
export function createHealthServer(service: string, check: HealthCheck = () => undefined): Server {
  return createServer((req, res) => {
    const found = req.method === "GET" && req.url === "/health";
    const problem = found ? check() : undefined;
    let status = 404;
    if (found) status = problem === undefined ? 200 : 503;
    res.writeHead(status, { "content-type": "application/json" });
    let body: unknown = { error: "not_found" };
    if (found)
      body =
        problem === undefined ? healthStatus(service) : { service, status: "failing", problem };
    res.end(JSON.stringify(body));
  });
}

export async function startHealthServer(
  service: string,
  port: number,
  host = "0.0.0.0",
  check?: HealthCheck,
): Promise<Server> {
  const server = createHealthServer(service, check);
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
