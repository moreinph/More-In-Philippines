import { Card, CardContent } from "@mui/material";

import ConnectedCalendars from "./ConnectedCalendars";

/** Profile → Calendars: the same connect/review/remove screen the Schedule page opens in a dialog. */
export default function CalendarSourcesCard() {
  return (
    <Card sx={{ boxShadow: "0 2px 12px rgba(0,0,0,0.06)" }}>
      <CardContent>
        <ConnectedCalendars />
      </CardContent>
    </Card>
  );
}
