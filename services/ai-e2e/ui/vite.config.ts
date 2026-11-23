import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const managementOrigin =
    env.MANAGEMENT_UI_ORIGIN ??
    env.VITE_MANAGEMENT_UI_ORIGIN ??
    `http://127.0.0.1:${env.MANAGEMENT_UI_PORT ?? '5173'}`;

  return {
    base: '/ai-e2e/',
    define: {
      'import.meta.env.VITE_MANAGEMENT_UI_ORIGIN': JSON.stringify(managementOrigin),
    },
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    server: {
      port: 5174,
      proxy: {
        '/api': 'http://localhost:3002',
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
            ],
          },
        },
      },
    },
  };
});
