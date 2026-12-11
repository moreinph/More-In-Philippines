import type { ComponentProps } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import DockControl from "../../components/Video/DockControl";
import LeaveSplitButton from "../../components/Video/LeaveSplitButton";
import CameraOffAvatar from "../../components/Video/CameraOffAvatar";
import DeviceSettingsDialog from "../../components/Video/DeviceSettingsDialog";

// The real dialog's audio helpers import @sapphi-red/web-noise-suppressor, which needs AudioWorkletNode (not in jsdom).
jest.mock("../../components/Utils/NoiseSuppression", () => ({ applyRnnoiseToStream: jest.fn() }));
jest.mock("../../components/Utils/VoiceEnhancement", () => ({ applyVoiceEnhancementToStream: jest.fn() }));

beforeEach(() => {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: jest.fn().mockRejectedValue(new Error("no camera in jsdom")),
      enumerateDevices: jest.fn().mockResolvedValue([]),
    },
  });
});

// The call bar's three presentational pieces. VideoConference itself is too heavy to mount in Jest
// (WebRTC, signalling), so the behaviour that matters to a user is pinned here: a button shows its
// word and state, Leave call never ends the session for others, and End session sits one step
// behind a menu that only a host is offered.

describe("DockControl", () => {
  it("shows its word under the icon and reports its on/off state", async () => {
    const onClick = jest.fn();
    render(<DockControl label="Unmute" ariaLabel="Unmute microphone" icon={<span>i</span>} tone="off" pressed={false} onClick={onClick} />);

    const button = screen.getByRole("button", { name: "Unmute microphone" });
    expect(screen.getByText("Unmute")).toBeInTheDocument();
    expect(button).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("omits aria-pressed for a button that is not a toggle", () => {
    render(<DockControl label="Devices" icon={<span>i</span>} onClick={() => {}} />);
    expect(screen.getByRole("button", { name: "Devices" })).not.toHaveAttribute("aria-pressed");
  });

  it("drops the word on a phone but keeps the accessible name", () => {
    render(<DockControl compact label="Mute" ariaLabel="Mute microphone" icon={<span>i</span>} onClick={() => {}} />);
    expect(screen.getByRole("button", { name: "Mute microphone" })).toBeInTheDocument();
    expect(screen.queryByText("Mute")).not.toBeInTheDocument();
  });

  it("shows an unread count when there is one and nothing when there is not", () => {
    const { rerender } = render(<DockControl label="Chat" icon={<span>i</span>} badge={3} onClick={() => {}} />);
    expect(screen.getByText("3")).toBeInTheDocument();
    rerender(<DockControl label="Chat" icon={<span>i</span>} badge={0} onClick={() => {}} />);
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });
});

describe("LeaveSplitButton", () => {
  it("leaves in one click for someone who cannot end the session", async () => {
    const onLeave = jest.fn();
    render(<LeaveSplitButton onLeave={onLeave} />);

    const leave = screen.getByRole("button", { name: "Leave call" });
    expect(leave).not.toHaveAttribute("aria-haspopup");
    await userEvent.click(leave);
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it("opens a menu for a host and does not leave or end the session on that click", async () => {
    const onLeave = jest.fn();
    const onEndSession = jest.fn();
    render(<LeaveSplitButton onLeave={onLeave} onEndSession={onEndSession} />);

    const leave = screen.getByRole("button", { name: "Leave call" });
    expect(leave).toHaveAttribute("aria-haspopup", "menu");
    expect(leave).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("menuitem", { name: /end session for everyone/i })).not.toBeInTheDocument();

    await userEvent.click(leave);
    expect(leave).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menuitem", { name: /end session for everyone/i })).toBeInTheDocument();
    expect(onLeave).not.toHaveBeenCalled();
    expect(onEndSession).not.toHaveBeenCalled();
  });

  it("ends the session from the menu only", async () => {
    const onLeave = jest.fn();
    const onEndSession = jest.fn();
    render(<LeaveSplitButton onLeave={onLeave} onEndSession={onEndSession} />);

    await userEvent.click(screen.getByRole("button", { name: "Leave call" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /end session for everyone/i }));
    expect(onEndSession).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });

  it("leaves the call from the menu only", async () => {
    const onLeave = jest.fn();
    const onEndSession = jest.fn();
    render(<LeaveSplitButton onLeave={onLeave} onEndSession={onEndSession} />);

    await userEvent.click(screen.getByRole("button", { name: "Leave call" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /^leave call/i }));
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(onEndSession).not.toHaveBeenCalled();
  });
});

describe("DeviceSettingsDialog network section", () => {
  const renderDialog = (network?: ComponentProps<typeof DeviceSettingsDialog>["network"]) =>
    render(<DeviceSettingsDialog open onClose={() => {}} network={network} />);

  it("shows the connection quality and a diagnostics switch that toggles the panel", async () => {
    const onToggleDiag = jest.fn();
    renderDialog({ label: "Connection: Good", color: "success.main", diagVisible: false, onToggleDiag });

    expect(await screen.findByText("Network")).toBeInTheDocument();
    expect(screen.getByText("Connection: Good")).toBeInTheDocument();
    const toggle = screen.getByRole("switch", { name: "Show connection diagnostics" });
    expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    expect(onToggleDiag).toHaveBeenCalledTimes(1);
  });

  it("shows the switch on when the panel is visible", async () => {
    renderDialog({ label: "No remote peers", diagVisible: true, onToggleDiag: () => {} });
    expect(await screen.findByRole("switch", { name: "Show connection diagnostics" })).toBeChecked();
  });

  it("has no network section outside a call", async () => {
    renderDialog();
    await screen.findByRole("dialog");
    expect(screen.queryByRole("switch", { name: "Show connection diagnostics" })).not.toBeInTheDocument();
  });
});

describe("CameraOffAvatar", () => {
  it("shows initials and a Camera off caption on a large tile", () => {
    render(<CameraOffAvatar name="Saul Goodman" large />);
    expect(screen.getByText("SG")).toBeInTheDocument();
    expect(screen.getByText("Camera off")).toBeInTheDocument();
  });

  it("shows only the initials on a small filmstrip tile", () => {
    render(<CameraOffAvatar name="Saul Goodman" />);
    expect(screen.getByText("SG")).toBeInTheDocument();
    expect(screen.queryByText("Camera off")).not.toBeInTheDocument();
  });

  it("still reads as a person when the name is missing", () => {
    render(<CameraOffAvatar name="" large />);
    expect(screen.getByText("?")).toBeInTheDocument();
  });
});
