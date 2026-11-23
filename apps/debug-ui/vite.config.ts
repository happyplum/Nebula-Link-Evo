import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';

const aiTarget = process.env.DEBUG_UI_AI_TARGET ?? 'http://localhost:3001';
const proxyTarget = process.env.DEBUG_UI_PROXY_TARGET ?? 'http://localhost:3000';
const e2eTarget = process.env.DEBUG_UI_E2E_TARGET ?? 'http://localhost:3002';

function managementEntrypoints() {
  const register = (server) => {
    server.middlewares.use((request, response, next) => {
      if (request.method !== 'GET') {
        next();
        return;
      }

      const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (pathname === '/health') {
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json; charset=utf-8');
        response.end('{"status":"ok"}');
        return;
      }
      if (pathname !== '/') {
        next();
        return;
      }

      response.statusCode = 302;
      response.setHeader('cache-control', 'no-store');
      response.setHeader('location', '/debug/#/overview');
      response.end();
    });
  };

  return {
    name: 'management-entrypoints',
    configureServer(server) {
      register(server);
    },
    configurePreviewServer(server) {
      register(server);
    },
  };
}

export default defineConfig({
  base: '/debug/',
  plugins: [managementEntrypoints(), react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: Number(process.env.MANAGEMENT_UI_PORT ?? 5173),
    strictPort: true,
    proxy: {
      // Management E2E summaries belong to the E2E service.
      '^/api/v1/admin/e2e(/.*)?': { target: e2eTarget, changeOrigin: true },
      // The E2E SPA is mounted at /ai-e2e/ but keeps its canonical /api/v1 routes.
      '^/api/v1/(projects|business-versions|authoring-jobs|authoring-amendments|runs|assets|capabilities)(/.*)?': {
        target: e2eTarget,
        changeOrigin: true,
      },
      // Management APIs belong to the AI Chat service.
      '^/api/v1/admin(/.*)?': { target: aiTarget, changeOrigin: true },
      // Chat/AI endpoints -> 3001
      '^/api/v1/chat(/.*)?': { target: aiTarget, changeOrigin: true },
      '^/api/v1/ai(/.*)?': { target: aiTarget, changeOrigin: true },
      '^/api/v1/test-ai': { target: aiTarget, changeOrigin: true },
      '^/api/v1/config': { target: aiTarget, changeOrigin: true },

      // Browser/Debug endpoints -> 3000
      '^/ai-e2e(/.*)?': { target: e2eTarget, changeOrigin: true },
      '/api': { target: proxyTarget, changeOrigin: true },
      '/debug/api': { target: proxyTarget, changeOrigin: true },
      '/mcp': { target: proxyTarget, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules[\\/](react|react-dom|react-router-dom)[\\/]/u,
              includeDependenciesRecursively: true,
            },
            {
              name: 'vendor-livekit',
              test: /node_modules[\\/]livekit-client[\\/]/u,
              includeDependenciesRecursively: true,
            },
          ],
        },
      },
    },
  },
});
