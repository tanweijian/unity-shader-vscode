# Unity Shader Language 开发指南

TypeScript 客户端通过 stdio 调用本地 Rust 语言服务。用户操作和演示见 [Unity Shader Language](../README.md)。

## 文件关联和工程识别

扩展同时声明 `extensions` 和 `filenamePatterns`，前者用于展示文件后缀，后者优先于微软 Unity 扩展的后缀关联。显式设置的 `files.associations` 仍然优先。语言服务按工程范围和文件后缀匹配。

多根工作区分别检查每个根目录的 Unity 工程标记。打开工程时只检查标记，打开受支持的文件时才启动 Rust 服务。最后一个受支持的标签页关闭后，服务会退出。无需生成 Library 或解决方案。

## 分析和编辑边界

- 每个程序块、Pass、Stage 或 Kernel 分开预处理，合并相同原文位置。目标平台、API、阶段、关键字和自定义宏按工作区和分析入口保存在内存中。重启语言服务会重发，关闭窗口后重置。打开共用头文件时，变体面板和语言查询使用同一个入口。
- 服务先确定 Build Target，再选择 Graphics API。手动选择优先。自动模式读取 `Library/EditorUserBuildSettings.asset` 的 `m_ActiveBuildTarget`，读取失败或未知时使用服务运行系统。然后按 `ProjectSettings/ProjectSettings.asset` 中该目标的显式列表顺序选择第一个受支持的 API。开启自动选择或列表无效时，Windows、macOS、Linux 分别回退到 D3D11、Metal、Vulkan。状态栏和条件编译使用同一份分析结果。
- 切换目标平台时保留兼容的手动 API。图形 API 菜单中的“自动（跟随工程配置）”只清除 API 覆盖，平台菜单中的“跟随 Unity 当前平台”会清除两项覆盖。
- 服务读取 `ProjectSettings/ProjectVersion.txt`、`ProjectSettings/ProjectSettings.asset` 和 `Library/EditorUserBuildSettings.asset`，监听这些文件的磁盘变化。按工程版本、平台、API、色彩空间、精度和编码设置推导宏。开启虚拟纹理时还会核对包清单中的模块声明。不能确认的工程开关不注入。不会导入 C# 脚本宏。
- 预处理先收集阶段、关键字组、`#pragma target` 和 `#pragma require`，再按阶段设置宏并重新处理整个程序块。目标等级和特性对应关系参见 [Unity 编译目标文档](https://docs.unity3d.com/2022.3/Documentation/Manual/SL-ShaderCompileTargets.html)。平台能力使用 API 级别的模拟值，不探测具体 GPU。由头文件提供的 `UNITY_REVERSED_Z` 等宏按实际引入结果显示。
- 依赖查找覆盖当前目录、引入链、Unity 工程根、嵌入包、本地 file 依赖和 Library/PackageCache。可读未保存文本。仅监听活动依赖，最后一个支持的标签关闭后退出服务。不会在 Unity 工程写入索引或配置。
- 类型推导覆盖常见标量、向量、矩阵、结构体、数组、别名、常用资源和内建函数。函数按可见性、参数个数、方向和转换代价筛选。无法唯一选择时保留候选。内建签名表的实际范围见 `lsp/src/semantics/types.rs`。
- F2 仅在能证明当前文件内的改写安全时提供编辑。跨文件、入口函数、宏展开、拼接、存在歧义或未验证引用时保留只读导航。ShaderLab Property 与同名 HLSL 符号各自独立。可先预览引用或搜索工程。
- 分析完成时隐藏状态图标。分析中、部分可用或失败时可悬停查看原因，点击查看详情。未选平台时，依赖平台宏的分支可能无法确定。选定后，已知互斥平台宏按未定义求值，不触发“部分可用”。
- 诊断聚焦明确的指令、依赖、分隔符和分量访问问题。语法恢复节点本身不产生错误。服务面向源码导航，不运行 Unity 编译器，不注入 Editor 的隐式头文件或模拟全部平台内建规则。

## 开发与验证

仓库根目录是 VS Code 扩展工程，TypeScript 源码位于 `src/`。Rust 语言服务是独立的 Cargo 工程，位于 `lsp/`，生成的可执行文件名为 `shaderlab-lsp`。以下命令均在仓库根目录运行。

使用稳定版 Rust、Node.js 24.5 及以上版本和 pnpm 12.x。发布流程使用 Node.js 24 的最新补丁版本。Node.js、Rust 和 VS Code 都应使用对应的原生架构。首次运行时执行 `pnpm install --frozen-lockfile`。自动化测试按需生成临时样本，无需准备 Unity 工程。

| VSIX 目标 | Rust 工具链目标 | 原生编译环境 |
| --- | --- | --- |
| `win32-x64` | `x86_64-pc-windows-msvc` | Windows x64，MSVC C/C++ 构建工具 |
| `darwin-arm64` | `aarch64-apple-darwin` | Apple Silicon，Xcode Command Line Tools |
| `linux-x64` | `x86_64-unknown-linux-gnu` | Linux x64，GCC 或 Clang、标准 C 开发库和 binutils |

Linux 发布包以 Ubuntu 22.04（glibc 2.35）为兼容基线。用 `readelf -V bin/shaderlab-lsp` 检查 GLIBC 符号版本，在基线环境运行协议和 VSIX 安装测试。较新系统本地构建的二进制可能要求更新的运行库。

| 命令 | 用途 |
| --- | --- |
| `pnpm client` | 检查 TypeScript 并将客户端打包到 `out/` |
| `pnpm server` | 编译 Rust 服务并将可执行文件复制到 `bin/` |
| `pnpm build` | 构建服务端和客户端 |
| `pnpm test` | 构建后运行 Rust 单元测试和 stdio 协议测试，校验扩展与服务版本一致 |
| `pnpm test:editor` | 隔离验证状态栏、辅助侧边栏、头文件入口、默认与自定义语言关联、单文件、仅 Assets、多根工作区、工程标记增删及服务生命周期 |
| `pnpm package` | 更新第三方许可清单，把本机平台的 VSIX 输出到 `dist/`，校验清单、资源、服务架构和执行权限 |
| `pnpm test:vsix` | 在 `pnpm package` 之后执行。在隔离目录安装该 VSIX，验证补全、悬停、跳转、引用、变体切换和最后一个标签页关闭后的进程退出 |
| `cargo clippy --manifest-path lsp/Cargo.toml --release --all-targets -- -D warnings` | Rust 静态检查 |

可设置环境变量 `VSCODE_EXECUTABLE` 指向 VS Code 主程序（Windows 的 `Code.exe`、macOS 应用内的 `Contents/MacOS/Code` 或旧版的 `Contents/MacOS/Electron`、Linux 的 `/usr/share/code/code`）。本地优先查找常用安装路径，找不到时和 CI 中使用 `@vscode/test-electron` 下载稳定版。Linux 无桌面时安装 VS Code 运行依赖、Xvfb 和 xauth，分别用 `xvfb-run -a pnpm test:editor` 和 `xvfb-run -a pnpm test:vsix` 运行。

以下命令接受绝对路径，Unity 样本只读。基准测试需要 Python 3 和 Windows，使用系统 API 采样进程私有内存。

```powershell
node scripts/unity.cjs $unityRoot $litShader $complexShader
python scripts/bench.py $unityRoot $litShader $complexShader 20
node scripts/editor.cjs $litShader $complexShader
```

原始结果写入插件目录下的 `results`。使用最近秩 P95，独立记录进程、协议、标签页及内存指标。测试工作区和扩展目录位于 `.vscode-test`。测试用的 VS Code 用户数据默认也保存在该目录下。为避免 IPC 套接字路径过长，macOS 每次测试使用独立的 `/tmp/shaderlab-*` 目录保存用户数据，测试脚本退出时自动清理。

## 发布 GitHub Release

先提交并推送要发布的代码，确保该提交包含[发布工作流](../.github/workflows/release.yml)。确认 `package.json` 和 `lsp/Cargo.toml` 的版本一致，`pnpm-lock.yaml` 和 `lsp/Cargo.lock` 也已同步。以 `0.1.0` 为例，在这个提交上创建并推送版本标签。

```powershell
git tag -a 0.1.0 -m "Unity Shader Language 0.1.0"
git push origin 0.1.0
```

Pull Request 和手动运行 **Release VSIX** 只构建、测试并上传工作流产物。首次推送形如 `0.1.0` 或 `v0.1.0` 的版本标签才会发布，同一版本只选一种写法。

三个原生平台并行执行构建、单元与协议测试、打包、编辑器测试和安装验证。全部成功后，发布任务核对三个 VSIX 的平台和版本，生成一份发布说明，再次检查标签指向并创建同一个 GitHub Release。任一平台失败均不会发布。

发布使用 GitHub Actions 自带的 `GITHUB_TOKEN`。VS Code Marketplace 仍需单独上传。

### 从 Git 提交生成发布说明

首次发布从第一条提交开始。后续发布沿当前提交的第一父提交链查找最近的版本标签，只收录该标签之后的提交。合并进来的分支中符合规则的提交也会收录，合并提交本身会跳过。

工作流按提交标题分类，保留标题中的描述。支持 `fix(lsp): resolve nested includes` 这样的范围标记，`feat!:` 和 `fix(lsp)!:` 会标记为 **Breaking change**。

| 提交前缀 | 发布说明分组 |
| --- | --- |
| `feat` | ✨ Features |
| `fix` | 🐛 Bug Fixes |
| `perf` | ⚡ Performance |
| `refactor` | ♻️ Refactoring |

其他前缀（如 `docs`、`test`、`ci` 和 `chore`）及空分组会省略。每次发布都保留完整变更链接和平台要求。在完整克隆的仓库中执行 `node scripts/release-notes.cjs` 可预览当前提交的发布说明，不需要先创建标签。

## 实现索引

| 文件 | 职责 |
| --- | --- |
| `src/projects.ts`、`src/extension.ts` | 工程识别、标签页、会话选择、版本检查和显示 |
| `src/variants.ts` | 状态栏、平台和 API 选择、阶段与内置宏菜单 |
| `src/variantPanel.ts`、`media/variants.*` | 辅助侧边栏、按声明分组的圆角按钮、搜索与重置 |
| `src/protocol.ts`、`src/providers.ts` | 客户端消息类型、坐标转换和 VS Code 语言功能注册 |
| `lsp/src/server.rs`、`lsp/src/server/search.rs` | LSP 消息、分析调度、生命周期和临时搜索 |
| `lsp/src/source.rs`、`lsp/src/lab.rs` | UTF-16 行索引、文件共享、词法和 ShaderLab 层级 |
| `lsp/src/editor_settings.rs` | 只读解析 Unity Editor 的当前构建目标 |
| `lsp/src/environment.rs` | 工程配置、平台能力、编译目标及特性宏 |
| `lsp/src/pp.rs`、`lsp/src/expr.rs` | 预处理、展开来源、依赖和整数条件表达式 |
| `lsp/src/semantics.rs`、`lsp/src/semantics/types.rs` | Tree-sitter 结构提取、作用域、绑定、资源方法和类型推导 |
| `lsp/src/query.rs` | 跨单元查询、候选排序、导航及安全改名 |
