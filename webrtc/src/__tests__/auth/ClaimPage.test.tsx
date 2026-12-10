import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { generateSecretKey, nip19 } from "nostr-tools";
import ClaimPage from "../../components/Auth/ClaimPage";
import api from "../../components/Utils/apiClient";
import { applyLoginSideEffects } from "../../components/Auth/applyLoginSideEffects";

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { post: jest.fn(), get: jest.fn() },
  extractApiError: (err: { message?: string }) => err.message ?? "error",
  extractApiErrorCode: (err: { code?: string }) => err.code,
}));
jest.mock("../../components/Utils/AlertContext", () => ({ showAlert: jest.fn() }));
jest.mock("../../components/Auth/applyLoginSideEffects", () => ({ applyLoginSideEffects: jest.fn() }));
jest.mock("../../components/Utils/nostrLogin", () => ({
  ...jest.requireActual("../../components/Utils/nostrLogin"),
  signChallenge: jest.fn(async (signer: { npub: string }) => ({ npub: signer.npub, signature: "sig", event: { id: "e" } })),
}));
jest.mock("../../components/Admin/Auth/signup/QrCameraCapture", () => ({
  __esModule: true,
  default: ({ onCapture }: { onCapture: (d: string) => void }) => (
    <button type="button" onClick={() => onCapture("data:image/jpeg;base64,QR")}>
      Take photo
    </button>
  ),
}));

const mockedPost = api.post as jest.Mock;
const mockNavigate = jest.fn();
jest.mock("react-router-dom", () => ({
  ...jest.requireActual("react-router-dom"),
  useNavigate: () => mockNavigate,
}));

const coded = (code: string, message: string) => Object.assign(new Error(message), { code });
const OK = { status: "ok", role: "lawyer", npub: "npub1x", token: "jwt", roll_verified: true };

function renderAt(hash = "") {
  window.history.replaceState(null, "", `/claim${hash}`);
  return render(
    <MemoryRouter initialEntries={["/claim"]}>
      <ClaimPage />
    </MemoryRouter>,
  );
}

const claimButton = () => screen.getByRole("button", { name: "Claim my account" });

describe("ClaimPage", () => {
  afterEach(() => jest.clearAllMocks());

  it("fills the code from the link and removes it from the address bar", () => {
    renderAt("#k7qm-4x2p-9rtd");
    expect(screen.getByLabelText("Claim code")).toHaveValue("K7QM-4X2P-9RTD");
    expect(window.location.hash).toBe("");
  });

  it("needs the code and a photo of the IBP card before it can be sent", () => {
    renderAt();
    expect(claimButton()).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Claim code"), { target: { value: "K7QM-4X2P-9RTD" } });
    expect(claimButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Take photo" }));
    expect(claimButton()).toBeEnabled();
  });

  it("claims with a new key, logs in, and shows the key once until the lawyer says it is saved", async () => {
    mockedPost.mockResolvedValueOnce({ data: OK });
    renderAt("#K7QM-4X2P-9RTD");
    fireEvent.click(screen.getByRole("button", { name: "Take photo" }));
    fireEvent.click(claimButton());

    await waitFor(() => expect(applyLoginSideEffects).toHaveBeenCalled());
    const [url, body, cfg] = mockedPost.mock.calls[0];
    expect(url).toBe("/api/lawyer_claim");
    expect(body).toMatchObject({ code: "K7QM-4X2P-9RTD", ibp_qr_image: "data:image/jpeg;base64,QR", login: { signature: "sig" } });
    expect(body.roll_number).toBeUndefined();
    expect(cfg).toEqual({ withCredentials: true });

    const nsec = await screen.findByText(/^nsec1/);
    expect(nsec).toBeInTheDocument();
    const go = screen.getByRole("button", { name: "Go to my dashboard" });
    expect(go).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I saved my secret key/));
    fireEvent.click(go);
    expect(mockNavigate).toHaveBeenCalledWith("/admin/dashboard");
  });

  it("offers the typed roll number when IBP cannot check the card, then sends it without the photo", async () => {
    mockedPost
      .mockRejectedValueOnce(coded("IBP_UNAVAILABLE", "Your IBP card could not be checked. Type your roll number instead."))
      .mockResolvedValueOnce({ data: { ...OK, roll_verified: false } });
    renderAt("#K7QM-4X2P-9RTD");
    fireEvent.click(screen.getByRole("button", { name: "Take photo" }));
    fireEvent.click(claimButton());

    const roll = await screen.findByLabelText("IBP roll number");
    fireEvent.change(roll, { target: { value: "12345" } });
    fireEvent.click(claimButton());

    await waitFor(() => expect(mockedPost).toHaveBeenCalledTimes(2));
    const body = mockedPost.mock.calls[1][1];
    expect(body.roll_number).toBe("12345");
    expect(body.ibp_qr_image).toBeUndefined();
    // The same new key is reused, so a lost answer can't strand an account on a forgotten key.
    expect(body.login.npub).toBe(mockedPost.mock.calls[0][1].login.npub);
  });

  it("shows why a claim was refused, such as a roll number already taken", async () => {
    mockedPost.mockRejectedValueOnce(
      coded("ROLL_NUMBER_TAKEN", "This roll number already belongs to another account. Your code still works; contact the Host."),
    );
    renderAt("#K7QM-4X2P-9RTD");
    fireEvent.click(screen.getByRole("button", { name: "Take photo" }));
    fireEvent.click(claimButton());
    expect(await screen.findByText(/already belongs to another account/)).toBeInTheDocument();
    expect(applyLoginSideEffects).not.toHaveBeenCalled();
  });

  it("uses a key the lawyer already has, and refuses one that is not a secret key", async () => {
    mockedPost.mockResolvedValueOnce({ data: OK });
    renderAt("#K7QM-4X2P-9RTD");
    fireEvent.click(screen.getByRole("button", { name: "Take photo" }));
    fireEvent.click(screen.getByLabelText("Use a key I already have"));

    fireEvent.change(screen.getByLabelText("Secret key (nsec)"), { target: { value: "npub1notasecret" } });
    fireEvent.click(claimButton());
    expect(await screen.findByText(/valid secret key/)).toBeInTheDocument();
    expect(mockedPost).not.toHaveBeenCalled();

    const nsec = nip19.nsecEncode(generateSecretKey());
    fireEvent.change(screen.getByLabelText("Secret key (nsec)"), { target: { value: nsec } });
    fireEvent.click(claimButton());
    await waitFor(() => expect(applyLoginSideEffects).toHaveBeenCalled());
    expect(screen.queryByText(/^nsec1/)).not.toBeInTheDocument();
    expect(mockNavigate).toHaveBeenCalledWith("/admin/dashboard");
  });
});
