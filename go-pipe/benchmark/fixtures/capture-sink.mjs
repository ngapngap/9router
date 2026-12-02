// This replay oracle never opens or measures a database. The independently
// required P1 regression receipt covers persistence and cost.
export async function appendRequestLog() {}
export async function saveRequestDetail() {}
export async function saveRequestUsage() {
  throw new Error("persistence is outside the stream oracle");
}
