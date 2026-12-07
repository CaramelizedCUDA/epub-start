mod active;
pub(crate) mod capabilities;
pub(crate) mod cbz;
pub(crate) mod epub;
mod registry;
pub(crate) mod txt;
pub(crate) mod zip_name;

pub use capabilities::{
    FormatMetadata, ResourceContent, ResourceMeta, ResourceSlice, SearchExtraction,
    MAX_STREAM_RANGE_BYTES,
};
pub use registry::active_format;
