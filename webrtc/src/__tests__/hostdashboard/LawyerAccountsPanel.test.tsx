import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import LawyerAccountsPanel from "../../components/SuperAdmin/Accounts/LawyerAccountsPanel";
import api from "../../components/Utils/apiClient";

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  extractApiError: jest.fn(() => "error"),
}));
jest.mock("../../components/Utils/AlertContext", () => ({ showAlert: jest.fn() }));
jest.mock("../../components/Utils/claimSlips", () => ({ slipsBuilder: () => () => new Uint8Array() }));

const mockedApi = api as unknown as { get: jest.Mock; post: jest.Mock };

const account = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  batch_id: 3,
  full_name: `Lawyer ${id}`,
  group_label: "Cebu",
  email: null,
  status: "awaiting",
  roll_conflict: false,
  roll_source: null,
  ibp_name_mismatch: null,
  code_expires_at: "2027-01-06T00:00:00Z",
  claimed_at: null,
  created_at: "2026-12-07T00:00:00Z",
  npub: null,
  ...over,
});

function serve({ enabled = true, items = [account(1)], total = 1 } = {}) {
  mockedApi.get.mockImplementation((url: string) => {
    switch (url) {
      case "/api/host/lawyer_batches":
        return Promise.resolve({ data: { enabled, batches: [{ id: 3, label: "Cebu chapter", total: 120 }] } });
      case "/api/host/lawyer_batches/outbox":
        return Promise.resolve({ data: { pending: 4, in_flight: 1, partial: 0, relay_retries: 2 } });
      case "/api/host/lawyer_batches/accounts":
        return Promise.resolve({ data: { items, total, page: 1, limit: 50 } });
      default:
        return Promise.reject(new Error(`unexpected ${url}`));
    }
  });
}

const listCalls = () =>
  mockedApi.get.mock.calls.filter(([url]) => url === "/api/host/lawyer_batches/accounts").map(([, cfg]) => cfg.params);
const lastList = () => listCalls()[listCalls().length - 1];

describe("LawyerAccountsPanel", () => {
  afterEach(() => jest.clearAllMocks());

  it("loads the first page of 50, and reloads from page 1 at 10 or 100 per page", async () => {
    serve({ total: 230 });
    render(<LawyerAccountsPanel />);
    await waitFor(() => expect(lastList()).toMatchObject({ page: 1, limit: 50 }));
    expect(await screen.findByText("Lawyer 1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(lastList()).toMatchObject({ page: 2, limit: 50 }));

    fireEvent.change(screen.getByLabelText("Rows per page"), { target: { value: "10" } });
    await waitFor(() => expect(lastList()).toMatchObject({ page: 1, limit: 10 }));
    fireEvent.change(screen.getByLabelText("Rows per page"), { target: { value: "100" } });
    await waitFor(() => expect(lastList()).toMatchObject({ page: 1, limit: 100 }));
  });

  it("sends the status, batch and name filters to the server", async () => {
    serve();
    render(<LawyerAccountsPanel />);
    await screen.findByText("Lawyer 1");

    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "roll_conflict" } });
    await waitFor(() => expect(lastList()).toMatchObject({ status: "roll_conflict", page: 1 }));

    fireEvent.change(await screen.findByLabelText("Batch"), { target: { value: "3" } });
    await waitFor(() => expect(lastList()).toMatchObject({ batch: 3 }));

    fireEvent.change(screen.getByLabelText("Name starts with"), { target: { value: "mar" } });
    await waitFor(() => expect(lastList()).toMatchObject({ q: "mar", status: "roll_conflict", batch: 3 }));
  });

  it("shows the badge queue so the Host knows when to hand out the next wave", async () => {
    serve();
    render(<LawyerAccountsPanel />);
    expect(await screen.findByText(/5 badges waiting/)).toBeInTheDocument();
  });

  it("flags a typed roll number and a name that differs from IBP", async () => {
    serve({
      items: [
        account(1, { status: "claimed", roll_source: "typed", claimed_at: "2026-12-07T10:00:00Z" }),
        account(2, { status: "claimed", roll_source: "ibp", ibp_name_mismatch: "MARIA L. SANTOS" }),
      ],
      total: 2,
    });
    render(<LawyerAccountsPanel />);
    // The status filter's <option>s carry the same words.
    expect(await screen.findByText("Roll number not verified", { ignore: "option" })).toBeInTheDocument();
    expect(screen.getByText("Name differs from IBP", { ignore: "option" })).toBeInTheDocument();
    expect(screen.getByTitle("IBP lists MARIA L. SANTOS")).toBeInTheDocument();
  });

  it("explains that the feature is off and hides the upload when claim codes are not set up", async () => {
    serve({ enabled: false });
    render(<LawyerAccountsPanel />);
    expect(await screen.findByText(/switched off on this server/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add lawyers in bulk/ })).not.toBeInTheDocument();
  });

  it("shortens the upload button on a phone but keeps its full accessible name", async () => {
    const realMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("max-width"),
      media: query,
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
    })) as unknown as typeof window.matchMedia;
    try {
      serve();
      render(<LawyerAccountsPanel />);
      const button = await screen.findByRole("button", { name: "Add lawyers in bulk" });
      expect(button).toHaveTextContent("+ Add in bulk");
    } finally {
      window.matchMedia = realMatchMedia;
    }
  });

  it("reissues an unclaimed account and shows its new code once", async () => {
    serve();
    mockedApi.post.mockResolvedValueOnce({
      data: {
        reissued: [
          { account_id: 1, full_name: "Lawyer 1", group_label: "Cebu", email: null, code: "NEW1-CODE-0001", expires_at: "2027-01-06T00:00:00Z" },
        ],
        skipped: [],
      },
    });
    render(<LawyerAccountsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Reissue Lawyer 1" }));
    expect(await screen.findByText(/shown only now/i)).toBeInTheDocument();
    expect(mockedApi.post).toHaveBeenCalledWith("/api/host/lawyer_batches/accounts/reissue", { account_ids: [1] });
  });

  it("revokes only after the Host confirms, then reloads the page", async () => {
    serve();
    mockedApi.post.mockResolvedValue({ data: {} });
    const confirm = jest.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<LawyerAccountsPanel />);
    const revoke = await screen.findByRole("button", { name: "Revoke Lawyer 1" });

    fireEvent.click(revoke);
    expect(mockedApi.post).not.toHaveBeenCalled();

    const before = listCalls().length;
    fireEvent.click(revoke);
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith("/api/host/lawyer_batches/accounts/1/revoke"));
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(before));
    confirm.mockRestore();
  });
});
