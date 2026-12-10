# macOS 12 (Monterey) 适配与维护文档

> Fork `dadage456/orca` 相对上游 `stablyai/orca` 的 macOS 12 适配台账。
> **用途**：上游代码更新后，按本文档检测是否需要重新适配、需要改哪些点。
> 首个发布：[`macos12-v1.4.214`](https://github.com/dadage456/orca/releases/tag/macos12-v1.4.214)（2026-12-09，13 轮 CI 迭代收敛）。

## 1. 适配架构总览

上游 Electron 45+ 要求 macOS 13+（Chromium 弃用 macOS 12）。本 fork 的方案：

| 决策点 | 选择 | 说明 |
|---|---|---|
| Electron 运行时 | 社区重编译 [electron-v45.6.0-macos12-x64](https://github.com/amstel8/legacy-brave-electron-opengl) | Chromium 156.0.8078.114 / Node 24.23.0 / ABI 150，与官方 45.6.0 一致 → 原生模块无需换 ABI；zip SHA-256 钉死在脚本内，安装时校验 |
| 架构 | 仅 x64 | `macos-15-intel` runner；hosted arm64 队列饥饿（~15 分钟强取消），放弃 darwin-arm64 slot |
| 签名 | Ad-hoc（`-c.mac.identity=-`） | fork 无证书 secrets；发布说明附 `xattr -d com.apple.quarantine` 提示 |
| 发布通道 | fork 自有 `macos12-v*` tag | `latest-mac.yml` 指向本仓库；上游 stablyai 发布管线未动 |
| floor 闸门 | `verify-macos12-floor.cjs` | 打包后扫描全部 Mach-O 的 minos（LC_BUILD_VERSION/LC_VERSION_MIN_MACOSX），≤12.0 否则失败 |

## 2. 变更台账（相对上游的全部文件）

上游合并时这些文件**必然冲突或需要复核**：

| 文件 | 变更内容 | 冲突风险 |
|---|---|---|
| `package.json` | electron `45.6.0`（上游 45.6.1）；其余与上游逐字节一致 | 中：上游改 electron 版本 → 见 §5.3 |
| `pnpm-lock.yaml` | 仅 electron 45.6.1→45.6.0 的 peer 引用（58 行） | 中 |
| `src/shared/node-runtime/node-runtime-pin.ts` | `electron: '45.6.0'`；`NODE_RUNTIME_DARWIN_MINIMUM_OS` 保持 `13.5`（运行时按 host fork，desktop daemon 在老系统走 launchd fallback） | 中 |
| `config/scripts/native-build/posix/build-provider-exec.mjs` | `MACOS_DEPLOYMENT_TARGET = '12.0'`（原生构建的**权威源**，喂给 provider-exec C、journal-file-lock、Rust、computer-use plist） | 中 |
| `native/computer-use-macos/Package.swift` | `.macOS("12.0")`（构建脚本断言其与上项相等） | 低 |
| `config/scripts/native-build/macos/build-menu-bar-macos.mjs` | `minimumMacOSVersion: '12.0'` + plist `LSMinimumSystemVersion` | 低 |
| `config/electron-builder.config.cjs` | `minimumSystemVersion: '12.0'`；dmg 注释 | 中 |
| `config/scripts/desktop-distribution/macos/use-macos12-electron-dist.cjs` | **新文件**：下载社区 dist、SHA 校验、plist/minos 复核、换入 `node_modules/electron/dist`、写 `path.txt`、`--version` 试启动；幂等 | — |
| `config/scripts/desktop-distribution/macos/rebuild-macos12-node-pty.cjs` | **新文件**：node-pty 源码重编 + minos 自检（见 §3.2） | — |
| `config/scripts/desktop-distribution/macos/verify-macos12-floor.cjs` | **新文件**：Mach-O floor 闸门；allowlist `['Orca Agents.app', 'orcad-template', 'serve-sim']`（运行时门控豁免）；导出 `MINIMUM_MACOS/compareVersions/collectMachOBinaries/maxMinos` | — |
| `config/scripts/orcad-distribution/template/verify-packaged-orcad-template.cjs` | 默认目标清单可被 `ORCAD_PACKAGED_TEMPLATE_TARGETS` 覆盖（fork 8 slot vs 上游 9） | 中 |
| `config/build-plugins/main-chunk-budget-guard.ts` | `workspace-space-scan-worker-entry` 预算 +8KiB（262144→262200；上游代码膨胀导致 dev 构建超 256KiB 一点） | 中 |
| `config/scripts/node-server/qualification/node-server-qualification.mjs` | `NODE_SERVER_RUNNERS` 去掉 `macos-15`（5 条 lane） | 中 |
| `.github/workflows/node-server-tests.yml` | ①persistence fallback 去掉 macos-15 ②desktop_template expected `persistence: 5` ③模板构建 `--targets` 7 项 + 显式 8-slot merge gate ④`build_template=true` 时短路变更范围检测、无条件全量资格 | 高：上游改此文件必看 §3.5 |
| `.github/workflows/macos12-release.yml` | **新文件**：fork 发布工作流 | — |
| `Casks/orca.rb` / `Casks/orca@rc.rb` | `depends_on macos: :monterey`；移除 preflight_steps | 低 |
| `docs/site/content/docs/install.mdx` | "Orca requires macOS 12 or later." | 低 |

## 3. 四大坑详解（上游同步时最容易复发的）

### 3.1 electron-builder 会绕过换好的 Electron dist

- **现象**：打包产物里 Electron Framework/helpers 全部 `needs 13.0.0`。
- **根因**：配置里没有 `electronDist` 时，electron-builder 自行按版本号下载**官方** dist 到 `~/Library/Caches/electron`（工作流还有 cache 步骤会把它带回来），换入的社区 dist 被无视。
- **修复**：打包命令必须带 `-c.electronDist=node_modules/electron/dist`（在 `macos12-release.yml`）。
- **检测**：floor 闸门 14 个 Electron 系二进制超标 = 此坑复发。

### 3.2 node-pty 的两套预编译布局

- **现象**：`bin/darwin-x64-150/node-pty.node needs 13.0.0`（150 = Electron ABI）。
- **根因**：node-pty 1.1.0 的 npm 包在 `prebuilds/darwin-x64/`（N-API 布局）**和** `bin/darwin-x64-150/`（ABI 标签布局）**都**带了微软预编译的 13.0 产物；补丁后的加载器按 `build/orca-napi-*` > `build/Release` > `prebuilds/` 顺序找。
- **修复**：`rebuild-macos12-node-pty.cjs` 在 install 后运行：用包自带的 `npm_config_build_from_source=true` 开关让 `scripts/prebuild.js` 删掉 prebuilds 并回落 `node-gyp rebuild`（N-API 模块，Node 头编译即可被 Electron 加载；spawn-helper 在 binding.gyp 里显式 10.7），随后**删掉整个 `bin/` 目录**，最后 minos 自检。
- **检测**：floor 闸门 + 脚本自带自检。

### 3.3 electron-builder 内置 npmRebuild 是破坏性的（最隐蔽）

- **现象**：重编脚本自检全绿，打包后 `build/Release/{pty.node,spawn-helper}` 又变成 13.0。
- **根因**：`npmRebuild: true` 时 electron-builder 的内置重编（app-builder）发现 node-pty 状态"异常"（prebuilds 被删）→ **从 pnpm store 重新提取原始包**（store 是 CI 缓存的原始内容，本地删除无效）→ 在提取副本里跑 install 生命周期 → prebuilds 存在 → 把 13.0 预编译**复制进 build/Release**。仓库自己的 `beforeBuild` 钩子因"已重编"元数据跳过 node-pty，不会修复。
- **修复**：`-c.npmRebuild=false`。仓库 `beforeBuild` 钩子（`electron-builder-native-rebuild.cjs`）本来就以继承的 `MACOSX_DEPLOYMENT_TARGET=12.0` 用 @electron/rebuild 重编所有 Electron 原生模块，内置那步纯属多余。
- **检测**：floor 闸门只在 `build/Release` 报 13.0、且重编脚本自检是绿的 = 此坑复发。上游无害（floor 一致），fork 必关。

### 3.4 serve-sim / 运行时门控豁免

serve-sim 0.1.47 的 6 个 iOS 模拟器 helper（`simax`/`simcam`/`simduo`/native .node）是包内预编译，floor 14.0/15.0，**无法**在 12.0 重编。确认它们只在模拟器 CLI 子进程里加载（主进程启动不受影响）→ 加入 `verify-macos12-floor.cjs` 的 `RUNTIME_GATED_SUBSTRINGS`，并在发布说明记录"iOS 模拟器功能需 macOS 14+"。

### 3.5 node-server-tests 的资格短路

上游 `node-server-tests.yml` 按变更范围决定 persistence 是否运行；但 `build_template` 的 desktop_template 闸门**硬性**要求 persistence 全绿。发布提交若不触碰 node-server 路径 → `should_run=false` → 闸门必挂。fork 已加短路：`build_template=true` 时无条件输出全量资格（`should_run=true` + 5 runner）。上游改此工作流时，短路块和 lane 数量（5）需重新核对。

## 4. 其他踩坑速查

| 坑 | 根因与修复 |
|---|---|
| reusable workflow 启动即失败 | `node-server-tests.yml` 内部请求 `actions: read`；caller 未授权 scope 默认 none → workflow 顶层 `permissions` 补齐 |
| restore release-javascript 报 identity 断言失败 | dev 构建的 bundle（`dev_build: true`）恢复时脚本强校验 `ORCA_RELEASE_JAVASCRIPT_BUILD_IDENTITY=dev` + `ORCA_DIAGNOSTICS_TOKEN_URL`，且不得带正式身份变量 → `build-macos12` 的 "Build the app host" 步骤 env 三件套缺一不可 |
| `--require-slots` 裸参数 = 全量矩阵 | merge gate 不带值时要求全部 9 slot（含已放弃的 darwin-arm64）→ 必须显式列 8 个 slot |
| `pnpm run x -- --targets=a,b` 不生效 | pnpm 连裸 `--` 一起转发，argv 变 `['--', '--targets=...']`；而脚本用 `argv.indexOf('--targets')` 精确匹配且只认空格分隔形式 → 直接 `node` 调用 |
| orcad 模板 darwin-arm64 构建失败 | Linux lane 无 macOS SDK，无法交叉编译 darwin-arm64 包 → fork 固定 7 targets（darwin-x64 + linux×5 + win32×2；glibc217 是 compat 别名自动跟随） |
| `workspace-space-scan-worker-entry` 超 256KiB | 上游代码膨胀，静态闭包 262586 字节 → 预算 +8KiB |
| hosted `macos-15`（arm64）排队饥饿 | ~15 分钟被强取消、零步骤 → 全部 lane 改用 `macos-15-intel` |
| actionlint 报 `macos-15-intel` 未知标签 | 其内置 runner 标签库过期（GitHub 后来才加该 label）；CI 实际可跑 → 误报忽略，或配置 actionlint.yaml |
| macOS 12 本机 otool 解析带 `( )` 的路径出错 | Xcode wrapper 拆坏 `Electron Helper (GPU)` 类路径 → `maxMinos` 直接解析 Mach-O load commands（LC_BUILD_VERSION cmd 0x32 的 minos 在 **+12**，LC_VERSION_MIN_MACOSX cmd 0x24 在 +8；fat header 大端） |
| publish job `gh release` 报 not a git repository | publish 不 checkout → gh 无 repo 上下文 → 每个调用带 `-R "$GITHUB_REPOSITORY"` |
| 本地 `timeout 100 git push` 直接 127 | macOS 无 GNU timeout → tag "推完"其实没推，run 根本没触发；重推前先 `gh run list` 确认 |
| 本机大文件传输 GitHub 严重限流 | 552MB artifact 拉不动、git push 偶发挂起 → 发布/下载尽量在 CI 侧完成 |

## 5. 上游代码更新后的适配检测清单

### 5.1 一行命令判定"是否碰到适配面"

```bash
git diff --name-only <旧上游ref>..<新上游ref> | grep -E \
  '^package\.json$|^pnpm-lock\.yaml$|^src/shared/node-runtime/|^config/scripts/native-build/|^native/.*-macos/|^config/electron-builder\.config\.cjs$|^config/scripts/desktop-distribution/|^config/scripts/orcad-distribution/|^config/build-plugins/|^config/scripts/node-server/|^\.github/workflows/(node-server-tests|release-javascript)\.yml$|^Casks/|^docs/site/content/docs/install\.mdx$'
```

无输出 = 大概率无需适配（仍建议跑一次 §5.3 完整门禁兜底）。有输出 = 按下表逐项检查：

| 上游改动 | 需要的动作 |
|---|---|
| `package.json` / lock 中 **electron 版本**变化 | 社区 dist 是否有对应重编译？没有 → 不能盲目跟。同步 `node-runtime-pin.ts` 的 pin；更新 `use-macos12-electron-dist.cjs` 的 URL+SHA；ABI 若变（≠150）需重验原生模块 |
| 上游新增/升级**含原生二进制的依赖** | 先跑一次打包看 floor 闸门；超标二进制按 §3.4 判断：可源码重编 → 建脚本；纯预编译且运行时门控 → allowlist + 发布说明；否则考虑去掉依赖 |
| `config/scripts/native-build/**`、`native/*-macos/**` | 确认新脚本/目标尊重 `MACOSX_DEPLOYMENT_TARGET` 环境变量（权威源在 build-provider-exec.mjs，fork 已定 12.0）；`Package.swift` 类显式 floor 需同步 |
| `config/electron-builder.config.cjs` | 三处：`minimumSystemVersion` 保持 12.0；`npmRebuild` 语义（fork 靠 CLI 关）；`beforeBuild` 钩子仍在 |
| `node-server-tests.yml` / qualification | lane 数（fork=5）、expected `persistence: 5`、模板 `--targets` 列表、`build_template` 短路块是否被上游改动破坏 |
| orcad 模板 targets 增减 | 同步 `macos12-release.yml` 的 `ORCAD_PACKAGED_TEMPLATE_TARGETS` 与 node-server-tests 的 `--targets`（两处需一致） |
| main chunk 相关 | budget guard 的 +8KiB 是否还够/是否还需 |
| Casks / install.mdx | 版本号、floor 文案 |

### 5.2 合并冲突高发文件

按 §2 表格的"冲突风险"列处理。fork 意图要重放的三处逻辑（容易被上游改动覆盖）：

1. `node-server-tests.yml`：资格短路块（`BUILD_TEMPLATE` 分支）
2. `verify-packaged-orcad-template.cjs`：`ORCAD_PACKAGED_TEMPLATE_TARGETS` 默认值
3. `node-server-qualification.mjs`：5-lane 列表

### 5.3 完整门禁（合并后必跑，闸门全部内嵌）

```bash
git tag -f macos12-v<package.json 的版本> && git push -f origin macos12-v<...>
```

工作流自动执行，各步骤就是检测器：

| 步骤 | 拦截的回归 |
|---|---|
| Swap in the macOS 12 Electron dist | 社区 dist SHA 不匹配 / plist floor 不符 / 试启动失败 |
| Rebuild node-pty from source | 预编译残留（prebuilds/bin 两套布局） |
| Package the app（`electronDist` + `npmRebuild=false`） | dist 未生效 / npmRebuild 复发（floor 闸门抓） |
| Verify the packaged bundle | codesign 深校验、**floor 闸门**（所有 Mach-O ≤12.0）、dmg/zip/yml 存在性 |
| Gate update manifests | latest-mac.yml 指向与完整性 |
| publish | release 资产齐全性 |

全部绿 → release 自动重建（先删旧同名 release/tag）。红 → 按 §3/§4 对照日志定位。

### 5.4 本机（Monterey 实机）抽检

```bash
# 对任意 .app 产物复验 floor
node config/scripts/desktop-distribution/macos/verify-macos12-floor.cjs /path/to/Orca.app
# 启动验证（不抢焦点）
ORCA_BACKGROUND_LAUNCH=1 /path/to/Orca.app/Contents/MacOS/Orca \
  --remote-debugging-port=9333 --user-data-dir=/tmp/orca-e2e/profile
curl -s http://127.0.0.1:9333/json/version   # 应报 Electron/45.6.0
```

## 6. 发布流程

1. 确保 `macos12-support` 分支包含全部适配提交；**tag push 用的是 tag 指向提交里的工作流文件**——改动工作流后必须把 tag 重新指到新提交（`git tag -f`），否则跑的是旧逻辑；
2. `git tag macos12-v<版本> && git push origin macos12-v<版本>`（版本默认取 package.json；可用 workflow_dispatch 的 `version`/`tag`/`ref` 输入覆盖）；
3. 等工作流跑完（全缓存命中约 40 分钟，冷缓存 ~80 分钟），release 自动创建/覆盖同名 tag 的旧 release。

## 7. 已知限制（发布说明同步维护）

- "Orca Agents" 终端宿主需 macOS 13.5（自动回落 desktop daemon）；
- ScreenCaptureKit 系统音频回环需 macOS 13；
- iOS 模拟器功能需 macOS 14+；
- 仅 x64：Apple Silicon 需 Rosetta；无 darwin-arm64 orcad 远程模板；
- 应用内更新器的 opt-in 频道仍指向上游 stablyai URL（仅影响 pinned/local 通道，默认通道走 fork）；
- Ad-hoc 签名：无 Developer ID，首次启动可能需右键打开或清 quarantine。
