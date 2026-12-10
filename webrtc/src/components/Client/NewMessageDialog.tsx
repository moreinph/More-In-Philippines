// The New message picker lists approved lawyers and shows the chosen one's profile before a chat
// starts. This runs when a client or lawyer presses New on their Messages page. When it fails
// they see "Couldn't load lawyers", an empty list, or an error after pressing Start chat.
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  Alert, alpha, Avatar, Box, Button, ButtonBase, Chip, CircularProgress, Dialog, IconButton,
  InputAdornment, Skeleton, Stack, TextField, Typography, useMediaQuery, useTheme,
} from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import CloseIcon from "@mui/icons-material/Close";
import SearchIcon from "@mui/icons-material/Search";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import PersonOutlineIcon from "@mui/icons-material/PersonOutlined";
import api from "../Utils/apiClient";
import { convertToHex, fetchMetadataMany, resolveDisplayName, sanitizeBio } from "../Utils/NostrUtilsGlobal";
import { directoryLawyerName, legalNameOf, shortNpub } from "../Utils/npubDisplay";
import { chatEncryptionLabel } from "../Utils/chatEncryptionLabel";
import { useProductName } from "../States/BrandingState";
import { CHAT_TRANSPORT } from "../../config/api";
import { lawyerLocation } from "./Lawyers/lawyerLocation";
import type { Lawyer } from "./Lawyers/LawyerCard";

interface LawyerApiRow {
  id: number;
  npub: string;
  specialization?: string[] | null;
  has_badge?: boolean;
  nostr_display_name?: string | null;
  verified_name?: string | null;
  years_of_practice?: number | null;
}

interface LawyerDirectoryPage {
  items: LawyerApiRow[];
  total: number;
}

interface LawyerOption {
  npub: string;
  name: string;
  /** False while `name` is only the shortened key. */
  named: boolean;
  /** Set when the directory has a legal name: a relay profile name never replaces it. */
  legalName?: string;
  picture: string | null;
  areas: string[];
  hasBadge: boolean;
  yearsOfPractice: number | null;
  /** Bio and place come from the relay profile, so both stay empty until it answers. */
  about: string;
  location: string;
}

const AVATAR = 36;
/** The directory's largest page (`LAWYER_PAGE_MAX` in database_query.rs). */
const LAWYER_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 300;
const PREVIEW_AVATAR = 72;
const LIST_WIDTH = 340;
const MAX_AREAS = 2;

// A bad `practicing_since` makes the server send a negative or fractional number; showing "-3
// years" is worse than showing nothing.
const validYears = (n: number | null | undefined): number | null =>
  typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;

function toOption(l: LawyerApiRow): LawyerOption {
  const name = directoryLawyerName(l);
  return {
    npub: l.npub,
    name,
    named: name !== shortNpub(l.npub),
    legalName: legalNameOf(l),
    picture: null,
    areas: l.specialization ?? [],
    hasBadge: !!l.has_badge,
    yearsOfPractice: validYears(l.years_of_practice),
    about: "",
    location: "",
  };
}

const namedFirst = (a: LawyerOption, b: LawyerOption) =>
  Number(b.named) - Number(a.named) || (a.named && b.named ? a.name.localeCompare(b.name) : 0);

function areasLine(areas: string[]): string {
  const more = areas.length - MAX_AREAS;
  return [...areas.slice(0, MAX_AREAS), ...(more > 0 ? [`+${more}`] : [])].join(" · ");
}

function yearsLabel(n: number): string {
  if (n === 0) return "Less than a year";
  return n === 1 ? "1 year" : `${n} years`;
}

function LawyerRow({ lawyer, selected, disabled, onSelect }: {
  lawyer: LawyerOption;
  selected: boolean;
  disabled: boolean;
  onSelect: (npub: string) => void;
}) {
  const productName = useProductName();
  return (
    <ButtonBase
      focusRipple
      disabled={disabled}
      aria-pressed={selected}
      onClick={() => onSelect(lawyer.npub)}
      sx={{
        width: "100%", minHeight: 56, justifyContent: "flex-start", gap: 1.5, textAlign: "left",
        px: 1.25, py: 0.75, borderRadius: 2,
        border: "1px solid",
        borderColor: selected ? (t) => alpha(t.palette.primary.main, 0.35) : "transparent",
        bgcolor: selected ? (t) => alpha(t.palette.primary.main, 0.1) : "transparent",
        opacity: disabled && !selected ? 0.5 : 1,
        transition: "background-color 140ms ease, border-color 140ms ease",
        "&:hover, &.Mui-focusVisible": {
          bgcolor: selected ? (t) => alpha(t.palette.primary.main, 0.1) : "action.hover",
        },
        "@media (prefers-reduced-motion: reduce)": { transition: "none" },
      }}
    >
      <Avatar
        src={lawyer.picture ?? undefined}
        alt=""
        sx={{
          width: AVATAR, height: AVATAR, fontSize: "0.9rem", fontWeight: 600, flexShrink: 0,
          bgcolor: (t) => alpha(t.palette.primary.main, 0.12), color: "primary.main",
        }}
      >
        {lawyer.named ? lawyer.name.charAt(0).toUpperCase() : <PersonOutlineIcon fontSize="small" />}
      </Avatar>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography
          noWrap
          sx={{
            fontSize: "0.9rem",
            fontWeight: lawyer.named ? 700 : 500,
            color: lawyer.named ? "text.primary" : "text.secondary",
          }}
        >
          {lawyer.name}
        </Typography>
        {lawyer.areas.length > 0 && (
          <Typography variant="caption" color="text.secondary" noWrap sx={{ display: "block" }}>
            {areasLine(lawyer.areas)}
          </Typography>
        )}
      </Box>
      {lawyer.hasBadge && (
        <Box component="img" src="/badges/badge.svg" alt={`Certified by ${productName}`} sx={{ width: 18, height: 18, flexShrink: 0 }} />
      )}
    </ButtonBase>
  );
}

function EncryptionNote() {
  return (
    <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", color: "text.secondary" }}>
      <LockOutlinedIcon sx={{ fontSize: 14 }} />
      <Typography variant="caption">{chatEncryptionLabel(CHAT_TRANSPORT).caption}</Typography>
    </Stack>
  );
}

function PreviewPlaceholder() {
  return (
    <Stack spacing={1.5} sx={{ flex: 1, alignItems: "center", justifyContent: "center", px: 4, textAlign: "center" }}>
      <Typography color="text.secondary">Pick a lawyer to see their profile.</Typography>
      <EncryptionNote />
    </Stack>
  );
}

function LawyerPreview({ lawyer, startingNpub, onStart, headingRef }: {
  lawyer: LawyerOption;
  startingNpub: string | null;
  onStart: (npub: string) => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const productName = useProductName();
  const fields: [string, string][] = [];
  if (lawyer.yearsOfPractice !== null) fields.push(["Years in practice", yearsLabel(lawyer.yearsOfPractice)]);
  if (lawyer.location) fields.push(["Location", lawyer.location]);
  if (lawyer.about) fields.push(["About", lawyer.about]);
  const starting = startingNpub === lawyer.npub;

  return (
    <>
      <Box sx={{ flex: 1, minHeight: 0, overflowY: "auto", px: { xs: 3, sm: 5 }, py: 1 }}>
        <Stack direction="row" spacing={2.25} sx={{ alignItems: "center" }}>
          <Avatar
            src={lawyer.picture ?? undefined}
            alt=""
            sx={{
              width: PREVIEW_AVATAR, height: PREVIEW_AVATAR, fontSize: "1.9rem", fontWeight: 600, flexShrink: 0,
              bgcolor: (t) => alpha(t.palette.primary.main, 0.12), color: "primary.main",
            }}
          >
            {lawyer.named ? lawyer.name.charAt(0).toUpperCase() : <PersonOutlineIcon fontSize="large" />}
          </Avatar>
          <Box sx={{ minWidth: 0 }}>
            <Typography
              ref={headingRef}
              component="h3"
              variant="h5"
              tabIndex={-1}
              sx={{ fontWeight: 600, wordBreak: "break-word", outline: "none" }}
            >
              {lawyer.name}
            </Typography>
            {lawyer.hasBadge && (
              <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", mt: 0.5 }}>
                <Box component="img" src="/badges/badge.svg" alt="" sx={{ width: 16, height: 16 }} />
                <Typography variant="body2" color="text.secondary">Certified by {productName}</Typography>
              </Stack>
            )}
          </Box>
        </Stack>

        {lawyer.areas.length > 0 && (
          <Stack direction="row" useFlexGap sx={{ flexWrap: "wrap", gap: 1, mt: 2.5 }}>
            {lawyer.areas.map((a) => <Chip key={a} label={a} size="small" />)}
          </Stack>
        )}

        {fields.length > 0 ? (
          <Box
            sx={{
              mt: 2.5, p: 2, border: "1px solid", borderColor: "divider", borderRadius: 2,
              display: "grid", gap: 1.75,
              gridTemplateColumns: { xs: "1fr", sm: "repeat(2, minmax(0, 1fr))" },
            }}
          >
            {fields.map(([label, value]) => (
              <Box key={label} sx={label === "About" ? { gridColumn: "1 / -1" } : undefined}>
                <Typography variant="overline" color="text.secondary" sx={{ display: "block", lineHeight: 1.6 }}>
                  {label}
                </Typography>
                <Typography
                  variant="body2"
                  sx={label === "About"
                    ? { display: "-webkit-box", WebkitLineClamp: 4, WebkitBoxOrient: "vertical", overflow: "hidden", wordBreak: "break-word" }
                    : undefined}
                >
                  {value}
                </Typography>
              </Box>
            ))}
          </Box>
        ) : (
          <Typography variant="body2" color="text.secondary" sx={{ mt: 2.5 }}>
            This lawyer hasn't added profile details yet.
          </Typography>
        )}
      </Box>

      <Stack
        direction="row"
        spacing={2}
        sx={{ alignItems: "center", justifyContent: "space-between", px: { xs: 3, sm: 5 }, py: 1.75 }}
      >
        <EncryptionNote />
        <Button
          variant="contained"
          aria-label="Start chat"
          disabled={startingNpub !== null}
          onClick={() => onStart(lawyer.npub)}
          // 44px on a phone, where it is tapped; 36px with a pointer.
          sx={{ minWidth: 104, height: { xs: 44, sm: 36 }, px: 2.25, textTransform: "none", fontWeight: 600 }}
        >
          {starting ? <CircularProgress size={18} color="inherit" /> : "Start chat"}
        </Button>
      </Stack>
    </>
  );
}

/**
 * The "New message → Choose a lawyer" picker on the client's and the lawyer's Messages pages.
 * A searchable list of approved lawyers sits beside the chosen lawyer's profile; Start chat calls
 * `onPick`, which opens or creates the chat. On a phone the two are separate screens. `startError`
 * is shown here because the picker stays open when opening the chat fails. `excludeNpub` keeps a
 * lawyer out of their own list.
 */
export default function NewMessageDialog({ open, onClose, onPick, startingNpub, startError, excludeNpub }: {
  open: boolean;
  onClose: () => void;
  onPick: (npub: string) => void;
  startingNpub: string | null;
  startError: string | null;
  excludeNpub?: string | null;
}) {
  const theme = useTheme();
  const fullScreen = useMediaQuery(theme.breakpoints.down("sm"));
  const [lawyers, setLawyers] = useState<LawyerOption[]>([]);
  const [phase, setPhase] = useState<"loading" | "error" | "ready">("loading");
  const [query, setQuery] = useState("");
  const [serverQuery, setServerQuery] = useState("");
  const [total, setTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedNpub, setSelectedNpub] = useState<string | null>(null);
  const loadedRef = useRef(false);
  const loadedQueryRef = useRef("");
  // Bumped by every fresh load, so a Load more answer for an older search is dropped.
  const generationRef = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setServerQuery(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  const enrich = useCallback(async (rows: LawyerApiRow[], stillWanted: () => boolean) => {
      // One batched lookup: a request per lawyer is refused by public relays.
      const hexByNpub = new Map<string, string>();
      for (const l of rows) {
        const hex = convertToHex(l.npub);
        if (hex) hexByNpub.set(l.npub, hex);
      }
      const profiles = await fetchMetadataMany([...hexByNpub.values()]).catch(() => null);
      if (!profiles || !stillWanted()) return;
      setLawyers((prev) =>
        prev.map((o) => {
          const meta = profiles.get(hexByNpub.get(o.npub) ?? "");
          if (!meta) return o;
          const name = resolveDisplayName(meta);
          // `Metadata.label` is typed as a string, but profiles publish the geocoder's object.
          const label: unknown = meta.label;
          const place = lawyerLocation({
            label: typeof label === "object" && label !== null ? (label as Lawyer["label"]) : undefined,
            address: meta.address,
          });
          return {
            ...o,
            name: o.legalName ? o.name : name ?? o.name,
            named: o.named || !!name,
            picture: meta.picture?.trim() || o.picture,
            about: sanitizeBio(meta.about).trim() || o.about,
            location: place || o.location,
          };
        }),
      );
  }, []);

  // One page at a time, searched on the server: a Host can create thousands of lawyers at once,
  // and the whole directory in one answer froze this dialog on phones.
  const fetchPage = useCallback(
    (offset: number, q: string) =>
      api.get<LawyerDirectoryPage>("/db_api/lawyers", {
        params: { limit: LAWYER_PAGE_SIZE, offset, ...(excludeNpub ? { exclude: excludeNpub } : {}), ...(q ? { q } : {}) },
      }),
    [excludeNpub],
  );

  const loadLawyers = useCallback(async (q: string = serverQuery) => {
    const generation = ++generationRef.current;
    const stillWanted = () => generation === generationRef.current;
    setPhase("loading");
    try {
      const { data } = await fetchPage(0, q);
      if (!stillWanted()) return;
      const rows = (data.items ?? []).filter((l) => l.npub);
      // Sorted once, here: names that arrive from Nostr below fill in without reordering, so a
      // row never moves out from under the pointer.
      setLawyers(rows.map(toOption).sort(namedFirst));
      setTotal(data.total ?? rows.length);
      setPhase("ready");
      loadedRef.current = rows.length > 0;
      loadedQueryRef.current = q;
      await enrich(rows, stillWanted);
    } catch {
      if (stillWanted()) setPhase("error");
    }
  }, [enrich, fetchPage, serverQuery]);

  const loadMore = async () => {
    const generation = generationRef.current;
    const stillWanted = () => generation === generationRef.current;
    setLoadingMore(true);
    try {
      const { data } = await fetchPage(lawyers.length, loadedQueryRef.current);
      if (!stillWanted()) return;
      const rows = (data.items ?? []).filter((l) => l.npub);
      setTotal(data.total ?? total);
      // Only the new page is sorted, so the rows already on screen stay where they are.
      setLawyers((prev) => {
        const have = new Set(prev.map((l) => l.npub));
        return [...prev, ...rows.map(toOption).filter((o) => !have.has(o.npub)).sort(namedFirst)];
      });
      await enrich(rows, stillWanted);
    } catch {
      // The rows already listed stay usable; the button stays for another try.
    } finally {
      setLoadingMore(false);
    }
  };

  // Refetched on every open until a non-empty roster arrives, so a lawyer approved while the
  // client was on this page still appears; a failed load is retried on the next open too.
  useEffect(() => {
    if (open && !loadedRef.current) void loadLawyers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // A new search goes to the server, which also finds lawyers no loaded page holds.
  useEffect(() => {
    if (open && phase !== "loading" && serverQuery !== loadedQueryRef.current) void loadLawyers(serverQuery);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverQuery]);

  const needle = query.trim().toLowerCase();
  const others = useMemo(() => lawyers.filter((l) => l.npub !== excludeNpub), [lawyers, excludeNpub]);
  const visible = useMemo(
    () => needle
      ? others.filter((l) => l.name.toLowerCase().includes(needle) || l.areas.some((a) => a.toLowerCase().includes(needle)))
      : others,
    [others, needle],
  );
  // Derived from what is listed, so a search that hides the chosen lawyer also clears the
  // preview instead of showing someone who is not in the list.
  const selected = useMemo(() => visible.find((l) => l.npub === selectedNpub) ?? null, [visible, selectedNpub]);
  const selectedKey = selected?.npub ?? null;

  // The preview replaces the list on a phone, so a screen reader would otherwise stay on a row
  // that is no longer there.
  useEffect(() => {
    if (fullScreen && selectedKey) headingRef.current?.focus();
  }, [fullScreen, selectedKey]);

  const showList = !fullScreen || !selected;
  const showPreview = !fullScreen || !!selected;
  const errorInList = fullScreen && !selected;
  const errorAlert = startError ? (
    <Alert severity="error" sx={{ mx: { xs: 3, sm: errorInList ? 3 : 5 }, mt: 1 }}>
      {startError}
    </Alert>
  ) : null;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullScreen={fullScreen}
      maxWidth="md"
      fullWidth
      aria-labelledby="new-message-title"
      slotProps={{
        paper: {
          sx: {
            borderRadius: fullScreen ? 0 : 2,
            // Fixed, so the dialog doesn't shrink and grow with every keystroke in the search.
            height: fullScreen ? undefined : "min(640px, 85vh)",
            display: "flex",
            flexDirection: "row",
            overflow: "hidden",
          },
        },
        transition: {
          onExited: () => {
            setQuery("");
            setSelectedNpub(null);
          },
        },
      }}
    >
      {showList && (
        <Box
          sx={{
            display: "flex",
            flexDirection: "column",
            minHeight: 0,
            // Not `brand.band` in light: that tan is saturated enough to turn the whole list pane
            // into a brown block, with a heavy selected row and washed-out avatars on top.
            bgcolor: theme.palette.mode === "dark" ? "brand.band" : "brand.card",
            ...(fullScreen
              ? { flex: 1 }
              : { width: LIST_WIDTH, flexShrink: 0, borderRight: "1px solid", borderColor: "divider" }),
          }}
        >
          <Box sx={{ px: 2.5, pt: 2.5, pb: 1.5 }}>
            <Stack direction="row" sx={{ alignItems: "flex-start" }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography variant="overline" color="primary.main" sx={{ display: "block", lineHeight: 1.6 }}>
                  New message
                </Typography>
                <Typography id="new-message-title" variant="h6" component="h2" sx={{ fontWeight: 600 }}>
                  Choose a lawyer
                </Typography>
              </Box>
              {fullScreen && (
                <IconButton aria-label="Close" onClick={onClose} edge="end" sx={{ mt: -0.5 }}>
                  <CloseIcon />
                </IconButton>
              )}
            </Stack>
            <TextField
              autoFocus
              fullWidth
              size="small"
              placeholder="Search by name or practice area"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              sx={{ mt: 1.75 }}
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <SearchIcon fontSize="small" />
                    </InputAdornment>
                  ),
                },
                htmlInput: { "aria-label": "Search lawyers" },
              }}
            />
          </Box>

          {errorInList && errorAlert}

          <Box sx={{ flex: 1, minHeight: 0, overflowY: "auto", px: 1.5, py: 1 }}>
            {phase === "loading" && (
              <Stack spacing={1} aria-hidden>
                {[0, 1, 2, 3, 4].map((i) => (
                  <Box key={i} sx={{ display: "flex", alignItems: "center", gap: 1.5, px: 1.25, py: 0.75 }}>
                    <Skeleton variant="circular" width={AVATAR} height={AVATAR} />
                    <Box sx={{ flex: 1 }}>
                      <Skeleton variant="text" width="55%" height={20} />
                      <Skeleton variant="text" width="35%" height={14} />
                    </Box>
                  </Box>
                ))}
              </Stack>
            )}

            {phase === "error" && (
              <Alert
                severity="error"
                action={
                  <Button size="small" color="error" onClick={() => void loadLawyers(serverQuery)}>
                    Retry
                  </Button>
                }
              >
                Couldn't load lawyers. Check your connection and try again.
              </Alert>
            )}

            {phase === "ready" && others.length === 0 && !loadedQueryRef.current && (
              <Typography variant="body2" color="text.secondary" sx={{ py: 3, textAlign: "center" }}>
                No lawyers are available to message right now.
              </Typography>
            )}

            {phase === "ready" && (others.length > 0 || !!loadedQueryRef.current) && visible.length === 0 && (
              <Typography variant="body2" color="text.secondary" sx={{ py: 3, textAlign: "center", wordBreak: "break-word" }}>
                No lawyers match "{query.trim()}".
              </Typography>
            )}

            {phase === "ready" && visible.length > 0 && (
              <Stack component="ul" spacing={0.25} sx={{ listStyle: "none", m: 0, p: 0 }}>
                {visible.map((l) => (
                  <li key={l.npub}>
                    <LawyerRow
                      lawyer={l}
                      selected={l.npub === selectedKey}
                      disabled={startingNpub !== null}
                      onSelect={setSelectedNpub}
                    />
                  </li>
                ))}
              </Stack>
            )}

            {phase === "ready" && lawyers.length < total && (
              <Box sx={{ display: "flex", justifyContent: "center", py: 1.5 }}>
                <Button size="small" variant="outlined" onClick={() => void loadMore()} disabled={loadingMore} sx={{ textTransform: "none" }}>
                  Load more lawyers
                </Button>
              </Box>
            )}
          </Box>
        </Box>
      )}

      {showPreview && (
        <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
          <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", px: 1.5, pt: 1.5, pb: 0.5 }}>
            {fullScreen && selected ? (
              <IconButton aria-label="Back to lawyers" onClick={() => setSelectedNpub(null)}>
                <ArrowBackIcon />
              </IconButton>
            ) : <span />}
            <IconButton aria-label="Close" onClick={onClose}>
              <CloseIcon />
            </IconButton>
          </Stack>

          {!errorInList && errorAlert}

          {selected ? (
            <LawyerPreview
              lawyer={selected}
              startingNpub={startingNpub}
              onStart={onPick}
              headingRef={headingRef}
            />
          ) : (
            <PreviewPlaceholder />
          )}
        </Box>
      )}
    </Dialog>
  );
}
