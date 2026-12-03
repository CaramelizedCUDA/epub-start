//! Controlled resource responses (EPUB, TXT streaming Range) for the renderer.

use tauri::http::{header, Method, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime, UriSchemeContext};

use crate::commands::AppState;
use crate::db::repository;

const RESOURCE_CSP: &str = "script-src 'none'; object-src 'none'; base-uri 'none'";
const EXPOSED_HEADERS: &str = "Content-Range, Content-Length, Accept-Ranges";

pub fn epub_protocol<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let cors_origin = allowed_cors_origin(&request);

    if request.method() == Method::OPTIONS {
        return match cors_origin.as_deref() {
            Some(origin) => preflight_response(origin),
            None => protocol_response(
                StatusCode::FORBIDDEN,
                "text/plain; charset=utf-8",
                b"CORS origin not allowed".to_vec(),
                None,
            ),
        };
    }

    let raw_path = request.uri().path().trim_start_matches('/');
    let path = match decode_uri_path(raw_path) {
        Ok(path) => path,
        Err(message) => {
            return protocol_response(
                StatusCode::BAD_REQUEST,
                "text/plain; charset=utf-8",
                message.into_bytes(),
                cors_origin.as_deref(),
            );
        }
    };

    // Byte ranges arrive either as a standard Range header or as a `range=start-end`
    // query parameter. The query form exists because Android WebView re-applies the
    // request's Range header to whatever stream shouldInterceptRequest returns (it
    // expects the full resource body), which double-slices an already-ranged 206
    // response. Omitting the header keeps the WebView out of the slicing path.
    let range_header = range_query_param(request.uri().query()).or_else(|| {
        request
            .headers()
            .get(header::RANGE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    });
    let is_head = request.method() == Method::HEAD;

    match serve_entry(ctx.app_handle(), &path, is_head, range_header.as_deref()) {
        Ok(ServedEntry::Head { total_len, mime }) => {
            head_response(total_len, &mime, cors_origin.as_deref())
        }
        Ok(ServedEntry::StreamSlice {
            body,
            start,
            end,
            total_len,
            mime,
        }) => partial_content_response(body, &mime, start, end, total_len, cors_origin.as_deref()),
        Ok(ServedEntry::RangeNotSatisfiable { total_len }) => {
            range_not_satisfiable(total_len, cors_origin.as_deref())
        }
        Ok(ServedEntry::Full { body, mime }) => match range_header.as_deref() {
            Some(raw) => serve_range(body, &mime, raw, cors_origin.as_deref()),
            None => protocol_response(StatusCode::OK, &mime, body, cors_origin.as_deref()),
        },
        Err((status, message)) => protocol_response(
            status,
            "text/plain; charset=utf-8",
            message.into_bytes(),
            cors_origin.as_deref(),
        ),
    }
}

enum ServedEntry {
    Head {
        total_len: u64,
        mime: String,
    },
    StreamSlice {
        body: Vec<u8>,
        start: u64,
        end: u64,
        total_len: u64,
        mime: String,
    },
    RangeNotSatisfiable {
        total_len: u64,
    },
    Full {
        body: Vec<u8>,
        mime: String,
    },
}

enum ParsedByteRange {
    Range(u64, u64),
    Unsatisfiable,
    IgnoreHeader,
}

fn range_query_param(query: Option<&str>) -> Option<String> {
    let query = query?;
    for pair in query.split('&') {
        if let Some(value) = pair.strip_prefix("range=") {
            let value = value.trim();
            if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
                return Some(format!("bytes={value}"));
            }
        }
    }
    None
}

fn parse_byte_range(raw: &str, length: u64) -> ParsedByteRange {
    let Some(spec) = raw.trim().strip_prefix("bytes=") else {
        return ParsedByteRange::IgnoreHeader;
    };
    if spec.contains(',') || spec.is_empty() {
        return ParsedByteRange::IgnoreHeader;
    }

    let (start_s, end_s) = spec.split_once('-').unwrap_or((spec, ""));
    let parse_start = start_s.trim().parse::<u64>().ok();
    let parse_end = end_s.trim().parse::<u64>().ok();

    let (start, end) = match (parse_start, parse_end) {
        (Some(start), Some(end)) => (start, end.min(length.saturating_sub(1))),
        (Some(start), None) => {
            if length == 0 || start >= length {
                return ParsedByteRange::Unsatisfiable;
            }
            (start, length - 1)
        }
        (None, Some(suffix)) => {
            if suffix == 0 || length == 0 {
                return ParsedByteRange::Unsatisfiable;
            }
            (length.saturating_sub(suffix), length - 1)
        }
        (None, None) => return ParsedByteRange::IgnoreHeader,
    };

    if start > end || start >= length {
        ParsedByteRange::Unsatisfiable
    } else {
        ParsedByteRange::Range(start, end)
    }
}

/// Handles single-segment `Range: bytes=start-end` requests.
///
/// Multi-segment ranges and syntactically invalid headers are ignored and
/// served as a full 200 response, per RFC 9110. Unsatisfiable single ranges
/// produce 416 with `Content-Range: bytes */<length>`.
fn serve_range(
    body: Vec<u8>,
    mime: &str,
    raw: &str,
    cors_origin: Option<&str>,
) -> Response<Vec<u8>> {
    let length = body.len() as u64;
    match parse_byte_range(raw, length) {
        ParsedByteRange::IgnoreHeader => protocol_response(StatusCode::OK, mime, body, cors_origin),
        ParsedByteRange::Unsatisfiable => range_not_satisfiable(length, cors_origin),
        ParsedByteRange::Range(start, end) => {
            let slice = body[start as usize..=end as usize].to_vec();
            partial_content_response(slice, mime, start, end, length, cors_origin)
        }
    }
}

fn partial_content_response(
    slice: Vec<u8>,
    mime: &str,
    start: u64,
    end: u64,
    length: u64,
    cors_origin: Option<&str>,
) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, slice.len().to_string())
        .header(header::CONTENT_SECURITY_POLICY, RESOURCE_CSP)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{length}"),
        );
    if let Some(origin) = cors_origin {
        builder = builder
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, EXPOSED_HEADERS);
    }
    builder
        .body(slice)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn head_response(total_len: u64, mime: &str, cors_origin: Option<&str>) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, total_len.to_string())
        .header(header::CONTENT_SECURITY_POLICY, RESOURCE_CSP)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCEPT_RANGES, "bytes");
    if let Some(origin) = cors_origin {
        builder = builder
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, EXPOSED_HEADERS);
    }
    builder
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn preflight_response(origin: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
        .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, EXPOSED_HEADERS)
        .header(header::ACCESS_CONTROL_MAX_AGE, "600")
        .header(header::CONTENT_SECURITY_POLICY, RESOURCE_CSP)
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn range_not_satisfiable(length: u64, cors_origin: Option<&str>) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(StatusCode::RANGE_NOT_SATISFIABLE)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, RESOURCE_CSP)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_RANGE, format!("bytes */{length}"));
    if let Some(origin) = cors_origin {
        builder = builder
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, EXPOSED_HEADERS);
    }
    builder
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// Decodes percent-encoded characters in the raw request path.
///
/// Browsers always percent-encode spaces and non-ASCII characters in URL
/// paths, and wry hands the raw (still encoded) URI to this handler, so the
/// entry name must be decoded before it is matched against the archive.
/// Decoding runs before `normalize_entry_path` so traversal checks apply to
/// the decoded path, mirroring the Tauri asset protocol.
fn decode_uri_path(path: &str) -> Result<String, String> {
    let bytes = path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return Err("VALIDATION_ERROR: invalid percent encoding in resource URI".into());
            }
            let high = decode_hex_digit(bytes[index + 1])?;
            let low = decode_hex_digit(bytes[index + 2])?;
            decoded.push((high << 4) | low);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded)
        .map_err(|_| "VALIDATION_ERROR: invalid percent encoding in resource URI".into())
}

fn decode_hex_digit(value: u8) -> Result<u8, String> {
    match value {
        b'0'..=b'9' => Ok(value - b'0'),
        b'a'..=b'f' => Ok(value - b'a' + 10),
        b'A'..=b'F' => Ok(value - b'A' + 10),
        _ => Err("VALIDATION_ERROR: invalid percent encoding in resource URI".into()),
    }
}

fn serve_entry(
    app: &AppHandle<impl Runtime>,
    path: &str,
    is_head: bool,
    range_header: Option<&str>,
) -> Result<ServedEntry, (StatusCode, String)> {
    let segments = path.splitn(3, '/').collect::<Vec<_>>();
    if segments.len() != 3 || segments[0] != "book" || segments[1].is_empty() {
        return Err((StatusCode::BAD_REQUEST, "invalid book resource URI".into()));
    }

    let book_id = segments[1];
    let entry_path = crate::services::normalize_entry_path(segments[2])
        .map_err(|message| (StatusCode::FORBIDDEN, message))?;
    let state = app.state::<AppState>();
    let book = {
        let db = state.db.lock().map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "database unavailable".into(),
            )
        })?;
        repository::find_book_by_id(&db, book_id)
            .map_err(|_| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "database query failed".into(),
                )
            })?
            .ok_or_else(|| (StatusCode::NOT_FOUND, "book not found".into()))?
    };

    if !matches!(book.status, crate::db::models::BookStatus::Available) {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "book is unavailable".into(),
        ));
    }

    if matches!(book.format, crate::db::models::BookFormat::Cbz)
        && crate::formats::cbz::is_comic_folder_locator(&book.source_locator)
    {
        // 文件夹不是一个可以 Seek 的压缩包，不能走 EPUB/TXT 那条租约。
        let resource =
            crate::services::read_comic_folder_page(app, &book.source_locator, &entry_path)
                .map_err(map_resource_error)?;
        if is_head {
            return Ok(ServedEntry::Head {
                total_len: resource.body.len() as u64,
                mime: resource.mime,
            });
        }
        return Ok(ServedEntry::Full {
            body: resource.body,
            mime: resource.mime,
        });
    }

    let (lease, _) = state
        .source_manager
        .acquire(app, &book.id, &book.source_locator)
        .map_err(|error| map_source_error(&error))?;

    // Formats supporting true O(chunk) streaming Range (e.g. TXT) serve HEAD and
    // Range without allocating the full file in Rust memory.
    let meta_reader = lease
        .open_reader()
        .map_err(|error| map_source_error(&error))?;
    if let Some(meta) = crate::services::read_book_resource_meta(&book, meta_reader, &entry_path)
        .map_err(map_resource_error)?
    {
        if is_head {
            return Ok(ServedEntry::Head {
                total_len: meta.total_len,
                mime: meta.mime,
            });
        }
        if meta.supports_range {
            if let Some(raw_range) = range_header {
                match parse_byte_range(raw_range, meta.total_len) {
                    ParsedByteRange::Unsatisfiable => {
                        return Ok(ServedEntry::RangeNotSatisfiable {
                            total_len: meta.total_len,
                        });
                    }
                    ParsedByteRange::Range(start, end) => {
                        let range_reader = lease
                            .open_reader()
                            .map_err(|error| map_source_error(&error))?;
                        if let Some(slice) = crate::services::read_book_resource_range(
                            &book,
                            range_reader,
                            &entry_path,
                            start,
                            Some(end),
                        )
                        .map_err(map_resource_error)?
                        {
                            return Ok(ServedEntry::StreamSlice {
                                body: slice.body,
                                start: slice.start,
                                end: slice.end,
                                total_len: slice.total_len,
                                mime: slice.mime,
                            });
                        }
                    }
                    ParsedByteRange::IgnoreHeader => {}
                }
            }
        }
    }

    let reader = lease
        .open_reader()
        .map_err(|error| map_source_error(&error))?;
    let resource = crate::services::read_book_resource(&book, reader, &entry_path)
        .map_err(map_resource_error)?;
    if is_head {
        return Ok(ServedEntry::Head {
            total_len: resource.body.len() as u64,
            mime: resource.mime,
        });
    }
    Ok(ServedEntry::Full {
        body: resource.body,
        mime: resource.mime,
    })
}

fn map_resource_error(error: String) -> (StatusCode, String) {
    let status = if error.starts_with("BOOK_RESOURCE_NOT_FOUND:") {
        StatusCode::NOT_FOUND
    } else if error.starts_with("BOOK_SOURCE_UNAVAILABLE:") {
        StatusCode::NOT_FOUND
    } else if error.starts_with("BOOK_RESOURCE_LIMIT_EXCEEDED:") {
        StatusCode::PAYLOAD_TOO_LARGE
    } else if error.starts_with("BOOK_PARSE_FAILED:") {
        StatusCode::UNPROCESSABLE_ENTITY
    } else if error.starts_with("VALIDATION_ERROR:") {
        StatusCode::BAD_REQUEST
    } else if error.starts_with("FORMAT_NOT_SUPPORTED:") {
        StatusCode::NOT_IMPLEMENTED
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    };
    (status, error)
}

fn map_source_error(error: &str) -> (StatusCode, String) {
    map_resource_error(sanitize_source_error(error))
}

fn sanitize_source_error(error: &str) -> String {
    const SAFE_PREFIXES: [&str; 3] = [
        "BOOK_SOURCE_UNAVAILABLE",
        "BOOK_RESOURCE_LIMIT_EXCEEDED",
        "INTERNAL_ERROR",
    ];

    SAFE_PREFIXES
        .into_iter()
        .find(|prefix| error.starts_with(&format!("{prefix}:")))
        .map(|prefix| format!("{prefix}: source is unavailable"))
        .unwrap_or_else(|| "BOOK_SOURCE_UNAVAILABLE: source is unavailable".to_string())
}

fn allowed_cors_origin(request: &tauri::http::Request<Vec<u8>>) -> Option<String> {
    request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .filter(|origin| {
            matches!(
                *origin,
                "http://localhost:1420"
                    | "http://127.0.0.1:1420"
                    | "http://tauri.localhost"
                    | "tauri://localhost"
                    | "http://epub.localhost"
                    | "epub://localhost"
                    | "null"
            )
        })
        .map(str::to_owned)
}

fn protocol_response(
    status: StatusCode,
    content_type: &str,
    body: Vec<u8>,
    cors_origin: Option<&str>,
) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, body.len().to_string())
        .header(header::CONTENT_SECURITY_POLICY, RESOURCE_CSP)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCEPT_RANGES, "bytes");
    if let Some(origin) = cors_origin {
        builder = builder
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, EXPOSED_HEADERS);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(origin: &str) -> tauri::http::Request<Vec<u8>> {
        tauri::http::Request::builder()
            .uri("http://epub.localhost/book/test/item/chapter.xhtml")
            .header(header::ORIGIN, origin)
            .body(Vec::new())
            .unwrap()
    }

    #[test]
    fn source_errors_are_sanitized_to_stable_prefix() {
        assert_eq!(
            sanitize_source_error("BOOK_SOURCE_UNAVAILABLE: content://secret/details"),
            "BOOK_SOURCE_UNAVAILABLE: source is unavailable"
        );
        assert_eq!(
            sanitize_source_error("provider failure: content://secret/details"),
            "BOOK_SOURCE_UNAVAILABLE: source is unavailable"
        );
        assert_eq!(
            sanitize_source_error("raw failure without prefix"),
            "BOOK_SOURCE_UNAVAILABLE: source is unavailable"
        );
    }

    #[test]
    fn resource_errors_map_to_stable_status_codes() {
        assert_eq!(
            map_resource_error("BOOK_RESOURCE_NOT_FOUND: x".into()).0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            map_resource_error("BOOK_RESOURCE_LIMIT_EXCEEDED: x".into()).0,
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert_eq!(
            map_resource_error("FORMAT_NOT_SUPPORTED: x".into()).0,
            StatusCode::NOT_IMPLEMENTED
        );
        assert_eq!(
            map_resource_error("BOOK_SOURCE_UNAVAILABLE: x".into()).0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            map_resource_error("BOOK_PARSE_FAILED: x".into()).0,
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            map_resource_error("VALIDATION_ERROR: x".into()).0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            map_resource_error("unexpected".into()).0,
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn cors_is_restricted_to_application_origins() {
        assert_eq!(
            allowed_cors_origin(&request("tauri://localhost")).as_deref(),
            Some("tauri://localhost")
        );
        assert_eq!(allowed_cors_origin(&request("https://example.com")), None);
    }

    #[test]
    fn entry_path_rejects_traversal_and_backslashes() {
        assert!(crate::services::normalize_entry_path("../secret").is_err());
        assert!(crate::services::normalize_entry_path("item\\secret").is_err());
        assert_eq!(
            crate::services::normalize_entry_path("item/./chapter.xhtml").unwrap(),
            "item/chapter.xhtml"
        );
    }

    #[test]
    fn uri_path_decodes_percent_encoded_entries() {
        assert_eq!(
            decode_uri_path("item/chapter.xhtml").unwrap(),
            "item/chapter.xhtml"
        );
        assert_eq!(
            decode_uri_path("item/cover%20v2.png").unwrap(),
            "item/cover v2.png"
        );
        assert_eq!(
            decode_uri_path("item/%E5%9B%BE%E7%89%87/%E5%B0%81%E9%9D%A2.png").unwrap(),
            "item/图片/封面.png"
        );
        assert_eq!(
            decode_uri_path("item/%E5%9B%BE%E7%89%87/cover.png").unwrap(),
            "item/图片/cover.png"
        );
    }

    #[test]
    fn uri_path_rejects_invalid_percent_encoding() {
        assert!(decode_uri_path("item/100%.png").is_err());
        assert!(decode_uri_path("item/%zz.png").is_err());
        assert!(decode_uri_path("item/%E5").is_err());
        assert!(decode_uri_path("item/%FF").is_err());
    }

    #[test]
    fn percent_encoded_traversal_is_decoded_then_rejected() {
        let decoded = decode_uri_path("%2E%2E/secret").unwrap();
        assert_eq!(decoded, "../secret");
        assert!(crate::services::normalize_entry_path(&decoded).is_err());
        let decoded = decode_uri_path("item/..%2Fsecret").unwrap();
        assert!(crate::services::normalize_entry_path(&decoded).is_err());
    }

    fn body_of(response: &Response<Vec<u8>>) -> &[u8] {
        response.body()
    }

    #[test]
    fn range_serves_partial_content_with_correct_headers() {
        let body = b"0123456789".to_vec();
        let response = serve_range(body, "text/plain", "bytes=2-5", None);
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(body_of(&response), b"2345");
        assert_eq!(
            response.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 2-5/10"
        );
        assert_eq!(
            response.headers().get(header::ACCEPT_RANGES).unwrap(),
            "bytes"
        );
    }

    #[test]
    fn range_open_ended_serves_until_end() {
        let response = serve_range(b"0123456789".to_vec(), "text/plain", "bytes=7-", None);
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(body_of(&response), b"789");
        assert_eq!(
            response.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 7-9/10"
        );
    }

    #[test]
    fn range_suffix_serves_last_n_bytes() {
        let response = serve_range(b"0123456789".to_vec(), "text/plain", "bytes=-4", None);
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(body_of(&response), b"6789");
        assert_eq!(
            response.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 6-9/10"
        );
    }

    #[test]
    fn range_out_of_bounds_is_416() {
        let response = serve_range(b"0123456789".to_vec(), "text/plain", "bytes=20-", None);
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            response.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes */10"
        );
        assert!(body_of(&response).is_empty());
    }

    #[test]
    fn range_zero_suffix_is_416() {
        let response = serve_range(b"0123456789".to_vec(), "text/plain", "bytes=-0", None);
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    }

    #[test]
    fn malformed_and_multi_ranges_fall_back_to_full_body() {
        for raw in ["items=0-1", "bytes=3-2,5-6", "bytes=-", "bytes="] {
            let response = serve_range(b"0123456789".to_vec(), "text/plain", raw, None);
            assert_eq!(response.status(), StatusCode::OK, "raw={raw}");
            assert_eq!(body_of(&response), b"0123456789");
        }
    }

    #[test]
    fn end_beyond_length_is_clamped() {
        let response = serve_range(b"0123456789".to_vec(), "text/plain", "bytes=5-999", None);
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(body_of(&response), b"56789");
        assert_eq!(
            response.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 5-9/10"
        );
    }

    #[test]
    fn empty_body_range_is_416() {
        let response = serve_range(Vec::new(), "text/plain", "bytes=0-", None);
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    }

    #[test]
    fn protocol_and_range_responses_include_strict_csp_and_exposed_cors_headers() {
        let full = protocol_response(
            StatusCode::OK,
            "application/octet-stream",
            b"hello".to_vec(),
            Some("http://tauri.localhost"),
        );
        assert_eq!(
            full.headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some(RESOURCE_CSP)
        );
        assert_eq!(
            full.headers()
                .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
                .and_then(|v| v.to_str().ok()),
            Some(EXPOSED_HEADERS)
        );

        let partial = serve_range(
            b"0123456789".to_vec(),
            "application/octet-stream",
            "bytes=0-3",
            Some("http://tauri.localhost"),
        );
        assert_eq!(
            partial
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some(RESOURCE_CSP)
        );

        let preflight = preflight_response("http://tauri.localhost");
        assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            preflight
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
                .and_then(|v| v.to_str().ok()),
            Some("Range")
        );
    }
}
