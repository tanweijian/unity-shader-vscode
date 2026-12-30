# Unity Shader Language 开发指南

TypeScript 客户端通过 stdio 调用本地 Rust 语言服务。用户操作和演示见 [Unity Shader Language](../README.md)。

## 文件关联和工程识别

扩展同时声明 `extensions` 和 `filenamePatterns`，前者用于展示文件后缀，后者优先于微软 Unity 扩展的后缀关联。显式设置的 `files.associations` 仍然优先。语言服务按工程范围和文件后缀匹配。

多根工作区分别检查每个根目录的 Unity 工程标记。打开工程时只检查标记，打开受支持的文件时才启动 Rust 服务。最后一个受支持的标签页关闭后，服务会退出。无需生成 Library 或解决方案。

## 分析和编辑边界

- 每个程序块、Pass、Stage 或 Kernel 分开预处理，合并相同原文位置。窗口共享 API，关键字按工作区和入口保存。所有选项仅存于内存。重启语言服务会重发，关闭窗口后重置。
- 依赖查找覆盖当前目录、引入链、Unity 工程根、嵌入包、本地 file 依赖和 Library/PackageCache。可读未保存文本。仅监听活动依赖，最后一个支持的标签关闭后退出服务。不会在 Unity 工程写入索引或配置。
- 类型推导覆盖常见标量、向量、矩阵、结构体、数组、别名、常用资源和内建函数。函数按可见性、参数个数、方向和转换代价筛选。无法唯一选择时保留候选。内建签名表的实际范围见 `lsp/src/semantics/types.rs`。
- F2 仅在能证明当前文件内的改写安全时提供编辑。跨文件、入口函数、宏展开、拼接、存在歧义或未验证引用时保留只读导航。ShaderLab Property 与同名 HLSL 符号各自独立。可先预览引用或搜索工程。
- “部分可用”可能表示缺少依赖或平台宏。悬浮状态栏查看原因。图形 API 不推定操作系统，可通过 **Unity Shader Language: 设置会话宏** 显式提供项目环境，例如 `UNITY_ANDROID, SHADER_API_MOBILE, QUALITY=2`。缺少平台宏时按未定义求值，相关不确定分支不会一律置灰。
- 诊断聚焦明确的指令、依赖、分隔符和分量访问问题。语法恢复节点本身不产生错误。服务面向源码导航，不运行 Unity 编译器，不注入 Editor 的隐式头文件或模拟全部平台内建规则。

## 开发与验证

仓库根目录是 VS Code 扩展工程，TypeScript 源码位于 `src/`。Rust 语言服务是独立的 Cargo 工程，位于 `lsp/`，生成的可执行文件名为 `shaderlab-lsp`。以下命令均在仓库根目录运行。

使用带 MSVC C/C++ 构建工具的稳定版 Rust、Node.js 和 npm。首次运行时执行 `npm ci`。自动化测试按需生成临时样本，结束后清理，无需准备 Unity 工程。

| 命令 | 用途 |
| --- | --- |
| `npm run client` | 检查 TypeScript 并将客户端打包到 `out/` |
| `npm run server` | 编译 Rust 服务并将可执行文件复制到 `bin/` |
| `npm run build` | 构建服务端和客户端 |
| `npm test` | 构建后运行 Rust 单元测试和 stdio 协议测试，校验扩展与服务版本一致 |
| `npm run test:editor` | 隔离验证默认与自定义语言关联、单文件、仅 Assets、多根工作区、工程标记增删及服务生命周期 |
| `npm run package` | 更新第三方许可清单，将 Windows x64 VSIX 输出到 `dist/` |
| `cargo clippy --manifest-path lsp/Cargo.toml --release --all-targets -- -D warnings` | Rust 静态检查 |

VS Code 默认取当前 Windows 用户的安装路径。可设置环境变量 `VSCODE_EXECUTABLE` 指向其他 Code.exe。以下命令接受绝对路径，Unity 样本只读。基准测试需要 Python 3 和 Windows，使用系统 API 采样进程私有内存。

```powershell
node scripts/unity.cjs $unityRoot $litShader $complexShader
python scripts/bench.py $unityRoot $litShader $complexShader 20
node scripts/editor.cjs $litShader $complexShader
```

原始结果写入插件目录下的 `results`。使用最近秩 P95，独立记录进程、协议、标签页及内存指标。测试配置目录在 `.vscode-test`，不使用日常 VS Code 的配置或扩展目录。

## 实现索引

| 文件 | 职责 |
| --- | --- |
| `src/projects.ts`、`src/extension.ts` | 工程识别、标签页、会话选择、版本检查和显示 |
| `src/protocol.ts`、`src/providers.ts` | 客户端消息类型、坐标转换和 VS Code 语言功能注册 |
| `lsp/src/server.rs`、`lsp/src/server/search.rs` | LSP 消息、分析调度、生命周期和临时搜索 |
| `lsp/src/source.rs`、`lsp/src/lab.rs` | UTF-16 行索引、文件共享、词法和 ShaderLab 层级 |
| `lsp/src/pp.rs`、`lsp/src/expr.rs` | 预处理、展开来源、依赖和整数条件表达式 |
| `lsp/src/semantics.rs`、`lsp/src/semantics/types.rs` | Tree-sitter 结构提取、作用域、绑定、资源方法和类型推导 |
| `lsp/src/query.rs` | 跨单元查询、候选排序、导航及安全改名 |
