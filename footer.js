import * as Agent from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const statusKey = "pi-profiles";
const warning = "⚠ Pi Profiles — Inline footer incompatible. Update the extension.";

// setFooter removes the native component before it calls the factory. Look it
// up first, without mutating the tree or taking over another extension's footer.
function findNativeFooter(ui) {
  if (typeof Agent.FooterComponent !== "function") return;
  let footer;
  try {
    ui.setWidget(statusKey, tui => {
      footer = tui.children.flatMap(node => node.children ?? [])
        .find(node => node instanceof Agent.FooterComponent);
      return { invalidate() {}, render: () => [] };
    });
  } finally {
    ui.setWidget(statusKey, undefined);
  }
  return footer;
}

function modelLine(native, model, label, width) {
  // Get the complete model and thinking suffix before Pi clips it in narrow
  // panes. Pi caches the usage totals across the two renders.
  const full = native.render(Math.max(width, 512))[1];
  const parts = /^(.*?) {2,}(\S.*)$/.exec(full);
  if (!parts) throw new Error("Unrecognized Pi footer layout");
  const [, stats, right] = parts;
  const prefix = `(${model.provider}) `;
  const suffix = right.startsWith(prefix) ? right.slice(prefix.length) : right;
  if (!suffix.startsWith(model.id)) throw new Error("Unrecognized Pi model label");

  // Reserve the route first, even when the model name has to be clipped.
  const tag = `(${label})`;
  const left = truncateToWidth(stats, width - visibleWidth(tag) - 2, "…");
  const available = width - visibleWidth(left);
  const text = truncateToWidth(`${tag} ${suffix}`, available - (left ? 2 : 0), "…");
  return left + " ".repeat(Math.max(0, available - visibleWidth(text))) + text;
}

export function installProfileFooter(ctx, label) {
  const ui = ctx.ui;
  let failed = false;
  let repaint;

  function warn() {
    if (failed) return;
    failed = true;
    if (repaint) ui.setFooter(undefined);
    ui.setStatus(statusKey, ui.theme.fg("warning", warning));
  }

  try {
    const native = findNativeFooter(ui);
    if (typeof native?.render !== "function") {
      warn();
    } else {
      ui.setFooter(tui => {
        repaint = () => tui.requestRender();
        return {
          invalidate() { native.invalidate?.(); },
          dispose() { repaint = undefined; },
          render(width) {
            const lines = native.render(width);
            if (!ctx.model || failed) return lines;
            try {
              const result = [...lines];
              result[1] = modelLine(native, ctx.model, label(ui.theme), width);
              return result;
            } catch {
              // Restore Pi's footer outside this render pass, only if we still
              // own it. A reload or another extension can dispose it first.
              queueMicrotask(() => { if (repaint) warn(); });
              return lines;
            }
          },
        };
      });
    }
  } catch {
    warn();
  }

  return {
    refresh() {
      if (failed) return;
      if (!repaint) return warn();
      try { repaint(); } catch { warn(); }
    },
    close() {
      if (repaint) ui.setFooter(undefined);
      if (failed) ui.setStatus(statusKey, undefined);
    },
  };
}
