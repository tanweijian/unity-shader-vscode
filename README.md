# Unity Shader Language for Visual Studio Code

支持 ShaderLab、HLSL、CG、Compute Shader 和 Ray Tracing Shader。

- 语法高亮、悬停提示、代码补全和参数提示
- 跨文件跳转、引用查找和工程符号搜索
- Shader 变体切换、条件编译分析和头文件入口选择

## Shader 变体

在状态栏的 **Unity Shader Language** 菜单中选择关键字和图形 API，或自定义预处理宏。未启用的分支以灰色显示。

![启用 _NORMALMAP 后，Varyings 增加 tangentWS 和 bitangentWS 字段](docs/media/shader-variants.gif)

## 代码导航

`F12` 转到定义，`Shift+F12` 查找引用。跳转到共用头文件时，扩展会沿用当前 Shader 的变体。

![从 SimpleLitForwardPass.hlsl 跳转到 SurfaceData.hlsl 中的结构体定义](docs/media/go-to-definition.gif)

## 代码补全

输入 `.` 后，扩展根据表达式类型补全结构体成员、向量分量或纹理方法。编写 `#include` 时也支持路径补全。

![从 SurfaceData 的成员列表中补全 surfaceData.normalTS](docs/media/completion.gif)

---

Windows x64 · VS Code 1.96+ · [开发指南](docs/development.md) · [反馈问题](https://github.com/tanweijian/unity-shader-vscode/issues) · [MIT](LICENSE.txt) · [第三方许可](THIRD_PARTY_NOTICES.txt)
