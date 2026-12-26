import type { Request, Response } from 'express';

import {
  CancelJoinRequestResponse,
  JoinEventRequest,
  JoinEventResponse,
  ListInvitesResponse,
  RegenerateInviteRequest,
  RegenerateInviteResponse,
  ResolveInviteRequest,
  ResolveInviteResponse,
} from '@momentlens/shared-types';

import type { PresignGet } from '../lib/r2';
import { authenticatedUser, sessionUser } from '../middleware/auth';
import { parseInput, PathId } from '../middleware/body';
import {
  cancelJoinRequest,
  joinEvent,
  listEventInvites,
  regenerateEventInvite,
  resolveInvite,
} from '../services/invites';
import type { InviteManagementStore, InviteStore } from '../services/invites';
import type { ConsentStore } from '../services/profiles';
import type { Notifier } from '../services/push';

// Every response is parsed with its contract before sending, as in controllers/events.ts, and none
// may be cached: the preview carries a URL signed for this caller, and each answer depends on who
// asks.

// POST /invites/resolve, with or without a session (D-115). The token or code is in the body,
// never the path, because nginx logs every path (arch:invite).
export function resolveInviteController(invites: InviteStore, presignGet: PresignGet) {
  return async (req: Request, res: Response): Promise<void> => {
    const user = sessionUser(req);
    const lookup = parseInput(ResolveInviteRequest, req.body);
    const preview = await resolveInvite(invites, presignGet, user?.id ?? null, lookup);
    res.set('Cache-Control', 'no-store').json(ResolveInviteResponse.parse(preview));
  };
}

// POST /invites/join. 201 when this call made the caller's row, 200 for a rejoin or a repeat.
export function joinEventController(
  invites: InviteStore,
  consent: ConsentStore,
  presignGet: PresignGet,
  notifier: Notifier,
) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const lookup = parseInput(JoinEventRequest, req.body);
    const { created, membership, event } = await joinEvent(
      invites,
      consent,
      presignGet,
      notifier,
      id,
      lookup,
    );
    res
      .status(created ? 201 : 200)
      .set('Cache-Control', 'no-store')
      .json(JoinEventResponse.parse({ membership, event }));
  };
}

// DELETE /events/{eventId}/join-request. The request has no body.
export function cancelJoinRequestController(invites: InviteStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const result = await cancelJoinRequest(invites, id, eventId);
    res.set('Cache-Control', 'no-store').json(CancelJoinRequestResponse.parse(result));
  };
}

export function listEventInvitesController(invites: InviteManagementStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const result = await listEventInvites(invites, eventId, id);
    res.json(ListInvitesResponse.parse(result));
  };
}

export function regenerateEventInviteController(invites: InviteManagementStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const { id } = authenticatedUser(req);
    const eventId = parseInput(PathId, req.params.eventId);
    const request = parseInput(RegenerateInviteRequest, req.body);
    const result = await regenerateEventInvite(invites, eventId, id, request);
    res.json(RegenerateInviteResponse.parse(result));
  };
}
