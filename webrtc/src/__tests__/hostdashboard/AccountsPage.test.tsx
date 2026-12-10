import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import AccountsPage from "../../components/SuperAdmin/Accounts/AccountsPage";
import api from "../../components/Utils/apiClient";

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), delete: jest.fn() },
  extractApiError: jest.fn(() => "Full name is required"),
  extractApiErrorCode: jest.fn(() => undefined),
}));

jest.mock("../../components/Utils/AlertContext", () => ({
  __esModule: true,
  showAlert: jest.fn(),
}));

const mockedApi = api as unknown as { get: jest.Mock; post: jest.Mock };

const LINK = "https://morein.ph/accept-invite?token=Qx7f2";
const notFound = () => Object.assign(new Error("not found"), { isAxiosError: true, response: { status: 404 } });

function serve() {
  mockedApi.get.mockImplementation((url: string) => {
    switch (url) {
      case "/api/host/invites":
        return Promise.resolve({
          data: { items: [], total: 0, counts: { active: 0, used: 0, expired: 0, revoked: 0, all: 0 } },
        });
      case "/api/host/accounts":
        return Promise.resolve({ data: [] });
      case "/api/host/federation/orgs":
        return Promise.resolve({
          data: { orgs: [], state: { last_published_set_id: null, last_published_coords: [], last_sync_at: null, last_sync_error: null } },
        });
      case "/api/host/registry/organizations":
        return Promise.reject(notFound());
      case "/api/host/organization/roster":
        return Promise.resolve({
          data: { current_member_count: 65, last_event_id: null, last_published_at: null, member_count: 0 },
        });
      case "/api/host/lawyer_batches":
        return Promise.resolve({ data: { enabled: true, batches: [] } });
      case "/api/host/lawyer_batches/outbox":
        return Promise.resolve({ data: { pending: 0, in_flight: 0, partial: 0, relay_retries: 0 } });
      case "/api/host/lawyer_batches/accounts":
        return Promise.resolve({ data: { items: [], total: 0, page: 1, limit: 50 } });
      default:
        return Promise.reject(new Error(`unexpected GET ${url}`));
    }
  });
}

const inviteLoads = () => mockedApi.get.mock.calls.filter(([url]) => url === "/api/host/invites");

function setViewport(isPhone: boolean) {
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: isPhone,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    addListener: jest.fn(),
    removeListener: jest.fn(),
    dispatchEvent: jest.fn(),
  }));
}

beforeEach(() => {
  jest.clearAllMocks();
  setViewport(false);
  serve();
  Object.assign(navigator, { clipboard: { writeText: jest.fn(() => Promise.resolve()) } });
});

describe("AccountsPage", () => {
  it("opens on People: the invites and the paralegals", async () => {
    render(<AccountsPage />);

    expect(screen.getByRole("heading", { name: "Accounts" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "People" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "+ Invite paralegal" })).toBeInTheDocument();
    await waitFor(() => expect(inviteLoads().length).toBeGreaterThan(0));
    expect(mockedApi.get).toHaveBeenCalledWith("/api/host/accounts");
  });

  it("shows each section under its own tab, with the invite button only on People", async () => {
    render(<AccountsPage />);

    fireEvent.click(screen.getByRole("tab", { name: "Organizations" }));
    expect(await screen.findByText("No organizations match this filter.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Maintainer registry" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+ Invite paralegal" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Publishing" }));
    expect(await screen.findByRole("heading", { name: "Host group roster" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "MoreInLaw directory" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish registration" })).toBeInTheDocument();
  });

  it("keeps the bulk-created lawyer accounts in their own section", async () => {
    render(<AccountsPage />);
    expect(mockedApi.get).not.toHaveBeenCalledWith("/api/host/lawyer_batches");

    fireEvent.click(screen.getByRole("tab", { name: "Lawyer accounts" }));
    expect(await screen.findByRole("button", { name: "+ Add lawyers in bulk" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+ Invite paralegal" })).not.toBeInTheDocument();
  });

  it("invites a paralegal: the link is shown once, copied, and the list reopens on Active", async () => {
    mockedApi.post.mockResolvedValue({ data: { invite_link: LINK, expires_at: "2026-10-29T07:30:00Z" } });
    render(<AccountsPage />);
    await waitFor(() => expect(inviteLoads().length).toBe(1));

    fireEvent.click(screen.getByRole("button", { name: "+ Invite paralegal" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite a paralegal" });
    expect(within(dialog).getByRole("button", { name: "Create invite" })).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText(/Full name/), { target: { value: "Ana Villanueva" } });
    fireEvent.change(within(dialog).getByLabelText(/Department/), { target: { value: "Intake" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create invite" }));

    await waitFor(() =>
      expect(mockedApi.post).toHaveBeenCalledWith("/api/host/invites", {
        invited_role: "paralegal",
        full_name: "Ana Villanueva",
        department: "Intake",
      }),
    );
    expect(await within(dialog).findByText("Send this link to Ana Villanueva. It's shown only once.")).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: "Invite link" })).toHaveValue(LINK);
    await waitFor(() => expect(inviteLoads()[inviteLoads().length - 1][1].params).toEqual({ status: "active", page: 0, limit: 6 }));
    expect(inviteLoads().length).toBe(2);

    fireEvent.click(within(dialog).getByRole("button", { name: "Copy link" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(LINK);
    expect(await within(dialog).findByRole("button", { name: "Copied" })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByText("Invite for Ana Villanueva created. It's listed under Active below.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/It's listed under Active below/)).not.toBeInTheDocument();
  });

  it("keeps the form open with the server's reason when creating fails", async () => {
    mockedApi.post.mockRejectedValue(new Error("boom"));
    render(<AccountsPage />);

    fireEvent.click(screen.getByRole("button", { name: "+ Invite paralegal" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite a paralegal" });
    fireEvent.change(within(dialog).getByLabelText(/Full name/), { target: { value: "Ana" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create invite" }));

    expect(await within(dialog).findByText("Full name is required")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Create invite" })).toBeInTheDocument();
  });

  it("Cancel closes the dialog without creating anything", async () => {
    render(<AccountsPage />);

    fireEvent.click(screen.getByRole("button", { name: "+ Invite paralegal" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockedApi.post).not.toHaveBeenCalled();
  });

  it("shortens the tab names on a phone", async () => {
    setViewport(true);
    render(<AccountsPage />);

    expect(screen.getByRole("tab", { name: "Orgs" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ Invite paralegal" })).toBeInTheDocument();
    await waitFor(() => expect(inviteLoads().length).toBeGreaterThan(0));
  });
});
