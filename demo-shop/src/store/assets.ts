/** Static files the store pages use. All served from this origin: no CDNs, fonts or trackers. */

export interface Asset {
  readonly type: string;
  readonly body: string;
}

const CSS = `:root{--blue:#1f6feb;--blue-dark:#1849a9;--ink:#1d2433;--muted:#5b6475;--line:#e3e7ee;--bg:#f6f8fb;--card:#fff;--warn:#8a5a00;--warn-bg:#fff6e0;--error:#b42318;font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans",sans-serif;color:var(--ink);background:var(--bg)}
*{box-sizing:border-box}
body{margin:0;line-height:1.5}
a{color:var(--blue-dark)}
img,svg{max-width:100%}
.wrap{max-width:1080px;margin:0 auto;padding:0 16px}
.main{padding-top:24px;padding-bottom:48px;min-height:60vh}
.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.site-header{background:var(--card);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:1}
.header-row{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px;padding-top:10px;padding-bottom:10px}
.brand{display:flex;align-items:center;gap:8px;font-weight:700;font-size:1.25rem;color:var(--ink);text-decoration:none}
.search{display:flex;flex:1 1 260px;gap:6px}
.search input{flex:1;min-width:0}
.nav{display:flex;flex-wrap:wrap;gap:4px 16px}
.nav a{color:var(--ink);text-decoration:none;font-weight:500}
.nav a:hover{color:var(--blue)}
.test-badge{padding:2px 8px;border-radius:999px;background:var(--warn-bg);color:var(--warn);border:1px solid #f0d58c;font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.04em}
.badge{display:inline-block;min-width:1.4em;padding:0 6px;border-radius:999px;background:var(--blue);color:#fff;font-size:.8rem;text-align:center}
input,select,button{font:inherit}
input,select{padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:#fff;color:var(--ink)}
button,.button{display:inline-block;padding:8px 16px;border:0;border-radius:8px;background:var(--blue);color:#fff;font-weight:600;text-decoration:none;cursor:pointer}
button:hover,.button:hover{background:var(--blue-dark)}
.secondary{background:#e8eefb;color:var(--blue-dark)}
.secondary:hover{background:#d6e1f8}
button.small{padding:4px 10px;font-size:.9rem}
h1{font-size:1.8rem;margin:0 0 16px}
h2{font-size:1.3rem;margin:32px 0 12px}
.hero{background:linear-gradient(135deg,#e8f0ff,#fdf3e6);border-radius:16px;padding:32px 24px}
.hero h1{font-size:2rem}
.categories{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:12px}
.category{display:flex;flex-direction:column;gap:4px;padding:16px;border-radius:12px;color:var(--ink);text-decoration:none;border:1px solid var(--line)}
.category span:last-child{color:var(--muted);font-size:.9rem}
.category-icon{font-size:1.8rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:16px}
.card{display:flex;flex-direction:column;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px}
.card h3{font-size:1rem;margin:8px 0 4px}
.card-link{color:var(--ink);text-decoration:none}
.card form{margin-top:auto}
.tile{display:flex;align-items:center;justify-content:center;height:120px;border-radius:10px;font-size:3rem}
.tile.big{height:260px;font-size:6rem}
.tile-printing{background:#e3f1ff}
.tile-binding{background:#ece8ff}
.tile-college-work{background:#e4f7ec}
.tile-photos{background:#ffe6e1}
.tile-stationery{background:#fff1d6}
.price{font-weight:700;margin:4px 0 8px}
.price.big{font-size:1.5rem}
.product{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:32px}
.crumbs{font-size:.9rem;margin-bottom:12px;color:var(--muted)}
.filters{display:flex;flex-wrap:wrap;align-items:flex-end;gap:12px;margin-bottom:8px}
.filters label{display:flex;flex-direction:column;gap:4px;font-size:.9rem}
.stack{display:flex;flex-direction:column;gap:12px;align-items:flex-start}
.stack label{display:flex;flex-direction:column;gap:4px;width:100%}
.stack label.check{flex-direction:row;align-items:center}
.narrow{max-width:420px}
.inline{display:inline}
.muted{color:var(--muted)}
.empty{padding:24px;background:var(--card);border:1px dashed var(--line);border-radius:12px}
.panel{padding:16px;background:var(--card);border:1px solid var(--line);border-radius:12px}
.error{color:var(--error);font-weight:600}
.order-id{font-family:ui-monospace,Menlo,Consolas,monospace}
table.cart{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:12px}
table.cart th,table.cart td{padding:10px;border-bottom:1px solid var(--line);text-align:left}
table.cart input[type=number]{width:4.5em}
.checkout{margin-top:16px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px}
.site-footer{border-top:1px solid var(--line);background:var(--card);padding:20px 0;font-size:.9rem}
.footer-links{display:flex;flex-wrap:wrap;gap:16px;margin-bottom:8px}
.notice{margin:0;padding:8px 12px;border-radius:8px;background:var(--warn-bg);color:var(--warn)}
@media (max-width:640px){.product{grid-template-columns:1fr}.tile.big{height:180px}.hero h1{font-size:1.6rem}table.cart th:nth-child(2),table.cart td:nth-child(2){display:none}}
`;

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1f6feb"/><path d="M10 6h8l5 5v15H10z" fill="#fff"/><path d="M13 15h7M13 19h7M13 23h4" stroke="#1f6feb" stroke-width="1.8" stroke-linecap="round"/></svg>
`;

/** Uploads the PDF to /upload, then places a test print order with /orders. No external calls. */
const PRINT_JS = `"use strict";
(function () {
  var form = document.getElementById("print-form");
  var out = document.getElementById("print-result");
  if (!form || !out) return;
  function show(text) {
    out.textContent = text;
    out.hidden = false;
  }
  function value(id) {
    return document.getElementById(id).value;
  }
  function rupees(paise) {
    return "\\u20b9" + (paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  }
  async function send(path, type, body) {
    var res = await fetch(path, { method: "POST", headers: { "content-type": type }, body: body });
    if (!res.ok) throw res.status;
    return res.json();
  }
  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    var file = document.getElementById("print-file").files[0];
    if (!file) return show("Choose a PDF first.");
    show("Uploading...");
    try {
      var upload = await send("/upload", "application/pdf", file);
      var order = await send("/orders", "application/json", JSON.stringify({
        shop_id: value("print-shop"),
        pages: upload.pages,
        copies: Number(value("print-copies")),
        color: document.getElementById("print-color").checked,
        paper: value("print-paper"),
      }));
      show("Test order placed: " + upload.pages + " page(s), total " + rupees(order.total_cents) +
        ". Nothing is printed or charged.");
    } catch (status) {
      if (status === 415) show("That file is not a PDF.");
      else if (status === 413) show("That PDF is too large.");
      else show("The store could not take that file right now. Please try again.");
    }
  });
})();
`;

const ROBOTS = "User-agent: *\nDisallow: /cart\nDisallow: /checkout\nDisallow: /auth/\n";

/** Every static file by its path. */
export const ASSETS: Readonly<Record<string, Asset>> = {
  "/assets/site.css": { type: "text/css; charset=utf-8", body: CSS },
  "/assets/print.js": { type: "text/javascript; charset=utf-8", body: PRINT_JS },
  "/favicon.svg": { type: "image/svg+xml", body: FAVICON },
  "/favicon.ico": { type: "image/svg+xml", body: FAVICON },
  "/robots.txt": { type: "text/plain; charset=utf-8", body: ROBOTS },
};

/** Static files may be cached for a day; everything else is `no-store`. */
export function isCacheableAsset(path: string): boolean {
  return Object.hasOwn(ASSETS, path);
}
