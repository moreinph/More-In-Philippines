import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useIsEmbedded } from '../../../hooks/useAppNavigate';
import { EmbedCardSkeletons } from "../../Routes/EmbedSkeletons";
import { embedTitleSx } from "../../Routes/embedPatterns";
import {
  Box,
  Skeleton,
  Container,
  Typography,
  Grid,
  Button,
  Alert,
  Stack,
  IconButton,
  Autocomplete,
  TextField,
  Chip,
  LinearProgress,
  Divider,
  Drawer,
} from '@mui/material';
import ClearIcon from '@mui/icons-material/Clear';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import MyLocationIcon from '@mui/icons-material/MyLocation';
import { SimplePool } from "nostr-tools";
import { nip19 } from "nostr-tools";
import * as geohash from 'ngeohash';
import api from '../../Utils/apiClient';
import { showAlert } from '../../Utils/AlertContext';
import { useGeolocation } from '../../Utils/useGeolocation';
import { reachableProfileRelays, resolveDisplayName, sanitizeBio } from '../../Utils/NostrUtilsGlobal';
import { directoryLawyerName, legalNameOf } from '../../Utils/npubDisplay';
import PublicNav from '../../Misc/PublicNav';
import { LawyerCard, LawyerCardSkeleton, type Lawyer } from './LawyerCard';
import { useEmbedSheet } from '../../Routes/EmbedSheet';
import EmbedLawyerList from './EmbedLawyerList';
import { usePracticeAreas } from '../../Utils/practiceAreas';


/** The directory's largest page (`LAWYER_PAGE_MAX` in database_query.rs). */
const LAWYER_PAGE_SIZE = 50;

interface DirectoryLawyer {
  npub: string;
  id: number;
  specialization?: string[];
  has_badge?: boolean;
  nostr_display_name?: string | null;
  verified_name?: string | null;
}

interface LawyerDirectoryPage {
  items: DirectoryLawyer[];
  total: number;
}

const lawyerPageParams = (areas: string[], offset: number) => ({
  ...(areas.length ? { specialization: areas.join(',') } : {}),
  limit: LAWYER_PAGE_SIZE,
  offset,
});

const toDirectoryLawyer = (l: DirectoryLawyer): Lawyer => ({
  id: l.id.toString(),
  name: directoryLawyerName(l),
  legalName: legalNameOf(l),
  image: '',
  about: '',
  npub: l.npub,
  specialization: l.specialization,
  hasBadge: l.has_badge,
});

/** Public lawyers directory: fetches from API, enriches with Nostr kind-0 metadata.
 *  Skeletons held until profiles resolve (oneose or 6 s) to prevent npub flash.
 *  Location filter derived from actual lawyer labels — no geocode API needed.
 *  Geolocation uses watchPosition for accuracy; raw coordinates never leave the callback scope
 *  and are never stored in state, logged with coords, or sent to the server. */
const LawyersPage: React.FC = () => {
  const { areas: practiceAreaOptions } = usePracticeAreas();
  const embedded = useIsEmbedded();
  const [locationOpen, setLocationOpen] = useState(false);
  const sheet = useEmbedSheet();
  const [lawyers, setLawyers] = useState<Lawyer[]>([]);
  const { status: locationStatus, geohash: clientGeohash, accuracyMeters: locationAccuracy } = useGeolocation();
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [selectedCountry, setSelectedCountry] = useState<string | null>(null);
  const [selectedRegion, setSelectedRegion] = useState<string | null>(null);
  const [selectedCity, setSelectedCity] = useState<string | null>(null);
  const [selectedSpecializations, setSelectedSpecializations] = useState<string[]>([]);
  // Fetched a page at a time: a Host can create thousands of lawyers at once, and the whole
  // directory in one answer froze this page on phones.
  const [lawyersTotal, setLawyersTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  // Bumped by every fresh fetch, so a Load more answer for an older filter is dropped.
  const fetchGenerationRef = useRef(0);


  // --- Derived filter options from real lawyer data ---

  const countries = useMemo(() => {
    const all = [...new Set(
      lawyers.filter(l => l.label?.country).map(l => l.label!.country!)
    )];
    return all.sort((a, b) => {
      if (a === 'Philippines') return -1;
      if (b === 'Philippines') return 1;
      return a.localeCompare(b);
    });
  }, [lawyers]);

  const regions = useMemo(() =>
    selectedCountry
      ? [...new Set(
          lawyers
            .filter(l => l.label?.country === selectedCountry && l.label?.region)
            .map(l => l.label!.region!)
        )].sort()
      : []
  , [lawyers, selectedCountry]);

  const cities = useMemo(() =>
    selectedRegion
      ? [...new Set(
          lawyers
            .filter(l =>
              l.label?.country === selectedCountry &&
              l.label?.region === selectedRegion &&
              l.label?.municipality
            )
            .map(l => l.label!.municipality!)
        )].sort()
      : []
  , [lawyers, selectedCountry, selectedRegion]);

  // Filtered list — instant, no API call
  const displayedLawyers = useMemo(() => {
    if (!selectedCountry) return lawyers;
    return lawyers.filter(l => {
      if (!l.label) return false;
      if (selectedCity)
        return l.label.municipality === selectedCity &&
               l.label.region === selectedRegion &&
               l.label.country === selectedCountry;
      if (selectedRegion)
        return l.label.region === selectedRegion &&
               l.label.country === selectedCountry;
      return l.label.country === selectedCountry;
    });
  }, [lawyers, selectedCountry, selectedRegion, selectedCity]);

  // Top 3 closest lawyers with a known geohash — drives the Near You section
  const nearbyLawyers = useMemo(() => {
    if (!clientGeohash) return [];
    return lawyers
      .filter(l => l.geohash)
      .map(l => ({ ...l, distance: getDistanceBetweenGeohashes(clientGeohash, l.geohash!) }))
      .filter(l => isFinite(l.distance))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 3);
  }, [lawyers, clientGeohash]);

  const hasLocationFilter = Boolean(selectedCountry);
  const hasSpecializationFilter = selectedSpecializations.length > 0;
  const hasFilter = hasLocationFilter || hasSpecializationFilter;
  const locationSummary = selectedCity
    ? [selectedCity, selectedRegion, selectedCountry].filter(Boolean).join(', ')
    : selectedRegion
    ? [selectedRegion, selectedCountry].filter(Boolean).join(', ')
    : selectedCountry ?? '';
  const filterSummary = [locationSummary, selectedSpecializations.join(', ')]
    .filter(Boolean)
    .join(' · ');


  // --- Effects ---

  // Re-sort lawyers by distance whenever geolocation resolves
  useEffect(() => {
    if (!clientGeohash || lawyers.length === 0) return;
    const sorted = [...lawyers]
      .map(l => ({
        ...l,
        distance: l.geohash
          ? getDistanceBetweenGeohashes(clientGeohash, l.geohash)
          : Infinity,
      }))
      .sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
    setLawyers(sorted);
  }, [clientGeohash]);

  // Profiles from the relays, held until oneose or 6 s, for the lawyers just fetched.
  const fetchNostrProfiles = async (apiData: { npub: string; id: number }[], stillWanted: () => boolean): Promise<void> => {
    const pool = new SimplePool();
    const authors = apiData
      .map(l => {
        try {
          const { type, data: pk } = nip19.decode(l.npub);
          return type === 'npub' ? (pk as string) : null;
        } catch { return null; }
      })
      .filter((pk): pk is string => pk !== null);

    if (authors.length === 0) return;

    // Every reachable profile relay, not the fastest three: the profile was published to a
    // different set, and "fastest" changes run to run. A dead relay is still dropped.
    const rankedRelays = await reachableProfileRelays();
    // A newer selectedSpecializations change superseded this fetch while ranking was in
    // flight -- don't open a subscription this effect no longer cares about (P13).
    if (!stillWanted()) { pool.close(rankedRelays); return; }

    return new Promise(resolve => {
      let done = false;
      const newestAt = new Map<string, number>();
      const finish = () => { if (!done) { done = true; resolve(); } };

      try {
        const sub = pool.subscribeMany(rankedRelays, { kinds: [0], authors }, {
          onevent: (ev) => {
            // A stale profile-enrichment event must not patch a roster a newer fetch has
            // already replaced (same root cause as fetchLawyers' own guard below).
            if (!stillWanted()) return;
            // Several relays can return different edits of one profile; the newest must win.
            if (ev.created_at < (newestAt.get(ev.pubkey) ?? -1)) return;
            newestAt.set(ev.pubkey, ev.created_at);
            try {
              const meta = JSON.parse(ev.content);
              const match = apiData.find(l => {
                try { return (nip19.decode(l.npub).data as string) === ev.pubkey; }
                catch { return false; }
              });
              if (!match) return;
              setLawyers(prev =>
                prev.map(l => {
                  if (l.id !== match.id.toString()) return l;
                  return {
                    ...l,
                    name: l.legalName || resolveDisplayName(meta) || meta.username || l.name,
                    image: meta.picture || meta.profileUrl || l.image,
                    about: sanitizeBio(meta.about || meta.bio || l.about),
                    address: meta.address || undefined,
                    practicingSince: typeof meta.practicing_since === 'number' ? meta.practicing_since : undefined,
                    geohash: meta.geohash || undefined,
                    label: meta.label || undefined,
                  };
                })
              );
            } catch { /* malformed metadata — skip */ }
          },
          oneose: () => { sub.close(); finish(); },
        });
        setTimeout(() => { sub.close(); pool.close(rankedRelays); finish(); }, 6000);
      } catch { pool.close(rankedRelays); finish(); }
    });
  };

  // Main data fetch: API → Nostr profiles (held until oneose or 6 s timeout)
  useEffect(() => {
    let cancelled = false;
    fetchGenerationRef.current += 1;

    const fetchLawyers = async () => {
      setIsLoading(true);
      setFetchError(null);
      try {
        const response = await api.get<LawyerDirectoryPage>('/db_api/lawyers', {
          params: lawyerPageParams(selectedSpecializations, 0),
        });
        // A newer selectedSpecializations change superseded this fetch while it was in
        // flight -- its response is stale and must never overwrite whatever the current
        // fetch has since committed (P13: this was previously unconditional, so whichever
        // request's response resolved last won, even a since-superseded one).
        if (cancelled) return;
        if (response.status === 200) {
          const data = response.data.items ?? [];
          setLawyersTotal(response.data.total ?? data.length);
          setLawyers(data.map(toDirectoryLawyer));
          await fetchNostrProfiles(data, () => !cancelled);
        } else if (!cancelled) {
          setFetchError('Could not load lawyers. Please try again.');
        }
      } catch {
        if (!cancelled) setFetchError('Could not connect to the server. Please check your connection and try again.');
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    fetchLawyers();
    return () => { cancelled = true; };
  }, [selectedSpecializations]);

  const loadMoreLawyers = async () => {
    const generation = fetchGenerationRef.current;
    const stillWanted = () => generation === fetchGenerationRef.current;
    setLoadingMore(true);
    try {
      const response = await api.get<LawyerDirectoryPage>('/db_api/lawyers', {
        params: lawyerPageParams(selectedSpecializations, lawyers.length),
      });
      if (!stillWanted()) return;
      const data = response.data.items ?? [];
      setLawyersTotal(response.data.total ?? lawyersTotal);
      setLawyers(prev => {
        const have = new Set(prev.map(l => l.id));
        return [...prev, ...data.map(toDirectoryLawyer).filter(l => !have.has(l.id))];
      });
      await fetchNostrProfiles(data, stillWanted);
    } catch {
      showAlert('Could not load more lawyers. Please try again.', 'danger');
    } finally {
      setLoadingMore(false);
    }
  };

  const loadMoreButton = !isLoading && !fetchError && lawyers.length < lawyersTotal && (
    <Box sx={{ display: 'flex', justifyContent: 'center', mt: 3 }}>
      <Button variant="outlined" onClick={loadMoreLawyers} disabled={loadingMore} sx={{ textTransform: 'none' }}>
        Load more lawyers
      </Button>
    </Box>
  );


  // --- Helpers ---

  function getDistanceBetweenGeohashes(h1: string, h2: string): number {
    try {
      const c1 = geohash.decode(h1);
      const c2 = geohash.decode(h2);
      const R = 6371;
      const dLat = (c2.latitude - c1.latitude) * Math.PI / 180;
      const dLon = (c2.longitude - c1.longitude) * Math.PI / 180;
      const lat1 = c1.latitude * Math.PI / 180;
      const lat2 = c2.latitude * Math.PI / 180;
      const a = Math.sin(dLat / 2) ** 2 + Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
      return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    } catch { return Infinity; }
  }

  const handleSelectLawyer = (lawyer: Lawyer) =>
    sheet.open(`/lawyers/${lawyer.id}/bookings`, { lawyer });

  const clearFilters = () => {
    setSelectedCountry(null);
    setSelectedRegion(null);
    setSelectedCity(null);
    // Returns the SAME array reference when already empty (e.g. only a location filter was
    // set) so React bails out of the update instead of re-triggering the fetch effect on an
    // already-empty specialization filter (P13).
    setSelectedSpecializations(prev => prev.length ? [] : prev);
  };


  // --- Sub-components ---

  const locationInputs = (
    <>
      <Autocomplete
        options={countries}
        value={selectedCountry}
        onChange={(_, value) => {
          setSelectedCountry(value);
          setSelectedRegion(null);
          setSelectedCity(null);
        }}
        disabled={isLoading || countries.length === 0}
        sx={{ flex: 1 }}
        renderInput={(params) => (
          <TextField
            {...params}
            label="Country"
            placeholder="Select country"
            size="small"
          />
        )}
      />

      <Autocomplete
        options={regions}
        value={selectedRegion}
        onChange={(_, value) => {
          setSelectedRegion(value);
          setSelectedCity(null);
        }}
        disabled={isLoading || !selectedCountry || regions.length === 0}
        sx={{ flex: 1 }}
        renderInput={(params) => (
          <TextField
            {...params}
            label="Region"
            placeholder={selectedCountry ? "Select region" : "Select country first"}
            size="small"
          />
        )}
      />

      <Autocomplete
        options={cities}
        value={selectedCity}
        onChange={(_, value) => setSelectedCity(value)}
        disabled={isLoading || !selectedRegion || cities.length === 0}
        sx={{ flex: 1 }}
        renderInput={(params) => (
          <TextField
            {...params}
            label="City / Municipality"
            placeholder={selectedRegion ? "Select city" : "Select region first"}
            size="small"
          />
        )}
      />
    </>
  );
  const locationLabel = selectedCity ?? selectedRegion ?? selectedCountry;
  const clearLocation = () => {
    setSelectedCountry(null);
    setSelectedRegion(null);
    setSelectedCity(null);
  };

  // --- Render ---

  return (
    <>
      {/* Same nav as the landing page (App.tsx) — this route sits outside
          ClientLayout (Routes.tsx) and is reached directly from that nav's
          "Browse Attorneys" link, on the same fixed light theme (main.tsx),
          so it carries the exact same bar rather than separate chrome. */}
      {!embedded && <PublicNav />}

      {/* Same ground as the landing page (App.tsx's outermost `brand.desk`).
          This page is reached straight from that page's nav and carries its
          nav bar, so the two now share a ground rather than this one sitting
          on its own tinted wash — the earlier blue-tinted band read as a
          different surface the moment you crossed the link. */}
      <Box
        sx={{
          // Literal fallback for the bare MUI theme this page's test suite
          // renders under, which has no custom palette group.
          // In the app, `desk` striped the screen: title, sticky search and list alternated
          // with the app's ground below the last card. One ground there.
          bgcolor: (t) => embedded ? t.palette.background.default : t.palette.brand?.desk ?? '#E2D2BF',
          minHeight: embedded ? undefined : "100vh",
          py: embedded ? 0 : { xs: 5, md: 7 },
        }}
      >
        {embedded && !isLoading && !fetchError && (
          <EmbedLawyerList
            lawyers={displayedLawyers}
            areas={practiceAreaOptions}
            selectedArea={selectedSpecializations[0] ?? null}
            onSelectArea={(a) => setSelectedSpecializations(a ? [a] : [])}
            onBook={handleSelectLawyer}
            notice={sheet.notice ?? null}
            onDismissNotice={() => sheet.clearNotice()}
            locationLabel={locationLabel}
            onOpenLocation={() => setLocationOpen(true)}
            nearYou={locationStatus === "granted" && nearbyLawyers.length > 0}
          />
        )}
        {embedded && loadMoreButton}
        <Container maxWidth="lg" sx={embedded ? { pt: 2 } : undefined}>

          {/* Page header */}
          {!embedded && (
          <Box sx={{ mb: 4 }}>
            <Typography variant="overline" color="primary.main" sx={{ display: "block", mb: 0.75 }}>
              Legal Directory
            </Typography>
            <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontSize: "2.25rem", color: "text.primary", mb: 1 }}>
              Available Lawyers
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 500, lineHeight: 1.7 }}>
              Verified legal professionals ready to assist with affidavits, filings, and consultations.
            </Typography>
          </Box>
          )}

          {!embedded && (
          <>
          {/* Location status banners */}
          {locationStatus === "requesting" && (
            <Alert
              severity="info"
              icon={<MyLocationIcon fontSize="small" />}
              sx={{ mb: 3, borderRadius: 2 }}
            >
              <Typography variant="body2" sx={{ mb: 0.5 }}>
                Detecting your location to find nearby lawyers…
              </Typography>
              <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 1 }}>
                Only a location area hash is used — your exact coordinates are never stored or transmitted.
              </Typography>
              <LinearProgress sx={{ borderRadius: 1 }} />
            </Alert>
          )}

          {locationStatus === "denied" && (
            <Alert severity="warning" sx={{ mb: 3, borderRadius: 2 }}>
              Location access denied. Enable it in your browser settings to see lawyers near you.
            </Alert>
          )}

          {/* Near You section — visible only when geolocation granted and at least 1 lawyer has geohash */}
          {locationStatus === "granted" && nearbyLawyers.length > 0 && !isLoading && (
            <Box sx={{ mb: 5 }}>
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 1 }}>
                <MyLocationIcon sx={{ fontSize: 16, color: "primary.main" }} />
                <Typography variant="overline" color="primary.main">
                  Near You
                </Typography>
                {locationAccuracy !== null && (
                  <Chip
                    label={`±${locationAccuracy}m accuracy`}
                    size="small"
                    variant="outlined"
                    sx={{ height: 18, fontSize: "0.65rem" }}
                  />
                )}
              </Stack>
              <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontSize: "1.5rem", color: "text.primary", mb: 1 }}>
                We've found lawyers around your area
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
                Showing the {nearbyLawyers.length} closest verified lawyer{nearbyLawyers.length !== 1 ? 's' : ''} to your current location.
              </Typography>
              <Grid container spacing={3}>
                {nearbyLawyers.map((lawyer, i) => (
                  <Grid key={`nearby-${lawyer.id}`} size={{ xs: 12, sm: 6, lg: 4 }}>
                    <LawyerCard lawyer={lawyer} index={i} onBook={handleSelectLawyer} />
                  </Grid>
                ))}
              </Grid>
              <Divider sx={{ mt: 5 }} />
            </Box>
          )}

          {/* Location filter */}
          <Box
            sx={{
              bgcolor: "brand.surface2",
              border: "1px solid",
              borderColor: "divider",
              borderRadius: 3,
              p: { xs: 3, sm: 4 },
              mb: 4,
            }}
          >
            <Typography variant="overline" color="text.secondary" sx={{ display: "block", mb: 2 }}>
              Filter by Location
            </Typography>

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ alignItems: { sm: 'center' } }}>
              {locationInputs}

              {hasFilter && (
                <IconButton
                  onClick={clearFilters}
                  size="small"
                  title="Clear filters"
                  sx={{
                    border: "1px solid",
                    borderColor: "divider",
                    borderRadius: 1.5,
                    flexShrink: 0,
                    alignSelf: { xs: 'flex-start', sm: 'center' },
                  }}
                >
                  <ClearIcon fontSize="small" />
                </IconButton>
              )}
            </Stack>

            {hasFilter && !isLoading && (
              <Stack direction="row" spacing={1} sx={{ mt: 2, alignItems: "center" }}>
                <Chip
                  label={`${displayedLawyers.length} lawyer${displayedLawyers.length !== 1 ? 's' : ''} in ${filterSummary}`}
                  size="small"
                  color="primary"
                  variant="outlined"
                  onDelete={clearFilters}
                />
              </Stack>
            )}
          </Box>

          </>
          )}

          {/* Specialty filter */}
          {!embedded && (
          <Box
            sx={{
              bgcolor: "brand.surface2",
              border: "1px solid",
              borderColor: "divider",
              borderRadius: 3,
              p: { xs: 3, sm: 4 },
              mb: 4,
            }}
          >
            <Typography variant="overline" color="text.secondary" sx={{ display: "block", mb: 2 }}>
              Filter by Specialty
            </Typography>

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ alignItems: { sm: 'center' } }}>
              <Autocomplete
                multiple
                options={practiceAreaOptions}
                value={selectedSpecializations}
                onChange={(_, value) => setSelectedSpecializations(value)}
                disabled={isLoading}
                sx={{ flex: 1 }}
                renderInput={(params) => (
                  <TextField
                    {...params}
                    label="Practice area"
                    placeholder={selectedSpecializations.length ? undefined : "Select one or more"}
                    size="small"
                  />
                )}
              />

              {hasSpecializationFilter && (
                <IconButton
                  onClick={() => setSelectedSpecializations(prev => prev.length ? [] : prev)}
                  size="small"
                  title="Clear specialty filter"
                  sx={{
                    border: "1px solid",
                    borderColor: "divider",
                    borderRadius: 1.5,
                    flexShrink: 0,
                    alignSelf: { xs: 'flex-start', sm: 'center' },
                  }}
                >
                  <ClearIcon fontSize="small" />
                </IconButton>
              )}
            </Stack>
          </Box>
          )}

          {/* Loading */}
          {isLoading && embedded && (
            <Box sx={{ px: 0.5 }}>
              <Typography component="h1" sx={[embedTitleSx, { mb: 2 }]}>Lawyers</Typography>
              <Skeleton variant="text" width={150} sx={{ fontSize: 13, mb: 1 }} />
              <EmbedCardSkeletons count={6} height={72} />
            </Box>
          )}
          {isLoading && !embedded && (
            <Grid container spacing={3}>
              {Array.from({ length: 3 }).map((_, i) => (
                <Grid key={i} size={{ xs: 12, sm: 6, lg: 4 }}>
                  <LawyerCardSkeleton />
                </Grid>
              ))}
            </Grid>
          )}

          {/* Error */}
          {!isLoading && fetchError && (
            <Alert severity="error" sx={{ mb: 3, borderRadius: 2 }}>
              {fetchError}
            </Alert>
          )}

          {/* Empty */}
          {!isLoading && !fetchError && displayedLawyers.length === 0 && (
            <Box sx={{ textAlign: "center", py: 10 }}>
              <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontSize: "1.5rem", color: "text.primary", mb: 1 }}>
                {hasFilter ? `No lawyers match: ${filterSummary}` : "No lawyers available"}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mb: hasFilter ? 2 : 0 }}>
                {hasFilter
                  ? "Try broadening your search — a wider region or fewer specialties."
                  : "Please check back later for available appointments."}
              </Typography>
              {hasFilter && (
                <Button
                  variant="outlined"
                  color="inherit"
                  size="small"
                  onClick={clearFilters}
                  sx={{ mt: 1, borderRadius: 5, textTransform: "uppercase", letterSpacing: "0.08em", fontSize: "0.78rem" }}
                >
                  Clear filters
                </Button>
              )}
            </Box>
          )}

          {/* Full directory */}
          {!embedded && !isLoading && !fetchError && displayedLawyers.length > 0 && (
            <>
              {hasFilter && (
                <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontSize: "1.35rem", color: "text.primary", mb: 2.5 }}>
                  All Lawyers
                </Typography>
              )}
              <Grid container spacing={3}>
                {displayedLawyers.map((lawyer, i) => (
                  <Grid key={lawyer.id} size={{ xs: 12, sm: 6, lg: 4 }}>
                    <LawyerCard lawyer={lawyer} index={i} onBook={handleSelectLawyer} />
                  </Grid>
                ))}
              </Grid>
            </>
          )}
          {!embedded && loadMoreButton}

        </Container>
      </Box>

      {embedded && (
        <Drawer
          anchor="bottom"
          open={locationOpen}
          onClose={() => setLocationOpen(false)}
          slotProps={{
            paper: {
              role: "dialog",
              "aria-modal": true,
              "aria-labelledby": "location-sheet-title",
              sx: { borderRadius: "18px 18px 0 0", maxHeight: "92dvh", bgcolor: "background.default", backgroundImage: "none" },
            },
          }}
        >
          <Box sx={{ width: 40, height: 4, borderRadius: 4, bgcolor: "divider", mx: "auto", mt: 1 }} />
          <Stack direction="row" sx={{ alignItems: "center", pl: 2, pr: 1, py: 1, borderBottom: 1, borderColor: "divider" }}>
            <Typography id="location-sheet-title" component="h3" sx={{ flex: 1, fontFamily: '"Cormorant Garamond", serif', fontSize: 22, fontWeight: 600 }}>
              Filter by location
            </Typography>
            <IconButton aria-label="Close" onClick={() => setLocationOpen(false)} sx={{ width: 44, height: 44 }}>
              <CloseRoundedIcon />
            </IconButton>
          </Stack>
          <Stack spacing={2} sx={{ p: 2, overflowY: "auto" }}>
            {locationStatus === "requesting" && (
              <Box>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>Detecting your location to find nearby lawyers…</Typography>
                <LinearProgress sx={{ borderRadius: 1 }} />
              </Box>
            )}
            {locationStatus === "denied" && (
              <Typography variant="body2" color="warning.main">
                Location access denied. Enable it in your browser settings to see lawyers near you.
              </Typography>
            )}
            {locationInputs}
          </Stack>
          <Stack direction="row" spacing={1} sx={{ p: 2, pb: 3, borderTop: 1, borderColor: "divider" }}>
            {locationLabel && (
              <Button variant="outlined" color="inherit" onClick={clearLocation} sx={{ minHeight: 48, borderColor: "divider", textTransform: "none" }}>
                Clear
              </Button>
            )}
            <Button variant="contained" fullWidth onClick={() => setLocationOpen(false)} sx={{ minHeight: 48, textTransform: "none" }}>
              Show {displayedLawyers.length} {displayedLawyers.length === 1 ? "lawyer" : "lawyers"}
            </Button>
          </Stack>
        </Drawer>
      )}

      {sheet.element}
    </>
  );
};

export default LawyersPage;
