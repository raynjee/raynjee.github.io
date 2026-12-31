// Cloudflare Worker for the RaynETS site.
// Serves the built app from the static assets binding and provides the built-in
// NVIDIA relay at /api/nvidia/*. Browsers cannot call NVIDIA directly because
// NVIDIA blocks cross-origin browser requests, so the app calls this same-origin
// route instead. No API keys are stored here; each request forwards the caller's
// own Authorization header to NVIDIA.

const NVIDIA_API = "https://integrate.api.nvidia.com";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

async function proxyNvidia(request, url) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (!["GET", "POST", "HEAD"].includes(request.method)) {
    return new Response(JSON.stringify({ error: { message: "Method not allowed." } }), {
      status: 405,
      headers: { "Content-Type": "application/json", ...CORS_HEADERS },
    });
  }

  // The app calls /api/nvidia/v1/chat/completions (same origin).
  let rest = url.pathname.slice("/api/nvidia".length);
  if (!rest.startsWith("/v1/") && rest !== "/v1") {
    rest = "/v1" + (rest === "/" ? "" : rest);
  }
  const targetUrl = NVIDIA_API + rest + url.search;

  const headers = new Headers();
  const authorization = request.headers.get("authorization");
  if (authorization) headers.set("Authorization", authorization);
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("Content-Type", contentType);
  headers.set("Accept", request.headers.get("accept") || "application/json");

  try {
    const response = await fetch(targetUrl, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    });
    const out = new Headers(response.headers);
    out.delete("content-encoding");
    out.delete("content-length");
    out.delete("transfer-encoding");
    for (const [key, value] of Object.entries(CORS_HEADERS)) out.set(key, value);
    return new Response(response.body, { status: response.status, headers: out });
  } catch {
    return new Response(
      JSON.stringify({
        error: { message: "The NVIDIA relay could not reach NVIDIA. Try again." },
      }),
      {
        status: 502,
        headers: { "Content-Type": "application/json", ...CORS_HEADERS },
      },
    );
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/nvidia" || url.pathname.startsWith("/api/nvidia/")) {
      return proxyNvidia(request, url);
    }
    return env.ASSETS.fetch(request);
  },
};
