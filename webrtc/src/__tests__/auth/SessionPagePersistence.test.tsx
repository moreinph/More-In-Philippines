import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import SessionPage from "../../components/SessionPage";
import { useTokenState } from "../../components/States/AuthStates";

const mockJoinRoom = jest.fn();
const mockLeaveRoom = jest.fn((_roomId: string, onSuccess: () => void) => {
  onSuccess();
});
const mockHandleEndCall = jest.fn(
  (
    room: string | undefined,
    _role: string | null,
    _navigate: unknown,
    _clearLocalDocState: () => void,
    leaveRoomFn: (roomId: string, cb: () => void) => void
  ) => {
    if (room) {
      leaveRoomFn(room, () => undefined);
    }
  }
);

jest.mock("../../components/Quill/QuillEditor", () => ({
  __esModule: true,
  default: () => <div>Quill Editor</div>,
}));
jest.mock("../../components/Video/VideoConference", () => ({
  __esModule: true,
  // The real Leave Call control lives inside VideoConference, so a bare stub
  // leaves the test nothing to click. What's under test here is SessionPage's
  // onEndCall handler (does it clear the stored name?), not the child's chrome —
  // so the stub exposes that prop as a button.
  default: ({ onEndCall }: { onEndCall?: () => void }) => (
    <div>
      Video Conference
      <button onClick={() => onEndCall?.()}>Leave Call</button>
    </div>
  ),
}));
jest.mock("../../components/Admin/Sidebar/Sidebar", () => ({
  __esModule: true,
  default: () => <div>Admin Sidebar</div>,
}));
jest.mock("../../components/Chat/Chat", () => ({
  __esModule: true,
  default: () => <div>Chat Sidebar</div>,
}));

jest.mock("../../components/States/QuillStates", () => ({
  useQuillState: (selector: (state: { clearLocalDocState: () => void }) => () => void) =>
    selector({ clearLocalDocState: jest.fn() }),
}));

jest.mock("../../components/Utils/RoomUtils", () => ({
  useEndCall: () => ({ handleEndCall: mockHandleEndCall }),
  leaveRoomBeacon: jest.fn(),
  leaveRoom: (roomId: string, onSuccess: () => void) => mockLeaveRoom(roomId, onSuccess),
  joinRoom: (roomId: string) => mockJoinRoom(roomId),
  fetchRoomUserCount: () => Promise.resolve(1),
  // SessionPage fails closed without a session epoch — it refuses to open the room rather
  // than fall back to a bare room-id Yjs doc name, which would leak one consultation's
  // documents into the next. The mock must supply one or the page renders its error card.
  fetchRoomSession: () => Promise.resolve({ count: 1, sessionEpoch: 1 }),
}));

const mockApiGet = jest.fn<Promise<{ data: Record<string, unknown> }>, unknown[]>(() => Promise.resolve({ data: {} }));
// Non-admin entry verifies the session before rendering; without this the page
// resolves to "unauthenticated" and renders nothing at all.
jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: (...args: unknown[]) => mockApiGet(...args), post: () => Promise.resolve({ data: {} }) },
  extractApiError: () => "error",
  // The docs panel holds a Yjs connection for the whole session, and that provider's
  // close handler reaches for this. Omitting it made a socket close throw.
  refreshAccessToken: () => Promise.resolve(null),
}));

// jspdf is ESM-only and unparseable by Jest; pdfDocument is the only module that loads it,
// so stubbing that boundary keeps this suite off the whole graph.
jest.mock("../../components/Utils/pdfDocument", () => ({
	__esModule: true,
	createPdfDoc: () => ({}),
	pdfToBlob: () => new Blob(),
}));

describe("SessionPage participant name persistence", () => {
  const roomId = "room-123";
  const storageKey = `session.userName.${roomId}`;

  const renderSessionPage = () =>
    render(
      <MemoryRouter initialEntries={[`/session/${roomId}?role=participant`]}>
        <Routes>
          <Route path="/session/:room" element={<SessionPage />} />
        </Routes>
      </MemoryRouter>
    );

  beforeEach(() => {
    jest.clearAllMocks();
    mockApiGet.mockResolvedValue({ data: {} });
    sessionStorage.clear();
    useTokenState.setState({ accessToken: null, npub: null, authContext: null });
    window.history.pushState({}, "", `/session/${roomId}?role=participant`);
  });

  it("restores saved participant name after refresh and auto-joins room", async () => {
    sessionStorage.setItem(storageKey, "Alice");
    mockJoinRoom.mockResolvedValue(undefined);

    renderSessionPage();

    // The capacity check and session verify are async now, so the room shell
    // only appears after they settle -- assert on it rather than on first paint.
    expect(await screen.findByText(/You:\s*Alice/)).toBeInTheDocument();
    expect(screen.queryByText("Enter Your Name")).not.toBeInTheDocument();

    await waitFor(() => {
      expect(mockJoinRoom).toHaveBeenCalledWith(roomId);
    });
  });

  it("clears saved participant name on explicit Leave Call", async () => {
    sessionStorage.setItem(storageKey, "Alice");
    mockJoinRoom.mockResolvedValue(undefined);

    renderSessionPage();

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Leave Call" }));

    expect(sessionStorage.getItem(storageKey)).toBeNull();
  });

  it("restores authContext to lawyer when an admin opens the room in a fresh tab", async () => {
    window.history.pushState({}, "", `/session/${roomId}?role=admin`);
    // Simulate apiClient's 401 refresh setting npub mid-flight before verify_bearer resolves.
    mockApiGet.mockImplementation(async () => {
      useTokenState.setState({ npub: "npub1q4eg9xkd2mck5wkk90dhwrmw0pqxd503rtqhdak4z9ejjr74sgnsksx0f9" });
      await Promise.resolve();
      return { data: { role: "lawyer" } };
    });

    render(
      <MemoryRouter initialEntries={[`/session/${roomId}?role=admin`]}>
        <Routes>
          <Route path="/session/:room" element={<SessionPage />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(sessionStorage.getItem("auth.activeContext")).toBe("lawyer");
    });
    expect(useTokenState.getState().authContext).toBe("lawyer");
  });
});
