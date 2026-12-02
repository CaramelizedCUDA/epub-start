use std::path::Path;

use crate::source::ReadSeek;

#[derive(Debug, Clone, Default)]
pub struct FormatMetadata {
    pub title: String,
    pub authors: Vec<String>,
    pub package_identifier: Option<String>,
    pub cover_cache_path: Option<String>,
}

pub const MAX_STREAM_RANGE_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResourceContent {
    pub body: Vec<u8>,
    pub mime: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResourceMeta {
    pub total_len: u64,
    pub mime: String,
    pub supports_range: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResourceSlice {
    pub body: Vec<u8>,
    pub start: u64,
    pub end: u64,
    pub total_len: u64,
    pub mime: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchDocument {
    pub locator_kind: String,
    pub locator_key: String,
    pub locator_payload: String,
    pub spine_index: Option<i64>,
    pub href: Option<String>,
    pub title: String,
    pub body: String,
    pub cfi: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SearchExtraction {
    pub documents: Vec<SearchDocument>,
    pub total_documents: i64,
    pub bytes_extracted: u64,
    pub errors: Vec<String>,
    pub cancelled: bool,
}

pub trait MetadataProvider {
    fn parse_metadata(
        &self,
        reader: Box<dyn ReadSeek>,
        cover_cache: Option<(&Path, &str)>,
    ) -> Result<FormatMetadata, String>;
}

pub trait ResourceProvider {
    fn read_resource(
        &self,
        reader: Box<dyn ReadSeek>,
        entry_path: &str,
    ) -> Result<ResourceContent, String>;

    fn read_resource_meta(
        &self,
        _reader: Box<dyn ReadSeek>,
        _entry_path: &str,
    ) -> Result<Option<ResourceMeta>, String> {
        Ok(None)
    }

    fn read_resource_range(
        &self,
        _reader: Box<dyn ReadSeek>,
        _entry_path: &str,
        _start: u64,
        _end_inclusive: Option<u64>,
        _max_chunk_bytes: u64,
    ) -> Result<Option<ResourceSlice>, String> {
        Ok(None)
    }
}

pub trait SearchContentProvider {
    fn extract_search_documents(
        &self,
        reader: Box<dyn ReadSeek>,
        cancelled: &mut dyn FnMut() -> bool,
    ) -> Result<SearchExtraction, String>;
}
