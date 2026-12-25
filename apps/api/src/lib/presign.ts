import { createHash, createHmac } from 'node:crypto';

export interface SigningKeys {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

const REGION = 'auto';
const SERVICE = 's3';

// Every byte outside RFC 3986's unreserved set, as SigV4 asks. encodeURIComponent leaves five more.
function encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

const hmac = (key: string | Buffer, data: string) =>
  createHmac('sha256', key).update(data).digest();

// Presigns one R2 request with AWS Signature Version 4, in node:crypto alone. It gives the URL the
// AWS SDK gives, which tests/unit/presign.test.ts checks. The SDK builds and runs its whole request
// pipeline for each URL, so an album page's 50 links took 6 ms of the API's one thread; here they
// take 0.3. The key derived from the secret is good for one UTC day and is kept until the next.
//
// It checks nothing about who asked: the caller has already decided (root invariant 3).
export function createPresigner(keys: SigningKeys) {
  const host = `${keys.bucket}.${keys.accountId}.r2.cloudflarestorage.com`;
  let keyDay = '';
  let signingKey = Buffer.alloc(0);

  return (
    request: {
      method: 'GET' | 'PUT';
      key: string;
      expiresIn: number;
      // Signed, so the upload must be sent with exactly this type.
      contentType?: string;
      // Signed, so R2 stores the object only when nothing exists at the key yet (D-212).
      ifNoneMatch?: string;
    },
    now = new Date(),
  ): string => {
    const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
    const day = stamp.slice(0, 8);
    if (day !== keyDay) {
      const dated = hmac(`AWS4${keys.secretAccessKey}`, day);
      signingKey = hmac(hmac(hmac(dated, REGION), SERVICE), 'aws4_request');
      keyDay = day;
    }
    const scope = `${day}/${REGION}/${SERVICE}/aws4_request`;
    const path = `/${request.key.split('/').map(encode).join('/')}`;
    const headers: [string, string][] = [['host', host]];
    if (request.contentType !== undefined) headers.push(['content-type', request.contentType]);
    if (request.ifNoneMatch !== undefined) headers.push(['if-none-match', request.ifNoneMatch]);
    headers.sort(([a], [b]) => (a < b ? -1 : 1));
    const signedHeaders = headers.map(([name]) => name).join(';');
    // In the order SigV4 sorts them, so this is the canonical query as well as the one sent.
    const query = [
      'X-Amz-Algorithm=AWS4-HMAC-SHA256',
      'X-Amz-Content-Sha256=UNSIGNED-PAYLOAD',
      `X-Amz-Credential=${encode(`${keys.accessKeyId}/${scope}`)}`,
      `X-Amz-Date=${stamp}`,
      `X-Amz-Expires=${request.expiresIn}`,
      `X-Amz-SignedHeaders=${encode(signedHeaders)}`,
      `x-id=${request.method === 'GET' ? 'GetObject' : 'PutObject'}`,
    ].join('&');
    const canonical = [
      request.method,
      path,
      query,
      ...headers.map(([name, value]) => `${name}:${value}`),
      '',
      signedHeaders,
      'UNSIGNED-PAYLOAD',
    ].join('\n');
    const digest = createHash('sha256').update(canonical).digest('hex');
    const signature = hmac(signingKey, `AWS4-HMAC-SHA256\n${stamp}\n${scope}\n${digest}`);
    return `https://${host}${path}?${query}&X-Amz-Signature=${signature.toString('hex')}`;
  };
}
