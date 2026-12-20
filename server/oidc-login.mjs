import * as oidc from "openid-client";
import { createHash, randomBytes } from "node:crypto";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const cookieName = "__Host-workspace-login";
export function authorizeIdentity(claims, ownerSub, ownerEmail) {
  if (claims?.sub !== ownerSub) throw Error("Account is not allowed");
  if (
    ownerEmail &&
    (claims.email_verified !== true ||
      typeof claims.email !== "string" ||
      claims.email.toLowerCase() !== ownerEmail.toLowerCase())
  )
    throw Error("Verified owner email is required");
  return { sub: ownerSub };
}
export class OidcLogin {
  constructor(env, store) {
    this.store = store;
    this.origin = new URL(env.WORKSPACE_ORIGIN).origin;
    this.issuer = new URL(env.WORKSPACE_OIDC_ISSUER);
    this.clientId = env.WORKSPACE_OIDC_CLIENT_ID;
    this.secret = env.WORKSPACE_OIDC_CLIENT_SECRET;
    this.owner = env.WORKSPACE_OIDC_OWNER_SUB;
    this.email = env.WORKSPACE_OIDC_OWNER_EMAIL || "";
    this.owners = new Map([[this.owner, this.email]]);
    for (const owner of JSON.parse(env.WORKSPACE_OIDC_OWNERS_JSON || "[]")) {
      if (typeof owner.sub !== "string" || !owner.sub)
        throw Error("Explicit owner identity required");
      this.owners.set(owner.sub, owner.email || "");
    }
    if (
      !this.origin.startsWith("https://") ||
      this.issuer.protocol !== "https:" ||
      !this.clientId ||
      !this.secret ||
      !this.owner
    )
      throw Error("HTTPS OIDC owner configuration is required");
    this.scope = digest(
      JSON.stringify([
        this.origin,
        this.issuer.href,
        this.clientId,
        this.owner,
        this.email.toLowerCase(),
      ]),
    );
  }
  async client() {
    if (!this.configuration)
      this.configuration = oidc
        .discovery(
          this.issuer,
          this.clientId,
          undefined,
          oidc.ClientSecretBasic(this.secret),
        )
        .catch((error) => {
          this.configuration = null;
          throw error;
        });
    return this.configuration;
  }
  async start() {
    this.store.pruneExpired("oidc");
    this.store.pruneExpired("session");
    const config = await this.client(),
      key = randomBytes(32).toString("base64url");
    const transaction = {
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      verifier: oidc.randomPKCECodeVerifier(),
      expires: Date.now() + 300000,
      scope: this.scope,
    };
    this.store.set("oidc:" + digest(key), transaction);
    const location = oidc.buildAuthorizationUrl(config, {
      response_type: "code",
      redirect_uri: this.origin + "/auth/callback",
      scope: "openid profile email",
      state: transaction.state,
      nonce: transaction.nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(
        transaction.verifier,
      ),
      code_challenge_method: "S256",
    }).href;
    return {
      location,
      cookie: `${cookieName}=${key}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300`,
    };
  }
  async finish(url, cookies) {
    if (url.origin !== this.origin || url.pathname !== "/auth/callback")
      throw Error("Invalid callback");
    const key =
      cookies
        .split(";")
        .map((x) => x.trim())
        .find((x) => x.startsWith(cookieName + "="))
        ?.slice(cookieName.length + 1) || "";
    const transaction = this.store.take("oidc:" + digest(key));
    if (
      !transaction ||
      transaction.scope !== this.scope ||
      transaction.expires < Date.now()
    )
      throw Error("Login expired or already used");
    const config = await this.client(),
      tokens = await oidc.authorizationCodeGrant(config, url, {
        pkceCodeVerifier: transaction.verifier,
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
        idTokenExpected: true,
      });
    const identity = tokens.claims();
    if (!identity) throw Error("Missing identity");
    const email = this.owners.get(identity.sub);
    if (email === undefined) throw Error("Account is not allowed");
    const claims =
      email &&
      (typeof identity.email !== "string" ||
        typeof identity.email_verified !== "boolean")
        ? await oidc.fetchUserInfo(config, tokens.access_token, identity.sub)
        : identity;
    return authorizeIdentity(claims, identity.sub, email);
  }
  clearCookie() {
    return `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  }
}
