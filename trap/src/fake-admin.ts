/**
 * The fake admin app's pages and data. Everything here is made up on the spot: `.invalid` e-mail
 * addresses that can never be delivered, invented order numbers, and a session token nothing checks.
 * The trap has no access to the real shop, so it has nothing real to show.
 */
export interface FakeAnswer {
  readonly status: number;
  readonly type: string;
  readonly body: string;
}

const HTML = "text/html; charset=utf-8";
const JSON_TYPE = "application/json; charset=utf-8";

export const LOGIN_PAGE = `<!doctype html>
<html><head><title>Print Shop Admin</title></head>
<body><h1>Print Shop Admin</h1>
<form method="post" action="/admin/login">
<label>Username <input name="username"></label>
<label>Password <input name="password" type="password"></label>
<button type="submit">Sign in</button></form></body></html>
`;

export const NOT_FOUND_PAGE = `<!doctype html>
<html><head><title>404 Not Found</title></head><body><h1>Not Found</h1></body></html>
`;

const ROLES = ["owner", "manager", "staff", "staff"] as const;
const STATUSES = ["received", "printing", "ready", "collected"] as const;

const pad = (n: number): string => String(n).padStart(2, "0");

export interface FakeUser {
  readonly id: number;
  readonly username: string;
  readonly email: string;
  readonly role: string;
}

export interface FakeOrder {
  readonly id: string;
  readonly customer: string;
  readonly pages: number;
  readonly total_cents: number;
  readonly status: string;
}

export function fakeUsers(count = 8): FakeUser[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    username: `staff${pad(i + 1)}`,
    email: `staff${pad(i + 1)}@print.example.invalid`,
    role: ROLES[i % ROLES.length] ?? "staff",
  }));
}

export function fakeOrders(count = 12): FakeOrder[] {
  return Array.from({ length: count }, (_, i) => {
    const pages = ((i * 7) % 40) + 1;
    return {
      id: `ord-${String(1001 + i)}`,
      customer: `customer${pad(((i * 5) % 30) + 1)}@mail.example.invalid`,
      pages,
      total_cents: pages * 12 + 150,
      status: STATUSES[i % STATUSES.length] ?? "received",
    };
  });
}

function exportCsv(): string {
  const rows = fakeOrders().map(
    (o) => `${o.id},${o.customer},${String(o.pages)},${String(o.total_cents)},${o.status}`,
  );
  return `id,customer,pages,total_cents,status\n${rows.join("\n")}\n`;
}

const LOGIN_WORDS = /login|signin|sign-in|auth|wp-admin|phpmyadmin|administrator|admin/i;

/** The answer for one request, from its method and path alone (query ignored). Pure. */
export function fakeAnswer(method: string, url: string): FakeAnswer {
  const path = (url.split("?", 1)[0] ?? "/").toLowerCase();
  if (path.includes("export"))
    return { status: 200, type: "text/csv; charset=utf-8", body: exportCsv() };
  if (/dashboard|\/api\/|users|orders/.test(path))
    return {
      status: 200,
      type: JSON_TYPE,
      body: JSON.stringify({
        shop: "Print Shop",
        users: fakeUsers(),
        orders: fakeOrders(),
        revenue_cents_today: 48_210,
      }),
    };
  if (method === "POST" && (LOGIN_WORDS.test(path) || path === "/"))
    return {
      status: 200,
      type: JSON_TYPE,
      body: JSON.stringify({ ok: true, redirect: "/admin/dashboard", session: "s-0000-demo" }),
    };
  if (path === "/" || LOGIN_WORDS.test(path) || path.endsWith(".php"))
    return { status: 200, type: HTML, body: LOGIN_PAGE };
  return { status: 404, type: HTML, body: NOT_FOUND_PAGE };
}
