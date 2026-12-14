// A call-bar button with the icon above a short word such as Mute or Share, with no box around it: red when off, bright with a small bar when on.
// On a phone it shrinks to a round icon with no word. This runs when the user is in a call and
// reaches for mute, camera, share, record, hand, chat, settings or leave. If a button reads
// wrong, they may think their mic or camera is in the opposite state.
import React from "react";
import { Badge, Box, ButtonBase, IconButton, Tooltip, Typography } from "@mui/material";
import { alpha } from "@mui/material/styles";

export type DockTone = "neutral" | "off" | "on" | "record" | "hand";

interface DockControlProps {
  label: string;
  icon: React.ReactNode;
  onClick: (e: React.MouseEvent<HTMLElement>) => void;
  tone?: DockTone;
  /** Only for real toggles; a button that opens something leaves it undefined. */
  pressed?: boolean;
  /** Longer name for screen readers and the tooltip when the visible word is short. */
  ariaLabel?: string;
  tooltip?: string;
  badge?: number;
  /** A small dot on the icon, used for connection quality. */
  statusColor?: string;
  /** The phone bar: round icon, no word. */
  compact?: boolean;
  /** For a button that opens a menu; `expanded` tracks whether it is open. */
  hasMenu?: boolean;
  expanded?: boolean;
}

// Keys are theme tokens, so both colour modes follow the theme rather than a literal.
// With no box behind the icon the colour is the whole signal: red is off, parchment is on
// (brightness, not hue, marks the active item in this app), red is recording, gold is a raised hand.
const DESKTOP_TONES: Record<DockTone, { color: string; label: string }> = {
  neutral: { color: "text.primary", label: "text.secondary" },
  off: { color: "error.main", label: "error.main" },
  on: { color: "primary.main", label: "text.primary" },
  record: { color: "error.main", label: "error.main" },
  hand: { color: "warning.main", label: "warning.main" },
};

// The phone bar keeps the tints it always had, so shrinking the desktop bar changes nothing there.
const COMPACT_TONES: Record<DockTone, { color: string; bgcolor: string }> = {
  neutral: { color: "text.primary", bgcolor: "action.hover" },
  off: { color: "error.main", bgcolor: "error.light" },
  on: { color: "primary.main", bgcolor: "primary.light" },
  record: { color: "error.main", bgcolor: "error.light" },
  hand: { color: "warning.main", bgcolor: "warning.light" },
};

const DockControl: React.FC<DockControlProps> = ({
  label, icon, onClick, tone = "neutral", pressed, ariaLabel, tooltip, badge, statusColor, compact, hasMenu, expanded,
}) => {
  const name = ariaLabel ?? label;
  const withBadge = badge ? (
    <Badge badgeContent={badge} color="error" max={99}>{icon}</Badge>
  ) : icon;
  const pulse = tone === "record"
    ? { animation: "record-pulse 1.5s ease-in-out infinite" }
    : undefined;

  if (compact) {
    const t = COMPACT_TONES[tone];
    return (
      <Tooltip title={tooltip ?? name}>
        <IconButton
          onClick={onClick}
          size="medium"
          aria-label={name}
          aria-pressed={pressed}
          aria-haspopup={hasMenu ? "menu" : undefined}
          aria-expanded={hasMenu ? expanded : undefined}
          sx={{ color: t.color, bgcolor: t.bgcolor, p: 1.5, "&:hover": { bgcolor: t.bgcolor, filter: "brightness(1.1)" }, ...pulse }}
        >
          {withBadge}
        </IconButton>
      </Tooltip>
    );
  }

  const t = DESKTOP_TONES[tone];
  return (
    <Tooltip title={tooltip ?? name}>
      <ButtonBase
        onClick={onClick}
        aria-label={name}
        aria-pressed={pressed}
        aria-haspopup={hasMenu ? "menu" : undefined}
        aria-expanded={hasMenu ? expanded : undefined}
        focusRipple
        sx={(theme) => ({
          display: "grid", justifyItems: "center", gap: 0.5, width: 60, borderRadius: "14px", pt: 0.5, pb: 1,
          transition: "background-color 150ms ease",
          "&:hover": { bgcolor: alpha(theme.palette.text.primary, 0.05) },
          "@media (prefers-reduced-motion: reduce)": { transition: "none" },
        })}
      >
        {/* No box behind the icon: the state is the colour. A soft wash shows only on hover. */}
        <Box sx={{
          position: "relative", width: 44, height: 36, display: "grid", placeItems: "center",
          color: t.color,
          ...pulse,
        }}>
          {withBadge}
          {statusColor && (
            <Box sx={{ position: "absolute", top: 3, right: 8, width: 8, height: 8, borderRadius: "50%", bgcolor: statusColor }} />
          )}
        </Box>
        <Typography component="span" sx={{
          position: "relative", fontSize: 11.5, lineHeight: 1.2, whiteSpace: "nowrap", color: t.label,
          // The bar under the word is what marks "on" now that there is no filled box to do it.
          ...(tone !== "neutral" && tone !== "off" && {
            "&::after": { content: '""', position: "absolute", left: "50%", bottom: -6, width: 14, height: 2, ml: "-7px", borderRadius: 1, bgcolor: "currentColor" },
          }),
        }}>
          {label}
        </Typography>
      </ButtonBase>
    </Tooltip>
  );
};

export default DockControl;
