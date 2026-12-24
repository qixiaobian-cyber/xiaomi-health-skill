// 小米账号/健康云接口的签名与加密实现。
// 与社区已验证的协议保持一致：RC4(signed_nonce) + SHA1 签名 + base64 表单。
import crypto from 'node:crypto';

export function rc4Crypt(key, payload) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + s[i] + key[i % key.length]) % 256;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  let i = 0;
  j = 0;
  const nextByte = () => {
    i = (i + 1) % 256;
    j = (j + s[i]) % 256;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
    return s[(s[i] + s[j]) % 256];
  };
  for (let k = 0; k < 1024; k += 1) nextByte();
  const out = Buffer.alloc(payload.length);
  for (let k = 0; k < payload.length; k += 1) out[k] = payload[k] ^ nextByte();
  return out;
}

export function generateNonce(nowMs = Date.now()) {
  const raw = Buffer.alloc(12);
  crypto.randomFillSync(raw, 0, 8);
  raw.writeUInt32BE(Math.floor(nowMs / 1000 / 60) >>> 0, 8);
  return raw;
}

export function generateSignedNonce(ssecurity, nonce) {
  return crypto.createHash('sha256').update(Buffer.concat([ssecurity, nonce])).digest();
}

export function generateSignature(method, path, values, signedNonce) {
  let base = `${method}&${path}&data=${values.data}`;
  if (Object.prototype.hasOwnProperty.call(values, 'rc4_hash__')) {
    base += `&rc4_hash__=${values.rc4_hash__}`;
  }
  base += `&${signedNonce.toString('base64')}`;
  return crypto.createHash('sha1').update(base).digest('base64');
}

export function serializeEncryptedForm(method, path, payload, ssecurity, nonce) {
  const signedNonce = generateSignedNonce(ssecurity, nonce);
  const form = { data: JSON.stringify(payload) };
  form.rc4_hash__ = generateSignature(method, path, form, signedNonce);
  const encrypted = {};
  for (const [key, value] of Object.entries(form)) {
    encrypted[key] = rc4Crypt(signedNonce, Buffer.from(value, 'utf8')).toString('base64');
  }
  encrypted.signature = generateSignature(method, path, encrypted, signedNonce);
  encrypted._nonce = nonce.toString('base64');
  return new URLSearchParams(encrypted).toString();
}

export function decryptResponse(signedNonce, text) {
  const raw = rc4Crypt(signedNonce, Buffer.from(String(text).trim(), 'base64'));
  return JSON.parse(raw.toString('utf8'));
}
