import { createHmac, randomBytes } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  LOCAL_SECRET_PROOF_HEADER,
  LOCAL_SECRET_PROOF_NONCE_HEADER,
  LOCAL_SECRET_PROOF_V2_HEADER,
  LOCAL_SECRET_RUN_HEADER,
  answerLocalSecretChallenge,
  localSecretProof,
  localSecretProofV2,
  localSecretRunId,
  localSecretRunToken,
  type LocalSecretChallengeAnswer,
} from "../auth/local-secret-proof.js";
import { healthRoutes } from "../routes/health.js";
import { assertListenPortKeepsAppKeySafe } from "../startup-refusals.js";

vi.mock("../dev-server-status.js", () => ({
  readPersistedDevServerStatus: vi.fn(() => undefined),
  toDevServerHealthStatus: vi.fn(),
}));

const SECRET = "a".repeat(48);

function createApp(answer?: (nonce: string | undefined) => LocalSecretChallengeAnswer | null) {
  const app = express();
  const db = { execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]) } as unknown as Db;
  app.use(
    "/health",
    healthRoutes(db, {
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
      localSecretRequired: Boolean(answer),
      authReady: true,
      companyDeletionEnabled: true,
      answerLocalSecretChallenge: answer,
    }),
  );
  return app;
}

describe("local secret proof", () => {
  it("is the HMAC the Android app computes: key = app key, message names version, port and challenge", () => {
    const nonce = "0123456789abcdef0123456789abcdef";
    const expected = createHmac("sha256", SECRET).update(`automa-local-secret-proof:v1:3100:${nonce}`).digest("hex");
    expect(localSecretProof(SECRET, 3100, nonce)).toBe(expected);
  });

  it("differs by port, so an answer from a server on another port is no proof for this one", () => {
    const nonce = randomBytes(32).toString("hex");
    expect(localSecretProof(SECRET, 3100, nonce)).not.toBe(localSecretProof(SECRET, 3101, nonce));
  });

  it("answers only a well-formed challenge on a server that has a key and a port", () => {
    const nonce = randomBytes(32).toString("hex");
    const run = localSecretRunId();
    const answer = { proof: localSecretProof(SECRET, 3100, nonce), proofV2: localSecretProofV2(SECRET, 3100, nonce, run), runId: run };
    expect(answerLocalSecretChallenge(SECRET, 3100, nonce)).toEqual(answer);
    // Uppercase or padded hex is the same challenge.
    expect(answerLocalSecretChallenge(SECRET, 3100, ` ${nonce.toUpperCase()} `)).toEqual(answer);
    expect(answerLocalSecretChallenge(null, 3100, nonce)).toBeNull();
    expect(answerLocalSecretChallenge(SECRET, 0, nonce)).toBeNull();
    expect(answerLocalSecretChallenge(SECRET, 3100, undefined)).toBeNull();
    expect(answerLocalSecretChallenge(SECRET, 3100, "short")).toBeNull();
    expect(answerLocalSecretChallenge(SECRET, 3100, "zz".repeat(20))).toBeNull();
    expect(answerLocalSecretChallenge(SECRET, 3100, "ab".repeat(65))).toBeNull();
  });
});

// The Android app computes the same values (ServerConfigProofTest uses these exact ones).
describe("the values the app computes", () => {
  const nonce = "0123456789abcdef0123456789abcdef";
  const run = "00112233445566778899aabbccddeeff";

  it("match fixed examples, shared with the app's tests", () => {
    expect(localSecretProof(SECRET, 3100, nonce)).toBe("47d9d1bb3db95b634b4a79836243e09d31a5567cdfa445d871b81416ba73d857");
    expect(localSecretProofV2(SECRET, 3100, nonce, run)).toBe("9a7241bbe501468182dbb934d084f31367e6a2c23af7f5c8d5143e1383c6f34f");
    expect(localSecretRunToken(SECRET, run)).toBe("run1.6d98ef852feb8b7f78decd64197f9fcc50002bd3ff94fe173e3c8aead75eea7f");
  });

  it("tie the second answer and the token to the run, so another run's are no use", () => {
    const other = "ffeeddccbbaa99887766554433221100";
    expect(localSecretProofV2(SECRET, 3100, nonce, run)).not.toBe(localSecretProofV2(SECRET, 3100, nonce, other));
    expect(localSecretRunToken(SECRET, run)).not.toBe(localSecretRunToken(SECRET, other));
    // A run id is new at every start of the server: 32 hex characters, never the key.
    expect(localSecretRunId()).toMatch(/^[0-9a-f]{32}$/);
    expect(localSecretRunToken(SECRET, run)).not.toContain(SECRET);
  });
});

describe("GET /health with a challenge", () => {
  it("answers the challenge in a header (not cached) when the server holds a key", async () => {
    const app = createApp((nonce) => answerLocalSecretChallenge(SECRET, 3100, nonce));
    const nonce = randomBytes(32).toString("hex");
    const res = await request(app).get("/health").set(LOCAL_SECRET_PROOF_NONCE_HEADER, nonce);
    expect(res.status).toBe(200);
    expect(res.headers[LOCAL_SECRET_PROOF_HEADER]).toBe(localSecretProof(SECRET, 3100, nonce));
    // The second answer, and the run it vouches for.
    expect(res.headers[LOCAL_SECRET_RUN_HEADER]).toBe(localSecretRunId());
    expect(res.headers[LOCAL_SECRET_PROOF_V2_HEADER]).toBe(localSecretProofV2(SECRET, 3100, nonce, localSecretRunId()));
    expect(res.headers["cache-control"]).toBe("no-store");
    // The key itself never appears.
    expect(JSON.stringify(res.headers) + JSON.stringify(res.body)).not.toContain(SECRET);
  });

  it("sends no proof header without a challenge, or on a server without a key", async () => {
    const locked = createApp((nonce) => answerLocalSecretChallenge(SECRET, 3100, nonce));
    expect((await request(locked).get("/health")).headers[LOCAL_SECRET_PROOF_HEADER]).toBeUndefined();
    const open = createApp(undefined);
    const nonce = randomBytes(32).toString("hex");
    const unlocked = await request(open).get("/health").set(LOCAL_SECRET_PROOF_NONCE_HEADER, nonce);
    expect(unlocked.headers[LOCAL_SECRET_PROOF_HEADER]).toBeUndefined();
    expect(unlocked.headers[LOCAL_SECRET_PROOF_V2_HEADER]).toBeUndefined();
    expect(unlocked.headers[LOCAL_SECRET_RUN_HEADER]).toBeUndefined();
  });
});

describe("assertListenPortKeepsAppKeySafe", () => {
  it("stops a locked server from moving off the port the app sends its key to", () => {
    expect(() =>
      assertListenPortKeepsAppKeySafe({ localTrustedSecret: SECRET, requestedPort: 3100, selectedPort: 3101 }),
    ).toThrow(/Port 3100 is already in use by another program, so Automa did not start/);
  });

  it("lets a server without a key move, and a locked one keep its port", () => {
    expect(() => assertListenPortKeepsAppKeySafe({ localTrustedSecret: null, requestedPort: 3100, selectedPort: 3101 })).not.toThrow();
    expect(() => assertListenPortKeepsAppKeySafe({ localTrustedSecret: SECRET, requestedPort: 3100, selectedPort: 3100 })).not.toThrow();
  });
});
