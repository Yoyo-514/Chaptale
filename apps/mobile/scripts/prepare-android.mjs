// 准备 Android 工程里不进 Git 的部分：Node 运行库、JNI 桥、宿主脚本和设备上的依赖。
// 用法：node scripts/prepare-android.mjs --abi x86_64|arm64-v8a
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const targets = { x86_64: 'x86_64-linux-android', 'arm64-v8a': 'aarch64-linux-android' };
const { abi } = parseArgs({ options: { abi: { type: 'string' } } }).values;
if (!abi || !(abi in targets)) throw new Error(`--abi 必须是 ${Object.keys(targets).join(' 或 ')}`);

const nodeMobile = JSON.parse(readFileSync(join(root, 'native/node-mobile.json'), 'utf8'));
const cache = join(root, 'build');
const app = join(root, 'android/app/src/main');
// Windows 的 Git Bash 里 tar 是不认 zip 的 GNU tar；系统自带的 bsdtar 能读写 zip。
const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32/tar.exe') : 'tar';

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: 'inherit', ...options });
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 本包直接依赖的安装目录（pnpm 链接指向的真实位置）。 */
function packageDir(name) {
  return realpathSync(join(root, 'node_modules', name));
}

/** NDK 里的编译器；SDK 位置取自 Android 工程的 local.properties。 */
function toolchain() {
  const properties = readFileSync(join(root, 'android/local.properties'), 'utf8');
  const sdk = properties
    .match(/^sdk\.dir=(.+)$/m)[1]
    .trim()
    .replaceAll('\\:', ':')
    .replaceAll('\\\\', '/');
  const host = { win32: 'windows-x86_64', darwin: 'darwin-x86_64', linux: 'linux-x86_64' }[process.platform];
  const llvm = join(sdk, 'ndk', nodeMobile.ndk, 'toolchains/llvm/prebuilt', host);
  const suffix = process.platform === 'win32' ? '.exe' : '';
  return {
    llvm,
    clang: join(llvm, `bin/clang${suffix}`),
    clangxx: join(llvm, `bin/clang++${suffix}`),
    // 16 KiB 页的设备要求段按 16384 对齐。
    flags: [`--target=${targets[abi]}${nodeMobile.minSdk}`, `--sysroot=${join(llvm, 'sysroot')}`, '-fPIC', '-O2'],
    link: ['-shared', '-Wl,-z,max-page-size=16384']
  };
}

/** 下载并校验 nodejs-mobile 发行包，返回解压目录（含 bin/<abi>/libnode.so 与 include/node）。 */
async function fetchNodeMobile() {
  const directory = join(cache, 'node-mobile', nodeMobile.tag);
  if (existsSync(join(directory, 'include/node/node.h'))) return directory;
  const archive = join(cache, 'node-mobile', `${nodeMobile.tag}.zip`);
  mkdirSync(directory, { recursive: true });
  if (!existsSync(archive)) {
    console.log(`下载 ${nodeMobile.url}`);
    const response = await fetch(nodeMobile.url);
    if (!response.ok) throw new Error(`下载 nodejs-mobile 失败：HTTP ${response.status}`);
    writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
  }
  if (sha256(archive) !== nodeMobile.sha256) throw new Error(`${archive} 的 sha256 与 native/node-mobile.json 不符`);
  run(tar, ['-xf', archive, '-C', directory]);
  return directory;
}

/** JNI 桥与 Node 运行库放进 jniLibs，由 Gradle 打进安装包。 */
function buildBridge(node, tools) {
  const libs = join(app, 'jniLibs');
  rmSync(libs, { recursive: true, force: true });
  mkdirSync(join(libs, abi), { recursive: true });
  run(tools.clangxx, [
    ...tools.flags,
    ...tools.link,
    '-std=c++20',
    '-Wall',
    '-Wextra',
    '-Wl,-soname,libchaptale_host.so',
    `-I${join(node, 'include/node')}`,
    join(app, 'cpp/host.cpp'),
    `-L${join(node, 'bin', abi)}`,
    '-lnode',
    '-o',
    join(libs, abi, 'libchaptale_host.so')
  ]);
  cpSync(join(node, 'bin', abi, 'libnode.so'), join(libs, abi, 'libnode.so'));
  cpSync(join(tools.llvm, 'sysroot/usr/lib', targets[abi], 'libc++_shared.so'), join(libs, abi, 'libc++_shared.so'));
}

/** 用 NDK 编译 better-sqlite3 的原生模块；同一版本、同一 ABI 只编译一次。 */
function buildSqlite(node, tools) {
  const source = packageDir('better-sqlite3');
  const { version } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  const output = join(cache, 'sqlite', `${version}-${abi}`);
  const addon = join(output, 'better_sqlite3.node');
  if (existsSync(addon)) return addon;
  mkdirSync(output, { recursive: true });
  const defines = [
    ...readFileSync(join(source, 'deps/defines.gypi'), 'utf8').matchAll(/'([A-Z][A-Z0-9_]*(?:=[^']+)?)'/g)
  ];
  const sqlite = join(source, 'deps/sqlite3');
  const flags = [...tools.flags, '-O3', '-DNDEBUG', '-fvisibility=hidden'];
  run(tools.clang, [
    ...flags,
    ...defines.map(match => `-D${match[1]}`),
    '-std=c99',
    '-c',
    join(sqlite, 'sqlite3.c'),
    '-o',
    join(output, 'sqlite3.o')
  ]);
  run(tools.clangxx, [
    ...flags,
    ...tools.link,
    '-std=c++20',
    '-fvisibility-inlines-hidden',
    '-DNAPI_VERSION=10',
    '-DNAPI_DISABLE_CPP_EXCEPTIONS',
    '-DNODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS',
    `-I${join(node, 'include/node')}`,
    `-I${dirname(createRequire(join(source, 'package.json')).resolve('node-addon-api'))}`,
    `-I${sqlite}`,
    join(source, 'src/better_sqlite3.cpp'),
    join(output, 'sqlite3.o'),
    `-L${join(node, 'bin', abi)}`,
    '-lnode',
    '-lm',
    '-ldl',
    '-Wl,-Bsymbolic',
    '-o',
    addon
  ]);
  return addon;
}

/**
 * 宿主脚本没有打进去的依赖，按工作区当前安装的版本装成一份不含符号链接的 node_modules。
 * 传递依赖由 npm 另行解析，不受 pnpm-lock.yaml 约束。
 */
function installModules(addon) {
  const directory = join(cache, 'host-modules', abi);
  const dependencies = Object.fromEntries(
    ['@earendil-works/pi-coding-agent', '@earendil-works/pi-mcp', 'better-sqlite3'].map(name => [
      name,
      JSON.parse(readFileSync(join(packageDir(name), 'package.json'), 'utf8')).version
    ])
  );
  const manifest = `${JSON.stringify({ private: true, dependencies }, null, 2)}\n`;
  const archive = join(directory, 'node_modules.zip');
  const installed =
    existsSync(join(directory, 'package.json')) && readFileSync(join(directory, 'package.json'), 'utf8');
  if (installed === manifest && existsSync(archive)) return archive;
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), manifest);
  const cpu = abi === 'x86_64' ? 'x64' : 'arm64';
  run(`npm install --ignore-scripts --omit=dev --os=android --cpu=${cpu} --no-audit --no-fund`, [], {
    cwd: directory,
    shell: true
  });
  // SQLite 的源码和其他平台的预编译文件不上设备，换成刚编译的原生模块。
  const sqlite = join(directory, 'node_modules/better-sqlite3');
  for (const part of ['deps', 'src', 'prebuilds', 'build'])
    rmSync(join(sqlite, part), { recursive: true, force: true });
  mkdirSync(join(sqlite, 'build/Release'), { recursive: true });
  cpSync(addon, join(sqlite, 'build/Release/better_sqlite3.node'));
  run(
    tar,
    ['-a', '-cf', archive, '--exclude', '*.map', '--exclude', '*.d.ts', '--exclude', '*.d.mts', 'node_modules'],
    {
      cwd: directory
    }
  );
  return archive;
}

const node = await fetchNodeMobile();
const tools = toolchain();
buildBridge(node, tools);
const archive = installModules(buildSqlite(node, tools));
run('pnpm exec vite build --config vite.host.config.ts', [], { cwd: root, shell: true });

const assets = join(app, 'assets/host');
rmSync(assets, { recursive: true, force: true });
mkdirSync(assets, { recursive: true });
cpSync(join(cache, 'host/main.mjs'), join(assets, 'main.mjs'));
cpSync(archive, join(assets, 'node_modules.zip'));
writeFileSync(join(assets, 'stamp'), sha256(archive));
console.log(`已准备 ${abi}：${assets}`);
