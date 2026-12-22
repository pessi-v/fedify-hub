import { exportJwk, generateCryptoKeyPair, importJwk } from "@fedify/fedify";
import { createPrivateKey, createPublicKey } from "node:crypto";
import type { JwkPair } from "./store.ts";

/** A new RSA pair (for HTTP Signatures) and Ed25519 pair (for Object Integrity Proofs). */
export async function generateKeyPairs(): Promise<JwkPair[]> {
  const pairs: JwkPair[] = [];
  for (const algorithm of ["RSASSA-PKCS1-v1_5", "Ed25519"] as const) {
    const { privateKey, publicKey } = await generateCryptoKeyPair(algorithm);
    pairs.push({ privateKey: await exportJwk(privateKey), publicKey: await exportJwk(publicKey) });
  }
  return pairs;
}

export async function importKeyPairs(pairs: JwkPair[]): Promise<CryptoKeyPair[]> {
  return Promise.all(
    pairs.map(async (p) => ({
      privateKey: await importJwk(p.privateKey, "private"),
      publicKey: await importJwk(p.publicKey, "public"),
    })),
  );
}

/**
 * Converts an existing RSA key pair in PEM form (PKCS#1 or PKCS#8 private key,
 * SPKI or PKCS#1 public key) to JWK, so an account can keep the keys another
 * server published for it.
 */
export function rsaPemToJwk(privatePem: string, publicPem: string): JwkPair {
  const privateKey = createPrivateKey(privatePem).export({ format: "jwk" }) as JsonWebKey;
  const publicKey = createPublicKey(publicPem).export({ format: "jwk" }) as JsonWebKey;
  if (privateKey.kty !== "RSA" || publicKey.kty !== "RSA") throw new Error("Not an RSA key pair");
  if (privateKey.n !== publicKey.n) throw new Error("The private and public keys don't belong together");
  // what Web Crypto needs to import them for RSASSA-PKCS1-v1_5 signing
  return {
    privateKey: { ...privateKey, alg: "RS256", key_ops: ["sign"], ext: true },
    publicKey: { ...publicKey, alg: "RS256", key_ops: ["verify"], ext: true },
  };
}
