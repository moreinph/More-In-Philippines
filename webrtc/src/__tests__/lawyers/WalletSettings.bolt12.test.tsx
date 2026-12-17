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

const offerProbeReplies = (body: unknown) =>
  paywallFetch.mockImplementation((path: string) =>
    Promise.resolve({
      ok: true,
      json: () => Promise.resolve(path === "/probe-bolt12-offer" ? body : { reachable: true, onchain: true }),
    }),
  );

const probeCalls = () => paywallFetch.mock.calls.filter(([path]) => path === "/probe-bolt12-offer");

function renderWallet(bolt12Offer = "") {
  return render(
    <MemoryRouter>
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
        bolt12Offer={bolt12Offer}
      />
    </MemoryRouter>,
  );
}

const typeOffer = (value: string) =>
  fireEvent.change(screen.getByLabelText("Lightning offer"), { target: { value } });

const clickSave = () => fireEvent.click(screen.getByRole("button", { name: "Save payment settings" }));

beforeEach(() => {
  paywallFetch.mockReset();
  showAlert.mockReset();
  patch.mockClear();
  localStorage.setItem("accountInfo", JSON.stringify({ signerType: "nsec", nsec: "nsec1x" }));
});

describe("Wallet tab: Lightning offer", () => {
  it("renders the Lightning offer section for a lawyer", () => {
    renderWallet();

    expect(screen.getByText("Lightning offer (BOLT12)")).toBeInTheDocument();
    expect(screen.getByLabelText("Lightning offer")).toHaveAttribute("placeholder", "lno1…");
    expect(screen.getByText(/Receive, then Reusable offer, then the copy button/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test offer" })).toBeInTheDocument();
    expect(screen.getByText(/The test asks your node for an invoice and pays nothing/)).toBeInTheDocument();
  });

  it("Test offer shows the checked status with the node id", async () => {
    offerProbeReplies({
      ok: true,
      description: "MoreInLaw consultations",
      any_amount: true,
      node_id: "032a5a40…6a22",
      millis: 1100,
    });
    renderWallet();

    typeOffer("lno1qexampleoffer");
    fireEvent.click(screen.getByRole("button", { name: "Test offer" }));

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Offer checked and test invoice received in 1.1 s.");
    expect(status).toHaveTextContent("MoreInLaw consultations");
    expect(status).toHaveTextContent("Any amount");
    expect(status).toHaveTextContent("node 032a5a40…6a22");
    expect(JSON.parse(probeCalls()[0][1].body)).toEqual({ offer: "lno1qexampleoffer" });
    expect(patch).not.toHaveBeenCalled();
  });

  it("save with an invalid offer shows the reason and sends no PATCH", async () => {
    const reason = "This offer isn't valid. Copy it again with your dashboard's copy button.";
    offerProbeReplies({ ok: false, code: "BOLT12_INVALID_OFFER", reason });
    renderWallet();

    typeOffer("lno1qmangledqqoffer");
    clickSave();

    expect(await screen.findByRole("alert")).toHaveTextContent(reason);
    expect(patch).not.toHaveBeenCalled();
    expect(showAlert).not.toHaveBeenCalledWith("Wallet settings saved!", "success");
  });

  it("save with an unreachable lawyer node still PATCHes bolt12_offer and shows the warning", async () => {
    const reason = "Your node didn't answer. Check that it's online and that other nodes can reach it: a public address, or a channel to a well-connected node.";
    offerProbeReplies({ ok: false, code: "BOLT12_LAWYER_UNREACHABLE", reason });
    renderWallet();

    typeOffer("lno1qofflinenode");
    clickSave();

    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1]).toMatchObject({ bolt12_offer: "lno1qofflinenode" });
    expect(await screen.findByRole("alert")).toHaveTextContent(reason);
  });

  it("save always sends bolt12_offer, empty string when cleared", async () => {
    renderWallet("lno1qsavedoffer");

    typeOffer("");
    clickSave();

    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1]).toHaveProperty("bolt12_offer", "");
    expect(probeCalls()).toHaveLength(0);
  });

  it("an unchanged saved offer is sent again without a new check", async () => {
    renderWallet("lno1qsavedoffer");

    expect(screen.getByLabelText("Lightning offer")).toHaveValue("lno1qsavedoffer");
    clickSave();

    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1]).toHaveProperty("bolt12_offer", "lno1qsavedoffer");
    expect(probeCalls()).toHaveLength(0);
  });

  it("XBTPay section has no Lightning setup", () => {
    renderWallet();

    expect(screen.queryByText("Lightning (optional)")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "How to connect your node" })).not.toBeInTheDocument();
    expect(screen.queryByText(/built-in node/)).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Clients pay you on-chain through your own XBTPay store. The money goes straight to your wallet; MoreInLaw never holds it.",
      ),
    ).toBeInTheDocument();
  });
});
