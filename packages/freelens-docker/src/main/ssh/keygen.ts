import { utils } from "ssh2";

/** New ed25519 key pair: OpenSSH private key and `ssh-ed25519 <b64> <comment>` public line. */
export function generateKeyPair(comment: string): { privateKey: string; publicKey: string } {
  const pair = utils.generateKeyPairSync("ed25519", { comment });
  return { privateKey: pair.private, publicKey: pair.public };
}

/** Validates an unencrypted private key and returns its OpenSSH public line. */
export function parsePrivateKey(pem: string): { publicKey: string } {
  const parsed = utils.parseKey(pem);
  if (parsed instanceof Error) {
    if (/encrypted|passphrase/i.test(parsed.message)) throw new Error("encrypted keys are not supported");
    throw new Error(`invalid private key: ${parsed.message}`);
  }
  if (!parsed.isPrivateKey()) throw new Error("not a private key");
  const line = `${parsed.type} ${parsed.getPublicSSH().toString("base64")}`;
  return { publicKey: parsed.comment ? `${line} ${parsed.comment}` : line };
}
