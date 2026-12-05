# @chaptale/mobile

Capacitor 壳。界面来自 `apps/mobile-ui`，业务跑在应用进程内的 Node（nodejs-mobile）里，和桌面共用 `@chaptale/app-host`。目前只有 Android，界面是验证链路用的单页。

## 结构

- `android/`：Capacitor 生成的 Android 工程，加了三个文件：
  - `NodeHost.java`：进程内启动一次 Node，用一对 Unix 套接字和它收发，每行一个 JSON 包。
  - `NodeHostPlugin.java`：Capacitor 插件 `NodeHost`，把包在界面和 `NodeHost` 之间原样转发。
  - `cpp/host.cpp`：JNI 桥，只调用 `node::Start`。
- `src/host/main.ts`：Node 侧入口，调用 `serveApplication`，数据放在应用私有目录的 `data/` 和 `pi/`。
- `scripts/prepare-android.mjs`：准备不进 Git 的部分，见下。
- `native/node-mobile.json`：nodejs-mobile 的版本、下载地址、校验值，以及 NDK 版本。

## 构建

Capacitor 9 最低支持 Android 8.0（API 26）。构建需要 JDK 21、Android SDK Platform 37、Build-Tools 和 NDK 27.3.13750724。在 `android/local.properties` 里写 `sdk.dir`，运行 Gradle 前为当前终端设置 `JAVA_HOME`。

```sh
pnpm --filter @chaptale/mobile android:prepare --abi x86_64   # 模拟器；真机用 arm64-v8a
pnpm --filter @chaptale/mobile android:sync
cd apps/mobile/android && sh ./gradlew assembleDebug
```

升级 Capacitor 后，运行 `android:sync` 并将生成的 `android/capacitor.settings.gradle` 与锁文件一起提交。Gradle 通过这个文件找到 pnpm 安装的 Android 包。

`android:prepare` 做四件事，产物在 `android/app/src/main/jniLibs` 和 `assets/host`：

1. 下载并校验 nodejs-mobile，取出 `libnode.so` 和头文件。
2. 用 NDK 编译 JNI 桥和 better-sqlite3 的原生模块。
3. 把 `src/host/main.ts` 连同工作区代码打成 `main.mjs`。
4. 按工作区当前的 pi 和 better-sqlite3 版本，用 npm 装一份设备用的 `node_modules` 并压成 zip。传递依赖由 npm 解析，不受 `pnpm-lock.yaml` 约束。

一次只准备一个 ABI。换 ABI 后构建要加 `:app:clean`（`./gradlew :app:clean assembleDebug`），否则增量打包会把上一个 ABI 的 `libnode.so` 留在安装包里占 85 MB。下载和编译结果缓存在 `build/`，改了宿主代码后重跑只需几秒。脚本用系统自带的 bsdtar 读写 zip，目前只在 Windows 上跑过。

应用首次启动（或依赖变化后）把 `node_modules.zip` 解压到私有目录，之后直接启动。Node 的输出在私有目录的 `host.log`，上一次的在 `host.log.previous`。

Capacitor 的日志关掉了（`capacitor.config.json` 的 `"loggingBehavior": "none"`）：调试包默认把每次插件调用的参数写进 logcat，而桥接的包里有模型密钥和作者写的文字。看界面的 console 和页面状态，用 Chrome 的 `chrome://inspect` 连调试包的 WebView。
