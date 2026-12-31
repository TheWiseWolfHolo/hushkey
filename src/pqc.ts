import {
  argon2Sync,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  decapsulate,
  encapsulate,
  generateKeyPairSync,
  getCiphers,
  getHashes,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from "node:crypto";

// CNSA 2.0 / Post-Quantum Cryptography primitives built exclusively on Node 24+ native node:crypto
// (OpenSSL 3.5+): AES-256-GCM, SHA-512, HKDF-SHA-512, Argon2id, FIPS 203 ML-KEM-1024, FIPS 204 ML-DSA-87.

export const CRYPTO_SUITE = "cnsa2-sym-v1" as const;
export const PQC_BACKUP_SUITE = "cnsa2-pqc-v1" as const;

export interface Argon2Params {
  memory: number;
  passes: number;
  parallelism: number;
}

/** Default Argon2id parameters: 64 MiB, 3 passes, 1 lane. */
export const ARGON2_PARAMS: Readonly<Argon2Params> = Object.freeze({
  memory: 65536,
  passes: 3,
  parallelism: 1,
});

const MAX_ARGON2_MEMORY = 262144; // 256 MiB
const MAX_ARGON2_PASSES = 12;
const MAX_ARGON2_PARALLELISM = 4;

export const PQ_PREFIX = "pq1.";
export const HYBRID_PREFIX = "hybrid1.";

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX_RE = /^[0-9a-fA-F]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBase64(value: unknown, field: string, opts?: { exact?: number; min?: number; max?: number }): Buffer {
  if (typeof value !== "string") {
    throw new Error(`Invalid base64 encoding for ${field}.`);
  }
  if (value.length === 0) {
    if (opts?.min === 0 && (opts.exact === undefined || opts.exact === 0)) {
      return Buffer.alloc(0);
    }
    throw new Error(`Invalid base64 encoding for ${field}.`);
  }
  if (value.length % 4 !== 0 || !BASE64_RE.test(value)) {
    throw new Error(`Invalid base64 encoding for ${field}.`);
  }
  const buf = Buffer.from(value, "base64");
  if (opts?.exact !== undefined && buf.length !== opts.exact) {
    throw new Error(`Invalid length for ${field}: expected ${opts.exact} bytes.`);
  }
  if (opts?.min !== undefined && buf.length < opts.min) {
    throw new Error(`Invalid length for ${field}: expected at least ${opts.min} bytes.`);
  }
  if (opts?.max !== undefined && buf.length > opts.max) {
    throw new Error(`Invalid length for ${field}: expected at most ${opts.max} bytes.`);
  }
  return buf;
}

function decodeHex(value: string, field: string): Buffer {
  if (typeof value !== "string" || value.length < 2 || value.length % 2 !== 0 || !HEX_RE.test(value)) {
    throw new Error(`Invalid hex encoding for ${field}.`);
  }
  return Buffer.from(value, "hex");
}

function validateArgon2Params(params: Argon2Params): void {
  if (
    !isRecord(params) ||
    !Number.isSafeInteger(params.memory) ||
    !Number.isSafeInteger(params.passes) ||
    !Number.isSafeInteger(params.parallelism)
  ) {
    throw new Error("Invalid Argon2id parameters.");
  }
  if (params.parallelism < 1 || params.parallelism > MAX_ARGON2_PARALLELISM) {
    throw new Error(`Argon2id parallelism must be between 1 and ${MAX_ARGON2_PARALLELISM}.`);
  }
  if (params.passes < 1 || params.passes > MAX_ARGON2_PASSES) {
    throw new Error(`Argon2id passes must be between 1 and ${MAX_ARGON2_PASSES}.`);
  }
  const minMemory = 8 * params.parallelism;
  if (params.memory < minMemory || params.memory > MAX_ARGON2_MEMORY) {
    throw new Error(`Argon2id memory must be between ${minMemory} and ${MAX_ARGON2_MEMORY} KiB.`);
  }
}

/** Overwrites sensitive key buffers with zero bytes in place. */
export function zeroize(...buffers: Array<Buffer | Uint8Array | null | undefined>): void {
  for (const buf of buffers) {
    if (buf != null) buf.fill(0);
  }
}

/** Derives a per-entry 256-bit vault v2 encryption subkey via HKDF-SHA-512. */
export function deriveEntryKey(masterKey: Buffer, salt: Buffer, name: string): Buffer {
  if (masterKey.length === 0) throw new Error("Master key must not be empty.");
  if (salt.length === 0) throw new Error("Entry salt must not be empty.");
  return Buffer.from(hkdfSync("sha512", masterKey, salt, Buffer.from(`hushkey-entry-v2:${name}`, "utf8"), 32));
}

/** Derives a 256-bit key from a passphrase using Argon2id over NFKC-normalized UTF-8 bytes. */
export function derivePassphraseKey(passphrase: string, salt: Buffer, params: Argon2Params = ARGON2_PARAMS): Buffer {
  validateArgon2Params(params);
  if (salt.length < 8) {
    throw new Error("Argon2id salt must be at least 8 bytes.");
  }
  const message = Buffer.from(passphrase.normalize("NFKC"), "utf8");
  try {
    return Buffer.from(
      argon2Sync("argon2id", {
        message,
        nonce: salt,
        memory: params.memory,
        passes: params.passes,
        parallelism: params.parallelism,
        tagLength: 32,
      }),
    );
  } finally {
    zeroize(message);
  }
}

export const isPassphraseWrapped = (stored: string | null | undefined): stored is string =>
  Boolean(stored?.startsWith(PQ_PREFIX));

export const isHybridWrapped = (stored: string | null | undefined): stored is string =>
  Boolean(stored?.startsWith(HYBRID_PREFIX));

interface PqWrappedHeader {
  v: 1;
  suite: typeof CRYPTO_SUITE;
  kdf: {
    name: "argon2id";
    memory: number;
    passes: number;
    parallelism: number;
    salt: string;
  };
  cipher: "aes-256-gcm";
}

interface PqWrapped extends PqWrappedHeader {
  iv: string;
  tag: string;
  data: string;
}

function pqHeaderAad(header: PqWrappedHeader): Buffer {
  return Buffer.from(
    JSON.stringify([
      "hushkey-lock-pq-v1",
      header.v,
      header.suite,
      header.kdf.name,
      header.kdf.memory,
      header.kdf.passes,
      header.kdf.parallelism,
      header.kdf.salt,
      header.cipher,
    ]),
    "utf8",
  );
}

/** Wraps a vault master key with a post-quantum symmetric passphrase lock (Argon2id + HKDF-SHA-512 + AES-256-GCM). */
export function wrapWithPassphrase(masterKey: Buffer, passphrase: string): string {
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const header: PqWrappedHeader = {
    v: 1,
    suite: CRYPTO_SUITE,
    kdf: {
      name: "argon2id",
      memory: ARGON2_PARAMS.memory,
      passes: ARGON2_PARAMS.passes,
      parallelism: ARGON2_PARAMS.parallelism,
      salt: salt.toString("base64"),
    },
    cipher: "aes-256-gcm",
  };
  const aad = pqHeaderAad(header);
  let kdfKey: Buffer | undefined;
  let aesKey: Buffer | undefined;
  try {
    kdfKey = derivePassphraseKey(passphrase, salt, ARGON2_PARAMS);
    aesKey = Buffer.from(hkdfSync("sha512", kdfKey, salt, aad, 32));
    const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(aad);
    const data = Buffer.concat([cipher.update(masterKey), cipher.final()]);
    const wrapped: PqWrapped = {
      ...header,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    return PQ_PREFIX + Buffer.from(JSON.stringify(wrapped), "utf8").toString("base64url");
  } finally {
    zeroize(kdfKey, aesKey);
  }
}

/** Unwraps a `pq1.` passphrase-locked master key. */
export function unwrapWithPassphrase(stored: string, passphrase: string): Buffer {
  if (!isPassphraseWrapped(stored)) {
    throw new Error("The passphrase-locked master key in the credential store is damaged.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(stored.slice(PQ_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    throw new Error("The passphrase-locked master key in the credential store is damaged.");
  }
  if (!isRecord(parsed) || parsed.v !== 1 || parsed.suite !== CRYPTO_SUITE || parsed.cipher !== "aes-256-gcm") {
    throw new Error("Unsupported or damaged passphrase-locked master key format.");
  }
  if (!isRecord(parsed.kdf) || parsed.kdf.name !== "argon2id") {
    throw new Error("Unsupported KDF in passphrase-locked master key.");
  }
  const params: Argon2Params = {
    memory: parsed.kdf.memory as number,
    passes: parsed.kdf.passes as number,
    parallelism: parsed.kdf.parallelism as number,
  };
  validateArgon2Params(params);
  const saltB64 = parsed.kdf.salt;
  const salt = decodeBase64(saltB64, "kdf.salt", { min: 16, max: 64 });
  const iv = decodeBase64(parsed.iv, "iv", { exact: 12 });
  const tag = decodeBase64(parsed.tag, "tag", { exact: 16 });
  const data = decodeBase64(parsed.data, "data", { min: 1 });

  const header: PqWrappedHeader = {
    v: 1,
    suite: CRYPTO_SUITE,
    kdf: {
      name: "argon2id",
      memory: params.memory,
      passes: params.passes,
      parallelism: params.parallelism,
      salt: saltB64 as string,
    },
    cipher: "aes-256-gcm",
  };
  const aad = pqHeaderAad(header);

  let kdfKey: Buffer | undefined;
  let aesKey: Buffer | undefined;
  let masterKey: Buffer | undefined;
  try {
    kdfKey = derivePassphraseKey(passphrase, salt, params);
    aesKey = Buffer.from(hkdfSync("sha512", kdfKey, salt, aad, 32));
    const decipher = createDecipheriv("aes-256-gcm", aesKey, iv, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    masterKey = Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    zeroize(masterKey);
    throw new Error("Wrong passphrase, or the locked master key was modified.");
  } finally {
    zeroize(kdfKey, aesKey);
  }
  if (masterKey.length !== 32) {
    zeroize(masterKey);
    throw new Error("The passphrase-locked master key in the credential store is damaged (expected 32 bytes).");
  }
  return masterKey;
}

interface HybridWrappedHeader {
  v: 1;
  suite: typeof CRYPTO_SUITE;
  hello: {
    challenge: string;
  };
  kdf: {
    name: "argon2id";
    memory: number;
    passes: number;
    parallelism: number;
    salt: string;
  };
  cipher: "aes-256-gcm";
}

interface HybridWrapped extends HybridWrappedHeader {
  iv: string;
  tag: string;
  data: string;
}

function hybridHeaderAad(header: HybridWrappedHeader): Buffer {
  return Buffer.from(
    JSON.stringify([
      "hushkey-lock-hybrid-v1",
      header.v,
      header.suite,
      header.hello.challenge,
      header.kdf.name,
      header.kdf.memory,
      header.kdf.passes,
      header.kdf.parallelism,
      header.kdf.salt,
      header.cipher,
    ]),
    "utf8",
  );
}

function parseHybridEnvelope(stored: string): {
  header: HybridWrappedHeader;
  challenge: Buffer;
  salt: Buffer;
  iv: Buffer;
  tag: Buffer;
  data: Buffer;
  params: Argon2Params;
} {
  if (!isHybridWrapped(stored)) {
    throw new Error("The hybrid-locked master key in the credential store is damaged.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(stored.slice(HYBRID_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    throw new Error("The hybrid-locked master key in the credential store is damaged.");
  }
  if (!isRecord(parsed) || parsed.v !== 1 || parsed.suite !== CRYPTO_SUITE || parsed.cipher !== "aes-256-gcm") {
    throw new Error("Unsupported or damaged hybrid-locked master key format.");
  }
  if (!isRecord(parsed.hello)) {
    throw new Error("Missing Windows Hello challenge in hybrid-locked master key.");
  }
  if (!isRecord(parsed.kdf) || parsed.kdf.name !== "argon2id") {
    throw new Error("Unsupported KDF in hybrid-locked master key.");
  }
  const params: Argon2Params = {
    memory: parsed.kdf.memory as number,
    passes: parsed.kdf.passes as number,
    parallelism: parsed.kdf.parallelism as number,
  };
  validateArgon2Params(params);
  const challengeB64 = parsed.hello.challenge;
  const saltB64 = parsed.kdf.salt;
  const challenge = decodeBase64(challengeB64, "hello.challenge", { min: 16, max: 128 });
  const salt = decodeBase64(saltB64, "kdf.salt", { min: 16, max: 64 });
  const iv = decodeBase64(parsed.iv, "iv", { exact: 12 });
  const tag = decodeBase64(parsed.tag, "tag", { exact: 16 });
  const data = decodeBase64(parsed.data, "data", { min: 1 });
  const header: HybridWrappedHeader = {
    v: 1,
    suite: CRYPTO_SUITE,
    hello: { challenge: challengeB64 as string },
    kdf: {
      name: "argon2id",
      memory: params.memory,
      passes: params.passes,
      parallelism: params.parallelism,
      salt: saltB64 as string,
    },
    cipher: "aes-256-gcm",
  };
  return { header, challenge, salt, iv, tag, data, params };
}

/**
 * Wraps a vault master key with a hybrid post-quantum lock combining a Windows Hello signature
 * and an Argon2id passphrase key via HKDF-SHA-512 over `helloChallenge || salt`.
 */
export function wrapWithHybrid(
  helloSigHex: string,
  helloChallenge: Buffer,
  masterKey: Buffer,
  passphrase: string,
): string {
  if (helloChallenge.length < 16) {
    throw new Error("Windows Hello challenge must be at least 16 bytes.");
  }
  const helloSig = decodeHex(helloSigHex, "helloSigHex");
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const header: HybridWrappedHeader = {
    v: 1,
    suite: CRYPTO_SUITE,
    hello: { challenge: helloChallenge.toString("base64") },
    kdf: {
      name: "argon2id",
      memory: ARGON2_PARAMS.memory,
      passes: ARGON2_PARAMS.passes,
      parallelism: ARGON2_PARAMS.parallelism,
      salt: salt.toString("base64"),
    },
    cipher: "aes-256-gcm",
  };
  const aad = hybridHeaderAad(header);
  let passKey: Buffer | undefined;
  let ikm: Buffer | undefined;
  let hkdfSalt: Buffer | undefined;
  let aesKey: Buffer | undefined;
  try {
    passKey = derivePassphraseKey(passphrase, salt, ARGON2_PARAMS);
    ikm = Buffer.concat([helloSig, passKey]);
    hkdfSalt = Buffer.concat([helloChallenge, salt]);
    aesKey = Buffer.from(hkdfSync("sha512", ikm, hkdfSalt, aad, 32));
    const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(aad);
    const data = Buffer.concat([cipher.update(masterKey), cipher.final()]);
    const wrapped: HybridWrapped = {
      ...header,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    return HYBRID_PREFIX + Buffer.from(JSON.stringify(wrapped), "utf8").toString("base64url");
  } finally {
    zeroize(helloSig, passKey, ikm, hkdfSalt, aesKey);
  }
}

/** Extracts the stored Windows Hello challenge from a `hybrid1.` wrapped master key. */
export function parseHybridChallenge(stored: string): Buffer {
  return parseHybridEnvelope(stored).challenge;
}

/** Unwraps a `hybrid1.` locked master key using both the Windows Hello signature and passphrase. */
export function unwrapWithHybrid(helloSigHex: string, stored: string, passphrase: string): Buffer {
  const { header, challenge, salt, iv, tag, data, params } = parseHybridEnvelope(stored);
  const helloSig = decodeHex(helloSigHex, "helloSigHex");
  const aad = hybridHeaderAad(header);
  let passKey: Buffer | undefined;
  let ikm: Buffer | undefined;
  let hkdfSalt: Buffer | undefined;
  let aesKey: Buffer | undefined;
  let masterKey: Buffer | undefined;
  try {
    passKey = derivePassphraseKey(passphrase, salt, params);
    ikm = Buffer.concat([helloSig, passKey]);
    hkdfSalt = Buffer.concat([challenge, salt]);
    aesKey = Buffer.from(hkdfSync("sha512", ikm, hkdfSalt, aad, 32));
    const decipher = createDecipheriv("aes-256-gcm", aesKey, iv, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    masterKey = Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    zeroize(masterKey);
    throw new Error("Wrong passphrase or different Windows Hello key, or the locked master key was modified.");
  } finally {
    zeroize(helloSig, passKey, ikm, hkdfSalt, aesKey);
  }
  if (masterKey.length !== 32) {
    zeroize(masterKey);
    throw new Error("The hybrid-locked master key in the credential store is damaged (expected 32 bytes).");
  }
  return masterKey;
}

// --- CNSA 2.0 Asymmetric PQC Identity & Backup (FIPS 203 ML-KEM-1024 + FIPS 204 ML-DSA-87) ---

export interface PqcPublicBundle {
  format: "hushkey-pqc-public";
  version: 1;
  suite: "cnsa2-pqc-v1";
  createdAt: string;
  fingerprint: string;
  kem: { alg: "ml-kem-1024"; spki: string };
  sign: { alg: "ml-dsa-87"; spki: string };
}

export interface PqcPrivateBundle {
  format: "hushkey-pqc-private";
  version: 1;
  suite: "cnsa2-pqc-v1";
  createdAt: string;
  fingerprint: string;
  kem: { alg: "ml-kem-1024"; pkcs8: string };
  sign: { alg: "ml-dsa-87"; pkcs8: string };
}

function computePqcFingerprint(kemSpkiDer: Buffer, signSpkiDer: Buffer): string {
  const canonical = JSON.stringify([
    "hushkey-pqc-fp-v1",
    "ml-kem-1024",
    kemSpkiDer.toString("base64"),
    "ml-dsa-87",
    signSpkiDer.toString("base64"),
  ]);
  return createHash("sha512").update(canonical, "utf8").digest("hex").slice(0, 64);
}

function loadPublicBundle(bundle: PqcPublicBundle): {
  kemKey: KeyObject;
  signKey: KeyObject;
  fingerprint: string;
} {
  if (
    !isRecord(bundle) ||
    bundle.format !== "hushkey-pqc-public" ||
    bundle.version !== 1 ||
    bundle.suite !== PQC_BACKUP_SUITE ||
    typeof bundle.fingerprint !== "string"
  ) {
    throw new Error("Invalid PQC public key bundle.");
  }
  if (!isRecord(bundle.kem) || bundle.kem.alg !== "ml-kem-1024") {
    throw new Error("Invalid ML-KEM-1024 section in PQC public key bundle.");
  }
  if (!isRecord(bundle.sign) || bundle.sign.alg !== "ml-dsa-87") {
    throw new Error("Invalid ML-DSA-87 section in PQC public key bundle.");
  }
  const kemDer = decodeBase64(bundle.kem.spki, "kem.spki", { min: 32 });
  const signDer = decodeBase64(bundle.sign.spki, "sign.spki", { min: 32 });
  const kemKey = createPublicKey({ key: kemDer, format: "der", type: "spki" });
  const signKey = createPublicKey({ key: signDer, format: "der", type: "spki" });
  if (kemKey.asymmetricKeyType !== "ml-kem-1024") {
    throw new Error("PQC public bundle KEM key is not ML-KEM-1024.");
  }
  if (signKey.asymmetricKeyType !== "ml-dsa-87") {
    throw new Error("PQC public bundle signing key is not ML-DSA-87.");
  }
  const canonicalKem = kemKey.export({ type: "spki", format: "der" });
  const canonicalSign = signKey.export({ type: "spki", format: "der" });
  const expected = computePqcFingerprint(canonicalKem, canonicalSign);
  if (bundle.fingerprint !== expected) {
    throw new Error("PQC public key bundle fingerprint does not match its public keys.");
  }
  return { kemKey, signKey, fingerprint: expected };
}

/** Validates a PQC public key bundle and returns its canonical SPKI-derived SHA-512 fingerprint. */
export function verifyPublicBundle(bundle: PqcPublicBundle): string {
  return loadPublicBundle(bundle).fingerprint;
}

function loadPrivateBundle(bundle: PqcPrivateBundle): {
  kemKey: KeyObject;
  signKey: KeyObject;
  fingerprint: string;
} {
  if (
    !isRecord(bundle) ||
    bundle.format !== "hushkey-pqc-private" ||
    bundle.version !== 1 ||
    bundle.suite !== PQC_BACKUP_SUITE ||
    typeof bundle.fingerprint !== "string"
  ) {
    throw new Error("Invalid PQC private key bundle.");
  }
  if (!isRecord(bundle.kem) || bundle.kem.alg !== "ml-kem-1024") {
    throw new Error("Invalid ML-KEM-1024 section in PQC private key bundle.");
  }
  if (!isRecord(bundle.sign) || bundle.sign.alg !== "ml-dsa-87") {
    throw new Error("Invalid ML-DSA-87 section in PQC private key bundle.");
  }
  const kemDer = decodeBase64(bundle.kem.pkcs8, "kem.pkcs8", { min: 32 });
  const signDer = decodeBase64(bundle.sign.pkcs8, "sign.pkcs8", { min: 32 });
  try {
    const kemKey = createPrivateKey({ key: kemDer, format: "der", type: "pkcs8" });
    const signKey = createPrivateKey({ key: signDer, format: "der", type: "pkcs8" });
    if (kemKey.asymmetricKeyType !== "ml-kem-1024") {
      throw new Error("PQC private bundle KEM key is not ML-KEM-1024.");
    }
    if (signKey.asymmetricKeyType !== "ml-dsa-87") {
      throw new Error("PQC private bundle signing key is not ML-DSA-87.");
    }
    const kemSpki = createPublicKey(kemKey).export({ type: "spki", format: "der" });
    const signSpki = createPublicKey(signKey).export({ type: "spki", format: "der" });
    const expected = computePqcFingerprint(kemSpki, signSpki);
    if (bundle.fingerprint !== expected) {
      throw new Error("PQC private key bundle fingerprint does not match its keys.");
    }
    return { kemKey, signKey, fingerprint: expected };
  } finally {
    zeroize(kemDer, signDer);
  }
}

/** Generates a CNSA 2.0 keypair bundle (ML-KEM-1024 for encapsulation + ML-DSA-87 for signing). */
export function generatePqcKeypair(): { publicBundle: PqcPublicBundle; privateBundle: PqcPrivateBundle } {
  const kem = generateKeyPairSync("ml-kem-1024");
  const dsa = generateKeyPairSync("ml-dsa-87");
  const kemSpki = kem.publicKey.export({ type: "spki", format: "der" });
  const signSpki = dsa.publicKey.export({ type: "spki", format: "der" });
  const kemPkcs8 = kem.privateKey.export({ type: "pkcs8", format: "der" });
  const signPkcs8 = dsa.privateKey.export({ type: "pkcs8", format: "der" });
  try {
    const createdAt = new Date().toISOString();
    const fingerprint = computePqcFingerprint(kemSpki, signSpki);
    const publicBundle: PqcPublicBundle = {
      format: "hushkey-pqc-public",
      version: 1,
      suite: PQC_BACKUP_SUITE,
      createdAt,
      fingerprint,
      kem: { alg: "ml-kem-1024", spki: kemSpki.toString("base64") },
      sign: { alg: "ml-dsa-87", spki: signSpki.toString("base64") },
    };
    const privateBundle: PqcPrivateBundle = {
      format: "hushkey-pqc-private",
      version: 1,
      suite: PQC_BACKUP_SUITE,
      createdAt,
      fingerprint,
      kem: { alg: "ml-kem-1024", pkcs8: kemPkcs8.toString("base64") },
      sign: { alg: "ml-dsa-87", pkcs8: signPkcs8.toString("base64") },
    };
    return { publicBundle, privateBundle };
  } finally {
    zeroize(kemPkcs8, signPkcs8);
  }
}

interface PqcBackupHeader {
  format: "hushkey-export";
  version: 2;
  mode: "ml-kem-1024";
  suite: typeof PQC_BACKUP_SUITE;
  recipientFingerprint: string;
  kem: {
    alg: "ml-kem-1024";
    ciphertext: string;
  };
  kdf: {
    name: "hkdf-sha512";
    salt: string;
  };
  cipher: "aes-256-gcm";
}

interface PqcBackupSignature {
  alg: "ml-dsa-87";
  signerFingerprint: string;
  value: string;
}

interface PqcBackupEnvelope extends PqcBackupHeader {
  iv: string;
  tag: string;
  data: string;
  signature?: PqcBackupSignature;
}

function pqcBackupHeaderAad(header: PqcBackupHeader): Buffer {
  return Buffer.from(
    JSON.stringify([
      "hushkey-export-pqc-v2",
      header.format,
      header.version,
      header.mode,
      header.suite,
      header.recipientFingerprint,
      header.kem.alg,
      header.kem.ciphertext,
      header.kdf.name,
      header.kdf.salt,
      header.cipher,
    ]),
    "utf8",
  );
}

function pqcBackupHkdfInfo(headerAad: Buffer): Buffer {
  // Node/OpenSSL HKDF caps `info` at 1024 bytes; commit to the full canonical header (including the
  // 1568-byte ML-KEM-1024 ciphertext) via a domain-separated SHA-512 transcript hash.
  return Buffer.concat([
    Buffer.from("hushkey-export-pqc-v2:", "utf8"),
    createHash("sha512").update(headerAad).digest(),
  ]);
}

function pqcBackupSignPayload(
  headerAad: Buffer,
  signerFingerprint: string,
  iv: string,
  tag: string,
  data: string,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      "hushkey-export-pqc-sig-v2",
      headerAad.toString("utf8"),
      signerFingerprint,
      iv,
      tag,
      data,
    ]),
    "utf8",
  );
}

/** Seals a backup payload to a recipient's ML-KEM-1024 public key, optionally signed with ML-DSA-87. */
export function sealPqcBackup(
  plaintext: string,
  recipient: PqcPublicBundle,
  signer?: PqcPrivateBundle,
): string {
  const loadedRecipient = loadPublicBundle(recipient);
  const loadedSigner = signer ? loadPrivateBundle(signer) : undefined;

  let sharedKey: Buffer | undefined;
  let aesKey: Buffer | undefined;
  try {
    const encap = encapsulate(loadedRecipient.kemKey);
    sharedKey = encap.sharedKey;
    const salt = randomBytes(32);
    const iv = randomBytes(12);
    const header: PqcBackupHeader = {
      format: "hushkey-export",
      version: 2,
      mode: "ml-kem-1024",
      suite: PQC_BACKUP_SUITE,
      recipientFingerprint: loadedRecipient.fingerprint,
      kem: {
        alg: "ml-kem-1024",
        ciphertext: encap.ciphertext.toString("base64"),
      },
      kdf: {
        name: "hkdf-sha512",
        salt: salt.toString("base64"),
      },
      cipher: "aes-256-gcm",
    };
    const aad = pqcBackupHeaderAad(header);
    aesKey = Buffer.from(hkdfSync("sha512", sharedKey, salt, pqcBackupHkdfInfo(aad), 32));
    const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(aad);
    const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const ivB64 = iv.toString("base64");
    const tagB64 = cipher.getAuthTag().toString("base64");
    const dataB64 = data.toString("base64");

    const envelope: PqcBackupEnvelope = {
      ...header,
      iv: ivB64,
      tag: tagB64,
      data: dataB64,
    };

    if (loadedSigner) {
      const signPayload = pqcBackupSignPayload(aad, loadedSigner.fingerprint, ivB64, tagB64, dataB64);
      const sigBytes = sign(null, signPayload, loadedSigner.signKey);
      envelope.signature = {
        alg: "ml-dsa-87",
        signerFingerprint: loadedSigner.fingerprint,
        value: sigBytes.toString("base64"),
      };
    }

    return JSON.stringify(envelope, null, 2);
  } finally {
    zeroize(sharedKey, aesKey);
  }
}

/**
 * Opens an ML-KEM-1024 encrypted backup. When `verifySigner` is provided, verifies the ML-DSA-87
 * signature BEFORE attempting KEM decapsulation or AES-GCM decryption and fails closed if unsigned.
 */
export function openPqcBackup(
  fileContent: string,
  privateBundle: PqcPrivateBundle,
  verifySigner?: PqcPublicBundle,
): { plaintext: string; verifiedSigner?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileContent);
  } catch {
    throw new Error("Invalid PQC backup file: malformed JSON.");
  }
  if (
    !isRecord(parsed) ||
    parsed.format !== "hushkey-export" ||
    parsed.version !== 2 ||
    parsed.mode !== "ml-kem-1024" ||
    parsed.suite !== PQC_BACKUP_SUITE ||
    parsed.cipher !== "aes-256-gcm" ||
    typeof parsed.recipientFingerprint !== "string" ||
    parsed.recipientFingerprint.length === 0
  ) {
    throw new Error("Unsupported or invalid PQC backup envelope.");
  }
  if (!isRecord(parsed.kem) || parsed.kem.alg !== "ml-kem-1024") {
    throw new Error("Unsupported KEM algorithm in PQC backup.");
  }
  if (!isRecord(parsed.kdf) || parsed.kdf.name !== "hkdf-sha512") {
    throw new Error("Unsupported KDF in PQC backup.");
  }

  const kemCiphertext = decodeBase64(parsed.kem.ciphertext, "kem.ciphertext", { min: 32 });
  const salt = decodeBase64(parsed.kdf.salt, "kdf.salt", { min: 16, max: 64 });
  const iv = decodeBase64(parsed.iv, "iv", { exact: 12 });
  const tag = decodeBase64(parsed.tag, "tag", { exact: 16 });
  const data = decodeBase64(parsed.data, "data", { min: 0 });

  const header: PqcBackupHeader = {
    format: "hushkey-export",
    version: 2,
    mode: "ml-kem-1024",
    suite: PQC_BACKUP_SUITE,
    recipientFingerprint: parsed.recipientFingerprint,
    kem: {
      alg: "ml-kem-1024",
      ciphertext: parsed.kem.ciphertext as string,
    },
    kdf: {
      name: "hkdf-sha512",
      salt: parsed.kdf.salt as string,
    },
    cipher: "aes-256-gcm",
  };
  const aad = pqcBackupHeaderAad(header);

  // Validate signature structure if present, and verify BEFORE loading private key material or decrypting.
  let verifiedSigner: string | undefined;
  if (parsed.signature !== undefined) {
    if (
      !isRecord(parsed.signature) ||
      parsed.signature.alg !== "ml-dsa-87" ||
      typeof parsed.signature.signerFingerprint !== "string" ||
      parsed.signature.signerFingerprint.length === 0
    ) {
      throw new Error("Malformed ML-DSA-87 signature block in PQC backup.");
    }
    decodeBase64(parsed.signature.value, "signature.value", { min: 32 });
  }

  if (verifySigner !== undefined) {
    const loadedSigner = loadPublicBundle(verifySigner);
    if (parsed.signature === undefined) {
      throw new Error("Backup is not signed; refusing to open when signer verification is required.");
    }
    const sigObj = parsed.signature as unknown as PqcBackupSignature;
    if (sigObj.signerFingerprint !== loadedSigner.fingerprint) {
      throw new Error("Backup signer fingerprint does not match the provided verification key.");
    }
    const sigBytes = decodeBase64(sigObj.value, "signature.value", { min: 32 });
    const signPayload = pqcBackupSignPayload(
      aad,
      sigObj.signerFingerprint,
      parsed.iv as string,
      parsed.tag as string,
      parsed.data as string,
    );
    const valid = verify(null, signPayload, loadedSigner.signKey, sigBytes);
    if (!valid) {
      throw new Error("ML-DSA-87 signature verification failed; backup was modified or signed by a different key.");
    }
    verifiedSigner = loadedSigner.fingerprint;
  }

  const loadedPrivate = loadPrivateBundle(privateBundle);

  if (header.recipientFingerprint !== loadedPrivate.fingerprint) {
    throw new Error("This backup was encrypted for a different PQC keypair (fingerprint mismatch).");
  }

  let sharedKey: Buffer | undefined;
  let aesKey: Buffer | undefined;
  let plainBuf: Buffer | undefined;
  try {
    sharedKey = decapsulate(loadedPrivate.kemKey, kemCiphertext);
    aesKey = Buffer.from(hkdfSync("sha512", sharedKey, salt, pqcBackupHkdfInfo(aad), 32));
    const decipher = createDecipheriv("aes-256-gcm", aesKey, iv, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    plainBuf = Buffer.concat([decipher.update(data), decipher.final()]);
    const plaintext = plainBuf.toString("utf8");
    return verifiedSigner !== undefined ? { plaintext, verifiedSigner } : { plaintext };
  } catch {
    throw new Error("Failed to decrypt PQC backup: wrong private key or tampered ciphertext.");
  } finally {
    zeroize(sharedKey, aesKey, plainBuf);
  }
}

// --- Runtime Capability Probe ---

export interface PqcCapabilities {
  node: string;
  openssl: string;
  aes256Gcm: boolean;
  sha512: boolean;
  argon2id: boolean;
  mlKem1024: boolean;
  mlDsa87: boolean;
  cnsa2Ready: boolean;
}

let cachedCapabilities: PqcCapabilities | undefined;

/** Probes native Node.js / OpenSSL runtime support for CNSA 2.0 & Post-Quantum primitives. */
export function runtimePqcCapabilities(): PqcCapabilities {
  if (cachedCapabilities) return { ...cachedCapabilities };

  const aes256Gcm = getCiphers().includes("aes-256-gcm");
  const sha512 = getHashes().includes("sha512");

  let argon2id = false;
  try {
    if (typeof argon2Sync === "function") {
      const probe = argon2Sync("argon2id", {
        message: "probe",
        nonce: Buffer.alloc(16, 1),
        memory: 8,
        passes: 1,
        parallelism: 1,
        tagLength: 16,
      });
      argon2id = probe.length === 16;
      zeroize(probe);
    }
  } catch {
    argon2id = false;
  }

  let mlKem1024 = false;
  try {
    if (typeof encapsulate === "function" && typeof decapsulate === "function") {
      const { publicKey, privateKey } = generateKeyPairSync("ml-kem-1024");
      const { ciphertext, sharedKey } = encapsulate(publicKey);
      const recovered = decapsulate(privateKey, ciphertext);
      mlKem1024 = sharedKey.length === 32 && sharedKey.equals(recovered);
      zeroize(sharedKey, recovered);
    }
  } catch {
    mlKem1024 = false;
  }

  let mlDsa87 = false;
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ml-dsa-87");
    const msg = Buffer.from("cnsa2-probe", "utf8");
    const sig = sign(null, msg, privateKey);
    mlDsa87 = verify(null, msg, publicKey, sig);
  } catch {
    mlDsa87 = false;
  }

  cachedCapabilities = {
    node: process.version,
    openssl: process.versions.openssl ?? "unknown",
    aes256Gcm,
    sha512,
    argon2id,
    mlKem1024,
    mlDsa87,
    cnsa2Ready: aes256Gcm && sha512 && argon2id && mlKem1024 && mlDsa87,
  };
  return { ...cachedCapabilities };
}
