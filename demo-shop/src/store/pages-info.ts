import { html, type SafeHtml } from "./html.js";

export const ABOUT_BODY = html`<h1>About this test copy</h1>
  <p>
    This site is a test copy of QuillPrint, a zero-touch printing service for college students, used
    to show Night Watch guarding a live server: Night Watch is a set of software agents that tell
    attacks from real rushes of students, slow down or trap attackers and write a morning report.
    The real QuillPrint is not hosted here, and none of its code, data or customers are used: every
    product, price and order on this site is made up, and nothing is printed, charged or delivered.
  </p>`;

export const CONTACT_BODY = html`<h1>Contact</h1>
  <p>
    This is a test copy of QuillPrint, so there is no support desk, phone line or inbox to write to,
    and no order needs support: test orders are never charged or delivered.
  </p>
  <p>
    If you reached this site by accident, you can simply close the page. Please do not send personal
    details anywhere on this site.
  </p>`;

export const PRIVACY_BODY = html`<h1>Privacy</h1>
  <p>
    This is a test copy of QuillPrint run by Night Watch. We ask you not to enter real personal or
    payment details, and the site never asks for them: there is no payment form, and sign-up needs
    only a made-up username and password.
  </p>
  <h2>What is recorded</h2>
  <ul>
    <li>
      For every request: the time, the page asked for (without its query), the response status and
      size, how long it took, and a rough browser or script label from your user agent.
    </li>
    <li>
      Instead of your network address, the store records a pseudonymous ID derived from it. The web
      server in front of the store keeps its own access log, including addresses, to run the site.
    </li>
    <li>
      Passwords are stored only as salted hashes in memory and are lost when the store restarts.
      Form contents are never logged.
    </li>
    <li>Your cart is kept in a cookie in your browser, holding only product IDs and quantities.</li>
  </ul>
  <h2>Why</h2>
  <p>
    The request records let the Night Watch agents spot attacks such as password guessing or floods,
    and write a report about the night. Records are kept on the test server only for as long as the
    project needs them.
  </p>`;

export const TERMS_BODY = html`<h1>Terms</h1>
  <p>This is a test copy of QuillPrint run by Night Watch. By using it you accept that:</p>
  <ul>
    <li>
      No product or service is for sale. Prices and orders are not real, nothing is charged and
      nothing is printed or delivered.
    </li>
    <li>
      The site may slow down, block or redirect visitors whose traffic looks like an attack, and may
      be offline at any time.
    </li>
    <li>You will not enter real personal, payment or identity details.</li>
    <li>
      Automated traffic against this site is recorded and may appear, without network addresses, in
      the project's reports.
    </li>
  </ul>`;

export interface AuthFormView {
  readonly username?: string;
  readonly error?: string;
}

function errorLine(error: string | undefined): SafeHtml | string {
  return error === undefined ? "" : html`<p class="error" role="alert">${error}</p>`;
}

const USERNAME_HINT =
  "3 to 32 characters: a-z, 0-9, dot, dash or underscore. Do not use your real name.";

export function signInBody(view: AuthFormView = {}): SafeHtml {
  return html`<h1>Sign in</h1>
    ${errorLine(view.error)}
    <form method="post" action="/auth/login" class="stack narrow">
      <label
        >Username
        <input
          name="username"
          autocomplete="username"
          pattern="[a-z0-9_.\\-]{3,32}"
          value="${view.username ?? ""}"
          required
      /></label>
      <label
        >Password
        <input
          name="password"
          type="password"
          autocomplete="current-password"
          minlength="8"
          maxlength="128"
          required
      /></label>
      <button type="submit">Sign in</button>
    </form>
    <p>New here? <a href="/signup">Create a test account</a>.</p>`;
}

export function signUpBody(view: AuthFormView = {}): SafeHtml {
  return html`<h1>Create a test account</h1>
    <p class="muted">
      No email address is needed and none is ever sent. Pick a made-up username and a password you
      use nowhere else.
    </p>
    ${errorLine(view.error)}
    <form method="post" action="/auth/register" class="stack narrow">
      <label
        >Username
        <input
          name="username"
          autocomplete="username"
          pattern="[a-z0-9_.\\-]{3,32}"
          value="${view.username ?? ""}"
          required
      /></label>
      <small class="muted">${USERNAME_HINT}</small>
      <label
        >Password
        <input
          name="password"
          type="password"
          autocomplete="new-password"
          minlength="8"
          maxlength="128"
          required
      /></label>
      <button type="submit">Create account</button>
    </form>
    <p>Already have one? <a href="/signin">Sign in</a>.</p>`;
}

export function signedInBody(username: string): SafeHtml {
  return html`<h1>Welcome back, ${username}</h1>
    <p>
      You are signed in to a test account. Test accounts are kept in memory only and disappear when
      the store restarts.
    </p>
    <p><a class="button" href="/catalogue">Continue shopping</a></p>`;
}

export function signedUpBody(username: string): SafeHtml {
  return html`<h1>Account created</h1>
    <p>Your test account <strong>${username}</strong> is ready. No email was sent.</p>
    <p><a class="button" href="/signin">Sign in</a></p>`;
}

export const NOT_FOUND_BODY = html`<h1>Page not found</h1>
  <p>We could not find that page. It may have moved, or the link may be mistyped.</p>
  <p>
    <a class="button" href="/">Go to the home page</a>
    <a class="button secondary" href="/catalogue">Browse the catalogue</a>
  </p>`;

const ERROR_MESSAGES: Readonly<Record<number, string>> = {
  400: "Something in that form was not right. Please check it and try again.",
  413: "That was too large for the store to accept.",
  415: "The store could not read that request.",
  429: "Too many requests. Please wait a moment and try again.",
  503: "The store is busy right now. Please try again in a moment.",
};

export function errorBodyHtml(status: number): SafeHtml {
  const message = ERROR_MESSAGES[status] ?? "Something went wrong on our side. Please try again.";
  return html`<h1>Sorry</h1>
    <p>${message}</p>
    <p><a class="button" href="/">Go to the home page</a></p>`;
}
