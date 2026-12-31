import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHmac, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
// Any yes/no confirmation a test did not plan for is declined instead of opening a window on the desktop.
process.env.HUSHKEY_AUTO_ANSWER ??= "decline";

// Isolate HUSHKEY_HOME even though these unit tests are purely in-memory.
const TEST_HOME = mkdtempSync(join(tmpdir(), "hushkey-pqc-test-"));
process.env.HUSHKEY_HOME = TEST_HOME;

const pqc = await import("../dist/src/pqc.js");
const hello = await import("../dist/src/hello.js");
const { createScrubber } = await import("../dist/src/scrub.js");
const vault = await import("../dist/src/vault.js");

after(() => {
  hello.setHelloHelper();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

// Helper to mutate a prefixed base64url JSON blob (pq1. / hybrid1. / hello2.).
function mutateWrapped(stored, prefix, mutator) {
  const obj = JSON.parse(Buffer.from(stored.slice(prefix.length), "base64url").toString("utf8"));
  mutator(obj);
  return prefix + Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function flipBase64Byte(b64) {
  const buf = Buffer.from(b64, "base64");
  buf[0] ^= 0xff;
  return buf.toString("base64");
}

test("constants and zeroize memory hygiene", () => {
  assert.equal(pqc.CRYPTO_SUITE, "cnsa2-sym-v1");
  assert.equal(pqc.PQC_BACKUP_SUITE, "cnsa2-pqc-v1");
  assert.deepEqual(pqc.ARGON2_PARAMS, { memory: 65536, passes: 3, parallelism: 1 });
  assert.equal(pqc.PQ_PREFIX, "pq1.");
  assert.equal(pqc.HYBRID_PREFIX, "hybrid1.");

  const buf = Buffer.from("super-secret-master-key-material!");
  const u8 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  pqc.zeroize(buf, u8, null, undefined);
  assert.ok(buf.every((b) => b === 0), "Buffer must be zeroized");
  assert.ok(u8.every((b) => b === 0), "Uint8Array must be zeroized");
});

test("deriveEntryKey produces deterministic 32-byte HKDF-SHA-512 subkeys with domain separation", () => {
  const masterA = randomBytes(32);
  const masterB = randomBytes(32);
  const saltA = randomBytes(32);
  const saltB = randomBytes(32);

  const k1 = pqc.deriveEntryKey(masterA, saltA, "OPENAI_API_KEY");
  const k1Again = pqc.deriveEntryKey(masterA, saltA, "OPENAI_API_KEY");
  const kDiffName = pqc.deriveEntryKey(masterA, saltA, "ANTHROPIC_API_KEY");
  const kDiffSalt = pqc.deriveEntryKey(masterA, saltB, "OPENAI_API_KEY");
  const kDiffMaster = pqc.deriveEntryKey(masterB, saltA, "OPENAI_API_KEY");

  assert.equal(k1.length, 32);
  assert.ok(k1.equals(k1Again));
  assert.ok(!k1.equals(kDiffName));
  assert.ok(!k1.equals(kDiffSalt));
  assert.ok(!k1.equals(kDiffMaster));

  // Verify exact HKDF-SHA-512 contract.
  const expected = Buffer.from(hkdfSync("sha512", masterA, saltA, Buffer.from("hushkey-entry-v2:OPENAI_API_KEY", "utf8"), 32));
  assert.ok(k1.equals(expected));

  assert.throws(() => pqc.deriveEntryKey(Buffer.alloc(0), saltA, "X"));
  assert.throws(() => pqc.deriveEntryKey(masterA, Buffer.alloc(0), "X"));
});

test("derivePassphraseKey uses Argon2id with NFKC normalization and enforces DoS bounds", () => {
  const salt = randomBytes(32);
  const fast = { memory: 1024, passes: 1, parallelism: 1 };

  const k1 = pqc.derivePassphraseKey("café-ﬁ-pass", salt, fast);
  const k2 = pqc.derivePassphraseKey("cafe\u0301-fi-pass", salt, fast);
  assert.equal(k1.length, 32);
  assert.ok(k1.equals(k2), "NFKC-equivalent passphrases must derive identical keys");

  const kOther = pqc.derivePassphraseKey("different-pass", salt, fast);
  assert.ok(!k1.equals(kOther));

  // Reject DoS and invalid parameter bounds immediately.
  assert.throws(() => pqc.derivePassphraseKey("pw", salt, { memory: 262145, passes: 1, parallelism: 1 }), /memory/i);
  assert.throws(() => pqc.derivePassphraseKey("pw", salt, { memory: 1024, passes: 13, parallelism: 1 }), /passes/i);
  assert.throws(() => pqc.derivePassphraseKey("pw", salt, { memory: 1024, passes: 1, parallelism: 5 }), /parallelism/i);
  assert.throws(() => pqc.derivePassphraseKey("pw", salt, { memory: 4, passes: 1, parallelism: 1 }), /memory/i);
  assert.throws(() => pqc.derivePassphraseKey("pw", salt, { memory: 1024, passes: 0, parallelism: 1 }), /passes/i);
  assert.throws(() => pqc.derivePassphraseKey("pw", salt, { memory: 1024, passes: 1, parallelism: 0 }), /parallelism/i);
  assert.throws(() => pqc.derivePassphraseKey("pw", salt, { memory: 1024.5, passes: 1, parallelism: 1 }), /Invalid Argon2id/);
  assert.throws(() => pqc.derivePassphraseKey("pw", Buffer.alloc(4), fast), /salt/i);
});

test("pq1 passphrase lock wrap/unwrap, wrong passphrase, tamper detection, and DoS rejection", () => {
  const masterKey = randomBytes(32);
  const pass = "correct-horse-battery-staple-2026!";

  const wrapped = pqc.wrapWithPassphrase(masterKey, pass);
  assert.equal(pqc.isPassphraseWrapped(wrapped), true);
  assert.equal(pqc.isHybridWrapped(wrapped), false);
  assert.equal(pqc.isPassphraseWrapped("hello2.abc"), false);
  assert.equal(pqc.isPassphraseWrapped(null), false);
  assert.equal(pqc.isPassphraseWrapped(undefined), false);
  assert.ok(wrapped.startsWith("pq1."));
  assert.ok(!wrapped.includes(masterKey.toString("base64")));

  const recovered = pqc.unwrapWithPassphrase(wrapped, pass);
  assert.ok(recovered.equals(masterKey));

  // Wrong passphrase error must mention "passphrase".
  assert.throws(() => pqc.unwrapWithPassphrase(wrapped, "wrong-passphrase"), /passphrase/i);

  // Tampering with ciphertext, tag, iv, or header AAD fields must fail.
  const tamperedData = mutateWrapped(wrapped, pqc.PQ_PREFIX, (o) => { o.data = flipBase64Byte(o.data); });
  assert.throws(() => pqc.unwrapWithPassphrase(tamperedData, pass), /passphrase/i);

  const tamperedTag = mutateWrapped(wrapped, pqc.PQ_PREFIX, (o) => { o.tag = flipBase64Byte(o.tag); });
  assert.throws(() => pqc.unwrapWithPassphrase(tamperedTag, pass), /passphrase/i);

  const tamperedIv = mutateWrapped(wrapped, pqc.PQ_PREFIX, (o) => { o.iv = flipBase64Byte(o.iv); });
  assert.throws(() => pqc.unwrapWithPassphrase(tamperedIv, pass), /passphrase/i);

  const tamperedSalt = mutateWrapped(wrapped, pqc.PQ_PREFIX, (o) => { o.kdf.salt = flipBase64Byte(o.kdf.salt); });
  assert.throws(() => pqc.unwrapWithPassphrase(tamperedSalt, pass), /passphrase/i);

  const tamperedCipher = mutateWrapped(wrapped, pqc.PQ_PREFIX, (o) => { o.cipher = "aes-128-gcm"; });
  assert.throws(() => pqc.unwrapWithPassphrase(tamperedCipher, pass), /Unsupported|damaged/);

  const tamperedKdf = mutateWrapped(wrapped, pqc.PQ_PREFIX, (o) => { o.kdf.name = "scrypt"; });
  assert.throws(() => pqc.unwrapWithPassphrase(tamperedKdf, pass), /Unsupported KDF/);

  const tamperedSuite = mutateWrapped(wrapped, pqc.PQ_PREFIX, (o) => { o.suite = "legacy-v0"; });
  assert.throws(() => pqc.unwrapWithPassphrase(tamperedSuite, pass), /Unsupported|damaged/);

  // Truncated GCM auth tags (4B/8B/12B) and bad IV lengths must be rejected.
  for (const truncLen of [4, 8, 12]) {
    const truncTag = mutateWrapped(wrapped, pqc.PQ_PREFIX, (o) => {
      o.tag = Buffer.from(o.tag, "base64").subarray(0, truncLen).toString("base64");
    });
    assert.throws(() => pqc.unwrapWithPassphrase(truncTag, pass), /length for tag/);
  }

  // DoS params inside stored blob must be rejected immediately without executing Argon2.
  const dosBlob = mutateWrapped(wrapped, pqc.PQ_PREFIX, (o) => { o.kdf.memory = 524288; });
  assert.throws(() => pqc.unwrapWithPassphrase(dosBlob, pass), /memory/i);

  assert.throws(() => pqc.unwrapWithPassphrase("pq1.not-valid-json!!!", pass), /damaged/);
  assert.throws(() => pqc.unwrapWithPassphrase("not-pq1", pass), /damaged/);
});

test("hybrid1 lock wrap/unwrap, parseHybridChallenge, wrong sig, wrong passphrase, and tamper", () => {
  const masterKey = randomBytes(32);
  const challenge = randomBytes(32);
  const helloSig = createHmac("sha512", "tpm-device-key").update(challenge).digest("hex");
  const wrongHelloSig = createHmac("sha512", "other-device-key").update(challenge).digest("hex");
  const pass = "quantum-resistant-hybrid-pass-99";

  const wrapped = pqc.wrapWithHybrid(helloSig, challenge, masterKey, pass);
  assert.equal(pqc.isHybridWrapped(wrapped), true);
  assert.equal(pqc.isPassphraseWrapped(wrapped), false);
  assert.ok(wrapped.startsWith("hybrid1."));

  const extractedChallenge = pqc.parseHybridChallenge(wrapped);
  assert.ok(extractedChallenge.equals(challenge));

  const recovered = pqc.unwrapWithHybrid(helloSig, wrapped, pass);
  assert.ok(recovered.equals(masterKey));

  // Wrong Hello signature with right passphrase must fail.
  assert.throws(() => pqc.unwrapWithHybrid(wrongHelloSig, wrapped, pass), /passphrase|Windows Hello/i);

  // Right Hello signature with wrong passphrase must fail.
  assert.throws(() => pqc.unwrapWithHybrid(helloSig, wrapped, "wrong-hybrid-pass"), /passphrase|Windows Hello/i);

  // Tampering with challenge, salt, data, tag, or cipher must fail.
  const tamperedChallenge = mutateWrapped(wrapped, pqc.HYBRID_PREFIX, (o) => {
    o.hello.challenge = flipBase64Byte(o.hello.challenge);
  });
  assert.throws(() => pqc.unwrapWithHybrid(helloSig, tamperedChallenge, pass));

  const tamperedData = mutateWrapped(wrapped, pqc.HYBRID_PREFIX, (o) => { o.data = flipBase64Byte(o.data); });
  assert.throws(() => pqc.unwrapWithHybrid(helloSig, tamperedData, pass));

  const tamperedCipher = mutateWrapped(wrapped, pqc.HYBRID_PREFIX, (o) => { o.cipher = "aes-256-cbc"; });
  assert.throws(() => pqc.unwrapWithHybrid(helloSig, tamperedCipher, pass), /Unsupported|damaged/);

  // DoS params rejected immediately.
  const dosBlob = mutateWrapped(wrapped, pqc.HYBRID_PREFIX, (o) => { o.kdf.passes = 50; });
  assert.throws(() => pqc.unwrapWithHybrid(helloSig, dosBlob, pass), /passes/i);
  assert.throws(() => pqc.parseHybridChallenge(dosBlob), /passes/i);

  // Invalid hex signature or short challenge rejected.
  assert.throws(() => pqc.wrapWithHybrid("not-hex!", challenge, masterKey, pass), /hex/i);
  assert.throws(() => pqc.wrapWithHybrid(helloSig, Buffer.alloc(8), masterKey, pass), /challenge/i);
});

test("hello2 (HKDF-SHA-512) wrap/unwrap, legacy hello1 (HKDF-SHA-256) compatibility, and createAndVerifyHello", async () => {
  const masterKey = randomBytes(32);
  let deviceKey = "mock-hello-key-v1";
  const calls = [];

  hello.setHelloHelper(async (action, name, challenge) => {
    calls.push(action);
    if (action === "status" || action === "delete") return { status: "ok" };
    return {
      status: "ok",
      signature: createHmac("sha256", deviceKey).update(name).update(challenge).digest("hex"),
    };
  });

  try {
    // New wrapWithHello writes hello2. with HKDF-SHA-512.
    const wrappedV2 = await hello.wrapWithHello("test-vault", masterKey);
    assert.ok(wrappedV2.startsWith("hello2."));
    assert.equal(hello.helloVersion(wrappedV2), 2);
    assert.equal(hello.isHelloWrapped(wrappedV2), true);
    assert.equal(hello.isWrapped(wrappedV2), true);
    assert.deepEqual(calls, ["create", "sign"]);

    const recoveredV2 = await hello.unwrapWithHello("test-vault", wrappedV2);
    assert.ok(recoveredV2.equals(masterKey));

    // Wrong Hello key fails on hello2.
    deviceKey = "wrong-hello-key";
    await assert.rejects(hello.unwrapWithHello("test-vault", wrappedV2), /different key/);
    deviceKey = "mock-hello-key-v1";

    // Legacy hello1. (HKDF-SHA-256 + "hushkey-hello-v1") must unwrap cleanly.
    const legacyChallenge = randomBytes(32);
    const legacySig = createHmac("sha256", deviceKey).update("test-vault").update(legacyChallenge).digest("hex");
    const legacyKey = Buffer.from(hkdfSync("sha256", Buffer.from(legacySig, "hex"), legacyChallenge, Buffer.from("hushkey-hello-v1"), 32));
    const legacyIv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", legacyKey, legacyIv);
    cipher.setAAD(Buffer.from("hushkey-hello-v1"));
    const legacyData = Buffer.concat([cipher.update(masterKey), cipher.final()]);
    const legacyStored = "hello1." + Buffer.from(JSON.stringify({
      challenge: legacyChallenge.toString("base64"),
      iv: legacyIv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: legacyData.toString("base64"),
    })).toString("base64url");

    assert.equal(hello.helloVersion(legacyStored), 1);
    assert.equal(hello.isHelloWrapped(legacyStored), true);
    assert.equal(hello.isWrapped(legacyStored), true);
    const recoveredV1 = await hello.unwrapWithHello("test-vault", legacyStored);
    assert.ok(recoveredV1.equals(masterKey));

    // Truncated GCM auth tags (4B/8B/12B) and bad IV lengths must be rejected on both hello2. and hello1.
    for (const [stored, prefix] of [[wrappedV2, "hello2."], [legacyStored, "hello1."]]) {
      for (const truncLen of [4, 8, 12]) {
        const truncTag = mutateWrapped(stored, prefix, (o) => {
          o.tag = Buffer.from(o.tag, "base64").subarray(0, truncLen).toString("base64");
        });
        await assert.rejects(hello.unwrapWithHello("test-vault", truncTag), /damaged/);
      }
      const badIv = mutateWrapped(stored, prefix, (o) => {
        o.iv = Buffer.from(o.iv, "base64").subarray(0, 8).toString("base64");
      });
      await assert.rejects(hello.unwrapWithHello("test-vault", badIv), /damaged/);
    }

    // Non-hello strings report version 0.
    assert.equal(hello.helloVersion(null), 0);
    assert.equal(hello.helloVersion(undefined), 0);
    assert.equal(hello.helloVersion("pq1.abc"), 0);
    assert.equal(hello.helloVersion("hybrid1.abc"), 0);
    assert.equal(hello.isHelloWrapped("pq1.abc"), false);

    // signWithHello & createAndVerifyHello
    const ch = randomBytes(32);
    const sig1 = await hello.signWithHello("sign", "test-vault", ch);
    const sig2 = await hello.createAndVerifyHello("test-vault", ch);
    assert.equal(sig1, sig2);

    // Non-repeatable signatures delete the key and throw.
    let counter = 0;
    let deleted = false;
    hello.setHelloHelper(async (action) => {
      if (action === "delete") {
        deleted = true;
        return { status: "ok" };
      }
      return { status: "ok", signature: `aa0${counter++}` };
    });
    await assert.rejects(hello.createAndVerifyHello("test-vault", ch), /repeatable/);
    assert.equal(deleted, true);
  } finally {
    hello.setHelloHelper();
  }
});

test("ML-KEM-1024 + ML-DSA-87 keypair, seal/open, signature-before-decrypt, tamper, and wrong-key", () => {
  const recipient = pqc.generatePqcKeypair();
  const signer = pqc.generatePqcKeypair();
  const intruder = pqc.generatePqcKeypair();

  // Validate bundle structure & matching fingerprints.
  assert.equal(recipient.publicBundle.format, "hushkey-pqc-public");
  assert.equal(recipient.publicBundle.version, 1);
  assert.equal(recipient.publicBundle.suite, "cnsa2-pqc-v1");
  assert.equal(recipient.publicBundle.kem.alg, "ml-kem-1024");
  assert.equal(recipient.publicBundle.sign.alg, "ml-dsa-87");
  assert.equal(recipient.privateBundle.format, "hushkey-pqc-private");
  assert.equal(recipient.privateBundle.fingerprint, recipient.publicBundle.fingerprint);
  assert.match(recipient.publicBundle.fingerprint, /^[0-9a-f]{64}$/);
  assert.notEqual(recipient.publicBundle.fingerprint, signer.publicBundle.fingerprint);

  const payload = JSON.stringify({ API_KEY: { value: "sk-pqc-secret-漢字-🔐", expiresAt: null, confirm: true } });

  // 1. Unsigned backup round-trip (including empty string edge case).
  const unsigned = pqc.sealPqcBackup(payload, recipient.publicBundle);
  assert.ok(!unsigned.includes("sk-pqc-secret"));
  const openedUnsigned = pqc.openPqcBackup(unsigned, recipient.privateBundle);
  assert.equal(openedUnsigned.plaintext, payload);
  assert.equal(openedUnsigned.verifiedSigner, undefined);

  const emptyBackup = pqc.sealPqcBackup("", recipient.publicBundle);
  assert.equal(pqc.openPqcBackup(emptyBackup, recipient.privateBundle).plaintext, "");

  // Unsigned backup MUST fail closed when verifySigner is provided.
  assert.throws(
    () => pqc.openPqcBackup(unsigned, recipient.privateBundle, signer.publicBundle),
    /not signed/i,
  );

  // 2. Signed backup round-trip with ML-DSA-87 verification.
  const signed = pqc.sealPqcBackup(payload, recipient.publicBundle, signer.privateBundle);
  const parsedSigned = JSON.parse(signed);
  assert.equal(parsedSigned.format, "hushkey-export");
  assert.equal(parsedSigned.version, 2);
  assert.equal(parsedSigned.mode, "ml-kem-1024");
  assert.equal(parsedSigned.suite, "cnsa2-pqc-v1");
  assert.equal(parsedSigned.kem.alg, "ml-kem-1024");
  assert.equal(parsedSigned.kdf.name, "hkdf-sha512");
  assert.equal(parsedSigned.cipher, "aes-256-gcm");
  assert.equal(parsedSigned.signature.alg, "ml-dsa-87");
  assert.equal(parsedSigned.signature.signerFingerprint, signer.publicBundle.fingerprint);

  const openedSigned = pqc.openPqcBackup(signed, recipient.privateBundle, signer.publicBundle);
  assert.equal(openedSigned.plaintext, payload);
  assert.equal(openedSigned.verifiedSigner, signer.publicBundle.fingerprint);

  // Opening signed backup without verifySigner still decrypts, without claiming verification.
  const openedNoVerify = pqc.openPqcBackup(signed, recipient.privateBundle);
  assert.equal(openedNoVerify.plaintext, payload);
  assert.equal(openedNoVerify.verifiedSigner, undefined);

  // Wrong verifySigner key fails.
  assert.throws(
    () => pqc.openPqcBackup(signed, recipient.privateBundle, intruder.publicBundle),
    /fingerprint|signature/i,
  );

  // 3. Verify-before-decrypt: tampering with ciphertext/iv/tag/kem/salt fails ML-DSA-87 verification
  // BEFORE recipient key check or decryption (even when passing intruder's private key).
  for (const tamper of [
    (e) => { e.data = flipBase64Byte(e.data); },
    (e) => { e.tag = flipBase64Byte(e.tag); },
    (e) => { e.iv = flipBase64Byte(e.iv); },
    (e) => { e.kem.ciphertext = flipBase64Byte(e.kem.ciphertext); },
    (e) => { e.kdf.salt = flipBase64Byte(e.kdf.salt); },
    (e) => { e.signature.value = flipBase64Byte(e.signature.value); },
  ]) {
    const mutated = JSON.parse(signed);
    tamper(mutated);
    assert.throws(
      () => pqc.openPqcBackup(JSON.stringify(mutated), intruder.privateBundle, signer.publicBundle),
      /ML-DSA-87 signature verification failed/,
    );
  }

  // 4. Wrong recipient private key fails (both direct fingerprint mismatch and forged recipientFingerprint).
  assert.throws(
    () => pqc.openPqcBackup(unsigned, intruder.privateBundle),
    /fingerprint mismatch/i,
  );
  const forgedRecipient = JSON.parse(unsigned);
  forgedRecipient.recipientFingerprint = intruder.publicBundle.fingerprint;
  assert.throws(
    () => pqc.openPqcBackup(JSON.stringify(forgedRecipient), intruder.privateBundle),
    /Failed to decrypt/,
  );

  // 5. Strict envelope algorithm/format validation.
  for (const bad of [
    (e) => { e.cipher = "aes-128-gcm"; },
    (e) => { e.mode = "rsa"; },
    (e) => { e.kdf.name = "hkdf-sha256"; },
    (e) => { e.kem.alg = "x25519"; },
    (e) => { e.version = 1; },
  ]) {
    const mutated = JSON.parse(unsigned);
    bad(mutated);
    assert.throws(() => pqc.openPqcBackup(JSON.stringify(mutated), recipient.privateBundle));
  }

  // 6. Algorithm substitution & fingerprint tampering in key bundles are rejected.
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const fakeBundle = {
    ...recipient.publicBundle,
    kem: { alg: "ml-kem-1024", spki: rsa.publicKey.export({ type: "spki", format: "der" }).toString("base64") },
  };
  assert.throws(() => pqc.sealPqcBackup(payload, fakeBundle), /not ML-KEM-1024/);

  const badFpBundle = { ...recipient.publicBundle, fingerprint: "0".repeat(64) };
  assert.throws(() => pqc.sealPqcBackup(payload, badFpBundle), /fingerprint/i);
});

test("runtimePqcCapabilities reports native Node 24 / OpenSSL 3.5 CNSA 2.0 readiness", () => {
  const caps = pqc.runtimePqcCapabilities();
  assert.equal(caps.node, process.version);
  assert.equal(typeof caps.openssl, "string");
  assert.ok(caps.openssl.length > 0);
  assert.equal(caps.aes256Gcm, true);
  assert.equal(caps.sha512, true);
  assert.equal(caps.argon2id, true);
  assert.equal(caps.mlKem1024, true);
  assert.equal(caps.mlDsa87, true);
  assert.equal(caps.cnsa2Ready, true);

  // Returned object must be a defensive copy.
  caps.cnsa2Ready = false;
  assert.equal(pqc.runtimePqcCapabilities().cnsa2Ready, true);
});

test("openPqcBackup verifies ML-DSA-87 signature before touching private key bundle", () => {
  const recipient = pqc.generatePqcKeypair();
  const signer = pqc.generatePqcKeypair();
  const payload = JSON.stringify({ K: { value: "secret-verify-order", expiresAt: null, confirm: true } });

  const signed = pqc.sealPqcBackup(payload, recipient.publicBundle, signer.privateBundle);
  const unsigned = pqc.sealPqcBackup(payload, recipient.publicBundle);
  const malformedPrivate = {
    format: "hushkey-pqc-private",
    version: 1,
    suite: "cnsa2-pqc-v1",
    createdAt: new Date().toISOString(),
    fingerprint: "0".repeat(64),
    kem: { alg: "ml-kem-1024", pkcs8: "not-valid-base64!!!" },
    sign: { alg: "ml-dsa-87", pkcs8: "not-valid-base64!!!" },
  };

  // Tampered signature must fail signature verification BEFORE loadPrivateBundle inspects malformedPrivate.
  const tampered = JSON.parse(signed);
  tampered.data = flipBase64Byte(tampered.data);
  assert.throws(
    () => pqc.openPqcBackup(JSON.stringify(tampered), malformedPrivate, signer.publicBundle),
    /ML-DSA-87 signature verification failed/,
  );

  // Unsigned backup must also fail before touching malformedPrivate when verifySigner is required.
  assert.throws(
    () => pqc.openPqcBackup(unsigned, malformedPrivate, signer.publicBundle),
    /not signed/i,
  );
});

test("hello strict signature hex, challenge length, whitelist helloAvailable, and AbortSignal", async () => {
  const masterKey = randomBytes(32);

  try {
    // helloAvailable uses strict whitelist: only "ok" and "missing" count as available.
    for (const [status, expected] of [
      ["ok", true],
      ["missing", true],
      ["unavailable", false],
      ["failed", false],
      ["cancelled", false],
    ]) {
      hello.setHelloHelper(async () => ({ status }));
      assert.equal(await hello.helloAvailable("test-vault"), expected, `status=${status}`);
    }

    // Invalid / short / non-hex signatures are rejected in keyFrom (never degrade to 0-byte key).
    for (const badSig of ["", "abcd", "0".repeat(30), "z".repeat(64), "a".repeat(33)]) {
      hello.setHelloHelper(async (action) =>
        action === "status" || action === "delete" ? { status: "ok" } : { status: "ok", signature: badSig },
      );
      await assert.rejects(hello.wrapWithHello("test-vault", masterKey), /invalid signature|failed/i, `badSig=${badSig}`);
    }

    // Valid helper to generate a real hello2 blob, then mutate challenge length outside 16..128 bytes.
    hello.setHelloHelper(async (action, name, challenge) => {
      if (action === "status" || action === "delete") return { status: "ok" };
      return {
        status: "ok",
        signature: createHmac("sha256", "strict-key").update(name).update(challenge).digest("hex"),
      };
    });
    const wrapped = await hello.wrapWithHello("test-vault", masterKey);
    for (const badChallengeLen of [1, 8, 15, 129, 256]) {
      const badChallenge = mutateWrapped(wrapped, "hello2.", (o) => {
        o.challenge = randomBytes(badChallengeLen).toString("base64");
      });
      await assert.rejects(hello.unwrapWithHello("test-vault", badChallenge), /damaged/, `len=${badChallengeLen}`);
    }

    // AbortSignal propagates to helper and aborts promptly.
    let seenSignal;
    hello.setHelloHelper(async (_action, _name, _challenge, signal) => {
      seenSignal = signal;
      return new Promise((resolve) => {
        signal?.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true });
      });
    });
    const ac = new AbortController();
    const pending = hello.unwrapWithHello("test-vault", wrapped, ac.signal);
    ac.abort();
    await assert.rejects(pending, /cancelled/i);
    assert.equal(seenSignal, ac.signal);
  } finally {
    hello.setHelloHelper();
  }
});

test("scrub handles single-line JSON, YAML credentials, encoded subvalues, large secrets, and linear STRUCTURAL_LINE", () => {
  // 1. Single-line JSON credential (e.g. single-line pasted GCP Service Account JSON).
  const singleLineJson = JSON.stringify({
    type: "service_account",
    project_id: "demo-project",
    private_key_id: "keyid_9f8e7d6c5b4a3210",
    private_key: "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSi\n-----END PRIVATE KEY-----\n",
    token_uri: "https://oauth2.googleapis.com/token",
    client_secret: "gcp-super-secret-value+slash/123",
  });
  const jsonScrub = createScrubber(new Map([["GCP", singleLineJson]]));
  assert.equal(jsonScrub("id=keyid_9f8e7d6c5b4a3210"), "id=[hushkey:GCP]");
  assert.equal(
    jsonScrub(`b64=${Buffer.from("gcp-super-secret-value+slash/123").toString("base64")}`),
    "b64=[hushkey:GCP]",
  );
  assert.equal(
    jsonScrub(`url=${encodeURIComponent("gcp-super-secret-value+slash/123")}`),
    "url=[hushkey:GCP]",
  );
  // Boilerplate and public URLs must remain untouched.
  assert.equal(
    jsonScrub("type=service_account uri=https://oauth2.googleapis.com/token ok=true"),
    "type=service_account uri=https://oauth2.googleapis.com/token ok=true",
  );

  // 2. Multi-line YAML credential with encoded subvalues and boilerplate filtering.
  const yamlCred = [
    "apiVersion: v1",
    "kind: Config",
    "endpoint: https://api.example.com/v1",
    "mode: production",
    "api_token: yaml-secret-token-9876543210",
    "nested:",
    "  - client_secret: 'yaml-quoted-secret+abc/def'",
  ].join("\n");
  const yamlScrub = createScrubber(new Map([["YAML", yamlCred]]));
  assert.equal(yamlScrub("leaked yaml-secret-token-9876543210!"), "leaked [hushkey:YAML]!");
  assert.equal(
    yamlScrub(`encoded ${Buffer.from("yaml-secret-token-9876543210").toString("base64")}`),
    "encoded [hushkey:YAML]",
  );
  assert.equal(
    yamlScrub(`quoted ${encodeURIComponent("yaml-quoted-secret+abc/def")}`),
    "quoted [hushkey:YAML]",
  );
  assert.equal(
    yamlScrub("apiVersion: v1 mode: production https://api.example.com/v1"),
    "apiVersion: v1 mode: production https://api.example.com/v1",
  );

  // 3. ReDoS regression: STRUCTURAL_LINE must run in linear time on adversarial structural-char prefix.
  const adversarial = `${" ".repeat(50_000)}x\nactual-secret-line-1234567890`;
  const t0 = performance.now();
  const redosScrub = createScrubber(new Map([["ADV", adversarial]]));
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 1000, `STRUCTURAL_LINE took ${Math.round(elapsed)}ms (expected linear time)`);
  assert.equal(redosScrub("leak actual-secret-line-1234567890"), "leak [hushkey:ADV]");

  // 4. Large secret (> 4096 bytes) skips full-blob URI/XML/UTF-16 explosion yet still redacts raw/base64/lines.
  const bigLines = Array.from({ length: 120 }, (_, i) => `BIGLINE_${String(i).padStart(3, "0")}_${"A".repeat(40)}`);
  const bigSecret = `-----BEGIN PRIVATE KEY-----\n${bigLines.join("\n")}\n-----END PRIVATE KEY-----`;
  assert.ok(Buffer.byteLength(bigSecret, "utf8") > 4096);
  const tBig = performance.now();
  const bigScrub = createScrubber(new Map([["BIG", bigSecret]]));
  assert.ok(performance.now() - tBig < 1000, "large secret compilation must stay fast");
  assert.equal(bigScrub(`raw ${bigLines[0]}`), "raw [hushkey:BIG]");
  assert.equal(bigScrub(`b64 ${Buffer.from(bigSecret).toString("base64")}`), "b64 [hushkey:BIG]");
});

test("isSideVault requires HUSHKEY_HOME strictly inside tmpdir and rejects forged LOCALAPPDATA", () => {
  const prevHome = process.env.HUSHKEY_HOME;
  const prevLocal = process.env.LOCALAPPDATA;
  try {
    // Current TEST_HOME is inside tmpdir -> side vault.
    assert.equal(vault.isSideVault(), true);

    // Unset HUSHKEY_HOME -> false.
    delete process.env.HUSHKEY_HOME;
    assert.equal(vault.isSideVault(), false);

    // Custom persistent path outside tmpdir -> false.
    process.env.HUSHKEY_HOME = join(homedir(), "my-real-hushkey-vault");
    assert.equal(vault.isSideVault(), false);

    // tmpdir itself (not a subdir inside it) -> false.
    process.env.HUSHKEY_HOME = tmpdir();
    assert.equal(vault.isSideVault(), false);

    // Forged LOCALAPPDATA pointing elsewhere while HUSHKEY_HOME points at real Windows AppData vault -> false.
    if (process.platform === "win32") {
      process.env.LOCALAPPDATA = join(tmpdir(), "forged-localappdata");
      process.env.HUSHKEY_HOME = join(homedir(), "AppData", "Local", "hushkey");
      assert.equal(vault.isSideVault(), false);
    }
  } finally {
    if (prevHome === undefined) delete process.env.HUSHKEY_HOME;
    else process.env.HUSHKEY_HOME = prevHome;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
  }
});

test("metadata-only purpose/group edits skip Windows Hello unlock and real unlocks forward caller reason", async () => {
  const prevHome = process.env.HUSHKEY_HOME;
  const dir = mkdtempSync(join(tmpdir(), "hushkey-meta-fastpath-"));
  process.env.HUSHKEY_HOME = dir;
  const seenReasons = [];
  let signCalls = 0;

  try {
    hello.setHelloHelper(async (action, name, challenge, _signal, reason) => {
      if (action === "status" || action === "delete") return { status: "ok" };
      if (action === "sign") {
        signCalls++;
        seenReasons.push(reason ?? "");
      }
      return {
        status: "ok",
        signature: createHmac("sha256", "fastpath-hello-key").update(name).update(challenge).digest("hex"),
      };
    });

    await vault.setSecret("META_KEY", "secret-meta-value-42", { purpose: "initial", group: "alpha", confirm: true });
    await vault.enableHelloLock();
    vault.relock();
    signCalls = 0;
    seenReasons.length = 0;

    // 1. Metadata-only updateSecret (purpose + group) must NOT trigger Windows Hello.
    const meta1 = await vault.updateSecret("META_KEY", { purpose: "updated purpose", group: "beta" });
    assert.equal(signCalls, 0);
    assert.equal(meta1.purpose, "updated purpose");
    assert.equal(meta1.group, "beta");

    // 2. Metadata-only saveSecretAtomic (unchanged confirm/expires/value/name) must NOT trigger Windows Hello.
    const saved = await vault.saveSecretAtomic({
      name: "META_KEY",
      purpose: "final purpose",
      group: "gamma",
      confirm: true,
    });
    assert.equal(signCalls, 0);
    assert.equal(saved.stored, false);
    assert.equal(saved.meta.group, "gamma");

    // 3. Real decrypt (peekSecret) triggers Hello once and forwards the exact caller reason string.
    const plain = await vault.peekSecret("META_KEY", undefined, "search-toolkit · 读取 6 把密钥");
    assert.equal(plain, "secret-meta-value-42");
    assert.equal(signCalls, 1);
    assert.deepEqual(seenReasons, ["search-toolkit · 读取 6 把密钥"]);
  } finally {
    vault.relock();
    await vault.destroyVault().catch(() => {});
    hello.setHelloHelper();
    if (prevHome === undefined) delete process.env.HUSHKEY_HOME;
    else process.env.HUSHKEY_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
