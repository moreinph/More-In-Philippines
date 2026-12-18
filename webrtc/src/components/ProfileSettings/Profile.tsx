import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
    Box,
    Typography,
    Avatar,
    Tabs,
    Tab,
    Button,
    Alert,
} from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import ManageAccountsIcon from "@mui/icons-material/ManageAccounts";
import RouterIcon from "@mui/icons-material/Router";
import WalletIcon from "@mui/icons-material/Wallet";
import DescriptionIcon from "@mui/icons-material/Description";
import MilitaryTechIcon from "@mui/icons-material/MilitaryTech";
import EventAvailableIcon from "@mui/icons-material/EventAvailable";

import { convertToHex, fetchMetadata, sanitizeBio } from "../Utils/NostrUtilsGlobal";
import VerifiedBadge from "../Utils/VerifiedBadge";
import { usePageTitle } from "../Chat/unreadTitle";
import api from "../Utils/apiClient";

import AccountSettings from "./components/Account";
import NostrSettings from "./components/NostrSettings";
import WalletSettings from "./components/Wallet";
import AffidavitStatus from "./components/AffidavitStatus";
import ProfileBadge from "./components/ProfileBadge";
import CalendarSourcesCard from "./components/CalendarSourcesCard";

const defaultBannerPic = "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcTK1t1LCBqSBTxyrVY0xy_7fXXi9Sn1GdaSJQ&s";
const defaultProfilePic = "https://www.pngall.com/wp-content/uploads/5/Profile-Male-PNG.png";

const tabSx = { textTransform: "none", fontWeight: 600, minHeight: 56 };

const TAB_TITLES: Record<number, string> = {
    0: "Account",
    1: "Nostr Settings",
    2: "Wallet",
    3: "Badge",
    5: "Verification",
    6: "Calendars",
};

/** Profile page: hero identity card + tabbed settings panels. */
function Profile() {
    const navigate = useNavigate();
    const location = useLocation();
    const needsVerification = Boolean(
        (location.state as { openVerificationTab?: boolean } | null)?.openVerificationTab,
    );
    const [activeTab, setActiveTab] = useState(needsVerification ? 5 : 0);
    usePageTitle(`Profile - ${TAB_TITLES[activeTab] ?? "Account"}`);
    const [npub, setNpub] = useState("");
    const [name, setName] = useState("");
    const [picture, setPicture] = useState<string | null>(null);
    const [preview, setPreview] = useState<string | null>(null);
    const [lnUrl, setLnUrl] = useState("");
    const [btcpayUrl, setBtcpayUrl] = useState("");
    const [btcpayStoreId, setBtcpayStoreId] = useState("");
    const [bolt12Offer, setBolt12Offer] = useState("");
    const [onchainAddress, setOnchainAddress] = useState("");
    const [btcpayConfigured, setBtcpayConfigured] = useState(false);
    const [nwcConfigured, setNwcConfigured] = useState(false);
    const [bio, setBio] = useState("");
    const [isLawyer, setIsLawyer] = useState(false);
    const [approvalStatus, setApprovalStatus] = useState<string | null>(null);
    const [rejectionFeedback, setRejectionFeedback] = useState<string | null>(null);
    const [banner, setBanner] = useState<string | null>(null);
    const [bannerPreview, setBannerPreview] = useState<string | null>(null);
    const [address, setAddress] = useState<string>("");
    const [country, setCountry] = useState<string>("");
    const [consultationFee, setConsultationFee] = useState<number | null>(null);
    const [practiceAreas, setPracticeAreas] = useState<string[]>([]);
    const [practicingSince, setPracticingSince] = useState<string>("");

    /** Fetches current user from API and Nostr metadata (name, picture, bio, lud16, banner). */
    useEffect(() => {
        const fetchUser = async () => {
            try {
                const db_result = await api.get(`/db_api/user`);
                const user = db_result.data.user;
                setIsLawyer(user.role === "lawyer");
                setApprovalStatus(user.approval_status ?? null);
                setRejectionFeedback(user.rejection_feedback ?? null);
                setConsultationFee(user.consultation_fee_sats ?? null);
                setBtcpayUrl(user.btcpay_url ?? "");
                setBtcpayStoreId(user.btcpay_store_id ?? "");
                setBolt12Offer(user.bolt12_offer ?? "");
                setOnchainAddress(user.onchain_address ?? "");
                setBtcpayConfigured(Boolean(user.btcpay_configured));
                setNwcConfigured(Boolean(user.nwc_configured));
                setPracticeAreas(Array.isArray(user.practice_areas) ? user.practice_areas : []);

                const userNpub = db_result.data.user.npub;
                setNpub(userNpub);

                const pubkey = convertToHex(userNpub);
                const metadata = await fetchMetadata(pubkey as string);

                const username = metadata?.display_name || metadata?.name || userNpub;
                const profilePic = metadata?.picture || defaultProfilePic;

                setBanner(metadata?.banner || "");
                setBio(sanitizeBio(metadata?.about));
                setLnUrl(metadata?.lud16 || "");
                setAddress(metadata?.address || "");
                setCountry(metadata?.country || "");
                setPracticingSince(metadata?.practicing_since ? String(metadata.practicing_since) : "");
                setName(username);
                setPicture(profilePic);
                setPreview(profilePic);
            } catch (err) {
                console.error(err);
            }
        };
        fetchUser();
    }, []);

    const truncatedNpub = npub
        ? `${npub.slice(0, 12)}…${npub.slice(-8)}`
        : "";

    // Covers all three non-approved lawyer states login.tsx can land here: needs_verification
    // (via openVerificationTab state), and pending/rejected (via role + approval_status,
    // since those land on /profile with no location.state at all).
    const isPendingLawyer = isLawyer && approvalStatus === "pending";
    const isRejectedLawyer = isLawyer && approvalStatus === "rejected";
    const isRestrictedLawyer = needsVerification || isPendingLawyer || isRejectedLawyer;

    return (
        <Box sx={{ minHeight: "100vh", bgcolor: "background.default", py: 5 }}>
            <Box sx={{ maxWidth: 800, mx: "auto", px: { xs: 2, sm: 3 } }}>
                {isRestrictedLawyer ? (
                    <Alert severity={isRejectedLawyer ? "error" : "warning"} sx={{ mb: 2 }}>
                        {needsVerification &&
                            "Verification required to access lawyer features. Complete verification below to continue."}
                        {isPendingLawyer &&
                            "Your account is pending Super Admin approval. Full access will be available once approved."}
                        {isRejectedLawyer &&
                            `Your lawyer application was rejected.${rejectionFeedback ? ` Reason: ${rejectionFeedback}` : ""}`}
                    </Alert>
                ) : (
                    /* The persistent top bar handles tab navigation, but Profile is
                       reachable from the avatar menu on any page — so it still needs a
                       way back to wherever the user came from. */
                    <Button
                        startIcon={<ArrowBackIcon />}
                        onClick={() => navigate(-1)}
                        sx={{ mb: 2, textTransform: "none", fontWeight: 600 }}
                    >
                        Back
                    </Button>
                )}

                {/* Hero card */}
                <Box
                    sx={{
                        bgcolor: "background.paper",
                        borderRadius: 3,
                        overflow: "hidden",
                        boxShadow: 3,
                        mb: 2,
                    }}
                >
                    <Box
                        component="img"
                        src={bannerPreview || banner || defaultBannerPic}
                        sx={{
                            width: "100%",
                            height: 160,
                            objectFit: "cover",
                            display: "block",
                        }}
                    />
                    <Box sx={{ textAlign: "center", mt: -7, pb: 3 }}>
                        <VerifiedBadge verified={isLawyer && approvalStatus === "approved"} avatarSize={100}>
                            <Avatar
                                src={preview || picture || defaultProfilePic}
                                sx={{
                                    width: 100,
                                    height: 100,
                                    border: "4px solid",
                                    borderColor: "background.paper",
                                    mx: "auto",
                                    boxShadow: 8,
                                }}
                            />
                        </VerifiedBadge>
                        <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontWeight: 500, fontSize: "1.5rem", mt: 1 }}>
                            {name || "Loading…"}
                        </Typography>
                        {truncatedNpub && (
                            <Typography
                                variant="caption"
                                color="text.secondary"
                                sx={{ fontFamily: "monospace" }}
                            >
                                {truncatedNpub}
                            </Typography>
                        )}
                    </Box>
                </Box>

                {/* Settings card */}
                <Box
                    sx={{
                        bgcolor: "background.paper",
                        borderRadius: 3,
                        boxShadow: 3,
                    }}
                >
                    <Tabs
                        value={activeTab}
                        onChange={(_, v) => setActiveTab(v)}
                        variant="scrollable"
                        scrollButtons="auto"
                        sx={{ borderBottom: 1, borderColor: "divider", px: 2 }}
                    >
                        <Tab value={0} icon={<ManageAccountsIcon />} iconPosition="start" label="Account" sx={tabSx} />
                        <Tab value={1} icon={<RouterIcon />} iconPosition="start" label="Nostr Settings" sx={tabSx} />
                        <Tab value={2} icon={<WalletIcon />} iconPosition="start" label="Wallet" sx={tabSx} />
                        {/* Badge is lawyer-only: the end-user badge was removed 2026-07-24. Explicit
                            `value`s below (matching the content panels' `activeTab === N` checks)
                            keep every tab's identity fixed regardless of which earlier tabs are
                            hidden for the current role — MUI Tabs otherwise derives an implicit
                            value from position among rendered children, which breaks selection
                            for a non-lawyer `needsVerification` client (Badge/Pro Bono both hidden,
                            shifting Verification's positional index). */}
                        {isLawyer && (
                            <Tab value={3} icon={<MilitaryTechIcon />} iconPosition="start" label="Badge" sx={tabSx} />
                        )}
                        {(isLawyer || needsVerification) && (
                            <Tab value={5} icon={<DescriptionIcon />} iconPosition="start" label="Verification" sx={tabSx} />
                        )}
                        {isLawyer && (
                            <Tab value={6} icon={<EventAvailableIcon />} iconPosition="start" label="Calendars" sx={tabSx} />
                        )}
                    </Tabs>

                    <Box sx={{ p: { xs: 3, sm: 4 } }}>
                        {activeTab === 0 && (
                            <AccountSettings
                                name={name}
                                setName={setName}
                                picture={picture}
                                setPicture={setPicture}
                                preview={preview}
                                setPreview={setPreview}
                                lnUrl={lnUrl}
                                bio={bio}
                                setBio={setBio}
                                banner={banner}
                                setBanner={setBanner}
                                bannerPreview={bannerPreview}
                                setBannerPreview={setBannerPreview}
                                address={address}
                                setAddress={setAddress}
                                country={country}
                                npub={npub}
                                isLawyer={isLawyer}
                                practiceAreas={practiceAreas}
                                setPracticeAreas={setPracticeAreas}
                                practicingSince={practicingSince}
                                setPracticingSince={setPracticingSince}
                                isUnverifiedLawyer={isRestrictedLawyer}
                            />
                        )}
                        {activeTab === 1 && <NostrSettings />}
                        {activeTab === 2 && (
                            <WalletSettings
                                npub={npub}
                                lnUrl={lnUrl}
                                setLnUrl={setLnUrl}
                                btcpayUrl={btcpayUrl}
                                setBtcpayUrl={setBtcpayUrl}
                                btcpayStoreId={btcpayStoreId}
                                setBtcpayStoreId={setBtcpayStoreId}
                                bolt12Offer={bolt12Offer}
                                onchainAddress={onchainAddress}
                                btcpayConfigured={btcpayConfigured}
                                nwcConfigured={nwcConfigured}
                                isLawyer={isLawyer}
                                consultationFee={consultationFee}
                                setConsultationFee={setConsultationFee}

                            />
                        )}
                        {activeTab === 3 && isLawyer && <ProfileBadge />}
                        {/* Value 4 was Pro Bono; codes are generated from the Gain tab only. */}
                        {activeTab === 5 && (isLawyer || needsVerification) && (
                            <AffidavitStatus npub={npub} />
                        )}
                        {activeTab === 6 && isLawyer && <CalendarSourcesCard />}
                    </Box>
                </Box>
            </Box>
        </Box>
    );
}

export default Profile;
