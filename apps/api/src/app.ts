import * as Sentry from '@sentry/node';
import express from 'express';
import type { Express } from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';

import {
  attendeeMutationController,
  forceVerifyAttendeeController,
  listAttendeesController,
} from './controllers/attendees';
import {
  activateDoNotPublishController,
  archiveEventController,
  createCoverUploadController,
  createEventController,
  deleteEventController,
  getAlbumStatusController,
  getEventController,
  getEventSettingsController,
  listEventsController,
  markEventViewedController,
  setAlbumController,
  setEventCoverController,
  updateEventSettingsController,
} from './controllers/events';
import {
  addBlurRegionController,
  listBlurRegionsController,
  removeBlurRegionController,
} from './controllers/blur-regions';
import { checkFileLinkController, movedFileController } from './controllers/files';
import { healthController } from './controllers/health';
import {
  blockRequestController,
  listPendingRequestsController,
  requestBatchController,
} from './controllers/join-requests';
import {
  cancelJoinRequestController,
  joinEventController,
  listEventInvitesController,
  regenerateEventInviteController,
  resolveInviteController,
} from './controllers/invites';
import {
  completeUploadController,
  deleteMediaController,
  flagPhotoController,
  getMediaDetailController,
  listAlbumController,
  listChangesController,
  listPeopleController,
  listPhotoFacesController,
  listUploadersController,
  mediaImagesController,
  mediaStatusController,
  preflightUploadController,
} from './controllers/media';
import {
  acceptConsentController,
  createAvatarUploadController,
  deletePushTokenController,
  getMyProfileController,
  registerPushTokenController,
  setAvatarController,
  updateMyProfileController,
} from './controllers/profiles';
import {
  addReferenceController,
  createReferenceUploadController,
  listReferencesController,
  removeReferenceController,
} from './controllers/references';
import {
  keepBlurRegionController,
  keepPhotoFlagsController,
  listFlaggedPhotosController,
  listReviewBlurRegionsController,
} from './controllers/review-queue';
import {
  addSubEventController,
  deleteSubEventController,
  listSubEventsController,
  updateSubEventController,
} from './controllers/sub-events';
import { listVenueQrsController, regenerateVenueQrController } from './controllers/venue-qrs';
import { createPhotoStore } from './lib/files';
import type { PhotoSpace } from './lib/files';
import type { DeleteObject, ObjectSize, PresignGet, PresignPut } from './lib/r2';
import { optionalAuth, requireAuth } from './middleware/auth';
import type { VerifyToken } from './middleware/auth';
import { errorHandler, malformedUriCheck, notFound, uriErrorConverter } from './middleware/errors';
import { createRateLimiter } from './middleware/rate-limit';
import type { RateLimiter } from './middleware/rate-limit';
import { requestLog } from './middleware/request-log';
import { attendeesRouter } from './routes/attendees';
import { blurRegionsRouter } from './routes/blur-regions';
import { eventsRouter } from './routes/events';
import { filesRouter } from './routes/files';
import { healthRouter } from './routes/health';
import { invitesRouter } from './routes/invites';
import { joinRequestsRouter } from './routes/join-requests';
import { mediaRouter } from './routes/media';
import { profilesRouter } from './routes/profiles';
import { referencesRouter } from './routes/references';
import { reviewQueueRouter } from './routes/review-queue';
import { subEventsRouter } from './routes/sub-events';
import { venueQrsRouter } from './routes/venue-qrs';
import type { AlbumStore } from './services/album';
import type { AttendeeStore } from './services/attendees';
import type { BlurRegionStore } from './services/blur-regions';
import type { ChangeStore } from './services/changes';
import type { EventStore } from './services/events';
import type { FaceStore } from './services/faces';
import type { DatabaseCheck } from './services/health';
import type { InviteManagementStore, InviteStore } from './services/invites';
import type { JoinRequestStore } from './services/join-requests';
import type { MediaStore } from './services/media';
import type { MediaImagesStore } from './services/media-images';
import type { PhotoFlagStore } from './services/photo-flags';
import type {
  ConsentStore,
  FindProfile,
  PushTokenStore,
  SetAvatar,
  UpdateProfile,
} from './services/profiles';
import type { Notifier } from './services/push';
import type { ReferenceStore } from './services/references';
import type { ReviewQueueStore } from './services/review-queue';
import type { SubEventStore } from './services/sub-events';
import type { VenueQrStore } from './services/venue-qrs';

// What the app needs from outside. index.ts builds the real ones from the environment, and tests
// pass fakes, so no test needs a Supabase project or an R2 account.
export interface AppDeps {
  logger: Logger;
  checkDatabase: DatabaseCheck;
  verifyToken: VerifyToken;
  findProfile: FindProfile;
  updateProfile: UpdateProfile;
  setAvatar: SetAvatar;
  consent: ConsentStore;
  pushTokens: PushTokenStore;
  // Sends every push, after the write that caused it commits (D-186).
  notifier: Notifier;
  events: EventStore;
  attendees: AttendeeStore;
  joinRequests: JoinRequestStore;
  invites: InviteStore;
  inviteManagement: InviteManagementStore;
  venueQrs: VenueQrStore;
  subEvents: SubEventStore;
  media: MediaStore;
  album: AlbumStore;
  changes: ChangeStore;
  faces: FaceStore;
  mediaImages: MediaImagesStore;
  photoFlags: PhotoFlagStore;
  blurRegions: BlurRegionStore;
  reviewQueue: ReviewQueueStore;
  references: ReferenceStore;
  presignGet: PresignGet;
  presignPut: PresignPut;
  objectSize: ObjectSize;
  deleteObject: DeleteObject;
  // The server's own disk, where photos land first (D-209). Null on a machine without one, where
  // every file goes to R2.
  photoSpace: PhotoSpace | null;
  rateLimiter?: RateLimiter;
}

// Built separately from index.ts so tests get an app without a listening port.
// Middleware and routes attach here, in the route → controller → service layering
// from apps/api/AGENTS.md.
export function createApp(deps: AppDeps): Express {
  const app = express();
  // Trust X-Forwarded-For from nginx on loopback only so per-IP rate limits see real clients.
  app.set('trust proxy', 'loopback');
  app.use(requestLog(deps.logger));
  app.use(helmet());
  // Every answer depends on who asked, an error's too, so none may be cached.
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(malformedUriCheck);
  const auth = requireAuth(deps.verifyToken);
  const limiters = deps.rateLimiter ?? createRateLimiter();
  app.use(healthRouter(healthController(deps.checkDatabase)));
  app.use(
    profilesRouter(auth, {
      getMine: getMyProfileController(deps.findProfile, deps.consent, deps.presignGet),
      updateMine: updateMyProfileController(deps.updateProfile),
      acceptConsent: acceptConsentController(deps.consent),
      createAvatarUpload: createAvatarUploadController(deps.presignPut),
      setAvatar: setAvatarController(
        deps.setAvatar,
        deps.objectSize,
        deps.deleteObject,
        deps.presignGet,
      ),
      registerPushToken: registerPushTokenController(deps.pushTokens),
      deletePushToken: deletePushTokenController(deps.pushTokens),
    }),
  );
  app.use(
    eventsRouter(
      auth,
      {
        create: createEventController(deps.events, deps.presignGet),
        list: listEventsController(deps.events, deps.presignGet),
        get: getEventController(deps.events, deps.presignGet),
        createCoverUpload: createCoverUploadController(deps.events, deps.presignPut),
        setCover: setEventCoverController(
          deps.events,
          deps.objectSize,
          deps.deleteObject,
          deps.presignGet,
        ),
        getSettings: getEventSettingsController(deps.events, deps.presignGet),
        updateSettings: updateEventSettingsController(deps.events, deps.presignGet, deps.notifier),
        getAlbum: getAlbumStatusController(deps.events),
        setAlbum: setAlbumController(deps.events, deps.notifier),
        markViewed: markEventViewedController(deps.events),
        cancelJoinRequest: cancelJoinRequestController(deps.invites),
        activateDoNotPublish: activateDoNotPublishController(deps.events, deps.consent),
        delete: deleteEventController(deps.events, deps.notifier),
        archive: archiveEventController(deps.events, deps.notifier),
      },
      limiters.createEvent,
    ),
  );
  app.use(
    subEventsRouter(auth, {
      list: listSubEventsController(deps.events, deps.subEvents),
      add: addSubEventController(deps.events, deps.subEvents),
      update: updateSubEventController(deps.events, deps.subEvents),
      remove: deleteSubEventController(deps.events, deps.subEvents),
    }),
  );
  app.use(
    attendeesRouter(auth, {
      list: listAttendeesController(deps.events, deps.attendees, deps.presignGet),
      role: attendeeMutationController(deps.events, deps.attendees, 'role'),
      remove: attendeeMutationController(deps.events, deps.attendees, 'remove'),
      block: attendeeMutationController(deps.events, deps.attendees, 'block'),
      forceVerify: forceVerifyAttendeeController(deps.events, deps.attendees),
    }),
  );
  app.use(
    joinRequestsRouter(auth, {
      list: listPendingRequestsController(deps.events, deps.joinRequests, deps.presignGet),
      approve: requestBatchController(deps.events, deps.joinRequests, deps.notifier, 'approve'),
      reject: requestBatchController(deps.events, deps.joinRequests, deps.notifier, 'reject'),
      block: blockRequestController(deps.events, deps.joinRequests),
    }),
  );
  const photos = createPhotoStore(deps, deps.photoSpace, deps.logger);
  app.use(
    filesRouter({
      check: checkFileLinkController(deps.photoSpace),
      moved: movedFileController(deps.photoSpace, deps.presignGet),
    }),
  );
  const mediaDeps = {
    events: deps.events,
    media: deps.media,
    presignPut: photos.presignPut,
    claimUpload: photos.claimUpload,
    deleteObject: photos.deleteObject,
    logger: deps.logger,
  };
  const serveImagesDeps = {
    events: deps.events,
    mediaImages: deps.mediaImages,
    presignView: photos.presignView,
  };
  app.use(
    mediaRouter(auth, {
      status: mediaStatusController(mediaDeps),
      preflight: preflightUploadController(mediaDeps),
      complete: completeUploadController(mediaDeps),
      detail: getMediaDetailController(deps.media),
      remove: deleteMediaController(mediaDeps),
      flag: flagPhotoController(deps.photoFlags),
      listAlbum: listAlbumController(deps.events, deps.album),
      listChanges: listChangesController(deps.events, deps.changes),
      listUploaders: listUploadersController(deps.events, deps.album, deps.presignGet),
      listPeople: listPeopleController(deps.events, deps.faces, deps.presignGet),
      listPhotoFaces: listPhotoFacesController(deps.events, deps.faces),
      serveImages: mediaImagesController(serveImagesDeps),
    }),
  );
  app.use(
    blurRegionsRouter(
      auth,
      {
        add: addBlurRegionController(deps.blurRegions),
        list: listBlurRegionsController(deps.blurRegions),
        remove: removeBlurRegionController(deps.blurRegions),
      },
      limiters.blurRegionWrite,
    ),
  );
  app.use(
    reviewQueueRouter(auth, {
      listFlags: listFlaggedPhotosController(deps.events, deps.reviewQueue),
      keepFlags: keepPhotoFlagsController(deps.reviewQueue),
      listBlurRegions: listReviewBlurRegionsController(deps.events, deps.reviewQueue),
      keepBlurRegion: keepBlurRegionController(deps.reviewQueue),
    }),
  );
  const referenceDeps = {
    events: deps.events,
    references: deps.references,
    consent: deps.consent,
    presignGet: deps.presignGet,
    presignPut: deps.presignPut,
    objectSize: deps.objectSize,
    deleteObject: deps.deleteObject,
    logger: deps.logger,
  };
  app.use(
    referencesRouter(
      auth,
      {
        list: listReferencesController(referenceDeps),
        createUpload: createReferenceUploadController(referenceDeps),
        add: addReferenceController(referenceDeps),
        remove: removeReferenceController(referenceDeps),
      },
      limiters.referenceUpload,
    ),
  );
  app.use(
    invitesRouter(
      optionalAuth(deps.verifyToken),
      auth,
      {
        resolve: resolveInviteController(deps.invites, deps.presignGet),
        join: joinEventController(deps.invites, deps.consent, deps.presignGet, deps.notifier),
        list: listEventInvitesController(deps.inviteManagement),
        regenerate: regenerateEventInviteController(deps.inviteManagement),
      },
      { failedLookup: limiters.failedInviteLookup, join: limiters.joinEvent },
    ),
  );
  app.use(
    venueQrsRouter(auth, {
      list: listVenueQrsController(deps.venueQrs),
      regenerate: regenerateVenueQrController(deps.venueQrs),
    }),
  );
  app.use(notFound);
  app.use(uriErrorConverter);
  // After every route and before any other error middleware, so it sees each error a route passes
  // on. It reports errors with a status of 500 or more and hands every error to the next handler,
  // which writes the response. Without SENTRY_DSN it reports nothing.
  Sentry.setupExpressErrorHandler(app);
  app.use(errorHandler(deps.logger));
  return app;
}
