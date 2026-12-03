import { isTrustedPipeCallback } from '@/lib/auth/trustedPeer.js';
import { ENDPOINTS, readControlJSON, validateAttemptError } from '@/lib/goPipe/ipcV1.mjs';
import { pipeAttempts } from '@/lib/goPipe/attempts.mjs';
import { asPipeResponse } from '@/lib/goPipe/policy.js';
import { errorResponse } from 'open-sse/utils/error.js';

export const runtime = 'nodejs';

function inline(response) {
  const headers = new Headers(response.headers);
  headers.set('X-9R-Action', 'passthrough');
  return new Response(response.body, { status: response.status, headers });
}

export async function POST(request) {
  if (!isTrustedPipeCallback(request, ENDPOINTS.attemptError)) return errorResponse(403, 'Forbidden');
  let input;
  try { input = await readControlJSON(request, validateAttemptError); }
  catch { return inline(errorResponse(400, 'Invalid attempt error')); }
  const decision = await pipeAttempts.fail(input, request.signal);
  if (decision.frame) return asPipeResponse(decision.frame);
  if (decision.response) return inline(decision.response);
  return inline(errorResponse(decision.status, decision.message || (decision.status === 409 ? 'Stale attempt' : 'Attempt unavailable')));
}
