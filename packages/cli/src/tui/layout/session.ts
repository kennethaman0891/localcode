import type { Rect, ThemeTokens, TuiState } from "../types.js";
import type { ScreenBuffer } from "../buffer.js";
import { measureComposerHeight, renderComposer } from "../components/composer.js";
import { renderModal, clearModalHitboxes } from "../components/modals.js";
import { renderPopover, clearPopoverHitboxes } from "../components/popover.js";
import { renderToasts } from "../components/toast.js";
import { renderTranscriptViewport } from "../components/transcript.js";
import { renderFooter } from "./footer.js";
import { clearSidebarToggleHitboxes, renderHeader } from "./header.js";
import { renderHomeScreen } from "./home.js";
import { renderSidebar, SIDEBAR_WIDTH } from "./sidebar.js";

export const WIDE_BREAKPOINT = 120;

export interface FrameRenderResult {
  cursorPos: { x: number; y: number } | null;
  totalTranscriptLines: number;
  viewportTranscriptHeight: number;
  effectiveScrollOffset: number;
  transcriptRect: Rect | null;
  composerRect: Rect;
}

/**
 * Renders the full current TUI screen (Home or Active Session) plus any
 * active popover, sidebar drawer, modal dialog, and floating toast stack.
 */
export function renderFrame(
  buf: ScreenBuffer,
  state: TuiState,
  theme: ThemeTokens
): FrameRenderResult {
  buf.clear(theme.background, theme.text);
  clearSidebarToggleHitboxes();
  clearModalHitboxes();
  clearPopoverHitboxes();

  if (state.screen === "home") {
    const home = renderHomeScreen(buf, state, theme);
    if (state.modal) {
      renderModal(buf, state, theme);
    }
    renderToasts(buf, state, theme);
    return {
      cursorPos: state.modal ? null : home.cursorPos,
      totalTranscriptLines: 0,
      viewportTranscriptHeight: 0,
      effectiveScrollOffset: 0,
      transcriptRect: null,
      composerRect: home.composerRect,
    };
  }

  const width = buf.width;
  const height = buf.height;
  const isWide = width >= WIDE_BREAKPOINT;
  const showDockedSidebar = isWide && state.config.sidebar !== "hide";
  const showDrawerSidebar = !isWide && state.sidebarDrawerOpen;

  const footerHeight = 1;
  const bodyHeight = Math.max(8, height - footerHeight);
  const mainWidth = showDockedSidebar ? Math.max(40, width - SIDEBAR_WIDTH) : width;
  const padX = mainWidth >= 60 ? 2 : 1;
  const innerMainWidth = Math.max(24, mainWidth - padX * 2);

  // 1. Top Header (3-row airy panel on normal terminals, 1-row on very short terminals)
  const headerHeight = height >= 20 ? 3 : 1;
  const headerRect: Rect = {
    x: 0,
    y: 0,
    width: mainWidth,
    height: headerHeight,
  };
  renderHeader(
    buf,
    headerRect,
    state,
    theme,
    !showDockedSidebar,
    showDockedSidebar || showDrawerSidebar
  );

  // 2. Composer at bottom of main column (inset with outer horizontal margin)
  const composerHeight = Math.min(
    Math.max(4, measureComposerHeight(state, innerMainWidth)),
    Math.max(6, Math.floor(bodyHeight * 0.45))
  );
  const composerGap = bodyHeight >= 16 ? 1 : 0;
  const composerY = Math.max(headerHeight + 2, bodyHeight - composerHeight);
  const composerRect: Rect = {
    x: padX,
    y: composerY,
    width: innerMainWidth,
    height: Math.max(1, bodyHeight - composerY),
  };

  // 3. Transcript Viewport between header and composer (with breathing margin)
  const transcriptHeight = Math.max(1, composerY - headerHeight - composerGap);
  const transcriptRect: Rect = {
    x: padX,
    y: headerHeight,
    width: innerMainWidth,
    height: transcriptHeight,
  };

  const scrollInfo = renderTranscriptViewport(buf, transcriptRect, state, theme);

  // 4. Composer
  const { cursorPos } = renderComposer(buf, composerRect, state, theme);

  // 5. Docked Right Sidebar (wide mode) or Drawer Overlay (narrow/medium mode)
  if (showDockedSidebar) {
    const sidebarRect: Rect = {
      x: mainWidth,
      y: 0,
      width: width - mainWidth,
      height: bodyHeight,
    };
    renderSidebar(buf, sidebarRect, state, theme, false);
  } else if (showDrawerSidebar) {
    const drawerWidth = Math.min(SIDEBAR_WIDTH, Math.max(28, width - 4));
    const drawerRect: Rect = {
      x: Math.max(0, width - drawerWidth),
      y: 0,
      width: drawerWidth,
      height: bodyHeight,
    };
    renderSidebar(buf, drawerRect, state, theme, true);
  }

  // 6. Full-width bottom status footer
  renderFooter(
    buf,
    { x: 0, y: Math.max(0, height - 1), width, height: 1 },
    state,
    theme
  );

  // 7. Upward Autocomplete Popover (above composer)
  if (state.popover && !state.modal) {
    renderPopover(buf, composerRect, state, theme);
  }

  // 8. Modal Dialog (centered overlay)
  if (state.modal) {
    renderModal(buf, state, theme);
  }

  // 9. Floating Toasts (top-right, always topmost)
  renderToasts(buf, state, theme);

  return {
    cursorPos: state.modal || state.pendingApproval || state.pendingLoopPause ? null : cursorPos,
    totalTranscriptLines: scrollInfo.totalLines,
    viewportTranscriptHeight: transcriptHeight,
    effectiveScrollOffset: scrollInfo.effectiveScrollOffset,
    transcriptRect,
    composerRect,
  };
}
