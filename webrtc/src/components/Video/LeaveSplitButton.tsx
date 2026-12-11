// The red Leave button at the end of the call bar. Clicking it leaves; for the host it opens a short menu to leave or end the session for everyone.
// This runs when the user wants to go. Ending a session for everyone is never one click from leaving:
// the host always picks it from the menu. If this is wrong, a host could end the call for everyone
// while only trying to leave.
import React, { useState } from "react";
import { ListItemIcon, ListItemText, Menu, MenuItem } from "@mui/material";
import CallEndIcon from "@mui/icons-material/CallEnd";
import GavelIcon from "@mui/icons-material/Gavel";
import DockControl from "./DockControl";

interface LeaveSplitButtonProps {
  onLeave: () => void;
  /** Present only for a host; when absent Leave acts at once and there is no way to end the session. */
  onEndSession?: () => void;
}

const LeaveSplitButton: React.FC<LeaveSplitButtonProps> = ({ onLeave, onEndSession }) => {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const open = Boolean(anchor);

  return (
    <>
      <DockControl
        label="Leave"
        ariaLabel="Leave call"
        icon={<CallEndIcon />}
        tone="off"
        hasMenu={Boolean(onEndSession)}
        expanded={open}
        onClick={(e) => (onEndSession ? setAnchor(e.currentTarget) : onLeave())}
      />
      {onEndSession && (
        <Menu
          anchorEl={anchor}
          open={open}
          onClose={() => setAnchor(null)}
          anchorOrigin={{ vertical: "top", horizontal: "right" }}
          transformOrigin={{ vertical: "bottom", horizontal: "right" }}
        >
          <MenuItem onClick={() => { setAnchor(null); onLeave(); }}>
            <ListItemIcon><CallEndIcon fontSize="small" /></ListItemIcon>
            <ListItemText secondary="Everyone else stays and the session keeps running.">Leave call</ListItemText>
          </MenuItem>
          <MenuItem onClick={() => { setAnchor(null); onEndSession(); }} sx={{ color: "error.main" }}>
            <ListItemIcon><GavelIcon fontSize="small" sx={{ color: "error.main" }} /></ListItemIcon>
            <ListItemText secondary="Disconnects everyone and closes the room's documents.">End session for everyone</ListItemText>
          </MenuItem>
        </Menu>
      )}
    </>
  );
};

export default LeaveSplitButton;
