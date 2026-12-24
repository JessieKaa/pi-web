import {
  createCsrfMiddleware,
  createMiddleware,
  createStart,
} from "@tanstack/react-start";
import { getRequestSecurityResult } from "@/lib/request-security";
import { getApiMethodRejection } from "./api-methods";

function appendSetCookie<T extends { response: Response }>(result: T, setCookie: string): T {
  try {
    result.response.headers.append("Set-Cookie", setCookie);
    return result;
  } catch {
    const headers = new Headers(result.response.headers);
    headers.append("Set-Cookie", setCookie);
    const response = new Response(result.response.body, {
      status: result.response.status,
      statusText: result.response.statusText,
      headers,
    });
    return { ...result, response };
  }
}

const requestSecurityMiddleware = createMiddleware().server(async ({ next, request }) => {
  const { rejection, setSessionCookie } = getRequestSecurityResult(request);
  if (rejection) return rejection;
  const result = await next();
  return setSessionCookie ? appendSetCookie(result, setSessionCookie) : result;
});

const apiMethodGuardMiddleware = createMiddleware().server(async ({ next, request }) => {
  const rejection = getApiMethodRejection(request);
  return rejection ?? next();
});

const serverFunctionCsrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

export const startInstance = createStart(() => ({
  requestMiddleware: [
    requestSecurityMiddleware,
    apiMethodGuardMiddleware,
    serverFunctionCsrfMiddleware,
  ],
}));
