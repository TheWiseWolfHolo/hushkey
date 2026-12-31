//! Pure-Rust zero-dependency Win32 `.res` resource compiler for `assets/hushkey.ico`.
//!
//! Emits a standard 32-bit `.res` binary containing `RT_ICON` (type 3, ids 1..=N) and
//! `RT_GROUP_ICON` (type 14, id 1) resources and passes it directly to the Windows linker
//! for the `hushkey-window` binary so Explorer, Start Menu, and taskbar shortcuts render
//! the crisp multi-size Hushkey icon without needing `rc.exe` or external build crates.

use std::env;
use std::fs;
use std::path::PathBuf;

const RT_ICON: u16 = 3;
const RT_GROUP_ICON: u16 = 14;
const LANG_EN_US: u16 = 0x0409;
const ICON_MEMORY_FLAGS: u16 = 0x1030; // MOVEABLE | PURE | DISCARDABLE

struct IconFrame<'a> {
    width: u8,
    height: u8,
    color_count: u8,
    reserved: u8,
    planes: u16,
    bit_count: u16,
    bytes_in_res: u32,
    data: &'a [u8],
}

fn read_u16_le(buf: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([buf[offset], buf[offset + 1]])
}

fn read_u32_le(buf: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]])
}

fn parse_ico(ico: &[u8]) -> Vec<IconFrame<'_>> {
    assert!(ico.len() >= 6, "assets/hushkey.ico is truncated (missing ICONDIR header)");
    let reserved = read_u16_le(ico, 0);
    let ico_type = read_u16_le(ico, 2);
    let count = usize::from(read_u16_le(ico, 4));
    assert!(
        reserved == 0 && ico_type == 1 && count > 0,
        "assets/hushkey.ico has invalid ICONDIR header (reserved={reserved}, type={ico_type}, count={count})"
    );
    let dir_end = 6 + count * 16;
    assert!(
        ico.len() >= dir_end,
        "assets/hushkey.ico is truncated (expected at least {dir_end} directory bytes)"
    );

    let mut frames = Vec::with_capacity(count);
    for i in 0..count {
        let base = 6 + i * 16;
        let width = ico[base];
        let height = ico[base + 1];
        let color_count = ico[base + 2];
        let entry_reserved = ico[base + 3];
        let planes = match read_u16_le(ico, base + 4) {
            0 => 1,
            v => v,
        };
        let bit_count = match read_u16_le(ico, base + 6) {
            0 => 32,
            v => v,
        };
        let bytes_in_res = read_u32_le(ico, base + 8);
        let image_offset = read_u32_le(ico, base + 12);

        let start = usize::try_from(image_offset).expect("icon offset fits usize");
        let len = usize::try_from(bytes_in_res).expect("icon frame size fits usize");
        let end = start.checked_add(len).expect("icon frame range does not overflow");
        assert!(
            len > 0 && end <= ico.len(),
            "assets/hushkey.ico frame {i} out of bounds ({start}..{end}, total={})",
            ico.len()
        );

        frames.push(IconFrame {
            width,
            height,
            color_count,
            reserved: entry_reserved,
            planes,
            bit_count,
            bytes_in_res,
            data: &ico[start..end],
        });
    }
    frames
}

fn push_res_entry(out: &mut Vec<u8>, type_id: u16, name_id: u16, mem_flags: u16, lang_id: u16, data: &[u8]) {
    let data_size = u32::try_from(data.len()).expect("resource payload fits u32");
    let header_size: u32 = 32;
    out.extend_from_slice(&data_size.to_le_bytes());
    out.extend_from_slice(&header_size.to_le_bytes());
    out.extend_from_slice(&0xFFFFu16.to_le_bytes());
    out.extend_from_slice(&type_id.to_le_bytes());
    out.extend_from_slice(&0xFFFFu16.to_le_bytes());
    out.extend_from_slice(&name_id.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // DataVersion
    out.extend_from_slice(&mem_flags.to_le_bytes());
    out.extend_from_slice(&lang_id.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // Version
    out.extend_from_slice(&0u32.to_le_bytes()); // Characteristics
    out.extend_from_slice(data);

    let pad = (4 - (data.len() % 4)) % 4;
    for _ in 0..pad {
        out.push(0);
    }
}

fn build_res_from_ico(ico: &[u8]) -> Vec<u8> {
    let frames = parse_ico(ico);
    let mut res = Vec::with_capacity(ico.len() + 256);

    // 32-byte empty Win32 RES file header (required before the first resource entry).
    push_res_entry(&mut res, 0, 0, 0, 0, &[]);

    let mut group_data = Vec::with_capacity(6 + frames.len() * 14);
    group_data.extend_from_slice(&0u16.to_le_bytes()); // idReserved
    group_data.extend_from_slice(&1u16.to_le_bytes()); // idType (1 = ICO)
    let count_u16 = u16::try_from(frames.len()).expect("icon frame count fits u16");
    group_data.extend_from_slice(&count_u16.to_le_bytes());

    for (idx, frame) in frames.iter().enumerate() {
        let icon_id = u16::try_from(idx + 1).expect("icon resource id fits u16");
        push_res_entry(&mut res, RT_ICON, icon_id, ICON_MEMORY_FLAGS, LANG_EN_US, frame.data);

        // GRPICONDIRENTRY (14 bytes)
        group_data.push(frame.width);
        group_data.push(frame.height);
        group_data.push(frame.color_count);
        group_data.push(frame.reserved);
        group_data.extend_from_slice(&frame.planes.to_le_bytes());
        group_data.extend_from_slice(&frame.bit_count.to_le_bytes());
        group_data.extend_from_slice(&frame.bytes_in_res.to_le_bytes());
        group_data.extend_from_slice(&icon_id.to_le_bytes());
    }

    push_res_entry(&mut res, RT_GROUP_ICON, 1, ICON_MEMORY_FLAGS, LANG_EN_US, &group_data);
    res
}

fn main() {
    println!("cargo:rerun-if-changed=../assets/hushkey.ico");
    println!("cargo:rerun-if-changed=build.rs");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is set"));
    let ico_path = manifest_dir.join("..").join("assets").join("hushkey.ico");
    let ico_bytes = fs::read(&ico_path).unwrap_or_else(|err| {
        panic!(
            "Failed to read {} (run `node scripts/generate-icon.mjs` first): {err}",
            ico_path.display()
        )
    });

    let res_bytes = build_res_from_ico(&ico_bytes);
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR is set"));
    let res_path = out_dir.join("hushkey.res");
    fs::write(&res_path, res_bytes).unwrap_or_else(|err| {
        panic!("Failed to write {}: {err}", res_path.display());
    });

    println!("cargo:rustc-link-arg-bin=hushkey-window={}", res_path.display());
}
