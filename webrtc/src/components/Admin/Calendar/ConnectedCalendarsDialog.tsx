import { Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography, useMediaQuery, useTheme } from "@mui/material";

import ConnectedCalendars, { CALENDARS_INTRO, STAFF_CALENDARS_INTRO } from "../../ProfileSettings/components/ConnectedCalendars";

interface Props {
  open: boolean;
  onClose: () => void;
  onChange: () => void;
  /** The Host's and paralegals' My Calendar uses the `staff` wording. */
  audience?: "lawyer" | "staff";
}

/**
 * The Schedule page's "Add calendar" window. A lawyer who sees an empty week can connect the
 * calendar they already keep without leaving it; the schedule redraws behind it as times arrive.
 * Content mounts only while open, so the first-sync polling stops when it closes.
 */
export default function ConnectedCalendarsDialog({ open, onClose, onChange, audience = "lawyer" }: Props) {
  const theme = useTheme();
  const phone = useMediaQuery(theme.breakpoints.down("sm"));
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm" fullScreen={phone}>
      <DialogTitle>Connected calendars</DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
          {audience === "staff" ? STAFF_CALENDARS_INTRO : CALENDARS_INTRO}
        </Typography>
        <ConnectedCalendars hideIntro audience={audience} onChange={onChange} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} sx={{ textTransform: "none" }}>
          Done
        </Button>
      </DialogActions>
    </Dialog>
  );
}
