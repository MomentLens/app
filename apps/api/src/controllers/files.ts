import type { Request, Response } from 'express';

import type { FileLink, PhotoSpace } from '../lib/files';
import type { PresignGet } from '../lib/r2';

// The two addresses nginx calls about a link to a file on the server's disk (D-209). Neither takes
// a session: the link is the permission, signed by the serving endpoint or by pre-flight after its
// own check. nginx refuses both paths from outside (scripts/provision.sh), and the signature is
// checked here either way. nginx reads the status alone, so neither sends an error body.

function linkIn(req: Request): FileLink {
  return {
    method: req.get('X-File-Method'),
    key: req.get('X-File-Key'),
    expires: req.get('X-File-Expires'),
    signature: req.get('X-File-Signature'),
    contentType: req.get('Content-Type'),
  };
}

// GET /internal/files/check, before nginx takes or gives a byte.
export function checkFileLinkController(space: PhotoSpace | null) {
  return (req: Request, res: Response): void => {
    const good = space !== null && space.checkLink(linkIn(req)) !== null;
    res.status(good ? 204 : 403).end();
  };
}

// GET /internal/files/moved, when a view link is good and its file has left the disk. The link to
// R2 lives as long as the one it replaces, so nobody gains time by asking late.
export function movedFileController(space: PhotoSpace | null, presignGet: PresignGet) {
  return async (req: Request, res: Response): Promise<void> => {
    const link = linkIn(req);
    const seconds = space?.checkLink(link) ?? null;
    if (seconds === null || link.method !== 'GET' || link.key === undefined) {
      res.status(403).end();
      return;
    }
    res
      .status(302)
      .set('Location', await presignGet(link.key, seconds))
      .end();
  };
}
