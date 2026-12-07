pub(crate) mod sha256;

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use crate::formats::capabilities::{
    FormatMetadata, MetadataProvider, ResourceContent, ResourceMeta, ResourceProvider,
    ResourceSlice, SearchContentProvider, SearchDocument, SearchExtraction, MAX_STREAM_RANGE_BYTES,
};
use crate::resource_budget::SEARCH_INDEX_HARD_LIMIT_BYTES;
use crate::source::ReadSeek;

use encoding_rs::{CoderResult, Decoder, BIG5, GB18030, SHIFT_JIS};
use sha256::Sha256;

pub const MAX_TXT_FILE_BYTES: u64 = 100 * 1024 * 1024;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const SEARCH_SEGMENT_TARGET_BYTES: usize = 32 * 1024;

pub const ALLOWED_TXT_OVERRIDES: [&str; 7] = [
    "auto",
    "utf-8",
    "gb18030",
    "big5",
    "shift_jis",
    "utf-16le",
    "utf-16be",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxtInspection {
    pub file_size_bytes: u64,
    pub sha256_hex: String,
    pub detected_encoding: String,
    pub has_bom: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BomKind {
    None,
    Utf8,
    Utf16Le,
    Utf16Be,
}

pub struct TxtFormatHandler;

pub fn is_valid_txt_override(value: &str) -> bool {
    ALLOWED_TXT_OVERRIDES.contains(&value)
}

pub fn resolve_effective_encoding<'a>(override_val: &'a str, detected: &'a str) -> &'a str {
    if override_val == "auto" {
        detected
    } else {
        override_val
    }
}

pub fn format_content_revision(sha256_hex: &str, effective_encoding: &str) -> String {
    format!("sha256:{sha256_hex}:enc:{effective_encoding}")
}

pub fn format_package_identifier(sha256_hex: &str) -> String {
    format!("txt-sha256:{sha256_hex}")
}

fn has_disallowed_binary_signature(head: &[u8]) -> bool {
    const SIGNATURES: &[&[u8]] = &[
        b"PK\x03\x04",
        b"PK\x05\x06",
        b"%PDF-",
        b"Rar!\x1a\x07",
        b"\x89PNG\r\n\x1a\n",
        b"\xFF\xD8\xFF",
        b"GIF87a",
        b"GIF89a",
        b"\x7FELF",
        b"\x00\x05\x16\x07", // macOS AppleDouble
    ];
    SIGNATURES.iter().any(|sig| head.starts_with(sig))
}

fn detect_bom(head: &[u8]) -> (BomKind, usize) {
    if head.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (BomKind::Utf8, 3)
    } else if head.starts_with(&[0xFF, 0xFE]) {
        (BomKind::Utf16Le, 2)
    } else if head.starts_with(&[0xFE, 0xFF]) {
        (BomKind::Utf16Be, 2)
    } else {
        (BomKind::None, 0)
    }
}

/// Streaming strict UTF-8 validator with explicit EOF flush (ADR-0002 §4).
struct StreamingUtf8Validator {
    carry: [u8; 4],
    carry_len: usize,
    valid: bool,
}

impl StreamingUtf8Validator {
    fn new() -> Self {
        Self {
            carry: [0u8; 4],
            carry_len: 0,
            valid: true,
        }
    }

    fn feed(&mut self, mut chunk: &[u8]) {
        if !self.valid || chunk.is_empty() {
            return;
        }

        if self.carry_len > 0 {
            let mut joined = [0u8; 8];
            joined[..self.carry_len].copy_from_slice(&self.carry[..self.carry_len]);
            let take = chunk.len().min(4);
            joined[self.carry_len..self.carry_len + take].copy_from_slice(&chunk[..take]);
            let total = self.carry_len + take;
            match std::str::from_utf8(&joined[..total]) {
                Ok(_) => {
                    self.carry_len = 0;
                    chunk = &chunk[take..];
                }
                Err(error) => {
                    if error.error_len().is_some() {
                        self.valid = false;
                        return;
                    }
                    let valid_up_to = error.valid_up_to();
                    if valid_up_to == 0 {
                        // Still incomplete (need more bytes into carry)
                        let rem = total;
                        if rem >= 4 {
                            self.valid = false;
                            return;
                        }
                        self.carry[..rem].copy_from_slice(&joined[..rem]);
                        self.carry_len = rem;
                        return;
                    }
                    // Consume only up to the completed multi-byte boundary
                    let consumed_from_chunk = valid_up_to.saturating_sub(self.carry_len);
                    self.carry_len = 0;
                    chunk = &chunk[consumed_from_chunk..];
                }
            }
        }

        if !chunk.is_empty() {
            match std::str::from_utf8(chunk) {
                Ok(_) => return,
                Err(error) => {
                    if error.error_len().is_some() {
                        self.valid = false;
                        return;
                    }
                    let rem = &chunk[error.valid_up_to()..];
                    if rem.len() >= 4 {
                        self.valid = false;
                        return;
                    }
                    self.carry[..rem.len()].copy_from_slice(rem);
                    self.carry_len = rem.len();
                    return;
                }
            }
        }
    }

    /// Mandatory final flush: trailing incomplete bytes at EOF invalidate UTF-8.
    fn finish(self) -> bool {
        self.valid && self.carry_len == 0
    }
}

/// Inspects a TXT stream in a single O(chunk) pass: computes full-file SHA-256,
/// rejects binary payloads, checks BOM first, then validates full-stream strict
/// UTF-8 with final EOF flush, falling back to `gb18030`.
pub fn inspect_txt_stream(reader: &mut dyn ReadSeek) -> Result<TxtInspection, String> {
    let file_size_bytes = reader
        .seek(SeekFrom::End(0))
        .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: cannot determine text file length".to_string())?;
    if file_size_bytes == 0 {
        return Err("BOOK_PARSE_FAILED: text file is empty".to_string());
    }
    if file_size_bytes > MAX_TXT_FILE_BYTES {
        return Err(format!(
            "BOOK_RESOURCE_LIMIT_EXCEEDED: text file exceeds {} bytes",
            MAX_TXT_FILE_BYTES
        ));
    }
    reader
        .seek(SeekFrom::Start(0))
        .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: cannot rewind text file".to_string())?;

    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut hasher = Sha256::new();
    let mut utf8 = StreamingUtf8Validator::new();
    let mut bom = BomKind::None;
    let mut first_chunk = true;
    let mut total_read = 0u64;

    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: failed to read text stream".to_string())?;
        if n == 0 {
            break;
        }
        let slice = &buf[..n];
        hasher.update(slice);
        total_read += n as u64;

        let check_slice = if first_chunk {
            first_chunk = false;
            if has_disallowed_binary_signature(slice) {
                return Err("BOOK_PARSE_FAILED: binary file is not a valid text document".into());
            }
            let (detected_bom, bom_len) = detect_bom(slice);
            bom = detected_bom;
            &slice[bom_len..]
        } else {
            slice
        };

        if matches!(bom, BomKind::None | BomKind::Utf8) {
            if check_slice.contains(&0x00) {
                return Err("BOOK_PARSE_FAILED: binary NUL bytes detected in text file".into());
            }
            utf8.feed(check_slice);
        }
    }

    if total_read == 0 {
        return Err("BOOK_PARSE_FAILED: text file is empty".to_string());
    }

    let detected_encoding = match bom {
        BomKind::Utf16Le => {
            if total_read % 2 != 0 {
                return Err("BOOK_PARSE_FAILED: UTF-16LE file has odd byte length".into());
            }
            "utf-16le"
        }
        BomKind::Utf16Be => {
            if total_read % 2 != 0 {
                return Err("BOOK_PARSE_FAILED: UTF-16BE file has odd byte length".into());
            }
            "utf-16be"
        }
        BomKind::Utf8 | BomKind::None => {
            if utf8.finish() {
                "utf-8"
            } else {
                "gb18030"
            }
        }
    };

    Ok(TxtInspection {
        file_size_bytes: total_read,
        sha256_hex: hasher.finalize_hex(),
        detected_encoding: detected_encoding.to_string(),
        has_bom: bom != BomKind::None,
    })
}

impl MetadataProvider for TxtFormatHandler {
    fn parse_metadata(
        &self,
        mut reader: Box<dyn ReadSeek>,
        _cover_cache: Option<(&Path, &str)>,
    ) -> Result<FormatMetadata, String> {
        let info = inspect_txt_stream(reader.as_mut())?;
        Ok(FormatMetadata {
            title: String::new(),
            authors: Vec::new(),
            package_identifier: Some(format_package_identifier(&info.sha256_hex)),
            cover_cache_path: None,
        })
    }
}

impl ResourceProvider for TxtFormatHandler {
    fn read_resource(
        &self,
        mut reader: Box<dyn ReadSeek>,
        entry_path: &str,
    ) -> Result<ResourceContent, String> {
        if entry_path != "source" {
            return Err("BOOK_RESOURCE_NOT_FOUND: unknown TXT resource entry".into());
        }
        let total_len = reader
            .seek(SeekFrom::End(0))
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: cannot determine text length".to_string())?;
        if total_len > MAX_STREAM_RANGE_BYTES {
            return Err(format!(
                "BOOK_RESOURCE_LIMIT_EXCEEDED: range request required for streams over {} bytes",
                MAX_STREAM_RANGE_BYTES
            ));
        }
        reader
            .seek(SeekFrom::Start(0))
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: cannot rewind text stream".to_string())?;
        let mut body = Vec::with_capacity(total_len as usize);
        reader
            .take(total_len)
            .read_to_end(&mut body)
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: failed to read text stream".to_string())?;
        Ok(ResourceContent {
            body,
            mime: "application/octet-stream".into(),
        })
    }

    fn read_resource_meta(
        &self,
        mut reader: Box<dyn ReadSeek>,
        entry_path: &str,
    ) -> Result<Option<ResourceMeta>, String> {
        if entry_path != "source" {
            return Err("BOOK_RESOURCE_NOT_FOUND: unknown TXT resource entry".into());
        }
        let total_len = reader
            .seek(SeekFrom::End(0))
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: cannot determine text length".to_string())?;
        Ok(Some(ResourceMeta {
            total_len,
            mime: "application/octet-stream".into(),
            supports_range: true,
        }))
    }

    fn read_resource_range(
        &self,
        mut reader: Box<dyn ReadSeek>,
        entry_path: &str,
        start: u64,
        end_inclusive: Option<u64>,
        max_chunk_bytes: u64,
    ) -> Result<Option<ResourceSlice>, String> {
        if entry_path != "source" {
            return Err("BOOK_RESOURCE_NOT_FOUND: unknown TXT resource entry".into());
        }
        let total_len = reader
            .seek(SeekFrom::End(0))
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: cannot determine text length".to_string())?;
        if total_len == 0 || start >= total_len {
            return Err("VALIDATION_ERROR: byte range out of bounds".into());
        }
        let max_end = total_len - 1;
        let requested_end = end_inclusive.unwrap_or(max_end).min(max_end);
        if start > requested_end {
            return Err("VALIDATION_ERROR: invalid byte range".into());
        }
        let capped_len = (requested_end - start + 1).min(max_chunk_bytes.max(1));
        let actual_end = start + capped_len - 1;
        reader
            .seek(SeekFrom::Start(start))
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: cannot seek text stream".to_string())?;
        let mut body = Vec::with_capacity(capped_len as usize);
        reader
            .take(capped_len)
            .read_to_end(&mut body)
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: failed to read text range".to_string())?;
        let read_end = if body.is_empty() {
            start
        } else {
            start + body.len() as u64 - 1
        };
        Ok(Some(ResourceSlice {
            body,
            start,
            end: read_end.min(actual_end),
            total_len,
            mime: "application/octet-stream".into(),
        }))
    }
}

impl SearchContentProvider for TxtFormatHandler {
    fn extract_search_documents(
        &self,
        mut reader: Box<dyn ReadSeek>,
        cancelled: &mut dyn FnMut() -> bool,
    ) -> Result<SearchExtraction, String> {
        let info = inspect_txt_stream(reader.as_mut())?;
        reader
            .seek(SeekFrom::Start(0))
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: cannot rewind text stream".to_string())?;
        extract_txt_search_documents_with_encoding(reader, &info.detected_encoding, cancelled)
    }
}

/// Per-stream decoder for the encodings the series search index accepts.
enum SearchStreamDecoder {
    Utf8,
    Utf16Le,
    Utf16Be,
    /// GB18030 / Big5 / Shift-JIS through `encoding_rs`, whose WHATWG semantics
    /// match the reader's `TextDecoder(label, { fatal: false })`.
    Legacy(Decoder),
}

fn search_stream_decoder(effective_encoding: &str) -> Result<SearchStreamDecoder, String> {
    // BOM handling stays off: the index decodes the declared encoding byte for
    // byte, which is what the reader's `bomLengthForEncoding` (0 for these
    // labels) leaves in the stream. A BOM under a legacy label is untested there.
    match effective_encoding {
        "utf-8" => Ok(SearchStreamDecoder::Utf8),
        "utf-16le" => Ok(SearchStreamDecoder::Utf16Le),
        "utf-16be" => Ok(SearchStreamDecoder::Utf16Be),
        "gb18030" => Ok(SearchStreamDecoder::Legacy(
            GB18030.new_decoder_without_bom_handling(),
        )),
        "big5" => Ok(SearchStreamDecoder::Legacy(
            BIG5.new_decoder_without_bom_handling(),
        )),
        "shift_jis" => Ok(SearchStreamDecoder::Legacy(
            SHIFT_JIS.new_decoder_without_bom_handling(),
        )),
        other => Err(format!(
            "FORMAT_NOT_SUPPORTED: series search indexing does not support encoding '{other}'"
        )),
    }
}

/// Decodes one chunk of a legacy-encoded stream. The decoder itself keeps a
/// sequence that straddles the chunk boundary; `last` flushes a truncated tail.
fn decode_legacy_chunk(decoder: &mut Decoder, src: &[u8], last: bool) -> Result<String, String> {
    let mut out = String::new();
    let needed = decoder
        .max_utf8_buffer_length(src.len())
        .ok_or_else(|| "BOOK_SOURCE_UNAVAILABLE: text chunk is too large to decode".to_string())?;
    out.reserve(needed);
    let (result, _read, _replaced) = decoder.decode_to_string(src, &mut out, last);
    if result == CoderResult::OutputFull {
        return Err(
            "BOOK_SOURCE_UNAVAILABLE: legacy text decoder ran out of output space".to_string(),
        );
    }
    Ok(out)
}

/// Length of `text` in UTF-16 code units: the unit the reader counts
/// (`decoded.length`) and uses to slice JavaScript strings.
fn utf16_len(text: &str) -> u64 {
    text.chars().map(|ch| ch.len_utf16() as u64).sum()
}

pub fn extract_txt_search_documents_with_encoding(
    mut reader: Box<dyn ReadSeek>,
    effective_encoding: &str,
    cancelled: &mut dyn FnMut() -> bool,
) -> Result<SearchExtraction, String> {
    let mut stream_decoder = search_stream_decoder(effective_encoding)?;

    let mut extraction = SearchExtraction::default();
    let mut raw_buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut pending_bytes: Vec<u8> = Vec::new();
    let mut seg_text = String::new();
    let mut seg_byte_start: u64 = 0;
    let mut seg_char_start: u64 = 0;
    let mut total_bytes_consumed: u64 = 0;
    let mut total_chars: u64 = 0;
    let mut seg_index: usize = 0;
    let mut first_chunk = true;
    let mut pending_high_surrogate: Option<u16> = None;

    let flush_segment = |extraction: &mut SearchExtraction,
                         seg_text: &mut String,
                         seg_index: &mut usize,
                         seg_byte_start: u64,
                         seg_byte_end: u64,
                         seg_char_start: u64,
                         seg_char_end: u64|
     -> Result<(), String> {
        let trimmed = seg_text.trim();
        if trimmed.is_empty() {
            seg_text.clear();
            return Ok(());
        }
        let title = first_heading_line(trimmed).unwrap_or_default();
        let body = trimmed.to_string();
        extraction.bytes_extracted += (title.len() + body.len()) as u64;
        if extraction.bytes_extracted > SEARCH_INDEX_HARD_LIMIT_BYTES {
            return Err(format!(
                "BOOK_RESOURCE_LIMIT_EXCEEDED: text search index exceeds {} bytes",
                SEARCH_INDEX_HARD_LIMIT_BYTES
            ));
        }
        let payload = serde_json::json!({
            "segment_index": *seg_index,
            "byte_start": seg_byte_start,
            "byte_end": seg_byte_end,
            "char_start": seg_char_start,
            "char_end": seg_char_end,
            "encoding": effective_encoding,
        })
        .to_string();
        extraction.documents.push(SearchDocument {
            locator_kind: "txt_segment".into(),
            locator_key: format!("seg-{}", *seg_index),
            locator_payload: payload,
            spine_index: None,
            href: None,
            title,
            body,
            cfi: None,
        });
        *seg_index += 1;
        extraction.total_documents = *seg_index as i64;
        seg_text.clear();
        Ok(())
    };

    loop {
        if cancelled() {
            extraction.cancelled = true;
            break;
        }
        let n = reader
            .read(&mut raw_buf)
            .map_err(|_| "BOOK_SOURCE_UNAVAILABLE: failed to read text for indexing".to_string())?;
        if n == 0 {
            break;
        }

        let mut slice = &raw_buf[..n];
        if first_chunk {
            first_chunk = false;
            if effective_encoding == "utf-8" && slice.starts_with(&[0xEF, 0xBB, 0xBF]) {
                slice = &slice[3..];
                total_bytes_consumed += 3;
                seg_byte_start = 3;
            } else if effective_encoding == "utf-16le" && slice.starts_with(&[0xFF, 0xFE]) {
                slice = &slice[2..];
                total_bytes_consumed += 2;
                seg_byte_start = 2;
            } else if effective_encoding == "utf-16be" && slice.starts_with(&[0xFE, 0xFF]) {
                slice = &slice[2..];
                total_bytes_consumed += 2;
                seg_byte_start = 2;
            }
        }

        let decoded = match &mut stream_decoder {
            SearchStreamDecoder::Utf8 => {
                pending_bytes.extend_from_slice(slice);
                decode_utf8_streaming(&mut pending_bytes)
            }
            SearchStreamDecoder::Utf16Le => {
                pending_bytes.extend_from_slice(slice);
                decode_utf16_streaming(&mut pending_bytes, true, &mut pending_high_surrogate)
            }
            SearchStreamDecoder::Utf16Be => {
                pending_bytes.extend_from_slice(slice);
                decode_utf16_streaming(&mut pending_bytes, false, &mut pending_high_surrogate)
            }
            SearchStreamDecoder::Legacy(decoder) => decode_legacy_chunk(decoder, slice, false)?,
        };
        total_bytes_consumed += slice.len() as u64;

        let normalized = decoded.replace("\r\n", "\n").replace('\r', "\n");
        let added_chars = utf16_len(&normalized);
        seg_text.push_str(&normalized);
        total_chars += added_chars;

        if seg_text.len() >= SEARCH_SEGMENT_TARGET_BYTES {
            if let Some(split_pos) = seg_text.rfind('\n') {
                let tail = seg_text[split_pos + 1..].to_string();
                let tail_chars = utf16_len(&tail);
                seg_text.truncate(split_pos);
                let split_char_end = total_chars.saturating_sub(tail_chars);
                flush_segment(
                    &mut extraction,
                    &mut seg_text,
                    &mut seg_index,
                    seg_byte_start,
                    total_bytes_consumed,
                    seg_char_start,
                    split_char_end,
                )?;
                seg_byte_start = total_bytes_consumed;
                seg_char_start = split_char_end;
                seg_text = tail;
            } else {
                flush_segment(
                    &mut extraction,
                    &mut seg_text,
                    &mut seg_index,
                    seg_byte_start,
                    total_bytes_consumed,
                    seg_char_start,
                    total_chars,
                )?;
                seg_byte_start = total_bytes_consumed;
                seg_char_start = total_chars;
            }
        }
    }

    if !extraction.cancelled {
        if let SearchStreamDecoder::Legacy(decoder) = &mut stream_decoder {
            let tail = decode_legacy_chunk(decoder, &[], true)?;
            seg_text.push_str(&tail);
        } else if !pending_bytes.is_empty() || pending_high_surrogate.is_some() {
            seg_text.push('\u{FFFD}');
        }
        flush_segment(
            &mut extraction,
            &mut seg_text,
            &mut seg_index,
            seg_byte_start,
            total_bytes_consumed,
            seg_char_start,
            total_chars,
        )?;
    }

    Ok(extraction)
}

fn decode_utf8_streaming(pending: &mut Vec<u8>) -> String {
    let mut out = String::new();
    let mut offset = 0usize;
    while offset < pending.len() {
        match std::str::from_utf8(&pending[offset..]) {
            Ok(valid) => {
                out.push_str(valid);
                offset = pending.len();
            }
            Err(error) => {
                if error.valid_up_to() > 0 {
                    if let Ok(valid) =
                        std::str::from_utf8(&pending[offset..offset + error.valid_up_to()])
                    {
                        out.push_str(valid);
                    }
                    offset += error.valid_up_to();
                }
                if let Some(err_len) = error.error_len() {
                    out.push('\u{FFFD}');
                    offset += err_len;
                } else {
                    break;
                }
            }
        }
    }
    if offset > 0 {
        pending.drain(..offset);
    }
    out
}

fn decode_utf16_streaming(
    pending: &mut Vec<u8>,
    little_endian: bool,
    high_surrogate: &mut Option<u16>,
) -> String {
    let even_len = pending.len() - (pending.len() % 2);
    if even_len == 0 {
        return String::new();
    }
    let mut units = Vec::with_capacity(even_len / 2 + 1);
    if let Some(hi) = high_surrogate.take() {
        units.push(hi);
    }
    for pair in pending[..even_len].chunks_exact(2) {
        let unit = if little_endian {
            u16::from_le_bytes([pair[0], pair[1]])
        } else {
            u16::from_be_bytes([pair[0], pair[1]])
        };
        units.push(unit);
    }
    pending.drain(..even_len);

    if let Some(&last) = units.last() {
        if (0xD800..=0xDBFF).contains(&last) {
            *high_surrogate = units.pop();
        }
    }
    char::decode_utf16(units)
        .map(|r| r.unwrap_or('\u{FFFD}'))
        .collect()
}

fn first_heading_line(text: &str) -> Option<String> {
    let line = text.lines().next()?.trim();
    if line.is_empty() || line.chars().count() > 60 {
        return None;
    }
    if line.starts_with('第')
        || line.starts_with("Chapter ")
        || line.starts_with("CHAPTER ")
        || line.starts_with("序章")
        || line.starts_with("终章")
        || line.starts_with("尾声")
        || line.starts_with("番外")
        || line.starts_with("外传")
        || line.starts_with("后记")
    {
        Some(line.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn detects_utf8_utf16_bom_and_gb18030_fallback() {
        let utf8 = "第一章 测试正文\n\n你好世界".as_bytes().to_vec();
        let info = inspect_txt_stream(&mut Cursor::new(utf8)).expect("inspect utf8");
        assert_eq!(info.detected_encoding, "utf-8");
        assert!(!info.has_bom);

        // UTF-16LE + BOM (even when filename might claim utf-8.txt)
        let mut utf16le = vec![0xFF, 0xFE];
        for unit in "第一章 终末".encode_utf16() {
            utf16le.extend_from_slice(&unit.to_le_bytes());
        }
        let info16 = inspect_txt_stream(&mut Cursor::new(utf16le)).expect("inspect utf16le");
        assert_eq!(info16.detected_encoding, "utf-16le");
        assert!(info16.has_bom);

        // 12 KiB ASCII prefix + GBK bytes -> must NOT be misclassified as UTF-8
        let mut gbk_after_ascii = vec![b'a'; 12 * 1024];
        gbk_after_ascii.extend_from_slice(&[0xC4, 0xE3, 0xBA, 0xC3]); // "你好" in GBK
        let info_gbk = inspect_txt_stream(&mut Cursor::new(gbk_after_ascii)).expect("inspect gbk");
        assert_eq!(info_gbk.detected_encoding, "gb18030");
    }

    #[test]
    fn utf8_final_flush_rejects_truncated_trailing_multibyte_sequence() {
        // ADR-0002 P3 regression: [0x61, 0x62, 0x63, 0xC3] must NOT pass as UTF-8
        let truncated = vec![0x61, 0x62, 0x63, 0xC3];
        let info = inspect_txt_stream(&mut Cursor::new(truncated)).expect("inspect truncated");
        assert_eq!(
            info.detected_encoding, "gb18030",
            "truncated trailing UTF-8 byte must fail strict UTF-8 flush"
        );
    }

    #[test]
    fn rejects_binary_magic_and_nul_bytes() {
        let zip_err = inspect_txt_stream(&mut Cursor::new(b"PK\x03\x04fake".to_vec()))
            .expect_err("zip rejected");
        assert!(zip_err.starts_with("BOOK_PARSE_FAILED:"));

        let nul_err = inspect_txt_stream(&mut Cursor::new(b"hello\x00world".to_vec()))
            .expect_err("nul rejected");
        assert!(nul_err.starts_with("BOOK_PARSE_FAILED:"));
    }

    #[test]
    fn range_resource_reads_bounded_slice_in_o_chunk() {
        let handler = TxtFormatHandler;
        let data = b"0123456789abcdef".to_vec();
        let meta = handler
            .read_resource_meta(Box::new(Cursor::new(data.clone())), "source")
            .expect("meta")
            .expect("has meta");
        assert_eq!(meta.total_len, 16);
        assert!(meta.supports_range);

        let slice = handler
            .read_resource_range(Box::new(Cursor::new(data)), "source", 4, Some(15), 5)
            .expect("range")
            .expect("has slice");
        assert_eq!(slice.body, b"45678");
        assert_eq!(slice.start, 4);
        assert_eq!(slice.end, 8);
        assert_eq!(slice.total_len, 16);
    }

    #[test]
    fn search_extraction_handles_utf8_utf16_and_legacy_encodings() {
        let utf8 = "第一章 星空\n\n在漫长的夜晚里阅读文本。"
            .as_bytes()
            .to_vec();
        let mut not_cancelled = || false;
        let extracted = extract_txt_search_documents_with_encoding(
            Box::new(Cursor::new(utf8)),
            "utf-8",
            &mut not_cancelled,
        )
        .expect("extract utf8");
        assert_eq!(extracted.documents.len(), 1);
        assert_eq!(extracted.documents[0].locator_kind, "txt_segment");
        assert_eq!(extracted.documents[0].spine_index, None);
        assert_eq!(extracted.documents[0].href, None);
        assert_eq!(extracted.documents[0].title, "第一章 星空");

        for (label, encoding, text) in [
            (
                "gb18030",
                GB18030,
                "第一章 星空\n\n在漫长的夜晚里阅读文本。",
            ),
            ("big5", BIG5, "第一章 星空\n\n在漫長的夜晚裡閱讀文本。"),
            ("shift_jis", SHIFT_JIS, "第一章 星空\n\n長い夜に本を読む。"),
        ] {
            let (bytes, _used, had_errors) = encoding.encode(text);
            assert!(!had_errors, "{label} sample must be fully encodable");
            let extracted = extract_txt_search_documents_with_encoding(
                Box::new(Cursor::new(bytes.into_owned())),
                label,
                &mut not_cancelled,
            )
            .unwrap_or_else(|error| panic!("extract {label}: {error}"));
            assert_eq!(extracted.documents.len(), 1, "{label}");
            let document = &extracted.documents[0];
            assert_eq!(document.title, "第一章 星空", "{label}");
            assert_eq!(document.body, text, "{label}");
            assert!(document
                .locator_payload
                .contains(&format!("\"encoding\":\"{label}\"")));
            assert!(document
                .locator_payload
                .contains(&format!("\"char_end\":{}", text.encode_utf16().count())));
        }
    }

    #[test]
    fn legacy_search_extraction_keeps_a_character_that_straddles_a_chunk_boundary() {
        // The 64 KiB chunk boundary lands between the two bytes of one GBK character.
        let mut bytes = vec![b'a'; STREAM_CHUNK_BYTES - 1];
        bytes.extend_from_slice(&[0xC4, 0xE3]); // 你
        bytes.push(b'\n');
        bytes.extend_from_slice(&[0xBA, 0xC3]); // 好
        let mut not_cancelled = || false;
        let extracted = extract_txt_search_documents_with_encoding(
            Box::new(Cursor::new(bytes)),
            "gb18030",
            &mut not_cancelled,
        )
        .expect("extract gb18030 across a chunk boundary");
        // The first chunk ends on the lead byte, so the straddling character can
        // only be completed by the second chunk and lands in the next segment.
        assert_eq!(extracted.documents.len(), 2);
        let first = &extracted.documents[0];
        assert!(!first.body.contains('\u{FFFD}'));
        assert_eq!(first.body.chars().count(), STREAM_CHUNK_BYTES - 1);
        assert!(first.locator_payload.contains("\"char_end\":65535"));
        let second = &extracted.documents[1];
        assert_eq!(second.body, "你\n好");
        assert!(second.locator_payload.contains("\"char_start\":65535"));
        assert!(second.locator_payload.contains("\"char_end\":65538"));
    }

    #[test]
    fn legacy_search_extraction_replaces_a_truncated_trailing_sequence() {
        // 你好 followed by a lone GBK lead byte at EOF.
        let mut not_cancelled = || false;
        let extracted = extract_txt_search_documents_with_encoding(
            Box::new(Cursor::new(vec![0xC4, 0xE3, 0xBA, 0xC3, 0xD6])),
            "gb18030",
            &mut not_cancelled,
        )
        .expect("extract truncated gb18030");
        assert_eq!(extracted.documents.len(), 1);
        assert_eq!(extracted.documents[0].body, "你好\u{FFFD}");
    }

    #[test]
    fn legacy_search_extraction_matches_known_byte_sequences() {
        // Byte sequences taken from the encodings themselves rather than produced
        // by `encoding_rs::encode`, so the expectations do not depend on the decoder.
        for (label, bytes, expected) in [
            ("gb18030", vec![0xC4, 0xE3, 0xBA, 0xC3], "你好"),
            ("big5", vec![0xA7, 0x41, 0xA6, 0x6E], "你好"),
            ("shift_jis", vec![0x93, 0xFA, 0x96, 0x7B], "日本"),
        ] {
            let mut not_cancelled = || false;
            let extracted = extract_txt_search_documents_with_encoding(
                Box::new(Cursor::new(bytes)),
                label,
                &mut not_cancelled,
            )
            .unwrap_or_else(|error| panic!("extract {label}: {error}"));
            assert_eq!(extracted.documents.len(), 1, "{label}");
            assert_eq!(extracted.documents[0].body, expected, "{label}");
        }
    }

    #[test]
    fn legacy_search_extraction_decodes_gb18030_four_byte_sequences() {
        // The GB18030 4-byte sequence 0x95 0x32 0x82 0x36 decodes to U+20000.
        let mut not_cancelled = || false;
        let extracted = extract_txt_search_documents_with_encoding(
            Box::new(Cursor::new(vec![0x95, 0x32, 0x82, 0x36])),
            "gb18030",
            &mut not_cancelled,
        )
        .expect("extract gb18030 four-byte sequence");
        assert_eq!(extracted.documents[0].body, "\u{20000}");
        // U+20000 is one scalar value but two UTF-16 code units, and char_end is
        // counted in the reader's unit.
        assert!(extracted.documents[0]
            .locator_payload
            .contains("\"char_end\":2"));
    }

    #[test]
    fn search_extraction_counts_utf16_units_for_utf8_astral_characters() {
        // U+20000 is 2 UTF-16 units, so the reader's decoded.length for this text
        // is 3 where a scalar count would say 2.
        let mut not_cancelled = || false;
        let extracted = extract_txt_search_documents_with_encoding(
            Box::new(Cursor::new("\u{20000}好".as_bytes().to_vec())),
            "utf-8",
            &mut not_cancelled,
        )
        .expect("extract utf8 with an astral character");
        assert_eq!(extracted.documents.len(), 1);
        assert_eq!(extracted.documents[0].body, "\u{20000}好");
        assert!(extracted.documents[0]
            .locator_payload
            .contains("\"char_end\":3"));
    }

    #[test]
    fn search_extraction_counts_utf16_units_across_a_segment_split() {
        // One astral character before the newline that splits the first segment:
        // both the head and the tail counters must use UTF-16 units.
        let mut bytes = "\u{20000}".as_bytes().to_vec();
        bytes.resize(bytes.len() + SEARCH_SEGMENT_TARGET_BYTES, b'a');
        bytes.push(b'\n');
        bytes.extend_from_slice("好".as_bytes());
        let mut not_cancelled = || false;
        let extracted = extract_txt_search_documents_with_encoding(
            Box::new(Cursor::new(bytes)),
            "utf-8",
            &mut not_cancelled,
        )
        .expect("extract utf8 split after an astral character");
        assert_eq!(extracted.documents.len(), 2);
        assert!(extracted.documents[0]
            .locator_payload
            .contains("\"char_end\":32771"));
        assert_eq!(extracted.documents[1].body, "好");
        assert!(extracted.documents[1]
            .locator_payload
            .contains("\"char_start\":32771"));
        assert!(extracted.documents[1]
            .locator_payload
            .contains("\"char_end\":32772"));
    }

    #[test]
    fn search_extraction_rejects_an_unsupported_encoding() {
        let mut not_cancelled = || false;
        let error = extract_txt_search_documents_with_encoding(
            Box::new(Cursor::new(b"abc".to_vec())),
            "koi8-r",
            &mut not_cancelled,
        )
        .expect_err("unsupported encoding must be rejected");
        assert!(error.starts_with("FORMAT_NOT_SUPPORTED:"));
    }
}
