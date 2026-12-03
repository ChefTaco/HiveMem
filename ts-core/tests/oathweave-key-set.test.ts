// The key set HiveMem fetches from OATHWEAVE_JWKS_URL: read with a size bound and checked to be a
// key set before any token is verified against it. An oversized or malformed answer never
// verifies a token; the request is refused as any other unverifiable identity.
import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { OATHWEAVE_JWKS_MAX_BYTES, isOathweaveError } from "@hivemagnus/hive-common/oathweave";
import { createHiveMemHandler } from "../src/server.js";
import { createOathweaveServiceVerifier, createOathweaveVerifier } from "../src/identity.js";
import { InMemoryHiveMemStore } from "../src/store.js";
import type { AuthPrincipal } from "../src/types.js";

const operator: AuthPrincipal = { agentId: "synthetic-operator", scopes: ["*"], rawClaims: { role: "admin" } };
const config = {
  issuer: "https://identity.example.com",
  jwksUrl: "https://identity.example.com/jwks",
  userinfoUrl: "https://identity.example.com/userinfo",
  audience: "hivemem",
};
const serviceIssuer = "oathweave-fake-installation";

async function fixture() {
  const keys = await generateKeyPair("RS256");
  const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "fake-kid", alg: "RS256", use: "sig" }] };
  const state = { answer: (): Response => Response.json(jwks), requests: [] as string[] };
  /** The identity service: the key set as `state.answer` gives it, and a userinfo that confirms the session. */
  const identityService = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    state.requests.push(url);
    if (url === config.jwksUrl) return state.answer();
    if (url === config.userinfoUrl) return Response.json({ sub: "fake-user", name: "Test User" });
    throw new Error("Unexpected outbound request to " + url);
  }) as typeof fetch;
  const sign = (claims: Record<string, unknown>, subject: string, issuer: string) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "fake-kid" })
      .setSubject(subject)
      .setIssuer(issuer)
      .setAudience("hivemem")
      .setJti("fake-jti-" + Math.random().toString(16).slice(2))
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(keys.privateKey);
  const userToken = () => sign({ actorType: "USER", sessionId: "fake-session", clientId: "hivexui-hivemem", roles: [], permissions: ["hivemem:memories:read"] }, "fake-user", config.issuer);
  const serviceToken = () => sign({ actorType: "SERVICE_ACCOUNT", clientId: "fake-model-gateway", clientName: "fake-model-gateway", token_type: "access", roles: [], permissions: ["hivemem:admin:all"] }, "fake-model-gateway", serviceIssuer);
  // A valid key set that is larger than the verifier reads, then three answers that are no key set.
  const oversized = JSON.stringify({ ...jwks, padding: "x".repeat(OATHWEAVE_JWKS_MAX_BYTES) });
  const refused: Array<[string, () => Response]> = [
    ["oversized", () => new Response(oversized, { headers: { "content-type": "application/json" } })],
    ["not JSON", () => new Response("<html>Bad gateway</html>", { headers: { "content-type": "text/html" } })],
    ["keys that are no list", () => Response.json({ keys: "none" })],
    ["a list of non-keys", () => Response.json({ keys: ["not-a-key"] })],
  ];
  return { jwks, state, identityService, userToken, serviceToken, refused };
}

test("user and service verifiers refuse an oversized or malformed key set as keys unavailable, and verify against a normal one", async () => {
  const { jwks, state, identityService, userToken, serviceToken, refused } = await fixture();
  for (const [name, answer] of refused) {
    // A verifier of its own for each answer, so none holds keys from an earlier fetch.
    const verifyUser = createOathweaveVerifier(config, { fetch: identityService, sessionCacheMs: 0 });
    const verifyService = createOathweaveServiceVerifier({ issuers: [serviceIssuer], audience: "hivemem", jwksUrl: config.jwksUrl }, undefined, { fetch: identityService });
    state.answer = answer;
    state.requests.length = 0;
    for (const attempt of [async () => verifyUser(await userToken()), async () => verifyService(await serviceToken())]) {
      await assert.rejects(attempt, (error: unknown) => {
        assert(isOathweaveError(error), name);
        assert.equal(error.reason, "jwks_unavailable", name);
        assert.equal(error.status, 503, name);
        return true;
      });
    }
    // Only the key set was asked for: the bearer was never sent on to the session check.
    assert.deepEqual([...new Set(state.requests)], [config.jwksUrl], name);
  }
  state.answer = () => Response.json(jwks);
  const user = await createOathweaveVerifier(config, { fetch: identityService, sessionCacheMs: 0 })(await userToken());
  assert.equal(user.subject, "fake-user");
  const service = await createOathweaveServiceVerifier({ issuers: [serviceIssuer], audience: "hivemem", jwksUrl: config.jwksUrl }, undefined, { fetch: identityService })(await serviceToken());
  assert.equal(service.clientId, "fake-model-gateway");
});

test("HTTP answers 401 to user and service tokens while the key set is refused, and serves them once it is valid", async () => {
  const { jwks, state, identityService, userToken, serviceToken, refused } = await fixture();
  const store = new InMemoryHiveMemStore();
  store.registerAgent(operator, { agent_id: "existing-agent", display_name: "Synthetic existing agent" }, "obviously-fake-native-token");
  const handler = createHiveMemHandler({
    store,
    jwtSecret: "f".repeat(64),
    oathweaveAccountLinks: [{ issuer: config.issuer, subject: "fake-user", localId: "existing-agent" }],
    oathweaveServiceLinks: [{ issuer: serviceIssuer, clientId: "fake-model-gateway", localId: "fake-router", scopes: ["admin:all"] }],
    verifyOathweave: createOathweaveVerifier(config, { fetch: identityService, sessionCacheMs: 0 }),
    verifyOathweaveService: createOathweaveServiceVerifier({ issuers: [serviceIssuer], audience: "hivemem", jwksUrl: config.jwksUrl }, undefined, { fetch: identityService }),
  });
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const call = async (path: string, token: string) => {
    const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + token } });
    return { status: response.status, body: await response.text() };
  };
  try {
    // Neither verifier holds keys yet, so every request fetches the key set.
    for (const [name, answer] of refused) {
      state.answer = answer;
      const user = await call("/v1/memories/browse", await userToken());
      assert.equal(user.status, 401, name);
      assert.match(user.body, /Invalid or revoked identity session/u, name);
      const service = await call("/v1/agents", await serviceToken());
      assert.equal(service.status, 401, name);
      assert.match(service.body, /Invalid service identity token/u, name);
      for (const body of [user.body, service.body]) assert.doesNotMatch(body, /jwks|stack|\bat .*\.js/iu, name);
    }
    state.answer = () => Response.json(jwks);
    assert.equal((await call("/v1/memories/browse", await userToken())).status, 200);
    assert.equal((await call("/v1/agents", await serviceToken())).status, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});
