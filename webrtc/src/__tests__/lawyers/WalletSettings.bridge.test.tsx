import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import WalletSettings from "../../components/ProfileSettings/components/Wallet";
import api from "../../components/Utils/apiClient";

const paywallFetch = jest.fn();
jest.mock("../../components/Utils/paywallClient", () => ({
  __esModule: true,
  paywallFetch: (...args: unknown[]) => paywallFetch(...args),
}));

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { patch: jest.fn(() => Promise.resolve({ data: {} })) },
  extractApiError: () => "",
}));

const showAlert = jest.fn();
jest.mock("../../components/Utils/AlertContext", () => ({
  __esModule: true,
  showAlert: (...args: unknown[]) => showAlert(...args),
}));

jest.mock("../../components/Utils/NostrUtilsMan", () => ({
  __esModule: true,
  publishMetadata: jest.fn(() => Promise.resolve()),
}));
jest.mock("../../components/Utils/NostrUtilsExt", () => ({
  __esModule: true,
  publishMetadataExtension: jest.fn(() => Promise.resolve()),
}));
jest.mock("../../components/Utils/NostrUtilsGlobal", () => ({
  __esModule: true,
  fetchMetadata: jest.fn(() => Promise.resolve({})),
  convertToHex: jest.fn(() => "ab".repeat(32)),
}));

const patch = (api as unknown as { patch: jest.Mock }).patch;

const FP = "CE:D3:3A:76:E0:90:E6:86:DE:09:EC:FD:21:EC:B3:93:14:66:C6:D3:E4:AF:51:64:EF:E2:95:39:8B:98:3C:4A";
const SECRET_CODE = "lfbridge:eyJzZWNyZXQiOnRydWV9";
const SECRET_MAC = "0201036c6e6402f801030a10";

const SAVED = {
  configured: true,
  enabled: true,
  label: "Office bridge",
  bridge_url: "https://203.0.113.5:8080",
  recv_node_url: "https://203.0.113.6:8080",
  recv_tls_cert_sha256: FP,
  last_health_check_at: null,
  updated_at: "2026-12-10T01:00:00Z",
};

const PROBE_OK = {
  ok: true,
  bridge: { ok: true, code: null, reason: null, spread: 0.015, min_sats: 1000, max_sats: 150000 },
  node: { ok: true },
  fee: { ok: true, fee_sats: 1000, code: null, reason: null },
};

type Reply = { status?: number; body: unknown };

/** One reply per paywall path; anything else answers like the store/LNURL probes do. */
function paywallReplies(replies: Record<string, Reply>) {
  paywallFetch.mockImplementation((path: string, init?: { method?: string }) => {
    const key = `${init?.method ?? "GET"} ${path}`;
    const r = replies[key];
    const status = r?.status ?? 200;
    return Promise.resolve({
      ok: status < 400,
      status,
      json: () => Promise.resolve(r ? r.body : { reachable: true, onchain: true }),
    });
  });
}

const calls = (key: string) =>
  paywallFetch.mock.calls.filter(([path, init]) => `${init?.method ?? "GET"} ${path}` === key);

const sentBody = (key: string) => JSON.parse(calls(key)[0][1].body);

function renderWallet(path = "/profile") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <WalletSettings
        npub="npub1test"
        lnUrl=""
        setLnUrl={() => {}}
        isLawyer
        consultationFee={1000}
        setConsultationFee={() => {}}
        btcpayUrl=""
        setBtcpayUrl={() => {}}
        btcpayStoreId=""
        setBtcpayStoreId={() => {}}
        btcpayConfigured={false}
        nwcConfigured={false}
      />
    </MemoryRouter>,
  );
}

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

const fillNewBridge = () => {
  fireEvent.click(screen.getByRole("switch", { name: /Accept BTC payments through my bridge/ }));
  type("Bridge code", SECRET_CODE);
  type("Receiving node address", "https://203.0.113.6:8080");
  type("Certificate fingerprint", FP);
  type("Invoice key", SECRET_MAC);
};

const clickSave = () => fireEvent.click(screen.getByRole("button", { name: "Save payment settings" }));

beforeEach(() => {
  paywallFetch.mockReset();
  showAlert.mockReset();
  patch.mockClear();
  localStorage.setItem("accountInfo", JSON.stringify({ signerType: "nsec", nsec: "nsec1x" }));
});

describe("Wallet tab: BTC → XBT bridge", () => {
  it("stays hidden when the server has no bridges", async () => {
    paywallReplies({ "GET /bridge-settings": { body: { available: false, approved: true, settings: null } } });
    renderWallet();

    await waitFor(() => expect(calls("GET /bridge-settings")).toHaveLength(1));
    expect(screen.queryByText("BTC → XBT bridge")).not.toBeInTheDocument();
  });

  it("shows the saved setup without any secret, and keeps blank secrets on Save", async () => {
    paywallReplies({
      "GET /bridge-settings": { body: { available: true, approved: true, settings: SAVED } },
      "POST /bridge-settings": { body: { available: true, approved: true, settings: SAVED } },
    });
    renderWallet();

    expect(await screen.findByText("BTC → XBT bridge")).toBeInTheDocument();
    expect(screen.getByText(/Office bridge/)).toBeInTheDocument();
    expect(screen.getByLabelText("Receiving node address")).toHaveValue("https://203.0.113.6:8080");
    expect(screen.getByLabelText("Certificate fingerprint")).toHaveValue(FP);
    expect(screen.getByLabelText("Bridge code")).toHaveValue("");
    expect(screen.getByLabelText("Invoice key")).toHaveValue("");

    // Nothing changed: Save doesn't touch the bridge at all.
    clickSave();
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(calls("POST /bridge-settings")).toHaveLength(0);
    expect(calls("POST /probe-bridge")).toHaveLength(0);

    // Turning it off saves with blank secrets, which the server reads as "keep".
    fireEvent.click(screen.getByRole("switch", { name: /Accept BTC payments through my bridge/ }));
    clickSave();
    await waitFor(() => expect(calls("POST /bridge-settings")).toHaveLength(1));
    expect(sentBody("POST /bridge-settings")).toEqual({
      enabled: false,
      bridge_code: "",
      recv_node_url: "https://203.0.113.6:8080",
      recv_tls_cert_sha256: FP,
      recv_invoice_macaroon: "",
    });
  });

  it("Test bridge sends the typed values and shows the bridge's limits", async () => {
    paywallReplies({
      "GET /bridge-settings": { body: { available: true, approved: true, settings: null } },
      "POST /probe-bridge": { body: PROBE_OK },
    });
    renderWallet();
    await screen.findByText("BTC → XBT bridge");
    fillNewBridge();

    fireEvent.click(screen.getByRole("button", { name: "Test bridge" }));

    expect(await screen.findByText(/Your bridge answered and your node took the key/)).toBeInTheDocument();
    expect(screen.getByText("Fee 1.5%")).toBeInTheDocument();
    expect(screen.getByText("1,000–150,000 sats")).toBeInTheDocument();
    expect(sentBody("POST /probe-bridge")).toMatchObject({ bridge_code: SECRET_CODE, recv_invoice_macaroon: SECRET_MAC });
  });

  it("saves a new setup only after the test, and clears the secrets once stored", async () => {
    paywallReplies({
      "GET /bridge-settings": { body: { available: true, approved: true, settings: null } },
      "POST /probe-bridge": { body: PROBE_OK },
      "POST /bridge-settings": { body: { available: true, approved: true, settings: SAVED } },
    });
    renderWallet();
    await screen.findByText("BTC → XBT bridge");
    fillNewBridge();

    clickSave();

    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(calls("POST /probe-bridge")).toHaveLength(1);
    expect(sentBody("POST /bridge-settings")).toEqual({
      enabled: true,
      bridge_code: SECRET_CODE,
      recv_node_url: "https://203.0.113.6:8080",
      recv_tls_cert_sha256: FP,
      recv_invoice_macaroon: SECRET_MAC,
    });
    await waitFor(() => expect(screen.getByLabelText("Bridge code")).toHaveValue(""));
    expect(screen.getByLabelText("Invoice key")).toHaveValue("");
  });

  it("refuses to save a key that could spend, and saves nothing else either", async () => {
    paywallReplies({
      "GET /bridge-settings": { body: { available: true, approved: true, settings: null } },
      "POST /probe-bridge": {
        body: {
          ...PROBE_OK,
          ok: false,
          node: {
            ok: false,
            code: "RECV_MACAROON_TOO_POWERFUL",
            reason: "This key can do more than make invoices. Bake an invoice-only key so MoreInLaw can never spend from your node.",
          },
        },
      },
    });
    renderWallet();
    await screen.findByText("BTC → XBT bridge");
    fillNewBridge();

    clickSave();

    expect(await screen.findByText(/This key can do more than make invoices/)).toBeInTheDocument();
    expect(calls("POST /bridge-settings")).toHaveLength(0);
    expect(patch).not.toHaveBeenCalled();
  });

  it("still saves when the bridge is only offline, and says so", async () => {
    paywallReplies({
      "GET /bridge-settings": { body: { available: true, approved: true, settings: null } },
      "POST /probe-bridge": {
        body: {
          ok: false,
          bridge: { ok: false, code: "BRIDGE_UNREACHABLE", reason: "no answer" },
          node: { ok: true },
          fee: null,
        },
      },
      "POST /bridge-settings": { body: { available: true, approved: true, settings: SAVED } },
    });
    renderWallet();
    await screen.findByText("BTC → XBT bridge");
    fillNewBridge();

    clickSave();

    await waitFor(() => expect(calls("POST /bridge-settings")).toHaveLength(1));
    expect(await screen.findByText(/Your bridge didn't answer/)).toBeInTheDocument();
    await waitFor(() => expect(patch).toHaveBeenCalled());
  });

  it("shows the server's reason when a field is refused", async () => {
    paywallReplies({
      "GET /bridge-settings": { body: { available: true, approved: true, settings: null } },
      "POST /probe-bridge": {
        status: 400,
        body: { error: "Your receiving node's address must start with https://.", code: "RECV_URL_INVALID", details: null },
      },
    });
    renderWallet();
    await screen.findByText("BTC → XBT bridge");
    fillNewBridge();

    clickSave();

    expect(await screen.findByText("Your receiving node's address must start with https://.")).toBeInTheDocument();
    expect(calls("POST /bridge-settings")).toHaveLength(0);
    expect(patch).not.toHaveBeenCalled();
  });

  it("asks an unapproved lawyer to wait, with the fields locked", async () => {
    paywallReplies({ "GET /bridge-settings": { body: { available: true, approved: false, settings: null } } });
    renderWallet();

    expect(await screen.findByText(/once your lawyer application is approved/)).toBeInTheDocument();
    expect(screen.getByLabelText("Bridge code")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Test bridge" })).toBeDisabled();
  });

  it("shows the same card in the phone app", async () => {
    paywallReplies({ "GET /bridge-settings": { body: { available: true, approved: true, settings: SAVED } } });
    renderWallet("/app/profile");

    expect(await screen.findByText("BTC → XBT bridge")).toBeInTheDocument();
    expect(screen.getByText(/Clients pay BTC; your bridge pays you XBT/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test bridge" })).toBeInTheDocument();
  });
});
