import { proxy as dashboardProxy } from "./dashboardGuard";

// Next.js statically inspects this entry, so keep the function and matcher here.
export default function proxy(request) {
  return dashboardProxy(request);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon\\.ico).*)"],
};
