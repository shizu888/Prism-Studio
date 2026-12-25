import { resolve } from 'path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    // 打包态 resources/app 不携带 node_modules，因此主进程仅外置 electron 与 Node 内置模块，
    // 将 @modelcontextprotocol/sdk 及其传递依赖一并打入 out/main/index.js 保障免装版零缺包启动；
    // Electron 35 内置 Node 22 原生支持现代语法，跳过 vite:esbuild-transpile 避免 #004 临时文件权限拒绝
    plugins: [
      {
        name: 'skip-main-esbuild-transpile',
        configResolved(config) {
          const idx = config.plugins.findIndex((p) => p.name === 'vite:esbuild-transpile');
          if (idx >= 0) (config.plugins as any[]).splice(idx, 1);
        }
      }
    ],
    build: {
      target: 'node22',
      minify: false,
      rollupOptions: {
        external: ['electron'],
        input: {
          index: resolve(__dirname, 'src/main/index.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      target: 'node22',
      minify: false,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    publicDir: resolve(__dirname, 'public'),
    resolve: {
      alias: {
        '@renderer': resolve(__dirname, 'src/renderer'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    plugins: [react()],
    worker: {
      format: 'es'
    },
    build: {
      target: 'esnext',
      minify: false,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html')
        }
      }
    }
  }
});
