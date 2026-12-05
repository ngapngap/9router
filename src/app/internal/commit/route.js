import { isTrustedPipeCallback } from '@/lib/auth/trustedPeer.js';
import { ENDPOINTS, readControlJSON, validateCommit } from '@/lib/goPipe/ipcV1.mjs';
import { pipeAttempts } from '@/lib/goPipe/attempts.mjs';
import { errorResponse } from 'open-sse/utils/error.js';

export const runtime = 'nodejs';

export async function POST(request) {
  if (!isTrustedPipeCallback(request, ENDPOINTS.commit)) return errorResponse(403, 'Forbidden');
  let input;
  try { input = await readControlJSON(request, validateCommit); }
  catch { return errorResponse(400, 'Invalid attempt disposition'); }
  try { return new Response(null, { status: await pipeAttempts.finish(input) }); }
  catch { return errorResponse(503, 'Attempt disposition unavailable'); }
}
