import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const pageHeaders = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
};

export function demoAccess() {
  // A per-process browser guard, not authentication. A local client can read
  // the page, but a bare resource load cannot subscribe or start inference.
  const ticket = randomUUID();
  return {
    page: (html: string) => html.replace("{{start-ticket}}", ticket),
    allowEvents(req: Pick<IncomingMessage, "method" | "headers">, target: URL) {
      const { host, origin, "sec-fetch-site": site } = req.headers;
      return req.method === "GET" && !!host && target.searchParams.get("ticket") === ticket &&
        (site === undefined || site === "same-origin") &&
        (origin === undefined || origin === `http://${host.replace(/:80$/, "")}`);
    },
  };
}
