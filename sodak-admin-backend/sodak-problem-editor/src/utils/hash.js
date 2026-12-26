import crypto from 'node:crypto';

export const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
export const randomToken = (bytes = 48) => crypto.randomBytes(bytes).toString('base64url');
