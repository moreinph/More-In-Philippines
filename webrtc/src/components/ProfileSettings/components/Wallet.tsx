// Where a lawyer sets how clients pay them: a Bitcoin address, a Lightning offer and an XBTPay
// store. When it fails, an offer, key or address is refused, and the check beside the fields
// says why, or that the lawyer's node didn't answer. This runs when the user opens Profile, then
// Wallet, presses Test offer, or saves.
import { useEffect, useRef, useState } from "react";
import { Box, Typography, TextField, Button, Stack, InputAdornment, Divider, Chip } from "@mui/material";
import { alpha } from "@mui/material/styles";
import CheckCircleOutlineIcon from "@mui/icons-material/CheckCircleOutlined";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import BoltIcon from "@mui/icons-material/Bolt";
import StorefrontIcon from "@mui/icons-material/Storefront";
import KeyIcon from "@mui/icons-material/Key";
//import HubIcon from "@mui/icons-material/Hub";
import CurrencyBitcoinIcon from "@mui/icons-material/CurrencyBitcoin";
import { publishMetadata } from "../../Utils/NostrUtilsMan";
import { publishMetadataExtension } from "../../Utils/NostrUtilsExt";
import { fetchMetadata, convertToHex } from "../../Utils/NostrUtilsGlobal";
import api, { extractApiError } from "../../Utils/apiClient";
import { showAlert } from "../../Utils/AlertContext";
import { paywallFetch } from "../../Utils/paywallClient";
import { useIsEmbedded } from "../../../hooks/useAppNavigate";
import XbtpayAccountBox from "./XbtpayAccountBox";
import BridgeSettingsBox, { type BridgeSettingsHandle } from "./BridgeSettingsBox";

// The paywall refuses a key with any other scope, so these are the whole list, not examples.
const XBTPAY_KEY_PERMISSIONS = ["Create invoice", "View invoices", "View store settings"];

// An offer the node refuses for one of these can never be paid, so saving it is blocked. An
// unreachable node is not on the list: it may only be offline for a moment.
const BOLT12_BLOCKING_CODES = ["BOLT12_INVALID_OFFER", "BOLT12_WRONG_CHAIN", "BOLT12_FIXED_AMOUNT"];

type OfferCheck =
  | null
  | { ok: true; description: string | null; anyAmount: boolean; nodeId: string | null; seconds: string }
  | { ok: false; code: string | null; reason: string };

async function probeOffer(offer: string): Promise<Exclude<OfferCheck, null>> {
  try {
    const res = await paywallFetch(`/probe-bolt12-offer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ offer }),
    });
    const probe = await res.json();
    if (probe.ok === true) {
      return {
        ok: true,
        description: probe.description ?? null,
        anyAmount: Boolean(probe.any_amount),
        nodeId: probe.node_id ?? null,
        seconds: ((Number(probe.millis) || 0) / 1000).toFixed(1),
      };
    }
    // A server without a Lightning node answers in the error shape (`error`), not `reason`.
    return { ok: false, code: probe.code ?? null, reason: probe.reason || probe.error || "The offer couldn't be checked." };
  } catch {
    return { ok: false, code: null, reason: "The offer couldn't be checked. Try again." };
  }
}

interface Props {
  npub: string;
  lnUrl: string;
  setLnUrl: (v: string) => void;
  isLawyer: boolean;
  consultationFee: number | null;
  setConsultationFee: (v: number | null) => void;
  btcpayUrl: string;
  setBtcpayUrl: (v: string) => void;
  btcpayStoreId: string;
  setBtcpayStoreId: (v: string) => void;
  // Whether an encrypted API key is already stored server-side. The key itself is
  // never sent back to the client, so this drives the "configured" hint/placeholder.
  btcpayConfigured: boolean;
  // Same "configured" convention as btcpayConfigured, for the NWC connection string.
  nwcConfigured: boolean;
  /** The lawyer's saved on-chain address (users/lawyer_payment_methods.onchain_address, which
   * GET /db_api/user already returns). Optional so the parent can be wired up separately: until
   * it passes this, the field starts empty and saving it still works. */
  onchainAddress?: string;
  /** The lawyer's saved `lno1…` offer (lawyer_payment_methods.bolt12_offer, from GET /db_api/user). */
  bolt12Offer?: string;
}


/** Wallet/payments tab: lud16 address (all users) + on-chain payout wallet & consultation fee (lawyers). */
export default function WalletSettings({
  npub,
  lnUrl,
  //setLnUrl,
  isLawyer,
  consultationFee,
  setConsultationFee,
  btcpayUrl,
  btcpayStoreId,
  setBtcpayStoreId,
  btcpayConfigured,
  //nwcConfigured,
  onchainAddress,
  bolt12Offer,
}: Props) {
  const embedded = useIsEmbedded();
  const [saving, setSaving] = useState(false);
  const bridgeBox = useRef<BridgeSettingsHandle>(null);
  // Editable copy of the saved address; follows the parent's value whenever it (re)loads.
  const [onchainAddressInput, setOnchainAddressInput] = useState(onchainAddress ?? "");
  useEffect(() => {
    setOnchainAddressInput(onchainAddress ?? "");
  }, [onchainAddress]);
  // Write-only: the stored key is never returned, so this stays empty on load. A non-empty
  // value means the lawyer is (re)setting the key; empty means "leave the stored key as-is".
  const [btcpayApiKey, setBtcpayApiKey] = useState("");
  // `savedOffer` is what the server holds, so Save re-checks only an offer that changed.
  const [offerInput, setOfferInput] = useState(bolt12Offer ?? "");
  const [savedOffer, setSavedOffer] = useState(bolt12Offer ?? "");
  useEffect(() => {
    setOfferInput(bolt12Offer ?? "");
    setSavedOffer(bolt12Offer ?? "");
  }, [bolt12Offer]);
  const [offerCheck, setOfferCheck] = useState<OfferCheck>(null);
  const [testingOffer, setTestingOffer] = useState(false);
  // The store check's answer, shown beside the fields instead of as a toast so the reason
  // stays on screen while the lawyer fixes the key. Cleared on any edit: it describes the
  // store and key that were just saved, not what is typed now.
  const [storeCheck, setStoreCheck] = useState<
    null | { ok: true; onchain: boolean | null } | { ok: false; reason: string }
  >(null);
  // Same write-only convention as btcpayApiKey.
  //const [nwcConnection, setNwcConnection] = useState("");
  //const [testingWallet, setTestingWallet] = useState(false);
  // Drives the "Checking lightning address connection…" caption under the Save button
  // while the non-blocking probes below run — separate from `saving`, which now resets
  // as soon as the actual save completes (see handleSave).
  const [checkingConnections, setCheckingConnections] = useState(false);

  // Manual, on-demand consistency check — separate from Save so Save itself stays
  // instant. Mints a disposable invoice via the lightning address, then asks the NWC
  // wallet if it recognizes that exact invoice: if it does, the SAME wallet minted it;
  // if not, either they're different wallets or the check itself was inconclusive
  // (relay hiccup, wrong NWC scope) — either way this only ever warns, never blocks
  // saving, since the two failure modes can't be told apart.

  /*const testWalletMatch = async () => {
    setTestingWallet(true);
    try {
      const res = await paywallFetch(`/probe-wallet-match`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lightning_contact: lnUrl.trim(),
          nwc_connection: nwcConnection.trim(),
          amount_sats: consultationFee || 1000,
        }),
      });
      const probe = await res.json();
      if (probe.matches) {
        showAlert("Confirmed — this NWC connection controls the same wallet as your Lightning address.", "success");
      } else {
        showAlert(probe.reason || "Could not confirm these belong to the same wallet.", "warning");
      }
    } catch {
      showAlert("Network error — couldn't run the test. Try again.", "warning");
    } finally {
      setTestingWallet(false);
    }
  };*/

  const testOffer = async () => {
    setTestingOffer(true);
    setOfferCheck(await probeOffer(offerInput.trim()));
    setTestingOffer(false);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const offer = offerInput.trim();
      if (isLawyer && offer && offer !== savedOffer.trim()) {
        const check = await probeOffer(offer);
        setOfferCheck(check);
        if (!check.ok && check.code && BOLT12_BLOCKING_CODES.includes(check.code)) return;
      }
      // The bridge saves to the paywall first: a refused bridge stops the whole save, as an
      // unusable offer does, so the lawyer never sees "saved" over a bridge that wasn't.
      if (isLawyer && bridgeBox.current && !(await bridgeBox.current.save())) return;

      const accountInfo = JSON.parse(localStorage.getItem("accountInfo") || "{}");
      const signerType = accountInfo.signerType;
      const address = lnUrl.trim();

      // kind-0 replaces the ENTIRE profile on publish, so fetch the current metadata
      // and override only lud16 — otherwise we'd wipe name/picture/bio/etc.
      const pubkey = convertToHex(npub);
      const current = (pubkey ? await fetchMetadata(pubkey) : null) || {};
      const opts = {
        displayName: current.display_name || current.name || "",
        bio: current.about,
        lnUrl: address,
        profilePicture: current.picture,
        banner: current.banner,
        address: current.address,
        geohash: current.geohash,
        label: current.label,
        practicingSince: current.practicing_since,
      };

      if (signerType === "nip-07") await publishMetadataExtension(opts);
      else await publishMetadata(accountInfo.nsec, opts);

      // Lawyers additionally persist the payout wallet + fee to the DB — this is what
      // the paywall reads when generating a booking invoice. Clients skip this.
      // On-chain address is DB-only (no Nostr equivalent).
      if (isLawyer) {
        const trimmedKey = btcpayApiKey.trim();
        //const trimmedNwc = nwcConnection.trim();
        await api.patch("/db_api/user/payment_settings", {
          lightning_contact: address,
          consultation_fee_sats: consultationFee ?? undefined,
          btcpay_url: btcpayUrl.trim() || undefined,
          btcpay_store_id: btcpayStoreId.trim() || undefined,
          btcpay_api_key: trimmedKey || undefined,
          //nwc_connection: trimmedNwc || undefined,
          // Empty leaves the saved address as it is (the backend COALESCEs it), so clearing
          // the field never wipes it by accident. The backend checks it's a real address.
          onchain_address: onchainAddressInput.trim() || undefined,
          // Sent every time, unlike the fields above: the backend stores it as given, so ""
          // is how the lawyer removes an offer.
          bolt12_offer: offerInput.trim(),
        });
        setSavedOffer(offerInput.trim());
      } else {
        // Clients aren't allowed on the lawyer-only payment_settings endpoint, but still
        // need their lud16 persisted to the DB (not just Nostr) — it's the refund
        // destination for a cancelled paid booking (see services::refunds on the backend).
        await api.patch("/db_api/user/lightning_contact", {
          lightning_contact: address,
        });
      }

      showAlert("Wallet settings saved!", "success");
      // The save itself is done — reset the button now rather than in `finally`, so it
      // doesn't stay disabled/"Saving…" for however long the non-blocking probes below
      // take (NWC's can run up to ~10s). Those probes still run and surface their own
      // warnings independently; they just don't gate the button anymore.
      setSaving(false);

      if (isLawyer) {
        setCheckingConnections(true);
      }
      try {
        // Non-blocking LNURL/LUD-21 probe (lawyers only): warn — but never block — if the
        // saved lud16 won't resolve or lacks LUD-21 `verify`. Without verify, client
        // Lightning payments fall back to an on-chain invoice on the lawyer's OWN BTCPay
        // store instead — the platform never custodies funds either way, but that fallback
        // only works if the BTCPay Server section below is also filled in.
        if (isLawyer && address) {
          try {
            const params = new URLSearchParams({ address });
            if (consultationFee) params.set("amount_sats", String(consultationFee));
            const res = await paywallFetch(`/probe-lnurl?${params.toString()}`);
            const probe = await res.json();
            if (!probe.resolves) {
              showAlert(
                `Saved — but your Lightning address couldn't be reached: ${probe.reason || "unreachable"}. Clients may be unable to pay by Lightning; double-check the address.`,
                "warning",
              );
            } else if (!probe.supports_verify) {
              const hasBtcpayStore = btcpayStoreId.trim() && (btcpayApiKey.trim() || btcpayConfigured);
              showAlert(
                hasBtcpayStore
                  ? "Saved. Note: this Lightning address doesn't support instant confirmation (LUD-21), so client payments will fall back to an on-chain invoice on your BTCPay store instead."
                  : "Saved. Warning: this Lightning address doesn't support instant confirmation (LUD-21), and you haven't configured a BTCPay store below — clients won't be able to pay you at all until you set one up.",
                "warning",
              );
            }
          } catch {
            // Best-effort only; a probe failure must never affect the save.
          }
        }

        // Non-blocking XBTPay probe (lawyers only): test-call the store the lawyer just
        // configured. We can only probe when the API key was entered this session (it's
        // write-only), so skip when the field is empty but a key is already stored. No URL
        // is sent: the server is the operator's, and the paywall ignores any submitted one.
        if (isLawyer && btcpayStoreId.trim() && btcpayApiKey.trim()) {
          try {
            const res = await paywallFetch(`/probe-btcpay`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                btcpay_store_id: btcpayStoreId.trim(),
                btcpay_api_key: btcpayApiKey.trim(),
              }),
            });
            const probe = await res.json();
            setStoreCheck(
              probe.reachable
                ? {
                    ok: true,
                    // A paywall without a shared XBTPay server answers without the flag.
                    onchain: typeof probe.onchain === "boolean" ? probe.onchain : null,
                  }
                : { ok: false, reason: probe.reason || "unreachable" },
            );
          } catch {
            // Best-effort only; a probe failure must never affect the save.
          }
        }

        // Non-blocking NWC probe (lawyers only): only when a connection string was
        // entered this session (write-only, same reasoning as the BTCPay API key probe).
        {/*if (isLawyer && nwcConnection.trim()) {
          try {
            const res = await paywallFetch(`/probe-nwc`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ nwc_connection: nwcConnection.trim() }),
            });
            const probe = await res.json();
            if (!probe.reachable) {
              showAlert(
                `Saved — but your NWC connection couldn't be verified: ${probe.reason || "unreachable"}. Automatic Lightning confirmation via NWC may not work until this is fixed.`,
                "warning",
              );
            } else if (!probe.supports_lookup_invoice) {
              showAlert(
                "Saved. Warning: this NWC connection can't call lookup_invoice, so it can't be used to confirm payments. Grant a connection scoped to at least lookup_invoice.",
                "warning",
              );
            }
          } catch {
            // Best-effort only; a probe failure must never affect the save.
          }
        }*/}
      } finally {
        // Runs once all three probes above have settled, regardless of whether any of
        // them raised a warning — this is what makes the "Checking…" caption disappear.
        setCheckingConnections(false);
      }
    } catch (err) {
      console.error(err);
      showAlert(extractApiError(err) || "Failed to save wallet settings.", "danger");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Box>
      <Typography variant="caption"
      sx={{
          fontWeight: 800,
          fontSize: 20,
          letterSpacing: 0.5,
          color: "text.primary",
          display: "block",
      }}>Wallet</Typography>
      {/*<Box
        sx={{
          borderLeft: "3px solid",
          borderColor: "primary.light",
          pl: 1.5,
          py: 0.75,
          // `grey.50` is #fafafa in BOTH themes — it never flips, so text.secondary on it was
          // unreadable in dark mode. brand.surface2 is a real theme token.
          bgcolor: "brand.surface2",
          borderRadius: "0 4px 4px 0",
          mb: 3,
        }}
      >
        <Typography variant="body2" color="text.secondary">
          {isLawyer
            ? "These wallets receive clients' booking payments — directly to you, never through MoreInLaw. Lightning is used for instant payments when your wallet supports it; otherwise (and whenever a client pays on-chain directly) it settles as an on-chain invoice on your own BTCPay store. Set your consultation fee below."
            : "A Lightning address (lud16) lets others send you Bitcoin — e.g. tips or zaps. This is optional; leave it empty if you don't use Lightning."}
        </Typography>
      </Box>*/}

      <Stack spacing={2.5}>

        {/* <TextField
          label="Lightning address (lud16)"
          placeholder="you@walletofsatoshi.com"
          helperText="Self-hosted LNURL server? Paste the full URL instead, e.g. http://192.168.1.50/.well-known/lnurlp/username"
          value={lnUrl}
          onChange={(e) => setLnUrl(e.target.value)}
          size="small"
          fullWidth
          slotProps={{
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <BoltIcon fontSize="small" color="warning" />
                </InputAdornment>
              ),
            },
          }}
        /> */}

        {isLawyer && (
          <>
            <Divider sx={{ my: 1 }} />
            <Typography variant="caption"
              sx={{ fontWeight: 800, fontSize: 20, letterSpacing: 0.5, color: "text.primary", display: "block" }}>
              On-chain XBT address
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
              Where clients send on-chain payments straight to you, from an XBT wallet, on servers
              that take on-chain payments this way. Each booking asks for a slightly different amount (a
              few sats under your fee) so its payment can be recognised. Use an address from a wallet you control, such as Shrike. A single-signature
              (bc1q…) or Taproot (bc1p…) address works best. Use a different wallet from your XBTPay
              store's: if they share one, XBTPay can hand out this address and a payment would count
              twice, so MoreInLaw refuses it.
            </Typography>
            <TextField
              label="XBT address"
              placeholder="bc1q…"
              value={onchainAddressInput}
              onChange={(e) => setOnchainAddressInput(e.target.value)}
              size="small"
              fullWidth
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <CurrencyBitcoinIcon fontSize="small" color="warning" />
                    </InputAdornment>
                  ),
                },
              }}
            />

            <Divider sx={{ my: 1 }} />
            <Typography variant="caption"
              sx={{ fontWeight: 800, fontSize: 20, letterSpacing: 0.5, color: "text.primary", display: "block" }}>
              Lightning offer (BOLT12)
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
              {embedded
                ? "Clients pay you straight to your own Lightning Fork node. MoreInLaw can't spend from it."
                : "Clients pay you over Lightning, straight to your own Lightning Fork node. MoreInLaw only asks your node for an invoice per booking. It never holds the money and can't spend from your node."}
            </Typography>
            <TextField
              label="Lightning offer"
              placeholder="lno1…"
              value={offerInput}
              onChange={(e) => {
                setOfferInput(e.target.value);
                setOfferCheck(null);
              }}
              size="small"
              fullWidth
              helperText={
                embedded
                  ? "Use the copy button in your dashboard: Receive, then Reusable offer."
                  : "In your Lightning Fork dashboard: Receive, then Reusable offer, then the copy button. Don't copy it from a terminal. Long strings can come out changed."
              }
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <BoltIcon fontSize="small" color="warning" />
                    </InputAdornment>
                  ),
                },
              }}
            />
            {offerCheck?.ok === true && (
              <Stack
                role="status"
                direction="row"
                spacing={1.5}
                useFlexGap
                sx={(theme) => ({
                  flexWrap: "wrap",
                  alignItems: "center",
                  p: "12px 16px",
                  borderRadius: 1,
                  bgcolor: alpha(theme.palette.success.main, 0.12),
                })}
              >
                <CheckCircleOutlineIcon fontSize="small" color="success" aria-hidden />
                <Typography variant="body2">
                  Offer checked and test invoice received in {offerCheck.seconds} s.
                </Typography>
                {offerCheck.description && <Chip size="small" label={offerCheck.description} />}
                {offerCheck.anyAmount && <Chip size="small" label="Any amount" />}
                {offerCheck.nodeId && (
                  <Chip size="small" label={`node ${offerCheck.nodeId}`} sx={{ fontFamily: "monospace" }} />
                )}
              </Stack>
            )}
            {offerCheck?.ok === false && (
              <Stack
                role="alert"
                direction="row"
                spacing={1.5}
                sx={(theme) => ({
                  alignItems: "flex-start",
                  p: "12px 16px",
                  borderRadius: 1,
                  bgcolor: alpha(theme.palette.warning.main, 0.12),
                })}
              >
                <WarningAmberIcon fontSize="small" color="warning" aria-hidden sx={{ mt: "2px" }} />
                <Typography variant="body2">{offerCheck.reason}</Typography>
              </Stack>
            )}
            <Box>
              <Button
                variant="outlined"
                size="small"
                fullWidth={embedded}
                onClick={testOffer}
                disabled={testingOffer || !offerInput.trim()}
                sx={{ textTransform: "none" }}
              >
                {testingOffer ? "Testing…" : "Test offer"}
              </Button>
              {!embedded && (
                <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                  The test asks your node for an invoice and pays nothing. It shows that clients will reach you.
                </Typography>
              )}
            </Box>

            <BridgeSettingsBox ref={bridgeBox} />

            <Divider sx={{ my: 1 }} />
            <Typography variant="caption"
              sx={{ fontWeight: 800, fontSize: 20, letterSpacing: 0.5, color: "text.primary", display: "block" }}>
              XBTPay
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
              Clients pay you on-chain through your own XBTPay store. The money goes straight to your wallet; MoreInLaw never holds it.
            </Typography>

            <XbtpayAccountBox />

            <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", md: "1fr 1fr" }, gap: 2.5 }}>
              <TextField
                label="Store ID"
                placeholder="e.g. FN7HP57pAw5rEZKpT8zD…"
                value={btcpayStoreId}
                onChange={(e) => {
                  setBtcpayStoreId(e.target.value);
                  setStoreCheck(null);
                }}
                size="small"
                fullWidth
                helperText="In XBTPay: Store Settings, then General."
                slotProps={{
                  input: {
                    startAdornment: (
                      <InputAdornment position="start">
                        <StorefrontIcon fontSize="small" color="warning" />
                      </InputAdornment>
                    ),
                  },
                }}
              />

              <TextField
                label="API key"
                type="password"
                value={btcpayApiKey}
                onChange={(e) => {
                  setBtcpayApiKey(e.target.value);
                  setStoreCheck(null);
                }}
                size="small"
                fullWidth
                placeholder={btcpayConfigured ? "•••••••• (key configured — leave blank to keep)" : "XBTPay API key"}
                helperText={
                  btcpayConfigured
                    ? "A key is already stored. Enter a new key only to replace it; leave blank to keep the current one."
                    : "Stored encrypted. It is never shown again after saving."
                }
                slotProps={{
                  input: {
                    startAdornment: (
                      <InputAdornment position="start">
                        <KeyIcon fontSize="small" color="warning" />
                      </InputAdornment>
                    ),
                  },
                }}
              />
            </Box>

            <Box>
              <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                Give the key exactly these permissions, for this store only
              </Typography>
              <Stack component="ul" direction={embedded ? "column" : "row"} useFlexGap sx={{ flexWrap: "wrap", gap: embedded ? "8px" : "8px 24px", listStyle: "none", m: 0, p: 0 }}>
                {XBTPAY_KEY_PERMISSIONS.map((name) => (
                  <Stack component="li" key={name} direction="row" spacing={1} sx={{ alignItems: "center" }}>
                    <CheckCircleOutlineIcon fontSize="small" color="success" aria-hidden />
                    <Typography variant="body2">{name}</Typography>
                  </Stack>
                ))}
              </Stack>
              <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                A key with any other permission is refused, so a leaked key can’t move your money.
              </Typography>
            </Box>

            {storeCheck?.ok === true && (
              <Stack
                role="status"
                direction="row"
                spacing={1.5}
                useFlexGap
                sx={(theme) => ({
                  flexWrap: "wrap",
                  alignItems: "center",
                  p: "12px 16px",
                  borderRadius: 1,
                  bgcolor: alpha(theme.palette.success.main, 0.12),
                })}
              >
                <CheckCircleOutlineIcon fontSize="small" color="success" aria-hidden />
                <Typography variant="body2">
                  {storeCheck.onchain === null ? "Store connected." : "Store connected. It takes:"}
                </Typography>
                {storeCheck.onchain && <Chip size="small" label="On-chain" />}
              </Stack>
            )}
            {storeCheck?.ok === false && (
              <Stack
                role="alert"
                direction="row"
                spacing={1.5}
                sx={(theme) => ({
                  alignItems: "flex-start",
                  p: "12px 16px",
                  borderRadius: 1,
                  bgcolor: alpha(theme.palette.warning.main, 0.12),
                })}
              >
                <WarningAmberIcon fontSize="small" color="warning" aria-hidden sx={{ mt: "2px" }} />
                <Typography variant="body2">{storeCheck.reason}</Typography>
              </Stack>
            )}
          </>
        )}

        {/* {isLawyer && (
          <>
            <Divider sx={{ my: 1 }} />
            <Typography variant="caption"
              sx={{ fontWeight: 800, fontSize: 20, letterSpacing: 0.5, color: "text.primary", display: "block" }}>
              Nostr Wallet Connect (NWC)
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
              Optional. Lets MoreInLaw confirm Lightning payments automatically even if your
              wallet doesn't support instant confirmation (LUD-21) — without needing a whole
              separate BTCPay store. Works with Alby Hub, Mutiny, Coinos, and other NWC-capable
              wallets. Grant a read-only connection scoped to <code>lookup_invoice</code> only —
              never share a connection that can also <code>pay_invoice</code>.
            </Typography>

            <TextField
              label="NWC connection string"
              type="password"
              value={nwcConnection}
              onChange={(e) => setNwcConnection(e.target.value)}
              size="small"
              fullWidth
              placeholder={nwcConfigured ? "•••••••• (connection configured — leave blank to keep)" : "nostr+walletconnect://..."}
              helperText={
                nwcConfigured
                  ? "A connection is already stored. Enter a new one only to replace it; leave blank to keep the current one."
                  : "Stored encrypted; never shown again after saving."
              }
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <HubIcon fontSize="small" color="warning" />
                    </InputAdornment>
                  ),
                },
              }}
            />

            {Boolean(lnUrl.trim() && nwcConnection.trim()) && (
              <Button
                variant="outlined"
                size="small"
                onClick={testWalletMatch}
                disabled={testingWallet}
                sx={{ textTransform: "none", alignSelf: "flex-start" }}
              >
                {testingWallet ? "Testing…" : "Test connection"}
              </Button>
            )}

          </>
        )} */}

        {isLawyer && (
          <>
          <Divider sx={{ my: 3 }} />
            <Typography variant="caption"
          sx={{
              fontWeight: 800,
              fontSize: 20,
              letterSpacing: 0.5,
              color: "text.primary",
              display: "block",
            }}>Consultation Fee</Typography>
            <TextField
              label="Consultation fee (sats)"
              type="number"
              value={consultationFee ?? ""}
              onChange={(e) =>
                setConsultationFee(e.target.value === "" ? null : Number(e.target.value))
              }
              size="small"
              fullWidth
              helperText="Amount a client pays to book a consultation with you."
            />
          </>
        )}
        <Box>
          <Button
            variant="contained"
            size="large"
            fullWidth
            onClick={handleSave}
            disabled={saving}
            sx={{ textTransform: "none", fontWeight: 600 }}
          >
            {saving ? "Saving…" : "Save payment settings"}
          </Button>
          {checkingConnections && (
            <Typography variant="caption" color="text.secondary" sx={{ textAlign: "start", display: "block", mt: 0.5}}>
              Checking lightning address connection…
            </Typography>
          )}
        </Box>
      </Stack>
    </Box>
  );
}
