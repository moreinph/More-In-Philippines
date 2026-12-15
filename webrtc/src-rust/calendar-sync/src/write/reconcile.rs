//! Keeps the firm's calendar in line with this instance's bookings, and nothing else.
//!
//! [`reconcile`] lists what this instance already wrote, plans the difference against its
//! bookings, and applies it. The rules, all from FR-34…FR-36:
//!
//! - Only events whose marker names this instance are ever updated or deleted. The check is made
//!   here, on the marker, so a target adapter that returns too much still cannot cause a write to
//!   someone else's event.
//! - An edit made at the firm's end is overwritten on the next run: MoreInLaw owns the event.
//! - An event deleted at the firm's end is *not* re-created and *not* treated as a cancellation:
//!   cancelling a client's booking has consequences (notices, refunds), so it only happens in
//!   MoreInLaw. The lawyer is alerted once instead.
//!
//! Every write is saved to the store straight away, so a crash at any point leaves a state the
//! next run repairs (an event with no mapping is adopted, never duplicated).

use std::collections::BTreeMap;

use chrono::{DateTime, Duration, Utc};

use crate::error::{Error, Result};
use crate::mapping::DetailLevel;
use crate::write::{
    Booking, BookingStatus, Fingerprint, Mapping, OutboundEvent, RemoteRef, TargetEvent,
    UpdateOutcome, WriteStore, WriteTarget, render,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconcileConfig {
    /// This instance's host: the half of every marker that says who wrote an event.
    pub host: String,
    pub detail: DetailLevel,
    /// Create, update and delete calls per run (NFR-4). The rest wait for the next run.
    pub max_writes: usize,
    pub horizon_days: i64,
    pub lookback_days: i64,
}

impl ReconcileConfig {
    pub fn new(host: &str) -> Self {
        Self {
            host: host.to_ascii_lowercase(),
            detail: DetailLevel::BusyOnly,
            max_writes: 50,
            horizon_days: 90,
            lookback_days: 7,
        }
    }
}

/// Something the lawyer should be told.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Alert {
    /// The firm deleted an event MoreInLaw wrote. The booking stands (FR-36).
    DeletedAtTarget { booking_id: String },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReconcileReport {
    pub created: usize,
    pub updated: usize,
    pub deleted: usize,
    /// Writes the target refused for one event (not a credential or network problem).
    pub failed: usize,
    /// Writes left for the next run by `max_writes`.
    pub deferred: usize,
    pub alerts: Vec<Alert>,
}

/// An event this instance wrote. Only this type can be handed to `update` or `delete`.
#[derive(Debug, Clone)]
pub(crate) struct Ours(TargetEvent);

impl Ours {
    fn claim(ev: TargetEvent, host: &str) -> Option<Self> {
        ev.marker.is_from(host).then_some(Self(ev))
    }
}

pub(crate) enum Action {
    Create {
        booking_id: String,
        ev: OutboundEvent,
    },
    Update {
        booking_id: String,
        ours: Ours,
        ev: OutboundEvent,
    },
    Delete {
        booking_id: String,
        ours: Ours,
    },
    Save(Mapping),
    MarkGone(Mapping),
    Drop {
        booking_id: String,
    },
}

impl Action {
    fn is_write(&self) -> bool {
        matches!(
            self,
            Self::Create { .. } | Self::Update { .. } | Self::Delete { .. }
        )
    }
}

pub(crate) struct Plan {
    pub(crate) actions: Vec<Action>,
}

fn mapping_for(booking_id: &str, remote: RemoteRef, ev: &OutboundEvent, gone: bool) -> Mapping {
    Mapping {
        booking_id: booking_id.to_owned(),
        remote,
        written: Fingerprint::of(ev),
        gone_at_target: gone,
    }
}

/// What to do, given what is known. Pure, so every rule is tested without a target.
///
/// `since` is the start of the listing window: an event older than that is simply not listed,
/// which must not be mistaken for the firm deleting it.
pub(crate) fn plan(
    cfg: &ReconcileConfig,
    bookings: &[Booking],
    mappings: &[Mapping],
    remote: Vec<TargetEvent>,
    since: DateTime<Utc>,
) -> Plan {
    let mut ours: BTreeMap<String, Ours> = BTreeMap::new();
    for ev in remote {
        if let Some(o) = Ours::claim(ev, &cfg.host) {
            ours.entry(o.0.marker.booking_id().to_owned()).or_insert(o);
        }
    }
    let maps: BTreeMap<&str, &Mapping> = mappings
        .iter()
        .map(|m| (m.booking_id.as_str(), m))
        .collect();
    let by_id: BTreeMap<&str, &Booking> = bookings.iter().map(|b| (b.id.as_str(), b)).collect();

    let mut actions = Vec::new();
    for (&id, &b) in &by_id {
        let (m, o) = (maps.get(id).copied(), ours.get(id));
        match b.status {
            BookingStatus::Active => {
                let Some(ev) = render(b, &cfg.host, cfg.detail) else {
                    continue;
                };
                match (m, o) {
                    (None, None) if ev.end >= since => actions.push(Action::Create {
                        booking_id: id.to_owned(),
                        ev,
                    }),
                    (None, None) => {}
                    (_, Some(o)) if !o.0.matches(&ev) => actions.push(Action::Update {
                        booking_id: id.to_owned(),
                        ours: o.clone(),
                        ev,
                    }),
                    (None, Some(o)) => actions.push(Action::Save(mapping_for(
                        id,
                        o.0.remote.clone(),
                        &ev,
                        false,
                    ))),
                    (Some(m), Some(o)) => {
                        if m.gone_at_target
                            || m.remote != o.0.remote
                            || m.written != Fingerprint::of(&ev)
                        {
                            actions.push(Action::Save(mapping_for(
                                id,
                                o.0.remote.clone(),
                                &ev,
                                false,
                            )));
                        }
                    }
                    (Some(m), None) => {
                        if m.written.end < since {
                            actions.push(Action::Drop {
                                booking_id: id.to_owned(),
                            });
                        } else if !m.gone_at_target {
                            actions.push(Action::MarkGone(Mapping {
                                gone_at_target: true,
                                ..m.clone()
                            }));
                        }
                    }
                }
            }
            BookingStatus::Cancelled => match (m, o) {
                (_, Some(o)) => actions.push(Action::Delete {
                    booking_id: id.to_owned(),
                    ours: o.clone(),
                }),
                (Some(_), None) => actions.push(Action::Drop {
                    booking_id: id.to_owned(),
                }),
                (None, None) => {}
            },
        }
    }

    // A booking the store no longer has: deleting the user, say. Its event goes with it.
    for &id in maps.keys() {
        if by_id.contains_key(id) {
            continue;
        }
        match ours.get(id) {
            Some(o) => actions.push(Action::Delete {
                booking_id: id.to_owned(),
                ours: o.clone(),
            }),
            None => actions.push(Action::Drop {
                booking_id: id.to_owned(),
            }),
        }
    }
    for (id, o) in &ours {
        if !by_id.contains_key(id.as_str()) && !maps.contains_key(id.as_str()) {
            actions.push(Action::Delete {
                booking_id: id.clone(),
                ours: o.clone(),
            });
        }
    }
    Plan { actions }
}

/// Errors that say the whole target is unusable right now; carrying on would only repeat them.
/// Anything else (a 412 or 400 for one event) is counted and the run continues (NFR-3).
fn stops_the_run(e: &Error) -> bool {
    !matches!(e, Error::Target { status: Some(s) } if !matches!(s, 401 | 403 | 429))
}

/// One run for one target: list, plan, apply. Returns the first error that makes the target
/// unusable (rejected credential, rate limit, unreachable, storage); the caller decides whether
/// that pauses outbound sync (FR-32).
pub async fn reconcile<T: WriteTarget, S: WriteStore>(
    target: &T,
    store: &S,
    target_id: &str,
    cfg: &ReconcileConfig,
    now: DateTime<Utc>,
) -> Result<ReconcileReport> {
    let since = now - Duration::days(cfg.lookback_days);
    let until = now + Duration::days(cfg.horizon_days);

    let remote = target.list_ours(&cfg.host, since).await?;
    let mappings = store.load_mappings(target_id).await?;
    let mut ids: Vec<String> = mappings.iter().map(|m| m.booking_id.clone()).collect();
    ids.extend(
        remote
            .iter()
            .filter(|e| e.marker.is_from(&cfg.host))
            .map(|e| e.marker.booking_id().to_owned()),
    );
    ids.sort();
    ids.dedup();
    let bookings = store.bookings(target_id, (since, until), &ids).await?;

    let plan = plan(cfg, &bookings, &mappings, remote, since);
    let mut report = ReconcileReport::default();
    let mut writes = 0;
    for action in plan.actions {
        if action.is_write() {
            if writes >= cfg.max_writes {
                report.deferred += 1;
                continue;
            }
            writes += 1;
        }
        if let Err(e) = apply(target, store, target_id, action, &mut report).await {
            if stops_the_run(&e) {
                return Err(e);
            }
            report.failed += 1;
        }
    }
    Ok(report)
}

async fn apply<T: WriteTarget, S: WriteStore>(
    target: &T,
    store: &S,
    target_id: &str,
    action: Action,
    report: &mut ReconcileReport,
) -> Result<()> {
    match action {
        Action::Create { booking_id, ev } => {
            let remote = target.create(&ev).await?;
            report.created += 1;
            store
                .save_mapping(target_id, &mapping_for(&booking_id, remote, &ev, false))
                .await
        }
        Action::Update {
            booking_id,
            ours,
            ev,
        } => {
            match target.update(&ours.0.remote, &ev).await? {
                UpdateOutcome::Written(remote) => {
                    report.updated += 1;
                    store
                        .save_mapping(target_id, &mapping_for(&booking_id, remote, &ev, false))
                        .await
                }
                // Deleted between the listing and the write: same as deleted before it.
                UpdateOutcome::Gone => {
                    let m = mapping_for(&booking_id, ours.0.remote, &ev, true);
                    store.save_mapping(target_id, &m).await?;
                    report.alerts.push(Alert::DeletedAtTarget { booking_id });
                    Ok(())
                }
            }
        }
        Action::Delete { booking_id, ours } => {
            target.delete(&ours.0.remote).await?;
            report.deleted += 1;
            store.remove_mapping(target_id, &booking_id).await
        }
        Action::Save(m) => store.save_mapping(target_id, &m).await,
        Action::MarkGone(m) => {
            // Saved before it is reported: a crash in between loses one alert, where the other
            // order would repeat it on every run.
            store.save_mapping(target_id, &m).await?;
            report.alerts.push(Alert::DeletedAtTarget {
                booking_id: m.booking_id,
            });
            Ok(())
        }
        Action::Drop { booking_id } => store.remove_mapping(target_id, &booking_id).await,
    }
}

/// Turning two-way off with "remove the events" (FR-30): deletes everything this instance wrote
/// into the target and forgets the mappings. Returns how many events were deleted.
pub async fn remove_all_ours<T: WriteTarget, S: WriteStore>(
    target: &T,
    store: &S,
    target_id: &str,
    host: &str,
) -> Result<usize> {
    let ours: Vec<Ours> = target
        .list_ours(host, DateTime::<Utc>::UNIX_EPOCH)
        .await?
        .into_iter()
        .filter_map(|e| Ours::claim(e, host))
        .collect();
    for o in &ours {
        target.delete(&o.0.remote).await?;
    }
    for m in store.load_mappings(target_id).await? {
        store.remove_mapping(target_id, &m.booking_id).await?;
    }
    Ok(ours.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::Error;
    use crate::event::Detail;
    use crate::origin::OriginMarker;
    use crate::write::{BookingStatus, MemoryTarget, MemoryWriteStore};
    use chrono::{Duration, TimeZone};

    const HOST: &str = "morein.ph";
    const TID: &str = "t1";

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 15, 0, 0, 0).unwrap()
    }

    fn at(day: i64, hour: i64) -> DateTime<Utc> {
        now() + Duration::days(day) + Duration::hours(hour)
    }

    fn booking(id: &str, day: i64, hour: i64) -> Booking {
        Booking {
            id: id.into(),
            start: at(day, hour),
            end: at(day, hour + 1),
            status: BookingStatus::Active,
            detail: Some(Detail {
                title: Some("Client name".into()),
                link: None,
            }),
        }
    }

    fn uid(id: &str) -> String {
        OriginMarker::new(id, HOST).unwrap().to_uid()
    }

    async fn run(t: &MemoryTarget, s: &MemoryWriteStore) -> ReconcileReport {
        reconcile(t, s, TID, &ReconcileConfig::new(HOST), now())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_new_booking_is_created_once() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", 2, 9));
        let r = run(&t, &s).await;
        assert_eq!(r.created, 1);
        assert_eq!(t.uids(), vec![uid("1")]);
        assert_eq!(t.title_of(&uid("1")).unwrap(), crate::write::BUSY_TITLE);
        assert!(s.mapping(TID, "1").is_some());
    }

    #[tokio::test]
    async fn a_second_run_changes_nothing() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", 2, 9));
        run(&t, &s).await;
        let writes = t.writes().len();
        let r = run(&t, &s).await;
        assert_eq!(
            (r.created, r.updated, r.deleted, r.failed, r.alerts.len()),
            (0, 0, 0, 0, 0)
        );
        assert_eq!(t.writes().len(), writes);
    }

    #[tokio::test]
    async fn a_reschedule_updates_the_event() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", 2, 9));
        run(&t, &s).await;
        s.set_booking(booking("1", 3, 14));
        let r = run(&t, &s).await;
        assert_eq!(r.updated, 1);
        assert_eq!(t.window_of(&uid("1")).unwrap(), (at(3, 14), at(3, 15)));
        assert_eq!(t.uids().len(), 1);
    }

    #[tokio::test]
    async fn a_cancelled_booking_deletes_its_event() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", 2, 9));
        run(&t, &s).await;
        let mut b = booking("1", 2, 9);
        b.status = BookingStatus::Cancelled;
        s.set_booking(b);
        let r = run(&t, &s).await;
        assert_eq!(r.deleted, 1);
        assert!(t.uids().is_empty());
        assert!(s.mapping(TID, "1").is_none());
    }

    #[tokio::test]
    async fn a_booking_deleted_from_the_db_deletes_its_event() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", 2, 9));
        run(&t, &s).await;
        s.remove_booking("1");
        let r = run(&t, &s).await;
        assert_eq!(r.deleted, 1);
        assert!(t.uids().is_empty());
        assert!(s.mapping(TID, "1").is_none());
    }

    #[tokio::test]
    async fn an_edit_at_the_target_is_overwritten() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", 2, 9));
        run(&t, &s).await;
        t.edit(&uid("1"), at(5, 1), at(5, 2), "Moved by the firm");
        let r = run(&t, &s).await;
        assert_eq!(r.updated, 1);
        assert_eq!(t.window_of(&uid("1")).unwrap(), (at(2, 9), at(2, 10)));
        assert_eq!(t.title_of(&uid("1")).unwrap(), crate::write::BUSY_TITLE);
    }

    #[tokio::test]
    async fn a_deletion_at_the_target_is_not_recreated_and_alerts_once() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", 2, 9));
        run(&t, &s).await;
        t.remove(&uid("1"));

        let r = run(&t, &s).await;
        assert_eq!(
            r.alerts,
            vec![Alert::DeletedAtTarget {
                booking_id: "1".into()
            }]
        );
        assert_eq!(r.created, 0);
        assert!(t.uids().is_empty());
        assert!(s.mapping(TID, "1").unwrap().gone_at_target);

        let again = run(&t, &s).await;
        assert!(again.alerts.is_empty());
        assert_eq!(again.created, 0);
        assert!(t.uids().is_empty());
    }

    #[tokio::test]
    async fn cancelling_a_booking_the_firm_already_deleted_cleans_up_quietly() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", 2, 9));
        run(&t, &s).await;
        t.remove(&uid("1"));
        run(&t, &s).await;
        let mut b = booking("1", 2, 9);
        b.status = BookingStatus::Cancelled;
        s.set_booking(b);
        let r = run(&t, &s).await;
        assert!(r.alerts.is_empty());
        assert!(s.mapping(TID, "1").is_none());
    }

    #[tokio::test]
    async fn foreign_events_are_never_touched() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        t.put_foreign("abc@google.com", at(2, 9), at(2, 10));
        s.set_booking(booking("1", 2, 9));
        run(&t, &s).await;
        s.remove_booking("1");
        run(&t, &s).await;
        assert_eq!(t.uids(), vec!["abc@google.com".to_owned()]);
        assert!(t.writes().iter().all(|w| !w.contains("google")));
    }

    #[tokio::test]
    async fn another_instances_events_are_never_touched() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        let theirs = OriginMarker::new("9", "morein.firm.example")
            .unwrap()
            .to_uid();
        t.put_foreign(&theirs, at(2, 9), at(2, 10));
        s.set_booking(booking("1", 3, 9));
        // The adapter wrongly hands back every marker event, whatever host it was asked for.
        run(&t.leaky(), &s).await;
        s.remove_booking("1");
        run(&t.leaky(), &s).await;
        assert_eq!(t.uids(), vec![theirs.clone()]);
        assert!(t.writes().iter().all(|w| !w.contains("firm.example")));
    }

    #[tokio::test]
    async fn two_instances_never_touch_each_others_events() {
        let t = MemoryTarget::new();
        let (a, b) = (MemoryWriteStore::new(), MemoryWriteStore::new());
        a.set_booking(booking("1", 2, 9));
        b.set_booking(booking("1", 2, 11));
        let cfg_b = ReconcileConfig::new("morein.firm.example");
        reconcile(&t, &a, TID, &ReconcileConfig::new(HOST), now())
            .await
            .unwrap();
        reconcile(&t, &b, TID, &cfg_b, now()).await.unwrap();
        assert_eq!(t.uids().len(), 2);

        a.remove_booking("1");
        reconcile(&t, &a, TID, &ReconcileConfig::new(HOST), now())
            .await
            .unwrap();
        assert_eq!(t.uids(), vec!["1.morein.firm.example@moreinlaw".to_owned()]);
    }

    #[tokio::test]
    async fn a_crash_after_create_adopts_instead_of_duplicating() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", 2, 9));
        run(&t, &s).await;
        // The event was written but the mapping was never saved.
        crate::write::WriteStore::remove_mapping(&s, TID, "1")
            .await
            .unwrap();
        let r = run(&t, &s).await;
        assert_eq!((r.created, r.updated, r.failed), (0, 0, 0));
        assert_eq!(t.uids().len(), 1);
        assert!(s.mapping(TID, "1").is_some());
    }

    #[tokio::test]
    async fn writes_over_the_cap_wait_for_the_next_run() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        for i in 1..=3 {
            s.set_booking(booking(&i.to_string(), 2, i * 2));
        }
        let mut cfg = ReconcileConfig::new(HOST);
        cfg.max_writes = 2;
        let r = reconcile(&t, &s, TID, &cfg, now()).await.unwrap();
        assert_eq!((r.created, r.deferred), (2, 1));
        let r = reconcile(&t, &s, TID, &cfg, now()).await.unwrap();
        assert_eq!((r.created, r.deferred), (1, 0));
        assert_eq!(t.uids().len(), 3);
    }

    #[tokio::test]
    async fn a_rejected_credential_stops_the_run() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", 2, 9));
        t.reject_credentials(true);
        let err = reconcile(&t, &s, TID, &ReconcileConfig::new(HOST), now())
            .await
            .unwrap_err();
        assert!(err.is_credential_rejected());
        assert_eq!(err, Error::Target { status: Some(401) });
        assert!(s.mapping(TID, "1").is_none());
    }

    #[tokio::test]
    async fn a_past_event_leaving_the_window_is_not_reported_deleted() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        s.set_booking(booking("1", -3, 9));
        run(&t, &s).await;
        // Thirty days on, the event is outside the listing window.
        let later = now() + Duration::days(30);
        let r = reconcile(&t, &s, TID, &ReconcileConfig::new(HOST), later)
            .await
            .unwrap();
        assert!(r.alerts.is_empty());
        assert_eq!(t.uids().len(), 1);
        assert!(s.mapping(TID, "1").is_none());
    }

    #[tokio::test]
    async fn remove_all_ours_leaves_foreign_events() {
        let (t, s) = (MemoryTarget::new(), MemoryWriteStore::new());
        t.put_foreign("abc@google.com", at(2, 9), at(2, 10));
        let theirs = OriginMarker::new("9", "morein.firm.example")
            .unwrap()
            .to_uid();
        t.put_foreign(&theirs, at(2, 9), at(2, 10));
        s.set_booking(booking("1", 2, 9));
        s.set_booking(booking("2", 3, 9));
        run(&t, &s).await;

        let n = remove_all_ours(&t, &s, TID, HOST).await.unwrap();
        assert_eq!(n, 2);
        let mut left = vec!["abc@google.com".to_owned(), theirs];
        left.sort();
        assert_eq!(t.uids(), left);
        assert!(s.mapping(TID, "1").is_none() && s.mapping(TID, "2").is_none());
    }
}
