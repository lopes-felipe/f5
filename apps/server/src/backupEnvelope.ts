import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import type { Readable } from "node:stream";

const MAGIC = Buffer.from("F5BACKUP3\n");
const KDF_PROFILE = "scrypt-hkdf-v3";
const LEGACY_KDF_PROFILE = "scrypt-v3";
const CHUNK_BYTES = 64 * 1024;
const TAG_BYTES = 16;
const MAX_HEADER_BYTES = 1024;
const KEY_CHECK_LABEL = "f5-backup-key-check-v3";

interface Envelope {
  readonly header: Buffer;
  readonly key: Buffer;
  readonly prefix: Buffer;
}

let pendingDerivation: Promise<unknown> = Promise.resolve();
function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  const result = pendingDerivation.then(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        scrypt(
          password,
          salt,
          32,
          { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 },
          (error, key) => (error ? reject(error) : resolve(key)),
        );
      }),
  );
  pendingDerivation = result.catch(() => undefined);
  return result;
}

function keyCheck(key: Buffer): Buffer {
  return createHmac("sha256", key).update(KEY_CHECK_LABEL).digest();
}

function envelopeKeys(root: Buffer, profile: string): { encryption: Buffer; check: Buffer } {
  if (profile === LEGACY_KDF_PROFILE) return { encryption: root, check: root };
  try {
    const subkey = (label: string) => Buffer.from(hkdfSync("sha256", root, "", label, 32));
    return {
      encryption: subkey("f5-backup-aes-gcm-v3"),
      check: subkey(KEY_CHECK_LABEL),
    };
  } finally {
    root.fill(0);
  }
}

export async function makeBackupEnvelope(password: string): Promise<Envelope> {
  const salt = randomBytes(16);
  const prefix = randomBytes(8);
  const { encryption: key, check } = envelopeKeys(await deriveKey(password, salt), KDF_PROFILE);
  const checkValue = keyCheck(check);
  check.fill(0);
  const body = Buffer.from(
    JSON.stringify({
      version: 3,
      kdfProfile: KDF_PROFILE,
      salt: salt.toString("base64"),
      keyCheck: checkValue.toString("base64"),
      noncePrefix: prefix.toString("base64"),
    }),
  );
  const size = Buffer.alloc(2);
  size.writeUInt16BE(body.length);
  const header = Buffer.concat([MAGIC, size, body]);
  return { header, key, prefix };
}

function nonce(prefix: Buffer, counter: number): Buffer {
  if (counter > 0xffffffff) throw new Error("Backup contains too many encryption chunks.");
  const iv = Buffer.alloc(12);
  prefix.copy(iv);
  iv.writeUInt32BE(counter, 8);
  return iv;
}

function chunkHeader(length: number, final: boolean): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(length);
  header.writeUInt8(final ? 1 : 0, 4);
  return header;
}

export async function* encryptBackupBody(
  source: AsyncIterable<Buffer>,
  envelope: Envelope,
): AsyncGenerator<Buffer> {
  const { header, key, prefix } = envelope;
  const pending = Buffer.alloc(CHUNK_BYTES);
  const encrypt = (bytes: Buffer, index: number, final: boolean) => {
    const framing = chunkHeader(bytes.length, final);
    const cipher = createCipheriv("aes-256-gcm", key, nonce(prefix, index));
    cipher.setAAD(Buffer.concat([header, framing]));
    return Buffer.concat([framing, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  };
  let length = 0;
  let index = 0;
  try {
    yield header;
    for await (const bytes of source) {
      for (let offset = 0; offset < bytes.length; ) {
        const count = Math.min(CHUNK_BYTES - length, bytes.length - offset);
        bytes.copy(pending, length, offset, offset + count);
        length += count;
        offset += count;
        if (length === CHUNK_BYTES) {
          yield encrypt(pending, index++, false);
          length = 0;
        }
      }
    }
    yield encrypt(pending.subarray(0, length), index, true);
  } finally {
    pending.fill(0);
    key.fill(0);
  }
}

/** Reads only the requested prefix, retaining any unused bytes from the current input chunk. */
class EnvelopeReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private remainder = Buffer.alloc(0);
  constructor(source: Readable) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async read(size: number): Promise<Buffer> {
    const result = Buffer.alloc(size);
    let length = 0;
    while (length < size) {
      if (this.remainder.length === 0) {
        const next = await this.iterator.next();
        if (next.done) throw new Error("Backup data is truncated.");
        this.remainder = Buffer.from(next.value);
      }
      const count = this.remainder.copy(
        result,
        length,
        0,
        Math.min(size - length, this.remainder.length),
      );
      length += count;
      this.remainder = this.remainder.subarray(count);
    }
    return result;
  }

  async *rest(): AsyncGenerator<Buffer> {
    try {
      yield this.remainder;
      for (;;) {
        const next = await this.iterator.next();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await this.close();
    }
  }

  async close() {
    await this.iterator.return?.();
  }
}

function decodeBase64(value: unknown, length: number): Buffer {
  if (typeof value !== "string" || value.length !== Math.ceil(length / 3) * 4)
    throw new Error("Invalid encrypted backup header.");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== length || bytes.toString("base64") !== value)
    throw new Error("Invalid encrypted backup header.");
  return bytes;
}

async function* decryptBackupBody(
  reader: EnvelopeReader,
  envelope: Envelope,
): AsyncGenerator<Buffer> {
  const { header, key, prefix } = envelope;
  try {
    for (let index = 0; ; index++) {
      const framing = await reader.read(5);
      const length = framing.readUInt32BE();
      const final = framing.readUInt8(4);
      if (final > 1 || length > CHUNK_BYTES || (final === 0 && length !== CHUNK_BYTES))
        throw new Error("Invalid encrypted backup chunk.");
      const bytes = await reader.read(length);
      const tag = await reader.read(TAG_BYTES);
      const decipher = createDecipheriv("aes-256-gcm", key, nonce(prefix, index));
      decipher.setAAD(Buffer.concat([header, framing]));
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(bytes), decipher.final()]);
      if (final) {
        for await (const remainder of reader.rest()) {
          if (remainder.length) throw new Error("Encrypted backup contains trailing data.");
        }
        yield plain;
        return;
      }
      yield plain;
    }
  } finally {
    key.fill(0);
    await reader.close();
  }
}

export async function openBackupBody(source: Readable, password?: string) {
  const reader = new EnvelopeReader(source);
  try {
    const magic = await reader.read(MAGIC.length);
    if (!magic.equals(MAGIC)) {
      return {
        encrypted: false,
        body: (async function* () {
          yield magic;
          yield* reader.rest();
        })(),
      };
    }
    if (!password) throw new Error("This backup is encrypted and requires a password.");
    const size = await reader.read(2);
    const length = size.readUInt16BE();
    if (length === 0 || length > MAX_HEADER_BYTES)
      throw new Error("Invalid encrypted backup header.");
    const bytes = await reader.read(length);
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null)
      throw new Error("Invalid encrypted backup header.");
    const metadata = parsed as Record<string, unknown>;
    if (
      metadata.version !== 3 ||
      (metadata.kdfProfile !== KDF_PROFILE && metadata.kdfProfile !== LEGACY_KDF_PROFILE)
    )
      throw new Error("Unsupported backup encryption profile.");
    const salt = decodeBase64(metadata.salt, 16);
    const prefix = decodeBase64(metadata.noncePrefix, 8);
    const expected = decodeBase64(metadata.keyCheck, 32);
    const { encryption: key, check } = envelopeKeys(
      await deriveKey(password, salt),
      metadata.kdfProfile,
    );
    const checkValue = keyCheck(check);
    if (check !== key) check.fill(0);
    if (!timingSafeEqual(expected, checkValue)) {
      key.fill(0);
      throw new Error("Incorrect backup password or invalid backup header.");
    }
    return {
      encrypted: true,
      body: decryptBackupBody(reader, { header: Buffer.concat([magic, size, bytes]), key, prefix }),
    };
  } catch (error) {
    await reader.close();
    throw error;
  }
}
