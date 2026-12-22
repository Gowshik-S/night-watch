import type { FastifyReply, FastifyRequest } from "fastify";
import { credentialsSchema, type Credentials, type UserStore } from "../users.js";
import { signInBody, signUpBody, signedInBody, signedUpBody } from "./pages-info.js";
import { sendPage } from "./respond.js";

const INVALID_FORM =
  "Use a username of 3 to 32 characters (a-z, 0-9, dot, dash or underscore) and a password of 8 to 128 characters.";

/**
 * The submitted username when it is safe to show back (it matches the username rules), else "".
 * The password is never shown back or logged.
 */
export function shownUsername(body: unknown): string {
  if (typeof body !== "object" || body === null || !("username" in body)) return "";
  const parsed = credentialsSchema.shape.username.safeParse(body.username);
  return parsed.success ? parsed.data : "";
}

function credentialsFrom(body: unknown): Credentials | undefined {
  const parsed = credentialsSchema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

/** POST /auth/login from the sign-in form: the same checks and statuses as the JSON API. */
export async function loginForm(
  request: FastifyRequest,
  reply: FastifyReply,
  users: Pick<UserStore, "verify">,
): Promise<FastifyReply> {
  const credentials = credentialsFrom(request.body);
  const username = shownUsername(request.body);
  if (credentials === undefined)
    return sendPage(request, reply, "Sign in", signInBody({ username, error: INVALID_FORM }), 400);
  if (!(await users.verify(credentials))) {
    const error = "Wrong username or password.";
    return sendPage(request, reply, "Sign in", signInBody({ username, error }), 401);
  }
  return sendPage(request, reply, "Signed in", signedInBody(credentials.username));
}

/** POST /auth/register from the sign-up form: the same checks and statuses as the JSON API. */
export async function registerForm(
  request: FastifyRequest,
  reply: FastifyReply,
  users: UserStore,
): Promise<FastifyReply> {
  const credentials = credentialsFrom(request.body);
  const username = shownUsername(request.body);
  const title = "Create a test account";
  if (credentials === undefined)
    return sendPage(request, reply, title, signUpBody({ username, error: INVALID_FORM }), 400);
  if (!(await users.register(credentials))) {
    const error = "That username is taken. Please pick another.";
    return sendPage(request, reply, title, signUpBody({ username, error }), 409);
  }
  return sendPage(request, reply, "Account created", signedUpBody(credentials.username), 201);
}
