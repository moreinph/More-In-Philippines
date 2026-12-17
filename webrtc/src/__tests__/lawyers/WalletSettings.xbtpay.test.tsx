import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import WalletSettings from "../../components/ProfileSettings/components/Wallet";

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

const probeReply = (body: unknown) =>
  paywallFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve(body) });

function Harness({ url = "", storeId = "STORE1" }: { url?: string; storeId?: string }) {
  const [btcpayUrl, setBtcpayUrl] = useState(url);
  const [btcpayStoreId, setBtcpayStoreId] = useState(storeId);
  return (
    <WalletSettings
      npub="npub1test"
      lnUrl=""
      setLnUrl={() => {}}
      isLawyer
      consultationFee={1000}
      setConsultationFee={() => {}}
      btcpayUrl={btcpayUrl}
      setBtcpayUrl={setBtcpayUrl}
      btcpayStoreId={btcpayStoreId}
      setBtcpayStoreId={setBtcpayStoreId}
      btcpayConfigured={false}
      nwcConfigured={false}
    />
  );
}

const saveWithKey = async (key = "secret-key") => {
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: key } });
  fireEvent.click(screen.getByRole("button", { name: "Save payment settings" }));
  await waitFor(() => expect(showAlert).toHaveBeenCalledWith("Wallet settings saved!", "success"));
};

beforeEach(() => {
  paywallFetch.mockReset();
  showAlert.mockReset();
  localStorage.setItem("accountInfo", JSON.stringify({ signerType: "nsec", nsec: "nsec1x" }));
});

describe("Wallet tab: XBTPay store", () => {
  it("shows an XBTPay section with no server URL field by default", () => {
    render(<MemoryRouter><Harness /></MemoryRouter>);

    expect(screen.getByText("XBTPay")).toBeInTheDocument();
    expect(screen.getByLabelText("Store ID")).toBeInTheDocument();
    expect(screen.getByLabelText("API key")).toBeInTheDocument();
    expect(screen.queryByLabelText("BTCPay Server URL")).not.toBeInTheDocument();
  });

  it("names the three key permissions", () => {
    render(<MemoryRouter><Harness /></MemoryRouter>);

    expect(screen.getByText("Create invoice")).toBeInTheDocument();
    expect(screen.getByText("View invoices")).toBeInTheDocument();
    expect(screen.getByText("View store settings")).toBeInTheDocument();
    expect(screen.getByText(/A key with any other permission is refused/)).toBeInTheDocument();
  });

  it("says XBTPay takes on-chain payments only", () => {
    render(<MemoryRouter><Harness /></MemoryRouter>);

    expect(screen.getByText(/Clients pay you on-chain through your own XBTPay store/)).toBeInTheDocument();
    expect(screen.queryByText("Lightning (optional)")).not.toBeInTheDocument();
  });

  it("has no own-server link, even with a saved URL", () => {
    render(<MemoryRouter><Harness url="https://btcpay.example.com" /></MemoryRouter>);

    expect(screen.queryByLabelText("BTCPay Server URL")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Using your own BTCPay server instead?" })).not.toBeInTheDocument();
  });

  it("keeps the Bitcoin address field", () => {
    render(<MemoryRouter><Harness /></MemoryRouter>);

    expect(screen.getByLabelText("XBT address")).toBeInTheDocument();
  });

  // Sweep F5: a shared wallet lets XBTPay hand out the static address.
  it("asks for a wallet separate from the XBTPay store's for the address", () => {
    render(<MemoryRouter><Harness /></MemoryRouter>);

    expect(screen.getByText(/Use a different wallet from your XBTPay store's/)).toBeInTheDocument();
  });

  it("checks the store after saving with only a store ID and key", async () => {
    probeReply({ reachable: true, onchain: true });
    render(<MemoryRouter><Harness /></MemoryRouter>);

    await saveWithKey("secret-key");

    await waitFor(() =>
      expect(paywallFetch).toHaveBeenCalledWith(
        "/probe-btcpay",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const body = JSON.parse(paywallFetch.mock.calls.find(([path]) => path === "/probe-btcpay")[1].body);
    expect(body).toMatchObject({ btcpay_store_id: "STORE1", btcpay_api_key: "secret-key" });
  });

  it("shows the connected store as On-chain only, even if XBTPay still reports Lightning", async () => {
    probeReply({ reachable: true, onchain: true, lightning: true });
    render(<MemoryRouter><Harness /></MemoryRouter>);

    await saveWithKey();

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Store connected. It takes:");
    expect(status).toHaveTextContent("On-chain");
    expect(status).not.toHaveTextContent("Lightning");
  });

  it("shows the reason the store was refused, as the server wrote it", async () => {
    const reason =
      "This API key can do more than MoreInLaw needs. Create a key with only Create invoice, View invoices and View store settings. Remove: btcpay.store.canmodifystoresettings";
    probeReply({ reachable: false, reason, code: "XBTPAY_KEY_TOO_POWERFUL" });
    render(<MemoryRouter><Harness /></MemoryRouter>);

    await saveWithKey();

    expect(await screen.findByRole("alert")).toHaveTextContent(reason);
  });

  it("shows the store check on screen, not as a toast", async () => {
    probeReply({ reachable: true, onchain: true });
    render(<MemoryRouter><Harness /></MemoryRouter>);

    await saveWithKey();
    await screen.findByRole("status");

    expect(showAlert).not.toHaveBeenCalledWith(expect.stringMatching(/XBTPay store/), expect.anything());
  });

  it("clears the store result when the store ID is edited", async () => {
    probeReply({ reachable: true, onchain: true });
    render(<MemoryRouter><Harness /></MemoryRouter>);
    await saveWithKey();
    await screen.findByRole("status");

    fireEvent.change(screen.getByLabelText("Store ID"), { target: { value: "STORE2" } });

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("clears the store result when the key is edited", async () => {
    probeReply({ reachable: true, onchain: true });
    render(<MemoryRouter><Harness /></MemoryRouter>);
    await saveWithKey();
    await screen.findByRole("status");

    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "another" } });

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
