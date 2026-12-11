import { alpha, createTheme, keyframes, Theme } from '@mui/material/styles';
import { Shadows } from '@mui/material/styles';
import Fade from '@mui/material/Fade';

export type ThemeMode = 'light' | 'dark';

const STRONG_EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';
const MOTION_OK = '@media (prefers-reduced-motion: no-preference)';
const pressFeedback = { [MOTION_OK]: { '&:active': { transform: 'scale(0.97)' } } };
const dialogIn = keyframes({ from: { transform: 'scale(0.96)' } });
// 'auto' scales with the menu's height, so a long menu took well over 300 ms to open.
// Fade, not Grow: Grow's start scale is fixed at 0.75, so menus looked like they appeared from nothing.
const quickPopup = {
  transitionDuration: { enter: 200, exit: 150 },
  slots: { transition: Fade },
  slotProps: { transition: { easing: STRONG_EASE_OUT } },
};
const popupIn = keyframes({ from: { transform: 'scale(0.95)' } });
// Popover sets the paper's transform-origin to its anchor, so this grows out of the button that opened it.
const popupPaper = { styleOverrides: { paper: { [MOTION_OK]: { animation: `${popupIn} 200ms ${STRONG_EASE_OUT}` } } } };

declare module '@mui/material/styles' {
  interface Palette {
    practiceAreas: {
      corporate: string;
      litigation: string;
      family: string;
      realEstate: string;
      labor: string;
      immigration: string;
      criminal: string;
    };
    /** Landing/brand surface + accent tokens (from Landing-Page-Handoff.md). */
    brand: {
      desk: string;   // outermost page ground
      band: string;   // alternating section background
      card: string;   // warm card surface (vs background.paper white)
      gold: string;
      goldBright: string; // gold on dark surfaces
      /** Third-tier surface for wells/chips inside authenticated views (Lawyer
       * View brief's --surface-2) — one step up from background.paper. */
      surface2: string;
      /** Fourth-tier, raised above surface2 (brief's --surface-raise) — used
       * for e.g. an action bar sitting on top of an already-tinted card. */
      surfaceRaise: string;
      /** Muted sage surface for pro-bono/community panels (Lawyer View Gain tab). */
      sage: string;
      /** Deep-ink ground for the Host Dashboard sidebar (Host Dashboard brief's
       *  --sidebar-bg). Stays dark in both modes — it is chrome, not a surface. */
      sidebar: string;
      /** Dark table-head ground used across the Host Dashboard's data tables
       *  (brief's --thead-bg), one step lighter than the sidebar in light mode. */
      thead: string;
      /** Ink for text and icons sitting ON `sidebar`/`thead`. Both grounds stay dark in
       *  either mode, so this stays ivory in either mode — it is not `text.primary`. */
      onDark: string;
    };
  }
  interface PaletteOptions {
    practiceAreas?: {
      corporate: string;
      litigation: string;
      family: string;
      realEstate: string;
      labor: string;
      immigration: string;
      criminal: string;
    };
    brand?: {
      desk: string;
      band: string;
      card: string;
      gold: string;
      goldBright: string;
      surface2: string;
      surfaceRaise: string;
      sage: string;
      sidebar: string;
      thead: string;
      onDark: string;
    };
  }
}

/**
 * Builds the light or dark variant of the app theme. Light values are the
 * original parchment/brown/teal palette; dark values are a first pass
 * (same brand hues, inverted surfaces) — expect a contrast/polish revisit
 * once real design-context drops arrive for each redesigned view.
 */
export function buildTheme(mode: ThemeMode, embed = false): Theme {
  const isDark = mode === 'dark';
  // Inside the app, an outline button is the phone app's own: clear, with a half-strength line in
  // its colour. A tinted fill (2026-10-30) made it a second kind of button the phone app lacks.
  const outline = (tone: string) => ({
    backgroundColor: 'transparent',
    borderColor: alpha(tone, 0.5),
    '@media (hover: hover)': { '&:hover': { backgroundColor: alpha(tone, 0.06), borderColor: alpha(tone, 0.7) } },
  });

  // Shadow scale: near-flat. Borders define surfaces; shadows only for
  // floating layers (menus, dialogs, tooltips). Dark mode swaps the border
  // overlay to a light-on-dark rgba and deepens the drop shadows so they
  // stay visible against a dark background.
  const none = 'none';
  const ring = isDark
    ? '0 0 0 1px rgba(255,255,255,0.08)'
    : '0 0 0 1px rgba(0,0,0,0.06)';
  const low = isDark
    ? '0 1px 4px rgba(0,0,0,0.4), 0 0 0 1px rgba(255,255,255,0.06)'
    : '0 1px 4px rgba(0,0,0,0.06), 0 0 0 1px rgba(0,0,0,0.04)';
  const mid = isDark
    ? '0 4px 16px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.06)'
    : '0 4px 16px rgba(0,0,0,0.08), 0 0 0 1px rgba(0,0,0,0.04)';
  const high = isDark
    ? '0 8px 30px rgba(0,0,0,0.6), 0 0 0 1px rgba(255,255,255,0.08)'
    : '0 8px 30px rgba(0,0,0,0.10), 0 0 0 1px rgba(0,0,0,0.04)';

  const customShadows: Shadows = [
    none, ring, ring, low, low, low, low, low,
    mid, mid, mid, mid, mid,
    high, high, high, high, high, high, high, high, high, high, high, high,
  ];

  const cardBorder = isDark ? '1px solid rgba(255,255,255,0.08)' : '1px solid rgba(0,0,0,0.08)';
  const dialogShadow = isDark
    ? '0 8px 30px rgba(0,0,0,0.6), 0 0 0 1px rgba(255,255,255,0.08)'
    : '0 8px 30px rgba(0,0,0,0.12), 0 0 0 1px rgba(0,0,0,0.06)';

  return createTheme({
    // ── Typography ────────────────────────────────────────────────────────
    typography: {
      fontFamily: '"Libre Franklin", system-ui, Helvetica, Arial, sans-serif',
      h1: { fontFamily: '"Cormorant Garamond", Georgia, serif', fontWeight: 600 },
      h2: { fontFamily: '"Cormorant Garamond", Georgia, serif', fontWeight: 600 },
      h3: { fontFamily: '"Cormorant Garamond", Georgia, serif', fontWeight: 600 },
      h4: { fontFamily: '"Cormorant Garamond", Georgia, serif', fontWeight: 500 },
      h5: { fontFamily: '"Cormorant Garamond", Georgia, serif', fontWeight: 500 },
      h6: { fontFamily: '"Cormorant Garamond", Georgia, serif', fontWeight: 500 },
      // Eyebrow labels: DM Mono, uppercase, wide tracking (brand accent face).
      overline: {
        fontFamily: '"DM Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
        fontWeight: 500,
        fontSize: '0.7rem',
        lineHeight: 1.6,
        letterSpacing: '0.28em',
        textTransform: 'uppercase',
      },
    },

    // ── Shape ─────────────────────────────────────────────────────────────
    shape: {
      borderRadius: 6,
    },

    // ── Palette ───────────────────────────────────────────────────────────
    palette: {
      mode,
      primary: isDark
        ? {
            // Parchment with dark ink, the same accent MoreInLaw - Offline ships, so the two apps
            // read as one product in the dark. Hue no longer marks the active item: brightness
            // does. Anything that fills a background with primary must take its text from
            // contrastText (dark ink here), never a literal white.
            main: '#F1E9D2',
            dark: '#E4DABC',
            light: 'rgba(241, 233, 210, 0.14)',
            contrastText: '#102D37',
          }
        : {
            main: '#8C5C46',
            dark: '#6E4636',
            light: 'rgba(140, 92, 70, 0.12)',
            contrastText: '#FFFFFF',
          },
      divider: isDark ? 'rgba(255,255,255,0.08)' : 'rgba(16, 45, 55, 0.08)',
      background: isDark
        ? {
            default: '#12181B', // Deep teal-black
            paper: '#1B2328',   // Slightly lighter panel
          }
        : {
            default: '#F7EDE4', // Parchment
            paper: '#FFFFFF',   // White Paper
          },
      text: isDark
        ? {
            primary: '#F2ECE4',   // Parchment ink
            secondary: '#A9B7BC', // Muted light teal
            disabled: 'rgba(242, 236, 228, 0.5)',
          }
        : {
            primary: '#102D37',   // Teal ink
            secondary: '#55707A', // Light Teal
            disabled: 'rgba(16, 45, 55, 0.5)',
          },
      ...(isDark && { secondary: { main: '#C9A24A' } }),
      success: isDark
        ? { main: '#5FA085', dark: '#3E7D62', light: 'rgba(95, 160, 133, 0.16)', contrastText: '#0E1512' }
        : { main: '#3E7D62', dark: '#2d5f4a', light: 'rgba(62, 125, 98, 0.12)', contrastText: '#FFFFFF' },
      warning: isDark
        ? { main: '#D6A64A', dark: '#B5872B', light: 'rgba(214, 166, 74, 0.16)', contrastText: '#1A1400' }
        : { main: '#B5872B', dark: '#8a6620', light: 'rgba(181, 135, 43, 0.12)', contrastText: '#FFFFFF' },
      error: isDark
        ? { main: '#D66B4F', dark: '#B0472F', light: 'rgba(214, 107, 79, 0.16)', contrastText: '#1A0C08' }
        : { main: '#B0472F', dark: '#853624', light: 'rgba(176, 71, 47, 0.12)', contrastText: '#FFFFFF' },
      info: isDark
        ? { main: '#5B9BB8', dark: '#2A6E8C', light: 'rgba(91, 155, 184, 0.16)', contrastText: '#081217' }
        : { main: '#2A6E8C', dark: '#1f526a', light: 'rgba(42, 110, 140, 0.12)', contrastText: '#FFFFFF' },
      practiceAreas: {
        corporate: '#8C5C46',
        litigation: '#17414F',
        family: '#3E7D62',
        realEstate: '#2A6E8C',
        labor: '#B5872B',
        immigration: '#A9822F',
        criminal: '#B0472F',
      },
      brand: isDark
        ? {
            desk: '#0E1417',       // deeper than page bg
            band: '#161D21',       // alt section on dark
            card: '#1B2328',       // matches dark background.paper
            gold: '#C9A24A',
            goldBright: '#E7B84F',
            surface2: '#1C3138',
            surfaceRaise: '#274149',
            // Translucent wash rather than a flat block, so it reads as a soft tint over
            // whatever it sits on (bg.default in Gain, bg.paper in Profile settings) instead
            // of one solid colour mismatched against either. Also improves the text.secondary
            // AA gap over the previous solid attempt — see progress log §B5.
            sage: alpha('#5FA97F', 0.20),
            sidebar: '#0A181D',
            thead: '#0B181D',
            onDark: '#ECE3D5',
          }
        : {
            desk: '#E2D2BF',       // outermost ground
            band: '#EFE2D5',       // alt section
            card: '#FFFCF8',       // warm card surface
            gold: '#A9752A',
            goldBright: '#E7B84F',
            surface2: '#F1E5D8',
            surfaceRaise: '#EBDCCB',
            sage: alpha('#5FA97F', 0.22),
            sidebar: '#102D37',
            thead: '#1A3C47',
            onDark: '#F7EDE4',
          },
    },

    // ── Shadows ───────────────────────────────────────────────────────────
    shadows: customShadows,

    // Only easeOut: Fade and Grow open on easeInOut, and a strong ease-in-out starts them slowly.
    transitions: { easing: { easeOut: STRONG_EASE_OUT } },
    // ── Component overrides ──────────────────────────────────────────────
    components: {
      // Native checkboxes and radios fall back to the browser's blue, which is outside the
      // palette. Dark only: in light mode the browser default has always been what ships.
      ...(isDark && {
        MuiCssBaseline: {
          styleOverrides: (theme: Theme) => ({ html: { accentColor: theme.palette.primary.main } }),
        },
      }),
      MuiButton: {
        defaultProps: {
          disableElevation: true,
        },
        styleOverrides: {
          root: ({ theme, ownerState }) => ({
            boxShadow: 'none',
            transition: theme.transitions.create(['background-color', 'box-shadow', 'border-color', 'color', 'transform'], {
              duration: theme.transitions.duration.short,
            }),
            ...pressFeedback,
            '&:hover': { boxShadow: 'none' },
            '&:active': { boxShadow: 'none' },
            '&.Mui-focusVisible': { boxShadow: 'none' },
            ...(isDark &&
              ownerState.variant === 'outlined' &&
              ownerState.color === 'primary' && {
                borderColor: alpha(theme.palette.primary.main, 0.3),
                '@media (hover: hover)': {
                  '&:hover': {
                    borderColor: alpha(theme.palette.primary.main, 0.55),
                    backgroundColor: alpha(theme.palette.primary.main, 0.06),
                  },
                },
              }),
            ...(embed &&
              ownerState.variant === 'outlined' &&
              outline(
                ownerState.color && ownerState.color !== 'inherit'
                  ? theme.palette[ownerState.color].main
                  : theme.palette.primary.main,
              )),
          }),
        },
      },
      MuiCard: {
        styleOverrides: {
          // The phone app's item card: no line round it, its corners.
          root: embed ? { boxShadow: 'none', border: 0, borderRadius: 18 } : { boxShadow: 'none', border: cardBorder },
        },
      },
      MuiPaper: {
        styleOverrides: {
          root: ({ theme }) => ({
            backgroundImage: 'none',
            ...(isDark && !embed && { border: `1px solid ${theme.palette.divider}` }),
            // The phone app separates with space and hairline rows, never a box's outline.
            ...(embed && { border: 0 }),
          }),
        },
      },
      MuiChip: {
        styleOverrides: {
          root: ({ theme, ownerState }) => {
            const tone = ownerState.color && ownerState.color !== 'default'
              ? theme.palette[ownerState.color].main
              : theme.palette.text.primary;
            return {
              borderRadius: 4,
              // The phone app's pill: a hairline, no fill, the meaning carried by the text colour.
              ...(embed && {
                height: 28,
                borderRadius: 999,
                backgroundColor: 'transparent',
                border: `1px solid ${theme.palette.divider}`,
                color: ownerState.color && ownerState.color !== 'default' ? tone : theme.palette.text.secondary,
              }),
            };
          },
        },
      },
      MuiLinearProgress: {
        styleOverrides: {
          root: {
            borderRadius: 4,
          },
        },
      },
      MuiAlert: {
        styleOverrides: {
          // Inside the app an alert is the phone app's problem panel: tinted, no line, round.
          root: embed ? { borderRadius: 18, border: 0, padding: '8px 16px' } : { borderRadius: 6 },
          // MUI's own "standard" variant derives its bg/text colour by darkening/
          // lightening `palette[severity].light` (see @mui/material/Alert/Alert.js).
          // Our `.light` tokens are intentionally low-alpha rgba strings for tinted
          // borders/backgrounds elsewhere in the app, and that alpha survives MUI's
          // darken/lighten unchanged — so every standard Alert rendered at ~12%
          // opacity, text included, nearly invisible against a non-white page.
          // Compute real, visible colours from `.main`/`.dark` instead.
          standard: ({ theme, ownerState }) => {
            const severity = ownerState.severity ?? ownerState.color;
            const palette = severity && severity in theme.palette
              ? (theme.palette as unknown as Record<string, { main: string; dark: string }>)[severity]
              : undefined;
            if (!palette) return {};
            return {
              backgroundColor: alpha(palette.main, embed ? 0.1 : isDark ? 0.18 : 0.12),
              color: isDark ? palette.main : palette.dark,
              '& .MuiAlert-icon': { color: palette.main },
            };
          },
        },
      },
      // MUI keeps the label light on a selected toggle. With a parchment primary that is light
      // text on a light fill, so dark mode sets the ink explicitly.
      ...(isDark && {
        MuiToggleButton: {
          styleOverrides: {
            root: ({ theme }) => ({
              color: theme.palette.text.secondary,
              borderColor: theme.palette.divider,
              '&.Mui-selected': {
                backgroundColor: theme.palette.primary.main,
                color: theme.palette.primary.contrastText,
                '&:hover': { backgroundColor: theme.palette.primary.dark },
              },
            }),
          },
        },
      }),
      MuiIconButton: {
        styleOverrides: {
          root: ({ theme }) => ({
            transition: theme.transitions.create(['background-color', 'transform'], { duration: theme.transitions.duration.shortest }),
            ...pressFeedback,
          }),
        },
      },
      MuiMenu: { defaultProps: quickPopup, ...popupPaper },
      MuiPopover: { defaultProps: quickPopup, ...popupPaper },
      MuiTooltip: {
        styleOverrides: {
          tooltip: {
            borderRadius: 4,
            fontSize: '0.72rem',
          },
        },
      },
      MuiDialog: {
        styleOverrides: {
          paper: ({ theme }) => ({
            boxShadow: dialogShadow,
            // Transform only: the Fade around the paper already carries opacity, and is all reduced motion keeps.
            [MOTION_OK]: { animation: `${dialogIn} 200ms ${STRONG_EASE_OUT}` },
            ...(isDark && !embed && { borderRadius: 8, border: `1px solid ${theme.palette.divider}` }),
            ...(embed && { borderRadius: 18 }),
          }),
        },
      },
      ...(isDark && {
        MuiDialogActions: { styleOverrides: { root: { padding: '4px 24px 20px' } } },
      }),
      MuiOutlinedInput: {
        styleOverrides: {
          root: ({ theme }) => ({
            borderRadius: 6,
            ...(isDark && {
              backgroundColor: alpha('#000', 0.18),
              '& .MuiOutlinedInput-notchedOutline': { borderColor: theme.palette.divider, borderWidth: 1 },
              '@media (hover: hover)': {
                '&:hover .MuiOutlinedInput-notchedOutline': {
                  borderColor: alpha(theme.palette.primary.main, 0.5),
                },
              },
              '&.Mui-focused .MuiOutlinedInput-notchedOutline': {
                borderColor: theme.palette.primary.main,
                borderWidth: 1.5,
              },
            }),
          }),
        },
      },
    },
  });
}

export const lightTheme = buildTheme('light');
export const darkTheme = buildTheme('dark');
/** The MIL - Offline embed (/app): the dark theme with buttons in sentence case, as VD writes them. */
export const embedTheme = createTheme(buildTheme('dark', true), { typography: { button: { textTransform: 'none' } } });

/** The three palette tokens a Host may override. `null` keeps the built-in value. */
export interface BrandingOverrides {
  accent_color?: string | null;
  sidebar_color?: string | null;
  highlight_color?: string | null;
  /** The server's colours for each mode, worked out from the three above. The embed reads these
   *  rather than the three, so a Host's dark brown does not land on a dark ground. */
  palettes?: Record<ThemeMode, { accent: string; bar: string; highlight: string }> | null;
}

/** Only `#rrggbb` is honoured. The server and the DB both enforce this; repeated here because
 *  these land in CSS custom properties, and a value reaching the client by any other route
 *  must not be trusted on the strength of that. */
const HEX = /^#[0-9a-fA-F]{6}$/;
const safe = (v: string | null | undefined): string | undefined =>
  typeof v === 'string' && HEX.test(v) ? v : undefined;

/**
 * Layers a Host's branding over a built theme.
 *
 * Applied on top of `buildTheme` rather than threaded through it so the hand-tuned light and
 * dark palettes stay the single source for everything a Host does not control — an override
 * that is absent or malformed simply leaves that token alone.
 *
 * `sidebar` also drives `thead`: they are the same dark chrome family, and letting them drift
 * apart is how a themed dashboard ends up with a header that clashes with its own tables.
 */
export function applyBranding(base: Theme, branding: BrandingOverrides | null | undefined): Theme {
  if (!branding) return base;
  const accent = safe(branding.accent_color);
  const sidebar = safe(branding.sidebar_color);
  const highlight = safe(branding.highlight_color);
  if (!accent && !sidebar && !highlight) return base;

  // `augmentColor` rather than `{ main }`: createTheme deep-merges, so a bare main lands on
  // top of the base's existing light/dark/contrastText and leaves all three describing the
  // OLD colour. A pale accent then gets the built-in white contrastText — white on near-white
  // — and a hover that reverts to the unbranded brown.
  const primary = accent ? base.palette.augmentColor({ color: { main: accent } }) : undefined;

  return createTheme(base, {
    palette: {
      ...(primary && { primary }),
      brand: {
        ...base.palette.brand,
        // `onDark` is the ink for text sitting ON sidebar/thead, and is ivory because those
        // grounds have always been dark. A Host may pick a light one, so it is derived rather
        // than inherited — otherwise the dashboard's own sidebar becomes unreadable.
        ...(sidebar && { sidebar, thead: sidebar, onDark: base.palette.getContrastText(sidebar) }),
        ...(highlight && { gold: highlight, goldBright: highlight }),
      },
    },
  });
}

/**
 * The theme for a page framed by the MoreInLaw app, in the app's mode and the organization's
 * colours for that mode. Without the server's palettes (an older server) it is unbranded, since
 * the stored colours were picked against a light page and may not read on a dark one.
 */
export function buildEmbedTheme(mode: ThemeMode, branding: BrandingOverrides | null | undefined): Theme {
  const base = createTheme(buildTheme(mode, true), { typography: { button: { textTransform: 'none' } } });
  const colours = branding?.palettes?.[mode];
  if (!colours) return base;
  return applyBranding(base, {
    accent_color: colours.accent,
    sidebar_color: colours.bar,
    highlight_color: colours.highlight,
  });
}

/** Conference room theme — always dark, scoped to SessionPage via a nested
 *  ThemeProvider, independent of the app-wide light/dark toggle. */
export const roomTheme = createTheme(darkTheme, {
  palette: {
    background: {
      default: '#0B0F12',
      paper: '#14181C',
    },
    text: {
      primary: '#E7E2D9',
      secondary: '#B9B4AA',
      disabled: '#8A9299',
    },
    brand: {
      ...darkTheme.palette.brand,
      surface2: '#161B20',
      surfaceRaise: '#1B242B',
    },
    success: {
      main: '#5FA97F',
      dark: '#3F8562',
      light: 'rgba(95, 169, 127, 0.18)',
      contrastText: '#0A140F',
    },
    error: {
      main: '#C25B44',
      dark: '#B0472F',
      light: 'rgba(194, 91, 68, 0.18)',
      contrastText: '#180B08',
    },
    warning: {
      main: '#C9A75E',
      dark: '#A9822F',
      light: 'rgba(201, 167, 94, 0.18)',
      contrastText: '#1A1400',
    },
  },
});
