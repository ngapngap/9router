let response;
let calls = 0;

export function setResponseForReplay(next) {
  response = next;
  calls = 0;
}

export function assertReplayConsumed() {
  if (calls !== 1 || response) throw new Error("expected exactly one in-memory AutoClaw request");
}

export async function proxyAwareFetch() {
  calls++;
  if (!response) throw new Error("unexpected fixture transport request; no network permitted");
  const current = response;
  response = undefined;
  return current;
}
export default proxyAwareFetch;
