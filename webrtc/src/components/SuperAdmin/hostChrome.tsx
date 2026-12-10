import { Fragment } from "react";
import { Box, Button, IconButton, Typography } from "@mui/material";
import type { Theme } from "@mui/material";
import { alpha, darken, lighten } from "@mui/material/styles";
import AccessTimeIcon from "@mui/icons-material/AccessTime";
import CheckIcon from "@mui/icons-material/Check";
import CloseIcon from "@mui/icons-material/Close";
import ShieldOutlinedIcon from "@mui/icons-material/ShieldOutlined";

/**
 * Chrome shared by the Host Dashboard panes, extracted once each pattern had a second
 * consumer rather than up front. Every value here comes from the theme — the dashboard's
 * own tokens, not a private palette.
 */

const EYEBROW_SX = {
  fontSize: "0.55rem",
  letterSpacing: "0.18em",
  textTransform: "uppercase" as const,
  color: "text.secondary",
};

/**
 * A pane's title row.
 *
 * `inline` puts the eyebrow beside the title on one baseline and is the default: it is what
 * lets a queue's table start near the top of the viewport. Pages whose content is not a
 * queue (invites, permissions, badge) stack the eyebrow above instead.
 */
export function HostPageHeader({
  title,
  eyebrow,
  right,
  inline = true,
}: {
  title: string;
  eyebrow: string;
  right?: React.ReactNode;
  inline?: boolean;
}) {
  if (!inline) {
    return (
      <Box
        sx={{
          display: "flex", alignItems: "flex-end", justifyContent: "space-between",
          flexWrap: "wrap", gap: 1.5, mb: 3,
        }}
      >
        <Box>
          <Typography sx={EYEBROW_SX}>{eyebrow}</Typography>
          <Typography variant="h1" sx={{ fontSize: "1.9rem", fontWeight: 400, mt: 0.5 }}>
            {title}
          </Typography>
        </Box>
        {right}
      </Box>
    );
  }

  return (
    <Box
      sx={{
        display: "flex", alignItems: "baseline", justifyContent: "space-between",
        flexWrap: "wrap", gap: 1.5, mb: 2.5,
      }}
    >
      <Box sx={{ display: "flex", alignItems: "baseline", gap: 1.5, minWidth: 0 }}>
        <Typography variant="h1" sx={{ fontSize: "1.65rem", fontWeight: 400 }}>
          {title}
        </Typography>
        <Typography sx={{ ...EYEBROW_SX, whiteSpace: "nowrap" }}>{eyebrow}</Typography>
      </Box>
      {right}
    </Box>
  );
}

/** Serif label, a rule filling the gap, then optional metadata hard right. */
/**
 * Ultrawide and 4K screens at 100% OS scaling render the dashboard at laptop size in a sea of
 * empty space, so the content area is zoomed instead. `zoom`, not `transform: scale`, so layout,
 * hit-testing and the 1800/1180 width caps all scale with it. Dialogs and menus portal outside
 * this box and keep their normal size. Only at 1dppx: a 4K screen at the usual 150% OS scaling
 * already reports 2560px at 1.5dppx, and zooming it again would double the enlargement.
 */
export const WIDE_SCREEN_ZOOM = {
  "@media (min-width: 2560px) and (max-resolution: 1dppx)": { zoom: 1.25 },
  "@media (min-width: 3200px) and (max-resolution: 1dppx)": { zoom: 1.5 },
} as const;

export function SectionRule({ label, right }: { label: string; right?: React.ReactNode }) {
  return (
    <Box sx={{ display: "flex", alignItems: "center", gap: 2, mb: 1.5, mt: 4 }}>
      <Typography
        sx={{
          fontFamily: '"Cormorant Garamond", Georgia, serif',
          fontSize: "1.3rem", fontWeight: 400, whiteSpace: "nowrap",
        }}
      >
        {label}
      </Typography>
      <Box sx={{ flex: 1, height: "1px", bgcolor: "divider", minWidth: 16 }} />
      {right}
    </Box>
  );
}

/** One square button in a pager strip: `‹`, a page number, or `›`. */
/** "large" is the client Dashboard's grid pager; the Host Dashboard lists keep the compact one. */
type PagerSize = "regular" | "large";

export function PagerButton({
  label, ariaLabel, active = false, disabled = false, onClick, size = "regular",
}: {
  label: string;
  ariaLabel: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  size?: PagerSize;
}) {
  const large = size === "large";
  return (
    <IconButton
      aria-label={ariaLabel}
      aria-current={active ? "page" : undefined}
      disabled={disabled}
      onClick={onClick}
      data-pager-item=""
      sx={{
        // 28px is the reference's desktop size; a finger needs 44. Growing the button
        // rather than adding padding keeps the strip's spacing intact at both sizes.
        width: { xs: 44, sm: large ? 34 : 28 }, height: { xs: 44, sm: large ? 34 : 28 },
        borderRadius: large ? "10px" : "8px", fontSize: large ? "0.85rem" : "0.7rem",
        border: "1px solid",
        borderColor: active ? "primary.main" : "divider",
        bgcolor: active ? "primary.main" : "background.paper",
        color: active ? "primary.contrastText" : "text.primary",
        "&.Mui-disabled": { opacity: 0.45 },
        "&:hover": { bgcolor: active ? "primary.dark" : "action.hover" },
      }}
    >
      {label}
    </IconButton>
  );
}

/** Pages to draw: the first, the last and the current one ± 1, so the strip stays
 *  short however long the list grows ("1 2 3 … 6", "1 … 4 5 6 … 10"). */
function pagesWithGaps(page: number, pageCount: number): number[] {
  if (pageCount <= 5) return Array.from({ length: pageCount }, (_, i) => i);
  if (page <= 1) return [0, 1, 2, pageCount - 1];
  if (page >= pageCount - 2) return [0, pageCount - 3, pageCount - 2, pageCount - 1];
  return [0, page - 1, page, page + 1, pageCount - 1];
}

/**
 * Prev / numbered / next strip. Rendered only when there is more than one page — a single
 * page needs no controls, and showing a lone disabled "1" reads as broken. `ellipsis`
 * swaps the full row of numbers for `pagesWithGaps`.
 */
export function Pager({
  page, pageCount, onChange, ellipsis = false, size = "regular",
}: {
  page: number;
  pageCount: number;
  onChange: (page: number) => void;
  ellipsis?: boolean;
  size?: PagerSize;
}) {
  if (pageCount <= 1) return null;
  const large = size === "large";
  const pages = ellipsis ? pagesWithGaps(page, pageCount) : Array.from({ length: pageCount }, (_, i) => i);
  return (
    <Box sx={{ display: "flex", alignItems: "center", gap: large ? 1 : 0.5 }}>
      <PagerButton
        label="‹"
        ariaLabel="Previous page"
        disabled={page === 0}
        onClick={() => onChange(Math.max(0, page - 1))}
        size={size}
      />
      {pages.map((p, i) => (
        <Fragment key={p}>
          {i > 0 && p - pages[i - 1] > 1 && (
            <Box
              component="span"
              aria-hidden
              data-pager-item=""
              sx={{ minWidth: large ? 28 : 20, textAlign: "center", fontSize: large ? "0.85rem" : "0.7rem", color: "text.secondary" }}
            >
              …
            </Box>
          )}
          <PagerButton
            label={String(p + 1)}
            ariaLabel={`Page ${p + 1}`}
            active={p === page}
            onClick={() => onChange(p)}
            size={size}
          />
        </Fragment>
      ))}
      <PagerButton
        label="›"
        ariaLabel="Next page"
        disabled={page >= pageCount - 1}
        onClick={() => onChange(Math.min(pageCount - 1, page + 1))}
        size={size}
      />
    </Box>
  );
}

/** A finger can't hit a row of 28 px page numbers, so a phone gets two big buttons. */
export function PhonePager({ page, pageCount, onChange }: { page: number; pageCount: number; onChange: (page: number) => void }) {
  if (pageCount <= 1) return null;
  return (
    <Box sx={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", alignItems: "center", gap: 1, width: "100%" }}>
      <Button variant="outlined" aria-label="Previous page" disabled={page === 0} onClick={() => onChange(page - 1)} sx={{ minHeight: 44, textTransform: "none" }}>
        ‹ Previous
      </Button>
      <Typography variant="body2" sx={{ textAlign: "center", color: "text.secondary" }}>
        Page {page + 1} of {pageCount}
      </Typography>
      <Button variant="outlined" aria-label="Next page" disabled={page >= pageCount - 1} onClick={() => onChange(page + 1)} sx={{ minHeight: 44, textTransform: "none" }}>
        Next ›
      </Button>
    </Box>
  );
}

export type PillTone = "warning" | "success" | "error" | "info" | "plain";
export type PillIcon = "clock" | "check" | "cross" | "shield";

export interface PillHalf {
  text: string;
  tone: PillTone;
  icon?: PillIcon;
}

const PILL_ICONS: Record<PillIcon, typeof CheckIcon> = {
  clock: AccessTimeIcon,
  check: CheckIcon,
  cross: CloseIcon,
  shield: ShieldOutlinedIcon,
};

const pillBorder = (t: Theme) => alpha(t.palette.text.primary, t.palette.mode === "dark" ? 0.24 : 0.18);

/** Tinted, not filled: on a queue only the colour and the icon need to stand out, and
 *  the text stays readable in both themes. */
const pillHalfSx = (tone: PillTone) => (t: Theme) => {
  const dark = t.palette.mode === "dark";
  if (tone === "plain") {
    return {
      bgcolor: alpha(t.palette.text.primary, dark ? 0.1 : 0.06),
      color: dark ? t.palette.text.primary : t.palette.text.secondary,
    };
  }
  const main = t.palette[tone].main;
  return {
    bgcolor: alpha(main, dark ? 0.3 : 0.18),
    color: dark ? lighten(main, 0.4) : darken(main, 0.3),
  };
};

/** The dashboard's one status label: an outlined pill of one or two tinted halves, first
 *  Lawyer onboarding's ("Pending | 18 days"), now every Host list's. */
export function StatusPill({ halves }: { halves: PillHalf[] }) {
  return (
    <Box
      component="span"
      sx={{
        display: "inline-flex", alignItems: "stretch", maxWidth: "100%",
        height: 26, borderRadius: "7px", overflow: "hidden",
        border: "1px solid", borderColor: pillBorder,
        fontSize: "0.68rem", fontWeight: 600, whiteSpace: "nowrap",
      }}
    >
      {halves.map((h, i) => {
        const Icon = h.icon ? PILL_ICONS[h.icon] : null;
        return (
          <Box
            key={`${i}-${h.text}`}
            component="span"
            sx={[
              { display: "inline-flex", alignItems: "center", gap: 0.5, px: 1 },
              i > 0 && { borderLeft: "1px solid", borderColor: pillBorder },
              pillHalfSx(h.tone),
            ]}
          >
            {Icon && <Icon aria-hidden sx={{ fontSize: 12 }} />}
            {h.text}
          </Box>
        );
      })}
    </Box>
  );
}

/**
 * Unsaved-changes bar, pinned to the bottom of the pane. Shown only while there is
 * something to save, so a page with no edits carries no Save button at all.
 */
export function SaveBar({
  open, message, saveLabel = "Save changes", saving = false, onDiscard, onSave,
}: {
  open: boolean;
  message: string;
  saveLabel?: string;
  saving?: boolean;
  onDiscard: () => void;
  onSave: () => void;
}) {
  if (!open) return null;
  return (
    <Box
      sx={{
        position: "sticky", bottom: 0, zIndex: 2, mt: 2,
        display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 1.5,
        px: 2, py: 1.5, borderRadius: "10px",
        bgcolor: "brand.surface2", border: "1px solid", borderColor: "divider",
        boxShadow: "0 -6px 20px rgba(0,0,0,0.18)",
      }}
    >
      <Typography sx={{ fontSize: "0.82rem" }}>{message}</Typography>
      <Box sx={{ display: "flex", gap: 1 }}>
        <Button variant="outlined" onClick={onDiscard} disabled={saving} sx={{ textTransform: "none", minHeight: 40 }}>
          Discard
        </Button>
        <Button variant="contained" onClick={onSave} disabled={saving} sx={{ textTransform: "none", minHeight: 40 }}>
          {saving ? "Saving…" : saveLabel}
        </Button>
      </Box>
    </Box>
  );
}

/** Squared, non-uppercase tag for a role or department. */
export function SoftChip({ label, tone = "default" }: { label: string; tone?: "default" | "sage" | "caution" }) {
  const palette = {
    default: { color: "text.secondary", bgcolor: "brand.surface2" },
    sage: { color: "success.dark", bgcolor: "success.light" },
    caution: { color: "warning.dark", bgcolor: "warning.light" },
  }[tone];
  return (
    <Box
      component="span"
      sx={{
        ...palette,
        display: "inline-block", px: 0.9, py: 0.3, borderRadius: "6px",
        fontSize: "0.62rem", whiteSpace: "nowrap",
      }}
    >
      {label}
    </Box>
  );
}
