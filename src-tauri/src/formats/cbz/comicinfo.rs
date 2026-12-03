//! ComicInfo.xml（ComicRack / Mihon 本地库常用的漫画元数据）。
//!
//! 一份文件描述「这一本」或「这一话」：系列名、话数、作者、标签、阅读方向。
//! 字段缺失时调用方改用文件夹名或文件名，不把空 XML 当成失败。

use quick_xml::events::Event;
use quick_xml::Reader;

/// 阅读方向。只有元数据明确说了才返回；没写就留给用户设置。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComicReadingDirection {
    Ltr,
    Rtl,
}

impl ComicReadingDirection {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ltr => "ltr",
            Self::Rtl => "rtl",
        }
    }
}

/// 从 ComicInfo.xml 里取出的、导入和排序会用到的字段。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ComicInfo {
    pub title: Option<String>,
    pub series: Option<String>,
    pub number: Option<String>,
    pub volume: Option<String>,
    pub writers: Vec<String>,
    pub artists: Vec<String>,
    pub genres: Vec<String>,
    pub tags: Vec<String>,
    pub language: Option<String>,
    pub reading_direction: Option<ComicReadingDirection>,
}

impl ComicInfo {
    pub fn is_blank(&self) -> bool {
        self.title.is_none()
            && self.series.is_none()
            && self.number.is_none()
            && self.volume.is_none()
            && self.writers.is_empty()
            && self.artists.is_empty()
            && self.genres.is_empty()
            && self.tags.is_empty()
            && self.language.is_none()
            && self.reading_direction.is_none()
    }

    /// 书架上的作者：先写手，再画师，同名只保留一次。
    pub fn authors(&self) -> Vec<String> {
        let mut out = Vec::new();
        for name in self.writers.iter().chain(self.artists.iter()) {
            push_unique(&mut out, name, 12);
        }
        out
    }

    /// 题材和标签合并成书架标签。
    pub fn shelf_tags(&self) -> Vec<String> {
        let mut out = Vec::new();
        for name in self.genres.iter().chain(self.tags.iter()) {
            push_unique(&mut out, name, 32);
        }
        out
    }

    pub fn number_value(&self) -> Option<f64> {
        parse_loose_number(self.number.as_deref()?)
    }
}

/// 解析 ComicInfo。XML 损坏时返回空信息，让图片仍然能读。
pub fn parse_comicinfo(xml: &str) -> ComicInfo {
    let xml = xml.trim_start_matches('\u{feff}');
    let mut reader = Reader::from_str(xml);
    reader.trim_text(true);
    let mut info = ComicInfo::default();
    let mut buf = Vec::new();
    let mut current: Option<String> = None;
    let mut text = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(event)) => {
                let name = local_name(event.local_name().as_ref());
                if is_text_field(&name) {
                    current = Some(name);
                    text.clear();
                } else {
                    current = None;
                }
            }
            Ok(Event::Text(event)) => {
                if current.is_some() {
                    if let Ok(piece) = event.unescape() {
                        text.push_str(&piece);
                    }
                }
            }
            Ok(Event::CData(event)) => {
                if current.is_some() {
                    text.push_str(&String::from_utf8_lossy(event.as_ref()));
                }
            }
            Ok(Event::End(event)) => {
                let name = local_name(event.local_name().as_ref());
                if current.as_deref() == Some(name.as_str()) {
                    apply_field(&mut info, &name, &text);
                    current = None;
                    text.clear();
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    info
}

fn local_name(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).to_ascii_lowercase()
}

fn is_text_field(name: &str) -> bool {
    matches!(
        name,
        "title"
            | "series"
            | "number"
            | "volume"
            | "writer"
            | "penciller"
            | "inker"
            | "colorist"
            | "letterer"
            | "coverartist"
            | "translator"
            | "artist"
            | "author"
            | "genre"
            | "tags"
            | "languageiso"
            | "manga"
    )
}

fn apply_field(info: &mut ComicInfo, name: &str, raw: &str) {
    let value = clean_text(raw);
    if value.is_empty() && name != "manga" {
        return;
    }
    match name {
        "title" => info.title = Some(value),
        "series" => info.series = Some(value),
        "number" => info.number = Some(value),
        "volume" => info.volume = Some(limit_chars(&value, 200)),
        "writer" | "author" => info.writers.extend(split_names(&value)),
        "penciller" | "inker" | "colorist" | "letterer" | "coverartist" | "translator"
        | "artist" => info.artists.extend(split_names(&value)),
        "genre" => info.genres.extend(split_names(&value)),
        "tags" => info.tags.extend(split_names(&value)),
        "languageiso" => info.language = Some(value),
        "manga" => info.reading_direction = manga_direction(&value),
        _ => {}
    }
}

fn clean_text(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    limit_chars(collapsed.trim(), 300)
}

fn limit_chars(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

fn split_names(value: &str) -> Vec<String> {
    value
        .split([',', ';', '|', '、'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| limit_chars(part, 200))
        .collect()
}

/// Mihon / ComicRack：`Yes` 和 `YesAndRightToLeft` 都按从右向左。
/// `No` 明确从左向右。`Unknown` 或空着则不猜。
fn manga_direction(value: &str) -> Option<ComicReadingDirection> {
    match value
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect::<String>()
        .to_ascii_lowercase()
        .as_str()
    {
        "yes" | "yesandrighttoleft" | "righttoleft" | "rtl" => Some(ComicReadingDirection::Rtl),
        "no" | "lefttoright" | "ltr" => Some(ComicReadingDirection::Ltr),
        _ => None,
    }
}

fn parse_loose_number(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    let number: f64 = trimmed.parse().ok()?;
    if number.is_finite() {
        Some(number)
    } else {
        None
    }
}

fn push_unique(out: &mut Vec<String>, name: &str, max: usize) {
    if out.len() >= max {
        return;
    }
    let cleaned = name.trim();
    if cleaned.is_empty() {
        return;
    }
    if out
        .iter()
        .any(|existing| existing.eq_ignore_ascii_case(cleaned))
    {
        return;
    }
    out.push(limit_chars(cleaned, 200));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_series_people_tags_and_right_to_left() {
        let xml = r#"<?xml version="1.0"?>
            <ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
              <Title>浪漫黎明</Title>
              <Series>海贼王</Series>
              <Number>1.5</Number>
              <Volume>1</Volume>
              <Writer>尾田, 助手</Writer>
              <Penciller>尾田荣一郎</Penciller>
              <Genre>Action, Adventure</Genre>
              <Tags>pirates</Tags>
              <LanguageISO>ja</LanguageISO>
              <Manga>YesAndRightToLeft</Manga>
            </ComicInfo>"#;
        let info = parse_comicinfo(xml);
        assert_eq!(info.series.as_deref(), Some("海贼王"));
        assert_eq!(info.title.as_deref(), Some("浪漫黎明"));
        assert_eq!(info.number.as_deref(), Some("1.5"));
        assert_eq!(info.number_value(), Some(1.5));
        assert_eq!(info.volume.as_deref(), Some("1"));
        assert_eq!(
            info.authors(),
            vec![
                "尾田".to_string(),
                "助手".to_string(),
                "尾田荣一郎".to_string()
            ]
        );
        assert_eq!(
            info.shelf_tags(),
            vec![
                "Action".to_string(),
                "Adventure".to_string(),
                "pirates".to_string()
            ]
        );
        assert_eq!(info.language.as_deref(), Some("ja"));
        assert_eq!(info.reading_direction, Some(ComicReadingDirection::Rtl));
    }

    #[test]
    fn manga_yes_is_rtl_and_no_is_ltr_and_unknown_is_unset() {
        assert_eq!(
            parse_comicinfo("<ComicInfo><Manga>Yes</Manga></ComicInfo>").reading_direction,
            Some(ComicReadingDirection::Rtl)
        );
        assert_eq!(
            parse_comicinfo("<ComicInfo><Manga>No</Manga></ComicInfo>").reading_direction,
            Some(ComicReadingDirection::Ltr)
        );
        assert_eq!(
            parse_comicinfo("<ComicInfo><Manga>Unknown</Manga></ComicInfo>").reading_direction,
            None
        );
    }

    #[test]
    fn broken_xml_does_not_panic_and_yields_no_metadata() {
        let info = parse_comicinfo("<ComicInfo><Series>");
        assert!(info.is_blank());
    }
}
