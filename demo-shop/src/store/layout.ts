import { html, trusted, type SafeHtml } from "./html.js";

export const STORE_NAME = "QuillPrint";
/** The start of every page title: the site is a test copy, never the real QuillPrint. */
export const SITE_TITLE = `${STORE_NAME} (test copy)`;

/** Shown on every page: real people may find this site. */
export const FOOTER_NOTICE =
  "This is a test copy of QuillPrint run by Night Watch. Products, prices and orders are not real; please do not enter real personal or payment details.";

export interface PageOptions {
  readonly title: string;
  readonly body: SafeHtml;
  /** Items in the cart, shown next to the cart link. */
  readonly cartCount: number;
  readonly description?: string;
}

/** A plain page glyph drawn for this test copy (not a QuillPrint logo). */
const LOGO = trusted(
  '<svg class="logo" viewBox="0 0 32 32" width="28" height="28" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#1f6feb"/><path d="M10 6h8l5 5v15H10z" fill="#fff"/><path d="M13 15h7M13 19h7M13 23h4" stroke="#1f6feb" stroke-width="1.8" stroke-linecap="round"/></svg>',
);

function header(cartCount: number): SafeHtml {
  const count = cartCount > 0 ? html`<span class="badge">${cartCount}</span>` : "";
  return html`<header class="site-header">
    <div class="wrap header-row">
      <a class="brand" href="/"
        >${LOGO}<span>${STORE_NAME}</span><span class="test-badge">Test copy</span></a
      >
      <form class="search" action="/catalogue" method="get" role="search">
        <label class="visually-hidden" for="q">Search products</label>
        <input
          id="q"
          name="q"
          type="search"
          maxlength="64"
          placeholder="Search binding, lab records..."
        />
        <button type="submit">Search</button>
      </form>
      <nav class="nav" aria-label="Main">
        <a href="/catalogue">Shop</a>
        <a href="/print">Print</a>
        <a href="/track">Track order</a>
        <a href="/signin">Sign in</a>
        <a href="/cart">Cart ${count}</a>
      </nav>
    </div>
  </header>`;
}

const FOOTER = html`<footer class="site-footer">
  <div class="wrap">
    <nav class="footer-links" aria-label="Store information">
      <a href="/about">About</a>
      <a href="/contact">Contact</a>
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
    </nav>
    <p class="notice">${FOOTER_NOTICE}</p>
  </div>
</footer>`;

/** A whole page: head, header, the page body and the footer notice. */
export function page(options: PageOptions): string {
  const title = options.title === STORE_NAME ? SITE_TITLE : `${SITE_TITLE} | ${options.title}`;
  const description =
    options.description ??
    "QuillPrint (test copy): upload a document, choose print options and collect on campus.";
  return html`<!doctype html>
    <html lang="en-IN">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
        <meta name="description" content="${description}" />
        <meta name="robots" content="noindex" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="stylesheet" href="/assets/site.css" />
      </head>
      <body>
        ${header(options.cartCount)}
        <main class="wrap main">${options.body}</main>
        ${FOOTER}
      </body>
    </html> `.value;
}
