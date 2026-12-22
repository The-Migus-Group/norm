export interface DpopKeyProvider {
  thumbprint(): Promise<string>;
  proof(input: {
    method: string;
    url: string;
    accessToken?: string;
  }): Promise<string>;
}

interface StoredKeyPair {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

export class DpopKeyManager implements DpopKeyProvider {
  private pairPromise?: Promise<StoredKeyPair>;

  constructor(private readonly clientId: string) {}

  async thumbprint(): Promise<string> {
    const jwk = await crypto.subtle.exportKey(
      "jwk",
      (await this.keyPair()).publicKey,
    );
    return rfc7638Thumbprint(jwk);
  }

  async proof(input: {
    method: string;
    url: string;
    accessToken?: string;
  }): Promise<string> {
    const pair = await this.keyPair();
    const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const payload: Record<string, string | number> = {
      jti: randomUrlSafe(24),
      htm: input.method.toUpperCase(),
      htu: normalizeDpopUrl(input.url),
      iat: Math.floor(Date.now() / 1000),
    };
    if (input.accessToken) {
      payload["ath"] = base64Url(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(input.accessToken),
          ),
        ),
      );
    }
    const header = base64Url(encodeUtf8(JSON.stringify({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: {
        kty: publicJwk.kty,
        crv: publicJwk.crv,
        x: publicJwk.x,
        y: publicJwk.y,
      },
    })));
    const body = base64Url(encodeUtf8(JSON.stringify(payload)));
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      encodeUtf8(`${header}.${body}`).buffer as ArrayBuffer,
    );
    return `${header}.${body}.${base64Url(new Uint8Array(signature))}`;
  }

  private keyPair(): Promise<StoredKeyPair> {
    this.pairPromise ??= loadOrCreateKeyPair(this.clientId);
    return this.pairPromise;
  }
}

async function loadOrCreateKeyPair(clientId: string): Promise<StoredKeyPair> {
  if (typeof indexedDB !== "undefined") {
    const database = await openDatabase();
    const stored = await readRecord(database, clientId);
    if (stored) {
      if (!isStoredKeyPair(stored)) {
        throw new Error("The stored DPoP key pair is invalid");
      }
      return stored;
    }
    const pair = await generateKeyPair();
    await writeRecord(database, clientId, pair);
    return pair;
  }

  function isStoredKeyPair(value: unknown): value is StoredKeyPair {
    if (!value || typeof value !== "object") return false;
    const pair = value as Partial<StoredKeyPair>;
    const privateKey = pair.privateKey;
    const publicKey = pair.publicKey;
    if (!privateKey || !publicKey) return false;
    const privateAlgorithm = privateKey.algorithm as EcKeyAlgorithm;
    const publicAlgorithm = publicKey.algorithm as EcKeyAlgorithm;
    return privateKey.type === "private" &&
      privateKey.extractable === false &&
      privateAlgorithm.name === "ECDSA" &&
      privateAlgorithm.namedCurve === "P-256" &&
      privateKey.usages.includes("sign") &&
      publicKey.type === "public" &&
      publicKey.extractable === true &&
      publicAlgorithm.name === "ECDSA" &&
      publicAlgorithm.namedCurve === "P-256" &&
      publicKey.usages.includes("verify");
  }
  return generateKeyPair();
}

async function generateKeyPair(): Promise<StoredKeyPair> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const privatePkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const nonExtractablePrivateKey = await crypto.subtle.importKey(
    "pkcs8",
    privatePkcs8,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  return {
    privateKey: nonExtractablePrivateKey,
    publicKey: pair.publicKey,
  };
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("norm-dpop", 1);
    request.onerror = () => reject(new Error("The DPoP key store is unavailable"));
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("keys")) {
        request.result.createObjectStore("keys");
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
}

function readRecord(
  database: IDBDatabase,
  clientId: string,
): Promise<StoredKeyPair | null> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction("keys", "readonly");
    const request = transaction.objectStore("keys").get(clientId);
    request.onerror = () => reject(new Error("The DPoP key could not be read"));
    request.onsuccess = () => {
      const result = request.result as StoredKeyPair | undefined;
      resolve(result ?? null);
    };
  });
}

function writeRecord(
  database: IDBDatabase,
  clientId: string,
  pair: StoredKeyPair,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction("keys", "readwrite");
    const request = transaction.objectStore("keys").put(pair, clientId);
    request.onerror = () => reject(new Error("The DPoP key could not be stored"));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(new Error("The DPoP key could not be stored"));
  });
}

function normalizeDpopUrl(value: string): string {
  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(value) as Uint8Array<ArrayBuffer>;
}

// RFC 7638 JWK thumbprint: hash the lexicographically ordered required
// members over the required curve parameters with no whitespace.
async function rfc7638Thumbprint(jwk: JsonWebKey): Promise<string> {
  const members = ["crv", "kty", "x", "y"]
    .map((name) => `"${name}":"${jwk[name as "crv" | "kty" | "x" | "y"]}"`)
    .join(",");
  const canonical = `{${members}}`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encodeUtf8(canonical),
  );
  return base64Url(new Uint8Array(digest));
}

function base64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function randomUrlSafe(byteLength: number): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}
