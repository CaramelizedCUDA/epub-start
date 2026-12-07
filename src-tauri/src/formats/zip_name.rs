//! ZIP 条目名解码。
//!
//! `zip` 0.6 的 `entry.name()` 只看通用位标志第 11 位：打了 UTF-8 标志就按 UTF-8 解码
//! （非法字节替换成 U+FFFD），没打就一律按 CP437。中文 Windows 工具写出的 ZIP 常常存的是
//! GBK 字节且不打标志，于是 CBZ 的页面名变成 CP437 乱码，EPUB 里 OPF 的 href（正确 UTF-8）
//! 也匹配不到条目，整本书报 `BOOK_RESOURCE_NOT_FOUND`。
//!
//! 这里只看原始字节，按 UTF-8 → GB18030（覆盖 GBK/GB2312）→ CP437 的顺序显式解码。
//! CP437 一步交给 `entry.name()`：没打 UTF-8 标志时它本身就是 CP437 解码，而 zip 的
//! CP437 表是私有的。
//!
//! 已知取舍：没打标志的 CP437 遗留名如果恰好是合法 GB18030 字节序列，会被解成中文。
//! 所以按名查找（[`entry_name_matches`]）同时接受新解码名和 `entry.name()`，
//! 避免原本能读的条目变成找不到。

use std::borrow::Cow;

use zip::read::ZipFile;

/// 按 UTF-8 → GB18030 → CP437 解码条目名。
///
/// UTF-8 与 CP437 两个分支直接借用，只有 GB18030 分支会分配一次；
/// 按名查找要扫整个压缩包，所以不能每个条目都建一个 `String`。
pub fn decoded_entry_name<'a>(entry: &'a ZipFile<'_>) -> Cow<'a, str> {
    let raw = entry.name_raw();
    if let Ok(name) = std::str::from_utf8(raw) {
        return Cow::Borrowed(name);
    }
    if let Some(name) =
        encoding_rs::GB18030.decode_without_bom_handling_and_without_replacement(raw)
    {
        return name;
    }
    Cow::Borrowed(entry.name())
}

/// [`decoded_entry_name`] 的 owned 版本，给需要长期保存名字的地方用。
pub fn decode_entry_name(entry: &ZipFile<'_>) -> String {
    decoded_entry_name(entry).into_owned()
}

/// 条目名是否等于想要的路径（ASCII 大小写不敏感）。
///
/// 先比显式解码的名字，再比 `entry.name()`：旧行为能匹配上的条目必须继续匹配。
pub fn entry_name_matches(entry: &ZipFile<'_>, wanted: &str) -> bool {
    decoded_entry_name(entry).eq_ignore_ascii_case(wanted)
        || entry.name().eq_ignore_ascii_case(wanted)
}

#[cfg(test)]
pub(crate) mod test_support {
    /// 手工拼一个只含 stored 条目的 ZIP，用来精确控制条目名的原始字节和 UTF-8 标志。
    ///
    /// `zip::ZipWriter` 只能写 UTF-8 名字，测不出 GBK / CP437 这类历史编码。
    /// 每项是（名字原始字节，是否打 UTF-8 标志，文件内容）。
    pub(crate) fn zip_with_raw_names(entries: &[(&[u8], bool, &[u8])]) -> Vec<u8> {
        let mut body = Vec::new();
        let mut central = Vec::new();
        for (name, utf8_flag, data) in entries {
            let offset = body.len() as u32;
            let crc = crc32(data);
            let size = data.len() as u32;
            let flags: u16 = if *utf8_flag { 1 << 11 } else { 0 };
            // DOS 日期 1980-01-01，时间 00:00:00。
            let dos_date: u16 = 0x0021;

            push_u32(&mut body, 0x0403_4b50);
            push_u16(&mut body, 20);
            push_u16(&mut body, flags);
            push_u16(&mut body, 0);
            push_u16(&mut body, 0);
            push_u16(&mut body, dos_date);
            push_u32(&mut body, crc);
            push_u32(&mut body, size);
            push_u32(&mut body, size);
            push_u16(&mut body, name.len() as u16);
            push_u16(&mut body, 0);
            body.extend_from_slice(name);
            body.extend_from_slice(data);

            push_u32(&mut central, 0x0201_4b50);
            push_u16(&mut central, 20);
            push_u16(&mut central, 20);
            push_u16(&mut central, flags);
            push_u16(&mut central, 0);
            push_u16(&mut central, 0);
            push_u16(&mut central, dos_date);
            push_u32(&mut central, crc);
            push_u32(&mut central, size);
            push_u32(&mut central, size);
            push_u16(&mut central, name.len() as u16);
            push_u16(&mut central, 0);
            push_u16(&mut central, 0);
            push_u16(&mut central, 0);
            push_u16(&mut central, 0);
            push_u32(&mut central, 0);
            push_u32(&mut central, offset);
            central.extend_from_slice(name);
        }

        let central_offset = body.len() as u32;
        let central_size = central.len() as u32;
        let count = entries.len() as u16;
        body.extend_from_slice(&central);
        push_u32(&mut body, 0x0605_4b50);
        push_u16(&mut body, 0);
        push_u16(&mut body, 0);
        push_u16(&mut body, count);
        push_u16(&mut body, count);
        push_u32(&mut body, central_size);
        push_u32(&mut body, central_offset);
        push_u16(&mut body, 0);
        body
    }

    fn push_u16(out: &mut Vec<u8>, value: u16) {
        out.extend_from_slice(&value.to_le_bytes());
    }

    fn push_u32(out: &mut Vec<u8>, value: u32) {
        out.extend_from_slice(&value.to_le_bytes());
    }

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for byte in data {
            crc ^= u32::from(*byte);
            for _ in 0..8 {
                let mask = if crc & 1 == 1 { 0xEDB8_8320 } else { 0 };
                crc = (crc >> 1) ^ mask;
            }
        }
        !crc
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::zip_with_raw_names;
    use super::*;
    use std::io::Cursor;

    fn entry_names(bytes: Vec<u8>) -> (String, String) {
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).expect("archive");
        let entry = archive.by_index(0).expect("entry");
        (decode_entry_name(&entry), entry.name().to_string())
    }

    #[test]
    fn utf8_names_survive_unchanged() {
        let bytes = zip_with_raw_names(&[("第一话/01.jpg".as_bytes(), true, b"page")]);
        let (decoded, legacy) = entry_names(bytes);
        assert_eq!(decoded, "第一话/01.jpg");
        assert_eq!(legacy, "第一话/01.jpg");
    }

    #[test]
    fn gbk_names_decode_to_the_original_chinese() {
        let (gbk, _, _) = encoding_rs::GB18030.encode("第一话/01.jpg");
        let bytes = zip_with_raw_names(&[(gbk.as_ref(), false, b"page")]);
        let (decoded, legacy) = entry_names(bytes);
        assert_eq!(decoded, "第一话/01.jpg");
        assert_ne!(legacy, "第一话/01.jpg", "zip 自己按 CP437 解出来是乱码");
    }

    #[test]
    fn names_that_are_neither_utf8_nor_gb18030_fall_back_to_cp437() {
        // 0x82 是 GB18030 的首字节，但后面的 '.' 不是合法后续字节，整段解码失败，
        // 于是退回 zip 自己的 CP437 表（0x82 是 é）。GB18030 几乎什么都收，
        // 只有这类非法序列才会走到 CP437。
        let bytes = zip_with_raw_names(&[(b"caf\x82.txt".as_slice(), false, b"page")]);
        let (decoded, legacy) = entry_names(bytes);
        assert_eq!(decoded, legacy);
        assert_eq!(decoded, "café.txt");
    }

    #[test]
    fn matching_accepts_the_decoded_name_and_the_legacy_name() {
        let (gbk, _, _) = encoding_rs::GB18030.encode("Text/第一章.xhtml");
        let bytes = zip_with_raw_names(&[(gbk.as_ref(), false, b"chapter")]);
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).expect("archive");
        let entry = archive.by_index(0).expect("entry");
        let legacy = entry.name().to_string();
        assert!(entry_name_matches(&entry, "Text/第一章.xhtml"));
        assert!(entry_name_matches(&entry, &legacy));
        assert!(!entry_name_matches(&entry, "Text/第二章.xhtml"));
    }
}
