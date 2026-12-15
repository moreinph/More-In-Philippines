//! Writes bookings into a CalDAV calendar: Fastmail, iCloud, Nextcloud, Zimbra and most hosted
//! calendars (D4: the first write target).
//!
//! The event's iCalendar UID is its [`OriginMarker`], and the resource is `{uid}.ics` in the
//! collection, so an event is found again without keeping a lookup table of ids. Credentials are
//! a username and an app password; they never appear in `Debug` or in an error (NFR-1).
//!
//! The collection address goes through the same checks as a read source (https, a public name,
//! no credentials in the URL), and every address the server hands back is refused unless it is
//! inside that collection, so a hostile server cannot steer a write elsewhere.

use std::str::FromStr;
use std::sync::OnceLock;

use chrono::{DateTime, Utc};
use icalendar::{Calendar, CalendarComponent, Class, Component, Event, EventLike};
use quick_xml::Reader;
use quick_xml::escape::resolve_predefined_entity;
use quick_xml::events::Event as Xml;
use reqwest::header::{CONTENT_TYPE, ETAG, HeaderName, HeaderValue};
use reqwest::{Client, Method, Response, StatusCode, Url};

use crate::error::{Error, Result};
use crate::limits::Limits;
use crate::origin::OriginMarker;
use crate::public::{check_url, public_client};
use crate::source::ics::event_window;
use crate::write::{OutboundEvent, RemoteRef, TargetEvent, UpdateOutcome, WriteTarget};

const IF_MATCH: HeaderName = HeaderName::from_static("if-match");
const IF_NONE_MATCH: HeaderName = HeaderName::from_static("if-none-match");
const DEPTH: HeaderName = HeaderName::from_static("depth");

struct Secret(String);

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

/// One CalDAV calendar collection a lawyer authorised.
#[derive(Debug)]
pub struct CaldavTarget {
    collection: Url,
    username: String,
    password: Secret,
    client: Client,
    limits: Limits,
}

impl CaldavTarget {
    /// `collection` is the calendar's own address (not the server root). Refused with
    /// [`Error::UnsafeUrl`] unless it is `https://<public name>/…`.
    pub fn new(collection: &str, username: &str, password: &str) -> Result<Self> {
        static CLIENT: OnceLock<Client> = OnceLock::new();
        let url = check_url(collection)?;
        Ok(Self::build(
            url,
            username,
            password,
            CLIENT.get_or_init(public_client).clone(),
        ))
    }

    fn build(mut collection: Url, username: &str, password: &str, client: Client) -> Self {
        collection.set_query(None);
        collection.set_fragment(None);
        if !collection.path().ends_with('/') {
            let path = format!("{}/", collection.path());
            collection.set_path(&path);
        }
        Self {
            collection,
            username: username.to_owned(),
            password: Secret(password.to_owned()),
            client,
            limits: Limits::default(),
        }
    }

    /// The only part of the address that is safe to show back.
    pub fn host(&self) -> Option<&str> {
        self.collection.host_str()
    }

    fn resolve(&self, href: &str) -> Result<Url> {
        let url = self.collection.join(href).map_err(|_| Error::UnsafeUrl)?;
        let c = &self.collection;
        let inside = url.scheme() == c.scheme()
            && url.host_str() == c.host_str()
            && url.port_or_known_default() == c.port_or_known_default()
            && url.path().starts_with(c.path());
        if inside {
            Ok(url)
        } else {
            Err(Error::UnsafeUrl)
        }
    }

    async fn send(
        &self,
        method: Method,
        url: Url,
        headers: Vec<(HeaderName, String)>,
        body: Option<String>,
    ) -> Result<Response> {
        let mut req = self
            .client
            .request(method, url)
            .basic_auth(&self.username, Some(&self.password.0));
        for (name, value) in headers {
            let value =
                HeaderValue::from_str(&value).map_err(|_| Error::Target { status: None })?;
            req = req.header(name, value);
        }
        if let Some(body) = body {
            req = req.body(body);
        }
        req.send().await.map_err(|_| Error::Target { status: None })
    }
}

fn failed(status: StatusCode) -> Error {
    Error::Target {
        status: Some(status.as_u16()),
    }
}

fn etag_of(resp: &Response) -> Option<String> {
    resp.headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
}

fn ics_headers(precondition: Option<(HeaderName, String)>) -> Vec<(HeaderName, String)> {
    let mut h = vec![(CONTENT_TYPE, "text/calendar; charset=utf-8".to_owned())];
    h.extend(precondition);
    h
}

fn is_gone(status: StatusCode) -> bool {
    matches!(status, StatusCode::NOT_FOUND | StatusCode::GONE)
}

impl WriteTarget for CaldavTarget {
    async fn create(&self, ev: &OutboundEvent) -> Result<RemoteRef> {
        let url = self
            .collection
            .join(&format!("{}.ics", ev.marker.to_uid()))
            .map_err(|_| Error::UnsafeUrl)?;
        // `If-None-Match: *` makes a second create of the same booking fail with 412 instead of
        // overwriting: the next run then adopts the event it finds.
        let resp = self
            .send(
                Method::PUT,
                url.clone(),
                ics_headers(Some((IF_NONE_MATCH, "*".into()))),
                Some(ics_body(ev, Utc::now())),
            )
            .await?;
        if !resp.status().is_success() {
            return Err(failed(resp.status()));
        }
        Ok(RemoteRef {
            href: url.to_string(),
            etag: etag_of(&resp),
        })
    }

    async fn update(&self, at: &RemoteRef, ev: &OutboundEvent) -> Result<UpdateOutcome> {
        let url = self.resolve(&at.href)?;
        let precondition = at.etag.clone().map(|e| (IF_MATCH, e));
        let resp = self
            .send(
                Method::PUT,
                url.clone(),
                ics_headers(precondition),
                Some(ics_body(ev, Utc::now())),
            )
            .await?;
        match resp.status() {
            s if is_gone(s) => Ok(UpdateOutcome::Gone),
            s if s.is_success() => Ok(UpdateOutcome::Written(RemoteRef {
                href: url.to_string(),
                etag: etag_of(&resp),
            })),
            s => Err(failed(s)),
        }
    }

    async fn delete(&self, at: &RemoteRef) -> Result<()> {
        let url = self.resolve(&at.href)?;
        let headers = at
            .etag
            .clone()
            .map(|e| vec![(IF_MATCH, e)])
            .unwrap_or_default();
        let resp = self.send(Method::DELETE, url, headers, None).await?;
        match resp.status() {
            s if s.is_success() || is_gone(s) => Ok(()),
            s => Err(failed(s)),
        }
    }

    async fn list_ours(
        &self,
        instance_host: &str,
        since: DateTime<Utc>,
    ) -> Result<Vec<TargetEvent>> {
        let mut resp = self
            .send(
                Method::from_bytes(b"REPORT").expect("valid method"),
                self.collection.clone(),
                vec![
                    (DEPTH, "1".into()),
                    (CONTENT_TYPE, "application/xml; charset=utf-8".into()),
                ],
                Some(report_body(since)),
            )
            .await?;
        if resp.status() != StatusCode::MULTI_STATUS {
            return Err(failed(resp.status()));
        }
        let mut body = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|_| Error::Target { status: None })?
        {
            self.limits.check_bytes(body.len() + chunk.len())?;
            body.extend_from_slice(&chunk);
        }

        let mut out = Vec::new();
        for item in parse_multistatus(&body)? {
            // A server-supplied address outside the collection is skipped, never written to.
            let Ok(href) = self.resolve(&item.href) else {
                continue;
            };
            for parsed in parse_ours(&item.data, instance_host, since) {
                out.push(TargetEvent {
                    remote: RemoteRef {
                        href: href.to_string(),
                        etag: item.etag.clone(),
                    },
                    marker: parsed.marker,
                    start: parsed.start,
                    end: parsed.end,
                    title: parsed.title,
                    link: parsed.link,
                });
            }
            self.limits.check_events(out.len())?;
        }
        Ok(out)
    }
}

fn report_body(since: DateTime<Utc>) -> String {
    format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">
    <c:time-range start="{}"/>
  </c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>"#,
        since.format("%Y%m%dT%H%M%SZ")
    )
}

fn ics_body(ev: &OutboundEvent, now: DateTime<Utc>) -> String {
    let mut event = Event::new();
    event
        .uid(&ev.marker.to_uid())
        .timestamp(now)
        .starts(ev.start)
        .ends(ev.end)
        .summary(&ev.title)
        .add_property("TRANSP", "OPAQUE")
        .class(Class::Private);
    if let Some(link) = &ev.link {
        event.url(link);
    }
    Calendar::new().push(event.done()).done().to_string()
}

struct ParsedEvent {
    marker: OriginMarker,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    title: String,
    link: Option<String>,
}

/// The events in one calendar object that this instance wrote and that end at or after `since`.
/// Times are read in whatever form the firm's calendar saved them in after an edit.
fn parse_ours(data: &str, host: &str, since: DateTime<Utc>) -> Vec<ParsedEvent> {
    let Ok(calendar) = Calendar::from_str(data) else {
        return Vec::new();
    };
    calendar
        .components
        .iter()
        .filter_map(|c| match c {
            CalendarComponent::Event(e) => Some(e),
            _ => None,
        })
        .filter_map(|e| {
            let marker = OriginMarker::parse(e.get_uid()?)?;
            if !marker.is_from(host) {
                return None;
            }
            let (start, end) = event_window(e).ok()?;
            (end >= since).then(|| ParsedEvent {
                marker,
                start,
                end,
                title: e.get_summary().unwrap_or_default().to_owned(),
                link: e.get_url().map(str::to_owned),
            })
        })
        .collect()
}

#[derive(Default)]
struct Item {
    href: String,
    etag: Option<String>,
    data: String,
}

enum Field {
    Href,
    Etag,
    Data,
}

fn xml_error() -> Error {
    Error::Parse {
        format: "xml",
        reason: "malformed multistatus",
    }
}

/// Reads the `<response>` entries of a 207 body. Entities and CDATA are both handled because
/// servers differ in which they use for the calendar data. Nothing is fetched or expanded from
/// a DTD.
fn parse_multistatus(body: &[u8]) -> Result<Vec<Item>> {
    let mut reader = Reader::from_reader(body);
    let mut buf = Vec::new();
    let mut items = Vec::new();
    let mut current: Option<Item> = None;
    let mut field: Option<Field> = None;
    let mut text = String::new();

    loop {
        match reader.read_event_into(&mut buf).map_err(|_| xml_error())? {
            Xml::Start(e) => {
                let next = match e.local_name().as_ref() {
                    b"response" => {
                        current = Some(Item::default());
                        None
                    }
                    b"href" => Some(Field::Href),
                    b"getetag" => Some(Field::Etag),
                    b"calendar-data" => Some(Field::Data),
                    _ => None,
                };
                if next.is_some() && current.is_some() {
                    field = next;
                    text.clear();
                }
            }
            Xml::Text(t) if field.is_some() => {
                text.push_str(&t.decode().map_err(|_| xml_error())?);
            }
            Xml::CData(t) if field.is_some() => {
                text.push_str(&t.decode().map_err(|_| xml_error())?);
            }
            Xml::GeneralRef(r) if field.is_some() => {
                if let Some(c) = r.resolve_char_ref().map_err(|_| xml_error())? {
                    text.push(c);
                } else if let Some(s) = r
                    .decode()
                    .ok()
                    .and_then(|name| resolve_predefined_entity(&name))
                {
                    text.push_str(s);
                }
            }
            Xml::End(e) => match e.local_name().as_ref() {
                b"href" | b"getetag" | b"calendar-data" => {
                    if let (Some(f), Some(item)) = (field.take(), current.as_mut()) {
                        let value = std::mem::take(&mut text);
                        match f {
                            Field::Href if item.href.is_empty() => {
                                item.href = value.trim().to_owned();
                            }
                            Field::Href => {}
                            Field::Etag => item.etag = Some(value.trim().to_owned()),
                            Field::Data => item.data = value,
                        }
                    }
                }
                b"response" => {
                    if let Some(item) = current.take()
                        && !item.href.is_empty()
                    {
                        items.push(item);
                    }
                }
                _ => {}
            },
            Xml::Eof => break,
            _ => {}
        }
        buf.clear();
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mapping::DetailLevel;
    use crate::write::{Booking, BookingStatus, render};
    use chrono::TimeZone;
    use wiremock::matchers::{header, header_exists, method, path_regex};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    const HOST: &str = "morein.ph";

    fn at(hour: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 20, hour, 0, 0).unwrap()
    }

    fn event(title_detail: Option<&str>) -> OutboundEvent {
        let level = if title_detail.is_some() {
            DetailLevel::Full
        } else {
            DetailLevel::BusyOnly
        };
        render(
            &Booking {
                id: "42".into(),
                start: at(9),
                end: at(10),
                status: BookingStatus::Active,
                detail: title_detail.map(|t| crate::event::Detail {
                    title: Some(t.into()),
                    link: Some("https://meet.example/abc".into()),
                }),
            },
            HOST,
            level,
        )
        .unwrap()
    }

    fn target(server: &MockServer) -> CaldavTarget {
        CaldavTarget::build(
            Url::parse(&format!("{}/dav/cal", server.uri())).unwrap(),
            "lawyer",
            "app-password",
            Client::new(),
        )
    }

    fn multistatus(responses: &[(&str, &str, &str)]) -> String {
        let body: String = responses
            .iter()
            .map(|(href, etag, data)| {
                format!(
                    "<d:response><d:href>{href}</d:href><d:propstat><d:prop>\
                     <d:getetag>{etag}</d:getetag><c:calendar-data>{data}</c:calendar-data>\
                     </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                )
            })
            .collect();
        format!(
            r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">{body}</d:multistatus>"#
        )
    }

    fn vevent(uid: &str, dtstart: &str, dtend: &str, summary: &str) -> String {
        format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//x//EN\r\nBEGIN:VEVENT\r\nUID:{uid}\r\n\
             DTSTART{dtstart}\r\nDTEND{dtend}\r\nSUMMARY:{summary}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        )
    }

    #[tokio::test]
    async fn create_puts_ics_with_marker_uid_and_if_none_match() {
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .and(path_regex(r"^/dav/cal/42\.morein\.ph@moreinlaw\.ics$"))
            .and(header("if-none-match", "*"))
            .and(header_exists("authorization"))
            .respond_with(ResponseTemplate::new(201).insert_header("ETag", "\"e1\""))
            .expect(1)
            .mount(&server)
            .await;

        let at = target(&server).create(&event(None)).await.unwrap();
        assert_eq!(at.etag.as_deref(), Some("\"e1\""));
        assert!(at.href.ends_with("/dav/cal/42.morein.ph@moreinlaw.ics"));

        let sent = server.received_requests().await.unwrap();
        let body = String::from_utf8(sent[0].body.clone()).unwrap();
        assert!(body.contains("UID:42.morein.ph@moreinlaw"), "{body}");
        assert!(body.contains("SUMMARY:Busy — MoreInLaw"), "{body}");
        assert!(body.contains("DTSTART:20261220T090000Z"), "{body}");
        assert!(body.contains("TRANSP:OPAQUE") && body.contains("CLASS:PRIVATE"));
        assert!(!body.contains("URL:"));
    }

    #[tokio::test]
    async fn update_and_delete_send_if_match() {
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .and(header("if-match", "\"e1\""))
            .respond_with(ResponseTemplate::new(204).insert_header("ETag", "\"e2\""))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("DELETE"))
            .and(header("if-match", "\"e2\""))
            .respond_with(ResponseTemplate::new(204))
            .expect(1)
            .mount(&server)
            .await;

        let t = target(&server);
        let at = RemoteRef {
            href: format!("{}/dav/cal/42.morein.ph@moreinlaw.ics", server.uri()),
            etag: Some("\"e1\"".into()),
        };
        let UpdateOutcome::Written(next) = t.update(&at, &event(None)).await.unwrap() else {
            panic!("expected a write");
        };
        assert_eq!(next.etag.as_deref(), Some("\"e2\""));
        t.delete(&next).await.unwrap();
    }

    #[tokio::test]
    async fn a_missing_event_is_gone_on_update_and_fine_on_delete() {
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        Mock::given(method("DELETE"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        let t = target(&server);
        let at = RemoteRef {
            href: "42.morein.ph@moreinlaw.ics".into(),
            etag: None,
        };
        assert_eq!(
            t.update(&at, &event(None)).await.unwrap(),
            UpdateOutcome::Gone
        );
        t.delete(&at).await.unwrap();
    }

    #[tokio::test]
    async fn a_changed_etag_is_a_412_not_an_overwrite() {
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .respond_with(ResponseTemplate::new(412))
            .mount(&server)
            .await;
        let at = RemoteRef {
            href: "42.morein.ph@moreinlaw.ics".into(),
            etag: Some("\"old\"".into()),
        };
        let err = target(&server).update(&at, &event(None)).await.unwrap_err();
        assert_eq!(err, Error::Target { status: Some(412) });
    }

    #[tokio::test]
    async fn list_ours_keeps_only_this_hosts_events() {
        let server = MockServer::start().await;
        let ours = vevent(
            "42.morein.ph@moreinlaw",
            ":20261220T090000Z",
            ":20261220T100000Z",
            "Busy — MoreInLaw",
        );
        let theirs = vevent(
            "7.morein.firm.example@moreinlaw",
            ":20261220T090000Z",
            ":20261220T100000Z",
            "Busy",
        );
        let foreign = vevent(
            "abc@google.com",
            ":20261220T090000Z",
            ":20261220T100000Z",
            "Lunch",
        );
        let old = vevent(
            "3.morein.ph@moreinlaw",
            ":20200101T090000Z",
            ":20200101T100000Z",
            "Busy",
        );
        // One response uses CDATA and one escaped text, as different servers do.
        let escaped = ours.replace('\r', "&#13;").replace('<', "&lt;");
        let body = multistatus(&[
            ("/dav/cal/42.ics", "\"e1\"", &format!("<![CDATA[{ours}]]>")),
            ("/dav/cal/7.ics", "\"e2\"", &format!("<![CDATA[{theirs}]]>")),
            (
                "/dav/cal/g.ics",
                "\"e3\"",
                &format!("<![CDATA[{foreign}]]>"),
            ),
            ("/dav/cal/3.ics", "\"e4\"", &format!("<![CDATA[{old}]]>")),
            ("/dav/cal/42b.ics", "\"e5\"", &escaped),
            (
                "https://evil.example/x.ics",
                "\"e6\"",
                &format!("<![CDATA[{ours}]]>"),
            ),
        ]);
        Mock::given(method("REPORT"))
            .and(header("depth", "1"))
            .respond_with(ResponseTemplate::new(207).set_body_string(body))
            .mount(&server)
            .await;

        let listed = target(&server).list_ours(HOST, at(0)).await.unwrap();
        let hrefs: Vec<&str> = listed
            .iter()
            .map(|e| e.remote.href.rsplit('/').next().unwrap())
            .collect();
        assert_eq!(hrefs, vec!["42.ics", "42b.ics"]);
        assert_eq!(listed[0].remote.etag.as_deref(), Some("\"e1\""));
        assert_eq!((listed[0].start, listed[0].end), (at(9), at(10)));
        assert_eq!(listed[0].title, "Busy — MoreInLaw");
    }

    #[tokio::test]
    async fn http_401_is_credential_rejected() {
        let server = MockServer::start().await;
        Mock::given(method("REPORT"))
            .respond_with(ResponseTemplate::new(401))
            .mount(&server)
            .await;
        let err = target(&server).list_ours(HOST, at(0)).await.unwrap_err();
        assert!(err.is_credential_rejected());
    }

    #[tokio::test]
    async fn an_href_off_the_collection_is_refused() {
        let server = MockServer::start().await;
        let t = target(&server);
        for href in [
            "https://evil.example/dav/cal/x.ics",
            "/dav/other/x.ics",
            "../other/x.ics",
        ] {
            let at = RemoteRef {
                href: href.into(),
                etag: None,
            };
            assert_eq!(
                t.update(&at, &event(None)).await.unwrap_err(),
                Error::UnsafeUrl,
                "{href}"
            );
            assert_eq!(t.delete(&at).await.unwrap_err(), Error::UnsafeUrl, "{href}");
        }
        assert!(server.received_requests().await.unwrap().is_empty());
    }

    #[test]
    fn a_non_https_or_private_collection_is_refused() {
        for url in [
            "http://cal.example.com/dav/",
            "https://127.0.0.1/dav/",
            "https://user:pw@cal.example.com/dav/",
            "https://localhost/dav/",
        ] {
            assert_eq!(
                CaldavTarget::new(url, "u", "p").unwrap_err(),
                Error::UnsafeUrl,
                "{url}"
            );
        }
        assert!(CaldavTarget::new("https://cal.example.com/dav/cal", "u", "p").is_ok());
    }

    #[test]
    fn debug_hides_the_password() {
        let t = CaldavTarget::new(
            "https://cal.example.com/dav/secret-path",
            "lawyer",
            "hunter2",
        )
        .unwrap();
        assert!(!format!("{t:?}").contains("hunter2"));
        assert_eq!(t.host(), Some("cal.example.com"));
    }

    #[test]
    fn text_with_commas_and_semicolons_survives_a_round_trip() {
        let ev = event(Some("Dela Cruz, Juan; will\\trust"));
        let body = ics_body(&ev, at(0));
        let back = parse_ours(&body, HOST, at(0));
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].title, "Dela Cruz, Juan; will\\trust");
        assert_eq!(back[0].link.as_deref(), Some("https://meet.example/abc"));
    }

    #[test]
    fn an_event_the_firm_resaved_in_local_time_is_read_correctly() {
        let data = vevent(
            "42.morein.ph@moreinlaw",
            ";TZID=Asia/Manila:20261220T170000",
            ";TZID=Asia/Manila:20261220T180000",
            "Moved",
        );
        let got = parse_ours(&data, HOST, at(0));
        assert_eq!((got[0].start, got[0].end), (at(9), at(10)));
    }
}
