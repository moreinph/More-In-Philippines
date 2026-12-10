import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import HostGroupRosterPanel from "../../components/SuperAdmin/Accounts/HostGroupRosterPanel";
import api from "../../components/Utils/apiClient";
import { showAlert } from "../../components/Utils/AlertContext";

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  extractApiError: jest.fn(() => "mocked error"),
}));

jest.mock("../../components/Utils/AlertContext", () => ({
  showAlert: jest.fn(),
}));

const mockedApi = api as jest.Mocked<typeof api>;

describe("HostGroupRosterPanel", () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it("shows today's member count, not the last publish's", async () => {
    mockedApi.get.mockResolvedValueOnce({
      data: {
        current_member_count: 41,
        last_event_id: null,
        last_published_at: null,
        member_count: 0,
      },
    });

    render(<HostGroupRosterPanel />);

    await waitFor(() => {
      expect(mockedApi.get).toHaveBeenCalledWith("/api/host/organization/roster");
    });
    expect(await screen.findByText("41")).toBeInTheDocument();
    expect(screen.getByText("members · never published")).toBeInTheDocument();
  });

  it("says how many the last publish listed when that differs from today", async () => {
    mockedApi.get.mockResolvedValueOnce({
      data: {
        current_member_count: 41,
        last_event_id: "abc123def456789",
        last_published_at: "2026-09-17T00:00:00Z",
        member_count: 39,
      },
    });

    render(<HostGroupRosterPanel />);

    expect(await screen.findByText("41")).toBeInTheDocument();
    expect(screen.getByText("The last publish listed 39 members.")).toBeInTheDocument();
  });

  it("does not repeat the count when the last publish is up to date", async () => {
    mockedApi.get.mockResolvedValueOnce({
      data: {
        current_member_count: 41,
        last_event_id: "abc123def456789",
        last_published_at: "2026-09-17T00:00:00Z",
        member_count: 41,
      },
    });

    render(<HostGroupRosterPanel />);

    expect(await screen.findByText("41")).toBeInTheDocument();
    expect(screen.getByText(/^members · last published/)).toBeInTheDocument();
    expect(screen.queryByText(/last publish listed/)).not.toBeInTheDocument();
  });

  it("says the roster lists only the capped number when over the cap", async () => {
    mockedApi.get.mockResolvedValueOnce({
      data: {
        current_member_count: 12345,
        listed_member_count: 10000,
        last_event_id: "abc123def456789",
        last_published_at: "2026-09-17T00:00:00Z",
        member_count: 10000,
      },
    });

    render(<HostGroupRosterPanel />);

    expect(await screen.findByText("12345")).toBeInTheDocument();
    expect(screen.getByText("The roster lists 10,000 of 12,345 members.")).toBeInTheDocument();
  });

  it("shows no cap notice under the cap", async () => {
    mockedApi.get.mockResolvedValueOnce({
      data: {
        current_member_count: 41,
        listed_member_count: 41,
        last_event_id: null,
        last_published_at: null,
        member_count: 0,
      },
    });

    render(<HostGroupRosterPanel />);

    expect(await screen.findByText("41")).toBeInTheDocument();
    expect(screen.queryByText(/The roster lists/)).not.toBeInTheDocument();
  });

  it("shows an error alert if the initial fetch fails", async () => {
    mockedApi.get.mockRejectedValueOnce(new Error("boom"));

    render(<HostGroupRosterPanel />);

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith("mocked error", "danger");
    });
  });

  it("republishes to Nostr and refetches on success", async () => {
    mockedApi.get
      .mockResolvedValueOnce({
        data: { current_member_count: 0, last_event_id: null, last_published_at: null, member_count: 0 },
      })
      .mockResolvedValueOnce({
        data: {
          current_member_count: 0,
          last_event_id: "abc123",
          last_published_at: "2026-09-17T00:00:00Z",
          member_count: 0,
        },
      });
    mockedApi.post.mockResolvedValueOnce({ data: { event_id: "abc123", member_count: 0 } });

    render(<HostGroupRosterPanel />);
    await screen.findByText("members · never published");

    fireEvent.click(screen.getByRole("button", { name: "Republish now" }));

    await waitFor(() => {
      expect(mockedApi.post).toHaveBeenCalledWith("/api/host/organization/roster/republish");
    });
    expect(showAlert).toHaveBeenCalledWith("Host group roster republished to Nostr", "success");
    expect(mockedApi.get).toHaveBeenCalledTimes(2);
  });

  it("shows an error alert if republish fails", async () => {
    mockedApi.get.mockResolvedValue({
      data: { current_member_count: 0, last_event_id: null, last_published_at: null, member_count: 0 },
    });
    mockedApi.post.mockRejectedValueOnce(new Error("boom"));

    render(<HostGroupRosterPanel />);
    await screen.findByText("members · never published");

    fireEvent.click(screen.getByRole("button", { name: "Republish now" }));

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith("mocked error", "danger");
    });
  });
});
