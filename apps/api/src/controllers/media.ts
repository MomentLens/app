import type { Request, Response } from 'express';

import {
  CompleteUploadResponse,
  DeleteMediaResponse,
  FlagPhotoResponse,
  ListAlbumRequest,
  ListAlbumResponse,
  ListChangesRequest,
  ListChangesResponse,
  ListPeopleRequest,
  ListPeopleResponse,
  ListPhotoFacesResponse,
  ListUploadersRequest,
  ListUploadersResponse,
  MediaDetailResponse,
  MediaImagesRequest,
  MediaImagesResponse,
  MediaStatusRequest,
  MediaStatusResponse,
  PreflightUploadRequest,
  PreflightUploadResponse,
} from '@momentlens/shared-types';

import type { PresignGet } from '../lib/r2';
import { authenticatedUser } from '../middleware/auth';
import { parseInput, PathId } from '../middleware/body';
import { listAlbum, listUploaders } from '../services/album';
import type { AlbumStore } from '../services/album';
import { listChanges } from '../services/changes';
import type { ChangeStore } from '../services/changes';
import type { EventStore } from '../services/events';
import { listPeople, listPhotoFaces } from '../services/faces';
import type { FaceStore } from '../services/faces';
import { serveMediaImages } from '../services/media-images';
import type { ServeImagesDeps } from '../services/media-images';
import {
  completeUpload,
  deleteMedia,
  getMediaDetail,
  mediaStatus,
  preflightUpload,
} from '../services/media';
import type { MediaDeps, MediaStore } from '../services/media';
import { flagPhoto } from '../services/photo-flags';
import type { PhotoFlagStore } from '../services/photo-flags';

// Each answer is parsed with its contract before sending, so a value the contract rejects is a 500,
// not a bad body. A pre-flight answer holds signed URLs, so no cache may keep either.

// POST /events/{eventId}/media/preflight. 201 when this call created the media row, 200 when it
// resumed the caller's own unfinished one (D-122).
export function preflightUploadController(deps: MediaDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const request = parseInput(PreflightUploadRequest, req.body);
    const { created, upload } = await preflightUpload(deps, id, eventId, request);
    res
      .status(created ? 201 : 200)
      .set('Cache-Control', 'no-store')
      .json(PreflightUploadResponse.parse(upload));
  };
}

// POST /media/{mediaId}/complete. The request has no body.
export function completeUploadController(deps: MediaDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const mediaId = parseInput(PathId, req.params.mediaId);
    const answer = await completeUpload(deps, id, mediaId);
    res.set('Cache-Control', 'no-store').json(CompleteUploadResponse.parse(answer));
  };
}

export function mediaStatusController(deps: Pick<MediaDeps, 'events' | 'media'>) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const request = parseInput(MediaStatusRequest, req.body);
    const answer = await mediaStatus(deps, id, eventId, request);
    res.set('Cache-Control', 'no-store').json(MediaStatusResponse.parse(answer));
  };
}

// GET /events/{eventId}/media
export function listAlbumController(events: EventStore, album: AlbumStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const request = parseInput(ListAlbumRequest, req.query);
    const answer = await listAlbum(events, album, eventId, id, request);
    res.set('Cache-Control', 'no-store').json(ListAlbumResponse.parse(answer));
  };
}

// GET /events/{eventId}/changes
export function listChangesController(events: EventStore, changes: ChangeStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const request = parseInput(ListChangesRequest, req.query);
    const answer = await listChanges(events, changes, eventId, id, request);
    res.set('Cache-Control', 'no-store').json(ListChangesResponse.parse(answer));
  };
}

// GET /events/{eventId}/media/uploaders
export function listUploadersController(
  events: EventStore,
  album: AlbumStore,
  presignGet: PresignGet,
) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const request = parseInput(ListUploadersRequest, req.query);
    const answer = await listUploaders(events, album, eventId, id, presignGet, request);
    res.set('Cache-Control', 'no-store').json(ListUploadersResponse.parse(answer));
  };
}

// GET /events/{eventId}/media/people. The viewer is the session's user; only cursor is read.
export function listPeopleController(events: EventStore, faces: FaceStore, presignGet: PresignGet) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const request = parseInput(ListPeopleRequest, req.query);
    const answer = await listPeople(events, faces, eventId, id, presignGet, request);
    res.set('Cache-Control', 'no-store').json(ListPeopleResponse.parse(answer));
  };
}

// GET /events/{eventId}/media/{mediaId}/faces. No cache may keep it: a match can change without a
// variant_version bump, so the app asks again each time the strip opens (D-176).
export function listPhotoFacesController(events: EventStore, faces: FaceStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const mediaId = parseInput(PathId, req.params.mediaId);
    const answer = await listPhotoFaces(events, faces, eventId, mediaId, id);
    res.set('Cache-Control', 'no-store').json(ListPhotoFacesResponse.parse(answer));
  };
}

// POST /events/{eventId}/media/images
export function mediaImagesController(deps: ServeImagesDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const request = parseInput(MediaImagesRequest, req.body);
    const answer = await serveMediaImages(deps, id, eventId, request);
    res.set('Cache-Control', 'no-store').json(MediaImagesResponse.parse(answer));
  };
}

// GET /media/{mediaId}. No body and no query parameters (D-179).
export function getMediaDetailController(media: MediaStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const mediaId = parseInput(PathId, req.params.mediaId);
    const answer = await getMediaDetail(media, id, mediaId);
    res.set('Cache-Control', 'no-store').json(MediaDetailResponse.parse(answer));
  };
}

// DELETE /media/{mediaId}. No body (D-130, D-160, D-179).
export function deleteMediaController(deps: Pick<MediaDeps, 'media' | 'logger'>) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const mediaId = parseInput(PathId, req.params.mediaId);
    const answer = await deleteMedia(deps, id, mediaId);
    res.set('Cache-Control', 'no-store').json(DeleteMediaResponse.parse(answer));
  };
}

// POST /media/{mediaId}/flags. No body; 201 on first flag and 200 on repeat (D-179).
export function flagPhotoController(photoFlags: PhotoFlagStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const mediaId = parseInput(PathId, req.params.mediaId);
    const { created, answer } = await flagPhoto(photoFlags, id, mediaId);
    res
      .status(created ? 201 : 200)
      .set('Cache-Control', 'no-store')
      .json(FlagPhotoResponse.parse(answer));
  };
}
