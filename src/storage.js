import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/** null إذا لم يضبط R2 (فتعطل ميزة الملفات فقط). */
export function makeStorage({ accountId, accessKeyId, secretAccessKey, bucket }) {
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
    // مع R2: بدون حساب CRC تلقائي، وإلا تُضاف بارامترات checksum للرابط الموقّع فيفشل الرفع.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return {
    presignPut: (key, mime, size) =>
      getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: mime, ContentLength: size }), {
        expiresIn: 300,
      }),
    presignGet: (key) => getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 600 }),
    /** {size, mime} أو null إن لم يوجد. */
    async head(key) {
      try {
        const r = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return { size: r.ContentLength, mime: r.ContentType };
      } catch (e) {
        if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) return null;
        throw e;
      }
    },
    copy: (from, to) =>
      s3.send(new CopyObjectCommand({ Bucket: bucket, CopySource: `${bucket}/${from}`, Key: to })),
    remove: (key) => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })),
  };
}
