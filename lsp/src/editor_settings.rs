//! Small, read-only reader for Unity's generated EditorUserBuildSettings file.
//!
//! `Library/EditorUserBuildSettings.asset` is a Unity SerializedFile rather
//! than a YAML asset.  The first serialized object is EditorUserBuildSettings
//! and its stable prefix is an object-hide-flags integer followed by the
//! `m_BuildLocation` string array and `m_ActiveBuildTarget` integer.  Reading
//! only that prefix keeps this parser independent of the rest of Unity's type
//! tree while still handling variable-length build-location entries safely.

use std::fs::File;
use std::io::Read;
use std::path::Path;

const MAX_FILE_SIZE: usize = 64 * 1024 * 1024;
const MAX_BUILD_LOCATIONS: i32 = 100_000;

/// Return Unity's active `BuildTarget` value from EditorUserBuildSettings.
pub fn active_build_target(path: &Path) -> Option<i32> {
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(MAX_FILE_SIZE as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_FILE_SIZE {
        return None;
    }
    if bytes.starts_with(b"%YAML") || bytes.starts_with(b"---") {
        return yaml_active_build_target(&bytes);
    }
    serialized_active_build_target(&bytes)
}

fn yaml_active_build_target(bytes: &[u8]) -> Option<i32> {
    let text = std::str::from_utf8(bytes).ok()?;
    text.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        if key.trim() != "m_ActiveBuildTarget" {
            return None;
        }
        value.trim().parse().ok()
    })
}

fn serialized_active_build_target(bytes: &[u8]) -> Option<i32> {
    if bytes.len() < 20 {
        return None;
    }
    let version = u32::from_be_bytes(bytes.get(8..12)?.try_into().ok()?);
    if !(9..=30).contains(&version) {
        return None;
    }

    // The extended header in v22 widens the offset but keeps the endian flag.
    let little_endian = match bytes[16] {
        0 => true,
        1 => false,
        _ => return None,
    };
    let (header_size, data_offset) = if version >= 22 {
        let offset = u64::from_be_bytes(bytes.get(32..40)?.try_into().ok()?);
        (48, usize::try_from(offset).ok()?)
    } else {
        (
            20,
            u32::from_be_bytes(bytes.get(12..16)?.try_into().ok()?) as usize,
        )
    };
    if data_offset < header_size {
        return None;
    }
    let data = bytes.get(data_offset..)?;
    let mut reader = Reader::new(data, little_endian);

    // EditorUserBuildSettings starts with m_ObjectHideFlags.
    reader.i32()?;
    let count = reader.i32()?;
    if !(0..=MAX_BUILD_LOCATIONS).contains(&count) {
        return None;
    }
    for _ in 0..count {
        let length = reader.i32()?;
        if !(0..=MAX_FILE_SIZE as i32).contains(&length) {
            return None;
        }
        reader.skip(length as usize)?;
        reader.align4()?;
    }
    reader.i32()
}

struct Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
    little_endian: bool,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8], little_endian: bool) -> Self {
        Self {
            bytes,
            offset: 0,
            little_endian,
        }
    }

    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let end = self.offset.checked_add(N)?;
        let value = self.bytes.get(self.offset..end)?.try_into().ok()?;
        self.offset = end;
        Some(value)
    }

    fn i32(&mut self) -> Option<i32> {
        let bytes = self.take::<4>()?;
        Some(if self.little_endian {
            i32::from_le_bytes(bytes)
        } else {
            i32::from_be_bytes(bytes)
        })
    }

    fn skip(&mut self, amount: usize) -> Option<()> {
        self.offset = self.offset.checked_add(amount)?;
        self.bytes.get(..self.offset).map(|_| ())
    }

    fn align4(&mut self) -> Option<()> {
        let aligned = self.offset.checked_add(3)? & !3;
        self.skip(aligned.checked_sub(self.offset)?)
    }
}

pub fn platform_macro(build_target: i32) -> Option<&'static str> {
    match build_target {
        2 | 3 | 4 | 27 => Some("OSX"),
        5 | 19 => Some("WINDOWS"),
        9 => Some("IOS"),
        13 => Some("ANDROID"),
        17 | 24 | 25 | 41 => Some("LINUX"),
        20 => Some("WEBGL"),
        21 => Some("UWP"),
        31 => Some("PS4"),
        33 | 43 => Some("XBOXONE"),
        37 => Some("TVOS"),
        38 | 48 => Some("SWITCH"),
        44 => Some("PS5"),
        47 => Some("VISIONOS"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_big_endian_settings_and_rejects_invalid_headers() {
        let mut data = [0u8; 60];
        data[8..12].copy_from_slice(&22u32.to_be_bytes());
        data[32..40].copy_from_slice(&48u64.to_be_bytes());
        data[16] = 1;
        data[56..].copy_from_slice(&19i32.to_be_bytes());
        assert_eq!(serialized_active_build_target(&data), Some(19));
        for len in 0..data.len() {
            assert_eq!(serialized_active_build_target(&data[..len]), None);
        }
        data[16] = 2;
        assert_eq!(serialized_active_build_target(&data), None);
        data[16] = 1;
        for offset in [0, 20, 47, 61, u64::MAX] {
            data[32..40].copy_from_slice(&offset.to_be_bytes());
            assert_eq!(serialized_active_build_target(&data), None);
        }
    }

    #[test]
    fn reads_variable_build_location_prefix() {
        let mut data = vec![0u8; 48];
        data[8..12].copy_from_slice(&22u32.to_be_bytes());
        data[32..40].copy_from_slice(&48u64.to_be_bytes());
        let mut object = Vec::new();
        object.extend_from_slice(&0i32.to_le_bytes());
        object.extend_from_slice(&2i32.to_le_bytes());
        for value in ["Android", ""] {
            object.extend_from_slice(&(value.len() as i32).to_le_bytes());
            object.extend_from_slice(value.as_bytes());
            while object.len() % 4 != 0 {
                object.push(0);
            }
        }
        object.extend_from_slice(&13i32.to_le_bytes());
        data.extend(object);
        assert_eq!(serialized_active_build_target(&data), Some(13));
    }
}
