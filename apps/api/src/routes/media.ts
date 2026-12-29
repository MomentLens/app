import { Router } from 'express';
import type { RequestHandler } from 'express';

import { jsonBody } from '../middleware/body';

export interface MediaHandlers {
  status: RequestHandler;
  preflight: RequestHandler;
  complete: RequestHandler;
  detail: RequestHandler;
  remove: RequestHandler;
  flag: RequestHandler;
  listAlbum: RequestHandler;
  listChanges: RequestHandler;
  listUploaders: RequestHandler;
  listPeople: RequestHandler;
  listPhotoFaces: RequestHandler;
  serveImages: RequestHandler;
}

// requireAuth runs on each route, before the body is read, so an unauthenticated request is
// answered 401 without parsing anything it sent. Pre-flight reads JSON only, and completion,
// detail, delete and flag read no body, so no image byte is ever read here (root invariant 5).
export function mediaRouter(auth: RequestHandler, handlers: MediaHandlers): Router {
  const router = Router();
  router.get('/events/:eventId/media/uploaders', auth, handlers.listUploaders);
  router.get('/events/:eventId/media/people', auth, handlers.listPeople);
  router.get('/events/:eventId/media/:mediaId/faces', auth, handlers.listPhotoFaces);
  router.get('/events/:eventId/media', auth, handlers.listAlbum);
  router.get('/events/:eventId/changes', auth, handlers.listChanges);
  router.post('/events/:eventId/media/images', auth, jsonBody, handlers.serveImages);
  router.post('/events/:eventId/media/status', auth, jsonBody, handlers.status);
  router.post('/events/:eventId/media/preflight', auth, jsonBody, handlers.preflight);
  router.post('/media/:mediaId/complete', auth, handlers.complete);
  router.post('/media/:mediaId/flags', auth, handlers.flag);
  router.get('/media/:mediaId', auth, handlers.detail);
  router.delete('/media/:mediaId', auth, handlers.remove);
  return router;
}
