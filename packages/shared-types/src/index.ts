// The app↔API contract. The first PR of every slice adds its zod schema here, and
// both apps/mobile and apps/api import it from this package (docs/WorkSlices.md).
//
// This package ships TypeScript source with no build step. Metro, tsx, Jest and
// the API's esbuild bundle all compile it where it is used, so nothing here may
// depend on Node or DOM globals.
export * from './attendee';
export * from './blur-region';
export * from './consent';
export * from './errors';
export * from './event';
export * from './event-album';
export * from './event-settings';
export * from './health';
export * from './image';
export * from './invite';
export * from './join-request';
export * from './live';
export * from './media';
export * from './profile';
export * from './push';
export * from './reference';
export * from './review-queue';
export * from './sub-event';
export * from './text';
export * from './verification';
export * from './venue-qr';
