//! Writes MoreInLaw's own bookings into a calendar the lawyer authorised (two-way, FR-30…FR-38).
//!
//! Only built with the `sync` feature, so a default build has no code that can change anything
//! outside MoreInLaw (G2). A booking becomes an event whose UID is its [`OriginMarker`]; that is
//! how the importer skips it (FR-17) and how the writer finds its own events again (FR-35). The
//! [`reconcile`] module decides what to create, update or delete, and never touches an event this
//! instance did not write (FR-34, FR-36).
//!
//! Like the read side, no database code lives here: the caller supplies [`WriteStore`].

pub mod caldav;
pub mod reconcile;

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};

use crate::error::{Error, Result};
use crate::event::Detail;
use crate::mapping::DetailLevel;
use crate::origin::OriginMarker;

/// Title written when the firm has not opted in to detail (FR-37).
pub const BUSY_TITLE: &str = "Busy — MoreInLaw";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BookingStatus {
    Active,
    Cancelled,
}

/// One MoreInLaw booking, as the caller's store reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Booking {
    /// The booking's id. Becomes the first half of the event's UID, so it must satisfy
    /// [`OriginMarker::new`].
    pub id: String,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    pub status: BookingStatus,
    /// Client-facing detail, used only when the firm opted in (FR-37).
    pub detail: Option<Detail>,
}

/// What goes into the firm's calendar for one booking.
#[derive(Clone, PartialEq, Eq)]
pub struct OutboundEvent {
    pub marker: OriginMarker,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    pub title: String,
    pub link: Option<String>,
}

impl std::fmt::Debug for OutboundEvent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OutboundEvent")
            .field("marker", &self.marker)
            .field("start", &self.start)
            .field("end", &self.end)
            .finish_non_exhaustive()
    }
}

/// The event for `booking`, or `None` when it cannot be written: an id that is not a valid
/// marker, or an empty window.
///
/// Busy-only unless the firm opted in: the target is the firm's own calendar, but a shared one
/// can be read by people who should not see a client's name.
pub fn render(booking: &Booking, instance_host: &str, level: DetailLevel) -> Option<OutboundEvent> {
    let marker = OriginMarker::new(&booking.id, instance_host)?;
    if booking.start >= booking.end {
        return None;
    }
    let detail = match level {
        DetailLevel::BusyOnly => None,
        DetailLevel::Full => booking.detail.as_ref(),
    };
    Some(OutboundEvent {
        marker,
        start: booking.start,
        end: booking.end,
        title: detail
            .and_then(|d| d.title.clone())
            .unwrap_or_else(|| BUSY_TITLE.to_owned()),
        link: detail.and_then(|d| d.link.clone()),
    })
}

/// Where an event lives at the target, and the version we last saw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteRef {
    pub href: String,
    pub etag: Option<String>,
}

/// An event read back from the target.
#[derive(Clone, PartialEq, Eq)]
pub struct TargetEvent {
    pub remote: RemoteRef,
    pub marker: OriginMarker,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    pub title: String,
    pub link: Option<String>,
}

impl std::fmt::Debug for TargetEvent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TargetEvent")
            .field("remote", &self.remote)
            .field("marker", &self.marker)
            .finish_non_exhaustive()
    }
}

impl TargetEvent {
    /// True when the event at the target already says what `ev` says. Compared to the second:
    /// iCalendar has no finer resolution.
    pub fn matches(&self, ev: &OutboundEvent) -> bool {
        self.start.timestamp() == ev.start.timestamp()
            && self.end.timestamp() == ev.end.timestamp()
            && self.title == ev.title
            && self.link == ev.link
    }
}

/// What was last written, kept as hashes so no title or link is stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fingerprint {
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    pub title_hash: u64,
    pub link_hash: u64,
}

impl Fingerprint {
    pub fn of(ev: &OutboundEvent) -> Self {
        Self {
            start: ev.start,
            end: ev.end,
            title_hash: fnv1a(ev.title.as_bytes()),
            link_hash: ev.link.as_deref().map_or(0, |l| fnv1a(l.as_bytes())),
        }
    }
}

/// FNV-1a, because the value is stored: `DefaultHasher` may change between Rust releases and
/// would make every stored fingerprint look stale.
fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The link between a booking and the event written for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mapping {
    pub booking_id: String,
    pub remote: RemoteRef,
    pub written: Fingerprint,
    /// The firm deleted the event. It is not re-created and the lawyer was alerted (FR-36).
    pub gone_at_target: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateOutcome {
    Written(RemoteRef),
    /// The event no longer exists at the target.
    Gone,
}

/// A calendar MoreInLaw writes into. Implementations only speak the protocol: the rules about
/// which events may be touched live in [`reconcile`].
pub trait WriteTarget: Send + Sync {
    fn create(&self, ev: &OutboundEvent) -> impl Future<Output = Result<RemoteRef>> + Send;

    fn update(
        &self,
        at: &RemoteRef,
        ev: &OutboundEvent,
    ) -> impl Future<Output = Result<UpdateOutcome>> + Send;

    /// A missing event is success.
    fn delete(&self, at: &RemoteRef) -> impl Future<Output = Result<()>> + Send;

    /// Events carrying a marker from `instance_host` that end at or after `since`. A lower bound
    /// keeps a listing from reading the calendar's whole history (NFR-4).
    fn list_ours(
        &self,
        instance_host: &str,
        since: DateTime<Utc>,
    ) -> impl Future<Output = Result<Vec<TargetEvent>>> + Send;
}

/// The storage the caller supplies for the write side.
pub trait WriteStore: Send + Sync {
    /// Bookings overlapping `window`, plus those whose id is in `also`. An id that is in `also`
    /// but not in the result no longer exists.
    fn bookings(
        &self,
        target_id: &str,
        window: (DateTime<Utc>, DateTime<Utc>),
        also: &[String],
    ) -> impl Future<Output = Result<Vec<Booking>>> + Send;

    fn load_mappings(&self, target_id: &str) -> impl Future<Output = Result<Vec<Mapping>>> + Send;

    fn save_mapping(
        &self,
        target_id: &str,
        mapping: &Mapping,
    ) -> impl Future<Output = Result<()>> + Send;

    fn remove_mapping(
        &self,
        target_id: &str,
        booking_id: &str,
    ) -> impl Future<Output = Result<()>> + Send;
}

fn poisoned<T>(_: T) -> Error {
    Error::Store("memory store lock poisoned".into())
}

#[derive(Debug, Default)]
struct StoreInner {
    bookings: Vec<Booking>,
    mappings: HashMap<(String, String), Mapping>,
}

/// A [`WriteStore`] in memory, for tests and dry runs.
#[derive(Debug, Default)]
pub struct MemoryWriteStore {
    inner: Mutex<StoreInner>,
}

impl MemoryWriteStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a booking, or replaces the one with the same id.
    pub fn set_booking(&self, booking: Booking) {
        let mut inner = self.inner.lock().expect("lock");
        inner.bookings.retain(|b| b.id != booking.id);
        inner.bookings.push(booking);
    }

    pub fn remove_booking(&self, id: &str) {
        self.inner
            .lock()
            .expect("lock")
            .bookings
            .retain(|b| b.id != id);
    }

    pub fn mapping(&self, target_id: &str, booking_id: &str) -> Option<Mapping> {
        self.inner
            .lock()
            .expect("lock")
            .mappings
            .get(&(target_id.to_owned(), booking_id.to_owned()))
            .cloned()
    }
}

impl WriteStore for MemoryWriteStore {
    async fn bookings(
        &self,
        _target_id: &str,
        window: (DateTime<Utc>, DateTime<Utc>),
        also: &[String],
    ) -> Result<Vec<Booking>> {
        let inner = self.inner.lock().map_err(poisoned)?;
        Ok(inner
            .bookings
            .iter()
            .filter(|b| (b.end >= window.0 && b.start < window.1) || also.contains(&b.id))
            .cloned()
            .collect())
    }

    async fn load_mappings(&self, target_id: &str) -> Result<Vec<Mapping>> {
        let inner = self.inner.lock().map_err(poisoned)?;
        Ok(inner
            .mappings
            .iter()
            .filter(|((t, _), _)| t == target_id)
            .map(|(_, m)| m.clone())
            .collect())
    }

    async fn save_mapping(&self, target_id: &str, mapping: &Mapping) -> Result<()> {
        self.inner.lock().map_err(poisoned)?.mappings.insert(
            (target_id.to_owned(), mapping.booking_id.clone()),
            mapping.clone(),
        );
        Ok(())
    }

    async fn remove_mapping(&self, target_id: &str, booking_id: &str) -> Result<()> {
        self.inner
            .lock()
            .map_err(poisoned)?
            .mappings
            .remove(&(target_id.to_owned(), booking_id.to_owned()));
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct Remote {
    href: String,
    uid: String,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    title: String,
    link: Option<String>,
    etag: u64,
}

#[derive(Debug, Default)]
struct Calendar {
    events: Vec<Remote>,
    next_etag: u64,
    writes: Vec<String>,
    reject: bool,
}

/// A [`WriteTarget`] in memory. Clones share one calendar, so several "instances" can write into
/// the same one, as two MoreInLaw instances do for a lawyer with two connections.
#[derive(Debug, Clone, Default)]
pub struct MemoryTarget {
    cal: Arc<Mutex<Calendar>>,
    leaky: bool,
}

impl MemoryTarget {
    pub fn new() -> Self {
        Self::default()
    }

    /// A handle onto the same calendar whose `list_ours` ignores the host it is asked for,
    /// to prove that [`reconcile`] does not trust an adapter's filter.
    pub fn leaky(&self) -> Self {
        Self {
            cal: Arc::clone(&self.cal),
            leaky: true,
        }
    }

    fn cal(&self) -> Result<std::sync::MutexGuard<'_, Calendar>> {
        self.cal.lock().map_err(poisoned)
    }

    /// An event the firm created itself.
    pub fn put_foreign(&self, uid: &str, start: DateTime<Utc>, end: DateTime<Utc>) -> String {
        let mut cal = self.cal.lock().expect("lock");
        let href = format!("mem://{uid}");
        cal.next_etag += 1;
        let etag = cal.next_etag;
        cal.events.push(Remote {
            href: href.clone(),
            uid: uid.to_owned(),
            start,
            end,
            title: "Firm event".into(),
            link: None,
            etag,
        });
        href
    }

    /// Someone at the firm moves or renames an event.
    pub fn edit(&self, uid: &str, start: DateTime<Utc>, end: DateTime<Utc>, title: &str) {
        let mut cal = self.cal.lock().expect("lock");
        cal.next_etag += 1;
        let etag = cal.next_etag;
        if let Some(e) = cal.events.iter_mut().find(|e| e.uid == uid) {
            e.start = start;
            e.end = end;
            e.title = title.to_owned();
            e.etag = etag;
        }
    }

    /// Someone at the firm deletes an event.
    pub fn remove(&self, uid: &str) {
        self.cal
            .lock()
            .expect("lock")
            .events
            .retain(|e| e.uid != uid);
    }

    pub fn uids(&self) -> Vec<String> {
        let mut v: Vec<String> = self
            .cal
            .lock()
            .expect("lock")
            .events
            .iter()
            .map(|e| e.uid.clone())
            .collect();
        v.sort();
        v
    }

    pub fn title_of(&self, uid: &str) -> Option<String> {
        self.cal
            .lock()
            .expect("lock")
            .events
            .iter()
            .find(|e| e.uid == uid)
            .map(|e| e.title.clone())
    }

    pub fn window_of(&self, uid: &str) -> Option<(DateTime<Utc>, DateTime<Utc>)> {
        self.cal
            .lock()
            .expect("lock")
            .events
            .iter()
            .find(|e| e.uid == uid)
            .map(|e| (e.start, e.end))
    }

    /// Every write call made so far, as `create:<uid>`, `update:<href>` or `delete:<href>`.
    pub fn writes(&self) -> Vec<String> {
        self.cal.lock().expect("lock").writes.clone()
    }

    /// Makes every call fail the way an expired or revoked credential does.
    pub fn reject_credentials(&self, reject: bool) {
        self.cal.lock().expect("lock").reject = reject;
    }
}

fn check_auth(cal: &Calendar) -> Result<()> {
    if cal.reject {
        Err(Error::Target { status: Some(401) })
    } else {
        Ok(())
    }
}

impl WriteTarget for MemoryTarget {
    async fn create(&self, ev: &OutboundEvent) -> Result<RemoteRef> {
        let mut cal = self.cal()?;
        check_auth(&cal)?;
        let uid = ev.marker.to_uid();
        if cal.events.iter().any(|e| e.uid == uid) {
            return Err(Error::Target { status: Some(412) });
        }
        cal.next_etag += 1;
        let etag = cal.next_etag;
        let href = format!("mem://{uid}");
        cal.writes.push(format!("create:{uid}"));
        cal.events.push(Remote {
            href: href.clone(),
            uid,
            start: ev.start,
            end: ev.end,
            title: ev.title.clone(),
            link: ev.link.clone(),
            etag,
        });
        Ok(RemoteRef {
            href,
            etag: Some(etag.to_string()),
        })
    }

    async fn update(&self, at: &RemoteRef, ev: &OutboundEvent) -> Result<UpdateOutcome> {
        let mut cal = self.cal()?;
        check_auth(&cal)?;
        cal.next_etag += 1;
        let etag = cal.next_etag;
        cal.writes.push(format!("update:{}", at.href));
        let Some(e) = cal.events.iter_mut().find(|e| e.href == at.href) else {
            return Ok(UpdateOutcome::Gone);
        };
        e.start = ev.start;
        e.end = ev.end;
        e.title = ev.title.clone();
        e.link = ev.link.clone();
        e.etag = etag;
        Ok(UpdateOutcome::Written(RemoteRef {
            href: at.href.clone(),
            etag: Some(etag.to_string()),
        }))
    }

    async fn delete(&self, at: &RemoteRef) -> Result<()> {
        let mut cal = self.cal()?;
        check_auth(&cal)?;
        cal.writes.push(format!("delete:{}", at.href));
        cal.events.retain(|e| e.href != at.href);
        Ok(())
    }

    async fn list_ours(
        &self,
        instance_host: &str,
        since: DateTime<Utc>,
    ) -> Result<Vec<TargetEvent>> {
        let cal = self.cal()?;
        check_auth(&cal)?;
        Ok(cal
            .events
            .iter()
            .filter(|e| e.end >= since)
            .filter_map(|e| {
                let marker = OriginMarker::parse(&e.uid)?;
                (self.leaky || marker.is_from(instance_host)).then(|| TargetEvent {
                    remote: RemoteRef {
                        href: e.href.clone(),
                        etag: Some(e.etag.to_string()),
                    },
                    marker,
                    start: e.start,
                    end: e.end,
                    title: e.title.clone(),
                    link: e.link.clone(),
                })
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn at(hour: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 20, hour, 0, 0).unwrap()
    }

    fn booking() -> Booking {
        Booking {
            id: "42".into(),
            start: at(9),
            end: at(10),
            status: BookingStatus::Active,
            detail: Some(Detail {
                title: Some("Dela Cruz — will".into()),
                link: Some("https://meet.example/abc".into()),
            }),
        }
    }

    #[test]
    fn busy_only_title_carries_no_detail() {
        let ev = render(&booking(), "morein.ph", DetailLevel::BusyOnly).unwrap();
        assert_eq!(ev.title, BUSY_TITLE);
        assert_eq!(ev.link, None);
        assert_eq!(ev.marker.to_uid(), "42.morein.ph@moreinlaw");
    }

    #[test]
    fn full_detail_carries_title_and_link() {
        let ev = render(&booking(), "morein.ph", DetailLevel::Full).unwrap();
        assert_eq!(ev.title, "Dela Cruz — will");
        assert_eq!(ev.link.as_deref(), Some("https://meet.example/abc"));
    }

    #[test]
    fn full_detail_without_a_title_still_says_busy() {
        let mut b = booking();
        b.detail = None;
        let ev = render(&b, "morein.ph", DetailLevel::Full).unwrap();
        assert_eq!(ev.title, BUSY_TITLE);
    }

    #[test]
    fn a_booking_that_cannot_be_a_marker_is_not_written() {
        let mut b = booking();
        b.id = "4.2".into();
        assert!(render(&b, "morein.ph", DetailLevel::BusyOnly).is_none());
        let mut b = booking();
        b.end = b.start;
        assert!(render(&b, "morein.ph", DetailLevel::BusyOnly).is_none());
    }

    #[test]
    fn debug_never_prints_titles_or_links() {
        let ev = render(&booking(), "morein.ph", DetailLevel::Full).unwrap();
        let text = format!("{ev:?} {:?}", booking());
        assert!(!text.contains("Dela Cruz") && !text.contains("meet.example"));
    }

    #[test]
    fn fingerprints_differ_when_anything_written_differs() {
        let a = render(&booking(), "morein.ph", DetailLevel::BusyOnly).unwrap();
        let mut b = a.clone();
        assert_eq!(Fingerprint::of(&a), Fingerprint::of(&b));
        b.title = "Other".into();
        assert_ne!(Fingerprint::of(&a), Fingerprint::of(&b));
    }
}
