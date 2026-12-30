import { Router } from 'express';
import type { RequestHandler } from 'express';

export interface FilesHandlers {
  check: RequestHandler;
  moved: RequestHandler;
}

// Only nginx calls these, and it sends no body, so no photo byte is ever read here (root
// invariant 5).
export function filesRouter(handlers: FilesHandlers): Router {
  const router = Router();
  router.get('/internal/files/check', handlers.check);
  router.get('/internal/files/moved', handlers.moved);
  return router;
}
