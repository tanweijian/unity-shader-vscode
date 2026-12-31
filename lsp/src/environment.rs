//! Unity build target, player settings and shader capabilities.
use super::*;
use std::collections::BTreeSet;

pub const PROJECT_FILES: [&str; 3] = [
    "ProjectSettings/ProjectVersion.txt",
    "ProjectSettings/ProjectSettings.asset",
    "Library/EditorUserBuildSettings.asset",
];

// Shader suffix, serialized build target, build target group.
const PLATFORMS: &[(&str, &str, &str)] = &[
    ("ANDROID", "AndroidPlayer", "Android"),
    ("WINDOWS", "WindowsStandaloneSupport", "Standalone"),
    ("OSX", "MacStandaloneSupport", "Standalone"),
    ("LINUX", "LinuxStandaloneSupport", "Standalone"),
    ("IOS", "iOSSupport", "iPhone"),
    ("TVOS", "AppleTVSupport", "tvOS"),
    ("VISIONOS", "VisionOSSupport", "VisionOS"),
    ("WEBGL", "WebGLSupport", "WebGL"),
    ("UWP", "MetroSupport", "Windows Store Apps"),
    ("PS4", "PS4Player", "PS4"),
    ("PS5", "PS5Player", "PS5"),
    ("XBOXONE", "XboxOnePlayer", "XboxOne"),
    ("SWITCH", "SwitchPlayer", "Switch"),
];

pub fn known_platform_macro(name: &str) -> bool {
    name.strip_prefix("UNITY_PLATFORM_")
        .is_some_and(|suffix| PLATFORMS.iter().any(|p| p.0 == suffix))
        || matches!(
            name,
            "SHADER_API_MOBILE"
                | "SHADER_API_DESKTOP"
                | "UNITY_ANDROID"
                | "UNITY_IOS"
                | "UNITY_STANDALONE"
        )
}

fn host_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "OSX",
        "linux" => "LINUX",
        _ => "WINDOWS",
    }
}

// First entry is the fallback when Unity uses automatic graphics APIs.
fn desktop_apis(platform: &str) -> Option<&'static [&'static str]> {
    match platform {
        "WINDOWS" => Some(&["D3D11", "D3D12", "VULKAN", "GLCORE"]),
        "OSX" => Some(&["METAL", "GLCORE"]),
        "LINUX" => Some(&["VULKAN", "GLCORE"]),
        _ => None,
    }
}

// GraphicsDeviceType is serialized as little-endian 32-bit values in m_APIs.
fn graphics_apis(hex: &str) -> Vec<&'static str> {
    if !hex.is_ascii() || !hex.len().is_multiple_of(8) {
        return vec![];
    }
    hex.as_bytes()
        .as_chunks::<8>()
        .0
        .iter()
        .filter_map(|chunk| {
            let n = u32::from_str_radix(std::str::from_utf8(chunk).ok()?, 16)
                .ok()?
                .swap_bytes();
            Some(match n {
                2 => "D3D11",
                8 => "GLES",
                11 => "GLES3",
                13 => "PS4",
                14 => "XBOXONE",
                16 => "METAL",
                17 => "GLCORE",
                18 => "D3D12",
                21 => "VULKAN",
                22 => "SWITCH",
                26 => "PS5",
                _ => return None,
            })
        })
        .collect()
}

fn unity_version(value: &str) -> Option<u32> {
    let mut fields = value.split('.');
    let major = fields.next()?.parse::<u32>().ok()?;
    let minor = fields.next()?.parse::<u32>().ok()?;
    let patch = fields
        .next()?
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse::<u32>()
        .ok()?;
    major
        .checked_mul(100)?
        .checked_add(minor.checked_mul(10)?)?
        .checked_add(patch)
}

type Fields<'a> = Map<&'a str, &'a str>;
#[derive(Default)]
struct Settings<'a> {
    values: Fields<'a>,
    lists: Map<&'a str, Vec<Fields<'a>>>,
}
impl<'a> Settings<'a> {
    // Only consume direct PlayerSettings scalar fields and the three named sequences.
    // In particular, never treat nested scriptingDefineSymbols as player settings.
    fn parse(text: &'a str) -> Self {
        let mut settings = Self::default();
        let mut list = None;
        let mut base = None;
        for line in text.trim_start_matches('\u{feff}').lines() {
            let trimmed = line.trim_start();
            let indent = line.len() - trimmed.len();
            let item = trimmed.starts_with("- ");
            let Some((key, value)) = trimmed.trim_start_matches("- ").split_once(':') else {
                continue;
            };
            let value = value.trim().trim_matches(['"', '\'']);
            if key == "PlayerSettings" && indent == 0 {
                base = Some(2);
                list = None;
                continue;
            }
            if trimmed.starts_with(['#', '%', '-']) && !item {
                continue;
            }
            let depth = *base.get_or_insert(indent);
            if indent == depth && !item {
                list = None;
                if matches!(
                    key,
                    "m_BuildTargetGraphicsAPIs"
                        | "m_BuildTargetNormalMapEncoding"
                        | "m_BuildTargetGroupLightmapEncodingQuality"
                ) {
                    list = Some(key);
                } else {
                    settings.values.insert(key, value);
                }
            } else if let Some(name) = list {
                let rows = settings.lists.entry(name).or_default();
                if item {
                    rows.push(Fields::default())
                }
                if let Some(row) = rows.last_mut() {
                    row.insert(key, value);
                }
            }
        }
        settings
    }
    fn row(&self, key: &str, platform: &str) -> Option<&Fields<'a>> {
        let (_, player, group) = PLATFORMS.iter().find(|p| p.0 == platform)?;
        self.lists.get(key)?.iter().find(|r| {
            r.get("m_BuildTarget").is_some_and(|name| {
                name.eq_ignore_ascii_case(platform)
                    || name.eq_ignore_ascii_case(player)
                    || name.eq_ignore_ascii_case(group)
            })
        })
    }
    fn value(&self, k: &str) -> Option<&str> {
        self.values.get(k).copied()
    }
}

#[derive(Default)]
pub struct Environment {
    pub apis: Map<&'static str, Vec<&'static str>>,
    pub common: Vec<String>,
    pub platform: String,
    pub api: String,
    pub platform_known: bool,
    pub watch_module: bool,
}

impl Environment {
    pub fn read(root: &Path, opt: &pp::Options) -> Self {
        let read = |name: &str| std::fs::read_to_string(root.join(name)).unwrap_or_default();
        let [version_file, player_file, editor_file] = PROJECT_FILES;
        let version = read(version_file);
        let asset = read(player_file);
        let settings = Settings::parse(&asset);
        let mut env = Self::default();
        for &(platform, _, _) in PLATFORMS {
            if let Some(row) = settings.row("m_BuildTargetGraphicsAPIs", platform)
                && row.get("m_Automatic") == Some(&"0")
                && let Some(hex) = row.get("m_APIs")
            {
                let mut apis = graphics_apis(hex);
                if let Some(allowed) = desktop_apis(platform) {
                    apis.retain(|api| allowed.contains(api));
                }
                env.apis.insert(platform, apis);
            }
        }
        let platform = if opt.platform.is_empty() {
            crate::editor_settings::active_build_target(&root.join(editor_file))
                .and_then(crate::editor_settings::platform_macro)
                .unwrap_or_else(host_platform)
        } else {
            opt.platform.as_str()
        };
        let api = if opt.api.is_empty() {
            env.apis
                .get(platform)
                .and_then(|apis| apis.first().copied())
                .or_else(|| desktop_apis(platform).map(|apis| apis[0]))
                .unwrap_or("D3D11")
        } else {
            opt.api.as_str()
        };
        env.platform = platform.into();
        env.api = api.into();
        env.platform_known = PLATFORMS.iter().any(|p| p.0 == platform);
        let mobile = matches!(platform, "ANDROID" | "IOS" | "TVOS" | "VISIONOS");
        let desktop = matches!(platform, "WINDOWS" | "OSX" | "LINUX" | "UWP");
        let defs = &mut env.common;
        if env.platform_known {
            defs.push(format!("UNITY_PLATFORM_{platform}"))
        }
        if mobile {
            defs.push("SHADER_API_MOBILE".into())
        }
        if desktop {
            defs.push("SHADER_API_DESKTOP".into())
        }
        if api == "D3D12" {
            defs.push("SHADER_API_D3D11".into())
        } else {
            defs.push(format!("SHADER_API_{api}"));
        }
        if let Some(version) = Settings::parse(&version)
            .value("m_EditorVersion")
            .and_then(unity_version)
        {
            defs.push(format!("UNITY_VERSION={version}"))
        }
        let yes = |field: &str| settings.value(field) == Some("1");
        if settings.value("m_ActiveColorSpace") == Some("0") {
            defs.push("UNITY_COLORSPACE_GAMMA".into())
        }
        if yes("shaderPrecisionModel") {
            defs.push("UNITY_UNIFIED_SHADER_PRECISION_MODEL".into())
        }
        if matches!(platform, "ANDROID" | "IOS" | "TVOS") {
            match settings
                .row("m_BuildTargetNormalMapEncoding", platform)
                .and_then(|r| r.get("m_Encoding").copied())
            {
                Some("0") => defs.push("UNITY_NO_DXT5nm".into()),
                Some("1") => defs.push("UNITY_ASTC_NORMALMAP_ENCODING".into()),
                _ => {}
            }
        }
        if let Some(quality) = settings
            .row("m_BuildTargetGroupLightmapEncodingQuality", platform)
            .and_then(|r| r.get("m_EncodingQuality").copied())
        {
            match quality {
                "0" => defs.push("UNITY_LIGHTMAP_DLDR_ENCODING".into()),
                "1" => defs.push("UNITY_LIGHTMAP_RGBM_ENCODING".into()),
                "2" if api != "GLES" && platform != "WEBGL" => {
                    defs.push("UNITY_LIGHTMAP_FULL_HDR".into())
                }
                _ => {}
            }
        }
        if platform == "ANDROID" && api == "VULKAN" && yes("vulkanEnablePreTransform") {
            defs.push("UNITY_PRETRANSFORM_TO_DISPLAY_ORIENTATION".into())
        }
        if matches!(platform, "IOS" | "TVOS") && api == "METAL" && yes("iOSMetalForceHardShadows") {
            defs.push("UNITY_METAL_SHADOWS_USE_POINT_FILTERING".into())
        }
        let es = [
            "openGLRequireES31",
            "openGLRequireES31AEP",
            "openGLRequireES32",
        ];
        let available = match api {
            "GLES" => 25,
            "GLES3" if platform == "ANDROID" => {
                if es.iter().all(|k| settings.value(k) == Some("0")) {
                    defs.push("SHADER_API_GLES30".into())
                }
                if yes(es[2]) || yes(es[1]) {
                    50
                } else if yes(es[0]) {
                    45
                } else {
                    35
                }
            }
            "GLES3" => 35,
            "GLCORE" if platform == "OSX" => 46,
            "METAL" => 45,
            _ => 50,
        };
        env.watch_module = yes("virtualTexturingSupportEnabled")
            && desktop
            && matches!(api, "D3D11" | "D3D12" | "VULKAN" | "METAL");
        if env.watch_module
            && let Ok(manifest) = serde_json::from_str::<V>(&read("Packages/manifest.json"))
            && manifest["dependencies"]["com.unity.modules.virtualtexturing"].is_string()
        {
            defs.push("UNITY_VIRTUAL_TEXTURING".into())
        }
        defs.push(format!("SHADER_TARGET_AVAILABLE={available}"));
        let mut features = target_features(available);
        if available == 50 {
            features.extend(["cubearray", "mrt8", "interpolators32"])
        }
        if api == "METAL" {
            features.extend(["tesshw", "cubearray"])
        }
        defs.extend(
            features
                .into_iter()
                .map(|f| format!("SHADER_AVAILABLE_{}", f.to_ascii_uppercase())),
        );
        env
    }
}

// Unity shader targets are not a linear ordering: 4.5 uses the 3.5 base, not 4.0.
fn target_features(target: u32) -> BTreeSet<&'static str> {
    let mut f = BTreeSet::new();
    if target >= 25 {
        f.insert("derivatives");
    }
    if target >= 30 {
        f.extend(["interpolators10", "samplelod", "fragcoord"])
    }
    if target >= 35 {
        f.extend([
            "interpolators15",
            "mrt4",
            "integers",
            "2darray",
            "instancing",
        ])
    }
    if target >= 40 && target != 45 {
        f.insert("geometry");
    }
    if matches!(target, 41 | 46) {
        f.extend(["cubearray", "tesshw", "tessellation", "msaatex"])
    }
    if target == 45 || target >= 50 {
        f.extend(["compute", "randomwrite", "msaatex"])
    }
    if target >= 50 {
        f.extend(["tesshw", "tessellation"])
    }
    f
}

#[derive(Default)]
pub struct Requirements {
    directives: Vec<(String, Vec<String>, Vec<String>)>,
}
impl Requirements {
    pub fn add(&mut self, kind: &str, args: &[Tok]) {
        let split = if kind == "target" {
            1
        } else {
            args.iter().position(|t| t.t() == ":").unwrap_or(args.len())
        };
        let names = |tokens: &[Tok]| {
            tokens
                .iter()
                .filter(|t| t.t() != ":")
                .map(|t| t.t().to_owned())
                .collect()
        };
        self.directives
            .push((kind.into(), names(&args[..split]), names(&args[split..])));
    }
    pub fn defines(&self, stages: &[String], keywords: &[String]) -> Vec<String> {
        let mut target = 0;
        let mut required = BTreeSet::new();
        for (kind, values, when) in &self.directives {
            if !when.is_empty() && !when.iter().any(|k| keywords.contains(k)) {
                continue;
            }
            if kind == "target" {
                if let Some(n) = values
                    .first()
                    .and_then(|v| v.replace('.', "").parse::<u32>().ok())
                {
                    let n = if n < 10 { n * 10 } else { n };
                    if matches!(n, 20 | 25 | 30 | 35 | 40 | 41 | 45 | 46 | 50) {
                        target = target.max(n);
                    }
                }
            } else {
                for name in values {
                    let feature = match name.as_str() {
                        "uav" => "randomwrite",
                        s => s,
                    };
                    required.insert(feature);
                    if matches!(feature, "integers" | "interpolators15") {
                        required.extend(["integers", "interpolators15"])
                    }
                }
            }
        }
        if target == 0 {
            target = 25
        }
        if stages.iter().any(|s| s == "compute") {
            target = target.max(45)
        }
        let mut implied = target_features(target);
        implied.remove("geometry");
        implied.remove("tessellation");
        if stages.iter().any(|s| s == "geometry") {
            implied.insert("geometry");
        }
        if stages
            .iter()
            .any(|s| matches!(s.as_str(), "hull" | "domain"))
        {
            implied.extend(["tesshw", "tessellation"])
        }
        required.extend(implied);
        let mut defs = vec![format!("SHADER_TARGET={target}")];
        defs.extend(
            required
                .into_iter()
                .map(|feature| format!("SHADER_REQUIRE_{}", feature.to_ascii_uppercase())),
        );
        defs
    }
}
