import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Box, Button, Chip, Container, InputAdornment, TextField, Typography, useMediaQuery, useTheme } from '@mui/material';
import SearchIcon from '@mui/icons-material/Search';
import FilterListIcon from '@mui/icons-material/FilterList';
import api from './components/Utils/apiClient';
import { getActiveAuthContext, normalizeWireRole } from './components/Utils/AuthContext';
import { useTokenState } from './components/States/AuthStates';
import LawyerShowcase from './components/Client/Lawyers/LawyerShowcase';
import PublicNav from './components/Misc/PublicNav';
import PublicFooter from './components/Landing/PublicFooter';
import { usePracticeAreas } from './components/Utils/practiceAreas';
import { landingBandBackground } from './components/Landing/landingHero';
import { LandingMascot, LandingPromos, PracticeAreaTiles } from './components/Landing/LandingExtras';
import type { Lawyer } from './components/Client/Lawyers/LawyerCard';

// Below this height the page scrolls rather than squeezing the lawyer row.
const ONE_SCREEN = '@media (min-height: 600px) and (min-width: 600px)';

/** Landing page: redirects signed-in users by role; otherwise one screen, no scroll. Bands:
 *  the top bar (carries the Host's image), the lawyer listings, and a dark footer. */
function App() {
  const navigate = useNavigate();
  const theme = useTheme();
  const [checking, setChecking] = useState(true);
  const [query, setQuery] = useState('');
  const [area, setArea] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [lawyers, setLawyers] = useState<Lawyer[]>([]);
  // What the list tells the mascot: no matches, and each page turn (`n` makes repeats distinct).
  const [noResults, setNoResults] = useState(false);
  const [pageTurn, setPageTurn] = useState<{ n: number; last: boolean } | null>(null);
  const onPageTurn = useCallback((last: boolean) => setPageTurn((t) => ({ n: (t?.n ?? 0) + 1, last })), []);
  // Large screens keep the promos in a sticky side column; smaller ones put them above the list.
  const sideColumn = useMediaQuery(theme.breakpoints.up('lg'));
  // From tablet width up the lawyer section fits the screen and pages; a phone scrolls instead.
  const fitScreen = useMediaQuery(theme.breakpoints.up('md'));
  const { areas } = usePracticeAreas();

  useEffect(() => {
    const checkSession = async () => {
      try {
        const resp = await api.get('/api/verify_bearer');
        const role = resp?.data?.role ? normalizeWireRole(resp.data.role) : null;
        if ((role === 'lawyer' || role === 'client' || role === 'super_admin' || role === 'paralegal') && !getActiveAuthContext()) {
          useTokenState.getState().setAuthContext(role);
        }
        // `replace`: a signed-in user only passes through this page. Pushed,
        // it stays one step back, and stepping back onto it redirects forward
        // again, so back could never leave the portal. Inside MoreInLaw - Offline
        // that trapped its close button too, which was `history.back()`.
        if (role === 'lawyer') navigate('/admin/dashboard', { replace: true });
        else navigate('/home', { replace: true });
      } catch {
        // no valid session — stay on landing page
      } finally {
        setChecking(false);
      }
    };
    checkSession();
  }, [navigate]);

  // iOS Safari ignores overscroll-behavior on the body, so a bounce shows the body's own colour;
  // match the page's so it reads as part of the page, not an empty strip under the grid.
  useEffect(() => {
    const previous = document.body.style.backgroundColor;
    document.body.style.backgroundColor = theme.palette.brand.desk;
    return () => {
      document.body.style.backgroundColor = previous;
    };
  }, [theme.palette.brand.desk]);

  const pickArea = (a: string) => {
    setArea(a);
    setFilterOpen(false);
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    document.getElementById('landing-lawyer-list')?.scrollIntoView?.({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  };

  if (checking) return null;

  return (
    <Box
      sx={{
        bgcolor: 'brand.desk',
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        // Exactly one screen; the lawyer section scrolls inside it and pages the list.
        [ONE_SCREEN]: { height: '100dvh', overflow: 'hidden' },
      }}
    >
      <Box component="header">
        <PublicNav />
      </Box>

      <Box component="main" sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <Box
          component="section"
          aria-labelledby="landing-lawyers"
          sx={{
            // Takes the space the bar leaves. From tablet width up everything inside is
            // height-bounded so the list can count the rows that fit; a phone scrolls here.
            flex: '1 1 auto',
            minHeight: 0,
            overflowY: fitScreen ? 'hidden' : 'auto',
            overscrollBehaviorY: 'contain',
            display: 'flex',
            flexDirection: 'column',
            // Vibrant brand-colour glows and a fine line texture; the cards stay solid on top.
            background: (t) => landingBandBackground(t),
            borderBottom: '1px solid',
            borderColor: 'divider',
            py: { xs: 1.5, md: 1.5 },
          }}
        >
          <Container maxWidth="xl" sx={{ flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <Box
              sx={{
                display: 'grid',
                gap: 3,
                gridTemplateColumns: sideColumn ? 'minmax(0, 1fr) 320px' : '1fr',
                gridTemplateRows: fitScreen ? 'minmax(0, 1fr)' : undefined,
                flex: '1 1 auto',
                minHeight: 0,
              }}
            >
              <Box sx={{ minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                {/* Phone: title, then one full-width row of search and Filter. */}
                <Box
                  sx={{
                    display: 'flex',
                    flexDirection: { xs: 'column', md: 'row' },
                    alignItems: { xs: 'stretch', md: 'center' },
                    justifyContent: 'space-between',
                    flexWrap: { md: 'wrap' },
                    gap: 1,
                    mb: { xs: 1, md: 0.5 },
                  }}
                >
                  <Box sx={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', columnGap: 1.5, borderLeft: '3px solid', borderColor: 'brand.gold', pl: 1 }}>
                    <Typography
                      id="landing-lawyers"
                      component="h2"
                      variant="overline"
                      sx={{ color: 'primary.main', fontSize: '0.8rem', lineHeight: 1.6 }}
                    >
                      Verified lawyers
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      Log in to book a consultation
                    </Typography>
                  </Box>
                  <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: { xs: 'nowrap', md: 'wrap' }, gap: 1, ml: { md: 'auto' } }}>
                    <TextField
                      size="small"
                      type="search"
                      placeholder="Search lawyers"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      slotProps={{
                        htmlInput: { 'aria-label': 'Search lawyers', maxLength: 80 },
                        input: {
                          startAdornment: (
                            <InputAdornment position="start">
                              <SearchIcon fontSize="small" />
                            </InputAdornment>
                          ),
                        },
                      }}
                      sx={{ flex: { xs: '1 1 auto', md: '0 0 200px' }, minWidth: 0, ...thinField }}
                    />
                    <Button
                      onClick={() => setFilterOpen((v) => !v)}
                      aria-expanded={filterOpen}
                      aria-controls="landing-area-filter"
                      startIcon={<FilterListIcon />}
                      endIcon={
                        area && !filterOpen ? (
                          <Box
                            component="span"
                            role="button"
                            aria-label="Clear practice area filter"
                            onClick={(e) => { e.stopPropagation(); setArea(''); }}
                            sx={{ display: 'inline-flex', fontSize: '1.1rem', lineHeight: 1, px: 0.5 }}
                          >
                            ×
                          </Box>
                        ) : undefined
                      }
                      sx={{ textTransform: 'none', fontWeight: 600, minHeight: 44, flexShrink: 0, maxWidth: { xs: '55%', md: 'none' } }}
                    >
                      <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {area ? `Filter: ${area}` : 'Filter'}
                      </Box>
                    </Button>
                  </Box>
                </Box>
                {filterOpen && (
                  <Box
                    id="landing-area-filter"
                    role="group"
                    aria-label="Practice area"
                    // One swipeable row on a phone, so the chips never push the list down.
                    sx={{ display: 'flex', flexWrap: { xs: 'nowrap', md: 'wrap' }, overflowX: { xs: 'auto', md: 'visible' }, gap: 0.75, mb: 1, pb: { xs: 0.5, md: 0 } }}
                  >
                    <Chip label="All" size="small" color={area ? 'default' : 'primary'} onClick={() => setArea('')} aria-pressed={!area} />
                    {areas.map((a) => (
                      <Chip
                        key={a}
                        label={a}
                        size="small"
                        color={area === a ? 'primary' : 'default'}
                        aria-pressed={area === a}
                        onClick={() => setArea(area === a ? '' : a)}
                      />
                    ))}
                  </Box>
                )}
                {fitScreen && !sideColumn && (
                  <Box sx={{ mt: 1, mb: 2 }}>
                    <LandingPromos layout="strip" />
                  </Box>
                )}
                <LawyerShowcase id="landing-lawyer-list" query={query} area={area} onLawyers={setLawyers} fitHeight={fitScreen} onSearchEmpty={setNoResults} onPageTurn={onPageTurn} />
                {/* Phone: the list first, then one "Get started" card; Filter covers practice areas. */}
                {!fitScreen && (
                  <Box sx={{ mt: 2.5 }}>
                    <LandingPromos layout="stack" />
                  </Box>
                )}
              </Box>
              {sideColumn && (
                // Scrolls by itself on an unusually short screen, so it never pushes the page.
                <Box
                  component="aside"
                  aria-label="Pro Bono, joining and practice areas"
                  sx={{ minHeight: 0, overflowY: 'auto', pt: 1, pr: 0.5, display: 'flex', flexDirection: 'column' }}
                >
                  <LandingPromos layout="stack" />
                  <PracticeAreaTiles lawyers={lawyers} onPickArea={pickArea} />
                  <LandingMascot noResults={noResults} pageTurn={pageTurn} />
                </Box>
              )}
            </Box>
          </Container>
        </Box>
      </Box>

      <PublicFooter />
    </Box>
  );
}

// Thin inputs so the filter row costs little of the one-screen height.
const thinField = {
  '& .MuiInputBase-root': { height: 36, fontSize: '0.875rem', bgcolor: 'background.paper', borderRadius: 999 },
  '& .MuiSelect-select': { py: 0.75 },
} as const;

export default App;
