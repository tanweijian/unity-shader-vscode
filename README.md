# Unity Shader Language for Visual Studio Code

支持 ShaderLab、HLSL、CG、Compute Shader 和 Ray Tracing Shader。

- 语法高亮、悬停提示、代码补全和参数提示
- 跨文件跳转、引用查找和工程符号搜索
- Shader 变体切换、条件编译分析和头文件入口选择

## 安装

在 [GitHub Releases](https://github.com/tanweijian/unity-shader-vscode/releases) 下载与 VS Code 扩展运行环境匹配的 VSIX，在扩展视图的“…”菜单中选择“从 VSIX 安装”。每个安装包内置对应的原生语言服务，无需安装 Rust 或手动修改权限。

| 扩展运行环境 | 安装包文件名中的平台标识 |
| --- | --- |
| Windows x64 | `win32-x64` |
| macOS Apple Silicon | `darwin-arm64` |
| Linux x64（glibc 2.35 及以上） | `linux-x64` |

暂不提供 Intel Mac、Linux ARM64 或 Alpine Linux（musl）的安装包。Unity 工程的构建目标不影响安装包选择。

## Shader 变体

打开 Unity 工程中的 Shader 或头文件后，状态栏提供三个入口，例如 `Android`、`Vulkan` 和 `Variants`。点击平台或图形 API 可手动指定分析环境，手动选择优先于工程配置。

1. **Build Target** 默认跟随 Unity Editor 当前平台。无法读取或识别时，使用扩展运行所在的系统。
2. **Graphics API** 按目标平台的工程配置顺序选择第一个受支持的 API。Unity 启用自动选择或缺少有效配置时，Windows 默认用 Direct3D 11，macOS 用 Metal，Linux 用 Vulkan。例如在 Mac 上分析以 Windows 为构建目标的工程，默认使用 Direct3D 11。

在图形 API 菜单中选择“自动（跟随工程配置）”可保留当前目标平台。平台菜单中的“跟随 Unity 当前平台”会把两项都恢复为自动。

点击 **Variants** 打开 **Shader Variants** 侧边栏。VS Code 1.106 及以上版本默认将它放在右侧辅助栏。每条 `shader_feature` 或 `multi_compile` 声明对应一组，重复组只显示一次。点击圆角按钮即可启用并高亮关键字，同组互斥，不同组可组合。可选组再次点击高亮项即可关闭，必选组始终保留一项。搜索会保留匹配组的全部选项，**重置** 可恢复当前阶段各组的默认值。

默认的 **All Stages** 会分别分析各个阶段，只要某个阶段用到了代码，该代码就会正常显示。选择 **Vertex** 等单一阶段后，其他阶段的分支会灰显。通过 **查看内置宏** 可查看当前生效的公共宏和各阶段专属宏。

从不同 Shader 跳转到同一头文件时，插件会沿用来源 Shader 的配置。在头文件的 **Shader Variants** 侧边栏中也可以手动切换分析入口。所有选项仅用于当前窗口的代码分析，不会写入 Unity 工程。

![启用 _NORMALMAP 后，Varyings 增加 tangentWS 和 bitangentWS 字段](docs/media/shader-variants.gif)

## 代码导航

`F12` 转到定义，`Shift+F12` 查找引用。跳转到共用头文件时，扩展会沿用当前 Shader 的变体。

![从 SimpleLitForwardPass.hlsl 跳转到 SurfaceData.hlsl 中的结构体定义](docs/media/go-to-definition.gif)

## 代码补全

输入 `.` 后，扩展根据表达式类型补全结构体成员、向量分量或纹理方法。编写 `#include` 时也支持路径补全。

![从 SurfaceData 的成员列表中补全 surfaceData.normalTS](docs/media/completion.gif)

---

VS Code 1.96+ · [开发指南](docs/development.md) · [反馈问题](https://github.com/tanweijian/unity-shader-vscode/issues) · [MIT](LICENSE.txt) · [第三方许可](THIRD_PARTY_NOTICES.txt)
