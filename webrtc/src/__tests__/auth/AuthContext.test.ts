// Guards how browser storage resolves a role's signing key when multiple accounts shared one browser.
import {
  clearNamespacedAccountInfo,
  getNamespacedAccountInfo,
  setActiveAuthContext,
  setNamespacedAccountInfo,
} from "../../components/Utils/AuthContext";

const LAWYER_PUBKEY = "0572829acd56f16a3ad62bdb770f6e784066d1f11ac176f6d51173290fd58227";
const CLIENT_PUBKEY = "4e177c8a368000e476b00ad7f52173fb107641022b2d552087fc02e1ff6a99ab";

describe("AuthContext accountInfo isolation", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it("finds the matching namespaced role when activeContext is blank and expectedPubkeyHex is known", () => {
    setNamespacedAccountInfo("lawyer", { pubkey: LAWYER_PUBKEY, signerType: "nsec", nsec: "nsec1lawyer" });
    setNamespacedAccountInfo("client", { pubkey: CLIENT_PUBKEY, signerType: "nsec", nsec: "nsec1client" });
    // Fresh tab: sessionStorage has no activeContext, and legacy accountInfo holds client.
    sessionStorage.clear();

    const info = getNamespacedAccountInfo(null, LAWYER_PUBKEY);
    expect(info.pubkey).toBe(LAWYER_PUBKEY);
    expect(info.nsec).toBe("nsec1lawyer");
  });

  it("does not fall back to legacy accountInfo when it belongs to a different pubkey", () => {
    localStorage.setItem(
      "accountInfo",
      JSON.stringify({ pubkey: CLIENT_PUBKEY, signerType: "nsec", nsec: "nsec1client" }),
    );
    setActiveAuthContext("lawyer");

    const info = getNamespacedAccountInfo("lawyer", LAWYER_PUBKEY);
    expect(info).toEqual({});
  });

  it("clears legacy accountInfo on logout only when it belongs to the cleared role", () => {
    setNamespacedAccountInfo("lawyer", { pubkey: LAWYER_PUBKEY, signerType: "nsec", nsec: "nsec1lawyer" });
    setNamespacedAccountInfo("client", { pubkey: CLIENT_PUBKEY, signerType: "nsec", nsec: "nsec1client" });

    clearNamespacedAccountInfo("lawyer");
    expect(localStorage.getItem("accountInfo.lawyer")).toBeNull();
    // Legacy still belongs to client, so clearing lawyer leaves it untouched.
    expect(JSON.parse(localStorage.getItem("accountInfo") ?? "null")?.pubkey).toBe(CLIENT_PUBKEY);

    clearNamespacedAccountInfo("client");
    expect(localStorage.getItem("accountInfo.client")).toBeNull();
    expect(localStorage.getItem("accountInfo")).toBeNull();
  });
});
