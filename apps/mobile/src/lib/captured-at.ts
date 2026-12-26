import { MAX_CAPTURED_AT_FUTURE_MS, MIN_CAPTURED_AT_ISO } from '@momentlens/shared-types';

// An hour inside the API's own limit, so a phone whose clock is a little fast is not refused.
const LATEST_AHEAD_MS = MAX_CAPTURED_AT_FUTURE_MS - 60 * 60 * 1000;

// Whether the API takes this as a capture time (D-213). A camera whose clock was never set writes a
// year such as 1980, and pre-flight answers that with a 400, which stops the photo for good.
export function isPossibleCaptureTime(iso: string, now: number): boolean {
  const at = Date.parse(iso);
  return at >= Date.parse(MIN_CAPTURED_AT_ISO) && at <= now + LATEST_AHEAD_MS;
}
