import type { Request, Response } from 'express';

import {
  ActivateDoNotPublishResponse,
  AlbumStatusResponse,
  ArchiveEventResponse,
  CreateCoverUploadResponse,
  CreateEventRequest,
  CreateEventResponse,
  DeleteEventResponse,
  GetEventResponse,
  GetEventSettingsResponse,
  ListEventsRequest,
  ListEventsResponse,
  MarkEventViewedResponse,
  SetAlbumRequest,
  SetAlbumResponse,
  SetEventCoverRequest,
  SetEventCoverResponse,
  UpdateEventSettingsRequest,
  UpdateEventSettingsResponse,
} from '@momentlens/shared-types';

import type { DeleteObject, ObjectSize, PresignGet, PresignPut } from '../lib/r2';
import { authenticatedUser } from '../middleware/auth';
import { parseInput, PathId } from '../middleware/body';
import {
  activateDoNotPublish,
  archiveEvent,
  createEvent,
  deleteEvent,
  getAlbumStatus,
  getEvent,
  getEventSettings,
  listEvents,
  markEventViewed,
  setAlbumOpen,
  setEventCover,
  startCoverUpload,
  updateEventSettings,
} from '../services/events';
import type { EventStore } from '../services/events';
import type { ConsentStore } from '../services/profiles';
import type { Notifier } from '../services/push';

// Every response is parsed with its contract before sending, so a stored row the contract rejects
// is a 500, not a bad body. Each carries URLs signed for this caller, so no cache may keep it.

// POST /events (D-110). 201 when this call made the event, 200 when its requestId repeated.
export function createEventController(events: EventStore, presignGet: PresignGet) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const request = parseInput(CreateEventRequest, req.body);
    const { created, event } = await createEvent(events, presignGet, id, request);
    res
      .status(created ? 201 : 200)
      .set('Cache-Control', 'no-store')
      .json(CreateEventResponse.parse({ event }));
  };
}

// GET /events. The caller's events and join requests and nobody else's; the user comes from the
// token only.
export function listEventsController(events: EventStore, presignGet: PresignGet) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const request = parseInput(ListEventsRequest, req.query);
    const list = await listEvents(events, presignGet, id, request);
    res.set('Cache-Control', 'no-store').json(ListEventsResponse.parse(list));
  };
}

// GET /events/{eventId}. One event for an active member of it, with the caller's role (D-118).
export function getEventController(events: EventStore, presignGet: PresignGet) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const result = await getEvent(events, presignGet, id, eventId);
    res.set('Cache-Control', 'no-store').json(GetEventResponse.parse(result));
  };
}

// POST /events/{eventId}/cover-upload, for the event's Admin. The request has no body.
export function createCoverUploadController(events: EventStore, presignPut: PresignPut) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const upload = await startCoverUpload(events, presignPut, id, eventId);
    res.set('Cache-Control', 'no-store').json(CreateCoverUploadResponse.parse(upload));
  };
}

// PUT /events/{eventId}/cover, for the event's Admin, once the upload has reached R2.
export function setEventCoverController(
  events: EventStore,
  objectSize: ObjectSize,
  deleteObject: DeleteObject,
  presignGet: PresignGet,
) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const { uploadId } = parseInput(SetEventCoverRequest, req.body);
    const result = await setEventCover(
      events,
      objectSize,
      deleteObject,
      presignGet,
      id,
      eventId,
      uploadId,
    );
    res.set('Cache-Control', 'no-store').json(SetEventCoverResponse.parse(result));
  };
}

// GET /events/{eventId}/settings, for the event's Admin (D-142). The request has no body.
export function getEventSettingsController(events: EventStore, presignGet: PresignGet) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const result = await getEventSettings(events, presignGet, id, eventId);
    res.set('Cache-Control', 'no-store').json(GetEventSettingsResponse.parse(result));
  };
}

// PATCH /events/{eventId}/settings, for the event's Admin (D-142). The path and the body are
// parsed before the caller is checked, so a bad request is 400 whoever sends it, as the contract
// says. The strict body refuses a type, a cover or albumOpen rather than drop it.
export function updateEventSettingsController(
  events: EventStore,
  presignGet: PresignGet,
  notifier: Notifier,
) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const request = parseInput(UpdateEventSettingsRequest, req.body);
    const result = await updateEventSettings(events, presignGet, notifier, id, eventId, request);
    res.set('Cache-Control', 'no-store').json(UpdateEventSettingsResponse.parse(result));
  };
}

// GET /events/{eventId}/album, for the event's Admin (D-161). The request has no body.
export function getAlbumStatusController(events: EventStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const result = await getAlbumStatus(events, id, eventId);
    res.set('Cache-Control', 'no-store').json(AlbumStatusResponse.parse(result));
  };
}

// PUT /events/{eventId}/album, for the event's Admin (D-161). The path and the body are parsed
// before the caller is checked, so a bad request is 400 whoever sends it, as the contract says.
export function setAlbumController(events: EventStore, notifier: Notifier) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const request = parseInput(SetAlbumRequest, req.body);
    const result = await setAlbumOpen(events, notifier, id, eventId, request);
    res.set('Cache-Control', 'no-store').json(SetAlbumResponse.parse(result));
  };
}

// POST /events/{eventId}/viewed, for any active member (D-186). The request has no body.
export function markEventViewedController(events: EventStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const result = await markEventViewed(events, id, eventId);
    res.set('Cache-Control', 'no-store').json(MarkEventViewedResponse.parse(result));
  };
}

// POST /events/{eventId}/do-not-publish (spec §4.11, D-183, D-213).
export function activateDoNotPublishController(events: EventStore, consent: ConsentStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const result = await activateDoNotPublish(events, consent, id, eventId);
    res.set('Cache-Control', 'no-store').json(ActivateDoNotPublishResponse.parse(result));
  };
}

// POST /events/{eventId}/delete, for the event's Admin (spec §4.21, D-185). The request has no
// body; the path is parsed before the caller is checked.
export function deleteEventController(events: EventStore, notifier: Notifier) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const result = await deleteEvent(events, notifier, id, eventId);
    res.set('Cache-Control', 'no-store').json(DeleteEventResponse.parse(result));
  };
}

// POST /events/{eventId}/archive, for the event's Admin (spec §4.21, D-185). The request has no
// body; the path is parsed before the caller is checked.
export function archiveEventController(events: EventStore, notifier: Notifier) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const result = await archiveEvent(events, notifier, id, eventId);
    res.set('Cache-Control', 'no-store').json(ArchiveEventResponse.parse(result));
  };
}
