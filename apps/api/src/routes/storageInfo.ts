import { statfs } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { INTERNAL_CALL_HEADER, internalCallBinding, verifyInternalCall } from '@ia-foss/core';

/**
 * Where item files are kept and how much room is left — for the administration page only.
 * Called by this archive's own web app with a signed request (core `internal-call`); 404 otherwise.
 *
 *   GET /internal/storage → { backend: 'local'|'s3', kept: boolean, freeBytes?, totalBytes? }
 *
 * `kept` is false when no folder was configured and files go to a temporary one (a development
 * set-up). Free space is that of the disk holding the folder; with S3 it is not known here.
 */
export function registerStorageInfoRoutes(app: FastifyInstance, env: NodeJS.ProcessEnv = process.env): void {
  app.get('/internal/storage', async (req, reply) => {
    const h = req.headers[INTERNAL_CALL_HEADER];
    const asked = internalCallBinding(req.method, req.url, undefined);
    if (!verifyInternalCall(Array.isArray(h) ? h[0] : h, 'admin-storage', app.config.authSecret, Date.now(), asked)) {
      return reply.status(404).send({ error: 'Not found' });
    }
    const backend = (env.IA_BLOB_BACKEND ?? '').trim().toLowerCase() === 's3' ? 's3' : 'local';
    const dir = env.IA_BLOB_DIR?.trim();
    if (backend === 's3') return reply.send({ backend, kept: true });
    if (!dir) return reply.send({ backend, kept: false });
    try {
      const s = await statfs(dir, { bigint: true });
      return reply.send({
        backend,
        kept: true,
        // what an ordinary process may still use, not what only the system may
        freeBytes: (s.bavail * s.bsize).toString(),
        totalBytes: (s.blocks * s.bsize).toString(),
      });
    } catch {
      return reply.send({ backend, kept: true });
    }
  });
}
