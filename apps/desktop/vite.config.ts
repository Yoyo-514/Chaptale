import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import UnoCSS from 'unocss/vite';
import { defineConfig } from 'vite';
import electron from 'vite-plugin-electron/simple';

import { rendererSecurity } from '../desktop-ui/build/renderer-security.ts';

const desktopRoot = import.meta.dirname;
const rendererRoot = path.resolve(desktopRoot, '../desktop-ui');

const agentHostRoot = path.resolve(desktopRoot, '../../packages/agent-host/src');
const workspaceAliases = [
  { find: '@chaptale/agent-host/protocol', replacement: path.join(agentHostRoot, 'protocol/index.ts') },
  { find: '@chaptale/ui/client', replacement: path.resolve(desktopRoot, '../../packages/ui/src/client/connection.ts') },
  { find: '@chaptale/agent-host/application', replacement: path.join(agentHostRoot, 'application/index.ts') },
  { find: '@chaptale/agent-host', replacement: path.join(agentHostRoot, 'index.ts') },
  { find: '@chaptale/desktop/bridge', replacement: path.resolve(desktopRoot, 'src/bridge/index.ts') }
];

export default defineConfig(async ({ command }) => ({
  root: rendererRoot,
  plugins: [
    UnoCSS({
      configFile: path.resolve(rendererRoot, 'uno.config.ts'),
      // 开发时首个 CSS 请求可能早于组件转换，预先提取图标和工具类，不依赖热更新补齐首屏。
      content: command === 'serve' ? { filesystem: ['src/**/*.vue'] } : undefined
    }),
    vue(),
    rendererSecurity(),
    ...(await electron({
      main: {
        entry: {
          index: path.resolve(desktopRoot, 'src/main/index.ts'),
          'application-host': path.resolve(desktopRoot, 'src/main/application-host/worker.ts')
        },
        onstart: async ({ startup }) => {
          await startup(['.'], { cwd: desktopRoot });
        },
        vite: {
          root: desktopRoot,
          resolve: {
            alias: workspaceAliases
          },
          build: {
            outDir: path.resolve(desktopRoot, 'dist/main'),
            emptyOutDir: true,
            rolldownOptions: {
              external: [
                '@earendil-works/pi-coding-agent',
                // 与 pi-coding-agent 共用同一份模块实例，连接错误类型才能互相识别。
                '@earendil-works/pi-mcp',
                '@earendil-works/pi-mcp/oauth',
                'better-sqlite3'
              ]
            }
          }
        }
      },
      preload: {
        input: path.resolve(desktopRoot, 'src/preload/index.ts'),
        vite: {
          root: desktopRoot,
          resolve: {
            alias: workspaceAliases
          },
          build: {
            outDir: path.resolve(desktopRoot, 'dist/preload'),
            emptyOutDir: true
          }
        }
      }
    }))
  ],
  resolve: {
    alias: [
      ...workspaceAliases,
      {
        find: '@',
        replacement: path.resolve(rendererRoot, 'src')
      }
    ]
  },
  build: {
    outDir: path.resolve(desktopRoot, 'dist/renderer'),
    emptyOutDir: true,
    manifest: true,
    rolldownOptions: {
      input: path.resolve(rendererRoot, 'index.html'),
      output: {
        chunkFileNames: (chunk: { name: string }) =>
          chunk.name.startsWith('editor-engine') ? 'assets/editor-engine-[hash].js' : 'assets/[name]-[hash].js',
        codeSplitting: {
          groups: [
            {
              name: 'editor-engine',
              test: /node_modules[\\/]@codemirror[\\/](state|view|commands|language|merge)[\\/]/,
              entriesAware: true
            }
          ]
        }
      }
    }
  }
}));
