import { useState } from "react";
import { Alert, Box, Button, Tab, Tabs, useMediaQuery, useTheme } from "@mui/material";
import { HostPageHeader } from "../hostChrome";
import AccountRosterPanel from "./AccountRosterPanel";
import DirectoryRegistrationPanel from "./DirectoryRegistrationPanel";
import HostGroupRosterPanel from "./HostGroupRosterPanel";
import FederationPanel from "./FederationPanel";
import HostOrganizationsPanel from "./HostOrganizationsPanel";
import InviteDialog from "./InviteDialog";
import InvitesPanel from "./InvitesPanel";
import LawyerAccountsPanel from "./LawyerAccountsPanel";

type Section = "people" | "lawyers" | "orgs" | "publishing";

const SECTIONS: { key: Section; label: string; short: string }[] = [
  { key: "people", label: "People", short: "People" },
  { key: "lawyers", label: "Lawyer accounts", short: "Lawyers" },
  { key: "orgs", label: "Organizations", short: "Orgs" },
  { key: "publishing", label: "Publishing", short: "Publishing" },
];

/**
 * The Host's Accounts tab: inviting and managing paralegals (People), creating lawyer accounts in
 * bulk for lawyers to claim (Lawyer accounts), reviewing the Hosts that
 * applied to the MoreInLaw directory (Organizations), and what this Host publishes to Nostr
 * (Publishing). Super-Admin-only in the tab eligibility ceiling, since every part of it hands
 * out or takes away standing.
 */
function AccountsPage() {
  const theme = useTheme();
  const isPhone = useMediaQuery(theme.breakpoints.down("sm"));
  const [section, setSection] = useState<Section>("people");
  const [inviteOpen, setInviteOpen] = useState(false);
  // Remounts the invite list, so it reopens on the first page of Active where the new invite leads.
  const [invitesKey, setInvitesKey] = useState(0);
  const [justInvited, setJustInvited] = useState<string | null>(null);

  const inviteButton = (
    <Button
      variant="contained"
      onClick={() => setInviteOpen(true)}
      sx={{ textTransform: "none", minHeight: 44, px: 2.5, width: { xs: "100%", sm: "auto" } }}
    >
      + Invite paralegal
    </Button>
  );

  return (
    <Box sx={{ maxWidth: 1180, "@media (min-width: 2560px)": { maxWidth: 1400, mx: "auto" } }}>
      <HostPageHeader
        title="Accounts"
        eyebrow="Provisioning"
        inline={false}
        right={section === "people" && !isPhone ? inviteButton : undefined}
      />

      <Tabs
        value={section}
        onChange={(_, next: Section) => setSection(next)}
        aria-label="Account sections"
        variant={isPhone ? "fullWidth" : "standard"}
        sx={{ borderBottom: 1, borderColor: "divider", mb: 3, mt: -1 }}
      >
        {SECTIONS.map(({ key, label, short }) => (
          <Tab key={key} value={key} label={isPhone ? short : label} sx={{ textTransform: "none", minHeight: 44 }} />
        ))}
      </Tabs>

      {section === "people" && (
        <>
          {justInvited && (
            <Alert
              role="status"
              severity="success"
              sx={{ mb: 3 }}
              action={
                <Button color="inherit" size="small" onClick={() => setJustInvited(null)} sx={{ textTransform: "none" }}>
                  Dismiss
                </Button>
              }
            >
              Invite for {justInvited} created. It's listed under Active below.
            </Alert>
          )}
          <InvitesPanel key={invitesKey} />
          <Box sx={{ mt: 4 }}>
            <AccountRosterPanel />
          </Box>
          {isPhone && (
            <Box
              sx={{
                position: "sticky", bottom: 0, mt: 3, mx: -2, px: 2, py: 1.5,
                bgcolor: "background.default", borderTop: "1px solid", borderColor: "divider",
              }}
            >
              {inviteButton}
            </Box>
          )}
        </>
      )}

      {section === "lawyers" && <LawyerAccountsPanel />}

      {section === "orgs" && (
        <>
          <FederationPanel />
          <HostOrganizationsPanel />
        </>
      )}

      {section === "publishing" && (
        <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", md: "1fr 1fr" }, gap: 2, alignItems: "start" }}>
          <HostGroupRosterPanel />
          <DirectoryRegistrationPanel />
        </Box>
      )}

      <InviteDialog
        open={inviteOpen}
        onCreated={() => setInvitesKey((k) => k + 1)}
        onClose={(createdFor) => {
          setInviteOpen(false);
          if (createdFor) setJustInvited(createdFor);
        }}
      />
    </Box>
  );
}

export default AccountsPage;
