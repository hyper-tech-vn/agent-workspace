import { test } from "node:test";
import assert from "node:assert/strict";
import { authorizeIdentity, OidcLogin } from "../server/oidc-login.mjs";
import { Store } from "../server/store.mjs";
test("OIDC retains an exact owner boundary and verified email; changing origin changes session scope", () => {
  const owner = "owner-sub",
    email = "owner@example.org";
  assert.deepEqual(
    authorizeIdentity(
      { sub: owner, email, email_verified: true },
      owner,
      email,
    ),
    { sub: owner },
  );
  for (const claims of [
    { sub: "other", email, email_verified: true },
    { sub: owner, email, email_verified: false },
    { sub: owner, email: "other@example.org", email_verified: true },
  ])
    assert.throws(() => authorizeIdentity(claims, owner, email));
  const store = new Store(":memory:"),
    env = {
      WORKSPACE_ORIGIN: "https://workspace.example.org",
      WORKSPACE_OIDC_ISSUER: "https://issuer.example.org",
      WORKSPACE_OIDC_CLIENT_ID: "fixture-client",
      WORKSPACE_OIDC_CLIENT_SECRET: "fixture-secret",
      WORKSPACE_OIDC_OWNER_SUB: owner,
      WORKSPACE_OIDC_OWNER_EMAIL: email,
    };
  try {
    const first = new OidcLogin(env, store),
      again = new OidcLogin({ ...env }, store),
      other = new OidcLogin(
        { ...env, WORKSPACE_ORIGIN: "https://other.example.org" },
        store,
      );
    assert.equal(first.scope, again.scope);
    assert.notEqual(first.scope, other.scope);
    assert.throws(
      () =>
        new OidcLogin(
          { ...env, WORKSPACE_ORIGIN: "http://workspace.example.org" },
          store,
        ),
    );
    store.set("single-use", { scope: first.scope });
    assert.deepEqual(store.take("single-use"), { scope: first.scope });
    assert.equal(store.take("single-use"), null);
  } finally {
    store.close();
  }
});
test("an absent, expired or cross-origin callback cannot reach token exchange", async () => {
  const store = new Store(":memory:");
  try {
    const login = new OidcLogin(
      {
        WORKSPACE_ORIGIN: "https://workspace.example.org",
        WORKSPACE_OIDC_ISSUER: "https://issuer.example.org",
        WORKSPACE_OIDC_CLIENT_ID: "fixture-client",
        WORKSPACE_OIDC_CLIENT_SECRET: "fixture-secret",
        WORKSPACE_OIDC_OWNER_SUB: "owner",
      },
      store,
    );
    await assert.rejects(
      login.finish(new URL("https://other.example.org/auth/callback"), ""),
      /Invalid callback/,
    );
    await assert.rejects(
      login.finish(new URL("https://workspace.example.org/auth/callback"), ""),
      /expired or already used/,
    );
  } finally {
    store.close();
  }
});
