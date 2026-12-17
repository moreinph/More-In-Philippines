//! Per-peer-IP rate limiter middleware built on `governor` (MIT), replacing the GPL-3.0
//! `actix-governor`. Same semantics: one token replenishes every `period`, up to `burst`.
//!
//! The limiter keeps its own time that only moves forward (sweep F15). governor's default
//! clock reads the CPU's raw counter, and when that stepped back (a laptop suspend, a VM
//! moved between hosts) every request from an address was refused until real time caught up
//! with the server's start: hours of 429s on /login/challenge, cleared only by a restart.

use std::net::IpAddr;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use actix_web::body::{BoxBody, MessageBody};
use actix_web::dev::{ServiceRequest, ServiceResponse};
use actix_web::http::{header, StatusCode};
use actix_web::middleware::Next;
use actix_web::{Error, HttpResponse};
use governor::clock::Clock;
use governor::middleware::NoOpMiddleware;
use governor::nanos::Nanos;
use governor::state::keyed::DefaultKeyedStateStore;
use governor::{Quota, RateLimiter};

/// Where the limiter's clock reads time from: how long since some fixed moment.
pub trait TimeSource: Clone + Send + Sync + 'static {
    fn elapsed(&self) -> Duration;
}

/// The OS monotonic clock (`std::time::Instant`), not the CPU's raw counter.
#[derive(Clone)]
pub struct MonotonicSource(Instant);

impl TimeSource for MonotonicSource {
    fn elapsed(&self) -> Duration {
        self.0.elapsed()
    }
}

/// Limiter time: the sum of its source's forward steps. A step back adds nothing, so the
/// limiter can never find itself before its own start.
#[derive(Clone)]
pub struct SteadyClock<S: TimeSource> {
    source: S,
    /// (last source reading, time counted so far)
    state: Arc<Mutex<(Duration, Duration)>>,
}

impl<S: TimeSource> SteadyClock<S> {
    fn new(source: S) -> Self {
        let first = source.elapsed();
        Self {
            source,
            state: Arc::new(Mutex::new((first, Duration::ZERO))),
        }
    }
}

impl<S: TimeSource> Clock for SteadyClock<S> {
    type Instant = Nanos;

    fn now(&self) -> Nanos {
        let reading = self.source.elapsed();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (last, counted) = *state;
        let counted = counted + reading.saturating_sub(last);
        *state = (reading, counted);
        Nanos::from(counted)
    }
}

type Limiter<S> =
    RateLimiter<IpAddr, DefaultKeyedStateStore<IpAddr>, SteadyClock<S>, NoOpMiddleware<Nanos>>;

#[derive(Clone)]
pub struct IpRateLimiter<S: TimeSource = MonotonicSource> {
    inner: Arc<Limiter<S>>,
    clock: SteadyClock<S>,
}

impl IpRateLimiter {
    /// One request is replenished every `period`; up to `burst` may arrive at once.
    pub fn new(period: Duration, burst: u32) -> Self {
        Self::with_source(period, burst, MonotonicSource(Instant::now()))
    }
}

impl<S: TimeSource> IpRateLimiter<S> {
    fn with_source(period: Duration, burst: u32, source: S) -> Self {
        let burst = NonZeroU32::new(burst).expect("rate-limit burst must be non-zero");
        let quota = Quota::with_period(period)
            .expect("rate-limit period must be non-zero")
            .allow_burst(burst);
        let clock = SteadyClock::new(source);
        Self {
            inner: Arc::new(RateLimiter::new(
                quota,
                DefaultKeyedStateStore::default(),
                &clock,
            )),
            clock,
        }
    }

    /// `Ok` if the request may proceed, else the seconds until it could.
    fn check(&self, ip: IpAddr) -> Result<(), u64> {
        self.inner
            .check_key(&ip)
            .map_err(|not_until| not_until.wait_time_from(self.clock.now()).as_secs() + 1)
    }
    /// Use as `.wrap(from_fn(move |req, next| limiter.clone().handle(req, next)))`.
    pub async fn handle(
        self,
        req: ServiceRequest,
        next: Next<impl MessageBody + 'static>,
    ) -> Result<ServiceResponse<BoxBody>, Error> {
        // Peer address, as actix-governor's default extractor did; no peer means no key.
        let Some(ip) = req.peer_addr().map(|a| a.ip()) else {
            let resp = HttpResponse::InternalServerError().json(serde_json::json!({
                "error": "Internal server error",
                "code": "INTERNAL_ERROR",
            }));
            return Ok(req.into_response(resp).map_into_boxed_body());
        };
        match self.check(ip) {
            Ok(()) => next.call(req).await.map(|r| r.map_into_boxed_body()),
            Err(wait) => {
                let resp = HttpResponse::build(StatusCode::TOO_MANY_REQUESTS)
                    .insert_header((header::RETRY_AFTER, wait.to_string()))
                    .json(serde_json::json!({
                        "error": format!("Too many requests. Retry in {wait}s."),
                        "code": "RATE_LIMITED",
                        "details": { "retry_after_secs": wait },
                    }));
                Ok(req.into_response(resp).map_into_boxed_body())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A time source the test moves by hand, backwards too, as a TSC can after a suspend.
    #[derive(Clone, Default)]
    struct HandSource(Arc<std::sync::Mutex<Duration>>);
    impl HandSource {
        fn set(&self, d: Duration) {
            *self.0.lock().unwrap() = d;
        }
    }
    impl TimeSource for HandSource {
        fn elapsed(&self) -> Duration {
            *self.0.lock().unwrap()
        }
    }

    // Sweep F15: a clock that stepped back ~3 h locked /login/challenge out for hours
    // ("Retry in 11335s", counting down) until a restart.
    #[actix_web::test]
    async fn a_clock_that_steps_back_does_not_lock_anyone_out() {
        let source = HandSource::default();
        let ip: IpAddr = "10.0.0.9".parse().unwrap();
        source.set(Duration::from_secs(4 * 3600));
        let limiter = IpRateLimiter::with_source(Duration::from_secs(2), 10, source.clone());

        for _ in 0..10 {
            assert!(limiter.check(ip).is_ok());
        }
        let wait = limiter.check(ip).unwrap_err();
        assert!(wait <= 3, "burst used: short wait, got {wait}s");

        // The source jumps back three hours, then real time moves on by 2 s.
        source.set(Duration::from_secs(3600));
        let wait = limiter.check(ip).unwrap_err();
        assert!(
            wait <= 3,
            "right after the step back: a short wait, got {wait}s"
        );
        source.set(Duration::from_secs(3600 + 2));
        assert!(
            limiter.check(ip).is_ok(),
            "locked out after the clock stepped back"
        );
    }
    use actix_web::middleware::from_fn;
    use actix_web::{test, web, App};

    #[actix_web::test]
    async fn allows_burst_then_429_then_recovers() {
        let limiter = IpRateLimiter::new(Duration::from_millis(200), 3);
        let app = test::init_service(
            App::new().service(
                web::scope("")
                    .wrap(from_fn(move |req, next| limiter.clone().handle(req, next)))
                    .route("/x", web::get().to(|| async { "ok" })),
            ),
        )
        .await;
        let hit = |peer: &str| {
            test::TestRequest::get()
                .uri("/x")
                .peer_addr(format!("{peer}:1234").parse().unwrap())
                .to_request()
        };

        for _ in 0..3 {
            assert_eq!(
                test::call_service(&app, hit("10.0.0.1")).await.status(),
                200
            );
        }
        let blocked = test::call_service(&app, hit("10.0.0.1")).await;
        assert_eq!(blocked.status(), 429);
        assert!(blocked.headers().contains_key("retry-after"));
        let body: serde_json::Value = test::read_body_json(blocked).await;
        assert_eq!(body["code"], "RATE_LIMITED");
        assert!(body["error"].is_string());

        // Another peer has its own bucket.
        assert_eq!(
            test::call_service(&app, hit("10.0.0.2")).await.status(),
            200
        );

        tokio::time::sleep(Duration::from_millis(250)).await;
        assert_eq!(
            test::call_service(&app, hit("10.0.0.1")).await.status(),
            200
        );
    }
}
