import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import BulkLawyerDialog from "../../components/SuperAdmin/Accounts/BulkLawyerDialog";
import api from "../../components/Utils/apiClient";

jest.mock("../../components/Utils/apiClient", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  extractApiError: jest.fn(() => "The server refused the chunk."),
}));
jest.mock("../../components/Utils/AlertContext", () => ({ showAlert: jest.fn() }));
jest.mock("../../components/Utils/claimSlips", () => ({ slipsBuilder: () => () => new Uint8Array() }));

const mockedApi = api as jest.Mocked<typeof api>;

type SentRow = { full_name: string; group: string | null; email: string | null };

/** Answers like the server: a code per row, numbered across chunks so codes stay unique. */
function serveBatch(failOnChunk?: number) {
  let chunk = 0;
  let made = 0;
  mockedApi.post.mockImplementation(async (url: string, body?: unknown) => {
    if (url === "/api/host/lawyer_batches") return { data: { batch_id: 7 } };
    chunk += 1;
    if (chunk === failOnChunk) throw new Error("boom");
    const rows = (body as { rows: SentRow[] }).rows;
    const created = rows.map((_, row) => {
      made += 1;
      return { row, account_id: made, code: `CODE-${made}`, expires_at: "2027-01-06T00:00:00Z" };
    });
    return { data: { created, rejected: [] } };
  });
}

const csv = (lines: string[]) => new File([lines.join("\n")], "lawyers.csv", { type: "text/csv" });
const manyRows = (n: number) => ["full_name,group,email", ...Array.from({ length: n }, (_, i) => `Lawyer ${i},Cebu,`)];

function setup() {
  const onClose = jest.fn();
  render(<BulkLawyerDialog open onClose={onClose} />);
  fireEvent.change(screen.getByLabelText("Batch name"), { target: { value: "Cebu chapter" } });
  return { onClose };
}

const upload = (file: File) => fireEvent.change(screen.getByLabelText("CSV file"), { target: { files: [file] } });

const accountPosts = () => mockedApi.post.mock.calls.filter(([url]) => url !== "/api/host/lawyer_batches");

describe("BulkLawyerDialog", () => {
  afterEach(() => jest.clearAllMocks());

  it("lists rejected rows with their reason before anything is created", async () => {
    setup();
    upload(
      csv([
        "Full Name,Group,Email",
        "Maria Santos,Cebu,maria@example.com",
        ",Cebu,",
        "Jose Reyes,Davao,not-an-email",
        "maria  santos,Cebu,MARIA@example.com",
      ]),
    );
    expect(await screen.findByText(/1 account ready/)).toBeInTheDocument();
    expect(screen.getByText(/3 rows will be skipped/)).toBeInTheDocument();
    expect(screen.getByText("The name is empty.")).toBeInTheDocument();
    expect(screen.getByText("The email address is not valid.")).toBeInTheDocument();
    expect(screen.getByText("The same name and email appear earlier in this upload.")).toBeInTheDocument();
    expect(mockedApi.post).not.toHaveBeenCalled();
  });

  it("refuses a file without a name column", async () => {
    setup();
    upload(csv(["group,email", "Cebu,a@example.com"]));
    expect(await screen.findByText(/needs a column named full_name/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Create/ })).not.toBeInTheDocument();
  });

  it("refuses more than 10,000 rows", async () => {
    setup();
    upload(csv(manyRows(10_001)));
    expect(await screen.findByText(/at most 10,000 accounts/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Create/ })).not.toBeInTheDocument();
  });

  it("creates the batch, sends the rows in chunks of 1,000, then shows the codes once", async () => {
    serveBatch();
    setup();
    upload(csv(manyRows(2_500)));
    fireEvent.click(await screen.findByRole("button", { name: "Create 2,500 accounts" }));

    expect(await screen.findByText(/shown only now/i)).toBeInTheDocument();
    expect(mockedApi.post).toHaveBeenCalledWith("/api/host/lawyer_batches", { label: "Cebu chapter" });
    const sizes = accountPosts().map(([url, body]) => [url, (body as { rows: SentRow[] }).rows.length]);
    expect(sizes).toEqual([
      ["/api/host/lawyer_batches/7/accounts", 1000],
      ["/api/host/lawyer_batches/7/accounts", 1000],
      ["/api/host/lawyer_batches/7/accounts", 500],
    ]);
    expect((accountPosts()[0][1] as { rows: SentRow[] }).rows[0]).toEqual({
      full_name: "Lawyer 0",
      group: "Cebu",
      email: null,
    });
  });

  it("stops at a failed chunk but still shows the codes already made", async () => {
    serveBatch(2);
    setup();
    upload(csv(manyRows(2_500)));
    fireEvent.click(await screen.findByRole("button", { name: "Create 2,500 accounts" }));

    expect(await screen.findByText(/1,000 of 2,500 accounts were created/)).toBeInTheDocument();
    expect(screen.getByText(/The server refused the chunk./)).toBeInTheDocument();
    expect(screen.getByText(/shown only now/i)).toBeInTheDocument();
    await waitFor(() => expect(accountPosts()).toHaveLength(2));
  });
});
