// The lawyer's home dashboard: greeting, a room card that says whether anyone is in the video room
// (with a Guest link button to bring people in without an account),
// "Needs your decision" (reschedule requests; a paid booking is final and never waits here),
// and a Today / Coming up agenda beside it. The session running now, or else the next booked one
// (later today or on another day), becomes a highlighted "Next session" card with an "Open booking"
// button; the rest of today sits under "Also today", ended ones greyed. The phone's Schedule tab
// counts them. On a phone a Decisions / Schedule switch shows one at a time.
// A reschedule request shows its current and requested slot side by side.
//
// This runs when a lawyer opens the home dashboard, and again whenever a client books, reschedules
// or cancels while it stays open.
// It goes wrong as: the requests list stays empty or says "You're all caught up." even though a
// client asked to reschedule (the list failed to load and the failure was only logged), a request that
// stays in the list after the lawyer answered it, a reschedule request that is missing, a room card
// whose "Empty", "A client is here" or "Full" (inside the app: "Room N is empty" or "A client is in
// Room N") does not match who is in the room, a client shown as a
// short key instead of a name, no room assigned ("No room assigned yet."), or the notice "Your
// account isn't verified as a lawyer yet, so the dashboard isn't available." for an account that is
// still pending approval.

import { lazy, Suspense, useEffect, useState, useRef } from "react"
import {
  Box, Card, CardContent, Typography,
  Button, Skeleton, Alert, Container, Avatar, useMediaQuery, useTheme,
} from "@mui/material"
import PersonOutlinedIcon from "@mui/icons-material/PersonOutlined"
import PersonRoundedIcon from "@mui/icons-material/PersonRounded"
import PersonOutlineRoundedIcon from "@mui/icons-material/PersonOutlineRounded"
import LinkRoundedIcon from "@mui/icons-material/LinkRounded"
import { useEmbedSheet } from '../Routes/EmbedSheet'
import { useAppNavigate, useIsEmbedded } from "../../hooks/useAppNavigate"
import { embedCardSx, embedEmptySx, embedFilterSx, embedMedallionSx, embedPillSx, embedRowSx, embedRowsSx, embedSectionSx, embedSubSx, embedTitleSx } from "../Routes/embedPatterns"
// The axios module, not the `api` instance below: `isAxiosError` is a static on the default
// export and is not copied onto instances from `axios.create()`. Matches how PaymentModal, the
// badge pages and apiClient itself narrow errors.
import axios from "axios"
import api from "../Utils/apiClient"
import { convertToHex, fetchMetadata, fetchMetadataMany } from "../Utils/NostrUtilsGlobal"
import { useTokenState } from "../States/AuthStates"
import { clearNamespacedAccountInfo } from "../Utils/AuthContext"
import { showAlert } from "../Utils/AlertContext"
import { InitialsAvatar } from "../Utils/LawyerPrimitives"
import JoinSessionPreview, { readAlwaysShowPreference } from "../Video/JoinSessionPreview"
import RescheduleActionButtons from "./Calendar/RescheduleActionButtons"
import SlotMove from "./SlotMove"
import NextSessionCard from "./NextSessionCard"
// Lazy: the @event-calendar library is ESM-only and only the embedded Calendar switch needs it.
const EmbedWeekCalendar = lazy(() => import("./EmbedWeekCalendar"))
import {
  clientLabel, groupRequests, roomState, shortNpub, slotWhen,
  type RequestItem, type RescheduleRequest,
} from "./dashboardRequests"
// Type-only imports (erased at compile time, no runtime dependency added). Both endpoints below
// are already modelled elsewhere, and this payload is copied in four files as it is — reusing
// beats adding a fifth partial copy.
import type { RoomRow } from "../Utils/RoomUtils"
import type { BookingResponse } from "./Calendar/LawyerCalendar"
import { alpha } from "@mui/material/styles";
import { PhonePager } from "../SuperAdmin/hostChrome";
import { usePageTitle } from "../Chat/unreadTitle";
import { useLawyerPresenceHeartbeat } from "./useLawyerPresenceHeartbeat";
import { useBookingRevision } from "../Utils/realtime/useLiveRevision";
import GuestLinkDialog from "./GuestLinkDialog";
import { EmbedCardSkeletons, EmbedRowSkeletons } from "../Routes/EmbedSkeletons"

// Five cards fit a phone screen; more turns the list into a long scroll.
const EMBED_PAGE_SIZE = 5

const MAX_USERS = 5;

/**
 * The room this lawyer hosts, from `GET /db_api/user_room`. `host` is not on the wire — the
 * fetch resolves it from Nostr and assigns it onto the response before this is stored, so the
 * state type has to carry it even though the backend never sends it.
 */
type UserRoom = RoomRow & { host: string };

/**
 * One notice from `GET /db_api/data` — Rust `DataInfo`. Everything but `id` is `Option` there,
 * and nothing is skipped on serialize, so every one of these arrives as an explicit null rather
 * than being absent.
 */
interface DataRecord {
  id: number;
  ticket_number: number | null;
  name: string | null;
  description: string | null;
  docs: string | null;
  image: string | null;
  lawyer_id: number | null;
  created_at: string | null;
}

function greeting(hour: number): string {
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

// Shows the lawyer's home dashboard and the requests waiting on them. The requests list reloads
// by itself every 30 seconds; if it stays empty after a client booked, the request to load the
// bookings failed.
/** Lawyer Home tab: greeting/clock, real-data stat tiles, up-next (static room), agenda, requests rail. */
const AdminMain = () => {
    usePageTitle("Dashboard");
    const navigate = useAppNavigate()
    const sheet = useEmbedSheet()
    const embedded = useIsEmbedded()
    const [embedTab, setEmbedTab] = useState<"requests" | "calendar">("requests")
    const [embedRequestPage, setEmbedRequestPage] = useState(0)
    const [name, setName] = useState("")
    const [room, setRoom] = useState<UserRoom | null>(null)
    const [roomLoading, setRoomLoading] = useState(true)
    // Named `data`, but it is the notices list — `null` until the first fetch resolves.
    const [data, setData] = useState<DataRecord[] | null>(null)
    const [dataLoading, setDataLoading] = useState(true)
    const [weekEvents, setWeekEvents] = useState<BookingResponse[]>([])
    const [now, setNow] = useState(() => new Date())
    const [requestsLoading, setRequestsLoading] = useState(true)
    const [rescheduleRequests, setRescheduleRequests] = useState<RescheduleRequest[]>([])
    const [clientNames, setClientNames] = useState<Record<number, string>>({})
    // Set by handleCriticalFetchError but not rendered: the Phase D Home-tab rebuild
    // replaced the inline error banner main used to show. Kept so the handler's
    // non-auth error path still has somewhere to go; surfacing it again is a follow-up.
    const [, setFetchError] = useState<string | null>(null)
    // null while /db_api/user is loading; false blocks dashboard content below with a notice
    // instead — covers an unverified lawyer (role is not "lawyer") who reaches this route directly,
    // since ProtectedRoute's approval check alone can't tell them apart from an approved one.
    const [isLawyer, setIsLawyer] = useState<boolean | null>(null)
    const redirectedRef = useRef(false)
    const [previewOpen, setPreviewOpen] = useState(false)
    const [phoneTab, setPhoneTab] = useState<"decisions" | "schedule">("decisions")
    const isMobile = useMediaQuery(useTheme().breakpoints.down("md"))
    // A knock is announced once, by the saved notification; the heartbeat only keeps the lawyer online.
    useLawyerPresenceHeartbeat(isLawyer === true)
    const [guestLinkOpen, setGuestLinkOpen] = useState(false)

    useEffect(() => {
        const tick = setInterval(() => setNow(new Date()), 30000)
        return () => clearInterval(tick)
    }, [])

    // Set by the load effect below, whose fetchers close over its `mounted` flag.
    const reloadBookingsRef = useRef<() => void>(() => {})
    const bookingRevision = useBookingRevision()
    useEffect(() => {
        if (bookingRevision > 0) reloadBookingsRef.current()
    }, [bookingRevision])

    /** Fetches user, user room, data, week events, and reschedule requests; booking data reloads on live changes. */
    useEffect(() => {
        let mounted = true

        const handleCriticalFetchError = (error: unknown) => {
            // The one thing this branches on is the HTTP status, which neither `extractApiError`
            // nor `extractApiErrorCode` exposes — so it narrows through axios directly, the same
            // idiom used in PaymentModal and the badge pages.
            const status = axios.isAxiosError(error) ? error.response?.status : undefined
            // Genuine auth failure: tear down the session and go to login ONCE.
            // Clearing the token is what breaks the /admin ⇄ /admin/dashboard loop —
            // GuestOnlyRoute then sees a guest and renders the login page instead of
            // bouncing back to the dashboard.
            if (status === 401 || status === 403) {
                if (redirectedRef.current) return
                redirectedRef.current = true
                useTokenState.getState().clearAccessToken()
                clearNamespacedAccountInfo("lawyer")
                showAlert("Your session is no longer valid. Please log in.", "warning")
                navigate("/admin", { replace: true })
                return
            }
            // Other errors (500 / network): surface inline, do NOT navigate (no loop).
            console.error("Failed to load dashboard data", error)
            if (mounted) setFetchError("Could not load your dashboard. Please try again later.")
        }

        // One batched relay query per list: a fetchMetadata per row opened that many requests at
        // once, which public relays refuse on a cold cache, leaving bare npubs in the rail.
        const resolveClientNames = (rows: { client_id: number | null; client_npub: string | null }[]) => {
            const wanted = new Map<number, { hex: string; npub: string }>()
            for (const r of rows) {
                if (r.client_id != null && r.client_npub) {
                    wanted.set(r.client_id, { hex: convertToHex(r.client_npub) as string, npub: r.client_npub })
                }
            }
            if (wanted.size === 0) return
            fetchMetadataMany([...wanted.values()].map((w) => w.hex))
                .then((found) => {
                    if (!mounted) return
                    setClientNames((prev) => {
                        const next = { ...prev }
                        for (const [clientId, { hex, npub }] of wanted) {
                            const meta = found.get(hex)
                            next[clientId] = meta?.display_name || meta?.name || npub
                        }
                        return next
                    })
                })
                .catch(() => {})
        }

        const fetchRescheduleRequests = async () => {
            try {
                const { data: list } = await api.get<RescheduleRequest[]>('/db_api/lawyer_bookings/reschedule_requests')
                if (mounted) setRescheduleRequests(Array.isArray(list) ? list : [])
                resolveClientNames(Array.isArray(list) ? list : [])
            } catch (err) {
                console.warn("Could not fetch reschedule requests", err)
            } finally {
                if (mounted) setRequestsLoading(false)
            }
        }

        fetchRescheduleRequests()

        const fetchUser = async () => {
            try {
                const db_result = await api.get(`/db_api/user`)
                const npub = db_result.data.user.npub
                const pubkey = convertToHex(npub)
                const metadata = await fetchMetadata(pubkey as string)
                db_result.data.user.name = metadata?.display_name || metadata?.name || db_result.data.user.verified_name || shortNpub(npub)
                if (mounted) setName(db_result.data.user.name)
                // Fail open (missing role -> verified) so a data hiccup can't lock out a
                // real approved lawyer; only an explicit non-lawyer role blocks the dashboard.
                const role = db_result.data.user.role
                if (mounted) setIsLawyer(role == null || role === "lawyer")
            } catch (error) {
                handleCriticalFetchError(error)
            }
        }

        const fetchUserRoom = async () => {
            try {
                const room_result = await api.get<RoomRow>(`/db_api/user_room`)
                const npub = room_result.data.room_name
                const pubkey = convertToHex(npub)
                const metadata = await fetchMetadata(pubkey as string)
                // Built as a new object rather than assigned onto the response: `host` is not a
                // wire field, and typing the response means it cannot be bolted on afterwards.
                const host = metadata?.display_name || metadata?.name || npub
                if (mounted) {
                    setRoom({ ...room_result.data, host })
                    setRoomLoading(false)
                }
            } catch (error) {
                if (mounted) setRoomLoading(false)
                handleCriticalFetchError(error)
            }
        }

        const fetchData = async () => {
            try {
                const data_result = await api.get<DataRecord[]>(`/db_api/data`)
                if (mounted) {
                    setData(data_result.data)
                    setDataLoading(false)
                }
            } catch (error) {
                if (mounted) setDataLoading(false)
                handleCriticalFetchError(error)
            }
        }

        const fetchWeekEvents = async () => {
            try {
                // From local midnight, not now: the "Today" tile still counts this morning's bookings.
                const startOfToday = new Date()
                startOfToday.setHours(0, 0, 0, 0)
                const result = await api.get<BookingResponse[]>(`/db_api/lawyer_unavailable_slots`, {
                    params: { from: startOfToday.toISOString() },
                })
                if (mounted) {
                    setWeekEvents(Array.isArray(result.data) ? result.data : [])
                }
            } catch (error) {
                console.warn("Could not fetch calendar events", error)
            }
        }

        fetchData()
        fetchUserRoom()
        fetchUser()
        fetchWeekEvents()
        const roomInterval = setInterval(fetchUserRoom, 5000)
        // A booking the client cancels after this tab loaded must leave "Upcoming"; the
        // week events once loaded only on mount and stayed stale forever.
        reloadBookingsRef.current = () => {
            fetchRescheduleRequests()
            fetchWeekEvents()
        }

        return () => {
            mounted = false
            reloadBookingsRef.current = () => {}
            clearInterval(roomInterval)
        }
    }, [])

    const byStart = (a: BookingResponse, b: BookingResponse) =>
        new Date(a.start_time).getTime() - new Date(b.start_time).getTime()
    const isToday = (e: BookingResponse) => new Date(e.start_time).toDateString() === now.toDateString()

    const bookedToday = weekEvents.filter((e) => e.status === 'booked' && isToday(e)).sort(byStart)
    const nextToday = bookedToday.find((e) => new Date(e.start_time) >= now)
    const comingUp = weekEvents
        .filter((e) => e.status === 'booked' && !isToday(e) && new Date(e.start_time) >= now)
        .sort(byStart)
        .slice(0, 3)
    // The card follows the session, not the day: one that starts in two hours must not get less
    // attention than tomorrow's. A running session keeps it until its end time so "Open booking"
    // stays one click away while the lawyer is in it.
    const isOver = (e: BookingResponse) => new Date(e.end_time) <= now
    const nextSession = bookedToday.find((e) => !isOver(e)) ?? comingUp[0]
    const nextIsToday = !!nextSession && isToday(nextSession)
    const otherToday = bookedToday
        .filter((e) => e !== nextSession)
        .sort((a, b) => Number(isOver(a)) - Number(isOver(b)))
    const laterUpcoming = comingUp.filter((e) => e !== nextSession)
    const { groups, counts } = groupRequests([], rescheduleRequests, now, "all")
    const roomMode = roomState(room, MAX_USERS)
    // The calendar rows carry a client id but no npub, so a name exists only once the same client
    // also has a reschedule request; otherwise the row cannot say who it is with.
    const sessionName = (e: BookingResponse) =>
        e.client_id != null && clientNames[e.client_id] ? clientLabel(clientNames[e.client_id], null) : 'Client consultation'
    const todayRow = (e: BookingResponse, i: number) => {
        const w = slotWhen(e.start_time, e.end_time, now)
        const over = isOver(e)
        return (
            <Box
                key={e.id}
                data-testid="today-row"
                sx={{ display: "flex", alignItems: "center", gap: 1.75, px: 2, py: 1.5, borderTop: i ? "1px solid" : 0, borderColor: "divider", color: over ? "text.secondary" : "text.primary" }}
            >
                <Typography sx={{ width: 76, flexShrink: 0, fontFamily: '"DM Mono", monospace', fontSize: 14, color: "inherit" }}>
                    {w.time.split(" – ")[0]}
                </Typography>
                <Box sx={{ minWidth: 0, flex: 1 }}>
                    <Typography sx={{ fontWeight: 600, overflowWrap: "anywhere", color: "inherit" }}>{sessionName(e)}</Typography>
                    <Typography variant="body2" color="text.secondary">{w.time}</Typography>
                </Box>
                {over && <Typography component="span" sx={{ fontSize: 12, fontWeight: 600, flexShrink: 0 }}>Ended</Typography>}
            </Box>
        )
    }
    const joinSession = () => {
        if (!room) return
        if (readAlwaysShowPreference()) setPreviewOpen(true)
        else navigate(`/session/${room.room_id.toString()}?role=admin`)
    }


    if (isLawyer === false) {
        return (
            <Box sx={{ minHeight: "100vh", bgcolor: "background.default", display: "flex", flexDirection: "column" }}>
                <Box sx={{ flex: 1, overflowY: "auto", py: 4 }}>
                    <Container maxWidth="sm">
                        <Alert severity="warning" sx={{ mb: 3 }}>
                            Your account isn't verified as a lawyer yet, so the dashboard isn't available.
                            Complete verification to get access.
                        </Alert>
                        <Button
                            variant="contained"
                            fullWidth
                            onClick={() => sheet.open("/profile", { openVerificationTab: true })}
                        >
                            Go to Verification
                        </Button>
                    </Container>
                </Box>
            </Box>
        )
    }

    const sectionHeading = {
        fontFamily: '"Cormorant Garamond", serif', fontSize: "1.5rem", fontWeight: 500, lineHeight: 1.2,
    } as const
    const panelSx = {
        borderRadius: "12px", bgcolor: "background.paper", border: "1px solid", borderColor: "divider", overflow: "hidden",
    } as const
    const overline = {
        fontSize: 12, fontWeight: 600, letterSpacing: "0.08em", textTransform: "uppercase", color: "text.secondary",
    } as const

    // Inside the app the room is a row under its heading, like the phone app's lists; the website
    // keeps its tinted card.
    const roomCard = (flat = false) => {
        if (roomLoading) return flat ? <EmbedRowSkeletons count={1} /> : <Skeleton variant="rounded" height={100} sx={{ borderRadius: "12px" }} />
        if (!room || roomMode === "none") return null
        const occupied = roomMode === "occupied"
        const full = roomMode === "full"
        const guestLink = (
            <GuestLinkDialog open={guestLinkOpen} onClose={() => setGuestLinkOpen(false)} />
        )
        if (flat) {
            const title = full ? `Room ${room.room_id} is full`
                : occupied ? `A client is in Room ${room.room_id}`
                : `Room ${room.room_id} is empty`
            return (
                <Box sx={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 1.5, minHeight: 56, py: 1 }}>
                    <Box sx={embedMedallionSx}>
                        <Box sx={(t) => ({
                            width: 10, height: 10, borderRadius: "50%", flexShrink: 0,
                            bgcolor: occupied ? "success.main" : "text.secondary",
                            ...(occupied && {
                                "@keyframes livePulse": {
                                    "0%": { boxShadow: `0 0 0 0 ${alpha(t.palette.success.main, 0.45)}` },
                                    "70%": { boxShadow: `0 0 0 9px ${alpha(t.palette.success.main, 0)}` },
                                    "100%": { boxShadow: `0 0 0 0 ${alpha(t.palette.success.main, 0)}` },
                                },
                                animation: "livePulse 1.8s ease-out infinite",
                            }),
                        })} />
                    </Box>
                    <Box sx={{ flex: "1 1 120px", minWidth: 0 }}>
                        <Typography sx={{ fontWeight: 600 }}>{title}</Typography>
                        <Typography variant="body2" color="text.secondary">{room.user_count} of {MAX_USERS} people</Typography>
                    </Box>
                    {/* Inside the app the room opens from its Dashboard: this frame has no camera, and the
                        app's own room screen keeps the call going in the background. */}
                    <Typography variant="body2" sx={{ flexBasis: "100%", fontWeight: 600 }}>Open your room from your Dashboard.</Typography>
                    <Button variant="text" onClick={() => setGuestLinkOpen(true)} sx={{ minHeight: 44, textTransform: "none" }}>
                        Guest link
                    </Button>
                    {guestLink}
                </Box>
            )
        }
        const seatColor = full ? "warning.main" : "success.main"
        const status = full ? "Full" : occupied ? "A client is here" : "Empty"
        return (
            <Box sx={(t) => ({
                display: "flex", flexDirection: "column", gap: 0.75, px: 2.25, py: 2, borderRadius: "12px",
                border: "1px solid",
                bgcolor: occupied ? alpha(t.palette.success.main, 0.08) : "background.paper",
                borderColor: occupied ? alpha(t.palette.success.main, 0.45) : "divider",
            })}>
                <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", height: 20 }}>
                    <Typography sx={{ ...overline, fontSize: 11, letterSpacing: "0.12em" }}>Your room</Typography>
                    {/* Negative margins keep the 44px touch target without making the header row taller. */}
                    <Button
                        variant="text"
                        onClick={() => setGuestLinkOpen(true)}
                        startIcon={<LinkRoundedIcon sx={{ fontSize: "16px !important" }} />}
                        sx={(t) => ({
                            minHeight: 44, my: -1.5, mr: -1.25, px: 1.25, textTransform: "none", fontSize: 13, fontWeight: 500,
                            color: alpha(t.palette.text.primary, 0.85),
                            "& .MuiButton-startIcon": { mr: 0.75 },
                        })}
                    >
                        Guest link
                    </Button>
                </Box>
                <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 2 }}>
                    <Box sx={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 0.75 }}>
                        <Typography noWrap sx={{ fontFamily: sectionHeading.fontFamily, fontSize: 30, fontWeight: 600, lineHeight: 1 }}>
                            Room {room.room_id}
                        </Typography>
                        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                            <Box role="img" aria-label={`${room.user_count} of ${MAX_USERS} people`} sx={{ display: "flex", gap: 0.25 }}>
                                {Array.from({ length: MAX_USERS }, (_, i) => i < room.user_count
                                    ? <PersonRoundedIcon key={i} sx={{ fontSize: 16, color: seatColor }} />
                                    : <PersonOutlineRoundedIcon key={i} sx={{ fontSize: 16, color: "text.disabled" }} />)}
                            </Box>
                            <Typography variant="body2" sx={{ fontSize: 13, color: full ? "warning.main" : occupied ? "success.main" : "text.secondary" }}>
                                {status}
                            </Typography>
                        </Box>
                    </Box>
                    {full ? (
                        <Button variant="outlined" disabled sx={{ minHeight: 44, px: 2.75, flexShrink: 0, textTransform: "none", fontWeight: 600 }}>Full</Button>
                    ) : (
                        <Button
                            variant="contained"
                            onClick={joinSession}
                            sx={{ minHeight: 44, px: 2.75, flexShrink: 0, textTransform: "none", fontWeight: 600 }}
                        >
                            {occupied ? "Join session" : "Open room"}
                        </Button>
                    )}
                </Box>
                {guestLink}
            </Box>
        )
    }

    const requestRow = (item: RequestItem, passed: boolean) => {
        const d = item.data
        const name = clientLabel(d.client_id != null ? clientNames[d.client_id] : undefined, d.client_npub)
        const named = d.client_id != null && !!clientNames[d.client_id] && !clientNames[d.client_id].startsWith("npub1")
        const isBooking = item.kind === "booking"
        const first = isBooking
            ? slotWhen(item.data.start_time, item.data.end_time, now)
            : slotWhen(item.data.current_start_time, item.data.current_end_time, now)
        const moved = item.kind === "reschedule"
            ? slotWhen(item.data.requested_start_time, item.data.requested_end_time, now)
            : null
        return (
            <Box
                key={`${item.kind}-${d.id}`}
                sx={{ display: "flex", flexWrap: item.kind === "reschedule" ? { xs: "wrap", md: "nowrap" } : "wrap", alignItems: "center", gap: "12px 16px", px: 2.25, py: 1.75, borderTop: "1px solid", borderColor: "divider" }}
            >
                <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, flex: "1 1 220px", minWidth: 0 }}>
                    {named
                        ? <InitialsAvatar name={name} size={40} />
                        : (
                            <Avatar sx={{ width: 40, height: 40, bgcolor: "action.hover", color: "text.secondary" }}>
                                <PersonOutlinedIcon fontSize="small" />
                            </Avatar>
                        )}
                    <Box sx={{ minWidth: 0 }}>
                        <Typography sx={{ fontWeight: 600, overflowWrap: "anywhere", ...(!named && { fontFamily: '"DM Mono", monospace', fontSize: 13 }) }}>
                            {name}
                        </Typography>
                        <Typography variant="body2" sx={{ display: { xs: "none", md: "block" }, color: "text.secondary" }}>
                            {isBooking ? "Booking request" : "Reschedule request"}
                        </Typography>
                        <Typography variant="body2" sx={{ display: { xs: "block", md: "none" }, color: passed ? "error.main" : "text.secondary" }}>
                            {moved ? `Move to ${moved.day} · ${moved.time}` : `${first.day} · ${first.time}`}
                        </Typography>
                        {d.reason && (
                            <Typography variant="caption" color="text.secondary" sx={{ display: "block", overflowWrap: "anywhere" }}>
                                “{d.reason}”
                            </Typography>
                        )}
                    </Box>
                </Box>
                <Box sx={{ display: { xs: "none", md: "block" }, flex: item.kind === "reschedule" ? "0 0 auto" : "1 1 200px", minWidth: 0 }}>
                    {item.kind === "reschedule" ? (
                        <SlotMove
                            from={{ start: item.data.current_start_time, end: item.data.current_end_time }}
                            to={{ start: item.data.requested_start_time, end: item.data.requested_end_time }}
                        />
                    ) : (
                        <>
                            <Typography variant="body2" sx={{ fontWeight: 600, color: passed ? "error.main" : "text.primary" }}>{first.day}</Typography>
                            <Typography variant="body2" color="text.secondary">{first.time}</Typography>
                        </>
                    )}
                </Box>
                <Box sx={{ display: "flex", alignItems: "center", gap: 1, flex: { xs: "1 1 100%", md: "0 0 auto" } }}>
                    {item.kind === "reschedule" && (
                        <RescheduleActionButtons
                            requestId={item.data.id}
                            quiet
                            stretch={isMobile}
                            onActed={() => setRescheduleRequests((prev) => prev.filter((x) => x.id !== item.data.id))}
                        />
                    )}
                </Box>
            </Box>
        )
    }

    const embedPill = (label: string, tone: "warning.main" | "error.main" | "info.main") => (
        <Box component="span" sx={embedPillSx(tone)}>{label}</Box>
    )

    const embedRequestCard = (item: RequestItem, passed: boolean) => {
        const d = item.data
        const label = clientLabel(d.client_id != null ? clientNames[d.client_id] : undefined, d.client_npub)
        const isBooking = item.kind === "booking"
        const when = item.kind === "booking"
            ? slotWhen(item.data.start_time, item.data.end_time, now)
            : slotWhen(item.data.requested_start_time, item.data.requested_end_time, now)
        const head = (
            <>
                <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, width: "100%" }}>
                    <Box sx={{ flex: 1, minWidth: 0, textAlign: "left" }}>
                        <Typography sx={{ fontSize: 15, fontWeight: 600, overflowWrap: "anywhere" }}>{label}</Typography>
                        <Typography sx={{ fontSize: 13, color: "text.secondary" }}>
                            {isBooking ? "" : "Move to "}{when.day} · {when.time}
                        </Typography>
                    </Box>
                    {passed ? embedPill("Date passed", "error.main") : embedPill("Reschedule", "info.main")}
                </Box>
                {d.reason && (
                    <Typography sx={{ fontSize: 14, textAlign: "left", overflowWrap: "anywhere" }}>{d.reason}</Typography>
                )}
            </>
        )
        return (
            <Box
                key={`${item.kind}-${d.id}`}
                data-testid="request-card"
                sx={[embedCardSx, { display: "grid", gap: 1.5 }]}
            >
                {head}
                {item.kind === "reschedule" && (
                    <RescheduleActionButtons
                        requestId={item.data.id}
                        stretch
                        onActed={() => setRescheduleRequests((prev) => prev.filter((x) => x.id !== item.data.id))}
                    />
                )}
            </Box>
        )
    }

    if (embedded) {
        const cards = groups.flatMap((g) => g.items.map((item) => embedRequestCard(item, g.key === "passed")))
        const requestPages = Math.max(1, Math.ceil(cards.length / EMBED_PAGE_SIZE))
        // Accepting or declining shrinks the list and can leave the page past the end.
        const requestPage = Math.min(embedRequestPage, requestPages - 1)
        const noticeCount = data?.length ?? 0
        const countLine = `${counts.all} pending · ${bookedToday.length} today · ${noticeCount} ${noticeCount === 1 ? "notice" : "notices"}`
        return (
            <Box sx={{ bgcolor: "background.default", display: "flex", flexDirection: "column" }}>
                <Box sx={{ px: 2.5, pt: 2, pb: 5, display: "grid", gap: 2 }}>
                    <Box>
                        <Typography sx={[embedSubSx, { mt: 0 }]}>
                            {now.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}
                        </Typography>
                        <Typography component="h1" sx={[embedTitleSx, { mt: 0.5 }]}>
                            {greeting(now.getHours())}, {name || <Skeleton component="span" width={100} sx={{ display: "inline-block" }} />}
                        </Typography>
                        <Typography data-testid="count-line" sx={embedSubSx}>{countLine}</Typography>
                    </Box>

                    <Box role="group" aria-label="Show" sx={{ display: "flex", gap: 1 }}>
                        {([["requests", "Requests"], ["calendar", "Calendar"]] as const).map(([key, label]) => (
                            <Button key={key} aria-pressed={embedTab === key} onClick={() => setEmbedTab(key)} sx={embedFilterSx(embedTab === key)}>
                                {label}
                            </Button>
                        ))}
                    </Box>

                    {embedTab === "calendar" ? (
                        <Suspense fallback={<Skeleton variant="rounded" height={320} />}>
                            <EmbedWeekCalendar
                                weekEvents={weekEvents}
                                clientNames={clientNames}
                                onOpenBooking={(slotId, reschedule) => sheet.open(`/admin/bookings/${slotId}`, reschedule ? { openReschedule: true } : undefined)}
                            />
                        </Suspense>
                    ) : requestsLoading ? (
                        <EmbedCardSkeletons count={2} height={152} />
                    ) : cards.length === 0 ? (
                        <Box sx={embedEmptySx}>You&apos;re all caught up.</Box>
                    ) : (
                        <>
                            {cards.slice(requestPage * EMBED_PAGE_SIZE, (requestPage + 1) * EMBED_PAGE_SIZE)}
                            <PhonePager page={requestPage} pageCount={requestPages} onChange={setEmbedRequestPage} />
                        </>
                    )}

                    <Box component="section">
                        <Typography component="h2" sx={embedSectionSx}>Your room</Typography>
                        {roomCard(true)}
                        {!roomLoading && !room && <Typography sx={{ fontSize: 13, color: "text.secondary", py: 1 }}>No room assigned yet.</Typography>}
                    </Box>

                    {!dataLoading && data && data.length > 0 && (
                        <Box component="section">
                            <Typography component="h2" sx={embedSectionSx}>Notices</Typography>
                            <Box sx={embedRowsSx}>
                                {data.map((item, index) => (
                                    <Box key={index} sx={[embedRowSx, { display: "block" }]}>
                                        <Typography sx={{ fontSize: 15, fontWeight: 500 }}>{item.ticket_number}</Typography>
                                        <Typography sx={{ fontSize: 13, color: "text.secondary" }}>{item.name}</Typography>
                                        <Typography sx={{ fontSize: 13, color: "text.secondary" }}>{item.description}</Typography>
                                        <Typography sx={{ fontSize: 13, color: "text.secondary" }}>{item.created_at}</Typography>
                                    </Box>
                                ))}
                            </Box>
                        </Box>
                    )}

                </Box>
                {sheet.element}
            </Box>
        )
    }

    return (
        <Box sx={{ minHeight: "100vh", bgcolor: "background.default", display: "flex", flexDirection: "column" }}>
            <Box sx={{ flex: 1, overflowY: "auto" }}>
                <Container maxWidth={false} sx={{ maxWidth: 1240, py: { xs: 2.5, md: 4 } }}>

                    <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontSize: { xs: "1.75rem", md: "2.25rem" }, letterSpacing: "0.01em", lineHeight: 1.1, overflowWrap: "anywhere" }}>
                        {greeting(now.getHours())}, {name || <Skeleton component="span" width={100} sx={{ display: "inline-block" }} />}
                    </Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ mt: 1, letterSpacing: "0.03em" }}>
                        {now.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
                        {" · "}
                        {now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                    </Typography>

                    {/* Summary strip. On a phone only the room card stays: the other two counts
                        are already the tab labels right below it. */}
                    <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", md: "repeat(3, minmax(0, 1fr))" }, gap: 1.5, mt: 2.75 }}>
                        {roomCard()}
                        <Box sx={{ display: { xs: "none", md: "block" }, px: 2, py: 1.75, borderRadius: "12px", bgcolor: "background.paper", border: "1px solid", borderColor: "divider" }}>
                            <Typography sx={overline}>Today</Typography>
                            <Typography sx={{ mt: 0.25 }}>
                                <Box component="span" sx={{ fontSize: 22, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{bookedToday.length}</Box>
                                {bookedToday.length === 1 ? " session" : " sessions"}
                            </Typography>
                            <Typography
                                variant="body2"
                                color="text.secondary"
                                sx={nextToday || comingUp[0] ? (t) => ({ fontWeight: 600, color: t.palette.mode === "dark" ? "text.primary" : "primary.dark" }) : undefined}
                            >
                                {nextToday
                                    ? `Next: ${slotWhen(nextToday.start_time, nextToday.end_time, now).time.split(" – ")[0]}`
                                    : comingUp[0]
                                        ? (() => {
                                            const w = slotWhen(comingUp[0].start_time, comingUp[0].end_time, now)
                                            return `Next: ${w.day}, ${w.time.split(" – ")[0]}`
                                        })()
                                        : "Nothing else today"}
                            </Typography>
                        </Box>
                        <Box sx={{ display: { xs: "none", md: "block" }, px: 2, py: 1.75, borderRadius: "12px", bgcolor: "background.paper", border: "1px solid", borderColor: "divider" }}>
                            <Typography sx={overline}>Needs a decision</Typography>
                            <Typography sx={{ mt: 0.25 }}>
                                <Box component="span" sx={{ fontSize: 22, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{counts.all}</Box>
                                {counts.all === 1 ? " request" : " requests"}
                            </Typography>
                            <Typography variant="body2" sx={{ color: counts.passed > 0 ? "error.main" : "text.secondary" }}>
                                {counts.passed > 0
                                    ? `${counts.passed} ${counts.passed === 1 ? "has" : "have"} a date that has passed`
                                    : "Nothing overdue"}
                            </Typography>
                        </Box>
                    </Box>

                    <Box
                        role="group"
                        aria-label="Show"
                        sx={{ display: { xs: "grid", md: "none" }, gridTemplateColumns: "1fr 1fr", gap: 0.5, p: 0.5, mt: 2, borderRadius: "12px", bgcolor: "brand.surface2" }}
                    >
                        {([["decisions", `Decisions · ${counts.all}`], ["schedule", `Schedule · ${bookedToday.length + comingUp.length}`]] as const).map(([key, label]) => (
                            <Button
                                key={key}
                                aria-pressed={phoneTab === key}
                                onClick={() => setPhoneTab(key)}
                                sx={{
                                    minHeight: 44, borderRadius: "9px", textTransform: "none", fontWeight: 600, color: "text.primary", gap: 0.75,
                                    bgcolor: phoneTab === key ? "background.paper" : "transparent",
                                    boxShadow: phoneTab === key ? 1 : 0,
                                    "&:hover": { bgcolor: phoneTab === key ? "background.paper" : "action.hover" },
                                }}
                            >
                                {label}
                                {key === "schedule" && nextSession && (
                                    <Box aria-hidden="true" sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: "primary.main" }} />
                                )}
                            </Button>
                        ))}
                    </Box>

                    <Box
                        data-testid="dashboard-body"
                        data-phone-tab={phoneTab}
                        sx={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", gap: 4, mt: { xs: 2.5, md: 3.5 } }}
                    >

                        <Box sx={{ display: { xs: phoneTab === "decisions" ? "block" : "none", md: "block" }, flex: "999 1 600px", minWidth: 0 }}>
                            <Box sx={{ display: "flex", alignItems: "center", gap: 1.5 }}>
                                <Typography component="h2" sx={sectionHeading}>Needs your decision</Typography>
                                <Box sx={{ flex: 1, height: "1px", bgcolor: "divider" }} />
                            </Box>
                            {requestsLoading ? (
                                <Skeleton variant="rounded" height={120} sx={{ mt: 1.75, borderRadius: "12px" }} />
                            ) : groups.length === 0 ? (
                                <Typography variant="body2" color="text.disabled" sx={{ mt: 2 }}>You&apos;re all caught up.</Typography>
                            ) : (
                                <Box sx={{ ...panelSx, mt: 1.75 }}>
                                    {groups.map((g, i) => (
                                        <Box key={g.key} data-group={g.key}>
                                            <Box sx={(t) => ({ px: 2.25, py: 1.25, bgcolor: alpha(t.palette.text.primary, 0.035), borderTop: i ? "1px solid" : 0, borderColor: "divider" })}>
                                                <Typography sx={{ ...overline, fontWeight: 700, color: g.key === "passed" ? "error.main" : "text.secondary" }}>
                                                    {g.label} · {g.items.length}
                                                </Typography>
                                            </Box>
                                            {g.items.map((item) => requestRow(item, g.key === "passed"))}
                                        </Box>
                                    ))}
                                </Box>
                            )}
                        </Box>

                        <Box sx={{ display: { xs: phoneTab === "schedule" ? "block" : "none", md: "block" }, flex: "1 1 320px", minWidth: 0 }}>
                            <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, mb: 1.5 }}>
                                <Typography component="h2" sx={sectionHeading}>Today</Typography>
                                <Box sx={{ flex: 1, height: "1px", bgcolor: "divider" }} />
                                <Typography
                                    component="button"
                                    variant="caption"
                                    onClick={() => sheet.open("/admin/calendar")}
                                    sx={{ background: "none", border: 0, p: 0, py: 1.25, color: "primary.main", fontWeight: 600, letterSpacing: "0.03em", cursor: "pointer" }}
                                >
                                    Full calendar &rsaquo;
                                </Typography>
                            </Box>
                            {!nextIsToday && (
                                bookedToday.length === 0 && nextSession ? (
                                    <Typography variant="body2" color="text.secondary">No sessions today</Typography>
                                ) : (
                                    <Box sx={panelSx}>
                                        {bookedToday.length === 0 ? (
                                            <Typography variant="body2" color="text.disabled" sx={{ px: 2, py: 1.75 }}>No sessions today.</Typography>
                                        ) : bookedToday.map(todayRow)}
                                    </Box>
                                )
                            )}

                            {nextSession && (
                                <NextSessionCard
                                    booking={nextSession}
                                    clientName={sessionName(nextSession)}
                                    now={now}
                                    onOpen={() => sheet.open(`/admin/bookings/${nextSession.id}`)}
                                    onReschedule={() => sheet.open(`/admin/bookings/${nextSession.id}`, { openReschedule: true })}
                                />
                            )}

                            {nextIsToday && otherToday.length > 0 && (<>
                                <Typography sx={{ ...overline, mt: 3, mb: 1.25 }}>Also today</Typography>
                                <Box sx={panelSx}>{otherToday.map(todayRow)}</Box>
                            </>)}

                            {(!nextSession || laterUpcoming.length > 0) && (<>
                            <Typography sx={{ ...overline, mt: 3, mb: 1.25 }}>Coming up</Typography>
                            <Box sx={panelSx}>
                                {laterUpcoming.length === 0 ? (
                                    <Typography variant="body2" color="text.disabled" sx={{ px: 2, py: 1.75 }}>Nothing booked yet.</Typography>
                                ) : laterUpcoming.map((e, i) => {
                                    const w = slotWhen(e.start_time, e.end_time, now)
                                    return (
                                        <Box key={e.id} sx={{ px: 2, py: 1.5, borderTop: i ? "1px solid" : 0, borderColor: "divider" }}>
                                            <Typography sx={{ fontWeight: 600, fontSize: 14 }}>{w.day}</Typography>
                                            <Typography variant="body2" color="text.secondary">{w.time}</Typography>
                                            <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>{sessionName(e)}</Typography>
                                        </Box>
                                    )
                                })}
                            </Box>
                            </>)}
                        </Box>
                    </Box>

                    {/* Data tickets — kept, folded into new layout */}
                    {!dataLoading && data && data.length > 0 && (
                        <Box sx={{ mt: 3.5 }}>
                            <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontSize: "1.3rem", fontWeight: 500, mb: 1.75 }}>Notices</Typography>
                            <Box sx={{ display: "flex", overflowX: "auto", gap: 2 }}>
                                {data.map((item, index) => (
                                    <Card key={index} sx={{ minWidth: 240, flex: "0 0 auto" }}>
                                        <CardContent>
                                            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{item.ticket_number}</Typography>
                                            <Typography variant="body2" color="text.secondary">{item.name}</Typography>
                                            <Typography variant="body2" color="text.secondary">{item.description}</Typography>
                                            <Typography variant="caption" color="text.secondary">{item.created_at}</Typography>
                                        </CardContent>
                                    </Card>
                                ))}
                            </Box>
                        </Box>
                    )}

                    {room && (
                        <JoinSessionPreview
                            open={previewOpen}
                            room={room.room_id.toString()}
                            counterpartName={room.host}
                            viewerRole="lawyer"
                            onClose={() => setPreviewOpen(false)}
                        />
                    )}

                    {!roomLoading && !room && (
                        <Alert severity="info" sx={{ mt: 3.5 }}>No room assigned yet.</Alert>
                    )}
                </Container>
            </Box>
            {sheet.element}
        </Box>
    )
}

export default AdminMain
