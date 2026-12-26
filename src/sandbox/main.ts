import type {
  SandboxToUIMessage,
  UIToSandboxMessage,
} from "../shared/messages";
import { ImportSession } from "./importer";
import { handleExportBridge } from "./exportBridge";
import { handleCompare } from "./compare";
import { handleChanges } from "./changes";
import { handleInspection } from "./inspection";

figma.showUI(__html__, { width: 440, height: 660, themeColors: true });

let active: ImportSession | undefined;
let busy = false;
let next = 0;

figma.ui.onmessage = async (
  msg: (UIToSandboxMessage | { type: "ping" }) & { session: string },
) => {
  const { session } = msg;
  const command: string = msg.type;
  if (command.includes(":")) {
    const [tool, action] = command.split(":");
    const args = msg as unknown as { size?: string; nodeId?: string };
    if (tool === "workspace") {
      if (action === "resize") {
        const wide = args.size === "workspace",
          expanded = args.size === "expanded";
        figma.ui.resize(
          expanded ? 1200 : wide ? 960 : 440,
          expanded ? 840 : wide ? 700 : 660,
        );
      }
      if (action === "focus" && args.nodeId) {
        const node = await figma.getNodeByIdAsync(args.nodeId);
        if (node && "absoluteTransform" in node) {
          let p: BaseNode | null = node.parent;
          while (p && p.type !== "PAGE") p = p.parent;
          if (p?.type === "PAGE") await figma.setCurrentPageAsync(p);
          figma.currentPage.selection = [node];
          figma.viewport.scrollAndZoomIntoView([node]);
        }
      }
      return;
    }
    if (active || busy) {
      figma.ui.postMessage({
        type: `${tool}:error`,
        session,
        message: "Finish the active import first.",
      });
      return;
    }
    try {
      if (tool === "export") await handleExportBridge(msg);
      else if (tool === "changes") await handleChanges(msg);
      else if (tool === "inspection") await handleInspection(msg);
      else if (tool === "compare") await handleCompare(msg);
    } catch (error) {
      figma.ui.postMessage({
        type: `${tool}:error`,
        session,
        message: String(error),
      });
    }
    return;
  }
  function post(message: SandboxToUIMessage | { type: "ready" }) {
    figma.ui.postMessage({ ...message, session });
  }
  if (msg.type === "ping") {
    post({ type: "ready" });
    return;
  }
  if (msg.type !== "chunk") {
    active?.control(msg.type);
    if (msg.type === "cancel" && !busy) {
      if (active) post(active.result());
      else post({ type: "error", message: "Import cancelled" });
      active = undefined;
    }
    return;
  }
  const { chunk, id } = msg;
  if (busy) {
    active?.control("cancel");
    return; // Only the in-flight handler may send the terminal response.
  }
  if (active && (id !== next || chunk.kind === "start")) {
    active?.control("cancel");
    active = undefined;
    post({
      type: "error",
      message: "Out-of-order import packet; reopen the same source to recover.",
    });
    return;
  }
  busy = true;
  try {
    if (chunk.kind === "start")
      active = new ImportSession(chunk, (progress) =>
        post({ type: "progress", progress }),
      );
    else if (!active) throw new Error("Import session not started");
    else await active.consume(chunk);
    next = id + 1;
    if (active.cancelled || chunk.kind === "finish") {
      post(active.result());
      active = undefined;
    } else post({ type: "ack", id, progress: active.progress() });
  } catch (err) {
    if (active?.cancelled) post(active.result());
    else
      post({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    active = undefined;
  } finally {
    busy = false;
  }
};
