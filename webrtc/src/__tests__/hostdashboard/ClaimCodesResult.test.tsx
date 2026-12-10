import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ClaimCodesResult from "../../components/SuperAdmin/Accounts/ClaimCodesResult";
import type { ClaimCodeRow } from "../../components/Utils/claimZip";

const mockCopy = jest.fn<Promise<boolean>, [string]>(async () => true);
const mockBuildZip = jest.fn<Promise<Uint8Array>, unknown[]>(async () => new Uint8Array([80, 75]));
const mockDownload = jest.fn();
const mockSlips = jest.fn();

jest.mock("../../components/Utils/clipboard", () => ({
  copyTextToClipboard: (text: string) => mockCopy(text),
}));
jest.mock("../../components/Utils/claimZip", () => ({
  ...jest.requireActual("../../components/Utils/claimZip"),
  buildClaimZip: (...args: unknown[]) => mockBuildZip(...args),
}));
jest.mock("../../components/Utils/claimSlips", () => ({
  slipsBuilder: (origin: string) => {
    mockSlips(origin);
    return "slips-builder";
  },
}));
jest.mock("../../components/Utils/downloadFile", () => ({
  downloadBlob: (blob: Blob, name: string) => mockDownload(blob, name),
}));
jest.mock("../../components/Utils/AlertContext", () => ({ showAlert: jest.fn() }));

const row = (i: number, group: string | null = "Cebu"): ClaimCodeRow => ({
  full_name: `Lawyer ${i}`,
  group_label: group,
  email: null,
  code: `K7QM-4X2P-${1000 + i}`,
  expires_at: "2027-01-03T00:00:00Z",
});

const ORIGIN = window.location.origin;

function setup(rows = [row(1), row(2), row(3)], onDone = jest.fn()) {
  render(<ClaimCodesResult rows={rows} mode={{ by: "rows", size: 2 }} zipName="codes.zip" onDone={onDone} />);
  return { onDone };
}

describe("ClaimCodesResult", () => {
  afterEach(() => jest.clearAllMocks());

  it("warns that the codes are shown only now", () => {
    setup();
    expect(screen.getByText(/shown only now/i)).toBeInTheDocument();
  });

  it("copies one lawyer's link with the code after the #", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Copy link for Lawyer 2" }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledWith(`${ORIGIN}/claim#K7QM-4X2P-1002`));
  });

  it("copies all links of the chosen part only, one name and link per line", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: /Part 2/ }));
    expect(screen.queryByText("Lawyer 1")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy all links in this part" }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledWith(`Lawyer 3\t${ORIGIN}/claim#K7QM-4X2P-1003`));
  });

  it("downloads the ZIP of every part, with slips, under the given name", async () => {
    const rows = [row(1), row(2), row(3)];
    setup(rows);
    fireEvent.click(screen.getByRole("button", { name: "Download ZIP" }));
    await waitFor(() => expect(mockDownload).toHaveBeenCalledTimes(1));
    expect(mockBuildZip).toHaveBeenCalledWith(rows, { by: "rows", size: 2 }, ORIGIN, "slips-builder");
    expect(mockDownload.mock.calls[0][1]).toBe("codes.zip");
  });

  it("asks before closing while the ZIP is unsaved, and stays open on cancel", () => {
    const confirm = jest.spyOn(window, "confirm").mockReturnValue(false);
    const { onDone } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(confirm).toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("closes without asking once the ZIP is saved", async () => {
    const confirm = jest.spyOn(window, "confirm");
    const { onDone } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Download ZIP" }));
    await waitFor(() => expect(mockDownload).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(confirm).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalled();
    confirm.mockRestore();
  });
});
