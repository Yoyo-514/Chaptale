import path from 'node:path';
import { defineConfig } from 'vite';

// 手机上的 Node 宿主脚本：工作区代码打成单文件，pi 与 SQLite 驱动留给设备上的 node_modules。
export default defineConfig({
  root: import.meta.dirname,
  build: {
    ssr: path.resolve(import.meta.dirname, 'src/host/main.ts'),
    outDir: path.resolve(import.meta.dirname, 'build/host'),
    emptyOutDir: true,
    target: 'node24',
    rolldownOptions: {
      output: { entryFileNames: 'main.mjs' }
    }
  },
  ssr: {
    noExternal: true,
    external: ['@earendil-works/pi-coding-agent', '@earendil-works/pi-mcp', 'better-sqlite3']
  }
});
