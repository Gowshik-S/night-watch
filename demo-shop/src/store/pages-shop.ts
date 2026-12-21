import type { Shop } from "../catalog.js";
import type { CartLine } from "./cart.js";
import { MAX_QTY, cartTotalPaise } from "./cart.js";
import { html, type SafeHtml } from "./html.js";
import { TEST_STATUSES } from "./orders.js";
import {
  CATEGORIES,
  MAX_QUERY_CHARS,
  findCategory,
  formatInr,
  type Category,
  type Product,
} from "./products.js";

function categoryIcon(product: Product): string {
  return findCategory(product.category)?.icon ?? "🛍️";
}

function addToCart(product: Product): SafeHtml {
  return html`<form method="post" action="/cart" class="inline">
    <input type="hidden" name="action" value="add" />
    <input type="hidden" name="product" value="${product.id}" />
    <button type="submit">Add to cart</button>
  </form>`;
}

function productCard(product: Product): SafeHtml {
  const href = `/product/${product.id}`;
  return html`<article class="card">
    <a class="card-link" href="${href}">
      <div class="tile tile-${product.category}" aria-hidden="true">${categoryIcon(product)}</div>
      <h3>${product.name}</h3>
    </a>
    <p class="price">${formatInr(product.pricePaise)}</p>
    ${addToCart(product)}
  </article>`;
}

function categoryCard(category: Category): SafeHtml {
  const href = `/catalogue?category=${category.id}`;
  return html`<a class="category tile-${category.id}" href="${href}">
    <span class="category-icon" aria-hidden="true">${category.icon}</span>
    <strong>${category.name}</strong>
    <span>${category.blurb}</span>
  </a>`;
}

export function homeBody(featured: readonly Product[]): SafeHtml {
  return html`<section class="hero">
      <h1>Print without the queue</h1>
      <p>
        Notes, assignments, lab records and project reports, printed for college students at student
        prices. This is a test copy: nothing is printed or charged.
      </p>
      <p>
        <a class="button" href="/print">Upload a document</a>
        <a class="button secondary" href="/catalogue">See prices</a>
      </p>
    </section>
    <section>
      <h2>How it works</h2>
      <ol class="steps">
        <li><strong>Upload</strong> your document as a PDF.</li>
        <li>
          <strong>Choose options</strong>: black-and-white or colour, copies, paper size and
          binding.
        </li>
        <li><strong>Collect on campus</strong> at the print point you picked.</li>
      </ol>
    </section>
    <section>
      <h2>Shop by category</h2>
      <div class="categories">${CATEGORIES.map(categoryCard)}</div>
    </section>
    <section>
      <h2>Featured this week</h2>
      <div class="grid">${featured.map(productCard)}</div>
    </section>`;
}

function categoryOption(selected: string | undefined) {
  return (category: Category): SafeHtml =>
    category.id === selected
      ? html`<option value="${category.id}" selected>${category.name}</option>`
      : html`<option value="${category.id}">${category.name}</option>`;
}

export interface CatalogueView {
  readonly query: string;
  readonly category: Category | undefined;
  readonly products: readonly Product[];
}

export function catalogueBody(view: CatalogueView): SafeHtml {
  const heading = view.category?.name ?? "All products";
  const count =
    view.products.length === 1 ? "1 product" : `${String(view.products.length)} products`;
  const results =
    view.products.length === 0
      ? html`<p class="empty">No products match your search. Try another word or category.</p>`
      : html`<div class="grid">${view.products.map(productCard)}</div>`;
  return html`<h1>${heading}</h1>
    <form class="filters" action="/catalogue" method="get">
      <label
        >Search <input name="q" type="search" maxlength="${MAX_QUERY_CHARS}" value="${view.query}"
      /></label>
      <label
        >Category
        <select name="category">
          <option value="">All categories</option>
          ${CATEGORIES.map(categoryOption(view.category?.id))}
        </select>
      </label>
      <button type="submit">Filter</button>
    </form>
    <p class="muted">${count}</p>
    ${results}`;
}

export function productBody(product: Product): SafeHtml {
  const category = findCategory(product.category);
  const categoryHref = `/catalogue?category=${product.category}`;
  return html`<nav class="crumbs" aria-label="Breadcrumb">
      <a href="/catalogue">Shop</a> / <a href="${categoryHref}">${category?.name}</a>
    </nav>
    <div class="product">
      <div class="tile big tile-${product.category}" aria-hidden="true">
        ${categoryIcon(product)}
      </div>
      <div>
        <h1>${product.name}</h1>
        <p class="price big">${formatInr(product.pricePaise)}</p>
        <p>${product.blurb}</p>
        <form method="post" action="/cart" class="stack">
          <input type="hidden" name="action" value="add" />
          <input type="hidden" name="product" value="${product.id}" />
          <label
            >Quantity <input name="qty" type="number" min="1" max="${MAX_QTY}" value="1"
          /></label>
          <button type="submit">Add to cart</button>
        </form>
        <p class="muted">
          Collect on campus. For a whole document, use <a href="/print">Print</a> and the pages are
          counted for you. Test orders are simulated.
        </p>
      </div>
    </div>`;
}

function cartRow(line: CartLine): SafeHtml {
  const href = `/product/${line.product.id}`;
  return html`<tr>
    <td><a href="${href}">${line.product.name}</a></td>
    <td>${formatInr(line.product.pricePaise)}</td>
    <td>
      <form method="post" action="/cart" class="inline">
        <input type="hidden" name="action" value="update" />
        <input type="hidden" name="product" value="${line.product.id}" />
        <label class="visually-hidden" for="qty-${line.product.id}">Quantity</label>
        <input
          id="qty-${line.product.id}"
          name="qty"
          type="number"
          min="0"
          max="${MAX_QTY}"
          value="${line.qty}"
        />
        <button type="submit" class="small">Update</button>
      </form>
    </td>
    <td>${formatInr(line.totalPaise)}</td>
    <td>
      <form method="post" action="/cart" class="inline">
        <input type="hidden" name="action" value="remove" />
        <input type="hidden" name="product" value="${line.product.id}" />
        <button type="submit" class="small secondary">Remove</button>
      </form>
    </td>
  </tr>`;
}

export function cartBody(lines: readonly CartLine[]): SafeHtml {
  if (lines.length === 0)
    return html`<h1>Your cart</h1>
      <p class="empty">Your cart is empty. <a href="/catalogue">Start shopping</a>.</p>`;
  return html`<h1>Your cart</h1>
    <table class="cart">
      <thead>
        <tr>
          <th>Product</th>
          <th>Price</th>
          <th>Quantity</th>
          <th>Total</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${lines.map(cartRow)}
      </tbody>
      <tfoot>
        <tr>
          <th colspan="3">Total</th>
          <th>${formatInr(cartTotalPaise(lines))}</th>
          <th></th>
        </tr>
      </tfoot>
    </table>
    <form method="post" action="/checkout" class="checkout">
      <p>
        This is a test store: placing an order charges nothing and nothing is delivered. There is no
        payment step.
      </p>
      <button type="submit">Place test order</button>
    </form>`;
}

export function orderPlacedBody(orderId: string, lines: readonly CartLine[]): SafeHtml {
  const trackHref = `/track?order=${orderId}`;
  return html`<h1>Test order placed</h1>
    <p>Your test order number is <strong class="order-id">${orderId}</strong>.</p>
    <p>
      Total ${formatInr(cartTotalPaise(lines))} for ${lines.length} product(s). Nothing was charged
      and nothing will be printed: this is a test copy of QuillPrint.
    </p>
    <p>
      <a class="button" href="${trackHref}">Track this order</a>
      <a class="button secondary" href="/catalogue">Keep shopping</a>
    </p>`;
}

export interface TrackView {
  readonly input: string;
  readonly orderId: string | undefined;
  readonly status: string | undefined;
}

export function trackBody(view: TrackView): SafeHtml {
  let result: SafeHtml | string = "";
  if (view.orderId !== undefined && view.status !== undefined)
    result = html`<div class="panel">
      <p>Order <strong class="order-id">${view.orderId}</strong>: ${view.status}.</p>
      <p class="muted">Test orders are not stored; this status is simulated.</p>
    </div>`;
  else if (view.input !== "")
    result = html`<p class="error">
      That does not look like an order number from this test copy (QP- followed by 8 letters or
      digits).
    </p>`;
  return html`<h1>Track your order</h1>
    <form action="/track" method="get" class="stack narrow">
      <label
        >Order number
        <input name="order" maxlength="32" placeholder="QP-XXXXXXXX" value="${view.input}" required
      /></label>
      <button type="submit">Track</button>
    </form>
    ${result}
    <p class="muted">Possible statuses: ${TEST_STATUSES.join(", ")}.</p>`;
}

function shopOption(shop: Shop): SafeHtml {
  const label = `${shop.name}, ${shop.city}: ${formatInr(shop.price_per_page_cents)} per page`;
  return html`<option value="${shop.id}">${label}</option>`;
}

export function printBody(shops: readonly Shop[]): SafeHtml {
  return html`<h1>Print your notes</h1>
    <p>
      Upload a PDF, choose your options and a print point on campus, then collect your copies. Test
      orders only: nothing is printed.
    </p>
    <form id="print-form" class="stack narrow">
      <label
        >PDF file <input id="print-file" type="file" accept="application/pdf" required
      /></label>
      <label
        >Print point
        <select id="print-shop">
          ${shops.map(shopOption)}
        </select></label
      >
      <label>Copies <input id="print-copies" type="number" min="1" max="500" value="1" /></label>
      <label
        >Paper
        <select id="print-paper">
          <option value="a4">A4</option>
          <option value="a3">A3</option>
          <option value="letter">Letter</option>
        </select></label
      >
      <label class="check"><input id="print-color" type="checkbox" /> Colour</label>
      <button type="submit">Upload and place test order</button>
    </form>
    <p id="print-result" class="panel" role="status" hidden></p>
    <script src="/assets/print.js" defer></script>`;
}
