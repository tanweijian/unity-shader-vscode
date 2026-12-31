# Unity Shader Language for Visual Studio Code

支持 ShaderLab、HLSL、CG、Compute Shader 和 Ray Tracing Shader。

- 语法高亮、悬停提示、代码补全和参数提示
- 跨文件跳转、引用查找和工程符号搜索
- Shader 变体切换、条件编译分析和头文件入口选择

## Shader 变体

打开 Unity 工程中的 Shader 或头文件后，状态栏提供三个入口，例如 `Android`、`Vulkan` 和 `Variants`。默认目标平台跟随 Unity Editor 当前的 Build Target，记录来自 `Library/EditorUserBuildSettings.asset`。无法读取或识别该平台时，默认使用 Windows。图形 API 使用该平台在 `ProjectSettings/ProjectSettings.asset` 中的显式顺序。开启自动选择或缺少有效配置时，扩展默认使用 Direct3D 11。点击平台或 API 名称可手动切换。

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

Windows x64 · VS Code 1.96+ · [开发指南](docs/development.md) · [反馈问题](https://github.com/tanweijian/unity-shader-vscode/issues) · [MIT](LICENSE.txt) · [第三方许可](THIRD_PARTY_NOTICES.txt)
