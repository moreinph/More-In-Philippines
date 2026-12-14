import type { Theme } from "@mui/material/styles";
import Fade from "@mui/material/Fade";
import { lightTheme, darkTheme, embedTheme, roomTheme } from "../../theme";

type Override = (a: { theme: Theme; ownerState: Record<string, unknown> }) => Record<string, unknown>;
const STRONG_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
const NO_PREF = "@media (prefers-reduced-motion: no-preference)";
const themes = { lightTheme, darkTheme, embedTheme, roomTheme };

describe.each(Object.entries(themes))("motion in %s", (_name, theme) => {
  it("uses the strong ease-out and keeps MUI's ease-in-out", () => {
    expect(theme.transitions.easing.easeOut).toBe(STRONG_OUT);
    expect(theme.transitions.easing.easeInOut).toBe("cubic-bezier(0.4, 0, 0.2, 1)");
  });

  it.each(["MuiMenu", "MuiPopover"] as const)("gives %s a fixed, quick timing", (name) => {
    const props = theme.components?.[name]?.defaultProps as { transitionDuration: unknown; slots: { transition: unknown }; slotProps: { transition: { easing: unknown } } };
    expect(props.transitionDuration).toEqual({ enter: 200, exit: 150 });
    expect(props.slots.transition).toBe(Fade);
    expect(props.slotProps.transition.easing).toBe(STRONG_OUT);
  });

  it.each(["MuiMenu", "MuiPopover"] as const)("grows %s in from 95%, only when motion is allowed", (name) => {
    const paper = theme.components?.[name]?.styleOverrides?.paper as Record<string, Record<string, unknown>>;
    const anim = String(paper[NO_PREF].animation);
    expect(anim).toContain("200ms");
    expect(anim).toContain(STRONG_OUT);
    expect(paper.animation).toBeUndefined();
  });

  it.each(["MuiButton", "MuiIconButton"] as const)("presses %s to 97%, only when motion is allowed", (name) => {
    const root = theme.components?.[name]?.styleOverrides?.root as Override;
    const style = root({ theme, ownerState: { variant: "contained", color: "primary" } });
    expect(String(style.transition)).toContain("transform");
    expect(String(style.transition)).toContain("background-color");
    expect((style[NO_PREF] as Record<string, Record<string, unknown>>)["&:active"].transform).toBe("scale(0.97)");
    expect((style["&:active"] as Record<string, unknown> | undefined)?.transform).toBeUndefined();
  });

  it("grows a dialog in from 96%, only when motion is allowed", () => {
    const paper = theme.components?.MuiDialog?.styleOverrides?.paper as Override;
    const style = paper({ theme, ownerState: {} });
    const anim = String((style[NO_PREF] as Record<string, unknown>).animation);
    expect(anim).toContain("200ms");
    expect(anim).toContain(STRONG_OUT);
    expect(style.animation).toBeUndefined();
  });
});
