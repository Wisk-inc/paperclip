import { createHmac, randomBytes } from "node:crypto";

/**
 * Lets the Automa app check that the server on 127.0.0.1 is really this
 * Automa before it sends the app key there.
 *
 * The app key rides on every board request (a cookie the app sets), and any
 * program can listen on a loopback port. So the app first sends a random
 * challenge to /api/health, without the key, and only a server holding the
 * key can answer it: an HMAC of the challenge keyed by the app key. The
 * answer also covers the port this server listens on, so a program on the
 * app's port can't pass the challenge on to the real server on another port
 * and hand its answer back.
 *
 * The Android app computes the same value (ServerConfig.proofFor); the two
 * must stay in step.
 */
export const LOCAL_SECRET_PROOF_NONCE_HEADER = "x-automa-proof-nonce";
export const LOCAL_SECRET_PROOF_HEADER = "x-automa-proof";
/** The second answer, which also covers this server's run (see [localSecretRunToken]). */
export const LOCAL_SECRET_PROOF_V2_HEADER = "x-automa-proof-v2";
/** This server process's run id, sent with the second answer. */
export const LOCAL_SECRET_RUN_HEADER = "x-automa-run";
/** What a run token in the app's cookie starts with; the app key itself never does. */
export const LOCAL_SECRET_RUN_TOKEN_PREFIX = "run1.";

/** 16 to 64 random bytes, as lowercase hex. */
const NONCE_PATTERN = /^[0-9a-f]{32,128}$/;

export function localSecretProof(secret: string, port: number, nonce: string): string {
  return createHmac("sha256", secret)
    .update(`automa-local-secret-proof:v1:${port}:${nonce}`)
    .digest("hex");
}

/**
 * The run of this server process: new at every start. The app sends a token
 * for this run (localSecretRunToken) in its cookie instead of the app key, so
 * a cookie that reaches a program on the port after Automa stopped (any app
 * on the phone can listen there) opens nothing: the next Automa has another
 * run and accepts only its own token. The key itself stays in the app.
 */
const PROCESS_RUN_ID = randomBytes(16).toString("hex");

export function localSecretRunId(): string {
  return PROCESS_RUN_ID;
}

/** The second answer: as the first, and it also vouches for [runId], so the app takes a run id only from the key's holder. */
export function localSecretProofV2(secret: string, port: number, nonce: string, runId: string): string {
  return createHmac("sha256", secret)
    .update(`automa-local-secret-proof:v2:${port}:${nonce}:${runId}`)
    .digest("hex");
}

/** The token the app sends for [runId] (ServerConfig.runToken in the app computes the same). */
export function localSecretRunToken(secret: string, runId: string): string {
  return LOCAL_SECRET_RUN_TOKEN_PREFIX + createHmac("sha256", secret).update(`automa-local-secret-run:v1:${runId}`).digest("hex");
}

export interface LocalSecretChallengeAnswer {
  /** The first answer (apps from before run tokens check this one). */
  proof: string;
  proofV2: string;
  runId: string;
}

/**
 * The answer to a challenge header, or null when there is nothing to answer:
 * no key on this server, no listening port known, or no well-formed challenge.
 */
export function answerLocalSecretChallenge(
  secret: string | null | undefined,
  port: number | null | undefined,
  nonceHeader: string | null | undefined,
  runId: string = localSecretRunId(),
): LocalSecretChallengeAnswer | null {
  if (!secret || !port || !nonceHeader) return null;
  const nonce = nonceHeader.trim().toLowerCase();
  if (!NONCE_PATTERN.test(nonce)) return null;
  return { proof: localSecretProof(secret, port, nonce), proofV2: localSecretProofV2(secret, port, nonce, runId), runId };
}
