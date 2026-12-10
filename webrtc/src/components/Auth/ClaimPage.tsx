// Lets a lawyer take the account their Host made for them, with the code, their IBP card and a key.
// A code that "doesn't work", a card that will not scan or a taken roll number points here.
// This runs when the lawyer opens their claim link or slip, or goes to /claim and types the code.

import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Card,
  Checkbox,
  CircularProgress,
  FormControlLabel,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { generateSecretKey, nip19 } from "nostr-tools";
import api, { extractApiError, extractApiErrorCode } from "../Utils/apiClient";
import { showAlert } from "../Utils/AlertContext";
import { validateAndCompress } from "../Utils/imageUtils";
import { InvalidNsecError, signChallenge, signerFromNsec, type LoginSigner } from "../Utils/nostrLogin";
import QrCameraCapture from "../Admin/Auth/signup/QrCameraCapture";
import { applyLoginSideEffects } from "./applyLoginSideEffects";
import { ROLE_HOME, type UnifiedLoginResponse } from "./loginPolicy";

type KeyChoice = "new" | "existing";

const normaliseCode = (s: string) => s.trim().toUpperCase();

function ClaimPage() {
  const navigate = useNavigate();
  const [code, setCode] = useState(() => normaliseCode(window.location.hash.replace(/^#/, "")));
  const [qrImage, setQrImage] = useState("");
  const [typing, setTyping] = useState(false);
  const [roll, setRoll] = useState("");
  const [keyChoice, setKeyChoice] = useState<KeyChoice>("new");
  const [existingNsec, setExistingNsec] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newNsec, setNewNsec] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // Kept across retries: if a claim succeeds but its answer is lost, a fresh key on the next try
  // would strand the account on a key the lawyer never saw.
  const generated = useRef<string | null>(null);

  // The code is a bearer secret until claimed; keep it out of the address bar and browser history.
  useEffect(() => {
    if (window.location.hash) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }, []);

  const onUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setQrImage(await validateAndCompress(file, "idCard"));
    } catch (err) {
      showAlert(err instanceof Error ? err.message : "The photo could not be used.", "danger");
    } finally {
      e.target.value = "";
    }
  };

  const signer = (): LoginSigner => {
    if (keyChoice === "existing") return signerFromNsec(existingNsec);
    generated.current ??= nip19.nsecEncode(generateSecretKey());
    return signerFromNsec(generated.current);
  };

  const submit = async () => {
    setError(null);
    let s: LoginSigner;
    try {
      s = signer();
    } catch (err) {
      setError(err instanceof InvalidNsecError ? err.message : "That key could not be used.");
      return;
    }
    setSubmitting(true);
    try {
      const login = await signChallenge(s);
      const body = {
        code,
        login,
        ...(typing ? { roll_number: roll.trim() } : { ibp_qr_image: qrImage }),
      };
      const resp = await api.post<UnifiedLoginResponse>("/api/lawyer_claim", body, { withCredentials: true });
      applyLoginSideEffects(resp.data, s);
      if (keyChoice === "new") setNewNsec(s.nsec ?? null);
      else navigate(ROLE_HOME.lawyer);
    } catch (err) {
      if (extractApiErrorCode(err) === "IBP_UNAVAILABLE") setTyping(true);
      setError(extractApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const proofReady = typing ? roll.trim().length > 0 : qrImage.length > 0;
  const keyReady = keyChoice === "new" || existingNsec.trim().length > 0;
  const canSubmit = !submitting && code.length > 0 && proofReady && keyReady;

  return (
    <Box sx={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", bgcolor: "grey.50", p: 2 }}>
      <Card sx={{ maxWidth: 480, width: "100%", p: { xs: 3, sm: 4 }, boxShadow: "0 2px 12px rgba(0,0,0,0.06)" }}>
        <Typography variant="h5" sx={{ fontWeight: 700, mb: 1 }}>
          Claim your lawyer account
        </Typography>

        {newNsec ? (
          <Stack spacing={2}>
            <Alert severity="success">Your account is ready and you are logged in.</Alert>
            <Typography variant="body2">
              This is your secret key. It is shown only now. Save it in a password manager or on paper: it is the only
              way back into your account.
            </Typography>
            <Box sx={{ fontFamily: "monospace", fontSize: "0.8rem", p: 1.5, border: 1, borderColor: "divider", borderRadius: 1, wordBreak: "break-all" }}>
              {newNsec}
            </Box>
            <FormControlLabel
              control={<Checkbox checked={saved} onChange={(e) => setSaved(e.target.checked)} />}
              label="I saved my secret key"
            />
            <Button variant="contained" disabled={!saved} onClick={() => navigate(ROLE_HOME.lawyer)}>
              Go to my dashboard
            </Button>
          </Stack>
        ) : (
          <Stack spacing={2.5}>
            <TextField
              label="Claim code"
              value={code}
              onChange={(e) => setCode(normaliseCode(e.target.value))}
              helperText="From your email, slip or link, for example K7QM-4X2P-9RTD."
              slotProps={{ htmlInput: { autoComplete: "off", spellCheck: false } }}
            />

            <Box>
              <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
                Your IBP card
              </Typography>
              {typing ? (
                <TextField
                  label="IBP roll number"
                  value={roll}
                  onChange={(e) => setRoll(e.target.value)}
                  helperText="Your Host will see that this number was typed, not checked with IBP."
                  fullWidth
                  sx={{ mt: 1 }}
                />
              ) : (
                <>
                  <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                    Hold your camera close to the QR code on your IBP ID. We check it with IBP to confirm your roll number.
                  </Typography>
                  {qrImage ? (
                    <Stack sx={{ alignItems: "center" }} spacing={1}>
                      <img src={qrImage} alt="Your IBP card's QR code" style={{ maxHeight: 160, borderRadius: 8 }} />
                      <Button size="small" onClick={() => setQrImage("")}>
                        Retake
                      </Button>
                    </Stack>
                  ) : (
                    <QrCameraCapture
                      onCapture={setQrImage}
                      fallback={
                        <Button variant="outlined" component="label">
                          Upload a photo of the QR code
                          <input type="file" accept="image/*" capture="environment" hidden onChange={onUpload} />
                        </Button>
                      }
                    />
                  )}
                </>
              )}
            </Box>

            <Box>
              <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
                Your key
              </Typography>
              <RadioGroup value={keyChoice} onChange={(e) => setKeyChoice(e.target.value as KeyChoice)}>
                <FormControlLabel value="new" control={<Radio />} label="Create a new key" />
                <FormControlLabel value="existing" control={<Radio />} label="Use a key I already have" />
              </RadioGroup>
              {keyChoice === "existing" && (
                <TextField
                  label="Secret key (nsec)"
                  type="password"
                  value={existingNsec}
                  onChange={(e) => setExistingNsec(e.target.value)}
                  helperText="It stays in this browser. A key that already has a MoreInLaw account cannot be used."
                  fullWidth
                  slotProps={{ htmlInput: { autoComplete: "off" } }}
                />
              )}
            </Box>

            {error && <Alert severity="error">{error}</Alert>}

            <Button
              variant="contained"
              size="large"
              disabled={!canSubmit}
              onClick={submit}
              startIcon={submitting ? <CircularProgress size={18} color="inherit" /> : undefined}
            >
              Claim my account
            </Button>
          </Stack>
        )}
      </Card>
    </Box>
  );
}

export default ClaimPage;
