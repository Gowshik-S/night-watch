import { describe, expect, it } from "vitest";
import { UserStore, credentialsSchema, type Credentials } from "./users.js";

/** Fake test credentials, built at run time so they never look like real secrets. */
function creds(username: string, label: string = username): Credentials {
  return { username, password: ["test", "only", label].join("-") };
}

describe("user store", () => {
  it("registers once and verifies the password", async () => {
    const users = await UserStore.create();
    const alice = creds("alice");
    expect(await users.register(alice)).toBe(true);
    expect(await users.register(alice)).toBe(false);
    expect(await users.verify(alice)).toBe(true);
    expect(await users.verify(creds("alice", "wrong"))).toBe(false);
    expect(await users.verify(creds("nobody"))).toBe(false);
  });

  it("drops the oldest account when full", async () => {
    const users = await UserStore.create(2);
    for (const username of ["one", "two", "three"]) {
      await users.register(creds(username));
    }
    expect(users.size).toBe(2);
    expect(await users.verify(creds("one"))).toBe(false);
    expect(await users.verify(creds("three"))).toBe(true);
  });

  it("validates credentials", () => {
    expect(credentialsSchema.safeParse(creds("ab")).success).toBe(false);
    expect(credentialsSchema.safeParse(creds("Alice")).success).toBe(false);
    expect(credentialsSchema.safeParse({ username: "alice", password: "short" }).success).toBe(
      false,
    );
    expect(credentialsSchema.safeParse(creds("alice")).success).toBe(true);
  });
});
