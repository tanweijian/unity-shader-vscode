const fs = require('node:fs')
const path = require('node:path')

exports.writeSamples = (root) => {
  function write(name, text) {
    const file = path.join(root, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text, { flag: 'wx' })
  }
  write('Packages/manifest.json', '{"dependencies":{}}')
  write('ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 2022.3.0f1\n')
  write('Assets/Unrelated.hlsl', 'struct Wrong { bool other; }; Wrong GetMainLight();')
  write(
    'Packages/demo/Light.hlsl',
    `#define UTF16(text)
struct Light {
    UTF16("中文😀") REAL3 direction;
    half intensity;
#ifdef EXTRA
    float shadow;
#endif
};
Light GetMainLight();`,
  )
  const fragment = `#include "Packages/demo/Light.hlsl"
float4 Frag() { UTF16("中文😀") return float4(GetMainLight().direction, 1); }`
  write(
    'Assets/Example.shader',
    `Shader "Test" { SubShader { Pass {
Name "Forward"
HLSLPROGRAM
#pragma vertex Vert
#pragma fragment Frag
#pragma shader_feature_local _ EXTRA
#ifdef SHADER_STAGE_VERTEX
#define REAL3 half3
#else
#define REAL3 float3
#endif
${fragment}
float4 Vert() { return 0; }
ENDHLSL
}}}`,
  )
  write(
    'Assets/Second.shader',
    `Shader "Second" { SubShader { Pass { HLSLPROGRAM
#pragma fragment Frag
#define REAL3 float3
${fragment}
ENDHLSL
}}}`,
  )
  write(
    'Assets/Kernels.compute',
    `#pragma kernel Red RED=1
#pragma kernel Green GREEN
#if RED
#define REAL half
#elif defined(GREEN)
#define REAL float
#endif
REAL sharedValue;
[numthreads(1,1,1)] void Red() {}
[numthreads(1,1,1)] void Green() {}`,
  )
}
