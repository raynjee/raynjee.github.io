import { vlyPlugin } from "@vly-ai/integrations";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { defineConfig, type Connect, type Plugin } from "vite";

// Local dev/preview relay for NVIDIA. The deployed site uses worker.js for the
// same /api/nvidia route, so the app never asks for a relay URL.
const NVIDIA_API = "https://integrate.api.nvidia.com";

function attachNvidiaRelay(middlewares: Connect.Server) {
  middlewares.use("/api/nvidia", async (req, res) => {
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.end();
      return;
    }
    if (!req.method || !["GET", "POST", "HEAD"].includes(req.method)) {
      res.statusCode = 405;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { message: "Method not allowed." } }));
      return;
    }
    try {
      const incoming = req.url || "/";
      const qIndex = incoming.indexOf("?");
      const pathname = qIndex >= 0 ? incoming.slice(0, qIndex) : incoming;
      const query = qIndex >= 0 ? incoming.slice(qIndex) : "";
      let rest = pathname;
      if (!rest.startsWith("/v1/") && rest !== "/v1") {
        rest = "/v1" + (rest === "/" ? "" : rest);
      }
      const headers: Record<string, string> = {
        Accept: typeof req.headers.accept === "string" ? req.headers.accept : "application/json",
      };
      if (typeof req.headers.authorization === "string") {
        headers.Authorization = req.headers.authorization;
      }
      if (typeof req.headers["content-type"] === "string") {
        headers["Content-Type"] = req.headers["content-type"];
      }
      let body: Buffer | undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        const chunks: Uint8Array[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        }
        if (chunks.length > 0) body = Buffer.concat(chunks);
      }
      const upstream = await fetch(`${NVIDIA_API}${rest}${query}`, {
        method: req.method,
        headers,
        body,
      });
      const payload = Buffer.from(await upstream.arrayBuffer());
      res.statusCode = upstream.status;
      const contentType = upstream.headers.get("content-type");
      if (contentType) res.setHeader("Content-Type", contentType);
      const retryAfter = upstream.headers.get("retry-after");
      if (retryAfter) res.setHeader("Retry-After", retryAfter);
      res.setHeader("Cache-Control", "no-store");
      res.end(payload);
    } catch {
      res.statusCode = 502;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: { message: "The NVIDIA relay could not reach NVIDIA. Try again." },
        }),
      );
    }
  });
}

const nvidiaRelayPlugin: Plugin = {
  name: "raynets-nvidia-relay",
  configureServer(server) {
    attachNvidiaRelay(server.middlewares);
  },
  configurePreviewServer(server) {
    attachNvidiaRelay(server.middlewares);
  },
};

// https://vite.dev/config/
export default defineConfig({
  // raynjee.github.io is a user site, served from the root path
  base: "/",
  plugins: [vlyPlugin(), react(), tailwindcss(), nvidiaRelayPlugin],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    // Enable source maps for better debugging (disable in production if needed)
    sourcemap: false,
    // Optimize chunk splitting
    rollupOptions: {
      output: {
        // Manual chunk splitting for better caching and lazy loading
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('react-dom') || id.includes('react-router') || id.includes('react/index')) return 'react-vendor';
            if (id.includes('@radix-ui/react-')) return 'radix-ui';
            if (id.includes('framer-motion')) return 'framer-motion';
            if (id.includes('recharts')) return 'charts';
            if (id.includes('react-hook-form') || id.includes('zod')) return 'forms';
          }
        },
        // Optimize chunk size
        chunkFileNames: 'assets/[name]-[hash].js',
        entryFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
      },
    },
    // Increase chunk size warning limit for better chunking
    chunkSizeWarningLimit: 1000,
    // Target modern browsers for better optimization
    target: 'esnext',
    // Minify options - using esbuild (faster than terser)
    minify: 'esbuild',
  },
  // Optimize dependencies
  optimizeDeps: {
    include: [
      'react',
      'react-dom',
      'react-router',
    ],
  },
  // Kokoro TTS runs inside a module worker that imports the TTS engine.
  worker: {
    format: "es",
  },
  // Performance hints
  server: {
    // Keep HMR on, but disable full-screen error overlay
    hmr: {
      overlay: false,
    },
  },
});
